import https from 'node:https';
import { STATUS_CODES } from 'node:http';
import { gunzipSync } from 'node:zlib';
import {
  S3Client, ListObjectsV2Command, HeadObjectCommand, GetObjectCommand, PutObjectCommand, CopyObjectCommand,
} from '@aws-sdk/client-s3';
import { NodeHttpHandler } from '@smithy/node-http-handler';
import { fromNodeProviderChain, fromTemporaryCredentials } from '@aws-sdk/credential-providers';
import { assertWritable, sessionTags, sessionName } from './scope.js';

export const REGION = 'us-east-1';

async function storageRequest(client, command, read = (response) => response) {
  let response;
  try {
    response = await client.send(command);
    return await read(response);
  } catch (error) {
    const operation = command.constructor.name.replace(/Command$/, '');
    const { Bucket: bucket, Key: key, Prefix: prefix } = command.input;
    const metadata = error.$metadata || error.cause?.$metadata || response?.$metadata || {};
    const responseHeaders = error.$response?.headers || {};
    const serviceCode = error.Code || error.code
      || (error.name === 'Error' && error.cause?.name) || error.name || 'UnknownError';
    const details = Object.fromEntries(Object.entries({
      operation, bucket, key, prefix, serviceCode,
      httpStatusCode: metadata.httpStatusCode ?? error.$response?.statusCode,
      attempts: metadata.attempts,
      requestId: metadata.requestId || responseHeaders['x-amz-request-id'],
      extendedRequestId: metadata.extendedRequestId,
      cfRay: responseHeaders['cf-ray'],
      causeCode: error.cause?.code,
    }).filter(([, value]) => value !== undefined));
    const status = details.httpStatusCode;
    const context = [
      serviceCode,
      status ? `HTTP ${status}${STATUS_CODES[status] ? ` ${STATUS_CODES[status]}` : ''}` : 'HTTP status unavailable',
      ...['attempts', 'requestId', 'extendedRequestId', 'cfRay', 'causeCode']
        .filter((field) => details[field] !== undefined)
        .map((field) => `${field}=${JSON.stringify(details[field])}`),
    ];
    if (error.message && error.message !== serviceCode) context.push(error.message);
    if (status === 404 && ['HeadObject', 'GetObject'].includes(operation)) {
      context.push('Object not found');
    } else if (status === 401 || status === 403) {
      context.push('Check storage credentials and bucket/object permissions');
    } else if (status === 429 || status >= 500) {
      context.push('Storage throttling or service failure');
    }
    const failure = new Error(
      `${operation} failed for ${JSON.stringify(`s3://${bucket}/${key ?? prefix ?? ''}`)}: ${context.join('; ')}`,
      { cause: error },
    );
    failure.name = error.name || 'Error';
    if (error.code !== undefined) failure.code = error.code;
    if (error.Code !== undefined) failure.Code = error.Code;
    failure.$metadata = { ...metadata, httpStatusCode: details.httpStatusCode };
    failure.storageError = details;
    throw failure;
  }
}

/**
 * Writes an object after checking it is inside the migration scope.
 * @param {object} params PutObject input (Bucket, Key, Body, ContentType, ...)
 */
export async function putObject(client, scope, params) {
  assertWritable(scope, params.Bucket, params.Key);
  return storageRequest(client, new PutObjectCommand(params));
}

/**
 * Server-side copy (metadata preserved) after checking the destination is inside the migration scope.
 * @param {{Bucket: string, Key: string, CopySource: string}} params
 */
export async function copyObject(client, scope, params) {
  assertWritable(scope, params.Bucket, params.Key);
  return storageRequest(client, new CopyObjectCommand({ MetadataDirective: 'COPY', ...params }));
}

/**
 * S3 client running as the shared migration role, restricted to one migration by session tags.
 * Credentials are refreshed automatically (role chaining caps sessions at 1h).
 * @param {object} scope from createScope
 * @param {string} roleArn migration role ARN
 */
export function createMigrationClient(scope, roleArn, region = REGION, opts = {}) {
  return new S3Client({
    region,
    maxAttempts: 5,
    requestHandler: httpHandler(),
    credentials: fromTemporaryCredentials({
      masterCredentials: opts.credentials || fromNodeProviderChain({ ignoreCache: true }),
      params: {
        RoleArn: roleArn,
        RoleSessionName: sessionName(scope),
        Tags: sessionTags(scope),
        DurationSeconds: 3600,
      },
      clientConfig: { region },
    }),
  });
}

