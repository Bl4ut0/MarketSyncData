/**
 * MarketSync DataSync - 90-Day Multi-Flavor Dataset Compiler
 * 
 * Compiles up to 90 days of hourly dataset blocks per game flavor into
 * optimized MarketSyncData.lua builds for each WoW release version:
 *   - Forever (16001)
 *   - ClassicEra / Anniversary / SoD (11509, 11508)
 *   - Classic Progression (50503, 38000, 20506, 20505)
 *   - Retail (120107, 120105, 120100, 120007, 120005, 120001, 120000)
 */

const fs = require('fs');
const path = require('path');
const regions = require('./regions');

const { readJson } = require('./json-io');
const DATASETS_DIR = process.env.DATASETS_DIR || path.join(__dirname, '../datasets');
const ADDON_DIR = path.join(__dirname, '../MarketSyncData');
const DIST_DIR = process.env.MARKETSYNC_BUILD_DIR || path.join(__dirname, '../dist');
const BUILDS_DIR = path.join(DIST_DIR, 'builds');
const RETENTION_DAYS = parseInt(process.env.RETENTION_DAYS || '90', 10);

const FLAVOR_CONFIG = {
  forever: {
    label: 'Forever',
    interfaces: '16001',
    allowLoadGameType: 'camelot'
  },
  anniversary: {
    label: 'Anniversary',
    interfaces: '20506, 20505, 11509, 11508',
    allowLoadGameType: 'classic, tbc'
  },
  classicEra: {
    label: 'ClassicEra',
    interfaces: '11509, 11508',
    allowLoadGameType: 'classic'
  },
  classic: {
    label: 'Classic',
    interfaces: '50503, 38000, 20506, 20505',
    allowLoadGameType: 'classic'
  },
  retail: {
    label: 'Retail',
    interfaces: '120107, 120105, 120100, 120007, 120005, 120001, 120000',
    allowLoadGameType: 'mainline'
  }
};

// Market gate from scripts/pack-markets.json. Only live Forever rulesets ship, so a planned
// market (hardcore until launch) produces no pack. Empty partitions are skipped in the loop below.
const MARKETS = JSON.parse(fs.readFileSync(path.join(__dirname, 'pack-markets.json'), 'utf8'));
const LIVE_FOREVER_RULESETS = new Set(MARKETS.forever.markets.filter(m => m.live).map(m => m.ruleset));
function IsBuildablePartition(flavor, partitionKey) {
  if (flavor !== 'forever') return true;
  // Non-US keys carry a region prefix (eu_pvp@Alliance); the ruleset is what follows it.
  return LIVE_FOREVER_RULESETS.has(partitionKey.replace(/^[a-z]{2}_/, '').split('@')[0]);
}

// Captures known to be wrong (scripts/excluded-blocks.json). They stay in datasets/ but are
// never merged into a pack.
const EXCLUDED_BLOCKS = new Set(JSON.parse(fs.readFileSync(path.join(__dirname, 'excluded-blocks.json'), 'utf8'))
  .blocks.map(b => b.path));
function IsExcludedBlock(flavor, date, file, region = 'us') {
  return EXCLUDED_BLOCKS.has(`${regions.datasetPrefix(region)}/${flavor}/${date}/${file}`);
}

// Lowercase letters and digits only, the form the loader compares realm names in.
const realmAlias = (name) => String(name).toLowerCase().replace(/[^a-z0-9]/g, '');

// US partition keys and pack names are unprefixed (as they always were). Every other region is
// prefixed, so the same realm or ruleset in two regions never shares a key: eu_garalon@CrossFaction,
// eu_pvp@Alliance, eu_region@Commodities. Packs follow the same rule (MarketSyncData_Classic_eu_garalon).
function prefixFor(region) { return region === 'us' ? '' : `${region}_`; }
function regionOfKey(key) { const m = /^([a-z]{2})_/.exec(key); return m ? m[1] : 'us'; }

