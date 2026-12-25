// Vendor sell prices from the game's ItemSparse table: CSV parsing and the copper rule.
const assert = require('assert');
const { parseCsvLine, sellPriceOf, sellPricesFromCsv } = require('../scripts/build-vendor.js');

// Quoted fields keep their commas; doubled quotes are one quote.
assert.deepStrictEqual(parseCsvLine('1,"a, b","say ""hi""",3'), ['1', 'a, b', 'say "hi"', '3']);
assert.deepStrictEqual(parseCsvLine(',,'), ['', '', '']);
console.log('PASS CSV fields keep quoted commas and quotes');

assert.strictEqual(sellPriceOf(50000), 50000);
assert.strictEqual(sellPriceOf('5'), 5);
assert.strictEqual(sellPriceOf('0'), 0, 'items no vendor buys have no price');
assert.strictEqual(sellPriceOf(''), 0);
assert.strictEqual(sellPriceOf('1.5'), 0, 'copper is whole');
assert.strictEqual(sellPriceOf('-3'), 0);
console.log('PASS a vendor sell price is positive whole copper');

const csv = [
  'ID,Description_lang,SellPrice,BuyPrice',
  '272941,"Logs, thick",50000,200000',
  '858,"Heals, a little",25,100',
  '5000,"Nothing",0,300',
  '6000,"Bad",abc,10',
].join('\n');
assert.deepStrictEqual(sellPricesFromCsv(csv), { '272941': 50000, '858': 25 });
console.log('PASS sell prices come from the SellPrice column only, with items that have a price');

assert.throws(() => sellPricesFromCsv('Name,Other\nx,y'), /ID and SellPrice/);
console.log('PASS a CSV without the item columns is refused');

const { applyVendorHotfixes } = require('../scripts/build-vendor.js');
assert.deepStrictEqual(applyVendorHotfixes('forever', { '279271': 80000, '858': 25 }), { '279271': 5000, '858': 25 });
assert.deepStrictEqual(applyVendorHotfixes('classic', { '279271': 80000 }), { '279271': 80000 });
console.log('PASS Forever Felblood Soul Bag hotfix applies 50s without touching other flavors');
