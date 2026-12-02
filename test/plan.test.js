import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { convertDump, mapEntry } from '../src/convert.js';
import { objectMetadata, parentFolders, uploadDump } from '../src/upload.js';
import { localFile, writeJson } from '../src/download.js';
import { assertWritable, createScope } from '../src/scope.js';

const scope = createScope({
  org: 'org', site: 'site', sourceContentBusId: 'a'.repeat(32), targetContentBusId: 'b'.repeat(32),
});

describe('mapEntry', () => {
  it('converts md to html, keeps json gzip and binaries raw, excludes the rest', () => {
    assert.deepEqual(mapEntry({ path: '/a/index.md' }), {
      action: 'convert', target: '/a/index.html', contentType: 'text/html', gzip: true,
    });
    assert.equal(mapEntry({ path: '/q.json' }).gzip, true);
    assert.deepEqual(mapEntry({ path: '/f.pdf' }), {
      action: 'copy', target: '/f.pdf', contentType: 'application/pdf', gzip: false,
    });
    assert.equal(mapEntry({ path: '/x.docx' }).action, 'exclude');
    assert.equal(mapEntry({ path: '/.helix/headers.json' }).reason, 'helix-system-file');
    assert.equal(mapEntry({ path: '/helix-env.json' }).reason, 'helix-system-file');
  });

  it('excludes snapshot manifests, pages and resources', () => {
    ['/.snapshots/s1/.manifest.json', '/.snapshots/s1/a.md', '/.snapshots/s1/image.png'].forEach((webPath) => {
      assert.deepEqual(mapEntry({ path: webPath }), { action: 'exclude', reason: 'snapshot' });
    });
  });
});

describe('snapshot exclusion', () => {
  it('omits snapshots and their media references while still uploading regular content', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-'));
    try {
      const files = {
        '/docs/page.md': '# Live page\n\n![Live](./media_1abc.png)',
        '/.snapshots/s1/.manifest.json': '{}',
        '/.snapshots/s1/page.md': '# Snapshot\n\n![Snapshot](./media_deadbeef.png)',
        '/.snapshots/s1/image.png': 'snapshot image',
      };
      for (const [webPath, body] of Object.entries(files)) {
        const file = localFile(path.join(dir, 'files'), webPath);
        await fs.mkdir(path.dirname(file), { recursive: true });
        await fs.writeFile(file, body);
      }
      await writeJson(path.join(dir, 'manifest.json'), {
        contentBusId: scope.sourceContentBusId,
        partition: 'preview',
        entries: Object.keys(files).map((webPath) => ({ path: webPath })),
      });
      const { plan, report } = await convertDump({ dir, log: () => {} });
      assert.deepEqual(plan.objects.map((object) => object.path), ['/docs/page.html']);
      assert.deepEqual(report.excludedByReason, { snapshot: 3 });
      assert.deepEqual(report.media.references, { 'media_1abc.png': ['/docs/page.html'] });

      const requests = [];
      const client = {
        send: async (command) => {
          requests.push(command.input);
          if (['ListObjectsV2Command', 'PutObjectCommand'].includes(command.constructor.name)) return {};
          throw new Error(`Unexpected storage operation: ${command.constructor.name}`);
        },
      };
      const upload = await uploadDump({
        dir, scope, readClient: client, writeClient: client, operatorClient: client,
        execute: true, checkMediaBus: false, log: () => {},
      });
      assert.equal(upload.planned, 1);
      assert.equal(upload.folderMarkers, 1);
      assert.equal(upload.written, 2);
      assert.deepEqual(upload.failures, []);
      assert.ok(requests.every((request) => request.Bucket === 'helix-source-bus'));
      assert.deepEqual(requests.filter((request) => request.Key).map((request) => request.Key).sort(), [
        'org/site/docs/.props', 'org/site/docs/page.html',
      ]);
      const page = requests.find((request) => request.Key === 'org/site/docs/page.html');
      assert.match(gunzipSync(page.Body).toString('utf8'), /Live page/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('rejects old snapshot plans before accessing storage in dry-run and execute modes', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'plan-'));
    try {
      const requests = [];
      const client = { send: async (command) => { requests.push(command.input); return {}; } };
      for (const object of [
        { action: 'snapshot', path: '/.snapshots/s1/page.md' },
        { action: 'copy', path: '/.snapshots/s1/.manifest.json' },
      ]) {
        await writeJson(path.join(dir, 'plan.json'), {
          contentBusId: scope.sourceContentBusId, objects: [object],
        });
        for (const execute of [false, true]) {
          await assert.rejects(uploadDump({
            dir, scope, readClient: client, writeClient: client, operatorClient: client,
            execute, log: () => {},
          }), /snapshots.*rerun convert/);
        }
      }
      assert.deepEqual(requests, []);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('upload helpers', () => {
  it('derives stable doc-ids and keeps an existing target doc-id', () => {
    const object = { source: '/p.md', lastModified: '2026-01-01T00:00:00.000Z', metadata: { 'x-source-last-modified': 'Thu, 01 Jan 2026 10:00:00 GMT' } };
    const first = objectMetadata(object, scope, Buffer.from('abc'));
    assert.equal(first['doc-id'], objectMetadata(object, scope, Buffer.from('x'))['doc-id']);
    assert.equal(first['doc-last-modified'], '2026-01-01T10:00:00.000Z');
    assert.equal(first['uncompressed-length'], '3');
    assert.equal(objectMetadata(object, scope, Buffer.from(''), 'EXISTING')['doc-id'], 'EXISTING');
  });

  it('lists parent folders and refuses writes outside the target', () => {
    assert.deepEqual(parentFolders(['/a/b/c.html', '/a/d.html', '/e.html']), ['/a', '/a/b']);
    assert.throws(() => assertWritable(scope, 'helix-source-bus', 'org/other/x.html'));
    assertWritable(scope, 'helix-source-bus', 'org/site/x.html');
    assert.throws(() => assertWritable(scope, 'helix-content-bus', `${'b'.repeat(32)}/preview/.snapshots/s1/.manifest.json`), /outside migration scope/);
    assert.throws(() => assertWritable(scope, 'helix-content-bus', `${'b'.repeat(32)}/preview/index.md`));
    assertWritable(scope, 'helix-media-bus', `${'b'.repeat(32)}/1abc`);
    ['helix-content-bus', 'helix-media-bus', 'helix-source-bus'].forEach((bucket) => {
      assert.throws(() => assertWritable(scope, bucket, `${'a'.repeat(32)}/preview/.snapshots/x`), /outside migration scope/);
      assert.throws(() => assertWritable(scope, bucket, `${'a'.repeat(32)}/1abc`), /outside migration scope/);
    });
    assert.throws(() => createScope({
      org: 'org', site: 'site', sourceContentBusId: 'a'.repeat(32), targetContentBusId: 'a'.repeat(32),
    }), /must differ/);
  });
});
