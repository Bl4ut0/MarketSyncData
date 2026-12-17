/**
 * Uploads the day's MarketSyncData archives to CurseForge: each flavor's core addon
 * (MSData-<Label>-<date>.zip) to the core project, and each data pack
 * (<pack>-<date>.zip) to its own project.
 *
 * Reads scripts/curseforge-packs.json. A pack uploads only when its project ID is filled
 * in and `uploadEnabled` is not false; disabled projects stay listed but are skipped. Game versions come from the CurseForge versions API by name.
 *
 * Usage: node scripts/upload-packs.js YYYY-MM-DD
 * Needs CURSEFORGE_TOKEN (or CF_API_TOKEN) in the environment.
 */

const fs = require('fs');
const path = require('path');

const MANIFEST_PATH = path.join(__dirname, 'curseforge-packs.json');
const DIST_DIR = process.env.MARKETSYNC_BUILD_DIR || path.join(__dirname, '..', 'dist');
const API = 'https://wow.curseforge.com/api';

// CurseForge version IDs for one flavor, by name. A name that exists for several game types
// must be narrowed with typeId; otherwise it is an error, as tagging the wrong client is worse
// than not uploading.
function resolveVersionIds(catalog, spec) {
  if (!spec || !Array.isArray(spec.names)) throw new Error('no game versions configured');
  const ids = [];
  for (const name of spec.names) {
    const matches = [...new Set(catalog
      .filter((v) => v.name === name && (spec.typeId === undefined || v.gameVersionTypeID === spec.typeId))
      .map((v) => v.id))];
    if (matches.length > 1) throw new Error(`ambiguous CurseForge version ${name}`);
    ids.push(...matches);
  }
  if (!ids.length) throw new Error(`no CurseForge versions named ${spec.names.join(', ')}`);
  return ids;
}

// Fail the daily upload when the compiler emitted a market pack without a matching
// CurseForge project ID. This keeps newly added realms/markets from silently staying offline.
function validatePackCoverage(manifest, distDir, dateStr) {
  const suffix = `-${dateStr}.zip`;
  const projectByPack = new Map(manifest.projects.map((project) => [project.pack, project]));
  const archives = fs.readdirSync(distDir)
    .filter((name) => name.startsWith('MarketSyncData_') && name.endsWith(suffix))
    .filter((name) => fs.statSync(path.join(distDir, name)).isFile());
  const missing = archives.filter((archive) => {
    const pack = archive.slice(0, -suffix.length);
    const projectId = projectByPack.get(pack)?.curseforgeProjectId;
    return !Number.isSafeInteger(projectId) || projectId <= 0;
  });
  if (missing.length) {
    throw new Error('Generated data pack(s) are missing a valid CurseForge project mapping: ' + missing.join(', '));
  }
  return archives.length;
}

// Every archive the day could upload, with where it goes or why it is skipped.
function planUploads(manifest, distDir, dateStr, summary) {
  const plan = [];
  const flavors = (summary && summary.flavors) || {};
  for (const [flavor, label] of Object.entries(manifest.core.archives)) {
    const items = flavors[flavor] ? flavors[flavor].totalUniqueItems : 0;
    plan.push({
      kind: 'core', flavor, name: `MarketSyncData (${label})`,
      displayName: `${manifest.core.displayName} ${label} ${dateStr}`,
      projectId: manifest.core.curseforgeProjectId,
      zip: path.join(distDir, `MSData-${label}-${dateStr}.zip`),
      skip: manifest.core.uploadEnabled === false
        ? (manifest.core.disabledReason || 'upload disabled in curseforge-packs.json')
        : items > 0 ? null : 'no data in this build',
    });
  }
  for (const project of manifest.projects) {
    plan.push({
      kind: 'pack', flavor: project.flavor, name: project.pack,
      displayName: `${project.displayName} ${dateStr}`,
      projectId: project.curseforgeProjectId,
      zip: path.join(distDir, `${project.pack}-${dateStr}.zip`),
      skip: project.uploadEnabled === false
        ? (project.disabledReason || 'upload disabled in curseforge-packs.json')
        : project.curseforgeProjectId ? null : 'no CurseForge project ID in curseforge-packs.json',
    });
  }
  for (const row of plan) {
    if (!row.skip && !fs.existsSync(row.zip)) row.skip = 'no archive for this date';
  }
  return plan;
}

async function uploadFile(row, gameVersionIds, token, dateStr) {
  const form = new FormData();
  form.append('metadata', JSON.stringify({
    displayName: row.displayName,
    gameVersions: gameVersionIds,
    releaseType: 'release',
    changelog: `Automated data refresh ${dateStr}.`,
    changelogType: 'markdown',
  }));
  form.append('file', new Blob([fs.readFileSync(row.zip)]), path.basename(row.zip));
  const response = await fetch(`${API}/projects/${row.projectId}/upload-file`, {
    method: 'POST',
    headers: { 'x-api-token': token },
    body: form,
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${row.name}: upload failed with HTTP ${response.status}: ${text}`);
  return text;
}

async function main() {
  const dateStr = process.argv[2] || new Date().toISOString().slice(0, 10);
  const manifest = JSON.parse(fs.readFileSync(MANIFEST_PATH, 'utf8'));
  const summaryPath = path.join(DIST_DIR, 'compile-summary.json');
  const summary = fs.existsSync(summaryPath) ? JSON.parse(fs.readFileSync(summaryPath, 'utf8')) : null;
  const plan = planUploads(manifest, DIST_DIR, dateStr, summary);
  const mappedPackCount = validatePackCoverage(manifest, DIST_DIR, dateStr);
  console.log(`[CurseForge] ${mappedPackCount} generated pack archive(s) have project IDs.`);
  const token = process.env.CURSEFORGE_TOKEN || process.env.CF_API_TOKEN;

  let catalog = null;
  const versionCache = {};
  const failures = [];
  for (const row of plan) {
    let line = row.skip ? `SKIPPED (${row.skip})` : null;
    if (!line && !token) {
      line = 'NOT UPLOADED (CURSEFORGE_TOKEN is not set)';
      failures.push(row.name);
    }
    if (!line) {
      try {
        if (!catalog) {
          const response = await fetch(`${API}/game/wow/versions`, { headers: { 'x-api-token': token } });
          if (!response.ok) throw new Error(`version lookup failed with HTTP ${response.status}`);
          catalog = await response.json();
        }
        versionCache[row.flavor] ??= resolveVersionIds(catalog, manifest.gameVersions[row.flavor]);
        await uploadFile(row, versionCache[row.flavor], token, dateStr);
        line = `UPLOADED (versions ${versionCache[row.flavor].join(', ')})`;
      } catch (error) {
        line = `FAILED (${error.message})`;
        failures.push(row.name);
      }
    }
    console.log(`${row.name} -> project ${row.projectId ?? 'none'}: ${line}`);
  }
  const skipped = plan.filter((r) => r.skip).length;
  console.log(`summary: ${plan.length - skipped - failures.length} uploaded, ${skipped} skipped, ${failures.length} failed of ${plan.length}`);
  // An archive with a project ID that could not upload fails the run. Skips do not.
  if (failures.length) throw new Error(`not uploaded despite a project ID: ${failures.join(', ')}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { resolveVersionIds, planUploads, validatePackCoverage };
