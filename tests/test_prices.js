// Builds price shards from one synthetic capture and checks the files the price API reads.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildPrices, consumableType, mergeHistory, HISTORY_HOURS } = require('../scripts/build-prices.js');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msd-prices-'));
const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msd-prices-out-'));
const timestamp = Date.UTC(2026, 10, 23, 12) / 1000;
const rel = 'forever/2026-11-23/12-00.json';

fs.mkdirSync(path.join(dataDir, 'forever', '2026-11-23'), { recursive: true });
fs.writeFileSync(path.join(dataDir, rel), JSON.stringify({
  version: '1',
  flavor: 'forever',
  timestamp,
  isoDate: new Date(timestamp * 1000).toISOString(),
  region: 'us',
  status: 'ok',
  rulesets: {
    pvp: {
      Horde: {
        '647': { minPrice: 25000, maxPrice: 26000, totalQty: 3, listings: 2 },
        '711': { minPrice: 900, maxPrice: 950, totalQty: 40, listings: 9 },
        '647:5241': { minPrice: 20000, maxPrice: 21000, totalQty: 1, listings: 1 },
        '118': { minPrice: 150, maxPrice: 300, totalQty: 20, listings: 4 },
      },
    },
  },
}));
fs.writeFileSync(path.join(dataDir, 'index.json'), JSON.stringify({
  lastUpdated: null,
  blocks: [{
    flavor: 'forever', date: '2026-11-23', hour: '12', path: `datasets/${rel}`,
    items: 4, volume: 63, timestamp, simulated: false,
  }],
}));

const shards = buildPrices(dataDir, outDir);
assert.strictEqual(shards, 34, 'one region and flavor writes 16 price shards, 16 history shards, consumables.json and the manifest');

const shard7 = JSON.parse(fs.readFileSync(path.join(outDir, 'prices', 'v2', 'forever', 'us', 'shard-7.json'), 'utf8'));
assert.strictEqual(shard7.version, 2);
assert.strictEqual(shard7.shards, 16);
assert.strictEqual(shard7.flavor, 'forever');
assert.strictEqual(shard7.region, 'us');
assert.strictEqual(shard7.timestamp, timestamp);
assert.deepStrictEqual(shard7.items['647'].markets, { 'pvp|Horde': [25000, 3, 2] }, 'variant 647:5241 is not served');
assert.ok(shard7.items['647'].name, 'item name comes from the catalog or the entry');
assert.ok(!shard7.items['647:5241'], 'variant keys are left out');

const shard8 = JSON.parse(fs.readFileSync(path.join(outDir, 'prices', 'v2', 'forever', 'us', 'shard-8.json'), 'utf8'));
assert.deepStrictEqual(Object.keys(shard8.items), [], 'shard 8 has no items in this capture');

assert.deepStrictEqual(shard7.items['711'].markets, { 'pvp|Horde': [900, 40, 9] }, '711 and 647 share shard 7');
console.log('PASS price shards hold base items by itemId % 16 with market prices');

// Consumables: Minor Healing Potion (118) is listed with its type; 647 and 711 are not
// consumables and are left out.
const consumables = JSON.parse(fs.readFileSync(path.join(outDir, 'prices', 'v2', 'forever', 'us', 'consumables.json'), 'utf8'));
assert.strictEqual(consumables.version, 2);
assert.strictEqual(consumables.timestamp, timestamp);
assert.deepStrictEqual(Object.keys(consumables.items), ['118']);
assert.strictEqual(consumables.items['118'].type, 'potion');
assert.deepStrictEqual(consumables.items['118'].markets, { 'pvp|Horde': [150, 20, 4] });
assert.strictEqual(consumableType({ itemClass: 0, itemSubclass: 3 }, {}), 'flask');
assert.strictEqual(consumableType({ itemClass: 0, itemSubclass: 99 }, {}), 'other');
assert.strictEqual(consumableType({ itemClass: 7, itemSubclass: 9 }, { ahCategory: 'consumables' }), null);
assert.strictEqual(consumableType(undefined, { ahCategory: 'consumables', ahSubcategory: 'food-drink' }), 'food-drink');
assert.strictEqual(consumableType(undefined, { ahCategory: 'trade-goods' }), null);
assert.strictEqual(consumableType({ itemClass: 8, itemSubclass: 14, name: 'Heavy Armor Kit' }, {}), 'item-enhancement');
assert.strictEqual(consumableType({ itemClass: 7, itemSubclass: 11, name: 'Dark Rune' }, {}, 20520), 'other');
assert.strictEqual(consumableType({ itemClass: 7, itemSubclass: 12, name: 'Lesser Wizard Oil' }, {}, 20746), 'other');
assert.strictEqual(consumableType({ itemClass: 7, itemSubclass: 11, name: 'Runecloth' }, {}, 14047), null);
assert.strictEqual(consumableType({ itemClass: 0, itemSubclass: 8, name: "Craftsman's Writ: Runecloth Bag" }, {}, 22600), null);
console.log('PASS consumables.json lists priced consumables with their type');

