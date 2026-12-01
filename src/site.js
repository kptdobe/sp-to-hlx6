import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import readline from 'node:readline/promises';
import { getObject } from './storage.js';
import { CONFIG_BUS } from './scope.js';

export const API = 'https://api.aem.live';
const DA_AUTH_CLI = '/Users/acapt/work/dev/helix/da/da-auth/src/cli.js';

export function sourceBusUrl(org, site) {
  return `${API}/${org}/sites/${site}/source`;
}

/**
 * Content bus ID the config service assigns to a new site (helix-config-storage updateContentSource).
 */
export function predictContentBusId(org, site) {
  return crypto.createHash('sha256').update(new URL(sourceBusUrl(org, site)).toString())
    .digest('hex').substring(0, 59);
}

export function configuredContentBusId(content) {
  return typeof content?.fixedContentBusId === 'string' && content.fixedContentBusId
    ? content.fixedContentBusId : content?.contentBusId;
}

export function isHlx6Site(config, org, site) {
  const { type, url } = config?.content?.source || {};
  // The config service normalizes created source bus sites to `{ type: 'sourcebus' }` (no url).
  if (type === 'sourcebus' && !url) return true;
  return ['markup', 'sourcebus'].includes(type) && url === sourceBusUrl(org, site);
}

/**
 * Reads a site config from the config bus.
 * @returns {Promise<object|null>} null if the site does not exist
 */
export async function readSiteConfig(client, org, site) {
  try {
    const { body } = await getObject(client, CONFIG_BUS, `orgs/${org}/sites/${site}.json`);
    return JSON.parse(body.toString('utf8'));
  } catch (error) {
    if (error.name === 'NoSuchKey' || error.$metadata?.httpStatusCode === 404) return null;
    throw error;
  }
}

/**
 * New hlx6 site config: code from the original site, content from the source bus.
 */
export function newSiteConfig(org, site, code) {
  if (!code?.owner || !code?.repo) throw new Error('The original site config has no code owner/repo');
  return {
    version: 1,
    code: {
      owner: code.owner,
      repo: code.repo,
      ...(code.source && { source: code.source }),
    },
    content: {
      source: { type: 'markup', url: sourceBusUrl(org, site) },
    },
  };
}

export function getApiToken() {
  if (process.env.DA_CONFIG_TOKEN) return process.env.DA_CONFIG_TOKEN;
  return execFileSync(process.env.DA_AUTH_CLI || DA_AUTH_CLI, ['token'], {
    encoding: 'utf8', stdio: ['inherit', 'pipe', 'inherit'],
  }).trim();
}

export async function confirm(question, { input = process.stdin, output = process.stderr } = {}) {
  if (!input.isTTY) throw new Error(`${question} Confirmation needed: rerun interactively or pass --yes`);
  const rl = readline.createInterface({ input, output });
  try {
    return /^y(es)?$/i.test((await rl.question(`${question} [y/N] `)).trim());
  } finally {
    rl.close();
  }
}

/**
 * Creates the site through the config API (PUT /{org}/sites/{site}/config.json).
 */
export async function createSite(org, site, config, { token, fetchImpl = fetch }) {
  const url = `${API}/${org}/sites/${site}/config.json`;
  const response = await fetchImpl(url, {
    method: 'PUT',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(config),
  });
  if (!response.ok) {
    const reason = response.headers.get('x-error') || await response.text();
    throw new Error(`Site creation failed (${response.status}) for ${url}: ${reason}`);
  }
}
