// Daily and weekly price summaries, the long-term record once hourly captures age out.
//
// Retention tiers (R2 is the system of record, see scripts/r2-store.js):
//   hourly captures   kept HOURLY_DAYS (90) days, then retired by `r2-store.js retire-captures`
//                     once the day's summary is stored
//   daily summaries   kept DAILY_DAYS (180) days, then pruned by `r2-store.js prune-summaries`
//                     once the week's summary is stored
//   weekly summaries  kept for good
//
// Measured on US captures (2026-11-24): a day's summary is about 5% of that day's hourly
// captures (1.65 MB against 32 MB gzipped). Across four regions that is about 7.6 GB of hourly
// captures, 0.8 GB of dailies and 0.3 GB of weeklies a year, inside R2's 10 GB free tier.
// A year of dailies would add another 0.8 GB, so raise DAILY_RETENTION_DAYS only with that headroom.
//
// Layout, next to the captures of each region flavor (US has no region folder):
//   datasets[/<region>]/<flavor>/summary/index.json            { daily: [dates], weekly: [weeks] }
//   datasets[/<region>]/<flavor>/summary/daily/<YYYY-MM-DD>.json
//   datasets[/<region>]/<flavor>/summary/weekly/<YYYY>-W<ww>.json   (ISO week, Monday to Sunday)
//
// Each summary holds, per market ("<ruleset or realm>@<faction>", the pack partition key without
// the region prefix) and item key, the array [min, max, avg, avgQty, samples]: the lowest,
// highest and mean minimum buyout over the captures that listed the item, its mean listed
// quantity, and how many captures listed it. Weekly values are merged from the dailies,
// weighting averages by samples.
//
// The job runs daily after `r2-store.js pull-window` (captures) and `pull-summaries` (the
// dailies a pending week needs). It builds every finished day that has no summary yet, then
// every finished ISO week whose dailies are all present.
//
//   node scripts/build-summaries.js
const fs = require('node:fs');
const path = require('node:path');
const regions = require('./regions');
const { readJson } = require('./json-io');

const ROOT = path.join(__dirname, '..');
const HOURLY_DAYS = parseInt(process.env.HOURLY_RETENTION_DAYS || '90', 10);
const DAILY_DAYS = parseInt(process.env.DAILY_RETENTION_DAYS || '180', 10);
const DAY_MS = 86_400_000;

const EXCLUDED = new Set(JSON.parse(fs.readFileSync(path.join(__dirname, 'excluded-blocks.json'), 'utf8'))
  .blocks.map((block) => block.path));

const summaryDir = (prefix, flavor) => `${prefix}/${flavor}/summary`;
const summaryIndexKey = (prefix, flavor) => `${summaryDir(prefix, flavor)}/index.json`;
const dailyKey = (prefix, flavor, date) => `${summaryDir(prefix, flavor)}/daily/${date}.json`;
const weeklyKey = (prefix, flavor, week) => `${summaryDir(prefix, flavor)}/weekly/${week}.json`;

const utcDate = (ms) => new Date(ms).toISOString().slice(0, 10);
const dateMs = (date) => Date.parse(`${date}T00:00:00Z`);

/** ISO 8601 week of a YYYY-MM-DD date, as "YYYY-Www". */
function isoWeek(date) {
  const day = new Date(dateMs(date));
  const weekday = (day.getUTCDay() + 6) % 7; // Monday 0 .. Sunday 6
  const thursday = new Date(day.getTime() + (3 - weekday) * DAY_MS);
  const year = thursday.getUTCFullYear();
  const week = 1 + Math.floor((thursday.getTime() - Date.UTC(year, 0, 1)) / DAY_MS / 7);
  return `${year}-W${String(week).padStart(2, '0')}`;
}

/** The seven dates, Monday to Sunday, of an ISO week "YYYY-Www". */
function weekDates(week) {
  const [year, number] = week.split('-W').map(Number);
  const jan4 = Date.UTC(year, 0, 4);
  const monday = jan4 - ((new Date(jan4).getUTCDay() + 6) % 7) * DAY_MS + (number - 1) * 7 * DAY_MS;
  return Array.from({ length: 7 }, (_, i) => utcDate(monday + i * DAY_MS));
}

function readSummaryIndex(root, prefix, flavor, region) {
  const file = path.join(root, summaryIndexKey(prefix, flavor));
  if (fs.existsSync(file)) {
    const index = readJson(file);
    if (index?.version === 1) return { ...index, daily: [...(index.daily ?? [])], weekly: [...(index.weekly ?? [])] };
  }
  return { version: 1, region, flavor, daily: [], weekly: [] };
}

function writeJson(root, key, value) {
  const file = path.join(root, key);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value));
}

function writeSummaryIndex(root, prefix, index) {
  index.daily = [...new Set(index.daily)].sort();
  index.weekly = [...new Set(index.weekly)].sort();
  index.updated = new Date().toISOString();
  writeJson(root, summaryIndexKey(prefix, index.flavor), index);
}