// The manifest records the capture; a second run against it writes nothing.
const manifestFile = path.join(outDir, 'prices', 'v2', 'manifest.json');
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
assert.deepStrictEqual(manifest.regions['forever/us'], { capture: `datasets/${rel}`, timestamp, items: 3 });
const again = fs.mkdtempSync(path.join(os.tmpdir(), 'msd-prices-again-'));
assert.strictEqual(buildPrices(dataDir, again, manifestFile), 0, 'an unchanged capture writes no files');
assert.deepStrictEqual(fs.readdirSync(again), [], 'not even the manifest');
fs.rmSync(again, { recursive: true, force: true });
console.log('PASS unchanged region flavors are skipped using the previous manifest');

// A region flavor with no priced items writes nothing.
const emptyRel = 'anniversary/2026-11-23/12-00.json';
fs.mkdirSync(path.join(dataDir, 'anniversary', '2026-11-23'), { recursive: true });
fs.writeFileSync(path.join(dataDir, emptyRel), JSON.stringify({ version: '1', flavor: 'anniversary', timestamp, region: 'us', status: 'ok', rulesets: {} }));
const indexFile = path.join(dataDir, 'index.json');
const index = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
index.blocks.push({ flavor: 'anniversary', date: '2026-11-23', hour: '12', path: `datasets/${emptyRel}`, items: 0, volume: 0, timestamp, simulated: false });
fs.writeFileSync(indexFile, JSON.stringify(index));
const emptyOut = fs.mkdtempSync(path.join(os.tmpdir(), 'msd-prices-empty-'));
assert.strictEqual(buildPrices(dataDir, emptyOut, manifestFile), 0, 'an empty Anniversary capture writes nothing');
fs.rmSync(emptyOut, { recursive: true, force: true });
console.log('PASS region flavors without priced items are skipped');

// History: the item's point for this capture, with min, max, quantity and listings.
const history7 = JSON.parse(fs.readFileSync(path.join(outDir, 'prices', 'v2', 'history', 'forever', 'us', 'shard-7.json'), 'utf8'));
assert.deepStrictEqual(history7.items['647'].m['pvp|Horde'], [[timestamp, 25000, 26000, 3, 2]]);
assert.ok(!history7.items['647:5241'], 'variants have no history');
console.log('PASS each capture adds one history point per item and market');

// Rolling merge: the previous rows stay while inside the window, older ones go, and the same
// timestamp is not added twice.
const older = timestamp - (HISTORY_HOURS + 1) * 3600;
const earlier = timestamp - 3600;
const previous = { version: 1, items: { '647': { m: { 'pvp|Horde': [[older, 1, 1, 1, 1], [earlier, 20000, 21000, 2, 1], [timestamp, 9, 9, 9, 9]] } } } };
const merged = mergeHistory(previous, { '647': { 'pvp|Horde': [25000, 26000, 3, 2] } }, timestamp);
assert.deepStrictEqual(merged.items['647'].m['pvp|Horde'], [[earlier, 20000, 21000, 2, 1], [timestamp, 25000, 26000, 3, 2]]);
assert.deepStrictEqual(mergeHistory(null, {}, timestamp), { version: 1, items: {} });
console.log('PASS history keeps the retention window and drops older points');

fs.rmSync(dataDir, { recursive: true, force: true });
fs.rmSync(outDir, { recursive: true, force: true });
