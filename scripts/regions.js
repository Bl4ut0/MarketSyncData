// Region settings for the harvester, the hour check and the region index.
// See scripts/regions.json. US keeps the original datasets/ layout; every
// other region writes to datasets/<region>/ with the same structure inside.
const path = require('path');

const ROOT = path.join(__dirname, '..');
const CONFIG = require('./regions.json');

function regionIds() {
  const wanted = (process.env.HARVEST_REGIONS || '').split(/[\s,]+/).filter(Boolean);
  const known = Object.keys(CONFIG.regions);
  if (!wanted.length) return known;
  const unknown = wanted.filter((id) => !known.includes(id));
  if (unknown.length) throw new Error('Unknown region(s): ' + unknown.join(', '));
  return wanted;
}

function regionConfig(id) {
  const config = CONFIG.regions[id];
  if (!config) throw new Error('Unknown region: ' + id);
  return config;
}

// Repo-relative folder, used in index.json block paths ("datasets/eu").
function datasetPrefix(id) {
  return regionConfig(id).datasets;
}

function datasetsDir(id) {
  return path.join(ROOT, datasetPrefix(id));
}

function regionFlavors(id) {
  return [...regionConfig(id).flavors];
}

// Readable label for a realm name as a pack key segment: "Jin'do" -> "jindo".
function slugify(name) {
  return String(name).toLowerCase().replace(/['’]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

// Blizzard has no auction API for these editions yet. Their data will come
// from player scan uploads, so the live harvest never calls the API for
// them. Their packs are still compiled and released (empty until uploads
// start). Set HARVEST_PLAYER_DATA_FLAVORS=1 to call the API for them anyway.
// Lives here, not in harvest.js, so the hour check runs before npm ci.
const PLAYER_DATA_FLAVORS = new Set(['anniversary', 'classicEra']);
function harvestsFromApi(flavor) {
  return !PLAYER_DATA_FLAVORS.has(flavor) || process.env.HARVEST_PLAYER_DATA_FLAVORS === '1';
}

// Forever ruleset keys by Blizzard ruleset ID. Blizzard returns ruleset names in the
// region's own language (Korean and Chinese names have no Latin letters), so the name
// cannot be the key outside the US. These IDs match the US harvester's house table.
const FOREVER_RULESET_NAMES = { 1: 'pvp', 2: 'normal', 3: 'roleplay', 15: 'roleplaypvp' };
// Auction houses per Forever ruleset ID. The IDs are the same in every region.
const FOREVER_RULESET_HOUSES = {
  1: { Alliance: 110, Horde: 113, Neutral: 116 },  // PvP
  2: { Alliance: 111, Horde: 114, Neutral: 117 },  // Normal
  3: { Alliance: 119, Horde: 120, Neutral: 121 },  // Roleplay
  15: { Alliance: 123, Horde: 124, Neutral: 125 }, // Roleplay PvP
};

function foreverRulesetKey(id, name) {
  if (FOREVER_RULESET_NAMES[id]) return FOREVER_RULESET_NAMES[id];
  return String(name ?? '').toLowerCase().replace(/[^a-z0-9]/g, '') || 'ruleset' + id;
}

module.exports = { CONFIG, regionIds, regionConfig, datasetPrefix, datasetsDir, regionFlavors, slugify, harvestsFromApi, foreverRulesetKey, FOREVER_RULESET_HOUSES };
