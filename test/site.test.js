import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { isHlx6Site, newSiteConfig, predictContentBusId } from '../src/site.js';
import { resolveTarget } from '../src/cli.js';

const CBID = 'f'.repeat(59);
const code = { owner: 'org', repo: 'orig', source: { type: 'github', url: 'https://github.com/org/orig' } };
const original = { code, content: { contentBusId: CBID, source: { type: 'onedrive', url: 'https://sp/x' } } };

function fakeClient(configs, used = new Set()) {
  return {
    async send(command) {
      if (command.input.Prefix !== undefined) {
        return { KeyCount: used.has(`${command.input.Bucket}/${command.input.Prefix}`) ? 1 : 0 };
      }
      const config = configs[command.input.Key];
      if (!config) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
      return { Body: { transformToByteArray: async () => Buffer.from(JSON.stringify(config)) } };
    },
  };
}

const base = {
  org: 'org', site: 'new', contentBusId: CBID, sourceSite: 'org/orig', log: () => {},
  confirm: async () => true, apiToken: async () => 'tok',
};

describe('site', () => {
  it('predicts the config service content bus ID of a source bus site', () => {
    assert.equal(predictContentBusId('kptdobe', 'sample-content-hlx6-migrated'),
      '8a228067304382d0717c282ae08947b512ada27852b0c144dc9ba0afce4');
  });

  it('builds an hlx6 config reusing the original code', () => {
    const config = newSiteConfig('org', 'new', code);
    assert.deepEqual(config.code, code);
    assert.equal(isHlx6Site(config, 'org', 'new'), true);
    assert.equal(isHlx6Site(original, 'org', 'orig'), false);
    assert.equal(isHlx6Site({ content: { source: { type: 'sourcebus' } } }, 'org', 'new'), true);
  });
});

describe('resolveTarget', () => {
  it('refuses an existing non-hlx6 target such as the original site', async () => {
    const client = fakeClient({ 'orgs/org/sites/orig.json': original });
    await assert.rejects(resolveTarget({ ...base, client, site: 'orig' }), /not an hlx6 site.*original site/);
  });

  it('predicts the content bus ID in dry-run without creating the site', async () => {
    const client = fakeClient({ 'orgs/org/sites/orig.json': original });
    const fetchImpl = () => assert.fail('must not call the API');
    const result = await resolveTarget({ ...base, client, execute: false, fetchImpl });
    assert.equal(result.contentBusId, predictContentBusId('org', 'new'));
  });

  it('creates the missing site after confirmation, and not when declined', async () => {
    const configs = { 'orgs/org/sites/orig.json': original };
    const client = fakeClient(configs);
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      configs['orgs/org/sites/new.json'] = { ...JSON.parse(init.body), content: { ...JSON.parse(init.body).content, contentBusId: predictContentBusId('org', 'new') } };
      return new Response(null, { status: 201 });
    };
    await assert.rejects(resolveTarget({
      ...base, client, execute: true, fetchImpl, confirm: async () => false,
    }), /declined/);
    assert.equal(calls.length, 0);
    const result = await resolveTarget({ ...base, client, execute: true, fetchImpl });
    assert.equal(calls[0].url, 'https://api.aem.live/org/sites/new/config.json');
    assert.equal(calls[0].init.method, 'PUT');
    assert.equal(calls[0].init.headers.authorization, 'Bearer tok');
    assert.deepEqual(JSON.parse(calls[0].init.body).code, code);
    assert.equal(result.contentBusId, predictContentBusId('org', 'new'));
    assert.equal(result.created, true);
  });

  it('refuses to create a site whose destination content bus ID or folder is already used', async () => {
    const newId = predictContentBusId('org', 'new');
    for (const location of [`helix-content-bus/${newId}/`, `helix-media-bus/${newId}/`, 'helix-source-bus/org/new/']) {
      const client = fakeClient({ 'orgs/org/sites/orig.json': original }, new Set([location]));
      const fetchImpl = () => assert.fail('must not create the site');
      await assert.rejects(resolveTarget({ ...base, client, execute: true, fetchImpl }), new RegExp(`data exists in: s3://${location}`));
    }
  });

  it('requires a source site whose content bus matches', async () => {
    const client = fakeClient({ 'orgs/org/sites/orig.json': original });
    await assert.rejects(resolveTarget({ ...base, client, sourceSite: undefined }), /--source-site/);
    await assert.rejects(resolveTarget({ ...base, client, contentBusId: 'a'.repeat(59) }), /uses content bus/);
  });
});
