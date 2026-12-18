// Runs the real compiler into a temporary build folder and checks the Forever pack split.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const buildDir = fs.mkdtempSync(path.join(os.tmpdir(), 'msd-split-'));
const run = spawnSync(process.execPath, [path.join(__dirname, '../scripts/compile.js')], {
  env: { ...process.env, MARKETSYNC_BUILD_DIR: buildDir },
  encoding: 'utf8',
});
assert.strictEqual(run.status, 0, 'compile.js should succeed: ' + run.stderr);

const forever = path.join(buildDir, 'builds', 'Forever');
const core = path.join(forever, 'MarketSyncData');
const coreToc = fs.readFileSync(path.join(core, 'MarketSyncData.toc'), 'utf8');
assert.ok(!coreToc.includes('MarketSyncData.lua'), 'the core addon must not load the old single file');
assert.ok(coreToc.includes('Flavor.lua') && coreToc.includes('Core.lua'), 'core loads Flavor.lua then Core.lua');
assert.ok(!fs.existsSync(path.join(core, 'MarketSyncData.lua')), 'no single data file in the core addon');
console.log('PASS the core addon is a loader with no data file');

const packsDir = path.join(forever, 'packs');
const packs = fs.readdirSync(packsDir).sort();
// US packs are unprefixed; EU, KR and TW packs carry their region (MarketSyncData_Forever_eu_pvp_Horde).
const FOREVER_PACK = /^MarketSyncData_Forever_(?:(eu|kr|tw)_)?(normal|pvp|roleplay|roleplaypvp)_(Alliance|Horde)$/;
const usExpected = [];
for (const ruleset of ['normal', 'pvp', 'roleplay', 'roleplaypvp']) {
  for (const faction of ['Alliance', 'Horde']) usExpected.push(`MarketSyncData_Forever_${ruleset}_${faction}`);
}
assert.ok(packs.every(n => FOREVER_PACK.test(n)), 'every Forever pack is a live ruleset and faction, and no hardcore pack');
assert.deepStrictEqual(packs.filter(n => !/_(eu|kr|tw)_/.test(n)), usExpected.sort(), 'the US packs are the eight live ruleset and faction packs');
console.log(`PASS ${packs.length} Forever packs: the 8 US packs and the regional packs, no hardcore`);