// Which LoadOnDemand pack holds which partitions. Forever: one pack per live ruleset and
// faction, each with its ruleset's Neutral data. Classic: one pack per connected realm.
// Retail: one pack per region's commodities. Every region's packs go into the same core addon.
// Outside the US a connected-realm pack is named by the group's first realm alphabetically
// (eu_garalon, not the API's primary realm), so the name stays the same whichever realm the API
// lists first. US packs keep their established names.
function PackSlugFor(region, slug, connectedRealmsByRegion) {
  if (region === 'us') return slug;
  const groups = Object.values((connectedRealmsByRegion || {})[region] || {});
  const group = groups.find(g => g.primarySlug === slug || (g.slugs || []).includes(slug));
  return group && group.slugs && group.slugs.length ? [...group.slugs].sort()[0] : slug;
}

function PlanPacks(flavor, partitionKeys, connectedRealmsByRegion = {}) {
  const have = new Set(partitionKeys);
  const packs = [];
  if (flavor === 'forever') {
    for (const region of regions.regionIds()) {
      const pre = prefixFor(region);
      const tag = prefixFor(region);
      for (const market of MARKETS.forever.markets.filter(m => m.live)) {
        for (const faction of MARKETS.forever.factions) {
          const own = `${pre}${market.ruleset}@${faction}`;
          if (!have.has(own)) continue;
          packs.push({ region, name: `MarketSyncData_Forever_${tag}${market.ruleset}_${faction}`, own,
            partitions: [own, `${pre}${market.ruleset}@Neutral`].filter(k => have.has(k)),
            notes: `the ${regions.regionConfig(region).name} ${market.ruleset} ${faction} market (includes Neutral auction data)` });
        }
      }
    }
  } else if (flavor === 'classic' && MARKETS.classic.live) {
    for (const key of [...have].filter(k => k.endsWith('@CrossFaction')).sort()) {
      const region = regionOfKey(key);
      const slug = key.slice(prefixFor(region).length).split('@')[0];
      const packSlug = PackSlugFor(region, slug, connectedRealmsByRegion);
      packs.push({ region, name: `MarketSyncData_Classic_${prefixFor(region)}${packSlug}`, own: key, partitions: [key],
        notes: `the ${slug} connected realm (both factions)` });
    }
  } else if (flavor === 'retail') {
    for (const key of [...have].filter(k => k.endsWith('region@Commodities')).sort()) {
      const region = regionOfKey(key);
      if (!(MARKETS.retail.regions.find(r => r.region === region) || {}).live) continue;
      packs.push({ region, name: `MarketSyncData_Retail_${region}`, own: key, partitions: [key],
        notes: `the ${region.toUpperCase()} region-wide commodities market` });
    }
  }
  return packs;
}

// Index.lua for the core loader: market key -> pack addon, and every realm name that shares a
// Classic auction house -> that house's partition. Realm names are compared as letters and
// digits only, so "Old Blanchy", "OldBlanchy" and "old-blanchy" all match, and the Oceanic
// realms match with or without their "(AU)" suffix. Keys carry the region prefix, so one core
// serves every region and the loader picks the client's region.
function BuildIndexLua(flavor, packs, connectedRealmsByRegion = {}) {
  const index = {};
  const realms = {};
  for (const pack of packs) {
    const entry = { addon: pack.name, partition: pack.own };
    index[pack.own] = entry;
    if (flavor !== 'classic') continue;
    const pre = prefixFor(pack.region);
    const slug = pack.own.slice(pre.length).split('@')[0];
    const groups = Object.values(connectedRealmsByRegion[pack.region] || {});
    const group = groups.find(g => g.primarySlug === slug || (g.slugs || []).includes(slug));
    for (const realm of new Set([slug, ...((group && group.slugs) || [])])) {
      const aliases = [realmAlias(realm)];
      if (/-au$/.test(realm)) aliases.push(realmAlias(realm.slice(0, -3)));
      for (const alias of aliases) {
        const key = `${pre}${alias}`;
        if (!alias || (realms[key] && realms[key] !== pack.own)) continue;
        realms[key] = pack.own;
        index[`${key}@CrossFaction`] = entry;
      }
    }
  }
  const q = (v) => JSON.stringify(v);
  let lua = `-- Generated by scripts/compile.js. Maps each market to the LoadOnDemand pack that holds it.\n`;
  lua += `MarketSyncData = MarketSyncData or {}\n`;
  lua += `MarketSyncData.Index = {\n`;
  for (const key of Object.keys(index).sort()) {
    lua += `  [${q(key)}] = { addon = ${q(index[key].addon)}, partition = ${q(index[key].partition)} },\n`;
  }
  lua += `}\nMarketSyncData.RealmPartitions = {\n`;
  for (const alias of Object.keys(realms).sort()) lua += `  [${q(alias)}] = ${q(realms[alias])},\n`;
  lua += `}\n`;
  return { lua, index, realms };
}

