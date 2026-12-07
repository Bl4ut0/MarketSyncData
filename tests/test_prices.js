// Builds price shards from one synthetic capture and checks the files the price API reads.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildPrices } = require('../scripts/build-prices.js');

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
      },
    },
  },
}));
fs.writeFileSync(path.join(dataDir, 'index.json'), JSON.stringify({
  lastUpdated: null,
  blocks: [{
    flavor: 'forever', date: '2026-11-23', hour: '12', path: `datasets/${rel}`,
    items: 3, volume: 43, timestamp, simulated: false,
  }],
}));

const shards = buildPrices(dataDir, outDir);
assert.strictEqual(shards, 64, 'one region and flavor writes 64 shard files');

const shard7 = JSON.parse(fs.readFileSync(path.join(outDir, 'prices', 'v1', 'forever', 'us', 'shard-7.json'), 'utf8'));
assert.strictEqual(shard7.version, 1);
assert.strictEqual(shard7.flavor, 'forever');
assert.strictEqual(shard7.region, 'us');
assert.strictEqual(shard7.timestamp, timestamp);
assert.deepStrictEqual(shard7.items['647'].markets, { 'pvp|Horde': [25000, 3, 2] }, 'variant 647:5241 is not served');
assert.ok(shard7.items['647'].name, 'item name comes from the catalog or the entry');
assert.ok(!shard7.items['647:5241'], 'variant keys are left out');

const shard8 = JSON.parse(fs.readFileSync(path.join(outDir, 'prices', 'v1', 'forever', 'us', 'shard-8.json'), 'utf8'));
assert.deepStrictEqual(Object.keys(shard8.items), [], 'shard 8 has no items in this capture');

assert.deepStrictEqual(shard7.items['711'].markets, { 'pvp|Horde': [900, 40, 9] }, '711 and 647 share shard 7');
console.log('PASS price shards hold base items by itemId % 64 with market prices');

fs.rmSync(dataDir, { recursive: true, force: true });
fs.rmSync(outDir, { recursive: true, force: true });
