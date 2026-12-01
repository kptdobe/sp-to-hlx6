import fs from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';
import {
  applyDevVars, createClient, createMigrationClient, hasObjects,
} from './storage.js';
import { createAwsAuth } from './aws-auth.js';
import {
  CONTENT_BUS, MEDIA_BUS, SOURCE_BUS, assertContentBusId, createScope,
} from './scope.js';
import { downloadContentBus } from './download.js';
import { convertDump } from './convert.js';
import { uploadDump } from './upload.js';
import {
  configuredContentBusId, confirm as confirmPrompt, createSite, getApiToken, isHlx6Site,
  newSiteConfig, predictContentBusId, readSiteConfig,
} from './site.js';

const ROLE_ARN = 'arn:aws:iam::118435662149:role/da-hlx6-migration';
const SITE = /^[a-z0-9][a-z0-9-]{0,62}\/[a-z0-9][a-z0-9-]{0,62}$/;
const ROLE = /^arn:aws:iam::\d{12}:role\/[A-Za-z0-9+=,.@_/-]+$/;

export const USAGE = `Usage: sp-to-hlx6 <command> [options] <content-bus-id> [target-org/target-site]

Migrates the preview partition of a helix content bus to an hlx6 source bus site.

If the target site does not exist, upload/run asks for confirmation and creates it as an hlx6
site (content from the source bus, code from --source-site). Dry-runs only report it.

Commands:
  download <cbid>                 download s3://helix-content-bus/<cbid>/preview/ into the dump dir
  convert  <cbid>                 convert the dump (md -> html, json and media 1:1) for inspection
  upload   <cbid> <org/site>      upload the converted dump (dry-run unless -x)
  run      <cbid> <org/site>      download + convert + upload

Options:
  -d, --dir           dump directory (default: data/<cbid>)
  -x, --execute       write to the target (upload/run); default is a dry-run
      --overwrite     allow writing into a nonempty target site
      --source-site   original org/site (code to reuse when the target site must be created)
  -y, --yes           confirm target site creation without prompting
      --no-media-check  skip checking/copying referenced media (media bus copy, source -> target cbid)
      --role-arn      scoped migration role (default: MIGRATION_ROLE_ARN or shared da-hlx6-migration role)
  -e, --env-file      optional env file (default: .dev.vars, loaded if present)
      --concurrency   parallel requests (1..64, default: 24)
  -h, --help`;

async function loadEnv(file, explicit) {
  try {
    applyDevVars(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT' || explicit) throw error;
  }
}

function describeSource(config) {
  const { type = 'unknown', url = '' } = config?.content?.source || {};
  return `${type} ${url}`.trim();
}

/**
 * A new destination must start empty: its content bus ID must be unused in the content and media
 * buses, and the site folder must be empty in the source bus.
 * @returns {Promise<string[]>} non-empty locations
 */
export async function usedDestinations(client, org, site, contentBusId) {
  const locations = [
    [CONTENT_BUS, `${contentBusId}/`],
    [MEDIA_BUS, `${contentBusId}/`],
    [SOURCE_BUS, `${org}/${site}/`],
  ];
  const used = await Promise.all(locations.map(([bucket, prefix]) => hasObjects(client, bucket, prefix)));
  return locations.filter((_, i) => used[i]).map(([bucket, prefix]) => `s3://${bucket}/${prefix}`);
}

export async function resolveTarget({
  client, org, site, contentBusId, sourceSite, execute, yes, log, confirm, apiToken, fetchImpl,
}) {
  const config = await readSiteConfig(client, org, site);
  if (config) {
    if (!isHlx6Site(config, org, site)) {
      const original = configuredContentBusId(config.content) === contentBusId
        ? ' It is the original site of this content bus.' : '';
      throw new Error(`Target ${org}/${site} exists but is not an hlx6 site (content source: ${describeSource(config)}).${original} Choose another target site.`);
    }
    return { contentBusId: configuredContentBusId(config.content), config, created: false };
  }

  if (!SITE.test(sourceSite || '')) {
    throw new Error(`Target ${org}/${site} does not exist; pass --source-site <org/site> (the original site whose code the new site uses)`);
  }
  const [sourceOrg, sourceName] = sourceSite.split('/');
  const original = await readSiteConfig(client, sourceOrg, sourceName);
  if (!original) throw new Error(`Source site ${sourceSite} does not exist`);
  if (configuredContentBusId(original.content) !== contentBusId) {
    throw new Error(`Source site ${sourceSite} uses content bus ${configuredContentBusId(original.content)}, not ${contentBusId}`);
  }
  const newConfig = newSiteConfig(org, site, original.code);
  const predicted = predictContentBusId(org, site);
  if (predicted === contentBusId) throw new Error(`New site ${org}/${site} would reuse the source content bus ID ${contentBusId}`);
  const used = await usedDestinations(client, org, site, predicted);
  if (used.length) {
    throw new Error(`New site ${org}/${site} must start from an unused content bus ID ${predicted}, but data exists in: ${used.join(', ')}`);
  }
  log(`Destination content bus ID ${predicted} is unused (content bus, media bus) and s3://${SOURCE_BUS}/${org}/${site}/ is empty`);
  const description = `hlx6 site ${org}/${site} (code: ${newConfig.code.owner}/${newConfig.code.repo}, content: ${newConfig.content.source.url})`;
  if (!execute) {
    log(`Target ${org}/${site} does not exist; execution will ask to create ${description}; predicted contentBusId=${predicted}`);
    return { contentBusId: predicted, config: newConfig, created: false };
  }
  if (!yes && !await confirm(`Target ${org}/${site} does not exist. Create ${description}?`)) {
    throw new Error('Target site creation declined');
  }
  await createSite(org, site, newConfig, { token: await apiToken(), fetchImpl });
  log(`Created ${description}`);
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const created = await readSiteConfig(client, org, site);
    if (created) {
      const createdId = configuredContentBusId(created.content);
      if (createdId !== predicted) {
        throw new Error(`Created ${org}/${site} with content bus ID ${createdId}, expected the verified-unused ${predicted}; stopping before any write`);
      }
      return { contentBusId: createdId, config: created, created: true };
    }
    await new Promise((resolve) => { setTimeout(resolve, 1000); });
  }
  throw new Error(`Created ${org}/${site} but its config is not readable from the config bus yet; rerun the upload`);
}

