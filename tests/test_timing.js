// Builds best buy/sell timing reports from a small synthetic archive and checks the output
// path, the item profile and that a flat-priced market still gets a report.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { buildTiming } = require('../scripts/build-timing.js');

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msd-timing-'));
const START = Date.UTC(2026, 10, 23, 0, 0, 0) / 1000;
const HOURS = 30;

const index = { lastUpdated: null, blocks: [] };
for (let i = 0; i < HOURS; i += 1) {
  const timestamp = START + i * 3600;
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const hour = String(new Date(timestamp * 1000).getUTCHours()).padStart(2, '0');
  const rel = `forever/${date}/${hour}-00.json`;
  const price = i % 24 === 3 ? 800 : 1000;
  const capture = {
    version: '1',
    flavor: 'forever',
    timestamp,
    isoDate: new Date(timestamp * 1000).toISOString(),
    region: 'us',
    status: 'ok',
    rulesets: {
      pvp: {
        Horde: {
          '647': { minPrice: price, maxPrice: price + 200, totalQty: 5, listings: 2 },
          '648': { minPrice: 5000, maxPrice: 5100, totalQty: 1, listings: 1 },
        },
      },
    },
  };
  fs.mkdirSync(path.join(dataDir, 'forever', date), { recursive: true });
  fs.writeFileSync(path.join(dataDir, rel), JSON.stringify(capture));
  index.blocks.push({
    flavor: 'forever',
    date,
    hour,
    path: `datasets/${rel}`,
    items: 2,
    volume: 6,
    timestamp,
    simulated: false,
  });
}
fs.writeFileSync(path.join(dataDir, 'index.json'), JSON.stringify(index));

const written = buildTiming(dataDir, dataDir);
assert.strictEqual(written, 1, 'one market (pvp/Horde) should be written');

const report = JSON.parse(fs.readFileSync(path.join(dataDir, 'timing', 'v1', 'forever', 'pvp', 'Horde.json'), 'utf8'));
assert.strictEqual(report.version, 1);
assert.strictEqual(report.captures, HOURS);
assert.strictEqual(report.faction, 'Horde');
const herb = report.items['647'];
assert.ok(herb, 'item 647 has 30 captures and must be reported');
assert.strictEqual(herb.captures, HOURS);
assert.ok(herb.hourPct[3] < herb.hourPct[10], 'the cheap hour must read below the typical hour');
assert.ok(report.items['648'], 'a flat item is still reported; the UI decides it has no edge');
console.log('PASS timing report written with item profiles');

fs.rmSync(dataDir, { recursive: true, force: true });
