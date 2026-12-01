import fs from 'node:fs/promises';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import processQueue from '@adobe/helix-shared-process-queue';
import { headObject, listAll, putObject } from './storage.js';
import {
  CONTENT_BUS, MEDIA_BUS, PARTITION, SOURCE_BUS,
} from './scope.js';
import { deterministicUlid } from './ulid.js';
import { localFile, readJson, writeJson } from './download.js';
import { PLAN, REPORT } from './convert.js';
import { copyMedia, mediaKeyHash } from './media.js';

const ASCII = /^[\x20-\x7e]*$/;
const LAST_MODIFIED_BY = ['x-last-modified-by', 'last-modified-by', 'x-user'];

function isoDate(value) {
  const time = Date.parse(value);
  return Number.isFinite(time) ? new Date(time).toISOString() : undefined;
}

/**
 * Builds the S3 object metadata hlx6 expects on source documents, plus migration provenance.
 * @param {object} object plan object
 * @param {object} scope
 * @param {Buffer} body uncompressed body
 * @param {string} [existingDocId] doc-id of the target object being overwritten
 */
export function objectMetadata(object, scope, body, existingDocId) {
  const meta = object.metadata || {};
  const docLastModified = isoDate(meta['x-source-last-modified']) || isoDate(object.lastModified);
  const user = LAST_MODIFIED_BY.map((name) => meta[name]).find((value) => value && ASCII.test(value));
  const docId = existingDocId || deterministicUlid(
    Date.parse(docLastModified) || 0,
    `content-bus:${scope.sourceContentBusId}${object.source}`,
  );
  const metadata = {
    'doc-id': docId,
    'last-modified-by': user || 'anonymous',
    'uncompressed-length': String(body.length),
    'doc-last-modified': docLastModified,
    'content-bus-path': ASCII.test(object.source) ? object.source : undefined,
    'source-location': ASCII.test(meta['x-source-location'] || '') ? meta['x-source-location'] : undefined,
  };
  return Object.fromEntries(Object.entries(metadata).filter(([, value]) => value));
}

/**
 * Lists the folders (`/a`, `/a/b`) containing the given paths.
 * @param {string[]} paths
 */
export function parentFolders(paths) {
  const folders = new Set();
  paths.forEach((webPath) => {
    const parts = webPath.split('/').slice(1, -1);
    for (let i = 1; i <= parts.length; i += 1) folders.add(`/${parts.slice(0, i).join('/')}`);
  });
  return [...folders].sort();
}

async function checkMedia(client, scope, dir, log) {
  const report = await readJson(path.join(dir, REPORT), { media: { references: {} } });
  const names = Object.keys(report.media.references);
  if (!names.length) return { checked: 0, missing: [] };
  log(`Checking ${names.length} media references in s3://${MEDIA_BUS}/${scope.targetContentBusId}/`);
  const missing = [];
  const failed = [];
  const exists = async (contentBusId, name) => {
    try {
      await headObject(client, MEDIA_BUS, `${contentBusId}/${mediaKeyHash(name)}`);
      return true;
    } catch (error) {
      if (error.$metadata?.httpStatusCode === 404) return false;
      throw error;
    }
  };
  await processQueue([...names], async (name) => {
    try {
      if (!await exists(scope.targetContentBusId, name)) {
        missing.push({
          name, inSource: await exists(scope.sourceContentBusId, name), pages: report.media.references[name],
        });
      }
    } catch (error) {
      failed.push({ name, error: error.message });
    }
  }, 32);
  return {
    checked: names.length,
    missing: missing.sort((a, b) => a.name.localeCompare(b.name)),
    failed,
  };
}

/**
 * Uploads a converted dump to the hlx6 source bus of the target site.
 * Without `execute`, only reads the target and reports what would be written.
 * @param {object} opts
 * @param {object} opts.readClient S3 client used to inspect the target (listing, heads)
 * @param {object} [opts.writeClient] scoped migration client; required with `execute`
 * @param {object} [opts.operatorClient] operator client copying media into the target media bus folder
 *   and writing snapshots into the target content bus folder
 * @param {object} opts.scope from createScope
 * @param {string} opts.dir dump directory (with plan.json and converted/)
 * @param {boolean} [opts.execute]
 * @param {boolean} [opts.overwrite] allow writing into a nonempty target
 * @param {boolean} [opts.checkMediaBus] verify referenced media exist in the target media bus
 * @param {number} [opts.concurrency]
 * @param {Function} [opts.log]
 */
