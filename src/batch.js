import fs from 'node:fs/promises';
import { createWriteStream } from 'node:fs';
import path from 'node:path';
import processQueue from '@adobe/helix-shared-process-queue';
import { cli } from './cli.js';
import { createAwsAuth } from './aws-auth.js';
import { readJson, writeJson } from './download.js';
import { extname } from './convert.js';
import { getApiToken } from './site.js';

const TOKEN_TTL = 30 * 60_000;

/** Shares one IMS token across parallel sites, refreshed every 30 minutes. */
function sharedTokenProvider(provider = getApiToken) {
  let cached;
  return async () => {
    if (!cached || Date.now() - cached.at > TOKEN_TTL) cached = { at: Date.now(), token: Promise.resolve(provider()) };
    return cached.token;
  };
}

export const CSV_COLUMNS = [
  'name', 'result', 'error', 'source', 'sourceContentBusId', 'destination', 'destinationContentBusId',
  'previewUrl', 'sourceObjects', 'sourceBytes', 'pages', 'sheets', 'assets', 'assetsByType',
  'images', 'imagesCopied', 'snapshots', 'snapshotObjects', 'folders', 'excluded', 'excludedByReason',
  'conversionErrors', 'writeFailures', 'mediaFailures', 'startedAt', 'durationSeconds',
];