export async function cli(args, {
  log = console.log, awsAuth: suppliedAwsAuth, confirm = confirmPrompt,
  apiToken: tokenProvider = getApiToken, fetchImpl = fetch,
} = {}) {
  let token;
  const apiToken = async () => {
    token ||= await tokenProvider();
    return token;
  };
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      dir: { type: 'string', short: 'd' },
      execute: { type: 'boolean', short: 'x' },
      overwrite: { type: 'boolean' },
      'source-site': { type: 'string' },
      yes: { type: 'boolean', short: 'y' },
      'no-media-check': { type: 'boolean' },
      'role-arn': { type: 'string' },
      'env-file': { type: 'string', short: 'e' },
      concurrency: { type: 'string', default: '24' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  const [command, contentBusId, targetSite] = positionals;
  if (values.help || !command) {
    log(USAGE);
    return undefined;
  }
  if (!['download', 'convert', 'upload', 'run'].includes(command)) throw new Error(`Unknown command: ${command}\n\n${USAGE}`);
  assertContentBusId(contentBusId);
  const needsTarget = ['upload', 'run'].includes(command);
  if (needsTarget && !SITE.test(targetSite || '')) throw new Error('Expected target as org/site');
  if (!needsTarget && targetSite) throw new Error(`${command} does not take a target`);
  if (values.execute && !needsTarget) throw new Error('--execute only applies to upload and run');
  const concurrency = Number(values.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 64) {
    throw new Error('Concurrency must be an integer from 1 to 64');
  }
  const dir = values.dir || path.join('data', contentBusId);

  await loadEnv(values['env-file'] || '.dev.vars', Boolean(values['env-file']));
  let awsAuth;
  const operatorClient = () => {
    awsAuth ||= suppliedAwsAuth || createAwsAuth();
    return createClient({ credentials: awsAuth.credentials });
  };

  if (command === 'download' || command === 'run') {
    await downloadContentBus({
      client: operatorClient(), contentBusId, dir, concurrency, log,
    });
  }
  if (command === 'convert' || command === 'run') {
    await convertDump({ dir, concurrency: Math.min(concurrency, 16), log });
  }
  if (!needsTarget) return undefined;

  const [org, site] = targetSite.split('/');
  const readClient = operatorClient();
  const target = await resolveTarget({
    client: readClient, org, site, contentBusId, sourceSite: values['source-site'],
    execute: Boolean(values.execute), yes: Boolean(values.yes), log, confirm, apiToken, fetchImpl,
  });
  const targetContentBusId = target.contentBusId;
  const scope = createScope({
    org, site, sourceContentBusId: contentBusId, targetContentBusId,
  });
  log(`Target: ${org}/${site}; contentBusId=${targetContentBusId}; source=${describeSource(target.config)}`);
  if (targetContentBusId === contentBusId) log('Target uses the same content bus ID: media references resolve as-is');

  let writeClient;
  if (values.execute) {
    const roleArn = values['role-arn'] || process.env.MIGRATION_ROLE_ARN || ROLE_ARN;
    if (!ROLE.test(roleArn)) throw new Error('Execution requires a valid IAM migration role ARN');
    writeClient = createMigrationClient(scope, roleArn, undefined, { credentials: awsAuth.credentials });
    log(`Execution role: ${roleArn}; writes limited to ${scope.write[0].bucket}/${scope.write[0].prefix}`);
    log(`Operator writes limited to ${scope.write.slice(1).map((w) => `${w.bucket}/${w.prefix}`).join(', ')}; never ${scope.sourceContentBusId}/`);
  }
  return uploadDump({
    readClient,
    writeClient,
    operatorClient: values.execute ? readClient : undefined,
    scope,
    dir,
    execute: Boolean(values.execute),
    overwrite: Boolean(values.overwrite),
    checkMediaBus: !values['no-media-check'],
    concurrency,
    log,
  });
}
