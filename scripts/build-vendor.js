// Builds the vendor sell prices for one edition from the game's item table, offline.
//
// Input: the ItemSparse table of the edition's game build, as CSV (wago.tools exports it per build:
//   https://wago.tools/db2/ItemSparse/csv?build=<version>). Its SellPrice column is what an NPC
// vendor pays for the item, in copper. Items with SellPrice 0 are left out.
//
// Output: datasets/<flavor>/vendor.json, a small static file the site reads from R2 and shows as
// "Vendor pays". Run it once per game patch, on your own PC; it is not part of the hourly harvest.
//
// Usage: node scripts/build-vendor.js <ItemSparse.csv> <build-version> [flavor=forever]
//   e.g. node scripts/build-vendor.js ItemSparse.csv 1.60.1.71346 forever
//
// Not included: "sold by a vendor" (vendor stock and its price). The table's BuyPrice is set for
// items no vendor sells too, so it cannot be used for that; it needs a vendor-stock source.
const fs = require('fs');
const path = require('path');

const DATASETS_DIR = process.env.DATASETS_DIR || path.join(__dirname, '..', 'datasets');
const SUPPORTED_FLAVORS = ['forever'];

// One CSV line into fields, honouring double quotes ("a, b" is one field; "" is a quote).
function parseCsvLine(line) {
  const fields = [];
  let field = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted) {
      if (ch === '"' && line[i + 1] === '"') { field += '"'; i += 1; }
      else if (ch === '"') quoted = false;
      else field += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { fields.push(field); field = ''; }
    else field += ch;
  }
  fields.push(field);
  return fields;
}

// A vendor sell price is a positive whole number of copper.
function sellPriceOf(value) {
  const price = typeof value === 'string' ? Number(value.trim()) : value;
  return Number.isSafeInteger(price) && price > 0 ? price : 0;
}

// Sell prices by item ID from ItemSparse CSV text.
function sellPricesFromCsv(text) {
  const lines = text.split(/\r?\n/).filter((line) => line.length > 0);
  if (lines.length < 2) throw new Error('The CSV has no rows.');
  const header = parseCsvLine(lines[0]);
  const idCol = header.indexOf('ID');
  const sellCol = header.indexOf('SellPrice');
  if (idCol < 0 || sellCol < 0) throw new Error('Expected ID and SellPrice columns. Is this the ItemSparse table?');
  const sellPrices = {};
  for (const line of lines.slice(1)) {
    const fields = parseCsvLine(line);
    const id = Number(fields[idCol]);
    const price = sellPriceOf(fields[sellCol]);
    if (Number.isSafeInteger(id) && id > 0 && price > 0) sellPrices[String(id)] = price;
  }
  return sellPrices;
}

const HOTFIX_SELL_PRICES = {
  forever: {
    279271: 5000, // Felblood Soul Bag: 8g -> 50s (Blizzard hotfix)
  },
};

function applyVendorHotfixes(flavor, sellPrices) {
  const hotfixes = HOTFIX_SELL_PRICES[flavor];
  if (!hotfixes) return sellPrices;
  const fixed = { ...sellPrices };
  for (const [id, copper] of Object.entries(hotfixes)) {
    if (fixed[id] !== undefined) fixed[id] = copper;
  }
  return fixed;
}

function buildVendorFile({ csvText, build, flavor }) {
  if (!SUPPORTED_FLAVORS.includes(flavor)) throw new Error(`Vendor prices are built for ${SUPPORTED_FLAVORS.join(', ')} only for now (got ${flavor}).`);
  const sellPrices = applyVendorHotfixes(flavor, sellPricesFromCsv(csvText));
  return {
    version: 1,
    flavor,
    source: { table: 'ItemSparse', build },
    generatedAt: Math.floor(Date.now() / 1000),
    sellPrices,
  };
}

function main() {
  const [csvPath, build, flavorArg] = process.argv.slice(2);
  if (!csvPath || !build) {
    throw new Error('Usage: node scripts/build-vendor.js <ItemSparse.csv> <build-version> [flavor=forever]');
  }
  const flavor = flavorArg ?? 'forever';
  const data = buildVendorFile({ csvText: fs.readFileSync(csvPath, 'utf8'), build, flavor });
  const output = path.join(DATASETS_DIR, flavor, 'vendor.json');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, JSON.stringify(data));
  console.log(`[Vendor] ${flavor} ${build}: ${Object.keys(data.sellPrices).length} items with a vendor sell price.`);
  console.log(`[Vendor] Wrote ${output}`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[Vendor] ${error.message}`);
    process.exit(1);
  }
}

module.exports = { parseCsvLine, sellPriceOf, sellPricesFromCsv, applyVendorHotfixes, buildVendorFile };
