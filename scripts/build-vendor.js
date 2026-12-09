// Builds the vendor sell prices for one edition, from the Blizzard item records (Forever only for now).
//
// Run this on your own PC once per game patch, not in the hourly harvest. It reads the item IDs
// from the edition's catalog, asks the Blizzard game data API for each item's record, and keeps
// the vendor sell price (what an NPC vendor pays for the item, in copper). Items that vendors do
// not buy are left out. The result is datasets/<flavor>/vendor.json, which the site reads as a
// static file; upload it to R2 with r2-sync (see the note at the bottom).
//
// Credentials come from the environment, never from the repo:
//   BLIZZARD_CLIENT_ID, BLIZZARD_CLIENT_SECRET   (your own Blizzard developer client)
//   BLIZZARD_REGION (default us)
//
// Resumable: items already in vendor.json are skipped, so an interrupted run can be restarted.
//
// Usage: node scripts/build-vendor.js [flavor=forever] [--limit N]
const fs = require('fs');
const path = require('path');
const { createClient } = require('@pinta365/blizzard_api');

const FLAVOR = (process.argv[2] && !process.argv[2].startsWith('--')) ? process.argv[2] : 'forever';
const LIMIT = (() => {
  const i = process.argv.indexOf('--limit');
  return i > -1 ? Number(process.argv[i + 1]) : Infinity;
})();
const STATIC_NAMESPACE = { forever: 'static-forever' }[FLAVOR];
if (!STATIC_NAMESPACE) throw new Error(`Vendor prices are built for forever only for now (got ${FLAVOR}).`);

const REGION = (process.env.BLIZZARD_REGION || 'us').toLowerCase();
const CLIENT_ID = process.env.BLIZZARD_CLIENT_ID;
const CLIENT_SECRET = process.env.BLIZZARD_CLIENT_SECRET;
const DATASETS_DIR = process.env.DATASETS_DIR || path.join(__dirname, '..', 'datasets');
const CONCURRENCY = 8;
const RETRIES = 4;

function readCatalogIds(flavor) {
  const file = path.join(DATASETS_DIR, flavor, 'catalog.json');
  if (!fs.existsSync(file)) {
    throw new Error(`No catalog at ${file}. Pull it first: node scripts/r2-store.js pull-file datasets/${flavor}/catalog.json "${file}"`);
  }
  const catalog = JSON.parse(fs.readFileSync(file, 'utf8'));
  // Base items only: variant keys (e.g. "647:5241") are not part of the price API.
  return Object.keys(catalog.items ?? {}).filter((id) => /^\d+$/.test(id)).map(Number).sort((a, b) => a - b);
}

function readExisting(file) {
  if (!fs.existsSync(file)) return { version: 1, flavor: FLAVOR, generatedAt: null, sellPrices: {}, checked: {} };
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

// A vendor sell price is a positive whole number of copper. Blizzard reports 0 for items no vendor buys.
function sellPriceOf(record) {
  const price = record?.sell_price;
  return Number.isSafeInteger(price) && price > 0 ? price : 0;
}

async function fetchItem(client, id) {
  const origin = `https://${REGION}.api.blizzard.com`;
  const url = `${origin}/data/wow/item/${id}?namespace=${STATIC_NAMESPACE}-${REGION}`;
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await client.requestHref(url);
    } catch (error) {
      if (error?.statusCode === 404) return null;
      const retryable = error?.statusCode === 429 || error?.statusCode >= 500 || !error?.statusCode;
      if (!retryable || attempt >= RETRIES) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** attempt));
    }
  }
}

async function main() {
  if (!CLIENT_ID || !CLIENT_SECRET) {
    throw new Error('Set BLIZZARD_CLIENT_ID and BLIZZARD_CLIENT_SECRET in this terminal first.');
  }
  const ids = readCatalogIds(FLAVOR);
  const output = path.join(DATASETS_DIR, FLAVOR, 'vendor.json');
  const data = readExisting(output);
  const todo = ids.filter((id) => !(String(id) in data.checked)).slice(0, LIMIT);
  console.log(`[Vendor] ${FLAVOR}: ${ids.length} catalog items, ${Object.keys(data.checked).length} already checked, ${todo.length} to look up.`);

  const client = createClient({ region: REGION, clientId: CLIENT_ID, clientSecret: CLIENT_SECRET });
  let failed = 0;
  let next = 0;
  let sinceSave = 0;
  const save = () => {
    data.generatedAt = Math.floor(Date.now() / 1000);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.writeFileSync(output, JSON.stringify(data));
    sinceSave = 0;
  };

  async function worker() {
    while (next < todo.length) {
      const id = todo[next++];
      try {
        const record = await fetchItem(client, id);
        data.checked[String(id)] = 1;
        const price = sellPriceOf(record);
        if (price > 0) data.sellPrices[String(id)] = price;
      } catch (error) {
        failed += 1;
        console.warn(`  item ${id}: ${error?.message ?? error}`);
      }
      sinceSave += 1;
      if (sinceSave >= 200) save();
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  save();
  console.log(`[Vendor] ${FLAVOR}: ${Object.keys(data.sellPrices).length} items with a vendor sell price, ${failed} failed this run.`);
  console.log(`[Vendor] Wrote ${output}`);
  if (failed) console.log('[Vendor] Run it again to retry the failed items.');
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[Vendor] ${error.message}`);
    process.exit(1);
  });
}

module.exports = { sellPriceOf };

