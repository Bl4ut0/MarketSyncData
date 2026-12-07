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
const { spawnSync } = require('node:child_process');

const DATASETS = 'datasets';
const ROOT = path.join(__dirname, '..');

/** Repo path (datasets/...) to R2 key. Keys match the path the Worker requests. */
function keyFor(repoPath) {
  return repoPath.replace(/\\/g, '/');
}

function parseNameStatus(text) {
  const actions = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [status, ...rest] = line.split('\t');
    const file = rest.join('\t');
    if (!file.startsWith(`${DATASETS}/`)) continue;
    if (status === 'D') actions.push({ op: 'delete', key: keyFor(file) });
    else if (/^[AMT]/.test(status)) actions.push({ op: 'put', file, key: keyFor(file) });
  }
  return actions;
}

function listDirFiles(dir, prefix) {
  const out = [];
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

function listAllFiles(dir = path.join(ROOT, DATASETS)) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...listAllFiles(full));
    else out.push(path.relative(ROOT, full).split(path.sep).join('/'));
  }
  return out.map((file) => ({ op: 'put', file, key: keyFor(file) }));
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

function uploadPut(action, dryRun, staging) {
  const absolute = action.abs ?? path.join(ROOT, action.file);
  const gz = path.join(staging, `${Math.random().toString(36).slice(2)}.gz`);
  const body = zlib.gzipSync(fs.readFileSync(absolute), { level: 6 });
  const args = [
    's3', 'cp', gz, `s3://${process.env.R2_BUCKET}/${action.key}`,
    '--endpoint-url', endpoint(),
    '--content-type', 'application/json',
    '--content-encoding', 'gzip',
    '--only-show-errors',
  ];
  if (dryRun) {
    console.log(`PUT ${action.key} (${body.length} bytes gzipped)`);
    return true;
  }
  fs.writeFileSync(gz, body);
  const result = spawnSync('aws', args, { env: awsEnv(), encoding: 'utf8' });
  fs.rmSync(gz, { force: true });
  if (result.status !== 0) {
    console.error(`FAILED PUT ${action.key}: ${result.stderr || result.error?.message}`);
    return false;
  }
  return true;
}

function uploadDelete(action, dryRun) {
  if (dryRun) {
    console.log(`DELETE ${action.key}`);
    return true;
  }
  const result = spawnSync('aws', [
    's3', 'rm', `s3://${process.env.R2_BUCKET}/${action.key}`,
    '--endpoint-url', endpoint(), '--only-show-errors',
  ], { env: awsEnv(), encoding: 'utf8' });
  if (result.status !== 0) {
    console.error(`FAILED DELETE ${action.key}: ${result.stderr || result.error?.message}`);
    return false;
  }
  return true;
}

function run(actions, { dryRun = false } = {}) {
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-sync-'));
  let ok = 0;
  let failed = 0;
  try {
    for (const action of actions) {
      const done = action.op === 'put' ? uploadPut(action, dryRun, staging) : uploadDelete(action, dryRun);
      if (done) ok += 1;
      else failed += 1;
    }
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
  console.log(`[R2] ${ok} done, ${failed} failed${dryRun ? ' (dry run)' : ''}`);
  return failed;
}

function main(argv) {
  const dryRun = argv.includes('--dry-run');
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
  return run(actions, { dryRun });
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2)) > 0 ? 1 : 0;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}

module.exports = { parseNameStatus, keyFor, listAllFiles, listDirFiles };