function csvValue(value) {
  if (value === undefined || value === null) return '';
  const text = typeof value === 'object' ? JSON.stringify(value) : String(value);
  return /[",\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export function toCsv(rows) {
  return `${[CSV_COLUMNS.join(','), ...rows.map((row) => CSV_COLUMNS.map((c) => csvValue(row[c])).join(','))].join('\n')}\n`;
}

/**
 * Collects per-site statistics from the dump directory and the upload report.
 */
export async function siteStats(dir, report) {
  const manifest = await readJson(path.join(dir, 'manifest.json'), { entries: [] });
  const convert = await readJson(path.join(dir, 'convert-report.json'), {});
  const plan = await readJson(path.join(dir, 'plan.json'), { objects: [] });
  const count = (filter) => plan.objects.filter(filter).length;
  const assetsByType = {};
  plan.objects.filter((o) => o.action === 'copy' && extname(o.path) !== '.json').forEach((o) => {
    const ext = extname(o.path).slice(1);
    assetsByType[ext] = (assetsByType[ext] || 0) + 1;
  });
  const snapshotObjects = plan.objects.filter((o) => o.action === 'snapshot');
  return {
    sourceObjects: manifest.entries.length,
    sourceBytes: manifest.entries.reduce((sum, e) => sum + (e.size || 0), 0),
    pages: count((o) => o.action === 'convert'),
    sheets: count((o) => o.action === 'copy' && extname(o.path) === '.json'),
    assets: count((o) => o.action === 'copy' && extname(o.path) !== '.json'),
    assetsByType,
    images: convert.media?.distinct ?? 0,
    imagesCopied: report?.media?.copy?.copied?.length ?? 0,
    snapshots: new Set(snapshotObjects.map((o) => o.path.split('/')[2])).size,
    snapshotObjects: snapshotObjects.length,
    folders: report?.folderMarkers ?? 0,
    excluded: convert.excluded?.length ?? 0,
    excludedByReason: convert.excludedByReason,
    conversionErrors: convert.errors?.length ?? 0,
    writeFailures: report?.failures?.length ?? 0,
    mediaFailures: (report?.media?.copy?.failures?.length ?? 0) + (report?.media?.failed?.length ?? 0),
  };
}

/**
 * Migrates every `ready`/`exists` site of a migration list, one CLI run per site.
 * State is kept in `statePath` so the batch can be stopped and resumed; sites already
 * migrated are skipped, previously attempted ones are rerun with --overwrite.
 */
export async function runBatch({
  migration, statePath, csvPath, logDir, dataDir = 'data', concurrency = 4,
  only, limit, retryFailed = true, log = console.log,
}) {
  const state = await readJson(statePath, { sites: {} });
  const awsAuth = createAwsAuth();
  const apiToken = sharedTokenProvider();
  let candidates = migration.sites.filter((site) => ['ready', 'exists'].includes(site.status));
  if (only?.length) candidates = candidates.filter((site) => only.includes(site.name));
  const todo = candidates.filter((site) => {
    const previous = state.sites[site.name];
    return !previous || (previous.result === 'failed' && retryFailed);
  }).slice(0, limit ?? Infinity);
  log(`Batch: ${candidates.length} candidate sites, ${todo.length} to run (${Object.values(state.sites).filter((s) => s.result === 'migrated').length} already migrated), concurrency ${concurrency}`);

  await fs.mkdir(logDir, { recursive: true });
  let saving = Promise.resolve();
  const save = () => {
    saving = saving.then(async () => {
      await writeJson(statePath, state);
      const rows = migration.sites
        .filter((site) => state.sites[site.name])
        .map((site) => ({ name: site.name, ...state.sites[site.name] }));
      await fs.writeFile(csvPath, toCsv(rows));
    });
    return saving;
  };

  let done = 0;
  const running = new Map();
  const heartbeat = setInterval(() => {
    running.forEach((status, name) => log(`  ... ${name}: ${status.last}`));
  }, 30_000);
  await processQueue([...todo], async (site) => {
    const startedAt = new Date();
    const cbid = site.source.contentBusId;
    const destination = `${site.destination.org}/${site.destination.site}`;
    const dir = path.join(dataDir, cbid);
    const logFile = path.join(logDir, `${site.name}.log`);
    const stream = createWriteStream(logFile, { flags: 'a' });
    const status = { last: 'starting' };
    const siteLog = (message) => {
      status.last = message;
      stream.write(`${new Date().toISOString()} ${message}\n`);
    };
    running.set(site.name, status);
    const overwrite = site.status === 'exists' || Boolean(state.sites[site.name]);
    const args = ['run', cbid, destination, '--source-site', `${site.source.org}/${site.source.site}`, '-x', '-y',
      '--dir', dir, ...(overwrite ? ['--overwrite'] : [])];
    siteLog(`sp-to-hlx6 ${args.join(' ')}`);
    let entry;
    try {
      const report = await cli(args, { log: siteLog, awsAuth, apiToken });
      const stats = await siteStats(dir, report);
      const failed = stats.writeFailures || stats.mediaFailures;
      entry = {
        result: failed ? 'failed' : 'migrated',
        ...(failed && { error: `${stats.writeFailures} write failures, ${stats.mediaFailures} media failures` }),
        destinationContentBusId: report.target.contentBusId,
        ...stats,
      };
    } catch (error) {
      siteLog(`ERROR: ${error.stack || error.message}`);
      entry = { result: 'failed', error: error.message };
    }
    state.sites[site.name] = {
      source: `${site.source.org}/${site.source.site}`,
      sourceContentBusId: cbid,
      destination,
      destinationContentBusId: site.destination.contentBusId,
      previewUrl: `https://main--${site.destination.site}--${site.destination.org}.aem.page/`,
      ...entry,
      startedAt: startedAt.toISOString(),
      durationSeconds: Math.round((Date.now() - startedAt) / 1000),
    };
    running.delete(site.name);
    siteLog(`RESULT ${state.sites[site.name].result}${state.sites[site.name].error ? `: ${state.sites[site.name].error}` : ''}`);
    await new Promise((resolve) => { stream.end(resolve); });
    await save();
    done += 1;
    const s = state.sites[site.name];
    log(`[${done}/${todo.length}] ${site.name}: ${s.result}${s.error ? ` (${s.error})` : ''} pages=${s.pages ?? '-'} sheets=${s.sheets ?? '-'} assets=${s.assets ?? '-'} images=${s.images ?? '-'} snapshots=${s.snapshots ?? '-'} ${s.durationSeconds}s`);
  }, concurrency);
  clearInterval(heartbeat);
  await save();
  const results = Object.values(state.sites);
  const summary = {
    migrated: results.filter((s) => s.result === 'migrated').length,
    failed: results.filter((s) => s.result === 'failed').length,
  };
  log(`Batch done: ${JSON.stringify(summary)}; CSV: ${csvPath}`);
  return summary;
}
