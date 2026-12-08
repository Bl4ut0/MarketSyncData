// Uploads dataset files to the R2 bucket that the website reads first (see MarketSyncWeb
// server/src/proxy.ts, DataBucket). Object keys mirror the repo paths, e.g.
// datasets/forever/2026-12-07/07-00.json. Every JSON object is gzipped and stored with
// Content-Encoding: gzip, so the Worker can stream it to the browser as is.
//
//   node scripts/r2-sync.js --list changes.txt   upload/delete the paths in a git name-status list
//   node scripts/r2-sync.js --all                upload every file under datasets/ (one-time backfill)
//   node scripts/r2-sync.js --dir <dir> --prefix <p>   upload every file under <dir> to keys <p><relative path>
//                                                 (price shards: --dir <tmp>/marketsync-prices --prefix '')
//   add --dry-run to print the planned commands without calling aws
//
// Needs the AWS CLI and these environment variables (GitHub secrets in the workflows):
//   R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, CF_ACCOUNT_ID, R2_BUCKET
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn } = require('node:child_process');

const DATASETS = 'datasets';
const ROOT = path.join(__dirname, '..');
const DEFAULT_CONCURRENCY = Math.max(1, parseInt(process.env.R2_SYNC_CONCURRENCY || '12', 10) || 12);
const MAX_ATTEMPTS = 3;

/** Repo path (datasets/...) to R2 key. Keys match the path the Worker requests. */
function keyFor(repoPath) {
  return repoPath.replace(/\\/g, '/');
}

/**
 * R2 is the long-term archive. A file removed from git (for example a capture trimmed after
 * 90 days by scripts/trim-archive.js) must stay in R2, so deletions are mirrored only for
 * reports that are rebuilt and pruned on purpose.
 */
const PRUNABLE_PREFIXES = [`${DATASETS}/analytics/`];

function parseNameStatus(text) {
  const actions = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [status, ...rest] = line.split('\t');
    const file = rest.join('\t');
    if (!file.startsWith(`${DATASETS}/`)) continue;
    if (status === 'D') {
      if (PRUNABLE_PREFIXES.some((prefix) => file.startsWith(prefix))) actions.push({ op: 'delete', key: keyFor(file) });
    } else if (/^[AMT]/.test(status)) actions.push({ op: 'put', file, key: keyFor(file) });
  }
  return actions;
}

function listDirFiles(dir, prefix) {
  const out = [];
  if (!fs.existsSync(dir)) return out; // nothing was built (e.g. no price shard changed)
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else out.push({ op: 'put', abs: full, key: prefix + path.relative(dir, full).split(path.sep).join('/') });
    }
  };
  walk(dir);
  return out;
}

function listAllFiles(dir = path.join(ROOT, DATASETS), root = ROOT) {
  const out = [];
  const walk = (current) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else {
        const file = path.relative(root, full).split(path.sep).join('/');
        out.push({ op: 'put', file, key: keyFor(file) });
      }
    }
  };
  walk(dir);
  return out;
}

function awsEnv() {
  return {
    ...process.env,
    AWS_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY,
    AWS_DEFAULT_REGION: 'auto',
    AWS_EC2_METADATA_DISABLED: 'true',
  };
}

function endpoint() {
  return `https://${process.env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`;
}

