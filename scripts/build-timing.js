// Best buy/sell timing per item, from the whole hourly archive of every live market.
//
// Reads every live (non-simulated) capture once per region and flavor, streams it
// through TimingAccumulator, and writes one report per market:
//   datasets/timing/v1/<flavor>/<partition>/<faction>.json          (region "us")
//   datasets/<region>/timing/v1/<flavor>/<partition>/<faction>.json (other regions)
//
// Run it where the full archive lives. It reads all captures on each run, so run it
// daily, not per harvest. Engine: scripts/timing-engine.cjs, built by
// MarketSyncWeb/scripts/build-timing-engine.mjs.
// Usage: node scripts/build-timing.js [datasetsDir]
const fs = require('node:fs');
const path = require('node:path');
const {
  TimingAccumulator, enrichEntry, normalizeSnapshot, parseDatasetIndex,
} = require('./timing-engine.cjs');

const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

// Captures may be stored gzipped (R2 window pulls); see scripts/json-io.js.
const { readJson, readRegionIndexes } = require('./json-io');

function readCapture(dataDir, block) {
  const relativePath = block.path.slice('datasets/'.length);
  const snapshot = normalizeSnapshot(readJson(path.join(dataDir, relativePath)), block.flavor);
  if (snapshot.timestamp !== block.timestamp) throw new Error(`Changed capture: ${block.path}`);
  return snapshot;
}

function readCatalog(dataDir, flavor) {
  try {
    const catalog = readJson(path.join(dataDir, flavor, 'catalog.json'));
    return catalog.version === 1 && catalog.flavor === flavor ? catalog.items ?? {} : {};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {};
  }
}

function buildRegion(dataDir, outputDir, region, flavor, blocks) {
  const catalog = readCatalog(dataDir, flavor);
  const markets = new Map();
  const generatedAt = Math.floor(Date.now() / 1000);
  let read = 0;
  let archived = 0;

  for (const block of blocks) {
    // Captures older than the GitHub window live only in R2 (scripts/trim-archive.js).
    if (!fs.existsSync(path.join(dataDir, block.path.slice('datasets/'.length)))) {
      archived += 1;
      continue;
    }
    let snapshot;
    try {
      snapshot = readCapture(dataDir, block);
    } catch (error) {
      console.warn(`[Timing] Skipping capture ${block.path}: ${error.message}`);
      continue;
    }
    read += 1;
    for (const partition of Object.values(snapshot.partitions)) {
      if (!SAFE_SEGMENT.test(partition.key)) continue;
      for (const [faction, entries] of Object.entries(partition.factions)) {
        if (!SAFE_SEGMENT.test(faction) || Object.keys(entries).length === 0) continue;
        const key = `${partition.key}\u0000${faction}`;
        let accumulator = markets.get(key);
        if (!accumulator) {
          accumulator = { partition: partition.key, faction, acc: new TimingAccumulator() };
          markets.set(key, accumulator);
        }
        accumulator.acc.addCapture(
          snapshot.timestamp,
          Object.values(entries),
          (itemKey) => {
            const entry = entries[itemKey];
            return entry ? enrichEntry(entry, flavor, catalog[entry.itemId]).name : itemKey;
          },
        );
      }
    }
  }

  const root = region === 'us' ? outputDir : path.join(outputDir, region);
  let written = 0;
  for (const { partition, faction, acc } of markets.values()) {
    const report = acc.build({ flavor, partition, faction, generatedAt });
    report.region = region;
    const output = path.join(root, 'timing', 'v1', flavor, partition);
    fs.mkdirSync(output, { recursive: true });
    fs.writeFileSync(path.join(output, `${faction}.json`), JSON.stringify(report));
    written += 1;
  }
  console.log(`[Timing] ${region}/${flavor}: read ${read} captures (${archived} archived in R2 only), wrote ${written} market reports.`);
  return written;
}

function buildTiming(dataDir = process.env.DATASETS_DIR || path.join(__dirname, '../datasets'),
                     outputDir = dataDir) {
  // Every region's index, so EU, KR and TW get timing reports too.
  const index = readRegionIndexes(dataDir);
  const { blocks } = parseDatasetIndex(index, { includeSimulated: false });
  const groups = new Map();
  for (const block of blocks) {
    const key = `${block.region}\u0000${block.flavor}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(block);
  }
  let written = 0;
  for (const [key, group] of groups) {
    const [region, flavor] = key.split('\u0000');
    if (!SAFE_SEGMENT.test(flavor)) continue;
    group.sort((a, b) => a.timestamp - b.timestamp);
    written += buildRegion(dataDir, outputDir, region, flavor, group);
  }
  return written;
}

if (require.main === module) buildTiming(process.argv[2]);
module.exports = { buildTiming };
