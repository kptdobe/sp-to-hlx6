import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { md2html, collectImages } from '../src/md2html.js';

describe('md2html', () => {
  it('produces hlx6 source html with sections, blocks and kept metadata blocks', async () => {
    const html = await md2html([
      '# Title',
      '',
      'See [page](https://main--site--org.aem.page/foo).',
      '',
      '| Columns (wide) |       |',
      '| -------------- | ----- |',
      '| left           | right |',
      '',
      '---',
      '',
      '| Metadata |       |',
      '| -------- | ----- |',
      '| Title    | Hello |',
    ].join('\n'));
    assert.match(html, /^<body>\n {2}<header><\/header>\n {2}<main><div><h1>Title<\/h1>/);
    assert.match(html, /<a href="\/foo">page<\/a>/);
    assert.match(html, /<div class="columns wide"><div><div>left<\/div><div>right<\/div><\/div><\/div>/);
    assert.match(html, /<\/div>\n<div><div class="metadata"><div><div>Title<\/div><div>Hello<\/div><\/div><\/div><\/div><\/main>/);
    assert.doesNotMatch(html, /<head>|<meta /);
  });

  it('collects media and external image references', async () => {
    const html = await md2html('![a](./media_123abc.png#width=10&height=20)\n\n![b](https://example.com/x.png)\n');
    assert.deepEqual(collectImages(html), {
      media: ['./media_123abc.png#width=10&height=20'],
      external: ['https://example.com/x.png'],
    });
  });
});