function runAws(args, env) {
  return new Promise((resolve) => {
    const child = spawn('aws', args, { env, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ status: 1, stderr: error.message }));
    child.on('close', (code) => resolve({ status: code ?? 1, stderr }));
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function runAwsWithRetry(args, env) {
  let result;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    result = await runAws(args, env);
    if (result.status === 0) return result;
    if (attempt < MAX_ATTEMPTS) await sleep(500 * attempt);
  }
  return result;
}

async function uploadPut(action, dryRun, staging, env, seq) {
  const absolute = action.abs ?? path.join(ROOT, action.file);
  const body = zlib.gzipSync(fs.readFileSync(absolute), { level: 6 });
  if (dryRun) {
    console.log(`PUT ${action.key} (${body.length} bytes gzipped)`);
    return true;
  }
  const gz = path.join(staging, `${seq}.gz`);
  const args = [
    's3', 'cp', gz, `s3://${process.env.R2_BUCKET}/${action.key}`,
    '--endpoint-url', endpoint(),
    '--content-type', 'application/json',
    '--content-encoding', 'gzip',
    '--only-show-errors',
  ];
  fs.writeFileSync(gz, body);
  try {
    const result = await runAwsWithRetry(args, env);
    if (result.status !== 0) {
      console.error(`FAILED PUT ${action.key}: ${result.stderr}`);
      return false;
    }
    return true;
  } finally {
    fs.rmSync(gz, { force: true });
  }
}

async function uploadDelete(action, dryRun, env) {
  if (dryRun) {
    console.log(`DELETE ${action.key}`);
    return true;
  }
  const result = await runAwsWithRetry([
    's3', 'rm', `s3://${process.env.R2_BUCKET}/${action.key}`,
    '--endpoint-url', endpoint(), '--only-show-errors',
  ], env);
  if (result.status !== 0) {
    console.error(`FAILED DELETE ${action.key}: ${result.stderr}`);
    return false;
  }
  return true;
}

async function run(actions, { dryRun = false, concurrency = DEFAULT_CONCURRENCY } = {}) {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-sync-'));
  const env = awsEnv();
  let ok = 0;
  let failed = 0;
  let nextIndex = 0;
  const total = actions.length;
  const workers = dryRun ? 1 : Math.min(Math.max(1, concurrency), Math.max(1, total));
  try {
    const worker = async () => {
      while (true) {
        const index = nextIndex;
        nextIndex += 1;
        if (index >= total) return;
        const action = actions[index];
        const done = action.op === 'put'
          ? await uploadPut(action, dryRun, staging, env, index)
          : await uploadDelete(action, dryRun, env);
        if (done) ok += 1;
        else failed += 1;
        if (!dryRun && total >= 250 && (ok + failed) % 250 === 0) {
          console.log(`[R2] progress: ${ok + failed}/${total} (${ok} done, ${failed} failed)`);
        }
      }
    };
    await Promise.all(Array.from({ length: workers }, () => worker()));
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  console.log(`[R2] ${ok} done, ${failed} failed${dryRun ? ' (dry run)' : ''}`);
  return failed;
}

async function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const concIndex = argv.indexOf('--concurrency');
  const concurrency = concIndex >= 0 && argv[concIndex + 1]
    ? Math.max(1, parseInt(argv[concIndex + 1], 10) || DEFAULT_CONCURRENCY)
    : DEFAULT_CONCURRENCY;
  let actions;
  const dirIndex = argv.indexOf('--dir');
  if (argv.includes('--all')) {
    actions = listAllFiles();
  } else if (dirIndex >= 0 && argv[dirIndex + 1]) {
    const prefixIndex = argv.indexOf('--prefix');
    const prefix = prefixIndex >= 0 ? (argv[prefixIndex + 1] ?? '') : '';
    actions = listDirFiles(path.resolve(argv[dirIndex + 1]), prefix);
  } else {
    const listIndex = argv.indexOf('--list');
    if (listIndex < 0 || !argv[listIndex + 1]) {
      throw new Error('Usage: r2-sync.js --list <name-status file> | --all [--dry-run]');
    }
    actions = parseNameStatus(fs.readFileSync(argv[listIndex + 1], 'utf8'));
  }
  if (!dryRun) {
    for (const name of ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'CF_ACCOUNT_ID', 'R2_BUCKET']) {
      if (!process.env[name]) throw new Error(`Missing ${name}`);
    }
  }
  return run(actions, { dryRun, concurrency });
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((failed) => { process.exitCode = failed > 0 ? 1 : 0; })
    .catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}

module.exports = { parseNameStatus, keyFor, listAllFiles, listDirFiles };
