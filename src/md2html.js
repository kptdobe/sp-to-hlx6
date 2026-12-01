import { toHtml } from 'hast-util-to-html';
import { visit } from 'unist-util-visit';
import { PipelineContent } from '@adobe/helix-html-pipeline';
import parseMarkdown from '@adobe/helix-html-pipeline/src/steps/parse-markdown.js';
import splitSections from '@adobe/helix-html-pipeline/src/steps/split-sections.js';
import getMetadata from '@adobe/helix-html-pipeline/src/steps/get-metadata.js';
import unwrapSoleImages from '@adobe/helix-html-pipeline/src/steps/unwrap-sole-images.js';
import makeHtml from '@adobe/helix-html-pipeline/src/steps/make-html.js';
import rewriteUrls from '@adobe/helix-html-pipeline/src/steps/rewrite-urls.js';
import fixSections from '@adobe/helix-html-pipeline/src/steps/fix-sections.js';
import createPageBlocks from '@adobe/helix-html-pipeline/src/steps/create-page-blocks.js';

/**
 * Converts content bus markdown into hlx6 source HTML.
 *
 * Runs the helix-html-pipeline rendering steps up to block creation and stops before the
 * delivery-only steps (pictures, section/page metadata extraction, icons, head rendering),
 * so `metadata` and `section-metadata` stay authorable blocks inside `<main>`, as in DA/hlx6
 * source documents.
 * @param {string} markdown
 * @param {object} [opts]
 * @param {string} [opts.path] web path of the document (used to resolve same-page anchors)
 * @param {string} [opts.previewHost] project preview host, rewritten to relative URLs
 * @param {string} [opts.liveHost] project live host, rewritten to relative URLs
 * @returns {Promise<string>}
 */
export async function md2html(markdown, { path = '/', previewHost, liveHost } = {}) {
  const content = new PipelineContent();
  content.data = markdown;
  const state = {
    content, info: { path }, previewHost, liveHost, log: console,
  };
  await parseMarkdown(state);
  await splitSections(state);
  await getMetadata(state);
  await unwrapSoleImages(state);
  await makeHtml(state);
  await rewriteUrls(state);
  await fixSections(state);
  await createPageBlocks(state);

  visit(content.hast, 'element', (node) => {
    if (/^h[1-6]$/.test(node.tagName)) delete node.properties.id;
  });
  const main = toHtml(content.hast, { upperDoctype: true });
  return `<body>\n  <header></header>\n  <main>${main}</main>\n  <footer></footer>\n</body>\n`;
}

/**
 * Lists image URLs and media references found in source HTML.
 * @param {string} html
 * @returns {{media: string[], external: string[]}} `./media_*` references and other image URLs
 */
export function collectImages(html) {
  const media = new Set();
  const external = new Set();
  for (const [, url] of html.matchAll(/<(?:img|source)\b[^>]*?\b(?:src|srcset)="([^"]*)"/g)) {
    const decoded = url.replaceAll('&#x26;', '&').replaceAll('&amp;', '&');
    if (decoded.startsWith('./media_') || decoded.startsWith('/media_')) media.add(decoded);
    else external.add(decoded);
  }
  return { media: [...media], external: [...external] };
}
