// Trims captures older than the GitHub window only when R2 has them, and never touches
// recent captures, reports, or files R2 is missing.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { planTrim, trimArchive, cutoffDate } = require('../scripts/trim-archive.js');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msd-trim-'));
const write = (rel) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), '{}');
};

write('datasets/forever/2026-01-01/00-00.json'); // old, in R2: removed
write('datasets/forever/2026-01-01/01-00.json'); // old, missing from R2: kept
write('datasets/forever/2026-12-01/00-00.json'); // recent: kept
write('datasets/eu/retail/2026-01-02/05-00.json'); // old, other region, in R2: removed
write('datasets/2025-11-22/07-00.json'); // old legacy folder, in R2: removed
write('datasets/analytics/2026-01-01/report.json'); // report, never considered

const regions = [
  { datasets: 'datasets', flavors: ['forever'] },
  { datasets: 'datasets/eu', flavors: ['retail'] },
];
const now = new Date('2026-12-08T00:00:00Z');

assert.strictEqual(cutoffDate(now, 90, 2), '2026-09-07');
const plan = planTrim({ repoRoot: root, regions, now, retentionDays: 90, marginDays: 2 });
assert.deepStrictEqual(plan.dirs, [
  'datasets/2025-11-22',
  'datasets/eu/retail/2026-01-02',
  'datasets/forever/2026-01-01',
]);
console.log('PASS plan lists only old capture folders, not recent ones or reports');

const inR2 = new Set([
  'datasets/forever/2026-01-01/00-00.json',
  'datasets/eu/retail/2026-01-02/05-00.json',
  'datasets/2025-11-22/07-00.json',
]);
const listKeys = (prefix) => [...inR2].filter((key) => key.startsWith(prefix));

const dry = trimArchive({ repoRoot: root, dirs: plan.dirs, listKeys, dryRun: true });
assert.strictEqual(dry.removed, 3);
assert.ok(fs.existsSync(path.join(root, 'datasets/forever/2026-01-01/00-00.json')), 'dry run deletes nothing');
console.log('PASS dry run reports without deleting');

const result = trimArchive({ repoRoot: root, dirs: plan.dirs, listKeys });
assert.strictEqual(result.removed, 3);
assert.deepStrictEqual(result.missing, ['datasets/forever/2026-01-01/01-00.json']);
assert.strictEqual(result.dirsEmptied, 2);
assert.ok(!fs.existsSync(path.join(root, 'datasets/forever/2026-01-01/00-00.json')), 'file stored in R2 is removed');
assert.ok(fs.existsSync(path.join(root, 'datasets/forever/2026-01-01/01-00.json')), 'file missing from R2 is kept');
assert.ok(fs.existsSync(path.join(root, 'datasets/forever/2026-12-01/00-00.json')), 'recent capture is kept');
assert.ok(fs.existsSync(path.join(root, 'datasets/analytics/2026-01-01/report.json')), 'reports are not touched');
assert.ok(!fs.existsSync(path.join(root, 'datasets/2025-11-22')), 'emptied legacy folder is removed');
console.log('PASS only files confirmed in R2 are removed from git');

fs.rmSync(root, { recursive: true, force: true });
