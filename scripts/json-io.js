// Shared JSON readers for data files that may be stored gzipped.
//
// R2 is the system of record (scripts/r2-store.js). Jobs that read a long window, such as the
// pack build and the timing build, keep captures gzipped on disk as they come from R2, so the
// window fits on a runner. readJson accepts either form.
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const regions = require('./regions');

function isGzip(buffer) {
  return buffer.length > 2 && buffer[0] === 0x1f && buffer[1] === 0x8b;
}

/** Parses a JSON file, gunzipping it first when it is gzipped. */
function readJson(file) {
  const buffer = fs.readFileSync(file);
  return JSON.parse((isGzip(buffer) ? zlib.gunzipSync(buffer) : buffer).toString('utf8'));
}

/**
 * Every region's index.json merged into one index. `dataDir` is the US datasets folder
 * (datasets/); other regions live under it (datasets/eu, ...). Missing region indexes are
 * skipped. Block paths already carry the region ("datasets/eu/..."), so parseDatasetIndex
 * assigns each block its region.
 */
function readRegionIndexes(dataDir) {
  const blocks = [];
  let lastUpdated = null;
  for (const id of regions.regionIds()) {
    const relative = regions.datasetPrefix(id).replace(/^datasets\/?/, '');
    const file = path.join(dataDir, relative, 'index.json');
    if (!fs.existsSync(file)) continue;
    const index = readJson(file);
    if (Array.isArray(index.blocks)) blocks.push(...index.blocks);
    if (typeof index.lastUpdated === 'string' && (!lastUpdated || index.lastUpdated > lastUpdated)) {
      lastUpdated = index.lastUpdated;
    }
  }
  return { blocks, lastUpdated };
}

module.exports = { isGzip, readJson, readRegionIndexes };
