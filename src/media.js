import processQueue from '@adobe/helix-shared-process-queue';
import { copyObject } from './storage.js';
import { MEDIA_BUS } from './scope.js';

export function mediaKeyHash(name) {
  return name.replace(/^media_/, '').split('.')[0];
}

/**
 * Copies media inside the media bus, from the source content bus folder to the target one.
 * Media names are content hashes, so references in the migrated documents stay valid.
 * @param {object} opts
 * @param {object} opts.client operator S3 client (read source media, write target media)
 * @param {object} opts.scope
 * @param {string[]} opts.names media names (`media_<hash>.<ext>`)
 * @param {number} [opts.concurrency]
 * @param {Function} [opts.log]
 * @returns {Promise<{copied: string[], failures: object[]}>}
 */
export async function copyMedia({
  client, scope, names, concurrency = 16, log = console.log,
}) {
  const copied = [];
  const failures = [];
  log(`Copying ${names.length} media s3://${MEDIA_BUS}/${scope.sourceContentBusId}/ -> s3://${MEDIA_BUS}/${scope.targetContentBusId}/`);
  await processQueue([...names], async (name) => {
    const hash = mediaKeyHash(name);
    try {
      await copyObject(client, scope, {
        Bucket: MEDIA_BUS,
        Key: `${scope.targetContentBusId}/${hash}`,
        CopySource: `${MEDIA_BUS}/${scope.sourceContentBusId}/${hash}`,
      });
      copied.push(name);
    } catch (error) {
      failures.push({ name, error: error.message });
    }
  }, concurrency);
  log(`Media: ${copied.length} copied, ${failures.length} failed`);
  return { copied, failures };
}
