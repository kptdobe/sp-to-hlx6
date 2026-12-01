const NAME = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CONTENT_BUS_ID = /^[0-9a-f]{32,64}$/;

export const CONTENT_BUS = 'helix-content-bus';
export const SOURCE_BUS = 'helix-source-bus';
export const MEDIA_BUS = 'helix-media-bus';
export const CONFIG_BUS = 'helix-config-bus';
export const PARTITION = 'preview';

// Session tag keys; must match the policy variables of the shared da-hlx6-migration role
// (see da-hlx6-migration infra/aws/migration-role-policy.json).
export const TAG_KEYS = ['org', 'da-site', 'hlx6-site', 'da-content-bus-id', 'hlx6-content-bus-id', 'da-org'];

export function assertContentBusId(value, name = 'contentBusId') {
  if (!CONTENT_BUS_ID.test(value || '')) throw new Error(`Invalid ${name}: ${value}`);
  return value;
}

/**
 * Describes what one migration run may touch.
 * The shared migration role is reused: the source "da" slots carry the target site (config read)
 * and the source content bus ID (read of the source media folder in the media bus).
 * @param {object} spec
 * @param {string} spec.org target hlx6 org
 * @param {string} spec.site target hlx6 site (written)
 * @param {string} spec.sourceContentBusId content bus ID being migrated
 * @param {string} spec.targetContentBusId content bus ID of the target site
 */
export function createScope({
  org, site, sourceContentBusId, targetContentBusId,
}) {
  [['org', org], ['site', site]].forEach(([k, v]) => {
    if (!NAME.test(v || '')) throw new Error(`Invalid ${k}: ${v}`);
  });
  assertContentBusId(sourceContentBusId, 'sourceContentBusId');
  assertContentBusId(targetContentBusId, 'targetContentBusId');
  if (sourceContentBusId === targetContentBusId) {
    throw new Error(`Target content bus ID must differ from the source (${sourceContentBusId}): the source content bus is never written`);
  }
  return Object.freeze({
    org,
    site,
    sourceContentBusId,
    targetContentBusId,
    write: Object.freeze([
      { bucket: SOURCE_BUS, prefix: `${org}/${site}/` },
      { bucket: MEDIA_BUS, prefix: `${targetContentBusId}/` },
      // Snapshots stay in the content bus in hlx6; only the target snapshots folder is writable.
      { bucket: CONTENT_BUS, prefix: `${targetContentBusId}/${PARTITION}/.snapshots/` },
    ]),
  });
}

/**
 * STS session tags; the migration role grants nothing without them.
 * @returns {{Key: string, Value: string}[]}
 */
export function sessionTags(scope) {
  const values = [
    scope.org, scope.site, scope.site, scope.sourceContentBusId, scope.targetContentBusId, scope.org,
  ];
  return TAG_KEYS.map((Key, i) => ({ Key, Value: values[i] }));
}

export function sessionName(scope) {
  return `sp-${scope.org}-${scope.site}`.slice(0, 64);
}

/**
 * Refuses any write outside the target; in particular never under the source content bus ID.
 */
export function assertWritable(scope, bucket, key) {
  const ok = typeof key === 'string'
    && !key.split('/').includes('..')
    && !key.startsWith(`${scope.sourceContentBusId}/`)
    && scope.write.some((w) => w.bucket === bucket && key.startsWith(w.prefix));
  if (!ok) throw new Error(`Write refused, outside migration scope: s3://${bucket}/${key}`);
}