/** Adds one capture's minimum buyouts to a running day: [min, max, priceSum, qtySum, samples]. */
function addCapture(markets, capture) {
  for (const [ruleset, factions] of Object.entries(capture.rulesets ?? {})) {
    for (const [faction, items] of Object.entries(factions ?? {})) {
      const marketKey = `${ruleset}@${faction}`;
      const market = markets[marketKey] ?? (markets[marketKey] = {});
      for (const [itemKey, entry] of Object.entries(items ?? {})) {
        const price = entry?.minPrice;
        if (!(price > 0)) continue;
        const qty = entry.totalQty > 0 ? entry.totalQty : 0;
        const row = market[itemKey];
        if (!row) market[itemKey] = [price, price, price, qty, 1];
        else {
          if (price < row[0]) row[0] = price;
          if (price > row[1]) row[1] = price;
          row[2] += price;
          row[3] += qty;
          row[4] += 1;
        }
      }
    }
  }
}

/** Running sums to [min, max, avg, avgQty, samples]. */
function finishDay(markets) {
  const out = {};
  for (const [marketKey, items] of Object.entries(markets)) {
    const finished = {};
    for (const [itemKey, [min, max, sum, qty, n]] of Object.entries(items)) {
      finished[itemKey] = [min, max, Math.round(sum / n), Math.round(qty / n), n];
    }
    if (Object.keys(finished).length) out[marketKey] = finished;
  }
  return out;
}

/** Merges finished summaries' markets into `into`, weighting averages by samples. */
function mergeMarkets(into, markets) {
  for (const [marketKey, items] of Object.entries(markets ?? {})) {
    const target = into[marketKey] ?? (into[marketKey] = {});
    for (const [itemKey, row] of Object.entries(items)) {
      const [min, max, avg, avgQty, n] = row;
      const current = target[itemKey];
      if (!current) { target[itemKey] = [min, max, avg, avgQty, n]; continue; }
      const total = current[4] + n;
      current[0] = Math.min(current[0], min);
      current[1] = Math.max(current[1], max);
      current[2] = Math.round((current[2] * current[4] + avg * n) / total);
      current[3] = Math.round((current[3] * current[4] + avgQty * n) / total);
      current[4] = total;
    }
  }
  return into;
}

/** Live, usable capture blocks of one flavor, grouped by date. */
function blocksByDate(index, flavor) {
  const byDate = new Map();
  for (const block of index.blocks ?? []) {
    if (block.flavor !== flavor || block.simulated || typeof block.path !== 'string' || EXCLUDED.has(block.path)) continue;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(block.date ?? '')) continue;
    if (!byDate.has(block.date)) byDate.set(block.date, []);
    byDate.get(block.date).push(block);
  }
  return byDate;
}

/** Finished ISO weeks with dailies listed but no weekly summary yet. */
function pendingWeeks(summaryIndex, today) {
  const weeks = new Set(summaryIndex.daily.map(isoWeek));
  return [...weeks].filter((week) => weekDates(week)[6] < today && !summaryIndex.weekly.includes(week)).sort();
}

/** Daily summary keys a pending week needs, for r2-store.js pull-summaries. */
function pendingWeekDailyKeys(root = ROOT, now = new Date()) {
  const today = utcDate(now.getTime());
  const keys = [];
  for (const id of regions.regionIds()) {
    const prefix = regions.datasetPrefix(id);
    for (const flavor of regions.regionFlavors(id)) {
      const summaryIndex = readSummaryIndex(root, prefix, flavor, id);
      for (const week of pendingWeeks(summaryIndex, today)) {
        for (const date of weekDates(week)) {
          if (summaryIndex.daily.includes(date)) keys.push(dailyKey(prefix, flavor, date));
        }
      }
    }
  }
  return keys;
}