export async function uploadDump({
  readClient, writeClient, operatorClient, scope, dir, execute = false, overwrite = false,
  checkMediaBus = true, concurrency = 24, log = console.log,
}) {
  const plan = await readJson(path.join(dir, PLAN));
  if (plan.contentBusId !== scope.sourceContentBusId) {
    throw new Error(`Plan is for content bus ${plan.contentBusId}, not ${scope.sourceContentBusId}`);
  }
  if (execute && !writeClient) throw new Error('Execution requires a write client');
  const prefix = scope.write[0].prefix;
  const snapshotPrefix = `${scope.targetContentBusId}/${PARTITION}`;
  const snapshots = plan.objects.filter((object) => object.action === 'snapshot');
  const documents = plan.objects.filter((object) => object.action !== 'snapshot');
  if (execute && !operatorClient) throw new Error('Execution requires an operator client');
  const startedAt = new Date().toISOString();

  log(`Listing target s3://${SOURCE_BUS}/${prefix}`);
  const existing = (await listAll(readClient, SOURCE_BUS, prefix))
    .map(({ key }) => `/${key.slice(prefix.length)}`)
    .filter((key) => !key.startsWith('/.versions/') && !key.startsWith('/.trash/'));
  const existingSet = new Set(existing);
  log(`Target contains ${existing.length} objects (excluding .versions and .trash)`);
  if (existing.length && !overwrite) {
    const message = `Target ${prefix} is not empty (${existing.length} objects); use --overwrite to write anyway`;
    if (execute) throw new Error(message);
    log(`WARNING: ${message}`);
  }

  const folders = parentFolders(documents.map((object) => object.path))
    .filter((folder) => !existingSet.has(`${folder}/.props`));
  const overwrites = documents.filter((object) => existingSet.has(object.path)).map((o) => o.path);
  log(`Plan: ${documents.length} documents (${overwrites.length} overwrite existing target objects) + ${folders.length} folder markers`);
  let existingSnapshots = [];
  if (snapshots.length) {
    existingSnapshots = (await listAll(readClient, CONTENT_BUS, `${snapshotPrefix}/.snapshots/`))
      .map(({ key }) => key.slice(snapshotPrefix.length));
    const snapshotOverwrites = snapshots.filter((o) => existingSnapshots.includes(o.path)).length;
    log(`Plan: ${snapshots.length} snapshot objects -> s3://${CONTENT_BUS}/${snapshotPrefix}/.snapshots/ (${existingSnapshots.length} already there, ${snapshotOverwrites} overwritten)`);
    if (snapshotOverwrites && !overwrite) {
      const message = `Target snapshots exist (${snapshotOverwrites} would be overwritten); use --overwrite`;
      if (execute) throw new Error(message);
      log(`WARNING: ${message}`);
    }
  }
  const media = checkMediaBus
    ? await checkMedia(readClient, scope, dir, log)
    : { checked: 0, missing: [], skipped: 'disabled' };
  const copyable = media.missing.filter((item) => item.inSource).map((item) => item.name);
  if (media.missing.length) {
    log(`${execute ? '' : 'Would copy: '}${media.missing.length}/${media.checked} referenced media are missing from the target media bus (${copyable.length} available in the source media bus)`);
  }
  if (media.failed?.length) log(`WARNING: ${media.failed.length} media checks failed`);
  if (execute && copyable.length) {
    media.copy = await copyMedia({
      client: operatorClient, scope, names: copyable, log,
    });
  }

  const written = [];
  const failures = [];
  if (execute) {
    const write = async (key, body, contentType, gzip, metadata) => {
      await putObject(writeClient, scope, {
        Bucket: SOURCE_BUS,
        Key: `${prefix}${key.slice(1)}`,
        Body: gzip ? gzipSync(body) : body,
        ContentType: contentType,
        ...(gzip && { ContentEncoding: 'gzip' }),
        Metadata: metadata,
      });
    };
    let done = 0;
    await processQueue([...documents], async (object) => {
      try {
        const body = await fs.readFile(localFile(path.join(dir, 'converted'), object.path));
        let existingDocId;
        if (existingSet.has(object.path)) {
          existingDocId = (await headObject(readClient, SOURCE_BUS, `${prefix}${object.path.slice(1)}`)).metadata['doc-id'];
        }
        await write(object.path, body, object.contentType, object.gzip,
          objectMetadata(object, scope, body, existingDocId));
        written.push(object.path);
      } catch (error) {
        failures.push({ path: object.path, error: error.message });
      }
      done += 1;
      if (done % 250 === 0 || done === documents.length) {
        log(`Uploaded ${done}/${documents.length} (${failures.length} failed)`);
      }
    }, concurrency);
    await processQueue([...snapshots], async (object) => {
      try {
        const body = await fs.readFile(localFile(path.join(dir, 'converted'), object.path));
        await putObject(operatorClient, scope, {
          Bucket: CONTENT_BUS,
          Key: `${snapshotPrefix}${object.path}`,
          Body: object.gzip ? gzipSync(body) : body,
          ContentType: object.contentType,
          ...(object.gzip && { ContentEncoding: 'gzip' }),
          Metadata: object.metadata,
        });
        written.push(`content-bus:${object.path}`);
      } catch (error) {
        failures.push({ path: object.path, error: error.message });
      }
    }, concurrency);
    if (snapshots.length) log(`Snapshots: ${snapshots.length} objects written to the target content bus`);
    await processQueue([...folders], async (folder) => {
      const body = Buffer.from('{}');
      try {
        await write(`${folder}/.props`, body, 'application/json', true, {
          'doc-id': deterministicUlid(0, `content-bus:${scope.sourceContentBusId}${folder}/`),
          'last-modified-by': 'anonymous',
          'uncompressed-length': String(body.length),
        });
        written.push(`${folder}/.props`);
      } catch (error) {
        failures.push({ path: `${folder}/.props`, error: error.message });
      }
    }, concurrency);
    log(`Wrote ${written.length} objects; ${failures.length} failures`);
  } else {
    log('DRY RUN: nothing written; use -x to execute');
  }

  const report = {
    startedAt,
    finishedAt: new Date().toISOString(),
    execute,
    overwrite,
    source: { contentBusId: scope.sourceContentBusId, partition: plan.partition },
    target: {
      org: scope.org, site: scope.site, contentBusId: scope.targetContentBusId, prefix: `s3://${SOURCE_BUS}/${prefix}`,
    },
    targetObjectsBefore: existing.length,
    planned: documents.length,
    snapshots: { planned: snapshots.length, existing: existingSnapshots.length },
    folderMarkers: folders.length,
    overwrites,
    written: written.length,
    failures,
    media,
  };
  const reportFile = path.join(dir, `upload-report-${scope.org}-${scope.site}-${startedAt.replaceAll(':', '-')}.json`);
  await writeJson(reportFile, report);
  log(`Report: ${reportFile}`);
  return report;
}
