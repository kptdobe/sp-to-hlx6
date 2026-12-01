import fs from 'node:fs/promises';
import path from 'node:path';
import processQueue from '@adobe/helix-shared-process-queue';
import { getObject, listAll } from './storage.js';
import { CONTENT_BUS, PARTITION, assertContentBusId } from './scope.js';

export const MANIFEST = 'manifest.json';

export async function readJson(file, fallback) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw error;
  }
}

export async function writeJson(file, data) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(data, null, 2)}\n`);
}

/**
 * Resolves a content path below a base directory, refusing path traversal.
 * @param {string} base
 * @param {string} webPath path starting with `/`
 */
export function localFile(base, webPath) {
  const file = path.resolve(base, `.${webPath}`);
  if (!file.startsWith(`${path.resolve(base)}${path.sep}`)) throw new Error(`Unsafe path: ${webPath}`);
  return file;
}

/**
 * Downloads the preview partition of a content bus into `<dir>/files`, recording headers in
 * `<dir>/manifest.json`. Objects whose ETag is unchanged since the last run are skipped.
 * @param {object} opts
 * @param {import('@aws-sdk/client-s3').S3Client} opts.client operator S3 client
 * @param {string} opts.contentBusId
 * @param {string} opts.dir local dump directory
 * @param {number} [opts.concurrency]
 * @param {Function} [opts.log]
 * @returns {Promise<object>} manifest
 */
export async function downloadContentBus({
  client, contentBusId, dir, concurrency = 24, log = console.log,
}) {
  assertContentBusId(contentBusId);
  const prefix = `${contentBusId}/${PARTITION}/`;
  const filesDir = path.join(dir, 'files');
  const manifestFile = path.join(dir, MANIFEST);
  const previous = await readJson(manifestFile, { entries: [] });
  const known = new Map(previous.entries.map((entry) => [entry.path, entry]));

  log(`Listing s3://${CONTENT_BUS}/${prefix}`);
  const listed = (await listAll(client, CONTENT_BUS, prefix))
    .filter(({ key }) => !key.endsWith('/'));
  log(`Found ${listed.length} objects (${listed.reduce((sum, { size }) => sum + size, 0)} bytes)`);

  let done = 0;
  let downloaded = 0;
  const failures = [];
  const entries = await processQueue([...listed], async (object) => {
    const webPath = `/${object.key.slice(prefix.length)}`;
    const file = localFile(filesDir, webPath);
    const cached = known.get(webPath);
    let entry;
    try {
      if (cached?.etag === object.etag && await fs.stat(file).then(() => true, () => false)) {
        entry = cached;
      } else {
        const result = await getObject(client, CONTENT_BUS, object.key);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, result.body);
        downloaded += 1;
        entry = {
          path: webPath,
          key: object.key,
          size: result.body.length,
          etag: object.etag,
          lastModified: object.lastModified,
          contentType: result.contentType,
          contentEncoding: result.contentEncoding,
          metadata: result.metadata,
        };
      }
    } catch (error) {
      failures.push({ path: webPath, key: object.key, error: error.message });
      entry = null;
    }
    done += 1;
    if (done % 250 === 0 || done === listed.length) {
      log(`Downloaded ${done}/${listed.length} (${downloaded} fetched, ${done - downloaded - failures.length} unchanged, ${failures.length} failed)`);
    }
    return entry;
  }, concurrency);

  const manifest = {
    contentBusId,
    partition: PARTITION,
    bucket: CONTENT_BUS,
    prefix,
    downloadedAt: new Date().toISOString(),
    entries: entries.filter(Boolean).sort((a, b) => a.path.localeCompare(b.path)),
    failures,
  };
  await writeJson(manifestFile, manifest);
  log(`Manifest: ${manifestFile}`);
  if (failures.length) log(`WARNING: ${failures.length} objects failed to download; rerun to retry`);
  return manifest;
}
