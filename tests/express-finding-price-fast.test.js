import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { deflateSync } from 'node:zlib';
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
import { approvedCatalogView } from '../src/catalog-review-state.js';
import { shopFinishProjector } from '../src/order-match.js';
import { defaultShopSchedule } from '../src/availability.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { planPdf } from './helpers/preview-fixtures.mjs';

const execFileAsync = promisify(execFile);

function makeCustomPagesPdf(pageStreams) {
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', null];
  const kids = [];
  for (const streamStr of pageStreams) {
    const pageObjId = objects.length + 1;
    const contentObjId = objects.length + 2;
    kids.push(`${pageObjId} 0 R`);
    objects.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${contentObjId} 0 R >>`);
    objects.push(`<< /Length ${Buffer.byteLength(streamStr)} >>\nstream\n${streamStr}\nendstream`);
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${pageStreams.length} >>`;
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

function makeMultiPagePdf(pageCount) {
  const streams = [];
  for (let p = 1; p <= pageCount; p++) {
    const ops = ['0 0 0 rg', '0.5 w', '50 760 495 6 re f'];
    if (p % 3 === 1) ops.push('0.1 0.4 0.85 rg 50 790 220 35 re f');
    else if (p % 3 === 2) ops.push('0.85 0.15 0.1 rg 50 400 495 350 re f');
    streams.push(ops.join('\n'));
  }
  return makeCustomPagesPdf(streams);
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

test('B1: measureExpressPrint matches renderExpressPrint bit-for-bit including near-threshold 0.3pt rules and dots', async () => {
  clearCachedSourceRasters();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gridgo-fp-b1-'));
  try {
    // Near-threshold pages that previously flipped between B&W (0 bps) and light colour
    // when measured on 1200px instead of 300-DPI rasters.
    const trickyPdf = makeCustomPagesPdf([
      '0 0 0 rg\n50 760 495 4 re f\n0.85 0.1 0.1 rg\n50 400 495 0.3 re f',
      '0 0 0 rg\n50 760 495 4 re f\n0.85 0.1 0.1 rg\n200 400 0.3 0.3 re f',
      '0 0 0 rg\n50 760 495 4 re f\n0.45 0.55 0.75 rg\n50 500 495 0.3 re f',
      '0 0 0 rg\n50 760 495 4 re f\n0.98 0.96 0.55 rg\n50 600 180 18 re f',
      '0 0 0 rg\n50 760 495 4 re f\n0.1 0.4 0.85 rg\n50 790 220 35 re f',
    ]);
    const docPath = path.join(dir, 'tricky.pdf');
    await fs.writeFile(docPath, trickyPdf);
    const docFile = {
      fileId: 'file_tricky',
      objectKey: 'private/tricky.pdf',
      size: trickyPdf.length,
      detectedContentType: 'application/pdf',
    };
    const thresholds = colourSettings({});
    const a4 = { widthMilli: 210000, heightMilli: 297000 };

    // Populate the 1200px cache first to prove document measurement never uses
    // the 1200px cache instead of the exact 300-DPI placement raster.
    await renderColourAnalysis(docPath, docFile, { paper: null, layout: 'source', thresholds });
    assert.ok(getCachedSourceRasters(docFile), 'upload analysis populated 1200px cache');

    const docCases = [
      { name: 'auto near-threshold', express: { productType: 'documents', paper: 'a4', colourMode: 'auto', colourPages: null, pageRange: null, sides: 'one', orientation: 'auto', layout: 'fit_to_paper', lightMaxBps: 2500 } },
      { name: 'all_bw', express: { productType: 'documents', paper: 'a4', colourMode: 'all_bw', colourPages: null, pageRange: null, sides: 'one', orientation: 'auto', layout: 'fit_to_paper', lightMaxBps: 2500 } },
      { name: 'choose sparse range', express: { productType: 'documents', paper: 'a4', colourMode: 'choose', colourPages: '1,2,4', pageRange: '1-2,4-5', sides: 'one', orientation: 'landscape', layout: 'fit_to_paper', lightMaxBps: 2500 } },
    ];
    for (const tc of docCases) {
      const request = { paper: a4, layout: tc.express.layout, orientation: tc.express.orientation, thresholds, express: tc.express };
      const measured = await measureExpressPrint(docPath, docFile, request);
      const rendered = await renderExpressPrint(docPath, docFile, request);
      assert.deepEqual(measured.pages, rendered.pages, `${tc.name}: exact 0-bps parity required`);
    }

    // Plans (24x36 whiteprint, blue_paper, blue_ink): exact parity AND 1200px cache reuse.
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
    await renderColourAnalysis(planPath, planFile, { paper: null, layout: 'source', thresholds });
    assert.ok(getCachedSourceRasters(planFile), 'plan upload analysis populated 1200px cache');

    for (const [planType, ink, paperColour] of [['whiteprint', 'bw', 'white'], ['blue_paper', 'blue', 'blue'], ['blue_ink', 'blue', 'white']]) {
      const request = {
        paper: p24x36, layout: 'fit_to_paper', orientation: 'auto', thresholds,
        express: { productType: 'plans', paper: '24x36', planType, colour: ink, ink, paperColour, pageRange: null, sides: 'one', orientation: 'auto', layout: 'fit_to_paper', lightMaxBps: 2500 },
      };
      // null source proves Plans hit the 1200px cache with zero disk/MinIO access.
      const measured = await measureExpressPrint(null, planFile, request);
      const rendered = await renderExpressPrint(planPath, planFile, request);
      assert.deepEqual(measured.pages, rendered.pages, `plan ${planType} exact page parity`);
    }
  } finally {
    clearCachedSourceRasters();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('B3: document PDF encoding uses zlib level 6 (matching dev size, never inflated ~42% like level 1)', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gridgo-fp-b3-'));
  try {
    // Build a dense graphic page whose compressed size separates level 1 from level 6 cleanly.
    const ops = [];
    for (let y = 40; y < 800; y += 6) {
      for (let x = 40; x < 540; x += 18) {
        const r = ((x * 7 + y * 13) % 100) / 100;
        const g = ((x * 11 + y * 5) % 100) / 100;
        const b = ((x * 3 + y * 17) % 100) / 100;
        ops.push(`${r.toFixed(2)} ${g.toFixed(2)} ${b.toFixed(2)} rg ${x} ${y} 14 4 re f`);
      }
    }
    const stream = ops.join('\n');
    const pdfBytes = makeCustomPagesPdf([stream, stream, stream]);
    const pdfPath = path.join(dir, 'dense.pdf');
    await fs.writeFile(pdfPath, pdfBytes);
    const file = { fileId: 'f_dense', objectKey: 'private/dense.pdf', size: pdfBytes.length, detectedContentType: 'application/pdf' };
    const request = {
      paper: { widthMilli: 210000, heightMilli: 297000 }, layout: 'fit_to_paper', orientation: 'auto',
      thresholds: colourSettings({}),
      express: { productType: 'documents', paper: 'a4', colourMode: 'auto', colourPages: null, pageRange: null, sides: 'one', orientation: 'auto', layout: 'fit_to_paper', lightMaxBps: 2500 },
    };
    const rendered = await renderExpressPrint(pdfPath, file, request);
    // Extract the first image stream length and compare against level 1 vs level 6 on the same 300-DPI raster.
    const { stdout: ppm } = await execFileAsync('pdftoppm', ['-f', '1', '-l', '1', '-singlefile', '-cropbox', '-r', '300', pdfPath], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 });
    const nl1 = ppm.indexOf(10), nl2 = ppm.indexOf(10, nl1 + 1), nl3 = ppm.indexOf(10, nl2 + 1);
    const pixels = ppm.subarray(nl3 + 1);
    const lvl1 = deflateSync(pixels, { level: 1 }).length * 3;
    const lvl6 = deflateSync(pixels, { level: 6 }).length * 3;
    assert.ok(lvl1 > lvl6 * 1.15, `fixture must separate level 1 (${lvl1}) from level 6 (${lvl6})`);
    // Output PDF must match level 6 (+ small PDF wrapper overhead), well below level 1.
    assert.ok(rendered.bytes.length < lvl6 + 8192, `PDF size ${rendered.bytes.length} should match level 6 (${lvl6}), not level 1 (${lvl1})`);
    assert.ok(rendered.bytes.length < lvl1, `PDF size ${rendered.bytes.length} must be strictly smaller than level 1 (${lvl1})`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('B4: 200-page PDF upload analysis and Stage-1 measurement stay within bounded peak RSS', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gridgo-fp-b4-'));
  try {
    const pdfBytes = makeMultiPagePdf(200);
    const pdfPath = path.join(dir, 'doc200.pdf');
    await fs.writeFile(pdfPath, pdfBytes);

    const runSubprocess = async script => {
      const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', script, pdfPath, String(pdfBytes.length)], {
        cwd: process.cwd(),
        timeout: 60_000,
      });
      return JSON.parse(stdout.trim());
    };

    // 1. Upload-time 1200px colour analysis on 200 pages (previously peaked at 767 MiB).
    const uploadMem = await runSubprocess(`
      import { renderColourAnalysis } from './src/colour-renderer.js';
      import { colourSettings } from './src/colour-pricing.js';
      const [p, sz] = process.argv.slice(1);
      const pages = await renderColourAnalysis(p, { fileId: 'f200', objectKey: 'k200', size: Number(sz), detectedContentType: 'application/pdf' }, { paper: null, layout: 'source', thresholds: colourSettings({}) });
      const rssMiB = Math.round(process.resourceUsage().maxRSS / 1024);
      console.log(JSON.stringify({ pages: pages.length, rssMiB }));
    `);
    assert.equal(uploadMem.pages, 200);
    assert.ok(uploadMem.rssMiB <= 260, `200-page upload analysis peak RSS ${uploadMem.rssMiB} MiB exceeded 260 MiB bound`);

    // 2. Stage-1 Express measurement on 200 pages (previously peaked at 790 MiB).
    const stage1Mem = await runSubprocess(`
      import { measureExpressPrint } from './src/express-print-renderer.js';
      import { colourSettings } from './src/colour-pricing.js';
      const [p, sz] = process.argv.slice(1);
      const res = await measureExpressPrint(p, { fileId: 'f200', objectKey: 'k200', size: Number(sz), detectedContentType: 'application/pdf' }, {
        paper: { widthMilli: 210000, heightMilli: 297000 }, layout: 'fit_to_paper', orientation: 'auto', thresholds: colourSettings({}),
        express: { productType: 'documents', paper: 'a4', colourMode: 'auto', colourPages: null, pageRange: null, sides: 'one', orientation: 'auto', layout: 'fit_to_paper', lightMaxBps: 2500 },
      });
      const rssMiB = Math.round(process.resourceUsage().maxRSS / 1024);
      console.log(JSON.stringify({ pages: res.pages.length, rssMiB }));
    `);
    assert.equal(stage1Mem.pages, 200);
    assert.ok(stage1Mem.rssMiB <= 320, `200-page Stage-1 measurement peak RSS ${stage1Mem.rssMiB} MiB exceeded 320 MiB bound`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('B6: matchIndexFor does not cache stale queues across writes on approved views of a writable store', () => {
  const store = fixture();
  store.orders = [];
  store.orderJobs = [];
  const profile = store.supplierProfiles.find(p => p.userId === 'supplier');
  profile.schedule = {
    ...defaultShopSchedule(),
    week: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 0, closesMinute: 1440 })),
  };
  // Put a listing under review so approvedCatalogView(store) builds a catalogView().
  const item = store.catalogItems.find(i => i.supplierId === 'supplier');
  item.approvedSnapshot = { item: structuredClone(item) };
  item.reviewStatus = 'pending';

  const before = shopFinishProjector(approvedCatalogView(store), {
    supplierId: 'supplier', turnaroundHours: 1, units: 1, ownHours: true,
  })(AT);
  assert.equal(before.queue.jobsAhead, 0);
  assert.equal(before.queue.minutes, 0);

  // Mutate the writable store in place (as checkout or sweepAcceptFirst does).
  store.orders.push({
    id: 'ord_live_5h', clientId: 'client', supplierId: 'supplier', state: 'production',
    estimatedHours: 5, reviewData: false, createdAt: AT, updatedAt: AT,
  });
  store.orderJobs.push({
    id: 'job_live_5h', orderId: 'ord_live_5h', supplierId: 'supplier', state: 'production',
    estimatedHours: 5, createdAt: AT, updatedAt: AT,
  });

  // Re-project from a fresh approvedCatalogView(store) on the same writable store.
  const after = shopFinishProjector(approvedCatalogView(store), {
    supplierId: 'supplier', turnaroundHours: 1, units: 1, ownHours: true,
  })(AT);
  assert.equal(after.queue.jobsAhead, 1, 'must see the newly pushed active job');
  assert.equal(after.queue.minutes, 300, 'must count the 5-hour job in queue minutes');
  assert.equal(
    Date.parse(after.projection.readyBy) - Date.parse(before.projection.readyBy),
    5 * 3600_000,
    'readyBy must advance by 5 hours',
  );
});

test('raster cache is shared for Plans across upload analysis and tweaks, isolated by file identity, and LRU bounded', async () => {
  clearCachedSourceRasters();
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gridgo-cache-unit-'));
  try {
    const bytes = planPdf(1728, 2592);
    const pdfPath = path.join(dir, 'plan.pdf');
    await fs.writeFile(pdfPath, bytes);
    const file = { fileId: 'f1', objectKey: 'private/f1.pdf', size: bytes.length, detectedContentType: 'application/pdf' };
    const thresholds = colourSettings({});

    // 1. Upload-time source analysis populates the 1200px cache.
    const srcPages = await renderColourAnalysis(pdfPath, file, { paper: null, layout: 'source', thresholds });
    assert.equal(srcPages.length, 1);
    assert.ok(getCachedSourceRasters(file), 'upload analysis populated raster cache');

    // 2. Plan measurement with null source hits the cache with zero disk/MinIO access.
    const planReq = {
      paper: { widthMilli: 609600, heightMilli: 914400 }, layout: 'fit_to_paper', orientation: 'auto', thresholds,
      express: { productType: 'plans', paper: '24x36', planType: 'whiteprint', colour: 'bw', ink: 'bw', paperColour: 'white', pageRange: null, sides: 'one', orientation: 'auto', layout: 'fit_to_paper', lightMaxBps: 2500 },
    };
    const fromCache = await measureExpressPrint(null, file, planReq);
    assert.equal(fromCache.pages.length, 1);

    // 3. Tweaking plan colour/ink reuses the same cached 1200px rasters.
    const blue = await measureExpressPrint(null, file, {
      ...planReq,
      express: { ...planReq.express, planType: 'blue_paper', colour: 'blue', ink: 'blue', paperColour: 'blue' },
    });
    assert.equal(blue.pages[0].printColour, 'blue');

    // 4. Different fileId / objectKey / size must miss cache.
    assert.equal(getCachedSourceRasters({ ...file, fileId: 'f2' }), null);
    assert.equal(getCachedSourceRasters({ ...file, objectKey: 'private/other.pdf' }), null);
    assert.equal(getCachedSourceRasters({ ...file, size: file.size + 1 }), null);
    await assert.rejects(() => measureExpressPrint(null, { ...file, fileId: 'f2' }, planReq), e => e.code === 'colour_cache_miss');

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
