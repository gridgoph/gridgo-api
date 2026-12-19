import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
import { measureExpressPrint, renderExpressPrint } from '../src/express-print-renderer.js';
import { expressPrintRequest, priceExpressPages } from '../src/express-print.js';
import { clearPageMeasures, measureGeometryKey, knownPageMeasures, rememberPageMeasures, pageMeasureCacheSize } from '../src/express-measure-cache.js';
import { clearCachedSourceRasters } from '../src/colour-raster-cache.js';
import { measureExpressPrintInWorker, prewarmExpressMeasureInWorker, PREWARM_SLICE_PAGES } from '../src/express-print-worker.js';
import { createExpressMeasurePrewarm, firstExpressPaper, firstExpressRequest } from '../src/express-measure-prewarm.js';
import { createExpressPreviewHold } from '../src/express-preview-hold.js';
import { pagesPdf, mixedDocumentPdf, NEAR_THRESHOLD_PAGES } from './helpers/document-pdf.mjs';

const PRICES = { bw: 250, light: 450, full: 700 };
const settings = {};
const requestFor = (input = {}) => expressPrintRequest(settings, {
  paper: 'a4', colourMode: 'auto', orientation: 'auto', sides: 'one', layout: 'fit_to_paper', pageRange: null, ...input,
}, 'documents');

