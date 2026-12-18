// R2 is the system of record for MarketSync data. GitHub keeps the code; each Actions job pulls
// only the data files it needs from R2 and uploads what it changes.
//
// Keys mirror repo paths (datasets/..., datasets/eu/...). Objects are gzipped with
// Content-Encoding: gzip (scripts/r2-sync.js). Pulled files get an old modification time
// (2000-01-01), so `push-changes` uploads only the files a job writes.
//
//   node scripts/r2-store.js pull-state              each region's index and catalogs, the current
//                                                    and previous hour captures (hour check and
//                                                    harvest dedupe), and each newest capture
//   node scripts/r2-store.js pull-analytics          the history samples prepare-analytics reads
//   node scripts/r2-store.js pull-window [--days N]  capture folders of the last N days (default 92),
//                                                    kept gzipped, plus indexes and catalogs
//   node scripts/r2-store.js push-changes --since <file>   upload datasets/ files changed after <file>;
//                                                    index files go last, only once the rest is stored
//   node scripts/r2-store.js prune-analytics         delete report revisions the index no longer uses
//   node scripts/r2-store.js pull-file <key> <file>  download one key (gunzipped) to <file>, if present
//   node scripts/r2-store.js pull-summaries          the daily summaries a pending weekly summary needs
//   node scripts/r2-store.js retire-captures --plan <file>   drop captures past the hourly retention
//                                                    from the indexes; list their keys in <file>
//   node scripts/r2-store.js prune-summaries --plan <file>   drop dailies past the daily retention from
//                                                    the summary indexes; list their keys in <file>
//   node scripts/r2-store.js delete-keys <file>      delete the keys listed in <file> (after the upload)
//   node scripts/r2-store.js verify [--fix]          every tracked datasets/ file must be in R2
//   add --dry-run to list what would be pulled or pushed without calling aws
//
// Needs the AWS CLI and R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, CF_ACCOUNT_ID, R2_BUCKET.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { spawn, spawnSync } = require('node:child_process');
const regions = require('./regions');
const { isGzip, readJson } = require('./json-io');

const ROOT = path.join(__dirname, '..');
const PULLED_TIME = new Date('2000-01-01T00:00:00Z');
const CONCURRENCY = Math.max(1, parseInt(process.env.R2_STORE_CONCURRENCY || '12', 10) || 12);

function awsEnv() {
  return {
    ...process.env,
    AWS_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY,
    AWS_DEFAULT_REGION: 'auto',
    AWS_EC2_METADATA_DISABLED: 'true',
  };
}

const endpoint = () => `https://${process.env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`;

function requireEnv() {
  const missing = ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'CF_ACCOUNT_ID', 'R2_BUCKET'].filter((name) => !process.env[name]);
  if (missing.length) throw new Error(`Missing ${missing.join(', ')}`);
}

function runAws(args) {
  return new Promise((resolve) => {
    const child = spawn('aws', [...args, '--endpoint-url', endpoint()], { env: awsEnv() });
    let stderr = '';
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (error) => resolve({ code: 1, stderr: error.message }));
    child.on('close', (code) => resolve({ code, stderr }));
  });
}

async function pool(items, limit, worker) {
  const results = new Array(items.length);
  let next = 0;
  const lanes = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await worker(items[i]);
    }
  });
  await Promise.all(lanes);
  return results;
}

function markPulled(file) {
  fs.utimesSync(file, PULLED_TIME, PULLED_TIME);
}

/** Downloads one key to its repo path (or `target`), gunzipped. Returns false when R2 has no such key. */
async function pullKey(key, staging, target = path.join(ROOT, key)) {
  const temp = path.join(staging, `${Math.random().toString(36).slice(2)}.part`);
  const { code, stderr } = await runAws(['s3', 'cp', `s3://${process.env.R2_BUCKET}/${key}`, temp, '--only-show-errors']);
  if (code !== 0) {
    if (/404|Not Found|NoSuchKey|does not exist/i.test(stderr)) return false;
    throw new Error(`R2 pull failed for ${key}: ${stderr.trim()}`);
  }
  const buffer = fs.readFileSync(temp);
  fs.rmSync(temp, { force: true });
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, isGzip(buffer) ? zlib.gunzipSync(buffer) : buffer);
  markPulled(target);
  return true;
}

