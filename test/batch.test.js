import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { siteStats, toCsv, CSV_COLUMNS } from '../src/batch.js';

describe('batch', () => {
  it('computes page, sheet, asset, image and snapshot counts', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'batch-'));
    try {
      await fs.writeFile(path.join(dir, 'manifest.json'), JSON.stringify({ entries: [{ size: 3 }, { size: 4 }] }));
      await fs.writeFile(path.join(dir, 'convert-report.json'), JSON.stringify({ media: { distinct: 5 }, excluded: [{}], errors: [] }));
      await fs.writeFile(path.join(dir, 'plan.json'), JSON.stringify({
        objects: [
          { action: 'convert', path: '/a.html' },
          { action: 'copy', path: '/q.json' },
          { action: 'copy', path: '/f.pdf' },
          { action: 'copy', path: '/i.svg' },
          { action: 'snapshot', path: '/.snapshots/s1/.manifest.json' },
          { action: 'snapshot', path: '/.snapshots/s1/a.md' },
          { action: 'snapshot', path: '/.snapshots/s2/.manifest.json' },
        ],
      }));
      const stats = await siteStats(dir, { folderMarkers: 2, failures: [], media: { copy: { copied: ['x', 'y'], failures: [] } } });
      assert.deepEqual(stats, {
        sourceObjects: 2, sourceBytes: 7, pages: 1, sheets: 1, assets: 2, assetsByType: { pdf: 1, svg: 1 },
        images: 5, imagesCopied: 2, snapshots: 2, snapshotObjects: 3, folders: 2, excluded: 1,
        excludedByReason: undefined, conversionErrors: 0, writeFailures: 0, mediaFailures: 0,
      });
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it('writes escaped CSV rows', () => {
    const csv = toCsv([{ name: 'a', error: 'x, "y"', assetsByType: { pdf: 1 } }]).split('\n');
    assert.equal(csv[0], CSV_COLUMNS.join(','));
    assert.match(csv[1], /^a,,"x, ""y""",/);
    assert.match(csv[1], /"\{""pdf"":1\}"/);
  });
});
