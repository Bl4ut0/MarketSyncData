// Region support: config, dataset paths, the hourly completeness check, and
// the list of region packs still to build.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const regions = require('../scripts/regions');
const { captureComplete, incompleteRegions } = require('../scripts/check-hour');
const { regionPacks } = require('../scripts/region-packs');

let passed = 0;
function test(name, fn) {
  fn();
  console.log(`PASS ${name}`);
  passed++;
}

test('US keeps datasets/ and every other region gets its own folder', () => {
  assert.deepStrictEqual(regions.regionIds(), ['us', 'eu', 'kr', 'tw']);
  assert.strictEqual(regions.datasetPrefix('us'), 'datasets');
  for (const id of ['eu', 'kr', 'tw']) assert.strictEqual(regions.datasetPrefix(id), 'datasets/' + id);
});

test('only US lists the editions without an auction API', () => {
  assert.ok(regions.regionFlavors('us').includes('anniversary'));
  for (const id of ['eu', 'kr', 'tw']) {
    assert.deepStrictEqual(regions.regionFlavors(id), ['forever', 'classic', 'retail']);
  }
});

test('HARVEST_REGIONS narrows the list and rejects unknown regions', () => {
  process.env.HARVEST_REGIONS = 'eu tw';
  try {
    assert.deepStrictEqual(regions.regionIds(), ['eu', 'tw']);
    process.env.HARVEST_REGIONS = 'eu,cn';
    assert.throws(() => regions.regionIds(), /cn/);
  } finally {
    delete process.env.HARVEST_REGIONS;
  }
});

test('slugify matches Blizzard-style realm slugs', () => {
  assert.strictEqual(regions.slugify("Jin'do"), 'jindo');
  assert.strictEqual(regions.slugify('Hydraxian Waterlords'), 'hydraxian-waterlords');
  assert.strictEqual(regions.slugify("Shek'zeer"), 'shekzeer');
});

const live = (markets, items = 5) => ({ stats: { status: 'live', totalItems: items }, markets });
test('a capture is complete unless a market that had data has lost it', () => {
  const before = live({ a: { CrossFaction: { status: 'available' } }, legacy: { CrossFaction: { status: 'unavailable' } } });
  assert.strictEqual(captureComplete(before, before), true, 'an always-empty Legacy realm does not force a rerun');
  const lost = live({ a: { CrossFaction: { status: 'unavailable' } }, legacy: { CrossFaction: { status: 'unavailable' } } });
  assert.strictEqual(captureComplete(lost, before), false);
  assert.strictEqual(captureComplete(live({ a: { H: { status: 'partial' } } }), null), false);
  assert.strictEqual(captureComplete(live({}, 0), null), false);
  assert.strictEqual(captureComplete({ stats: { status: 'simulated', totalItems: 9 } }, null), false);
  assert.strictEqual(captureComplete(null, before), false);
});

test('the hour check lists only regions missing a capture', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-regions-'));
  const when = new Date('2026-11-29T05:20:00Z');
  const write = (prefix, flavor) => {
    const dir = path.join(root, prefix, flavor, '2026-11-29');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '05-00.json'), JSON.stringify(live({ x: { H: { status: 'available' } } })));
  };
  for (const flavor of ['forever', 'classic', 'retail']) {
    write('datasets', flavor);
    write('datasets/eu', flavor);
  }
  write('datasets/kr', 'retail');
  assert.deepStrictEqual(incompleteRegions(when, root), ['kr', 'tw'], 'US skips Anniversary and Classic Era; KR and TW are missing captures');
  fs.rmSync(root, { recursive: true, force: true });
});

