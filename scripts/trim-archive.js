// Removes hourly captures older than the GitHub window from datasets/, but only after
// confirming each file is stored in R2, which keeps the long-term archive.
//
// The daily pack build (scripts/compile.js) reads only the last RETENTION_DAYS of date
// folders, so trimming older folders never changes a pack. The website and the API read
// from R2 (MarketSyncWeb server/src/proxy.ts), so the history stays browsable.
//
//   node scripts/trim-archive.js [--dry-run]
//
// Environment: RETENTION_DAYS (default 90), TRIM_MARGIN_DAYS (default 2), and for the R2
// check R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY, CF_ACCOUNT_ID, R2_BUCKET. Without the R2
// variables nothing is trimmed.
//
// index.json is not changed: it keeps every block, so the site can list old captures and
// fetch them from R2.
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.join(__dirname, '..');
const DATE_DIR = /^\d{4}-\d{2}-\d{2}$/;

/** Regions and their dataset roots (scripts/regions.json). */
function readRegions(repoRoot = ROOT) {
  const config = JSON.parse(fs.readFileSync(path.join(repoRoot, 'scripts', 'regions.json'), 'utf8'));
  return Object.values(config.regions).map((region) => ({ datasets: region.datasets, flavors: region.flavors }));
}

/** Oldest date folder that is kept: older than this is trimmed. */
function cutoffDate(now, retentionDays, marginDays) {
  return new Date(now.getTime() - (retentionDays + marginDays) * 86_400_000).toISOString().slice(0, 10);
}

/**
 * Date folders older than the cutoff, as repo-relative paths. Only flavor folders listed for
 * the region and the legacy date folders directly under a root are considered, so reports
 * (analytics, timing) and nested region roots are never touched.
 */
function planTrim({ repoRoot = ROOT, regions, now = new Date(), retentionDays = 90, marginDays = 2 }) {
  const cutoff = cutoffDate(now, retentionDays, marginDays);
  const dirs = [];
  const consider = (relative) => {
    const absolute = path.join(repoRoot, relative);
    if (!fs.existsSync(absolute)) return;
    for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
      if (entry.isDirectory() && DATE_DIR.test(entry.name) && entry.name < cutoff) {
        dirs.push(`${relative}/${entry.name}`);
      }
    }
  };
  for (const region of regions) {
    consider(region.datasets);
    for (const flavor of region.flavors) consider(`${region.datasets}/${flavor}`);
  }
  return { cutoff, dirs: [...new Set(dirs)].sort() };
}

/**
 * Deletes each file in the planned folders whose key is present in R2. `listKeys(prefix)`
 * returns the R2 keys under a prefix. Files missing from R2 are kept and reported.
 */
function trimArchive({ repoRoot = ROOT, dirs, listKeys, dryRun = false }) {
  const result = { removed: 0, missing: [], dirsEmptied: 0 };
  for (const dir of dirs) {
    const absolute = path.join(repoRoot, dir);
    const stored = new Set(listKeys(`${dir}/`));
    for (const name of fs.readdirSync(absolute)) {
      const key = `${dir}/${name}`;
      if (!stored.has(key)) {
        result.missing.push(key);
        continue;
      }
      if (!dryRun) fs.rmSync(path.join(absolute, name), { force: true });
      result.removed += 1;
    }
    if (!dryRun && fs.readdirSync(absolute).length === 0) {
      fs.rmdirSync(absolute);
      result.dirsEmptied += 1;
    }
  }
  return result;
}

/** R2 key lister through the AWS CLI (S3 API). Paginates automatically. */
function awsListKeys(prefix) {
  const result = spawnSync('aws', [
    's3api', 'list-objects-v2',
    '--bucket', process.env.R2_BUCKET,
    '--prefix', prefix,
    '--query', 'Contents[].Key',
    '--output', 'json',
    '--endpoint-url', `https://${process.env.CF_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  ], {
    encoding: 'utf8',
    env: {
      ...process.env,
      AWS_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID,
      AWS_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY,
      AWS_DEFAULT_REGION: 'auto',
      AWS_EC2_METADATA_DISABLED: 'true',
    },
  });
  if (result.status !== 0) throw new Error(`R2 list failed for ${prefix}: ${result.stderr || result.error?.message}`);
  const parsed = JSON.parse(result.stdout.trim() || 'null');
  return Array.isArray(parsed) ? parsed : [];
}

function main(argv) {
  const dryRun = argv.includes('--dry-run');
  const missingEnv = ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY', 'CF_ACCOUNT_ID', 'R2_BUCKET'].filter((name) => !process.env[name]);
  if (missingEnv.length) {
    console.log(`[Trim] R2 is not configured (${missingEnv.join(', ')} missing); nothing trimmed.`);
    return 0;
  }
  const retentionDays = parseInt(process.env.RETENTION_DAYS || '90', 10);
  const marginDays = parseInt(process.env.TRIM_MARGIN_DAYS || '2', 10);
  const { cutoff, dirs } = planTrim({ regions: readRegions(), retentionDays, marginDays });
  if (dirs.length === 0) {
    console.log(`[Trim] Nothing older than ${cutoff}.`);
    return 0;
  }
  const result = trimArchive({ dirs, listKeys: awsListKeys, dryRun });
  console.log(`[Trim] Before ${cutoff}: ${result.removed} files ${dryRun ? 'would be ' : ''}removed from git, ` +
    `${result.dirsEmptied} folders emptied, ${result.missing.length} kept because R2 does not have them.`);
  for (const key of result.missing.slice(0, 20)) console.log(`[Trim] Not in R2, kept: ${key}`);
  return 0;
}

if (require.main === module) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(`[Trim] ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = { planTrim, trimArchive, cutoffDate, readRegions };