if (!fs.existsSync(DIST_DIR)) fs.mkdirSync(DIST_DIR, { recursive: true });
if (!fs.existsSync(BUILDS_DIR)) fs.mkdirSync(BUILDS_DIR, { recursive: true });

// Same tiers as MarketSync's in-game retention (Core.lua DownsampleRetention):
//   Hot  (age 0-7 days):   every 30-minute snapshot, "offset:price36:qty36,..."
//   Warm (age 8-30 days):  one daily summary, "D:min36:max36:avg36:vol36"
//   Cold (age 31+ days):   one weekly summary per week, key "W_<week>", "W:min36:max36:avg36:vol36"
const HOT_DAYS = 7;
const WARM_DAYS = 30;
const b36 = n => Math.round(n).toString(36);

function compactBuckets(buckets) {
  if (buckets._s) return buckets;
  let min = Infinity, max = 0, sum = 0, vol = 0, count = 0;
  for (const o of Object.keys(buckets)) {
    const { p, q } = buckets[o];
    if (p < min) min = p;
    if (p > max) max = p;
    sum += p;
    vol += q;
    count++;
  }
  return { _s: true, min, max, sum, vol, count };
}

function dailySummary(buckets) {
  if (buckets._s) {
    return { min: buckets.min, max: buckets.max, avg: Math.floor(buckets.sum / buckets.count), vol: buckets.vol };
  }
  let min = Infinity, max = 0, sum = 0, vol = 0, count = 0;
  for (const o of Object.keys(buckets)) {
    const { p, q } = buckets[o];
    if (p < min) min = p;
    if (p > max) max = p;
    sum += p;
    vol += q;
    count++;
  }
  return { min, max, avg: Math.floor(sum / count), vol };
}

// Mirrors MarketSync.MergeCompactRecords: avg weighted by volume.
function mergeSummary(a, b) {
  if (!a) return b;
  if (!b) return a;
  const total = a.vol + b.vol;
  const avg = total > 0 ? Math.floor((a.avg * a.vol + b.avg * b.vol) / total) : Math.floor((a.avg + b.avg) / 2);
  return { min: Math.min(a.min, b.min), max: Math.max(a.max, b.max), avg, vol: total };
}

function tieredHistory(days, todayIdx) {
  const entries = [];
  const weekly = {};
  for (const dStr of Object.keys(days)) {
    const d = Number(dStr);
    const age = todayIdx - d;
    const buckets = days[d];
    if (age <= HOT_DAYS) {
      const granular = Object.keys(buckets).map(Number).sort((a, b) => a - b)
        .map(o => `${o}:${b36(buckets[o].p)}:${b36(buckets[o].q)}`);
      entries.push(`[${d}] = "${granular.join(',')}"`);
    } else if (age <= WARM_DAYS) {
      const s = dailySummary(buckets);
      entries.push(`[${d}] = "D:${b36(s.min)}:${b36(s.max)}:${b36(s.avg)}:${b36(s.vol)}"`);
    } else {
      const wk = Math.floor(d / 7);
      weekly[wk] = mergeSummary(weekly[wk], dailySummary(buckets));
    }
  }
  for (const wk of Object.keys(weekly).map(Number).sort((a, b) => a - b)) {
    const s = weekly[wk];
    entries.push(`["W_${wk}"] = "W:${b36(s.min)}:${b36(s.max)}:${b36(s.avg)}:${b36(s.vol)}"`);
  }
  return entries;
}

