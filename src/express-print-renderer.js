import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { deflate as deflateCb } from 'node:zlib';
import {
  runColourCommand as run,
  runColourStdout,
  streamPpmFrames,
  readPpm,
  readPgm,
  inspectPdfBoxes,
  estimateRasters1200Bytes,
  processPdfRasters1200,
  mapBounded,
  RENDER_CONCURRENCY,
  COLOUR_MAX_SOURCE,
} from './colour-renderer.js';
import { measurePrintedColour, printedPlacement } from './colour-pricing.js';
import { getCachedSourceRasters, setCachedSourceRasters, MAX_CACHE_BYTES } from './colour-raster-cache.js';
import { knownPageMeasures, rememberPageMeasures, measureGeometryKey } from './express-measure-cache.js';
import { selectedPageNumbers, expressDocumentTier, TABLE_PLAN_SIZES } from './express-print.js';
import { parsePaperSize } from './print-layout.js';

const deflate = promisify(deflateCb);
const MAX_RASTER = 100 * 1024 * 1024;
const MAX_PDF = 64 * 1024 * 1024;
const PRINT_DPI = 300;
const MAX_RASTER_SIDE = 10000;
const PLAN_STRIP_BYTES = 24 * 1024 * 1024;
const PLAN_STRIP_LOSSLESS_BYTES = 3 * 1024 * 1024;
const MEASURE_MAX_OUTPUT = 6 * 1024 * 1024;
const IMAGEMAGICK_POLICY = '<policymap><policy domain="delegate" rights="none" pattern="*"/><policy domain="path" rights="none" pattern="@*"/><policy domain="coder" rights="none" pattern="*"/><policy domain="coder" rights="read" pattern="{PNG,WEBP}"/><policy domain="coder" rights="read|write" pattern="{PPM,JPEG}"/></policymap>';

const fail = code => { throw Object.assign(new Error(code), { code, status: 422 }); };
const pt = milli => Number((milli * 72 / 25400).toFixed(5));
const pixelsAtDpi = (milli, dpi) => Math.ceil(milli * dpi / 25400);
// The largest Express plan sheet on each side: A0's long side, 36x42's short side.
const planSheets = TABLE_PLAN_SIZES.map(size => parsePaperSize(size));
const MAX_PLAN_SHORT_SIDE = pixelsAtDpi(Math.max(...planSheets.map(s => Math.min(s.widthMilli, s.heightMilli))), PRINT_DPI);
const MAX_PLAN_LONG_SIDE = pixelsAtDpi(Math.max(...planSheets.map(s => Math.max(s.widthMilli, s.heightMilli))), PRINT_DPI);

function validatePdfPageGeometry(widthMilli, heightMilli, request) {
  if (!(widthMilli > 0 && heightMilli > 0)) fail('colour_page_size_unknown');
  const isPlan = request.express.productType === 'plans';
  const placement = printedPlacement({ widthMilli, heightMilli }, request.paper, request.layout, request.orientation);
  const dpi = PRINT_DPI * (isPlan ? placement.scale : Math.max(1, placement.scale));
  const width = pixelsAtDpi(widthMilli, dpi);
  const height = pixelsAtDpi(heightMilli, dpi);
  let planCanvas = null;
  if (Math.max(width, height) > MAX_RASTER_SIDE || width * height * 3 + 64 > MAX_RASTER) {
    if (!isPlan) fail('colour_print_resolution_limit');
    if (Math.max(width, height) > MAX_PLAN_LONG_SIDE || Math.min(width, height) > MAX_PLAN_SHORT_SIDE) fail('colour_plan_resolution_limit');
    planCanvas = { width, height };
  }
  return { placement, dpi, width, height, planCanvas };
}

/** The raw numbers of one page: decided by its pixels, its placement on the paper and the thresholds. */
function measureRaster(raster, widthMilli, heightMilli, request) {
  return measurePrintedColour({ ...raster, widthMilli, heightMilli }, request.paper, request.layout, request.thresholds, request.orientation);
}