test('a non-US harvest writes under datasets/<region> with matching index paths', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ms-eu-'));
  const env = { ...process.env, BLIZZARD_REGION: 'eu', DATASETS_DIR: dir, BLIZZARD_CLIENT_ID: '', BLIZZARD_CLIENT_SECRET: '', REQUIRE_LIVE_HARVEST: '' };
  execFileSync(process.execPath, ['-e', "require('./scripts/harvest').harvest()"], { cwd: path.join(__dirname, '..'), env, stdio: 'pipe' });
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  assert.deepStrictEqual(index.blocks.map((b) => b.flavor).sort(), ['classic', 'forever', 'retail']);
  for (const block of index.blocks) {
    assert.match(block.path, /^datasets\/eu\/(classic|forever|retail)\/\d{4}-\d{2}-\d{2}\/\d{2}-00\.json$/);
    const saved = JSON.parse(fs.readFileSync(path.join(dir, block.path.slice('datasets/eu/'.length)), 'utf8'));
    assert.strictEqual(saved.region, 'eu');
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('the region index lists every pack still to build', () => {
  const index = JSON.parse(fs.readFileSync(path.join(__dirname, '../scripts/region-index.json'), 'utf8'));
  const packs = regionPacks(index);
  const names = new Set(packs.map((p) => p.pack));
  assert.strictEqual(names.size, packs.length, 'pack folder names are unique');
  assert.ok(names.has('MarketSyncData_Classic_eu_firemaw'));
  assert.ok(names.has('MarketSyncData_Classic_tw_golemagg'), 'TW Golemagg is its own pack');
  assert.ok(names.has('MarketSyncData_Classic_eu_golemagg'), 'EU Golemagg is its own pack');
  assert.ok(names.has('MarketSyncData_Forever_kr_pvp_Horde'));
  assert.ok(names.has('MarketSyncData_Retail_tw'));
  assert.ok(packs.every((p) => /^MarketSync Data: /.test(p.displayName) && p.description.includes('LoadOnDemand')));
});

test('connected-realm groups from the API become one pack per auction house', () => {
  const packs = regionPacks({ regions: { eu: { classic: [
    { connectedRealmId: 1, realms: [{ name: 'Firemaw', slug: 'firemaw' }, { name: 'Gehennas', slug: 'gehennas' }] },
  ] } } });
  assert.strictEqual(packs.length, 1);
  assert.strictEqual(packs[0].pack, 'MarketSyncData_Classic_eu_firemaw');
  assert.match(packs[0].description, /Firemaw connected realm \(Firemaw, Gehennas\)/);
});

test('Forever rulesets are keyed by ID outside the US, whatever language the name is in', () => {
  assert.strictEqual(regions.foreverRulesetKey(1, 'PvP'), 'pvp');
  assert.strictEqual(regions.foreverRulesetKey(2, '노멀'), 'normal', 'a Korean name still gives normal');
  assert.strictEqual(regions.foreverRulesetKey(2, ''), 'normal');
  assert.strictEqual(regions.foreverRulesetKey(15, 'RP-PvP'), 'roleplaypvp');
  assert.strictEqual(regions.foreverRulesetKey(99, 'Hardcore'), 'hardcore');
  assert.strictEqual(regions.foreverRulesetKey(99, ''), 'ruleset99');
});

test('every region Forever ruleset in the index is a known key', () => {
  const index = JSON.parse(fs.readFileSync(path.join(__dirname, '../scripts/region-index.json'), 'utf8'));
  const known = new Set(['normal', 'pvp', 'roleplay', 'roleplaypvp', 'hardcore']);
  for (const [id, entry] of Object.entries(index.regions)) {
    for (const key of entry.forever ?? []) assert.ok(known.has(key), `${id} has unknown Forever ruleset ${key}`);
  }
});

test('each Forever ruleset has its own three houses, the same in every region', () => {
  const { FOREVER_RULESET_HOUSES } = regions;
  const seen = new Set();
  for (const [id, houses] of Object.entries(FOREVER_RULESET_HOUSES)) {
    assert.deepStrictEqual(Object.keys(houses).sort(), ['Alliance', 'Horde', 'Neutral'], `ruleset ${id}`);
    for (const house of Object.values(houses)) {
      assert.ok(!seen.has(house), `house ${house} is shared between rulesets`);
      seen.add(house);
    }
  }
  assert.strictEqual(FOREVER_RULESET_HOUSES[2].Alliance, 111, 'Normal Alliance is house 111');
});

test('docs/REGION_PACKS.md is current with the index', () => {
  const { renderDoc } = require('../scripts/region-packs');
  const index = JSON.parse(fs.readFileSync(path.join(__dirname, '../scripts/region-index.json'), 'utf8'));
  const doc = fs.readFileSync(path.join(__dirname, '../docs/REGION_PACKS.md'), 'utf8');
  assert.strictEqual(doc.replace(/\r\n/g, '\n'), renderDoc(index, regionPacks(index)), 'run node scripts/region-packs.js');
});

console.log(`All ${passed} region tests passed.`);