async function workspace(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gridgo-head-start-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function upload(dir, name, bytes, { ownerId = 'client_a' } = {}) {
  const source = path.join(dir, name);
  await fs.writeFile(source, bytes);
  const fileId = `file_${crypto.randomUUID()}`;
  return { source, file: {
    fileId, objectKey: `artwork/${fileId}.pdf`, size: bytes.length, ownerId, purpose: 'artwork',
    contentSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
    detectedContentType: 'application/pdf', detected: { pageCount: null, widthMilli: 209903, heightMilli: 297039, pageSize: 'A4' },
  } };
}

/** What `dev` measures and prices: every page read and measured by the full print render. */
async function devPages(source, file, request) {
  return (await renderExpressPrint(source, { ...file, fileId: `dev_${file.fileId}`, contentSha256: null }, request)).pages;
}

const price = (pages, request, copies = 1) => priceExpressPages(pages, { ...request.express, copies }, PRICES, request.express.lightMaxBps);

test('head start and reuse measure and price every page exactly as dev does, across Auto, Choose, All B&W and page ranges', async t => {
  clearPageMeasures(); clearCachedSourceRasters();
  const dir = await workspace(t);
  const { source, file } = await upload(dir, 'tiers.pdf', pagesPdf(NEAR_THRESHOLD_PAGES));
  const total = NEAR_THRESHOLD_PAGES.length;
  // The head start: the default request, in slices, exactly as the upload route starts it.
  const first = requestFor();
  for (let from = 1; from <= total; from += 3) {
    await measureExpressPrint(source, file, { ...first, express: { ...first.express, pageRange: `${from}-${Math.min(total, from + 2)}` } });
  }
  const variants = [
    {}, { colourMode: 'all_bw' }, { colourMode: 'choose', colourPages: '1-3, 8' },
    { pageRange: '1, 4, 7-8', colourMode: 'choose', colourPages: '4, 8' }, { sides: 'two', pageRange: '2-5' },
  ];
  const seenTiers = new Set();
  for (const variant of variants) {
    const request = requestFor(variant);
    // No source: only numbers already measured can answer.
    const reused = await measureExpressPrint(null, file, request);
    const expected = await devPages(source, file, request);
    assert.deepEqual(reused.pages, expected, JSON.stringify(variant));
    for (const copies of [1, 3]) {
      const now = price(reused.pages, request, copies), before = price(expected, request, copies);
      assert.equal(now.subtotalMinor, before.subtotalMinor);
      assert.deepEqual(now.pages, before.pages);
      assert.deepEqual(now.counts, before.counts);
      for (const row of now.pages) seenTiers.add(row.tier);
    }
  }
  assert.deepEqual([...seenTiers].sort(), ['bw', 'full', 'light']);
  // The fixture really sits on the edges: a hairline page is light colour, not B&W.
  const auto = (await measureExpressPrint(null, file, requestFor())).pages;
  assert.ok(auto[0].strongColourBps > 0 && auto[0].strongColourBps < 100);
  assert.equal(auto[5].strongColourBps, 0);
});

test('a stored page answers only for the same bytes, owner, placement and thresholds', async t => {
  clearPageMeasures(); clearCachedSourceRasters();
  const dir = await workspace(t);
  const bytes = mixedDocumentPdf(3);
  const { source, file } = await upload(dir, 'doc.pdf', bytes);
  const request = requestFor();
  const measured = await measureExpressPrint(source, file, request);
  const miss = (target, input) => assert.rejects(measureExpressPrint(null, target, input), { code: 'colour_cache_miss' });

  // Same bytes uploaded again by the same account: a new fileId reuses the read.
  const again = { ...file, fileId: 'file_again', objectKey: 'artwork/file_again.pdf' };
  assert.deepEqual((await measureExpressPrint(null, again, request)).pages, measured.pages);
  // Another account, other bytes under the same id, a different size: never.
  await miss({ ...file, ownerId: 'client_b' }, request);
  await miss({ ...file, contentSha256: crypto.createHash('sha256').update('other').digest('hex') }, request);
  await miss({ ...file, size: file.size + 1 }, request);
  // A row without a hash is its own upload, not a wildcard.
  await miss({ ...file, contentSha256: null }, request);
  // Another paper, layout, orientation or threshold set is another measurement.
  await miss(file, requestFor({ paper: 'a3' }));
  await miss(file, requestFor({ paper: 'short' }));
  await miss(file, requestFor({ layout: 'actual_size_centered' }));
  await miss(file, requestFor({ orientation: 'landscape' }));
  await miss(file, { ...request, thresholds: { ...request.thresholds, minSaturationBps: request.thresholds.minSaturationBps + 1 } });
  assert.notEqual(measureGeometryKey(request), measureGeometryKey({ ...request, thresholds: { ...request.thresholds, maxLightnessBps: 8400 } }));
  // Each of those, measured with the source, matches dev and is then its own entry.
  for (const input of [{ paper: 'a3' }, { orientation: 'landscape' }]) {
    const other = requestFor(input), expected = await devPages(source, file, other);
    assert.deepEqual((await measureExpressPrint(source, file, other)).pages, expected, JSON.stringify(input));
    assert.deepEqual((await measureExpressPrint(null, file, other)).pages, expected);
  }
  // A page range the entry does not fully cover reads only the missing pages and stays exact.
  clearPageMeasures();
  await measureExpressPrint(source, file, requestFor({ pageRange: '2' }));
  await miss(file, request);
  assert.deepEqual((await measureExpressPrint(source, file, request)).pages, await devPages(source, file, request));
  // Selection and range errors are the uncached ones.
  await assert.rejects(measureExpressPrint(null, file, requestFor({ colourMode: 'choose', colourPages: '2', pageRange: '1' })), { code: 'colour_page_selection_invalid' });
});

test('the per-page store is bounded and forgets a page count that changed', () => {
  clearPageMeasures();
  const request = requestFor(), geometry = measureGeometryKey(request);
  const boxes = new Map([[1, { widthMilli: 210000, heightMilli: 297000 }]]);
  const numbers = { strongColourBps: 1, strongPixels: 2, sampledPixels: 3 };
  for (let i = 0; i < 400; i++) {
    rememberPageMeasures({ fileId: `f${i}`, objectKey: `k${i}`, size: 10 }, { total: 1, boxes }, geometry, new Map([[1, numbers]]));
  }
  assert.equal(pageMeasureCacheSize(), 256);
  assert.equal(knownPageMeasures({ fileId: 'f0', objectKey: 'k0', size: 10 }, geometry), null);
  const kept = { fileId: 'f399', objectKey: 'k399', size: 10 };
  assert.deepEqual(knownPageMeasures(kept, geometry).measured.get(1), numbers);
  rememberPageMeasures(kept, { total: 2, boxes }, geometry, new Map([[2, numbers]]));
  assert.equal(knownPageMeasures(kept, geometry).measured.has(1), false);
  assert.equal(pageMeasureCacheSize(), 256);
  // Nothing to key on: nothing stored.
  rememberPageMeasures({ size: 10 }, { total: 1, boxes }, geometry, new Map([[1, numbers]]));
  assert.equal(pageMeasureCacheSize(), 256);
  clearPageMeasures();
});

test('a page reader killed in the middle of a parallel read fails the job, stores nothing, and the retry is exact', async t => {
  clearPageMeasures(); clearCachedSourceRasters();
  const dir = await workspace(t);
  // Heavy enough that the parallel readers are still running when one is stopped.
  const heavy = Array.from({ length: 8 }, (_, p) => {
    const ops = ['0 0 0 rg'];
    for (let i = 0; i < 20000; i++) ops.push(`${50 + (i % 490)} ${60 + ((i * 7) % 720)} ${3 + (i % 5)} 2 re f`);
    if (p % 2) ops.push('0.85 0.15 0.1 rg 50 400 495 120 re f');
    return ops.join('\n');
  });
  const { source, file } = await upload(dir, 'heavy.pdf', pagesPdf(heavy));
  const request = requestFor();
  // This process's own page readers of this job, straight from the kernel's child list.
  const readers = async () => {
    const found = [];
    const children = (await fs.readFile(`/proc/${process.pid}/task/${process.pid}/children`, 'utf8')).trim().split(/\s+/).filter(Boolean);
    for (const pid of children) {
      try {
        const command = (await fs.readFile(`/proc/${pid}/cmdline`, 'utf8')).split('\0');
        if (command.includes('pdftoppm') && command.some(arg => arg.includes('gridgo-express-measure-'))) found.push(Number(pid));
      } catch { /* the process ended */ }
    }
    return found;
  };
  let settled = false;
  const job = measureExpressPrint(source, file, request).finally(() => { settled = true; });
  job.catch(() => {});
  let killed = null;
  while (!settled && killed == null) {
    const pids = await readers();
    if (pids.length >= 2) { killed = pids[0]; process.kill(killed, 'SIGKILL'); break; }
    await delay(1);
  }
  assert.ok(killed, 'a parallel page reader was running');
  await assert.rejects(job, error => /^colour_(render_failed|raster_invalid)$/.test(error.code));
  // The pages its sibling readers finished are not kept: a cut-short job leaves nothing.
  await assert.rejects(measureExpressPrint(null, file, request), { code: 'colour_cache_miss' });
  const retry = await measureExpressPrint(source, file, request);
  assert.deepEqual(retry.pages, await devPages(source, file, request));
  assert.deepEqual((await measureExpressPrint(null, file, request)).pages, retry.pages);
});

test('two uploads measured at once through the worker, with head starts running, each get their own exact pages', async t => {
  const dir = await workspace(t);
  const a = await upload(dir, 'a.pdf', mixedDocumentPdf(10, { salt: 'a' }));
  const b = await upload(dir, 'b.pdf', pagesPdf(NEAR_THRESHOLD_PAGES), { ownerId: 'client_b' });
  const c = await upload(dir, 'c.pdf', mixedDocumentPdf(PREWARM_SLICE_PAGES * 2 + 1, { salt: 'c' }), { ownerId: 'client_c' });
  const request = requestFor(), allBw = requestFor({ colourMode: 'all_bw' });
  const order = [];
  const note = label => value => { order.push(label); return value; };
  // A long head start is queued first; previews that arrive after it still run before its later slices.
  const headStart = prewarmExpressMeasureInWorker(c.source, c.file, request, PREWARM_SLICE_PAGES * 2 + 1).then(note('head start c'));
  const [pagesA, pagesB, pagesBw, startedA] = await Promise.all([
    measureExpressPrintInWorker(a.source, a.file, request).then(note('preview a')),
    measureExpressPrintInWorker(b.source, b.file, request).then(note('preview b')),
    measureExpressPrintInWorker(b.source, b.file, allBw).then(note('preview b all_bw')),
    prewarmExpressMeasureInWorker(a.source, a.file, request, 10),
  ]);
  assert.equal(await headStart, PREWARM_SLICE_PAGES * 2 + 1);
  assert.equal(startedA, 10);
  assert.equal(order.at(-1), 'head start c', order.join(' > '));
  assert.deepEqual(pagesA.pages, await devPages(a.source, a.file, request));
  assert.deepEqual(pagesB.pages, await devPages(b.source, b.file, request));
  assert.deepEqual(pagesBw.pages, await devPages(b.source, b.file, allBw));
  assert.ok(pagesBw.pages.every(page => page.printColour === 'bw'));
  // After its head start the long document answers without its source.
  assert.deepEqual((await measureExpressPrintInWorker(null, c.file, request)).pages, await devPages(c.source, c.file, request));
});

test('the head start is chosen like the apps choose, capped, and always lets go of the upload bytes', async t => {
  assert.equal(firstExpressPaper({ pageSize: 'A4' }), 'a4');
  assert.equal(firstExpressPaper({ pageSize: 'Letter' }), 'short');
  assert.equal(firstExpressPaper({ widthMilli: 215900, heightMilli: 330200 }), 'long');
  assert.equal(firstExpressPaper({ pageSize: 'A3', widthMilli: 297000, heightMilli: 420000 }), 'a4');
  assert.equal(firstExpressPaper(null), 'a4');
  const limits = { maxPages: 40, maxBytes: 1024 };
  const file = { purpose: 'artwork', detectedContentType: 'application/pdf', size: 500, detected: { pageCount: 5, pageSize: 'A4', widthMilli: 210000, heightMilli: 297000 } };
  assert.deepEqual(firstExpressRequest(settings, file, limits), requestFor());
  for (const other of [{ purpose: 'mockup' }, { detectedContentType: 'image/png' }, { size: 2048 }, { detected: { pageCount: 41 } },
    { detected: { pageCount: null } }, { detected: { pageCount: 1, widthMilli: 609600, heightMilli: 914400 } }]) {
    assert.equal(firstExpressRequest(settings, { ...file, ...other }, limits), null, JSON.stringify(other));
  }

  const links = [], unlinks = [];
  let release, measuredWith;
  const gate = new Promise(resolve => { release = resolve; });
  const prewarm = createExpressMeasurePrewarm({
    env: { EXPRESS_PREWARM_MAX_RUNNING: '1' },
    link: async (from, to) => { links.push([from, to]); },
    unlink: async target => { unlinks.push(target); },
    measure: async (source, target, request, pages) => { measuredWith = { source, target, request, pages }; await gate; throw Object.assign(new Error('x'), { code: 'colour_render_failed' }); },
  });
  const pending = { ...file, fileId: 'file_1', objectKey: 'artwork/file_1.pdf', ownerId: 'client_a', contentSha256: 'a'.repeat(64) };
  const first = await prewarm.start(settings, pending, '/spool/upload-1');
  assert.equal(first.started, true);
  assert.deepEqual(links, [['/spool/upload-1', '/spool/upload-1.measure']]);
  assert.equal(measuredWith.pages, 5);
  assert.deepEqual(measuredWith.request, requestFor());
  // At the cap a second upload is not queued: it simply gets no head start.
  assert.equal((await prewarm.start(settings, { ...pending, fileId: 'file_2' }, '/spool/upload-2')).started, false);
  assert.equal(links.length, 1);
  release();
  // A failed read never rejects, and the held bytes are released.
  assert.deepEqual(await first.done, { pages: 0, error: 'colour_render_failed' });
  assert.deepEqual(unlinks, ['/spool/upload-1.measure']);
  assert.equal(prewarm.running(), 0);
  // Switched off, or bytes that cannot be held: no head start, no error.
  assert.equal((await createExpressMeasurePrewarm({ env: { EXPRESS_MEASURE_PREWARM: '0' } }).start(settings, pending, '/spool/x')).started, false);
  const refused = createExpressMeasurePrewarm({ env: {}, link: async () => { throw new Error('EXDEV'); }, measure: async () => { throw new Error('unreachable'); } });
  assert.equal((await refused.start(settings, pending, '/spool/x')).started, false);
});

test('a held preview request wakes on the worker, the backstop read, a disconnect or the time limit, and frees its slot', async () => {
  let pending = true;
  const hold = createExpressPreviewHold({ env: { EXPRESS_PREVIEW_HOLD_MS: '400', EXPRESS_PREVIEW_HOLD_PROBE_MS: '50', EXPRESS_PREVIEW_HOLD_MAX: '2' }, stillPending: async () => pending });
  assert.equal(hold.holdMs, 400);
  const waiting = hold.wait(['file_a', 'file_b'], 400);
  assert.equal(hold.held(), 1);
  hold.settled('file_other');
  hold.settled('file_b');
  assert.equal(await waiting, 'settled');
  assert.equal(hold.held(), 0);

  const started = performance.now();
  assert.equal(await hold.wait(['file_a'], 120), 'timeout');
  assert.ok(performance.now() - started >= 110);

  const probed = hold.wait(['file_a'], 400);
  pending = false;
  assert.equal(await probed, 'probe');
  pending = true;

  const gone = new AbortController();
  const aborted = hold.wait(['file_a'], 400, { signal: gone.signal });
  gone.abort();
  assert.equal(await aborted, 'aborted');

  const one = hold.wait(['file_a'], 400), two = hold.wait(['file_a'], 400);
  assert.equal(hold.canHold(), false);
  hold.settled('file_a');
  assert.deepEqual(await Promise.all([one, two]), ['settled', 'settled']);
  assert.equal(hold.canHold(), true);
  assert.equal(hold.held(), 0);

  assert.equal(await hold.wait([], 400), 'timeout');
  assert.equal(createExpressPreviewHold({ env: { EXPRESS_PREVIEW_HOLD_MS: '0' } }).canHold(), false);
  assert.equal(createExpressPreviewHold({ env: {} }).holdMs, 3000);
  assert.equal(createExpressPreviewHold({ env: { EXPRESS_PREVIEW_HOLD_MS: '99999' } }).holdMs, 6000);
  const budget = hold.budget();
  assert.ok(budget.remaining() > 300 && budget.remaining() <= 400);

  // Even in an isolated process with no other ref'd handles, a held wait must
  // resolve on its timeout rather than letting the event loop exit pending.
  const { stdout } = await execFileAsync(process.execPath, ['--input-type=module', '-e', `
    import { createExpressPreviewHold } from './src/express-preview-hold.js';
    const hold = createExpressPreviewHold({ env: { EXPRESS_PREVIEW_HOLD_MS: '120', EXPRESS_PREVIEW_HOLD_PROBE_MS: '50' }, stillPending: async () => true });
    const reason = await hold.wait(['file_a'], 120);
    console.log(JSON.stringify({ reason, held: hold.held() }));
  `], { cwd: process.cwd(), timeout: 10_000 });
  assert.deepEqual(JSON.parse(stdout.trim()), { reason: 'timeout', held: 0 });
});
