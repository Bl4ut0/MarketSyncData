// Daily and weekly summaries, capture retirement and daily pruning (scripts/build-summaries.js),
// and the upload order that keeps indexes behind their data (scripts/r2-store.js). No network.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const {
  isoWeek, weekDates, mergeMarkets, buildSummaries, pendingWeekDailyKeys, retireCaptures, pruneDailySummaries,
} = require('../scripts/build-summaries.js');
const { uploadChanges } = require('../scripts/r2-store.js');

// ISO weeks, including the year boundary.
assert.strictEqual(isoWeek('2021-01-03'), '2020-W53');
assert.strictEqual(isoWeek('2021-01-04'), '2021-W01');
assert.strictEqual(isoWeek('2026-12-01'), '2026-W49');
assert.deepStrictEqual(weekDates('2020-W53'), ['2020-12-28', '2020-12-29', '2020-12-30', '2020-12-31', '2021-01-01', '2021-01-02', '2021-01-03']);
assert.deepStrictEqual(weekDates('2026-W49')[0], '2026-11-30');
console.log('PASS ISO weeks run Monday to Sunday across the year boundary');

// Merging weights averages by samples.
const merged = mergeMarkets({}, { 'pvp@Horde': { 1: [10, 30, 20, 4, 1] } });
mergeMarkets(merged, { 'pvp@Horde': { 1: [5, 15, 10, 8, 3] } });
assert.deepStrictEqual(merged['pvp@Horde'][1], [5, 30, 13, 7, 4]);
console.log('PASS merged summaries keep the range and weight averages by samples');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'msd-summaries-'));
const write = (rel, value, gzip = false) => {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const body = JSON.stringify(value);
  fs.writeFileSync(file, gzip ? zlib.gzipSync(body) : body);
};
const capture = (prices) => ({ rulesets: { pvp: { Horde: Object.fromEntries(Object.entries(prices).map(([k, [p, q]]) => [k, { minPrice: p, totalQty: q }])) } } });
const block = (date, hour, extra = {}) => ({ flavor: 'forever', date, hour, path: `datasets/forever/${date}/${hour}-00.json`, timestamp: Date.parse(`${date}T${hour}:00:00Z`) / 1000, simulated: false, ...extra });

// 2026-12-01: two captures (one gzipped, as pull-window leaves them). 2026-12-02: one capture is
// not in R2, so the summary records the gap. 2026-12-03 has no capture on disk (outside the
// pulled window) and is not built. 2026-12-08 is today and not finished.
write('datasets/forever/2026-12-01/10-00.json', capture({ 100: [50, 2], 200: [7, 10] }), true);
write('datasets/forever/2026-12-01/11-00.json', capture({ 100: [70, 4], 200: [0, 0] }));
write('datasets/forever/2026-12-02/10-00.json', capture({ 100: [60, 1] }));
write('datasets/forever/2026-12-08/01-00.json', capture({ 100: [99, 1] }));
write('datasets/index.json', { lastUpdated: null, blocks: [
  { date: '2026-11-22', hour: '08', path: 'datasets/2026-11-22/08-00.json', simulated: false },
  block('2026-12-01', '10'), block('2026-12-01', '11'),
  block('2026-12-02', '10'), block('2026-12-02', '11'),
  block('2026-12-03', '10'),
  block('2026-12-08', '01'),
] });

const result = buildSummaries({ root, now: new Date('2026-12-08T07:40:00Z') });
assert.strictEqual(result.daily, 2, 'finished days with captures on disk are built');
assert.strictEqual(result.weekly, 1, 'week 49 (Nov 30 - Dec 6) is finished');
const partial = JSON.parse(fs.readFileSync(path.join(root, 'datasets/forever/summary/daily/2026-12-02.json'), 'utf8'));
assert.deepStrictEqual([partial.captures, partial.missing], [1, 1], 'a capture missing from R2 is recorded');
const daily = JSON.parse(fs.readFileSync(path.join(root, 'datasets/forever/summary/daily/2026-12-01.json'), 'utf8'));
assert.deepStrictEqual([daily.captures, daily.missing], [2, 0]);
assert.deepStrictEqual(daily.markets['pvp@Horde'], { 100: [50, 70, 60, 3, 2], 200: [7, 7, 7, 10, 1] }, 'unpriced entries are left out');
const weekly = JSON.parse(fs.readFileSync(path.join(root, 'datasets/forever/summary/weekly/2026-W49.json'), 'utf8'));
assert.deepStrictEqual(weekly.dates, ['2026-12-01', '2026-12-02']);
assert.strictEqual(weekly.captures, 3);
assert.deepStrictEqual(weekly.markets['pvp@Horde'], { 100: [50, 70, 60, 2, 3], 200: [7, 7, 7, 10, 1] });
const summaryIndex = JSON.parse(fs.readFileSync(path.join(root, 'datasets/forever/summary/index.json'), 'utf8'));
assert.deepStrictEqual([summaryIndex.daily, summaryIndex.weekly], [['2026-12-01', '2026-12-02'], ['2026-W49']]);
console.log('PASS finished days and weeks are summarised; days without captures and today wait');

