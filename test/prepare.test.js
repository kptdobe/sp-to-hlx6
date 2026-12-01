import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { prepareSite } from '../src/prepare.js';
import { predictContentBusId } from '../src/site.js';

const CBID = 'f'.repeat(59);
const code = { owner: 'pfizer', repo: 'a' };

function fakeClient(configs) {
  return {
    async send(command) {
      if (command.input.Prefix !== undefined) return { KeyCount: 0 };
      const config = configs[command.input.Key];
      if (!config) throw Object.assign(new Error('NoSuchKey'), { name: 'NoSuchKey', $metadata: { httpStatusCode: 404 } });
      return { Body: { transformToByteArray: async () => Buffer.from(JSON.stringify(config)) } };
    },
  };
}

describe('prepareSite', () => {
  it('resolves source content bus ID and the new destination', async () => {
    const client = fakeClient({
      'orgs/pfizer/sites/a.json': { code, content: { contentBusId: CBID, source: { type: 'onedrive', url: 'https://sp/a' } } },
    });
    const entry = await prepareSite(client, { path: '/config/pfizer/sites/a.json', name: 'a' }, 'pfizer-aem');
    assert.equal(entry.status, 'ready');
    assert.equal(entry.source.contentBusId, CBID);
    assert.deepEqual(entry.source.code, { owner: 'pfizer', repo: 'a', source: undefined });
    assert.deepEqual(entry.destination, {
      org: 'pfizer-aem', site: 'a', exists: false, contentBusId: predictContentBusId('pfizer-aem', 'a'), used: [],
    });
  });

  it('blocks missing sources and non-hlx6 destinations, reports existing hlx6 ones', async () => {
    const hlx6 = { code, content: { contentBusId: 'c'.repeat(59), source: { type: 'sourcebus' } } };
    const client = fakeClient({
      'orgs/pfizer/sites/a.json': { code, content: { contentBusId: CBID, source: { type: 'onedrive' } } },
      'orgs/pfizer-aem/sites/a.json': hlx6,
      'orgs/pfizer/sites/b.json': { code, content: { contentBusId: CBID, source: { type: 'onedrive' } } },
      'orgs/pfizer-aem/sites/b.json': { code, content: { contentBusId: 'd'.repeat(59), source: { type: 'onedrive' } } },
    });
    assert.equal((await prepareSite(client, { path: '/config/pfizer/sites/a.json', name: 'a' }, 'pfizer-aem')).status, 'exists');
    const b = await prepareSite(client, { path: '/config/pfizer/sites/b.json', name: 'b' }, 'pfizer-aem');
    assert.deepEqual([b.status, b.issues], ['blocked', ['destination exists and is not an hlx6 site']]);
    const c = await prepareSite(client, { path: '/config/pfizer/sites/c.json', name: 'c' }, 'pfizer-aem');
    assert.deepEqual([c.status, c.issues], ['blocked', ['source site config not found']]);
  });
});

describe('prepareMigrations', () => {
  it('ignores sites sharing a content bus ID', async () => {
    const { prepareMigrations } = await import('../src/prepare.js');
    const source = { code, content: { contentBusId: CBID, source: { type: 'onedrive' } } };
    const client = fakeClient({
      'orgs/pfizer/sites/a.json': source,
      'orgs/pfizer/sites/b.json': source,
      'orgs/pfizer/sites/c.json': { code, content: { contentBusId: 'e'.repeat(59), source: { type: 'onedrive' } } },
    });
    const result = await prepareMigrations({
      client, targetOrg: 'pfizer-aem', log: () => {},
      sites: ['a', 'b', 'c'].map((name) => ({ name, path: `/config/pfizer/sites/${name}.json` })),
    });
    assert.deepEqual(result.sites.map((s) => [s.name, s.status]), [['a', 'ignored'], ['b', 'ignored'], ['c', 'ready']]);
    assert.deepEqual(result.byStatus, { ignored: 2, ready: 1 });
    const again = await prepareMigrations({
      client, targetOrg: 'pfizer-aem', log: () => {}, previous: { sites: result.sites.map((e) => (e.name === 'b' ? { ...e, status: 'ready' } : e)) },
      sites: ['a', 'b', 'c'].map((name) => ({ name, path: `/config/pfizer/sites/${name}.json` })),
    });
    assert.deepEqual(again.sites.map((s) => [s.name, s.status, s.included]), [['a', 'ignored', undefined], ['b', 'ready', 'manual'], ['c', 'ready', undefined]]);
  });
});