// Every region that has data for this flavor. US reads DATASETS_DIR; others read <DATASETS_DIR>/<region>.
function regionSources(flavor) {
  return regions.regionIds()
    .filter(r => r === 'us' || regions.regionFlavors(r).includes(flavor))
    .map(region => ({
      region,
      flavorDir: path.join(region === 'us' ? DATASETS_DIR : path.join(DATASETS_DIR, region), flavor),
      prefix: prefixFor(region),
    }));
}

function formatPartitionLua(partitionKey, items, todayIdx) {
  // Lua 5.1 caps each function at 262143 constants, and every history string and key is one.
  // Items are written in chunks, each inside its own function, so no single function overflows.
  const CONSTANT_BUDGET = 150000;
  const keys = Object.keys(items);
  let body = `MarketSyncDataDB["${partitionKey}"] = MarketSyncDataDB["${partitionKey}"] or {}\n`;
  let chunk = [];
  let budget = 0;
  const flush = () => {
    if (chunk.length === 0) return;
    body += `;(function(t)\n${chunk.join('')}end)(MarketSyncDataDB["${partitionKey}"])\n`;
    chunk = [];
    budget = 0;
  };
  for (const key of keys) {
    const e = items[key];
    const hist = tieredHistory(e.days, todayIdx);
    // Rough constant cost: key, m, q, t, plus a key and value string per history entry.
    const cost = 4 + 2 * hist.length;
    if (budget + cost > CONSTANT_BUDGET) flush();
    budget += cost;
    chunk.push(`  t["${key}"] = { m = ${e.m}, q = ${e.q}, t = ${e.t}, h = { ${hist.join(', ')} } }\n`);
  }
  flush();
  body += `\n`;
  return body;
}

function buildHeaderLua(flavor, dateStr, versionTag, unixNow, now, blocksMerged, blocksExcluded) {
  let lua = `-- ============================================================================\n`;
  lua += `-- MarketSyncData (${flavor}) - 90-Day Compiled Auction Dataset (${dateStr})\n`;
  lua += `-- ============================================================================\n`;
  lua += `-- Generated: ${now.toISOString()}\n`;
  lua += `-- Retention Window: ${RETENTION_DAYS} days | Blocks Merged: ${blocksMerged} | Excluded: ${blocksExcluded}\n`;
  lua += `-- ============================================================================\n\n`;
  lua += `MarketSyncData = MarketSyncData or {}\n`;
  lua += `MarketSyncDataDB = MarketSyncDataDB or {}\n`;
  lua += `MarketSyncData.generatedAt = ${unixNow}\n`;
  lua += `MarketSyncData.version = "${versionTag}"\n`;
  lua += `MarketSyncData.flavor = "${flavor}"\n\n`;
  return lua;
}

function compactOldDays(mergedPartitions, compactBeforeDayIdx) {
  for (const partition of Object.values(mergedPartitions)) {
    for (const item of Object.values(partition)) {
      const days = item.days;
      for (const dStr of Object.keys(days)) {
        const d = Number(dStr);
        if (d < compactBeforeDayIdx && !days[d]._s) {
          days[d] = compactBuckets(days[d]);
        }
      }
    }
  }
}

