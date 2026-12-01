import processQueue from '@adobe/helix-shared-process-queue';
import {
  configuredContentBusId, isHlx6Site, predictContentBusId, readSiteConfig,
} from './site.js';
import { usedDestinations } from './cli.js';

const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CONFIG_PATH = /^\/config\/([a-z0-9][a-z0-9-]{0,62})\/sites\/([a-z0-9][a-z0-9-]{0,62})\.json$/;

/**
 * Resolves one site of the list into a migration entry (read-only).
 * @param {object} client operator S3 client
 * @param {{path: string, name: string}} item entry of sites.json
 * @param {string} targetOrg destination org
 */
export async function prepareSite(client, item, targetOrg) {
  const issues = [];
  const match = CONFIG_PATH.exec(item.path || '');
  const entry = {
    name: item.name,
    source: { org: match?.[1], site: match?.[2], configPath: item.path },
    destination: { org: targetOrg, site: item.name },
  };
  if (!match) issues.push(`invalid config path ${item.path}`);
  if (!NAME.test(item.name || '')) issues.push(`invalid site name ${item.name}`);
  if (issues.length) return { ...entry, status: 'blocked', issues };

  const config = await readSiteConfig(client, entry.source.org, entry.source.site);
  if (!config) return { ...entry, status: 'blocked', issues: ['source site config not found'] };
  const sourceContentBusId = configuredContentBusId(config.content);
  Object.assign(entry.source, {
    contentBusId: sourceContentBusId,
    contentSource: config.content?.source,
    code: config.code && { owner: config.code.owner, repo: config.code.repo, source: config.code.source },
  });
  if (!/^[0-9a-f]{32,64}$/.test(sourceContentBusId || '')) issues.push('source has no valid content bus ID');
  if (isHlx6Site(config, entry.source.org, entry.source.site)) issues.push('source is already an hlx6 site');
  if (!config.code?.owner || !config.code?.repo) issues.push('source has no code owner/repo');

  const target = await readSiteConfig(client, targetOrg, item.name);
  if (target) {
    const targetContentBusId = configuredContentBusId(target.content);
    Object.assign(entry.destination, {
      exists: true,
      hlx6: isHlx6Site(target, targetOrg, item.name),
      contentBusId: targetContentBusId,
    });
    if (!entry.destination.hlx6) issues.push('destination exists and is not an hlx6 site');
    if (targetContentBusId === sourceContentBusId) issues.push('destination uses the source content bus ID');
  } else {
    const contentBusId = predictContentBusId(targetOrg, item.name);
    const used = await usedDestinations(client, targetOrg, item.name, contentBusId);
    Object.assign(entry.destination, { exists: false, contentBusId, used });
    if (contentBusId === sourceContentBusId) issues.push('destination would reuse the source content bus ID');
    if (used.length) issues.push(`destination content bus ID or folder already used: ${used.join(', ')}`);
  }

  let status = 'ready';
  if (issues.length) status = 'blocked';
  else if (target) status = 'exists';
  return { ...entry, status, ...(issues.length && { issues }) };
}

/**
 * Builds the migration list from a sites.json (`{ sites: [{ path, name }] }`).
 * @returns {Promise<object>} migration.json content
 */
export async function prepareMigrations({
  client, sites, targetOrg, previous, concurrency = 16, log = console.log,
}) {
  // Sites manually set back from `ignored` in a previous migration.json stay included.
  const included = new Set((previous?.sites || [])
    .filter((entry) => entry.source?.sharedContentBusWith && entry.status !== 'ignored')
    .map((entry) => entry.name));
  let done = 0;
  const entries = await processQueue([...sites], async (item) => {
    let entry;
    try {
      entry = await prepareSite(client, item, targetOrg);
    } catch (error) {
      entry = {
        name: item.name, source: { configPath: item.path }, destination: { org: targetOrg, site: item.name },
        status: 'error', issues: [error.message],
      };
    }
    done += 1;
    if (done % 100 === 0 || done === sites.length) log(`Prepared ${done}/${sites.length}`);
    return entry;
  }, concurrency);
  entries.sort((a, b) => a.name.localeCompare(b.name));
  // Sites sharing a content bus with another listed site are ignored (not migrated).
  const byContentBus = new Map();
  entries.forEach((entry) => {
    const id = entry.source.contentBusId;
    if (id) byContentBus.set(id, [...(byContentBus.get(id) || []), entry.name]);
  });
  entries.forEach((entry) => {
    const shared = (byContentBus.get(entry.source.contentBusId) || []).filter((name) => name !== entry.name);
    if (shared.length) {
      entry.source.sharedContentBusWith = shared;
      if (included.has(entry.name)) {
        entry.included = 'manual';
        return;
      }
      entry.status = 'ignored';
      entry.reason = 'content bus ID shared with other listed sites';
    }
  });
  const byStatus = entries.reduce((counts, { status }) => ({ ...counts, [status]: (counts[status] || 0) + 1 }), {});
  return {
    preparedAt: new Date().toISOString(),
    targetOrg,
    total: entries.length,
    byStatus,
    sites: entries,
  };
}
