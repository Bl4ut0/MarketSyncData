/**
 * Builds scripts/region-index.json from the Blizzard API: for every non-US
 * region in scripts/regions.json, the Mists of Pandaria Classic connected
 * realms (with every realm that shares each auction house) and the Forever
 * rulesets. Realm details from the seeded status-page list (category, type)
 * are kept where the names match. Then regenerates docs/REGION_PACKS.md.
 *
 * Needs BLIZZARD_CLIENT_ID and BLIZZARD_CLIENT_SECRET. Run by
 * .github/workflows/index-regions.yml.
 */
const fs = require('fs');
const path = require('path');
const { createClient } = require('@pinta365/blizzard_api');
const regions = require('./regions');
const { writeRegionPacks } = require('./region-packs');

const INDEX_FILE = path.join(__dirname, 'region-index.json');

function localName(value) {
  if (typeof value === 'string') return value;
  return value?.en_US ?? value?.en_GB ?? Object.values(value ?? {})[0] ?? '';
}

function idFrom(ref, part) {
  if (Number.isSafeInteger(ref?.id)) return ref.id;
  const match = String(ref?.href ?? ref?.key?.href ?? '').match(new RegExp('/' + part + '/(\\d+)'));
  return match ? Number(match[1]) : null;
}

async function indexClassic(client, seeded = []) {
  const known = new Map(seeded.map((realm) => [regions.slugify(realm.name), realm]));
  const { connected_realms: refs } = await client.wowClassic.connectedRealms();
  const groups = [];
  for (const ref of refs ?? []) {
    const id = idFrom(ref, 'connected-realm');
    if (!id) continue;
    const detail = await client.wowClassic.connectedRealm(id);
    const realms = (detail?.realms ?? []).map((realm) => {
      const name = localName(realm.name);
      const seen = known.get(realm.slug) ?? known.get(regions.slugify(name));
      return { name, slug: realm.slug, ...(seen ? { category: seen.category, type: seen.type } : {}) };
    }).sort((a, b) => a.name.localeCompare(b.name));
    if (realms.length) groups.push({ connectedRealmId: id, realms });
  }
  return groups.sort((a, b) => a.realms[0].name.localeCompare(b.realms[0].name));
}

async function indexForever(client) {
  const { rulesets } = await client.wowForever.rulesets();
  const names = [];
  for (const { id } of rulesets ?? []) {
    const info = await client.wowForever.ruleset(id);
    names.push(localName(info?.name).toLowerCase().replace(/[^a-z0-9]/g, '') || 'ruleset' + id);
  }
  return names;
}

async function main() {
  const { BLIZZARD_CLIENT_ID: clientId, BLIZZARD_CLIENT_SECRET: clientSecret } = process.env;
  if (!clientId || !clientSecret) throw new Error('BLIZZARD_CLIENT_ID and BLIZZARD_CLIENT_SECRET are required.');
  const previous = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
  const next = { ...previous, updated: new Date().toISOString().slice(0, 10), source: 'api', regions: {} };
  next.$comment = previous.$comment.replace(/Seeded from[^.]*\.[^.]*\./, 'Built from the Blizzard API by scripts/index-regions.js.');

  for (const id of regions.regionIds().filter((region) => region !== 'us')) {
    const client = createClient({ region: id, clientId, clientSecret });
    const before = previous.regions?.[id] ?? {};
    const entry = { ...before };
    const flavors = regions.regionFlavors(id);
    if (flavors.includes('classic')) {
      try {
        const seeded = (before.classic ?? []).flatMap((item) => item.realms ?? [item]);
        entry.classic = await indexClassic(client, seeded);
        console.log(`[${id}] Classic: ${entry.classic.length} connected realms`);
      } catch (error) {
        console.warn(`[${id}] Classic index failed (${error.statusCode ?? error.message}); keeping the previous list.`);
      }
    }
    if (flavors.includes('forever')) {
      try {
        entry.forever = await indexForever(client);
        console.log(`[${id}] Forever: ${entry.forever.join(', ')}`);
      } catch (error) {
        console.warn(`[${id}] Forever index failed (${error.statusCode ?? error.message}); keeping the previous list.`);
      }
    }
    if (flavors.includes('retail')) entry.retail = ['commodities'];
    next.regions[id] = entry;
  }

  fs.writeFileSync(INDEX_FILE, JSON.stringify(next, null, 2) + '\n', 'utf8');
  writeRegionPacks(next);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[Region index] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { indexClassic, indexForever };