async function pullKeys(keys, { dryRun = false, label = 'files' } = {}) {
  const unique = [...new Set(keys)];
  if (dryRun) {
    for (const key of unique) console.log(`PULL ${key}`);
    return { pulled: unique.length, missing: 0 };
  }
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-store-'));
  try {
    const found = await pool(unique, CONCURRENCY, (key) => pullKey(key, staging));
    const pulled = found.filter(Boolean).length;
    console.log(`[R2] Pulled ${pulled} ${label}, ${unique.length - pulled} not in R2.`);
    return { pulled, missing: unique.length - pulled };
  } finally {
    fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** "datasets/eu" -> keys and folders for each region. */
function regionRoots() {
  return regions.regionIds().map((id) => ({
    id,
    prefix: regions.datasetPrefix(id),
    flavors: regions.regionFlavors(id),
    harvested: regions.regionFlavors(id).filter(regions.harvestsFromApi),
  }));
}

function hourKey(prefix, flavor, when) {
  const iso = when.toISOString();
  return `${prefix}/${flavor}/${iso.slice(0, 10)}/${iso.slice(11, 13)}-00.json`;
}

/** Index, catalog and summary index keys for every region. */
function metadataKeys() {
  const keys = [];
  for (const root of regionRoots()) {
    keys.push(`${root.prefix}/index.json`);
    for (const flavor of root.flavors) {
      keys.push(`${root.prefix}/${flavor}/catalog.json`, `${root.prefix}/${flavor}/summary/index.json`);
    }
  }
  return keys;
}

/** The current and previous UTC hour capture of every harvested region flavor. */
function hourCaptureKeys(now = new Date()) {
  const before = new Date(now.getTime() - 3600 * 1000);
  const keys = [];
  for (const root of regionRoots()) {
    for (const flavor of root.harvested) keys.push(hourKey(root.prefix, flavor, now), hourKey(root.prefix, flavor, before));
  }
  return keys;
}

/** The newest live capture of each region flavor, from the local indexes. */
function newestCaptureKeys() {
  const keys = [];
  for (const root of regionRoots()) {
    const file = path.join(ROOT, root.prefix, 'index.json');
    if (!fs.existsSync(file)) continue;
    const newest = new Map();
    for (const block of readJson(file).blocks ?? []) {
      if (block.simulated || !block.flavor || typeof block.path !== 'string') continue;
      const current = newest.get(block.flavor);
      if (!current || block.timestamp > current.timestamp) newest.set(block.flavor, block);
    }
    for (const block of newest.values()) keys.push(block.path);
  }
  return keys;
}

/** The capture keys prepare-analytics samples, using the same selection as the engine. */
function analyticsSampleKeys() {
  const { parseDatasetIndex, HISTORY_RANGES, MAX_ANALYTICS_CAPTURES, selectHistoryBlocks } = require('./analytics-engine.cjs');
  const file = path.join(ROOT, 'datasets', 'index.json');
  if (!fs.existsSync(file)) return [];
  const { blocks, latestLiveByFlavor } = parseDatasetIndex(readJson(file), { includeSimulated: false });
  const keys = [];
  for (const anchor of Object.values(latestLiveByFlavor)) {
    for (const hours of HISTORY_RANGES) {
      for (const block of selectHistoryBlocks(blocks, anchor, hours).slice(0, MAX_ANALYTICS_CAPTURES)) keys.push(block.path);
    }
  }
  return keys.filter((key) => !fs.existsSync(path.join(ROOT, key)));
}

/** YYYY-MM-DD for today and the `days` days before it (UTC). */
function windowDates(now, days) {
  return Array.from({ length: days + 1 }, (_, i) => new Date(now.getTime() - i * 86_400_000).toISOString().slice(0, 10));
}

/** Downloads each region flavor's date folders in the window, keeping the gzipped bytes. */
async function pullWindow({ days = 92, now = new Date(), dryRun = false } = {}) {
  const dates = windowDates(now, days);
  const includes = dates.flatMap((date) => ['--include', `${date}/*`]);
  const jobs = [];
  for (const root of regionRoots()) {
    for (const flavor of root.flavors) jobs.push(`${root.prefix}/${flavor}`);
  }
  if (dryRun) {
    for (const prefix of jobs) console.log(`SYNC ${prefix}/ (${dates[dates.length - 1]} .. ${dates[0]})`);
    return jobs.length;
  }
  const results = await pool(jobs, 4, async (prefix) => {
    const local = path.join(ROOT, prefix);
    fs.mkdirSync(local, { recursive: true });
    const { code, stderr } = await runAws(['s3', 'sync', `s3://${process.env.R2_BUCKET}/${prefix}/`, local,
      '--exclude', '*', ...includes, '--only-show-errors']);
    if (code !== 0) throw new Error(`R2 sync failed for ${prefix}: ${stderr.trim()}`);
    return prefix;
  });
  // Synced files keep the R2 upload time; mark them pulled so push-changes skips them.
  let files = 0;
  for (const prefix of results) {
    for (const file of walk(path.join(ROOT, prefix))) {
      markPulled(file);
      files += 1;
    }
  }
  console.log(`[R2] Window ${dates[dates.length - 1]} .. ${dates[0]}: ${files} files across ${results.length} region flavors.`);
  return files;
}

function walk(dir) {
  if (!fs.existsSync(dir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(full));
    else out.push(full);
  }
  return out;
}

/** Repo paths under datasets/ modified after `sinceMs`. */
function changedFiles(sinceMs, root = ROOT) {
  return walk(path.join(root, 'datasets'))
    .filter((file) => fs.statSync(file).mtimeMs > sinceMs)
    .map((file) => path.relative(root, file).split(path.sep).join('/'))
    .sort();
}

/**
 * Uploads data files first and index files (region and summary indexes) only once every data
 * file is stored, so an index never lists a capture or summary that R2 does not have. Captures
 * are retired on the strength of the summary index (retire-captures), so this order matters.
 */
function uploadChanges(paths, options = {}, upload = uploadList) {
  const isIndex = (file) => file.endsWith('/index.json');
  const data = paths.filter((file) => !isIndex(file));
  const indexes = paths.filter(isIndex);
  if (data.length) {
    const status = upload(data, options);
    if (status !== 0) {
      if (indexes.length) console.error(`[R2] Data upload failed; ${indexes.length} index files were not uploaded.`);
      return status;
    }
  }
  return indexes.length || !data.length ? upload(indexes, options) : 0;
}

function writePlan(file, keys) {
  fs.writeFileSync(file, keys.length ? keys.join('\n') + '\n' : '');
}

function readPlan(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

/** Deletes keys one by one (R2 deletes are free). Only datasets/ keys are accepted. */
async function deleteKeys(keys, { dryRun = false } = {}) {
  const bad = keys.filter((key) => !/^datasets\/[A-Za-z0-9_./-]+\.json$/.test(key) || key.includes('..'));
  if (bad.length) throw new Error(`Refusing to delete keys outside datasets/: ${bad.slice(0, 3).join(', ')}`);
  if (dryRun) {
    for (const key of keys) console.log(`DELETE ${key}`);
    return 0;
  }
  const results = await pool(keys, CONCURRENCY, async (key) => {
    const { code, stderr } = await runAws(['s3', 'rm', `s3://${process.env.R2_BUCKET}/${key}`, '--only-show-errors']);
    if (code !== 0) console.error(`[R2] Delete failed for ${key}: ${stderr.trim()}`);
    return code === 0;
  });
  const failed = results.filter((ok) => !ok).length;
  console.log(`[R2] Deleted ${keys.length - failed} keys, ${failed} failed.`);
  return failed ? 1 : 0;
}

function planArg(argv, command) {
  const index = argv.indexOf('--plan');
  if (index < 0 || !argv[index + 1]) throw new Error(`${command} needs --plan <file>`);
  return argv[index + 1];
}

function uploadList(paths, { dryRun = false } = {}) {
  if (paths.length === 0) {
    console.log('[R2] No dataset changes to upload.');
    return 0;
  }
  const list = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-push-')), 'changes.txt');
  fs.writeFileSync(list, paths.map((p) => `A\t${p}`).join('\n') + '\n');
  const args = [path.join(__dirname, 'r2-sync.js'), '--list', list, ...(dryRun ? ['--dry-run'] : [])];
  const result = spawnSync(process.execPath, args, { stdio: 'inherit' });
  fs.rmSync(path.dirname(list), { recursive: true, force: true });
  return result.status ?? 1;
}

function trackedDataFiles() {
  const result = spawnSync('git', ['ls-files', '--', 'datasets'], { cwd: ROOT, encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`git ls-files failed: ${result.stderr}`);
  return result.stdout.split(/\r?\n/).filter(Boolean);
}

function listBucketKeys(prefix) {
  const result = spawnSync('aws', ['s3api', 'list-objects-v2', '--bucket', process.env.R2_BUCKET, '--prefix', prefix,
    '--query', 'Contents[].Key', '--output', 'json', '--endpoint-url', endpoint()], { encoding: 'utf8', env: awsEnv(), maxBuffer: 256 * 1024 * 1024 });
  if (result.status !== 0) throw new Error(`R2 list failed: ${result.stderr || result.error?.message}`);
  const parsed = JSON.parse(result.stdout.trim() || 'null');
  return Array.isArray(parsed) ? parsed : [];
}

/**
 * Analytics report revisions in R2 that no index block references any more. prepare-analytics
 * keeps the current and previous revision in the index; every other revision folder is stale.
 * `keys` are R2 keys under datasets/analytics/v2/; returns "datasets/analytics/v2/<flavor>/<rev>/".
 */
function staleAnalyticsPrefixes(keys, index) {
  const referenced = new Set();
  for (const block of index.blocks ?? []) {
    if (block.analytics?.revision && block.flavor) referenced.add(`${block.flavor}/${block.analytics.revision}`);
  }
  const stale = new Set();
  for (const key of keys) {
    const match = /^datasets\/analytics\/v2\/([^/]+)\/([^/]+)\//.exec(key);
    if (match && !referenced.has(`${match[1]}/${match[2]}`)) stale.add(`datasets/analytics/v2/${match[1]}/${match[2]}/`);
  }
  return [...stale].sort();
}

async function main(argv) {
  const command = argv[0];
  const dryRun = argv.includes('--dry-run');
  if (!dryRun) requireEnv();
  switch (command) {
    case 'pull-state': {
      await pullKeys([...metadataKeys(), ...hourCaptureKeys()], { dryRun, label: 'index, catalog and hour files' });
      if (!dryRun) await pullKeys(newestCaptureKeys().filter((key) => !fs.existsSync(path.join(ROOT, key))), { label: 'newest captures' });
      return 0;
    }
    case 'pull-analytics':
      await pullKeys(analyticsSampleKeys(), { dryRun, label: 'analytics samples' });
      return 0;
    case 'pull-window': {
      const daysIndex = argv.indexOf('--days');
      const days = daysIndex >= 0 ? parseInt(argv[daysIndex + 1], 10) : 92;
      await pullKeys(metadataKeys(), { dryRun, label: 'index and catalog files' });
      await pullWindow({ days, dryRun });
      return 0;
    }
    case 'push-changes': {
      const sinceIndex = argv.indexOf('--since');
      if (sinceIndex < 0 || !argv[sinceIndex + 1]) throw new Error('push-changes needs --since <marker file>');
      const sinceMs = fs.statSync(argv[sinceIndex + 1]).mtimeMs;
      return uploadChanges(changedFiles(sinceMs), { dryRun });
    }
    case 'prune-analytics': {
      const file = path.join(ROOT, 'datasets', 'index.json');
      if (!fs.existsSync(file)) throw new Error('prune-analytics needs datasets/index.json (run after the harvest)');
      const index = readJson(file);
      // Never prune from an index that lost its analytics manifests (a failed analytics step).
      if (!(index.blocks ?? []).some((block) => block.analytics?.revision)) {
        console.log('[R2] Index has no analytics revisions; nothing pruned.');
        return 0;
      }
      const stale = staleAnalyticsPrefixes(listBucketKeys('datasets/analytics/v2/'), index);
      for (const prefix of stale) {
        if (dryRun) { console.log(`DELETE ${prefix}`); continue; }
        const { code, stderr } = await runAws(['s3', 'rm', `s3://${process.env.R2_BUCKET}/${prefix}`, '--recursive', '--only-show-errors']);
        if (code !== 0) throw new Error(`R2 prune failed for ${prefix}: ${stderr.trim()}`);
      }
      console.log(`[R2] Pruned ${stale.length} stale analytics revisions.`);
      return 0;
    }
    case 'pull-file': {
      const [key, target] = argv.slice(1).filter((arg) => arg !== '--dry-run');
      if (!key || !target) throw new Error('pull-file needs <key> <file>');
      if (dryRun) { console.log(`PULL ${key} -> ${target}`); return 0; }
      const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-store-'));
      try {
        const found = await pullKey(key, staging, path.resolve(target));
        console.log(found ? `[R2] Pulled ${key}.` : `[R2] ${key} is not in R2.`);
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
      return 0;
    }
    case 'pull-history': {
      // The previous history shard of every region and edition in a price manifest, so the hourly
      // build can add the new capture to each (scripts/build-prices.js).
      const [manifestFile, target] = argv.slice(1);
      if (!manifestFile || !target) throw new Error('pull-history needs <manifest file> <dir>');
      if (dryRun) { console.log(`PULL history shards into ${target}`); return 0; }
      const manifest = fs.existsSync(manifestFile) ? readJson(manifestFile) : { regions: {} };
      const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-history-'));
      let pulled = 0;
      try {
        for (const key of Object.keys(manifest.regions ?? {})) {
          const [flavor, region] = key.split('/');
          if (!flavor || !region || !/^[A-Za-z0-9_-]+$/.test(flavor) || !/^[a-z]{2}$/.test(region)) continue;
          for (let n = 0; n < 16; n += 1) {
            const shardKey = `prices/v2/history/${flavor}/${region}/shard-${n}.json`;
            if (await pullKey(shardKey, staging, path.join(path.resolve(target), shardKey))) pulled += 1;
          }
        }
      } finally {
        fs.rmSync(staging, { recursive: true, force: true });
      }
      console.log(`[R2] Pulled ${pulled} history shards.`);
      return 0;
    }
    case 'pull-summaries': {
      const { pendingWeekDailyKeys } = require('./build-summaries');
      const keys = pendingWeekDailyKeys().filter((key) => !fs.existsSync(path.join(ROOT, key)));
      await pullKeys(keys, { dryRun, label: 'daily summaries for pending weeks' });
      return 0;
    }
    case 'retire-captures': {
      const plan = planArg(argv, command);
      const { retireCaptures, HOURLY_DAYS } = require('./build-summaries');
      const keys = retireCaptures();
      writePlan(plan, keys);
      console.log(`[R2] ${keys.length} captures older than ${HOURLY_DAYS} days are covered by daily summaries and retired.`);
      return 0;
    }
    case 'prune-summaries': {
      const plan = planArg(argv, command);
      const { pruneDailySummaries, DAILY_DAYS } = require('./build-summaries');
      const keys = pruneDailySummaries();
      writePlan(plan, keys);
      console.log(`[R2] ${keys.length} daily summaries older than ${DAILY_DAYS} days are covered by weekly summaries and pruned.`);
      return 0;
    }
    case 'delete-keys': {
      const file = argv[1];
      if (!file) throw new Error('delete-keys needs <file>');
      const keys = readPlan(file);
      if (!keys.length) { console.log('[R2] Nothing to delete.'); return 0; }
      return deleteKeys(keys, { dryRun });
    }
    case 'verify': {
      const stored = new Set(listBucketKeys('datasets/'));
      const missing = trackedDataFiles().filter((file) => !stored.has(file));
      console.log(`[R2] ${stored.size} objects under datasets/; ${missing.length} tracked files missing from R2.`);
      for (const file of missing.slice(0, 20)) console.log(`[R2] Missing: ${file}`);
      if (missing.length && argv.includes('--fix')) {
        if (uploadChanges(missing) !== 0) return 1;
        const after = new Set(listBucketKeys('datasets/'));
        const still = missing.filter((file) => !after.has(file));
        console.log(`[R2] After upload: ${still.length} still missing.`);
        return still.length ? 1 : 0;
      }
      return missing.length ? 1 : 0;
    }
    default:
      throw new Error('Usage: r2-store.js pull-state | pull-analytics | pull-window [--days N] | push-changes --since <file> | prune-analytics | pull-file <key> <file> | pull-history <manifest> <dir> | pull-summaries | retire-captures --plan <file> | prune-summaries --plan <file> | delete-keys <file> | verify [--fix]');
  }
}

if (require.main === module) {
  main(process.argv.slice(2))
    .then((code) => { process.exitCode = code; })
    .catch((error) => { console.error(`[R2] ${error.message}`); process.exitCode = 1; });
}

module.exports = { changedFiles, uploadChanges, readPlan, hourCaptureKeys, metadataKeys, newestCaptureKeys, staleAnalyticsPrefixes, windowDates, regionRoots, PULLED_TIME };
