// Vendor sell prices: only positive copper values are kept.
const assert = require('assert');
const { sellPriceOf } = require('../scripts/build-vendor.js');

assert.strictEqual(sellPriceOf({ sell_price: 5 }), 5);
assert.strictEqual(sellPriceOf({ sell_price: 0 }), 0, 'items no vendor buys have no price');
assert.strictEqual(sellPriceOf({}), 0);
assert.strictEqual(sellPriceOf(null), 0, 'a 404 item record is no price');
assert.strictEqual(sellPriceOf({ sell_price: '12' }), 0, 'strings are not copper');
assert.strictEqual(sellPriceOf({ sell_price: 1.5 }), 0, 'copper is whole');
console.log('PASS vendor sell prices keep only positive whole copper values');