/**
 * Parses a wrangler-style `.dev.vars` file content (KEY=VALUE lines).
 * @param {string} content
 * @returns {Record<string,string>}
 */
export function parseDevVars(content) {
  const vars = {};
  content.split('\n').forEach((raw) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const idx = line.indexOf('=');
    if (idx <= 0) return;
    let value = line.slice(idx + 1).trim();
    if (/^(["']).*\1$/.test(value)) value = value.slice(1, -1);
    vars[line.slice(0, idx).trim()] = value;
  });
  return vars;
}

export function applyDevVars(content, target = process.env) {
  const vars = parseDevVars(content);
  Object.entries(vars).forEach(([key, value]) => {
    if (value !== '') target[key] = value;
  });
  if (vars.AWS_PROFILE && !(vars.AWS_ACCESS_KEY_ID && vars.AWS_SECRET_ACCESS_KEY)) {
    delete target.AWS_ACCESS_KEY_ID;
    delete target.AWS_SECRET_ACCESS_KEY;
    delete target.AWS_SESSION_TOKEN;
  } else if (vars.AWS_ACCESS_KEY_ID && vars.AWS_SECRET_ACCESS_KEY) {
    delete target.AWS_PROFILE;
  }
  return vars;
}

function httpHandler() {
  return new NodeHttpHandler({
    httpsAgent: new https.Agent({ maxSockets: 200, keepAlive: true }),
  });
}

/**
 * Creates an S3 client using operator AWS credentials (KLAM / browser login or default chain).
 * @param {object} [opts]
 * @param {string} [opts.region]
 * @param {Function} [opts.credentials] AWS credential provider
 */
export function createClient(opts = {}) {
  return new S3Client({
    credentials: opts.credentials || fromNodeProviderChain({ ignoreCache: true }),
    region: opts.region || REGION,
    retryMode: opts.retryMode || 'adaptive',
    maxAttempts: 5,
    requestHandler: httpHandler(),
  });
}

/**
 * Lists all objects under a prefix, following continuation tokens.
 * @returns {Promise<{key:string,size:number,etag:string,lastModified:string}[]>}
 */
export async function listAll(client, bucket, prefix, { onProgress = () => {} } = {}) {
  const objects = [];
  let pages = 0;
  onProgress({ phase: `Listing s3://${bucket}/${prefix}`, completed: 0 });
  let ContinuationToken;
  do {
    const resp = await storageRequest(client, new ListObjectsV2Command({
      Bucket: bucket, Prefix: prefix, ContinuationToken,
    }));
    (resp.Contents || []).forEach((o) => {
      objects.push({
        key: o.Key,
        size: o.Size,
        etag: o.ETag,
        lastModified: new Date(o.LastModified).toISOString(),
      });
      onProgress({ phase: `Listing s3://${bucket}/${prefix}`, completed: objects.length, key: o.Key, size: o.Size, status: 'listed' });
    });
    ContinuationToken = resp.IsTruncated ? resp.NextContinuationToken : undefined;
    pages += 1;
    onProgress({
      phase: `Listing s3://${bucket}/${prefix} (page ${pages})`,
      completed: objects.length,
      ...(!ContinuationToken && { total: objects.length }),
    });
  } while (ContinuationToken);
  return objects;
}

/**
 * Returns true if at least one object exists under the prefix.
 */
export async function hasObjects(client, bucket, prefix) {
  const resp = await storageRequest(client, new ListObjectsV2Command({ Bucket: bucket, Prefix: prefix, MaxKeys: 1 }));
  return (resp.KeyCount ?? resp.Contents?.length ?? 0) > 0;
}

function headers(resp) {
  return {
    contentType: resp.ContentType,
    contentEncoding: resp.ContentEncoding,
    contentLength: resp.ContentLength,
    etag: resp.ETag,
    lastModified: resp.LastModified ? new Date(resp.LastModified).toISOString() : undefined,
    metadata: resp.Metadata || {},
  };
}

export async function headObject(client, bucket, key) {
  return headers(await storageRequest(client, new HeadObjectCommand({ Bucket: bucket, Key: key })));
}

/**
 * Gets an object; gzip-encoded bodies (hlx6 convention) are returned decompressed.
 * @returns {Promise<{body: Buffer} & ReturnType<typeof headers>>}
 */
export async function getObject(client, bucket, key) {
  return storageRequest(client, new GetObjectCommand({ Bucket: bucket, Key: key }), async (resp) => {
    let body = Buffer.from(await resp.Body.transformToByteArray());
    if (resp.ContentEncoding === 'gzip') body = gunzipSync(body);
    return { ...headers(resp), body };
  });
}
