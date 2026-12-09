// Mists of Pandaria Classic: region-wide commodities are harvested next to the realm houses.
const assert = require('assert');
const { harvestClassic } = require('../scripts/harvest.js');

function client({ commodities }) {
  return {
    wowClassic: {
      connectedRealms: async () => ({ connected_realms: [{ href: 'https://us.api.blizzard.com/data/wow/connected-realm/4372?namespace=dynamic-classic-us' }] }),
      connectedRealm: async () => ({ realms: [{ slug: 'atiesh' }] }),
      auctions: async () => ({ auctions: [{ id: 1, item: { id: 19019 }, buyout: 5_000_000, quantity: 1 }] }),
      commodities,
    },
  };
}

(async () => {
  const withCommodities = await harvestClassic(client({
    commodities: async () => ({ auctions: [
      { id: 2, item: { id: 76084 }, unit_price: 120_000, quantity: 20 },
      { id: 3, item: { id: 76084 }, unit_price: 110_000, quantity: 5 },
      { id: 4, item: { id: 72092 }, unit_price: 900, quantity: 200 },
    ] }),
  }), 1_796_760_000);
  assert.deepStrictEqual(Object.keys(withCommodities.partitions).sort(), ['atiesh', 'region']);
  const region = withCommodities.partitions.region.Commodities;
  assert.strictEqual(region['76084'].minPrice, 110_000);
  assert.strictEqual(region['76084'].totalQty, 25);
  assert.strictEqual(region['72092'].listings, 1);
  assert.ok(withCommodities.partitions.atiesh.CrossFaction['19019'], 'realm auctions are still captured');
  console.log('PASS Classic region commodities are captured as region@Commodities');

  const failing = await harvestClassic(client({ commodities: async () => { throw Object.assign(new Error('Not Found'), { statusCode: 404 }); } }), 1_796_760_000);
  assert.deepStrictEqual(Object.keys(failing.partitions), ['atiesh']);
  assert.strictEqual(failing.markets.region, undefined, 'no failed market is recorded');
  console.log('PASS a region without Classic commodities leaves the market out');

  const linksOnly = await harvestClassic(client({ commodities: async () => ({ _links: { self: { href: 'x' } } }) }), 1_796_760_000);
  assert.deepStrictEqual(Object.keys(linksOnly.partitions), ['atiesh']);
  console.log('PASS a links-only commodities answer (no auctions) is treated as empty');
})().catch((error) => { console.error(error); process.exit(1); });
