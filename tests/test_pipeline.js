/**
 * MarketSync DataSync - Multi-Flavor Pipeline Integration Test Suite
 */

const fs = require('fs');
const path = require('path');
const assert = require('assert');
const os = require('os');

const TEST_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'marketsync-data-test-'));
const TEST_DATASETS_DIR = path.join(TEST_ROOT, 'datasets');
const TEST_BUILD_DIR = path.join(TEST_ROOT, 'builds');
process.env.DATASETS_DIR = TEST_DATASETS_DIR;
process.env.MARKETSYNC_BUILD_DIR = TEST_BUILD_DIR;
delete process.env.BLIZZARD_CLIENT_ID;
delete process.env.BLIZZARD_CLIENT_SECRET;
delete process.env.REQUIRE_LIVE_HARVEST;

const { harvest, harvestFactionRealms, aggregateAuctionListings } = require('../scripts/harvest');
const { updateItemCatalog } = require('../scripts/catalog');
const { compileAll } = require('../scripts/compile');
const { packageAll } = require('../scripts/package');
const { prepareAnalytics } = require('../scripts/prepare-analytics');

async function runTests() {
  console.log('=== Running MarketSync DataSync Multi-Flavor Pipeline Tests ===');

  // 1. Test Listing Aggregator
  console.log('Testing listing aggregation...');
  const mockAuctions = [
    { id: 101, item: { id: 13464 }, buyout: 25000, quantity: 2 },
    { id: 102, item: { id: 13464 }, buyout: 30000, quantity: 2 },
    { id: 103, item: { id: 14344 }, bid: 220000, quantity: 1 },
    { id: 108, item: { id: 10025 }, bid: 200, quantity: 1 },
    { id: 109, item: { id: 10025 }, buyout: 21000, bid: 15000, quantity: 1 },
    { id: 110, item: { id: 10025 }, buyout: 45300, quantity: 1 },
    { id: 104, item: { id: 19999, modifiers: [{ type: 1, value: 832 }] }, buyout: 5000, quantity: 1 },
    { id: 105, item: { id: 2447 }, unit_price: 15, quantity: 30 },
    { id: 106, item: { id: 82800, pet_species_id: 159 }, buyout: 500, quantity: 1 },
    { id: 107, item: { id: 2447, rand: -1 }, buyout: 1, quantity: 20 }
  ];
  const mockCommodities = [
    { id: 201, item: { id: 13463 }, unit_price: 8500, quantity: 20 },
    { id: 202, item: { id: 13463 }, unit_price: 9000, quantity: 40 }
  ];

  const aggregated = aggregateAuctionListings(mockAuctions, mockCommodities, 1795300000);
  assert.strictEqual(aggregated['13464'].minPrice, 12500);
  assert.strictEqual(aggregated['13464'].maxPrice, 15000);
  assert.strictEqual(aggregated['13464'].totalQty, 4);
  assert.strictEqual(aggregated['13464'].bidMinPrice, undefined);
  assert.strictEqual(aggregated['14344'].minPrice, 0);
  assert.strictEqual(aggregated['14344'].totalQty, 0);
  assert.strictEqual(aggregated['14344'].listings, 0);
  assert.strictEqual(aggregated['14344'].bidMinPrice, 220000);
  assert.strictEqual(aggregated['14344'].bidMaxPrice, 220000);
  assert.strictEqual(aggregated['14344'].bidQty, 1);
  assert.strictEqual(aggregated['14344'].bidListings, 1);
  assert.strictEqual(aggregated['10025'].minPrice, 21000);
  assert.strictEqual(aggregated['10025'].maxPrice, 45300);
  assert.strictEqual(aggregated['10025'].totalQty, 2);
  assert.strictEqual(aggregated['10025'].listings, 2);
  assert.strictEqual(aggregated['10025'].bidMinPrice, 200);
  assert.strictEqual(aggregated['10025'].bidMaxPrice, 200);
  assert.strictEqual(aggregated['10025'].bidQty, 1);
  assert.strictEqual(aggregated['10025'].bidListings, 1);
  assert.strictEqual(aggregated['19999:832'].minPrice, 5000);
  assert.strictEqual(aggregated['13463'].minPrice, 8500);
  assert.strictEqual(aggregated['13463'].totalQty, 60);
  assert.strictEqual(aggregated['13463'].listings, 2);
  assert.strictEqual(aggregated['2447'].totalQty, 30);
  assert.strictEqual(aggregated['82800:159'].listings, 1);
  assert.strictEqual(aggregated['2447:-1'].minPrice, 1);
  console.log('  [PASS] Listing aggregation passed.');

  const analyticsDir = path.join(TEST_ROOT, 'analytics-fixture');
  const date = '2026-11-23';
  const dateDir = path.join(analyticsDir, 'forever', date);
  fs.mkdirSync(dateDir, { recursive: true });
  const captures = Array.from({ length: 14 }, (_, i) => {
    const hour = String(i).padStart(2, '0');
    const timestamp = 1795392000 + i * 3600;
    const simulated = i === 13;
    fs.writeFileSync(path.join(dateDir, `${hour}-00.json`), JSON.stringify({
      flavor: 'forever',
      timestamp,
      stats: { status: simulated ? 'simulated' : 'live' },
      rulesets: { pvp: { Alliance: aggregated } },
    }));
    return {
      flavor: 'forever', date, hour, path: `datasets/forever/${date}/${hour}-00.json`,
      timestamp, simulated, items: Object.keys(aggregated).length, volume: 100,
    };
  });
  const analyticsIndex = path.join(analyticsDir, 'index.json');
  fs.writeFileSync(analyticsIndex, JSON.stringify({ blocks: captures }));
  assert.strictEqual(prepareAnalytics(analyticsDir), 1);
  const indexed = JSON.parse(fs.readFileSync(analyticsIndex, 'utf8')).blocks;
  const manifest = indexed[12].analytics;
  assert.deepStrictEqual(manifest.partitions.map(({ key, factions }) => [key, factions]), [['pvp', ['Alliance']]]);
  assert.strictEqual(indexed[0].analytics, undefined);
  assert.strictEqual(indexed[13].analytics, undefined);
  for (const hours of [24, 168, 720]) {
    const report = JSON.parse(fs.readFileSync(path.join(
      analyticsDir, 'analytics', 'v2', 'forever', manifest.revision, 'pvp', 'Alliance', `${hours}.json`
    ), 'utf8'));
    assert.equal(report.timestamp, captures[12].timestamp);
    assert.equal(report.views.all.macro.sampledCaptures, 8);
    const flower = report.items.find(({ row }) => row.itemKey === '2447');
    assert.equal(flower.row.totalQty, 50);
    assert.equal(flower.baselineQty, 50);
    assert.equal(flower.row.minPrice, 1);
    assert.ok(report.items.some(({ row }) => row.itemKey === '82800:159'));
  }
  assert.strictEqual(prepareAnalytics(analyticsDir), 0);
  console.log('  [PASS] Published three analytics windows with variant totals and live captures.');

  const mockClient = {
    async requestHref(href) {
      const url = new URL(href);
      assert.equal(url.searchParams.get('namespace'), 'dynamic-classicann-us');
      switch (url.pathname) {
        case '/data/wow/connected-realm/index':
          return { connected_realms: [{ href: 'https://us.api.blizzard.com/data/wow/connected-realm/123' }] };
        case '/data/wow/connected-realm/123':
          return { realms: [{ slug: 'dreamscythe' }] };
        case '/data/wow/connected-realm/123/auctions/index':
          return { auctions: [
            { name: 'Alliance', key: { href: 'https://us.api.blizzard.com/data/wow/connected-realm/123/auctions/2' } },
            { name: 'Horde', id: 6 }, { name: 'Neutral', id: 7 }
          ] };
        case '/data/wow/connected-realm/123/auctions/2':
          return { auctions: [{ item: { id: 2447 }, unit_price: 15, quantity: 30 }] };
        case '/data/wow/connected-realm/123/auctions/6':
          return { auctions: [] };
        case '/data/wow/connected-realm/123/auctions/7':
          throw Object.assign(new Error('Gateway unavailable'), { statusCode: 503 });
        default:
          throw new Error('Unexpected request ' + url.pathname);
      }
    },
  };
  const scan = await harvestFactionRealms(mockClient, 1795300000, 'Anniversary', 'dynamic-classicann-us');
  assert.equal(scan.markets.dreamscythe.Alliance.status, 'available');
  assert.equal(scan.markets.dreamscythe.Horde.status, 'empty');
  assert.equal(scan.markets.dreamscythe.Neutral.status, 'unavailable');
  assert.equal(scan.totalVolume, 30);

  await updateItemCatalog({
    client: {
      async requestHref(href) {
        const url = new URL(href);
        assert.equal(url.searchParams.get('namespace'), 'static-classicann-us');
        assert.equal(url.searchParams.get('id'), '[2001,3000]');
        return { results: [{ data: {
          id: 2447, name: { en_US: 'Peacebloom' }, item_class: { id: 7 },
          item_subclass: { id: 9, name: { en_US: 'Herb' } },
        } }] };
      },
    },
    flavor: 'anniversary', region: 'us', partitions: scan.partitions, datasetsDir: TEST_DATASETS_DIR, now: new Date(),
  });
  const catalog = JSON.parse(fs.readFileSync(path.join(TEST_DATASETS_DIR, 'anniversary', 'catalog.json'), 'utf8'));
  assert.deepEqual(catalog.items['2447'], { name: 'Peacebloom', itemClass: 7, itemSubclass: 9, subclassName: 'Herb' });
  console.log('  [PASS] House availability and Blizzard item catalog passed.');

  // 2. Test Multi-Flavor Harvester
  console.log('Testing multi-flavor harvest execution...');
  const results = await harvest();
  assert.ok(results.forever);
  assert.ok(results.anniversary);
  assert.ok(results.classicEra);
  assert.ok(results.classic);
  assert.ok(results.retail);
  console.log('  [PASS] Harvester generated blocks for all 5 flavors.');

  // 3. Test 90-Day Compiler
  console.log('Testing 90-day multi-flavor compiler...');
  const summary = compileAll();
  assert.ok(summary.flavors.forever);
  assert.ok(summary.flavors.anniversary);
  assert.ok(summary.flavors.classicEra);
  assert.ok(summary.flavors.classic);
  assert.ok(summary.flavors.retail);
  console.log('  [PASS] Compiler generated Lua datasets for all 5 flavors.');

  // 4. Test Multi-Flavor Packager
  console.log('Testing multi-flavor zip packager...');
  const expectedDate = new Date().toISOString().slice(0, 10);
  const zips = packageAll(expectedDate);
  // Every flavor ships a core MarketSyncData archive; Forever, Classic and Retail also ship one
  // archive per pack. The simulated harvest uses non-live markets, so this run may build no packs.
  const packZips = zips.filter((z) => path.basename(z).startsWith('MarketSyncData_'));
  assert.strictEqual(zips.length, packZips.length + 5, 'one core archive per flavor plus one per pack');
  for (const label of ['Forever', 'Anniversary', 'ClassicEra', 'Classic', 'Retail']) {
    const expectedPath = path.join(TEST_BUILD_DIR, `MSData-${label}-${expectedDate}.zip`);
    assert.ok(zips.includes(expectedPath), `Expected zip in outputs: ${expectedPath}`);
    assert.ok(fs.existsSync(expectedPath) && fs.statSync(expectedPath).size > 0, `Missing or empty zip: ${expectedPath}`);
  }
  for (const zip of packZips) {
    assert.ok(fs.statSync(zip).size > 0, `Empty pack zip: ${zip}`);
  }
  console.log(`  [PASS] Packager built ${packZips.length} pack archives and 5 core archives.`);

  console.log('\nAll multi-flavor pipeline integration tests passed successfully!\n');
}

runTests()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(() => fs.rmSync(TEST_ROOT, { recursive: true, force: true }));
