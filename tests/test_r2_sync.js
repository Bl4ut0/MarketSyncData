// Checks which files the R2 sync uploads and deletes, without calling AWS (--dry-run).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { parseNameStatus, keyFor, listAllFiles } = require('../scripts/r2-sync.js');

const actions = parseNameStatus([
  'M\tdatasets/index.json',
  'A\tdatasets/forever/2026-12-07/07-00.json',
  'D\tdatasets/analytics/v2/forever/old/us/pvp/Horde/24.json',
  'M\tMarketSyncData/forever.lua',
  'M\tREADME.md',
].join('\n'));

assert.deepStrictEqual(actions, [
  { op: 'put', file: 'datasets/index.json', key: 'datasets/index.json' },
  { op: 'put', file: 'datasets/forever/2026-12-07/07-00.json', key: 'datasets/forever/2026-12-07/07-00.json' },
  { op: 'delete', key: 'datasets/analytics/v2/forever/old/us/pvp/Horde/24.json' },
]);
assert.strictEqual(keyFor('datasets\\timing\\v1\\forever\\pvp\\Horde.json'), 'datasets/timing/v1/forever/pvp/Horde.json');
console.log('PASS only dataset paths are synced, deletes are kept, keys mirror repo paths');

const listFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'r2-list-')), 'changes.txt');
fs.writeFileSync(listFile, 'M\tdatasets/index.json\nD\tdatasets/analytics/v2/old.json\nD\tdatasets/forever/2026-01-01/00-00.json\n');
const run = spawnSync(process.execPath, [path.join(__dirname, '../scripts/r2-sync.js'), '--list', listFile, '--dry-run'], {
  encoding: 'utf8',
});
assert.strictEqual(run.status, 0, run.stderr);
assert.ok(run.stdout.includes('PUT datasets/index.json'), run.stdout);
assert.ok(run.stdout.includes('DELETE datasets/analytics/v2/old.json'), run.stdout);
assert.ok(!run.stdout.includes('DELETE datasets/forever/'), 'captures removed from git stay in R2: ' + run.stdout);
console.log('PASS dry run lists the planned uploads and deletes');
fs.rmSync(path.dirname(listFile), { recursive: true, force: true });

// --dir uploads a local tree under a key prefix (used for the price shards).
const shardDir = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-dir-'));
fs.mkdirSync(path.join(shardDir, 'prices', 'v1', 'forever', 'us'), { recursive: true });
fs.writeFileSync(path.join(shardDir, 'prices', 'v1', 'forever', 'us', 'shard-7.json'), '{}');
const dirRun = spawnSync(process.execPath, [path.join(__dirname, '../scripts/r2-sync.js'), '--dir', shardDir, '--prefix', '', '--dry-run'], {
  encoding: 'utf8',
});
assert.strictEqual(dirRun.status, 0, dirRun.stderr);
assert.ok(dirRun.stdout.includes('PUT prices/v1/forever/us/shard-7.json'), dirRun.stdout);
console.log('PASS --dir uploads a tree under the given key prefix');
fs.rmSync(shardDir, { recursive: true, force: true });

// listAllFiles recurses nested directories cleanly (used by --all backfill).
const allRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'r2-all-'));
fs.mkdirSync(path.join(allRoot, 'datasets', 'forever', '2026-12-07'), { recursive: true });
fs.mkdirSync(path.join(allRoot, 'datasets', 'eu', 'retail', '2026-12-07'), { recursive: true });
fs.writeFileSync(path.join(allRoot, 'datasets', 'index.json'), '{}');
fs.writeFileSync(path.join(allRoot, 'datasets', 'forever', '2026-12-07', '07-00.json'), '{}');
fs.writeFileSync(path.join(allRoot, 'datasets', 'eu', 'retail', '2026-12-07', '07-00.json'), '{}');
const allActions = listAllFiles(path.join(allRoot, 'datasets'), allRoot)
  .sort((a, b) => a.key.localeCompare(b.key));
assert.deepStrictEqual(allActions, [
  { op: 'put', file: 'datasets/eu/retail/2026-12-07/07-00.json', key: 'datasets/eu/retail/2026-12-07/07-00.json' },
  { op: 'put', file: 'datasets/forever/2026-12-07/07-00.json', key: 'datasets/forever/2026-12-07/07-00.json' },
  { op: 'put', file: 'datasets/index.json', key: 'datasets/index.json' },
]);
console.log('PASS listAllFiles handles nested dataset directories without double-wrapping');
fs.rmSync(allRoot, { recursive: true, force: true });