/** One preview page from its measured numbers and the client's colour choices. */
function pageResult(page, outputPage, widthMilli, heightMilli, measured, request, colourPages) {
  const isPlan = request.express.productType === 'plans';
  const tier = expressDocumentTier(measured.strongColourBps, request.express.lightMaxBps);
  const printColour = isPlan
    ? request.express.ink
    : request.express.colourMode === 'all_bw' || (request.express.colourMode === 'choose' && !colourPages.has(page)) || tier === 'bw'
      ? 'bw' : 'colour';
  return {
    page, widthMilli: widthMilli || null, heightMilli: heightMilli || null,
    strongColourBps: measured.strongColourBps, strongPixels: measured.strongPixels, sampledPixels: measured.sampledPixels,
    printColour, outputPage,
  };
}

function pageResultFromRaster(page, outputPage, widthMilli, heightMilli, raster, request, colourPages) {
  return pageResult(page, outputPage, widthMilli, heightMilli, measureRaster(raster, widthMilli, heightMilli, request), request, colourPages);
}

/** The printed pages of a PDF with their validated geometry, in output order. */
function documentPageSpecs(total, boxes, request) {
  const numbers = selectedPageNumbers(total, request.express.pageRange);
  const colourPages = new Set(request.express.colourMode === 'choose' && request.express.colourPages
    ? selectedPageNumbers(total, request.express.colourPages) : []);
  if ([...colourPages].some(page => !numbers.includes(page))) fail('colour_page_selection_invalid');
  const specs = numbers.map((page, idx) => {
    const box = boxes.get(page);
    if (!box) fail('colour_page_size_unknown');
    const geom = validatePdfPageGeometry(box.widthMilli, box.heightMilli, request);
    return { page, outputPage: idx + 1, widthMilli: box.widthMilli, heightMilli: box.heightMilli, ...geom };
  });
  return { numbers, colourPages, specs };
}

/**
 * Fast Stage-1 measurement for Express pricing and per-page colour badges.
 * Uses the exact same raster resolution as `renderExpressPrint` (300 DPI for
 * document pages, full resolution for images, 1200 px for oversized Plans) so
 * `strongColourBps`, `printColour` and shop prices are bit-for-bit identical,
 * while deferring zlib level-6 encoding, PDF assembly and MinIO upload to Stage 2.
 * Each page raster is measured and dropped immediately to keep memory bounded.
 */
