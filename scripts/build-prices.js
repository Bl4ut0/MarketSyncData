// Builds the item price shards that the /api/v1 price API reads (MarketSyncWeb
// server/src/api/priceApi.ts). For every flavor and region it takes the newest live capture
// and writes 64 shard files, shard = itemId % 64:
//   <outDir>/prices/v1/<flavor>/<region>/shard-<n>.json
// Shards are uploaded to R2 by scripts/r2-sync.js --dir (they are not committed to git: they
// are rewritten hourly and would grow the repository fast).
//
//   node scripts/build-prices.js [datasetsDir] [outDir]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { enrichEntry, normalizeSnapshot, parseDatasetIndex } = require('./timing-engine.cjs');

const SHARDS = 64;
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

// Captures may be stored gzipped (R2 pulls); see scripts/json-io.js.
const { readJson, readRegionIndexes } = require('./json-io');

function readCatalog(dataDir, flavor) {
  try {
    const catalog = readJson(path.join(dataDir, flavor, 'catalog.json'));
    return catalog.version === 1 && catalog.flavor === flavor ? catalog.items ?? {} : {};
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return {};
  }
}

/** Newest live capture per flavor and region. */
function latestBlocks(blocks) {
  const latest = new Map();
  for (const block of blocks) {
    if (block.simulated) continue;
    const key = `${block.flavor}\u0000${block.region}`;
    const current = latest.get(key);
    if (!current || block.timestamp > current.timestamp) latest.set(key, block);
  }
  return [...latest.values()];
}

function buildRegionShards(dataDir, block, catalog) {
  const relativePath = block.path.slice('datasets/'.length);
  const snapshot = normalizeSnapshot(readJson(path.join(dataDir, relativePath)), block.flavor);
  const shards = Array.from({ length: SHARDS }, () => ({}));
  let items = 0;
  for (const partition of Object.values(snapshot.partitions)) {
    if (!SAFE_SEGMENT.test(partition.key)) continue;
    for (const [faction, entries] of Object.entries(partition.factions)) {
      if (!SAFE_SEGMENT.test(faction)) continue;
      for (const entry of Object.values(entries)) {
        // Base items only: variants are listed under their own keys, which the API does not serve.
        if (entry.isPetCage || entry.itemKey !== String(entry.itemId)) continue;
        if (!(entry.minPrice > 0)) continue;
        const shard = shards[entry.itemId % SHARDS];
        let item = shard[entry.itemKey];
        if (!item) {
          item = { name: enrichEntry(entry, block.flavor, catalog[entry.itemId]).name, markets: {} };
          shard[entry.itemKey] = item;
          items += 1;
        }
        item.markets[`${partition.key}|${faction}`] = [entry.minPrice, entry.totalQty, entry.listings];
      }
    }
  }
  return { shards, items, timestamp: snapshot.timestamp };
}

function buildPrices(dataDir = process.env.DATASETS_DIR || path.join(__dirname, '../datasets'),
                     outDir = path.join(os.tmpdir(), 'marketsync-prices')) {
  // Every region's index, so the price API serves EU, KR and TW too.
  const index = readRegionIndexes(dataDir);
  const { blocks } = parseDatasetIndex(index, { includeSimulated: false });
  let written = 0;
  for (const block of latestBlocks(blocks)) {
    if (!SAFE_SEGMENT.test(block.flavor)) continue;
    const catalog = readCatalog(dataDir, block.flavor);
    const { shards, items, timestamp } = buildRegionShards(dataDir, block, catalog);
    const directory = path.join(outDir, 'prices', 'v1', block.flavor, block.region);
    fs.mkdirSync(directory, { recursive: true });
    shards.forEach((items, n) => {
      const payload = { version: 1, flavor: block.flavor, region: block.region, timestamp, shard: n, shards: SHARDS, items };
      fs.writeFileSync(path.join(directory, `shard-${n}.json`), JSON.stringify(payload));
      written += 1;
    });
    console.log(`[Prices] ${block.region}/${block.flavor}: ${items} items from ${new Date(timestamp * 1000).toISOString()}`);
  }
  return written;
}

if (require.main === module) buildPrices(process.argv[2], process.argv[3]);
module.exports = { buildPrices };
