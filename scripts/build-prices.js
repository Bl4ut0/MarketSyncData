// Builds the item price shards that the /api/v1 price API reads (MarketSyncWeb
// server/src/api/priceApi.ts). For every flavor and region it takes the newest live capture
// and writes 16 shard files, shard = itemId % 16:
//   <outDir>/prices/v2/<flavor>/<region>/shard-<n>.json
// plus <outDir>/prices/v2/<flavor>/<region>/consumables.json, every priced consumable with
// its type (GET /api/v1/consumables), and <outDir>/prices/v2/manifest.json, which records the
// capture each region flavor was built from. Shards are uploaded to R2 by scripts/r2-sync.js --dir (they are not committed to git).
//
// R2's free tier allows 1M writes a month, so a run writes only what changed: a region flavor
// whose newest capture is already in the previous manifest, or that has no priced items, is
// skipped, and nothing at all is written when no region flavor changed.
//
//   node scripts/build-prices.js [datasetsDir] [outDir] [previousManifest]
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { enrichEntry, normalizeSnapshot, parseDatasetIndex } = require('./timing-engine.cjs');

const SHARDS = 16;
const VERSION = 2;
const PREFIX = `prices/v${VERSION}`;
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

/** The previous manifest, or an empty one when the file is missing, unreadable or another layout. */
function readManifest(file) {
  if (!file || !fs.existsSync(file)) return { version: VERSION, shards: SHARDS, regions: {} };
  try {
    const manifest = readJson(file);
    if (manifest?.version === VERSION && manifest.shards === SHARDS && manifest.regions) return manifest;
  } catch {
    // Rebuild everything rather than trust a damaged manifest.
  }
  return { version: VERSION, shards: SHARDS, regions: {} };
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

// Consumable subclasses (item class 0), the same ids in every edition.
const CONSUMABLE_TYPES = {
  0: 'explosive', 1: 'potion', 2: 'elixir', 3: 'flask', 4: 'scroll', 5: 'food-drink',
  6: 'item-enhancement', 7: 'bandage', 8: 'other', 9: 'vantus-rune', 14: 'device',
};
// Items the catalog lacks are classified from their icon (MarketSyncWeb shared/src/items.ts).
const CONSUMABLE_SUBCATEGORY_TYPES = { potions: 'potion', 'food-drink': 'food-drink', scrolls: 'scroll' };
// Item class 8, Item Enhancement (armor kits and the like in later editions).
const ITEM_ENHANCEMENT_CLASS = 8;
// Raid consumables the game files under Trade Goods, by item ID.
const EXTRA_CONSUMABLES = {
  20520: 'other', // Dark Rune
  12662: 'other', // Demonic Rune
  20746: 'other', // Lesser Wizard Oil
  20747: 'other', // Lesser Mana Oil
};
// Work orders filed as consumables; not something a player uses.
const NOT_CONSUMABLE_NAME = /^Craftsman's Writ:/;

/** The consumable type of an item, or null when it is not a consumable. */
function consumableType(catalogItem, enriched, itemId) {
  const name = catalogItem?.name ?? enriched?.name ?? '';
  if (NOT_CONSUMABLE_NAME.test(name)) return null;
  if (EXTRA_CONSUMABLES[itemId]) return EXTRA_CONSUMABLES[itemId];
  if (catalogItem && Number.isInteger(catalogItem.itemClass)) {
    if (catalogItem.itemClass === ITEM_ENHANCEMENT_CLASS) return 'item-enhancement';
    if (catalogItem.itemClass !== 0) return null;
    return CONSUMABLE_TYPES[catalogItem.itemSubclass] ?? 'other';
  }
  if (enriched?.ahCategory !== 'consumables') return null;
  return CONSUMABLE_SUBCATEGORY_TYPES[enriched.ahSubcategory] ?? 'other';
}

// Per-item price history: each hourly capture adds one point per item and market, kept for
// HISTORY_HOURS so the item chart's 24-hour window is always served from one small shard.
const HISTORY_HOURS = Number(process.env.HISTORY_HOURS || 36);
const HISTORY_PREFIX = `${PREFIX}/history`;

function buildRegionShards(dataDir, block, catalog) {
  const relativePath = block.path.slice('datasets/'.length);
  const snapshot = normalizeSnapshot(readJson(path.join(dataDir, relativePath)), block.flavor);
  const shards = Array.from({ length: SHARDS }, () => ({}));
  const history = Array.from({ length: SHARDS }, () => ({}));
  const consumables = {};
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
          const enriched = enrichEntry(entry, block.flavor, catalog[entry.itemId]);
          item = { name: enriched.name, markets: {} };
          shard[entry.itemKey] = item;
          items += 1;
          const type = consumableType(catalog[entry.itemId], enriched, entry.itemId);
          // Shares the markets object, so later markets of the item land in both files.
          if (type) consumables[entry.itemKey] = { name: item.name, type, markets: item.markets };
        }
        const marketKey = `${partition.key}|${faction}`;
        item.markets[marketKey] = [entry.minPrice, entry.totalQty, entry.listings];
        const row = history[entry.itemId % SHARDS];
        (row[entry.itemKey] ??= {})[marketKey] = [entry.minPrice, entry.maxPrice ?? entry.minPrice, entry.totalQty, entry.listings];
      }
    }
  }
  return { shards, history, consumables, items, timestamp: snapshot.timestamp };
}

