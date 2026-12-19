import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  readPpmSequence,
  splitContiguousPageChunks,
  renderColourAnalysis,
} from '../src/colour-renderer.js';
import {
  clearCachedSourceRasters,
  getCachedSourceRasters,
  setCachedSourceRasters,
} from '../src/colour-raster-cache.js';
import { measureExpressPrint, renderExpressPrint } from '../src/express-print-renderer.js';
import { colourSettings } from '../src/colour-pricing.js';
import { planPdf } from './helpers/preview-fixtures.mjs';

function makeMultiPagePdf(pageCount) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', null];
  const kids = [];
  for (let p = 1; p <= pageCount; p++) {
    const pageObjId = objects.length + 1;
    const contentObjId = objects.length + 2;
    kids.push(`${pageObjId} 0 R`);
    const ops = ['0 0 0 rg', '0.5 w', '50 760 495 6 re f'];
    if (p % 3 === 1) ops.push('0.1 0.4 0.85 rg 50 790 220 35 re f');
    else if (p % 3 === 2) ops.push('0.85 0.15 0.1 rg 50 400 495 350 re f');
    const s = ops.join('\n');
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${contentObjId} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(s)} >>\nstream\n${s}\nendstream`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pageCount} >>`;
  const chunks = [Buffer.from('%PDF-1.4\n')];
  const offsets = [0];
  let len = chunks[0].length;
  for (let i = 0; i < objects.length; i++) {
    offsets.push(len);
    const parts = [Buffer.from(`${i + 1} 0 obj\n`), Buffer.from(objects[i]), Buffer.from('\nendobj\n')];
    chunks.push(...parts);
    len += parts.reduce((sum, b) => sum + b.length, 0);
  }
  chunks.push(Buffer.from(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(o => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${len}\n%%EOF\n`));
  return Buffer.concat(chunks);
}

function makePpmFrame(w, h, rgb) {
  const header = Buffer.from(`P6\n${w} ${h}\n255\n`);
  const pixels = Buffer.alloc(w * h * 3);
  for (let i = 0; i < pixels.length; i += 3) {
    pixels[i] = rgb[0];
    pixels[i + 1] = rgb[1];
    pixels[i + 2] = rgb[2];
  }
  return Buffer.concat([header, pixels]);
}

test('readPpmSequence parses concatenated P6 streams and rejects malformed input', () => {
  const f1 = makePpmFrame(2, 2, [255, 0, 0]);
  const f2 = makePpmFrame(3, 1, [0, 128, 255]);
  const frames = readPpmSequence(Buffer.concat([f1, f2]), 2, 1200);
  assert.equal(frames.length, 2);
  assert.equal(frames[0].width, 2);
  assert.equal(frames[0].height, 2);
  assert.equal(frames[0].pixels[0], 255);
  assert.equal(frames[1].width, 3);
  assert.equal(frames[1].height, 1);
  assert.equal(frames[1].pixels[2], 255);

  // Truncated stream, trailing bytes, or wrong frame count must fail.
  assert.throws(() => readPpmSequence(Buffer.concat([f1, f2]).subarray(0, -1), 2, 1200), /colour_raster_invalid/);
  assert.throws(() => readPpmSequence(Buffer.concat([f1, f2, Buffer.from([0])]), 2, 1200), /colour_raster_invalid/);
  assert.throws(() => readPpmSequence(Buffer.concat([f1, f2]), 1, 1200), /colour_raster_invalid/);
  assert.throws(() => readPpmSequence(makePpmFrame(10, 10, [0, 0, 0]), 1, 8), /colour_raster_invalid/);
});

test('splitContiguousPageChunks preserves order across contiguous and sparse page ranges', () => {
  assert.deepEqual(splitContiguousPageChunks([]), []);
  assert.deepEqual(splitContiguousPageChunks([1, 2, 3, 4, 5]), [[1, 5]]);
  assert.deepEqual(splitContiguousPageChunks([1, 2, 3, 5, 7, 8, 9]), [[1, 3], [5, 5], [7, 9]]);
  const ten = splitContiguousPageChunks([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.deepEqual(ten.flatMap(([a, b]) => Array.from({ length: b - a + 1 }, (_, i) => a + i)), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  assert.ok(ten.every(([a, b]) => b - a + 1 <= 8));
});

test('measureExpressPrint matches renderExpressPrint page measurements across documents and plans', async () => {
  clearCachedSourceRasters();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gridgo-fp-unit-'));
  try {
    const docBytes = makeMultiPagePdf(5);
    const docPath = path.join(dir, 'doc5.pdf');
    await fs.writeFile(docPath, docBytes);
    const docFile = {
      fileId: 'file_doc5',
      objectKey: 'private/doc5.pdf',
      size: docBytes.length,
      detectedContentType: 'application/pdf',
    };
    const thresholds = colourSettings({});
    const a4 = { widthMilli: 210000, heightMilli: 297000 };

    const docCases = [
      { name: 'auto all pages', express: { productType: 'documents', paper: 'a4', colourMode: 'auto', colourPages: null, pageRange: null, sides: 'one', orientation: 'auto', layout: 'fit_to_paper', lightMaxBps: 2500 } },
      { name: 'all_bw', express: { productType: 'documents', paper: 'a4', colourMode: 'all_bw', colourPages: null, pageRange: null, sides: 'one', orientation: 'auto', layout: 'fit_to_paper', lightMaxBps: 2500 } },
      { name: 'choose sparse range', express: { productType: 'documents', paper: 'a4', colourMode: 'choose', colourPages: '2,4', pageRange: '1-2,4-5', sides: 'one', orientation: 'landscape', layout: 'fit_to_paper', lightMaxBps: 2500 } },
    ];
    for (const tc of docCases) {
      const request = { paper: a4, layout: tc.express.layout, orientation: tc.express.orientation, thresholds, express: tc.express };
      const measured = await measureExpressPrint(docPath, docFile, request);
      const rendered = await renderExpressPrint(docPath, docFile, request);
      assert.equal(measured.pages.length, rendered.pages.length, tc.name);
      for (let i = 0; i < measured.pages.length; i++) {
        const m = measured.pages[i], r = rendered.pages[i];
        assert.equal(m.page, r.page, tc.name);
        assert.equal(m.outputPage, r.outputPage, tc.name);
        assert.equal(m.printColour, r.printColour, tc.name);
        assert.equal(m.widthMilli, r.widthMilli, tc.name);
        assert.equal(m.heightMilli, r.heightMilli, tc.name);
        // Both sample the exact same 800px grid; 1200px vs 300-DPI nearest-neighbor stays within <=15 bps.
        assert.ok(Math.abs(m.strongColourBps - r.strongColourBps) <= 15, `${tc.name} page ${m.page}: ${m.strongColourBps} vs ${r.strongColourBps}`);
      }
    }

    // Plans (24x36 whiteprint & blue_paper): both use the 1200px raster grid so bps are exact.
    const planBytes = planPdf(1728, 2592);
    const planPath = path.join(dir, 'plan.pdf');
    await fs.writeFile(planPath, planBytes);
    const planFile = {
      fileId: 'file_plan',
      objectKey: 'private/plan.pdf',
      size: planBytes.length,
      detectedContentType: 'application/pdf',
    };
    const p24x36 = { widthMilli: 609600, heightMilli: 914400 };
    for (const [planType, ink, paperColour] of [['whiteprint', 'bw', 'white'], ['blue_paper', 'blue', 'blue'], ['blue_ink', 'blue', 'white']]) {
      const request = {
        paper: p24x36, layout: 'fit_to_paper', orientation: 'auto', thresholds,
        express: { productType: 'plans', paper: '24x36', planType, colour: ink, ink, paperColour, pageRange: null, sides: 'one', orientation: 'auto', layout: 'fit_to_paper', lightMaxBps: 2500 },
      };
      const measured = await measureExpressPrint(planPath, planFile, request);
      const rendered = await renderExpressPrint(planPath, planFile, request);
      assert.deepEqual(measured.pages, rendered.pages, `plan ${planType} exact page parity`);
    }
  } finally {
    clearCachedSourceRasters();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('raster cache is shared across upload analysis, Express preview and setting tweaks, and isolated by file identity', async () => {
  clearCachedSourceRasters();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gridgo-cache-unit-'));
  try {
    const bytes = makeMultiPagePdf(3);
    const pdfPath = path.join(dir, 'doc3.pdf');
    await fs.writeFile(pdfPath, bytes);
    const file = { fileId: 'f1', objectKey: 'private/f1.pdf', size: bytes.length, detectedContentType: 'application/pdf' };
    const thresholds = colourSettings({});

    // 1. Upload-time source analysis populates the cache.
    const srcPages = await renderColourAnalysis(pdfPath, file, { paper: null, layout: 'source', thresholds });
    assert.equal(srcPages.length, 3);
    assert.ok(getCachedSourceRasters(file), 'upload analysis populated raster cache');

    // 2. Express measurement with null source hits the cache with zero disk/MinIO access.
    const a4Req = {
      paper: { widthMilli: 210000, heightMilli: 297000 }, layout: 'fit_to_paper', orientation: 'auto', thresholds,
      express: { productType: 'documents', paper: 'a4', colourMode: 'auto', colourPages: null, pageRange: null, sides: 'one', orientation: 'auto', layout: 'fit_to_paper', lightMaxBps: 2500 },
    };
    const fromCache = await measureExpressPrint(null, file, a4Req);
    assert.equal(fromCache.pages.length, 3);

    // 3. Tweaking settings (all_bw, short paper) reuses the same cached rasters.
    const shortBw = await measureExpressPrint(null, file, {
      ...a4Req,
      paper: { widthMilli: 215900, heightMilli: 279400 },
      express: { ...a4Req.express, paper: 'short', colourMode: 'all_bw' },
    });
    assert.ok(shortBw.pages.every(p => p.printColour === 'bw'));

    // 4. Different fileId / objectKey / size must miss cache.
    assert.equal(getCachedSourceRasters({ ...file, fileId: 'f2' }), null);
    assert.equal(getCachedSourceRasters({ ...file, objectKey: 'private/other.pdf' }), null);
    assert.equal(getCachedSourceRasters({ ...file, size: file.size + 1 }), null);
    await assert.rejects(() => measureExpressPrint(null, { ...file, fileId: 'f2' }, a4Req), e => e.code === 'colour_cache_miss');

    // 5. LRU eviction enforces max entries (8).
    clearCachedSourceRasters();
    const tiny = Buffer.alloc(12);
    for (let i = 1; i <= 10; i++) {
      setCachedSourceRasters({ fileId: `e${i}`, objectKey: `k${i}`, size: 10 }, { total: 1, pages: [{ page: 1, width: 2, height: 2, pixels: tiny }] });
    }
    assert.equal(getCachedSourceRasters({ fileId: 'e1', objectKey: 'k1', size: 10 }), null);
    assert.equal(getCachedSourceRasters({ fileId: 'e2', objectKey: 'k2', size: 10 }), null);
    assert.ok(getCachedSourceRasters({ fileId: 'e10', objectKey: 'k10', size: 10 }));
  } finally {
    clearCachedSourceRasters();
    await fs.rm(dir, { recursive: true, force: true });
  }
});