for (const name of packs) {
  const toc = fs.readFileSync(path.join(packsDir, name, `${name}.toc`), 'utf8');
  assert.ok(toc.includes('## LoadOnDemand: 1'), `${name} must be LoadOnDemand`);
  assert.ok(toc.includes('## Dependencies: MarketSync\n') || /## Dependencies: MarketSync\r?$/m.test(toc), `${name} must depend on MarketSync`);
  assert.ok(toc.includes('## OptionalDeps: MarketSyncData'), `${name} may optionally load after MarketSyncData`);
  assert.ok(toc.includes('## DefaultState: Enabled'), `${name} must be enabled by default (LoadOnDemand keeps RAM at 0 until loaded)`);
  const lua = fs.readFileSync(path.join(packsDir, name, `${name}.lua`), 'utf8');
  assert.ok(lua.includes('MarketSyncData = MarketSyncData or {}'), `${name} must initialize MarketSyncData table for standalone loading`);
  const [, region, ruleset, faction] = name.match(FOREVER_PACK);
  const pre = region ? `${region}_` : '';
  const keys = [...lua.matchAll(/MarketSyncDataDB\["([^"]+)"\] = MarketSyncDataDB/g)].map(m => m[1]).sort();
  assert.deepStrictEqual(keys, [`${pre}${ruleset}@${faction}`, `${pre}${ruleset}@Neutral`].sort(), `${name} holds only its market and its Neutral`);
}
console.log('PASS each pack holds only its own faction and its ruleset Neutral data');

// The known-bad Nov 22 Forever captures are skipped (scripts/excluded-blocks.json).
const summary = JSON.parse(fs.readFileSync(path.join(buildDir, 'compile-summary.json'), 'utf8'));
const excluded = JSON.parse(fs.readFileSync(path.join(__dirname, '../scripts/excluded-blocks.json'), 'utf8')).blocks;
const datasetsDir = process.env.DATASETS_DIR || path.join(__dirname, '../datasets');
const presentForever = excluded.filter(b => /^datasets(\/(eu|kr|tw))?\/forever\//.test(b.path)
  && fs.existsSync(path.join(datasetsDir, b.path.slice('datasets/'.length))));
assert.strictEqual(summary.flavors.forever.blocksExcluded, presentForever.length, 'every excluded Forever capture is skipped');
assert.ok(!summary.flavors.forever.partitions.some(p => /^[prn]@/.test(p)), 'the short p/r/n keys of the first capture are gone');
console.log(`PASS ${presentForever.length} excluded Forever captures were skipped`);

// Classic: one pack per connected realm with data, and the core loader maps every realm name.
const classic = path.join(buildDir, 'builds', 'Classic');
const classicToc = fs.readFileSync(path.join(classic, 'MarketSyncData', 'MarketSyncData.toc'), 'utf8');
assert.ok(classicToc.includes('Index.lua') && !classicToc.includes('MarketSyncData.lua'), 'Classic core is a loader with an index');
const classicPacks = fs.existsSync(path.join(classic, 'packs')) ? fs.readdirSync(path.join(classic, 'packs')).sort() : [];
const classicMarkets = summary.flavors.classic.packs;
assert.deepStrictEqual(classicPacks, [...classicMarkets].sort(), 'the summary lists the Classic packs that were built');
for (const name of classicPacks) {
  assert.match(name, /^MarketSyncData_Classic_(?:(?:eu|kr|tw)_)?[a-z0-9-]+$/);
  const lua = fs.readFileSync(path.join(classic, 'packs', name, `${name}.lua`), 'utf8');
  const keys = [...lua.matchAll(/MarketSyncDataDB\["([^"]+)"\] = MarketSyncDataDB/g)].map(m => m[1]);
  const regional = /^MarketSyncData_Classic_(eu|kr|tw)_/.exec(name);
  assert.strictEqual(keys.length, 1, `${name} holds exactly one auction house`);
  assert.ok(keys[0].endsWith('@CrossFaction'), `${name} holds a cross-faction house`);
  if (regional) assert.ok(keys[0].startsWith(regional[1] + '_'), `${name} holds its own region's house`);
  else assert.strictEqual(keys[0], name.replace('MarketSyncData_Classic_', '') + '@CrossFaction', `${name} holds only its own realm`);
  const toc = fs.readFileSync(path.join(classic, 'packs', name, `${name}.toc`), 'utf8');
  assert.ok(toc.includes('## LoadOnDemand: 1') && (toc.includes('## Dependencies: MarketSync\n') || /## Dependencies: MarketSync\r?$/m.test(toc)) && toc.includes('## DefaultState: Enabled'), `${name} is a standalone LoadOnDemand pack`);
}
const classicIndex = fs.readFileSync(path.join(classic, 'MarketSyncData', 'Index.lua'), 'utf8');
if (classicPacks.includes('MarketSyncData_Classic_pagle')) {
  for (const realm of ['pagle', 'nazgrim', 'galakras', 'raden', 'leishen', 'immerseus']) {
    assert.ok(classicIndex.includes(`["${realm}"] = "pagle@CrossFaction"`), `${realm} uses the Pagle auction house`);
  }
}
if (classicPacks.includes('MarketSyncData_Classic_arugal-au')) {
  assert.ok(classicIndex.includes('["arugal"] = "arugal-au@CrossFaction"') && classicIndex.includes('["arugalau"] = "arugal-au@CrossFaction"'),
    'Oceanic realms match with or without the AU suffix');
}
console.log(`PASS ${classicPacks.length} Classic packs, one per connected realm, with every connected realm name indexed`);

// Retail: one pack for the region's commodities.
const retail = path.join(buildDir, 'builds', 'Retail');
const retailPacks = fs.existsSync(path.join(retail, 'packs')) ? fs.readdirSync(path.join(retail, 'packs')).sort() : [];
if (summary.flavors.retail.partitions.includes('region@Commodities')) {
  assert.deepStrictEqual(retailPacks, [...summary.flavors.retail.packs].sort(), 'one commodities pack per live region');
  assert.ok(retailPacks.includes('MarketSyncData_Retail_us'));
  assert.ok(fs.readFileSync(path.join(retail, 'MarketSyncData', 'Index.lua'), 'utf8').includes('["region@Commodities"] = { addon = "MarketSyncData_Retail_us"'));
}
console.log('PASS Retail commodities ship as one region pack');

fs.rmSync(buildDir, { recursive: true, force: true });
console.log('All pack split tests passed.');
