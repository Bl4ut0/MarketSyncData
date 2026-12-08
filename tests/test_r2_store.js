// R2 system-of-record helpers: gzip-aware reads, merged region indexes, the keys each job pulls,
// changed-file detection for uploads, and stale analytics pruning. No network calls.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { readJson, readRegionIndexes } = require('../scripts/json-io.js');
const {
  changedFiles, hourCaptureKeys, metadataKeys, staleAnalyticsPrefixes, windowDates, PULLED_TIME,
} = require('../scripts/r2-store.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'msd-r2-store-'));
const write = (rel, content) => {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
};

// readJson handles plain and gzipped files.
const plain = write('plain.json', JSON.stringify({ a: 1 }));
const gz = write('gz.json', zlib.gzipSync(JSON.stringify({ b: 2 })));
assert.deepStrictEqual(readJson(plain), { a: 1 });
assert.deepStrictEqual(readJson(gz), { b: 2 });
console.log('PASS readJson reads plain and gzipped JSON');

// readRegionIndexes merges every region's index under the US datasets folder.
write('datasets/index.json', JSON.stringify({ lastUpdated: '2026-12-07T10:00:00Z', blocks: [{ path: 'datasets/retail/2026-12-07/10-00.json' }] }));
write('datasets/eu/index.json', zlib.gzipSync(JSON.stringify({ lastUpdated: '2026-12-07T11:00:00Z', blocks: [{ path: 'datasets/eu/retail/2026-12-07/10-00.json' }] })));
const merged = readRegionIndexes(path.join(tmp, 'datasets'));
assert.deepStrictEqual(merged.blocks.map((b) => b.path), [
  'datasets/retail/2026-12-07/10-00.json',
  'datasets/eu/retail/2026-12-07/10-00.json',
]);
assert.strictEqual(merged.lastUpdated, '2026-12-07T11:00:00Z');
console.log('PASS region indexes merge, gzipped or not, with the newest lastUpdated');

// The window covers today and the N days before it.
const dates = windowDates(new Date('2026-12-08T05:00:00Z'), 2);
assert.deepStrictEqual(dates, ['2026-12-08', '2026-12-07', '2026-12-06']);
console.log('PASS window dates count back from today');

// Hour keys: current and previous hour per harvested region flavor, with region prefixes.
const hourKeys = hourCaptureKeys(new Date('2026-12-08T00:30:00Z'));
assert.ok(hourKeys.includes('datasets/forever/2026-12-08/00-00.json'));
assert.ok(hourKeys.includes('datasets/forever/2026-12-07/23-00.json'), 'previous hour crosses midnight');
assert.ok(hourKeys.includes('datasets/eu/retail/2026-12-08/00-00.json'));
assert.ok(!hourKeys.some((k) => k.includes('/anniversary/')), 'flavors without an auction API are not pulled');
assert.ok(metadataKeys().includes('datasets/eu/index.json'));
assert.ok(metadataKeys().includes('datasets/kr/forever/catalog.json'));
console.log('PASS pull-state keys cover every region index, catalog and hour capture');

// changedFiles: pulled files (old mtime) are skipped, files written after the marker are listed.
const root = path.join(tmp, 'repo');
const pulled = write('repo/datasets/index.json', '{}');
fs.utimesSync(pulled, PULLED_TIME, PULLED_TIME);
const markerMs = Date.now() - 1000;
write('repo/datasets/forever/2026-12-08/00-00.json', '{}');
assert.deepStrictEqual(changedFiles(markerMs, root), ['datasets/forever/2026-12-08/00-00.json']);
console.log('PASS only files written after the marker are uploaded');

// staleAnalyticsPrefixes keeps revisions the index references and lists the rest.
const index = { blocks: [
  { flavor: 'forever', analytics: { revision: 'aaa' } },
  { flavor: 'forever', analytics: { revision: 'bbb' } },
  { flavor: 'retail' },
] };
const keys = [
  'datasets/analytics/v2/forever/aaa/pvp/Horde/24.json',
  'datasets/analytics/v2/forever/bbb/pvp/Horde/24.json',
  'datasets/analytics/v2/forever/old/pvp/Horde/24.json',
  'datasets/analytics/v2/forever/old/pvp/Horde/168.json',
  'datasets/analytics/v2/retail/zzz/region/Commodities/24.json',
];
assert.deepStrictEqual(staleAnalyticsPrefixes(keys, index), [
  'datasets/analytics/v2/forever/old/',
  'datasets/analytics/v2/retail/zzz/',
]);
console.log('PASS stale analytics revisions are listed; referenced ones are kept');

fs.rmSync(tmp, { recursive: true, force: true });