export async function measureExpressPrint(source, file, request) {
  const pdf = file.detectedContentType === 'application/pdf';
  if (pdf) {
    const cached = getCachedSourceRasters(file);
    if (cached) {
      const numbers = selectedPageNumbers(cached.total, request.express.pageRange);
      const colourPages = new Set(request.express.colourMode === 'choose' && request.express.colourPages
        ? selectedPageNumbers(cached.total, request.express.colourPages) : []);
      if ([...colourPages].some(page => !numbers.includes(page))) fail('colour_page_selection_invalid');
      const byPage = new Map(cached.pages.map(row => [row.page, row]));
      // Only oversized Plan pages (planCanvas != null) use the 1200px raster grid.
      // Document pages must be measured at their exact 300-DPI placement raster (B1).
      const geoms = numbers.map(page => {
        const raster = byPage.get(page);
        if (!raster) fail('colour_page_size_unknown');
        return { page, raster, geom: validatePdfPageGeometry(raster.widthMilli, raster.heightMilli, request) };
      });
      if (geoms.every(entry => entry.geom.planCanvas != null)) {
        const pages = geoms.map(({ page, raster }, index) =>
          pageResultFromRaster(page, index + 1, raster.widthMilli, raster.heightMilli, raster, request, colourPages));
        return { pages };
      }
    }
  }
  // Pages already read at this placement (the upload-time head start, an
  // earlier preview, or the same bytes uploaded before) are never read again:
  // the stored numbers are the ones this exact read produced.
  const geometryKey = pdf ? measureGeometryKey(request) : null;
  if (pdf) {
    const known = knownPageMeasures(file, geometryKey);
    if (known) {
      const { colourPages, specs } = documentPageSpecs(known.total, known.boxes, request);
      if (!specs.every(spec => spec.planCanvas != null) && specs.every(spec => known.measured.has(spec.page))) {
        return {
          pages: specs.map(spec => pageResult(spec.page, spec.outputPage, spec.widthMilli, spec.heightMilli,
            known.measured.get(spec.page), request, colourPages)),
          read: 0, reused: specs.length,
        };
      }
    }
  }
  if (!source) {
    const err = Object.assign(new Error('cache_miss'), { code: 'colour_cache_miss' });
    throw err;
  }
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gridgo-express-measure-'));
  const started = Date.now();
  const checkTime = () => { if (Date.now() - started > 90000) fail('colour_render_timeout'); };
  try {
    const stat = await fs.stat(source);
    if (!stat.size || stat.size > COLOUR_MAX_SOURCE) fail('colour_source_too_large');
    const input = path.join(directory, 'input');
    await fs.link(source, input).catch(() => fs.copyFile(source, input));
    if (pdf) {
      const { total, boxes } = await inspectPdfBoxes(input, directory);
      const { numbers, colourPages, specs } = documentPageSpecs(total, boxes, request);
      if (specs.every(spec => spec.planCanvas != null)) {
        const keepRasters = numbers.length === total && estimateRasters1200Bytes(numbers, boxes) <= MAX_CACHE_BYTES;
        const { results, retained } = await processPdfRasters1200(
          input, directory, numbers, boxes, started,
          (raster, idx) => pageResultFromRaster(raster.page, idx + 1, raster.widthMilli, raster.heightMilli, raster, request, colourPages),
          { keepRasters },
        );
        if (retained) setCachedSourceRasters(file, { total, pages: retained });
        return { pages: results };
      }
      // Measure document pages on their exact 300-DPI placement raster using
      // chunked streaming pdftoppm frames: fewer spawns, parallel across workers,
      // and at most 1 raster buffer per worker (so 200-page RSS stays bounded, B1+B4).
      // Only pages not measured before at this placement are read.
      const known = knownPageMeasures(file, geometryKey);
      const measuredByPage = new Map();
      if (known && known.total === total) {
        for (const spec of specs) {
          const row = known.measured.get(spec.page);
          if (row) measuredByPage.set(spec.page, row);
        }
      }
      const todo = specs.filter(spec => !measuredByPage.has(spec.page));
      const fresh = new Map();
      if (todo.length) {
        const concurrency = todo.length > 12 ? Math.min(2, RENDER_CONCURRENCY) : RENDER_CONCURRENCY;
        const runs = [];
        for (const spec of todo) {
          const last = runs[runs.length - 1];
          if (last && !spec.planCanvas && !last[0].planCanvas
            && spec.page === last[last.length - 1].page + 1
            && spec.dpi === last[0].dpi) {
            last.push(spec);
          } else {
            runs.push([spec]);
          }
        }
        const maxChunk = todo.length > 12 ? 6 : Math.max(1, Math.min(6, Math.ceil(todo.length / concurrency)));
        const chunks = [];
        for (const runSpecs of runs) {
          for (let at = 0; at < runSpecs.length; at += maxChunk) {
            chunks.push(runSpecs.slice(at, at + maxChunk));
          }
        }
        const workerCount = Math.min(concurrency, chunks.length);
        const maxExpectedRaster = Math.min(MAX_RASTER, todo.reduce((max, s) =>
          Math.max(max, s.planCanvas ? MEASURE_MAX_OUTPUT : Math.min(MAX_RASTER, s.width * s.height * 3 + 128)), 0));
        const scratches = Array.from({ length: workerCount }, () => Buffer.allocUnsafe(maxExpectedRaster));
        await mapBounded(chunks, concurrency, async (chunkSpecs, _idx, workerId) => {
          checkTime();
          const first = chunkSpecs[0], last = chunkSpecs[chunkSpecs.length - 1];
          if (first.planCanvas) {
            const ppm = await runColourStdout('pdftoppm',
              ['-f', String(first.page), '-l', String(first.page), '-singlefile', '-cropbox', '-scale-to', '1200', input],
              directory, { maxOutput: MEASURE_MAX_OUTPUT, scratch: scratches[workerId] });
            const raster = readPpm(ppm, 1200);
            fresh.set(first.page, measureRaster(raster, first.widthMilli, first.heightMilli, request));
            return;
          }
          await streamPpmFrames(
            'pdftoppm',
            ['-f', String(first.page), '-l', String(last.page), '-cropbox', '-r', String(first.dpi), input],
            directory,
            {
              expectedCount: chunkSpecs.length,
              maxDimension: MAX_RASTER_SIDE,
              maxFrameBytes: MAX_RASTER,
              scratch: scratches[workerId],
              onFrame: (frameIdx, raster) => {
                const spec = chunkSpecs[frameIdx];
                fresh.set(spec.page, measureRaster(raster, spec.widthMilli, spec.heightMilli, request));
              },
            },
          );
        });
        // Remember only after every read of this job succeeded: a failed or
        // cut-short job leaves nothing behind.
        rememberPageMeasures(file, { total, boxes }, geometryKey, fresh);
      }
      return {
        pages: specs.map(spec => pageResult(spec.page, spec.outputPage, spec.widthMilli, spec.heightMilli,
          measuredByPage.get(spec.page) || fresh.get(spec.page), request, colourPages)),
        read: todo.length, reused: specs.length - todo.length,
      };
    }
    const coder = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp' }[file.detectedContentType];
    if (!coder) fail('colour_file_unsupported');
    await fs.writeFile(path.join(directory, 'policy.xml'), IMAGEMAGICK_POLICY, { mode: 0o600 });
    const output = path.join(directory, 'page.ppm');
    await run('convert', ['-limit', 'memory', '128MiB', '-limit', 'map', '128MiB', '-limit', 'disk', '0', '-limit', 'thread', '1', `${coder}:${input}[0]`, '-auto-orient', '-background', 'white', '-alpha', 'remove', '-alpha', 'off', '-depth', '8', `ppm:${output}`], directory, { maxOutput: MAX_RASTER });
    const outStat = await fs.stat(output);
    if (outStat.size > MAX_RASTER) fail('colour_raster_invalid');
    const raster = readPpm(await fs.readFile(output), MAX_RASTER_SIDE);
    let widthMilli = file.detected?.widthMilli, heightMilli = file.detected?.heightMilli;
    if (widthMilli && heightMilli && (raster.width > raster.height) !== (widthMilli > heightMilli)) [widthMilli, heightMilli] = [heightMilli, widthMilli];
    const colourPages = new Set(request.express.colourMode === 'choose' && request.express.colourPages
      ? selectedPageNumbers(1, request.express.colourPages) : []);
    return { pages: [pageResultFromRaster(1, 1, widthMilli, heightMilli, raster, request, colourPages)] };
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

/** Fixed PDF objects only: uploaded bytes are decoded to RGB/Gray, never copied as PDF code.
 * PDF rasterization preserves 300 dpi at final placement. Large plans use bounded strips. */
export async function renderExpressPrint(source, file, request, { measuredPages = null } = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'gridgo-express-print-'));
  const started = Date.now();
  const checkTime = () => { if (Date.now() - started > 90000) fail('colour_render_timeout'); };
  try {
    const stat = await fs.stat(source);
    if (!stat.size || stat.size > COLOUR_MAX_SOURCE) fail('colour_source_too_large');
    const input = path.join(directory, 'input');
    await fs.link(source, input).catch(() => fs.copyFile(source, input));
    const pdf = file.detectedContentType === 'application/pdf';
    let total = 1, boxes = null;
    if (pdf) {
      ({ total, boxes } = await inspectPdfBoxes(input, directory));
    } else {
      const coder = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp' }[file.detectedContentType];
      if (!coder) fail('colour_file_unsupported');
      await fs.writeFile(path.join(directory, 'policy.xml'), IMAGEMAGICK_POLICY, { mode: 0o600 });
    }
    const numbers = selectedPageNumbers(total, request.express.pageRange);
    const colourPages = new Set(request.express.colourMode === 'choose' && request.express.colourPages
      ? selectedPageNumbers(total, request.express.colourPages) : []);
    if ([...colourPages].some(page => !numbers.includes(page))) fail('colour_page_selection_invalid');
    const isPlan = request.express.productType === 'plans';
    const preMeasuredByPage = Array.isArray(measuredPages) ? new Map(measuredPages.map(p => [p.page, p])) : null;

    // Validate all page boxes and geometries before spawning parallel workers.
    const specs = numbers.map((page, idx) => {
      if (!pdf) return { page, outputPage: idx + 1 };
      const box = boxes.get(page);
      if (!box) fail('colour_page_size_unknown');
      const geom = validatePdfPageGeometry(box.widthMilli, box.heightMilli, request);
      return { page, outputPage: idx + 1, widthMilli: box.widthMilli, heightMilli: box.heightMilli, ...geom };
    });

    // Write policy.xml lazily if any plan strip needs JPEG fallback via convert.
    let policyReady = !pdf;
    const ensurePolicy = async () => {
      if (policyReady) return;
      policyReady = true;
      await fs.writeFile(path.join(directory, 'policy.xml'), IMAGEMAGICK_POLICY, { mode: 0o600 });
    };

    const docConcurrency = specs.length > 12 ? Math.min(2, RENDER_CONCURRENCY) : Math.min(3, RENDER_CONCURRENCY);
    const hasPlans = specs.some(s => s.planCanvas);
    const docWorkerCount = pdf && !hasPlans ? Math.min(docConcurrency, specs.length) : 0;
    const maxDocRaster = docWorkerCount ? Math.min(MAX_RASTER, specs.reduce((max, s) => Math.max(max, Math.min(MAX_RASTER, s.width * s.height * 3 + 128)), 0)) : 0;
    const docScratches = docWorkerCount ? Array.from({ length: docWorkerCount }, () => Buffer.allocUnsafe(maxDocRaster)) : null;
    let encodedTotalBytes = 0;
    let aborted = false;
    const trackEncodedBytes = encoded => {
      encodedTotalBytes += (encoded.compressed?.length || 0) + (encoded.mask?.length || 0);
      if (encodedTotalBytes > MAX_PDF) {
        aborted = true;
        fail('colour_output_too_large');
      }
    };

    const pageWork = await mapBounded(specs, pdf && !hasPlans ? docConcurrency : 1, async (spec, _idx, workerId) => {
      if (aborted) fail('colour_output_too_large');
      checkTime();
      const { page, outputPage } = spec;
      const pre = preMeasuredByPage?.get(page) || null;
      let widthMilli = spec.widthMilli, heightMilli = spec.heightMilli;
      let measured, printColour, geometry, imageSpecs;

      if (pdf && spec.planCanvas) {
        const { width, height } = spec.planCanvas;
        const planPrintColour = pre ? pre.printColour : request.express.ink;
        const measureTask = pre ? Promise.resolve(pre) : (async () => {
          const cached = getCachedSourceRasters(file);
          const cachedPage = cached?.pages.find(row => row.page === page);
          const raster = cachedPage || readPpm(await runColourStdout('pdftoppm',
            ['-f', String(page), '-l', String(page), '-singlefile', '-cropbox', '-scale-to', '1200', input],
            directory, { maxOutput: MAX_RASTER }), MAX_RASTER_SIDE);
          return measurePrintedColour({ ...raster, widthMilli, heightMilli }, request.paper, request.layout, request.thresholds, request.orientation);
        })();

        const landscape = width > height, long = Math.max(width, height), short = Math.min(width, height);
        const span = Math.min(MAX_RASTER_SIDE, Math.floor((PLAN_STRIP_BYTES - 64) / (short * 3)));
        const strips = [];
        for (let at = 0; at < long; at += span) {
          const length = Math.min(span, long - at);
          strips.push({
            index: strips.length,
            x: landscape ? at : 0,
            y: landscape ? 0 : at,
            w: landscape ? length : width,
            h: landscape ? height : length,
          });
        }
        const grayDirect = planPrintColour === 'bw';
        const stripMaxDim = Math.max(MAX_RASTER_SIDE, MAX_PLAN_SHORT_SIDE);
        const stripMaxBytes = grayDirect ? Math.ceil(PLAN_STRIP_BYTES / 3) + 64 : PLAN_STRIP_BYTES;

        const [measuredResult, encodedStrips] = await Promise.all([
          measureTask,
          mapBounded(strips, RENDER_CONCURRENCY, async s => {
            checkTime();
            const args = ['-f', String(page), '-l', String(page), '-singlefile', '-cropbox',
              ...(grayDirect ? ['-gray'] : []),
              '-scale-dimension-before-rotation', '-scale-to-x', String(width), '-scale-to-y', String(height),
              '-x', String(s.x), '-y', String(s.y), '-W', String(s.w), '-H', String(s.h), input];
            const raw = await runColourStdout('pdftoppm', args, directory, { maxOutput: stripMaxBytes });
            const strip = grayDirect ? readPgm(raw, stripMaxDim) : readPpm(raw, stripMaxDim);
            if (strip.width !== s.w || strip.height !== s.h) fail('colour_raster_invalid');
            const encoded = await encodePlanStrip(strip, planPrintColour, grayDirect, directory, `strip_${page}_${s.index}`, ensurePolicy);
            trackEncodedBytes(encoded);
            return { ...s, encoded };
          }),
        ]);
        measured = pre
          ? { strongColourBps: pre.strongColourBps, strongPixels: pre.strongPixels, sampledPixels: pre.sampledPixels }
          : measuredResult;
        printColour = planPrintColour;
        geometry = spec.placement;
        imageSpecs = { kind: 'strips', width, height, strips: encodedStrips };
      } else {
        let raster;
        if (pdf) {
          const ppm = await runColourStdout('pdftoppm',
            ['-f', String(page), '-l', String(page), '-singlefile', '-cropbox', '-r', String(spec.dpi), input],
            directory, { maxOutput: MAX_RASTER, scratch: docScratches ? docScratches[workerId] : null });
          raster = readPpm(ppm, MAX_RASTER_SIDE);
        } else {
          const coder = { 'image/png': 'png', 'image/jpeg': 'jpeg', 'image/webp': 'webp' }[file.detectedContentType];
          const output = path.join(directory, `page_${page}.ppm`);
          await run('convert', ['-limit', 'memory', '128MiB', '-limit', 'map', '128MiB', '-limit', 'disk', '0', '-limit', 'thread', '1',
            `${coder}:${input}[0]`, '-auto-orient', '-background', 'white', '-alpha', 'remove', '-alpha', 'off', '-depth', '8', `ppm:${output}`], directory, { maxOutput: MAX_RASTER });
          const outStat = await fs.stat(output);
          if (outStat.size > MAX_RASTER) fail('colour_raster_invalid');
          raster = readPpm(await fs.readFile(output), MAX_RASTER_SIDE);
          await fs.unlink(output).catch(() => {});
          widthMilli = file.detected?.widthMilli;
          heightMilli = file.detected?.heightMilli;
          if (widthMilli && heightMilli && (raster.width > raster.height) !== (widthMilli > heightMilli)) {
            [widthMilli, heightMilli] = [heightMilli, widthMilli];
          }
        }
        const sourcePage = { ...raster, widthMilli, heightMilli };
        geometry = printedPlacement(sourcePage, request.paper, request.layout, request.orientation);
        if (pre) {
          measured = { strongColourBps: pre.strongColourBps, strongPixels: pre.strongPixels, sampledPixels: pre.sampledPixels };
          printColour = pre.printColour;
        } else {
          measured = measurePrintedColour(sourcePage, request.paper, request.layout, request.thresholds, request.orientation);
          const tier = expressDocumentTier(measured.strongColourBps, request.express.lightMaxBps);
          printColour = isPlan
            ? request.express.ink
            : request.express.colourMode === 'all_bw' || (request.express.colourMode === 'choose' && !colourPages.has(page)) || tier === 'bw'
              ? 'bw' : 'colour';
        }
        // Keep default zlib level 6 for document pages so output sizes match dev (B3).
        const encoded = await encodePrintImage(raster, printColour, { level: 6 });
        trackEncodedBytes(encoded);
        imageSpecs = { kind: 'single', encoded };
      }

      return {
        page, outputPage,
        widthMilli: widthMilli || null,
        heightMilli: heightMilli || null,
        measured, printColour, geometry, imageSpecs,
      };
    });

    const objects = [null, null], pageIds = [], pages = [];
    let outputBytes = 0;
    const add = value => {
      const bytes = Buffer.isBuffer(value) ? value : Buffer.from(value);
      outputBytes += bytes.length;
      if (outputBytes > MAX_PDF) fail('colour_output_too_large');
      objects.push(bytes);
      return objects.length;
    };

    for (const item of pageWork) {
      const { sourceW, sourceH, targetW, targetH, scale, offsetX, offsetY } = item.geometry;
      // Physical blue paper is simulated by the viewer, never painted as background ink.
      const background = request.express.paperColour === 'blue' ? '' : `1 1 1 rg 0 0 ${pt(targetW)} ${pt(targetH)} re f\n`;
      const pageWidth = pt(sourceW * scale), pageHeight = pt(sourceH * scale);
      const images = [], draw = [];
      let scaleX = pageWidth, scaleY = pageHeight;
      if (item.imageSpecs.kind === 'strips') {
        const { width, height, strips } = item.imageSpecs;
        scaleX = Number((pageWidth / width).toFixed(10));
        scaleY = Number((pageHeight / height).toFixed(10));
        for (const s of strips) {
          const name = `Im${images.length}`;
          const imageId = addEncodedImage(add, s.encoded);
          images.push(`/${name} ${imageId} 0 R`);
          draw.push(`q ${s.w} 0 0 ${s.h} ${s.x} ${height - s.y - s.h} cm /${name} Do Q`);
        }
      } else {
        images.push(`/Im ${addEncodedImage(add, item.imageSpecs.encoded)} 0 R`);
        draw.push('/Im Do');
      }
      const commands = `q\n${background}0 0 ${pt(targetW)} ${pt(targetH)} re W n\n${scaleX} 0 0 ${scaleY} ${pt(offsetX)} ${pt(targetH - offsetY - sourceH * scale)} cm\n${draw.join('\n')}\nQ\n`;
      const contentId = add(`<< /Length ${Buffer.byteLength(commands)} >>\nstream\n${commands}endstream`);
      pageIds.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${pt(targetW)} ${pt(targetH)}] /Resources << /XObject << ${images.join(' ')} >> >> /Contents ${contentId} 0 R >>`));
      pages.push({ page: item.page, widthMilli: item.widthMilli, heightMilli: item.heightMilli, ...item.measured, printColour: item.printColour, outputPage: item.outputPage });
    }

    objects[0] = Buffer.from('<< /Type /Catalog /Pages 2 0 R >>');
    objects[1] = Buffer.from(`<< /Type /Pages /Kids [${pageIds.map(id => `${id} 0 R`).join(' ')}] /Count ${pageIds.length} >>`);
    const chunks = [Buffer.from('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n', 'latin1')], offsets = [0];
    let length = chunks[0].length;
    for (let i = 0; i < objects.length; i++) {
      offsets.push(length);
      const header = Buffer.from(`${i + 1} 0 obj\n`), footer = Buffer.from('\nendobj\n');
      chunks.push(header, objects[i], footer);
      length += header.length + objects[i].length + footer.length;
    }
    const xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`;
    const size = length + Buffer.byteLength(xref);
    if (size > MAX_PDF) fail('colour_output_too_large');
    // Allocate a dedicated backing buffer for transfer out of the renderer thread.
    const bytes = Buffer.allocUnsafeSlow(size);
    let offset = 0;
    for (const chunk of chunks) offset += chunk.copy(bytes, offset);
    bytes.write(xref, offset);
    return { pages, bytes };
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}

async function encodePlanStrip(strip, printColour, grayDirect, directory, tag, ensurePolicy) {
  if (printColour === 'blue') return encodePrintImage(strip, printColour, { level: 1 });
  try {
    if (grayDirect) {
      const compressed = await deflate(strip.pixels, { level: 1, maxOutputLength: PLAN_STRIP_LOSSLESS_BYTES });
      return { width: strip.width, height: strip.height, compressed, space: '/DeviceGray', filter: 'FlateDecode', mask: null };
    }
    return await encodePrintImage(strip, printColour, { level: 1, maxOutputLength: PLAN_STRIP_LOSSLESS_BYTES });
  } catch (error) {
    if (error.code !== 'ERR_BUFFER_TOO_LARGE') throw error;
  }
  // High-entropy whiteprint strips can exceed the PDF byte cap when stored losslessly.
  // Encode the generated pixels at the same dimensions with full chroma resolution.
  await ensurePolicy();
  const gray = printColour === 'bw';
  const srcFile = path.join(directory, `${tag}.${grayDirect ? 'pgm' : 'ppm'}`);
  const jpg = path.join(directory, `${tag}.jpg`);
  const header = Buffer.from(`${grayDirect ? 'P5' : 'P6'}\n${strip.width} ${strip.height}\n255\n`);
  await fs.writeFile(srcFile, Buffer.concat([header, strip.pixels]));
  const colourOptions = gray ? ['-grayscale', 'Rec601Luma', '-type', 'Grayscale'] : ['-type', 'TrueColor'];
  // ImageMagick Q16-HDRI can expand a 24-48 MiB RGB strip to a large pixel cache.
  await run('convert', ['-limit', 'memory', '256MiB', '-limit', 'map', '128MiB', '-limit', 'disk', '0', '-limit', 'thread', '1',
    `ppm:${srcFile}`, ...colourOptions, '-sampling-factor', '4:4:4', '-quality', '94', `jpeg:${jpg}`], directory, { maxOutput: MAX_PDF });
  const compressed = await fs.readFile(jpg);
  await Promise.all([fs.unlink(jpg).catch(() => {}), fs.unlink(srcFile).catch(() => {})]);
  return { width: strip.width, height: strip.height, compressed, space: gray ? '/DeviceGray' : '/DeviceRGB', filter: 'DCTDecode', mask: null };
}

function addImageStream(add, { width, height }, compressed, space, { filter = 'FlateDecode', maskId } = {}) {
  return add(Buffer.concat([
    Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${width} /Height ${height} /ColorSpace ${space} /BitsPerComponent 8 ${maskId ? `/SMask ${maskId} 0 R ` : ''}/Filter /${filter} /Length ${compressed.length} >>\nstream\n`),
    compressed, Buffer.from('\nendstream'),
  ]));
}

function addEncodedImage(add, encoded) {
  const maskId = encoded.mask ? addImageStream(add, encoded, encoded.mask, '/DeviceGray') : null;
  return addImageStream(add, encoded, encoded.compressed, encoded.space, { filter: encoded.filter, maskId });
}

async function encodePrintImage(raster, printColour, compression) {
  const { width, height } = raster;
  const blue = printColour === 'blue', gray = printColour === 'bw', count = width * height;
  const src = raster.pixels;
  let pixels = src, alpha = null;
  if (gray) {
    pixels = Buffer.allocUnsafe(count);
    for (let i = 0, s = 0; i < count; i++, s += 3) {
      pixels[i] = ((299 * src[s] + 587 * src[s + 1] + 114 * src[s + 2] + 500) / 1000) | 0;
    }
  } else if (blue) {
    pixels = Buffer.alloc(count);
    alpha = Buffer.allocUnsafe(count);
    for (let i = 0, s = 0; i < count; i++, s += 3) {
      alpha[i] = 255 - (((299 * src[s] + 587 * src[s + 1] + 114 * src[s + 2] + 500) / 1000) | 0);
    }
  }
  const space = blue ? '[/Indexed /DeviceRGB 0 <144187>]' : `/${gray ? 'DeviceGray' : 'DeviceRGB'}`;
  const [compressed, mask] = await Promise.all([
    deflate(pixels, compression),
    alpha ? deflate(alpha, compression) : Promise.resolve(null),
  ]);
  return { width, height, compressed, space, filter: 'FlateDecode', mask };
}