function buildSummaries({ root = ROOT, now = new Date() } = {}) {
  const today = utcDate(now.getTime());
  const result = { daily: 0, weekly: 0, skipped: [] };
  for (const id of regions.regionIds()) {
    const prefix = regions.datasetPrefix(id);
    const indexFile = path.join(root, prefix, 'index.json');
    if (!fs.existsSync(indexFile)) continue;
    const index = readJson(indexFile);
    for (const flavor of regions.regionFlavors(id)) {
      const summaryIndex = readSummaryIndex(root, prefix, flavor, id);
      let changed = false;

      // Finished days without a summary, built from the captures on disk.
      for (const [date, blocks] of [...blocksByDate(index, flavor)].sort(([a], [b]) => a.localeCompare(b))) {
        if (date >= today || summaryIndex.daily.includes(date)) continue;
        const markets = {};
        let captures = 0;
        let missing = 0;
        for (const block of blocks) {
          const file = path.join(root, block.path);
          if (!fs.existsSync(file)) { missing += 1; continue; }
          addCapture(markets, readJson(file));
          captures += 1;
        }
        if (captures === 0) continue; // outside the pulled window
        // pull-window syncs whole date folders, so a listed capture that is not on disk is not in
        // R2 either (a failed upload). Waiting would never fill it; the summary records the gap.
        if (missing > 0) console.warn(`[Summaries] ${prefix}/${flavor} ${date}: ${missing} of ${blocks.length} captures are not in R2.`);
        writeJson(root, dailyKey(prefix, flavor, date), {
          version: 1, kind: 'daily', region: id, flavor, date, captures, missing, markets: finishDay(markets),
        });
        summaryIndex.daily.push(date);
        result.daily += 1;
        changed = true;
      }

      // Finished ISO weeks, merged from their dailies.
      for (const week of pendingWeeks(summaryIndex, today)) {
        const dates = weekDates(week).filter((date) => summaryIndex.daily.includes(date));
        const files = dates.map((date) => path.join(root, dailyKey(prefix, flavor, date)));
        const absent = files.filter((file) => !fs.existsSync(file));
        if (absent.length) {
          result.skipped.push(`${prefix}/${flavor} ${week}: ${absent.length} dailies not on disk`);
          continue;
        }
        const markets = {};
        let captures = 0;
        for (const file of files) {
          const daily = readJson(file);
          captures += daily.captures ?? 0;
          mergeMarkets(markets, daily.markets);
        }
        writeJson(root, weeklyKey(prefix, flavor, week), {
          version: 1, kind: 'weekly', region: id, flavor, week, dates, captures, markets,
        });
        summaryIndex.weekly.push(week);
        result.weekly += 1;
        changed = true;
      }

      if (changed) writeSummaryIndex(root, prefix, summaryIndex);
    }
  }
  for (const line of result.skipped) console.warn(`[Summaries] Skipped ${line}`);
  console.log(`[Summaries] Built ${result.daily} daily and ${result.weekly} weekly summaries.`);
  return result;
}

/**
 * Hourly captures older than HOURLY_DAYS whose day has a stored summary. Removes them from each
 * region's index on disk and returns their keys, for deletion after the index is uploaded.
 */
function retireCaptures({ root = ROOT, now = new Date(), days = HOURLY_DAYS } = {}) {
  const cutoff = utcDate(now.getTime() - days * DAY_MS);
  const keys = [];
  for (const id of regions.regionIds()) {
    const prefix = regions.datasetPrefix(id);
    const indexFile = path.join(root, prefix, 'index.json');
    if (!fs.existsSync(indexFile)) continue;
    const index = readJson(indexFile);
    const covered = new Map();
    const isCovered = (flavor, date) => {
      if (!covered.has(flavor)) covered.set(flavor, new Set(readSummaryIndex(root, prefix, flavor, id).daily));
      return covered.get(flavor).has(date);
    };
    const kept = [];
    for (const block of index.blocks ?? []) {
      const old = typeof block.date === 'string' && block.date < cutoff && typeof block.path === 'string';
      // Simulated and pre-flavor (first-day) blocks are never summarised, so age alone retires them.
      if (old && (block.simulated || !block.flavor || isCovered(block.flavor, block.date))) keys.push(block.path);
      else kept.push(block);
    }
    if (kept.length !== (index.blocks ?? []).length) {
      index.blocks = kept;
      fs.writeFileSync(indexFile, JSON.stringify(index, null, 2));
    }
  }
  return keys;
}

/**
 * Daily summaries older than DAILY_DAYS whose ISO week has a stored weekly summary. Removes them
 * from each summary index on disk and returns their keys, for deletion after the upload.
 */
function pruneDailySummaries({ root = ROOT, now = new Date(), days = DAILY_DAYS } = {}) {
  const cutoff = utcDate(now.getTime() - days * DAY_MS);
  const keys = [];
  for (const id of regions.regionIds()) {
    const prefix = regions.datasetPrefix(id);
    for (const flavor of regions.regionFlavors(id)) {
      if (!fs.existsSync(path.join(root, summaryIndexKey(prefix, flavor)))) continue;
      const summaryIndex = readSummaryIndex(root, prefix, flavor, id);
      const weekly = new Set(summaryIndex.weekly);
      const expired = summaryIndex.daily.filter((date) => date < cutoff && weekly.has(isoWeek(date)));
      if (!expired.length) continue;
      summaryIndex.daily = summaryIndex.daily.filter((date) => !expired.includes(date));
      writeSummaryIndex(root, prefix, summaryIndex);
      keys.push(...expired.map((date) => dailyKey(prefix, flavor, date)));
    }
  }
  return keys;
}

if (require.main === module) {
  const { skipped } = buildSummaries();
  if (skipped.length) console.log(`[Summaries] ${skipped.length} days or weeks wait for a later run.`);
}

module.exports = {
  HOURLY_DAYS, DAILY_DAYS, isoWeek, weekDates, addCapture, finishDay, mergeMarkets, buildSummaries,
  pendingWeekDailyKeys, retireCaptures, pruneDailySummaries, summaryIndexKey, dailyKey, weeklyKey,
};