// A second run builds nothing new.
assert.strictEqual(buildSummaries({ root, now: new Date('2026-12-08T08:00:00Z') }).daily, 0);
console.log('PASS summaries already listed are not rebuilt');

// A pending week needs its dailies on disk; pull-summaries lists the missing ones.
fs.rmSync(path.join(root, 'datasets/forever/summary/daily/2026-12-01.json'));
summaryIndex.weekly = [];
write('datasets/forever/summary/index.json', summaryIndex);
assert.deepStrictEqual(pendingWeekDailyKeys(root, new Date('2026-12-08T08:00:00Z')), [
  'datasets/forever/summary/daily/2026-12-01.json', 'datasets/forever/summary/daily/2026-12-02.json',
]);
console.log('PASS pull-summaries asks for the dailies of a pending week');
summaryIndex.weekly = ['2026-W49'];
write('datasets/forever/summary/index.json', summaryIndex);

// Retirement after 90 days: covered days and the flavorless first-day block go; 2026-12-03,
// which has no summary, stays.
const retired = retireCaptures({ root, now: new Date('2027-03-15T00:00:00Z'), days: 90 });
assert.deepStrictEqual(retired.sort(), [
  'datasets/2026-11-22/08-00.json',
  'datasets/forever/2026-12-01/10-00.json',
  'datasets/forever/2026-12-01/11-00.json',
  'datasets/forever/2026-12-02/10-00.json',
  'datasets/forever/2026-12-02/11-00.json',
]);
const index = JSON.parse(fs.readFileSync(path.join(root, 'datasets/index.json'), 'utf8'));
assert.deepStrictEqual(index.blocks.map((b) => `${b.date} ${b.hour}`), ['2026-12-03 10', '2026-12-08 01']);
assert.deepStrictEqual(retireCaptures({ root, now: new Date('2026-12-08T00:00:00Z'), days: 90 }), [], 'nothing is 90 days old yet');
console.log('PASS captures past 90 days are retired only when their day has a summary');

// Daily pruning after 365 days, only when the week's summary exists.
const pruned = pruneDailySummaries({ root, now: new Date('2027-12-10T00:00:00Z'), days: 365 });
assert.deepStrictEqual(pruned, ['datasets/forever/summary/daily/2026-12-01.json', 'datasets/forever/summary/daily/2026-12-02.json']);
assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(root, 'datasets/forever/summary/index.json'), 'utf8')).daily, []);
console.log('PASS dailies past a year are pruned once their week is summarised');

// Index files upload only after every data file is stored.
const calls = [];
const ok = (paths) => { calls.push(paths); return 0; };
assert.strictEqual(uploadChanges(['datasets/index.json', 'datasets/forever/summary/index.json', 'datasets/forever/2026-12-08/01-00.json'], {}, ok), 0);
assert.deepStrictEqual(calls, [['datasets/forever/2026-12-08/01-00.json'], ['datasets/index.json', 'datasets/forever/summary/index.json']]);
calls.length = 0;
assert.strictEqual(uploadChanges(['datasets/index.json', 'datasets/forever/x.json'], {}, (paths) => { calls.push(paths); return 1; }), 1);
assert.deepStrictEqual(calls, [['datasets/forever/x.json']], 'a failed data upload keeps the index back');
console.log('PASS indexes upload after their data, and not at all if the data fails');

fs.rmSync(root, { recursive: true, force: true });
