// Upload planning for scripts/upload-packs.js, without calling CurseForge.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { resolveVersionIds, planUploads } = require('../scripts/upload-packs');

const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, '../scripts/curseforge-packs.json'), 'utf8'));
let passed = 0;
const test = (name, fn) => { fn(); console.log(`PASS ${name}`); passed++; };

test('every pack name is unique and every flavor has game versions', () => {
  const names = manifest.projects.map((p) => p.pack);
  assert.strictEqual(new Set(names).size, names.length);
  for (const p of manifest.projects) assert.ok(manifest.gameVersions[p.flavor], p.pack);
  for (const flavor of Object.keys(manifest.core.archives)) assert.ok(manifest.gameVersions[flavor], flavor);
});

test('every pack has its CurseForge project, except Hardcore which waits for launch', () => {
  const ids = Object.fromEntries(manifest.projects.map((p) => [p.pack, p.curseforgeProjectId]));
  assert.strictEqual(ids.MarketSyncData_Forever_pvp_Horde, 1832307, 'existing Forever project kept');
  assert.strictEqual(ids['MarketSyncData_Classic_old-blanchy'], 1848249);
  assert.strictEqual(ids.MarketSyncData_Retail_us, 1848259);
  assert.strictEqual(ids.MarketSyncData_Classic_eu_garalon, 1848278, 'EU connected-realm group uses its first realm');
  assert.strictEqual(ids.MarketSyncData_Forever_kr_pvp_Horde, 1848302);
  assert.strictEqual(ids.MarketSyncData_Retail_tw, 1848317);
  assert.strictEqual(ids.MarketSyncData_Forever_hardcore_Horde, null, 'Hardcore waits for launch');
  assert.strictEqual(manifest.projects.filter((p) => p.curseforgeProjectId).length, manifest.projects.length - 2);
  assert.strictEqual(new Set(Object.values(ids).filter(Boolean)).size, Object.values(ids).filter(Boolean).length, 'no project ID is used twice');
  assert.strictEqual(manifest.core.curseforgeProjectId, 1824426);
});

test('version names resolve to IDs, narrowed by game type where needed', () => {
  const catalog = [
    { id: 1, name: '1.60.1', gameVersionTypeID: 88568 }, { id: 2, name: '1.60.1', gameVersionTypeID: 5 },
    { id: 3, name: '5.5.3', gameVersionTypeID: 9 }, { id: 4, name: '12.0.1', gameVersionTypeID: 1 },
  ];
  assert.deepStrictEqual(resolveVersionIds(catalog, manifest.gameVersions.forever), [1]);
  assert.deepStrictEqual(resolveVersionIds(catalog, manifest.gameVersions.classic), [3]);
  assert.deepStrictEqual(resolveVersionIds(catalog, manifest.gameVersions.retail), [4]);
  assert.throws(() => resolveVersionIds(catalog, { names: ['1.60.1'] }), /ambiguous/);
  assert.throws(() => resolveVersionIds(catalog, { names: ['9.9.9'] }), /no CurseForge versions/);
});

test('the plan uploads what exists and says why everything else is skipped', () => {
  const dist = fs.mkdtempSync(path.join(os.tmpdir(), 'msd-upload-'));
  const date = '2026-12-03';
  for (const f of ['MSData-Forever', 'MSData-Classic', 'MSData-Anniversary', 'MarketSyncData_Forever_pvp_Horde', 'MarketSyncData_Classic_pagle', 'MarketSyncData_Classic_earthfury']) {
    fs.writeFileSync(path.join(dist, `${f}-${date}.zip`), 'x');
  }
  const summary = { flavors: { forever: { totalUniqueItems: 5 }, classic: { totalUniqueItems: 5 }, anniversary: { totalUniqueItems: 0 } } };
  const plan = Object.fromEntries(planUploads(manifest, dist, date, summary).map((r) => [r.name, r]));
  assert.strictEqual(plan['MarketSyncData (Forever)'].skip, manifest.core.uploadEnabled === false ? manifest.core.disabledReason : null);
  assert.strictEqual(plan['MarketSyncData (Classic)'].skip, manifest.core.uploadEnabled === false ? manifest.core.disabledReason : null);
  assert.strictEqual(plan['MarketSyncData (Anniversary)'].skip, manifest.core.uploadEnabled === false ? manifest.core.disabledReason : 'no data in this build');
  assert.strictEqual(plan['MarketSyncData (Retail)'].skip, manifest.core.uploadEnabled === false ? manifest.core.disabledReason : 'no data in this build');
  assert.strictEqual(plan.MarketSyncData_Forever_pvp_Horde.skip, null);
  assert.strictEqual(plan.MarketSyncData_Forever_pvp_Alliance.skip, 'no archive for this date');
  const pagleEntry = manifest.projects.find((p) => p.pack === 'MarketSyncData_Classic_pagle');
  assert.strictEqual(plan.MarketSyncData_Classic_pagle.skip, pagleEntry.uploadEnabled === false ? pagleEntry.disabledReason : null, 'Pagle respects uploadEnabled flag');
  const earthfuryEntry = manifest.projects.find((p) => p.pack === 'MarketSyncData_Classic_earthfury');
  assert.strictEqual(plan.MarketSyncData_Classic_earthfury.skip, earthfuryEntry.uploadEnabled === false ? earthfuryEntry.disabledReason : null, 'Earthfury respects uploadEnabled flag');
  assert.match(plan.MarketSyncData_Forever_hardcore_Horde.skip, /no CurseForge project ID/, 'Hardcore is skipped until its project exists');

  // Verify core uploads when core.uploadEnabled is true
  const enabledManifest = { ...manifest, core: { ...manifest.core, uploadEnabled: true } };
  const enabledPlan = Object.fromEntries(planUploads(enabledManifest, dist, date, summary).map((r) => [r.name, r]));
  assert.strictEqual(enabledPlan['MarketSyncData (Forever)'].skip, null);
  assert.strictEqual(enabledPlan['MarketSyncData (Anniversary)'].skip, 'no data in this build');
  fs.rmSync(dist, { recursive: true, force: true });
});

console.log(`All ${passed} upload plan tests passed.`);