function compileFlavor(flavor, now = new Date()) {
  const cutoffDate = new Date(now.getTime() - RETENTION_DAYS * 86400 * 1000).toISOString().slice(0, 10);
  const dateStr = now.toISOString().slice(0, 10);
  const versionTag = dateStr.replace(/-/g, '.');
  const unixNow = Math.floor(now.getTime() / 1000);
  const todayIdx = Math.floor(unixNow / 86400);

  const cfg = FLAVOR_CONFIG[flavor];
  const splitPacks = flavor === 'forever' || flavor === 'classic' || flavor === 'retail';
  const buildAddonDir = path.join(BUILDS_DIR, cfg.label, 'MarketSyncData');
  if (!fs.existsSync(buildAddonDir)) fs.mkdirSync(buildAddonDir, { recursive: true });
  fs.copyFileSync(path.join(ADDON_DIR, 'Core.lua'), path.join(buildAddonDir, 'Core.lua'));

  const packsDir = path.join(BUILDS_DIR, cfg.label, 'packs');
  fs.rmSync(packsDir, { recursive: true, force: true });
  if (splitPacks) fs.mkdirSync(packsDir, { recursive: true });

  let blocksMerged = 0;
  let blocksExcluded = 0;
  let totalUniqueItems = 0;
  const allPacks = [];
  const allPartitions = [];
  const latestRealmsByRegion = {};
  const singleFileBodies = [];

  // Process one region at a time and compact finished Warm/Cold days so memory stays bounded
  // even across 90 days and all four regions (instead of holding every 30-min bucket in RAM).
  for (const { region, flavorDir, prefix } of regionSources(flavor)) {
    const mergedPartitions = {};
    const latestScanByPartition = {};
    let regionBlocksMerged = 0;
    let regionBlocksExcluded = 0;
    let latestRealms = null;

    if (fs.existsSync(flavorDir)) {
      const dateDirs = fs.readdirSync(flavorDir)
        .filter(d => /^\d{4}-\d{2}-\d{2}$/.test(d) && d >= cutoffDate)
        .sort();

      for (const dDir of dateDirs) {
        const fullDateDir = path.join(flavorDir, dDir);
        const blockFiles = fs.readdirSync(fullDateDir).filter(f => f.endsWith('.json')).sort();

        for (const file of blockFiles) {
          if (IsExcludedBlock(flavor, dDir, file, region)) {
            regionBlocksExcluded++;
            continue;
          }
          try {
            // Captures arrive from R2 still gzipped (scripts/r2-store.js pull-window).
            const block = readJson(path.join(fullDateDir, file));
            if (!block.rulesets) continue;
            regionBlocksMerged++;
            if (block.connectedRealms && (!latestRealms || block.timestamp >= latestRealms.timestamp)) {
              latestRealms = { timestamp: block.timestamp, map: block.connectedRealms };
            }

            for (const [rulesetKey, factions] of Object.entries(block.rulesets)) {
              for (const [factionName, items] of Object.entries(factions)) {
                const partitionKey = `${prefix}${rulesetKey}@${factionName}`;
                if (!mergedPartitions[partitionKey]) mergedPartitions[partitionKey] = {};
                const partition = mergedPartitions[partitionKey];

                for (const [itemKey, entry] of Object.entries(items)) {
                  if (!(entry.minPrice > 0)) continue;
                  const obsTime = entry.time || block.timestamp;
                  if (block.stats?.status !== 'simulated' && Number.isFinite(obsTime)) {
                    latestScanByPartition[partitionKey] = Math.max(latestScanByPartition[partitionKey] || 0, obsTime);
                  }
                  if (!partition[itemKey]) partition[itemKey] = { m: entry.minPrice, q: entry.totalQty, t: obsTime, days: {} };
                  const existing = partition[itemKey];
                  if (obsTime >= existing.t) {
                    existing.m = entry.minPrice;
                    existing.q = entry.totalQty;
                    existing.t = obsTime;
                  }
                  // Every hourly snapshot is kept, in MarketSync's in-game granular format:
                  // days[scanDay][bucketOffset] = { p, q, t }. Scan day = floor(unix / 86400) and
                  // bucket offset = 30-minute slot within that day (0..47), as MarketSync computes them.
                  if (entry.minPrice > 0) {
                    const dayIndex = Math.floor(obsTime / 86400);
                    const offset = Math.floor((obsTime % 86400) / 1800);
                    const dayBuckets = existing.days[dayIndex] || (existing.days[dayIndex] = {});
                    if (dayBuckets._s) {
                      if (entry.minPrice < dayBuckets.min) dayBuckets.min = entry.minPrice;
                      if (entry.minPrice > dayBuckets.max) dayBuckets.max = entry.minPrice;
                      dayBuckets.sum += entry.minPrice;
                      dayBuckets.vol += entry.totalQty;
                      dayBuckets.count += 1;
                    } else {
                      const snap = dayBuckets[offset];
                      if (!snap || obsTime >= snap.t) {
                        dayBuckets[offset] = { p: entry.minPrice, q: entry.totalQty, t: obsTime };
                      }
                    }
                  }
                }
              }
            }
          } catch (err) {
            console.warn(`[Compiler] Error reading ${flavor}/${dDir}/${file}: ${err.message}`);
          }
        }

        // Compact days strictly older than this date directory minus 1 and outside the hot window.
        const dirDayIdx = Math.floor(Date.parse(`${dDir}T00:00:00Z`) / 86400000);
        const compactBefore = Math.min(dirDayIdx - 1, todayIdx - HOT_DAYS);
        if (compactBefore > 0) compactOldDays(mergedPartitions, compactBefore);
      }
    }

    blocksMerged += regionBlocksMerged;
    blocksExcluded += regionBlocksExcluded;
    latestRealmsByRegion[region] = latestRealms;

    const partitionLua = {};
    for (const partitionKey of Object.keys(mergedPartitions)) {
      allPartitions.push(partitionKey);
      const items = mergedPartitions[partitionKey];
      delete mergedPartitions[partitionKey];
      if (!IsBuildablePartition(flavor, partitionKey)) continue;
      const count = Object.keys(items).length;
      if (count === 0) continue;
      totalUniqueItems += count;
      partitionLua[partitionKey] = formatPartitionLua(partitionKey, items, todayIdx);
    }

    if (splitPacks) {
      const regionRealms = latestRealms ? { [region]: latestRealms.map } : {};
      const regionPacks = PlanPacks(flavor, Object.keys(partitionLua), regionRealms);
      const headerLua = buildHeaderLua(flavor, dateStr, versionTag, unixNow, now, regionBlocksMerged, regionBlocksExcluded);
      for (const pack of regionPacks) {
        const packDir = path.join(packsDir, pack.name);
        fs.mkdirSync(packDir, { recursive: true });
        fs.writeFileSync(path.join(packDir, `${pack.name}.lua`), headerLua + pack.partitions.map(k => partitionLua[k]).join(''), 'utf8');
        fs.writeFileSync(path.join(packDir, `${pack.name}.toc`), [
          `## Interface: ${cfg.interfaces}`,
          `## Title: ${pack.name}`,
          `## Notes: MarketSync data pack for ${pack.notes}.`,
          `## Author: MarketSync Team`,
          `## Version: ${versionTag}`,
          `## Dependencies: MarketSync`,
          `## OptionalDeps: MarketSyncData`,
          `## LoadOnDemand: 1`,
          `## DefaultState: Enabled`,
          `## AllowLoadGameType: ${cfg.allowLoadGameType}`,
          `## X-Category: Auction & Economy`,
          `## X-Part-Of: MarketSync`,
          `## X-PackDate: ${dateStr}`,
          // Login compares the character's market scan time, independently of Neutral data and build time.
          `## X-PackLastSlot: ${latestScanByPartition[pack.own] || 0}`,
          ``,
          `${pack.name}.lua`,
          ``
        ].join('\n'), 'utf8');
        allPacks.push(pack);
      }
    } else {
      for (const body of Object.values(partitionLua)) singleFileBodies.push(body);
    }
  }

  // Forever, Classic and Retail are split into LoadOnDemand packs (see PlanPacks). The core
  // addon then holds only the loader and Index.lua, and the character's own pack is loaded
  // on demand. Anniversary and Classic Era keep the single MarketSyncData.lua.
  const tocContent = [
    `## Interface: ${cfg.interfaces}`,
    `## Title: MarketSyncData (${cfg.label})`,
    `## Notes: ${splitPacks ? 'Loader for the MarketSync data packs' : '90-day compiled auction data pack for MarketSync'} (${cfg.label}).`,
    `## Author: MarketSync Team`,
    `## Version: ${versionTag}`,
    `## OptionalDeps: MarketSync`,
    `## DefaultState: Enabled`,
    `## LoadOnDemand: 0`,
    `## AllowLoadGameType: ${cfg.allowLoadGameType}`,
    `## X-Category: Auction & Economy`,
    `## X-Part-Of: MarketSync`,
    `## X-PackDate: ${dateStr}`,
    ``,
    ...(splitPacks ? ['Flavor.lua', 'Index.lua'] : []),
    `Core.lua`,
    ...(splitPacks ? [] : ['MarketSyncData.lua']),
    ``
  ].join('\n');
  fs.writeFileSync(path.join(buildAddonDir, 'MarketSyncData.toc'), tocContent, 'utf8');

  const built = allPacks.map(p => p.name);
  if (splitPacks) {
    // Flavor is set before Core.lua runs, so the loader knows to load a pack before any pack is loaded.
    fs.writeFileSync(path.join(buildAddonDir, 'Flavor.lua'), `MarketSyncData = MarketSyncData or {}\nMarketSyncData.flavor = "${flavor}"\n`, 'utf8');
    fs.writeFileSync(path.join(buildAddonDir, 'Index.lua'), BuildIndexLua(flavor, allPacks, Object.fromEntries(Object.entries(latestRealmsByRegion).map(([r, v]) => [r, v && v.map]))).lua, 'utf8');
    fs.rmSync(path.join(buildAddonDir, 'MarketSyncData.lua'), { force: true });
    if (flavor === 'forever') {
      for (const market of MARKETS.forever.markets.filter(m => m.live)) {
        for (const faction of MARKETS.forever.factions) {
          if (!allPacks.some(p => p.own === `${market.ruleset}@${faction}`)) {
            console.warn(`[Compiler] ${cfg.label}: no data for ${market.ruleset}@${faction}; no pack built.`);
          }
        }
      }
    }
    console.log(`[Compiler] ${cfg.label}: ${built.length} pack(s) -> ${packsDir}`);
  } else {
    const headerLua = buildHeaderLua(flavor, dateStr, versionTag, unixNow, now, blocksMerged, blocksExcluded);
    fs.writeFileSync(path.join(buildAddonDir, 'MarketSyncData.lua'), headerLua + singleFileBodies.join(''), 'utf8');
  }

  console.log(`[Compiler] ${cfg.label}: ${blocksMerged} blocks merged -> ${totalUniqueItems} records.`);

  return {
    flavor,
    label: cfg.label,
    blocksMerged,
    blocksExcluded,
    packs: built,
    partitions: allPartitions,
    totalUniqueItems
  };
}

function compileAll() {
  const now = new Date();
  const dateStr = now.toISOString().slice(0, 10);
  const summary = {
    date: dateStr,
    version: dateStr.replace(/-/g, '.'),
    retentionDays: RETENTION_DAYS,
    generatedAt: now.toISOString(),
    flavors: {}
  };

  for (const flavor of Object.keys(FLAVOR_CONFIG)) {
    summary.flavors[flavor] = compileFlavor(flavor, now);
  }

  fs.writeFileSync(path.join(DIST_DIR, 'compile-summary.json'), JSON.stringify(summary, null, 2), 'utf8');
  return summary;
}

if (require.main === module) {
  compileAll();
}

module.exports = { compileAll, compileFlavor, FLAVOR_CONFIG, IsBuildablePartition, IsExcludedBlock, PlanPacks, BuildIndexLua, EXCLUDED_BLOCKS };
