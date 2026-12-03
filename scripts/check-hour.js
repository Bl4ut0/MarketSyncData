// Prints the regions that still need a capture for the current UTC hour,
// space separated, and exits 0 when every region is complete (1 otherwise).
// Runs before npm ci, so it must only use Node built-ins and local files.
//
// A flavor's capture is complete when it is live, has items, has no partial
// market, and every market that had data in the previous hour still has data.
// Markets that are always empty (locked Legacy realms, for example) no longer
// force a second run every hour.
const fs = require('node:fs');
const path = require('node:path');
const regions = require('./regions');

function readCapture(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function marketsWith(capture, status) {
  const keys = new Set();
  for (const [partition, houses] of Object.entries(capture?.markets ?? {})) {
    for (const [house, market] of Object.entries(houses)) {
      if (market.status === status) keys.add(partition + '@' + house);
    }
  }
  return keys;
}

function captureComplete(current, previous) {
  if (current?.stats?.status !== 'live' || !(current.stats.totalItems > 0)) return false;
  if (marketsWith(current, 'partial').size) return false;
  const available = marketsWith(current, 'available');
  for (const key of marketsWith(previous, 'available')) {
    if (!available.has(key)) return false;
  }
  return true;
}

function incompleteRegions(when = new Date(), root = path.join(__dirname, '..')) {
  const stamp = when.toISOString();
  const before = new Date(when.getTime() - 3600 * 1000).toISOString();
  const file = (prefix, flavor, iso) => path.join(root, prefix, flavor, iso.slice(0, 10), iso.slice(11, 13) + '-00.json');
  return regions.regionIds().filter((id) => {
    const prefix = regions.datasetPrefix(id);
    return regions.regionFlavors(id).filter(regions.harvestsFromApi).some((flavor) =>
      !captureComplete(readCapture(file(prefix, flavor, stamp)), readCapture(file(prefix, flavor, before))));
  });
}

if (require.main === module) {
  const pending = incompleteRegions();
  console.log(pending.join(' '));
  process.exitCode = pending.length ? 1 : 0;
}

module.exports = { captureComplete, incompleteRegions };
