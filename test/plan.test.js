import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mapEntry } from '../src/convert.js';
import { objectMetadata, parentFolders } from '../src/upload.js';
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
    assert.deepEqual(mapEntry({ path: '/.snapshots/s1/a.md', contentType: 'text/plain', contentEncoding: 'gzip' }), {
      action: 'snapshot', target: '/.snapshots/s1/a.md', contentType: 'text/plain', gzip: true,
    });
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
    assertWritable(scope, 'helix-content-bus', `${'b'.repeat(32)}/preview/.snapshots/s1/.manifest.json`);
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