/**
 * One history shard after a new capture: the previous rows still inside the retention window,
 * plus this capture's rows. previous is the shard file as last written, or null.
 */
function mergeHistory(previous, incoming, timestamp, hours = HISTORY_HOURS) {
  const cutoff = timestamp - hours * 3600;
  const items = {};
  for (const [itemKey, entry] of Object.entries(previous?.items ?? {})) {
    for (const [marketKey, rows] of Object.entries(entry.m ?? {})) {
      const kept = rows.filter((row) => row[0] >= cutoff && row[0] < timestamp);
      if (kept.length) (items[itemKey] ??= { m: {} }).m[marketKey] = kept;
    }
  }
  for (const [itemKey, markets] of Object.entries(incoming)) {
    for (const [marketKey, [minPrice, maxPrice, totalQty, listings]] of Object.entries(markets)) {
      const rows = ((items[itemKey] ??= { m: {} }).m[marketKey] ??= []);
      rows.push([timestamp, minPrice, maxPrice, totalQty, listings]);
    }
  }
  return { version: 1, items };
}

function readHistoryShard(file) {
  if (!file || !fs.existsSync(file)) return null;
  try {
    return readJson(file);
  } catch {
    return null; // Start this shard again rather than trust a damaged file.
  }
}

/** Returns the number of files written (shards plus the manifest); 0 when nothing changed. */
function buildPrices(dataDir = process.env.DATASETS_DIR || path.join(__dirname, '../datasets'),
                     outDir = path.join(os.tmpdir(), 'marketsync-prices'),
                     previousManifest = null,
                     historyIn = null) {
  // Every region's index, so the price API serves EU, KR and TW too.
  const index = readRegionIndexes(dataDir);
  const { blocks } = parseDatasetIndex(index, { includeSimulated: false });
  const manifest = readManifest(previousManifest);
  let written = 0;
  for (const block of latestBlocks(blocks)) {
    if (!SAFE_SEGMENT.test(block.flavor)) continue;
    const label = `${block.region}/${block.flavor}`;
    const previous = manifest.regions[`${block.flavor}/${block.region}`];
    if (previous && previous.capture === block.path) {
      console.log(`[Prices] ${label}: unchanged since ${new Date(previous.timestamp * 1000).toISOString()}`);
      continue;
    }
    const catalog = readCatalog(dataDir, block.flavor);
    const { shards, history, consumables, items, timestamp } = buildRegionShards(dataDir, block, catalog);
    if (items === 0) {
      console.log(`[Prices] ${label}: no priced items, skipped`);
      continue;
    }
    const directory = path.join(outDir, ...PREFIX.split('/'), block.flavor, block.region);
    fs.mkdirSync(directory, { recursive: true });
    shards.forEach((shardItems, n) => {
      const payload = { version: VERSION, flavor: block.flavor, region: block.region, timestamp, shard: n, shards: SHARDS, items: shardItems };
      fs.writeFileSync(path.join(directory, `shard-${n}.json`), JSON.stringify(payload));
      written += 1;
    });
    // History: merge this capture into each shard's previous file (pulled by r2-store pull-history).
    const historyDir = path.join(outDir, ...HISTORY_PREFIX.split('/'), block.flavor, block.region);
    fs.mkdirSync(historyDir, { recursive: true });
    history.forEach((incoming, n) => {
      const previous = historyIn
        ? readHistoryShard(path.join(historyIn, ...HISTORY_PREFIX.split('/'), block.flavor, block.region, `shard-${n}.json`))
        : null;
      const merged = mergeHistory(previous, incoming, timestamp);
      fs.writeFileSync(path.join(historyDir, `shard-${n}.json`), JSON.stringify(merged));
      written += 1;
    });
    const consumablePayload = { version: VERSION, flavor: block.flavor, region: block.region, timestamp, items: consumables };
    fs.writeFileSync(path.join(directory, 'consumables.json'), JSON.stringify(consumablePayload));
    written += 1;
    manifest.regions[`${block.flavor}/${block.region}`] = { capture: block.path, timestamp, items };
    console.log(`[Prices] ${label}: ${items} items (${Object.keys(consumables).length} consumables) from ${new Date(timestamp * 1000).toISOString()}`);
  }
  if (written > 0) {
    fs.mkdirSync(path.join(outDir, ...PREFIX.split('/')), { recursive: true });
    manifest.updated = new Date().toISOString();
    fs.writeFileSync(path.join(outDir, ...PREFIX.split('/'), 'manifest.json'), JSON.stringify(manifest, null, 2));
    written += 1;
  }
  console.log(`[Prices] ${written} files to upload.`);
  return written;
}

if (require.main === module) buildPrices(process.argv[2], process.argv[3], process.argv[4], process.argv[5]);
module.exports = { buildPrices, buildRegionShards, consumableType, mergeHistory, SHARDS, HISTORY_HOURS, MANIFEST_KEY: `${PREFIX}/manifest.json` };
