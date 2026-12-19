import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { measurePrintedColour } from './colour-pricing.js';
import { getCachedSourceRasters, setCachedSourceRasters, MAX_CACHE_BYTES } from './colour-raster-cache.js';

export const COLOUR_MAX_SOURCE = 64*1024*1024;
export const COLOUR_MAX_PAGES = 200;
const MAX_OUTPUT = 6*1024*1024;
export const RENDER_CONCURRENCY = Math.min(4, Math.max(1, typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length));
const failure = code => Object.assign(new Error(code),{code,status:422});

export function runColourCommand(command,args,directory,{capture=false,timeout=25000,maxOutput=MAX_OUTPUT}={}) {
  return new Promise((resolve,reject) => {
    const child = spawn('prlimit',['--as=1073741824','--cpu=20',`--fsize=${maxOutput}`,'--nofile=128','--',command,...args],{
      cwd:directory,detached:true,stdio:['ignore',capture?'pipe':'ignore','ignore'],
      env:{PATH:'/usr/local/bin:/usr/bin:/bin',HOME:directory,TMPDIR:directory,LANG:'C.UTF-8',MAGICK_CONFIGURE_PATH:directory},
    });
    let output = '', timedOut = false;
    const kill = () => { try {process.kill(-child.pid,'SIGKILL');} catch {} };
    child.stdout?.on('data',chunk => {output += chunk.toString(); if (output.length > 256000) kill();});
    const timer = setTimeout(() => {timedOut = true; kill();},timeout);
    child.once('error',() => {clearTimeout(timer);reject(failure('colour_renderer_unavailable'));});
    child.once('close',code => {clearTimeout(timer); if (timedOut || code !== 0) reject(failure(timedOut?'colour_render_timeout':'colour_render_failed')); else resolve(output);});
  });
}

export function runColourStdout(command,args,directory,{timeout=25000,maxOutput=MAX_OUTPUT,scratch=null}={}) {
  return new Promise((resolve,reject) => {
    const child = spawn('prlimit',['--as=1073741824','--cpu=20','--nofile=128','--',command,...args],{
      cwd:directory,detached:true,stdio:['ignore','pipe','ignore'],
      env:{PATH:'/usr/local/bin:/usr/bin:/bin',HOME:directory,TMPDIR:directory,LANG:'C.UTF-8',MAGICK_CONFIGURE_PATH:directory},
    });
    let chunks = scratch ? null : [];
    let total = 0, timedOut = false, overflow = false;
    const kill = () => { try {process.kill(-child.pid,'SIGKILL');} catch {} };
    child.stdout.on('data',chunk => {
      if (total + chunk.length > maxOutput) { overflow = true; kill(); return; }
      if (chunks === null) {
        if (total + chunk.length <= scratch.length) {
          chunk.copy(scratch, total);
          total += chunk.length;
          return;
        }
        chunks = [Buffer.from(scratch.subarray(0, total)), chunk];
        total += chunk.length;
        return;
      }
      total += chunk.length;
      chunks.push(chunk);
    });
    const timer = setTimeout(() => {timedOut = true; kill();},timeout);
    child.once('error',() => {clearTimeout(timer);reject(failure('colour_renderer_unavailable'));});
    child.once('close',code => {
      clearTimeout(timer);
      if (timedOut) reject(failure('colour_render_timeout'));
      else if (overflow) reject(failure('colour_raster_invalid'));
      else if (code !== 0) reject(failure('colour_render_failed'));
      else resolve(chunks === null ? scratch.subarray(0, total) : Buffer.concat(chunks, total));
    });
  });
}

function createPpmFrameParser({ expectedCount, maxDimension = 1200, maxFrameBytes = MAX_OUTPUT, scratch = null, onFrame }) {
  let invalid = false, frameCount = 0;
  // Header state machine: reads "P6 <width> <height> 255<ws>" without allocating per frame.
  let mode = 'header';
  let headerTokens = [], tokenBuf = '', inComment = false, waitingLf = false;
  let width = 0, height = 0, frameBytes = 0, pixelOffset = 0;
  let frameBuf = scratch;

  function feed(chunk, length = chunk.length) {
    if (invalid) return false;
    let i = 0;
    while (i < length) {
      if (mode === 'header') {
        const byte = chunk[i++];
        if (waitingLf) {
          waitingLf = false;
          if (byte === 10) { mode = 'pixels'; continue; }
          // Previous byte was CR not followed by LF: this byte is pixel 0!
          i--;
          mode = 'pixels';
          continue;
        }
        if (inComment) {
          if (byte === 10) inComment = false;
          continue;
        }
        if (byte === 35 && tokenBuf === '') {
          inComment = true;
          continue;
        }
        if (byte === 9 || byte === 10 || byte === 13 || byte === 32) {
          if (tokenBuf.length > 0) {
            headerTokens.push(tokenBuf);
            tokenBuf = '';
            if (headerTokens.length === 4) {
              const [magic, wStr, hStr, maxStr] = headerTokens;
              headerTokens = [];
              width = Number(wStr);
              height = Number(hStr);
              const max = Number(maxStr);
              if (magic !== 'P6' || !Number.isInteger(width) || !Number.isInteger(height)
                || width < 1 || height < 1 || width > maxDimension || height > maxDimension || max !== 255) {
                invalid = true;
                return false;
              }
              frameBytes = width * height * 3;
              if (frameBytes > maxFrameBytes || frameCount >= expectedCount) {
                invalid = true;
                return false;
              }
              if (!frameBuf || frameBuf.length < frameBytes) frameBuf = Buffer.allocUnsafe(frameBytes);
              pixelOffset = 0;
              if (byte === 13) waitingLf = true;
              else mode = 'pixels';
            }
          }
        } else {
          if (tokenBuf.length >= 32) { invalid = true; return false; }
          tokenBuf += String.fromCharCode(byte);
        }
      } else {
        const need = frameBytes - pixelOffset;
        const avail = length - i;
        const take = avail < need ? avail : need;
        chunk.copy(frameBuf, pixelOffset, i, i + take);
        pixelOffset += take;
        i += take;
        if (pixelOffset === frameBytes) {
          try {
            onFrame(frameCount++, { width, height, pixels: frameBuf.subarray(0, frameBytes) });
          } catch {
            invalid = true;
            return false;
          }
          mode = 'header';
          pixelOffset = 0;
        }
      }
    }
    return true;
  }

  function complete() {
    return !invalid && frameCount === expectedCount && mode === 'header' && tokenBuf.length === 0 && headerTokens.length === 0;
  }

  return { feed, complete, isInvalid: () => invalid };
}

export async function streamPpmFrames(command, args, directory, {
  expectedCount, maxDimension = 1200, maxFrameBytes = MAX_OUTPUT, timeout = 25000, scratch = null, tempFile = null, readBuf = null, onFrame,
}) {
  const parser = createPpmFrameParser({ expectedCount, maxDimension, maxFrameBytes, scratch, onFrame });
  if (tempFile) {
    // File-backed streaming avoids hundreds of megabytes of unpooled pipe
    // ArrayBuffer churn on 200-page PDFs by reading through one reused buffer.
    const maxFileBytes = (maxFrameBytes + 128) * expectedCount;
    const fh = await fs.open(tempFile, 'w+', 0o600);
    try {
      await new Promise((resolve, reject) => {
        const child = spawn('prlimit', ['--as=1073741824', '--cpu=20', `--fsize=${maxFileBytes}`, '--nofile=128', '--', command, ...args], {
          cwd: directory, detached: true, stdio: ['ignore', fh.fd, 'ignore'],
          env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: directory, TMPDIR: directory, LANG: 'C.UTF-8', MAGICK_CONFIGURE_PATH: directory },
        });
        let timedOut = false;
        const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
        const timer = setTimeout(() => { timedOut = true; kill(); }, timeout);
        child.once('error', () => { clearTimeout(timer); reject(failure('colour_renderer_unavailable')); });
        child.once('close', code => {
          clearTimeout(timer);
          if (timedOut) reject(failure('colour_render_timeout'));
          else if (code !== 0) reject(failure('colour_render_failed'));
          else resolve();
        });
      });
      const buf = readBuf || Buffer.allocUnsafe(256 * 1024);
      let pos = 0;
      while (true) {
        const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
        if (!bytesRead) break;
        pos += bytesRead;
        if (!parser.feed(buf, bytesRead)) throw failure('colour_raster_invalid');
      }
      if (!parser.complete()) throw failure('colour_raster_invalid');
    } finally {
      await fh.close().catch(() => {});
      await fs.unlink(tempFile).catch(() => {});
    }
    return;
  }
  return new Promise((resolve, reject) => {
    const child = spawn('prlimit', ['--as=1073741824', '--cpu=20', '--nofile=128', '--', command, ...args], {
      cwd: directory, detached: true, stdio: ['ignore', 'pipe', 'ignore'],
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: directory, TMPDIR: directory, LANG: 'C.UTF-8', MAGICK_CONFIGURE_PATH: directory },
    });
    let timedOut = false, invalid = false;
    const kill = () => { try { process.kill(-child.pid, 'SIGKILL'); } catch {} };
    const abortInvalid = () => { if (!invalid) { invalid = true; kill(); } };

    child.stdout.on('data', chunk => {
      if (invalid || timedOut) return;
      if (!parser.feed(chunk, chunk.length)) abortInvalid();
    });

    const timer = setTimeout(() => { timedOut = true; kill(); }, timeout);
    child.once('error', () => { clearTimeout(timer); reject(failure('colour_renderer_unavailable')); });
    child.once('close', code => {
      clearTimeout(timer);
      if (timedOut) reject(failure('colour_render_timeout'));
      else if (invalid || parser.isInvalid()) reject(failure('colour_raster_invalid'));
      else if (code !== 0) reject(failure('colour_render_failed'));
      else if (!parser.complete()) reject(failure('colour_raster_invalid'));
      else resolve();
    });
  });
}

function parseNetpbmAt(bytes, offset, expectedMagic, channels, maxDimension) {
  let at = offset;
  function token() {
    while (at < bytes.length) {
      if (bytes[at] === 35) {while (at < bytes.length && bytes[at] !== 10) at++;}
      else if ([9,10,13,32].includes(bytes[at])) at++;
      else break;
    }
    const start = at;
    while (at < bytes.length && ![9,10,13,32].includes(bytes[at])) at++;
    return bytes.toString('ascii',start,at);
  }
  if (token() !== expectedMagic) throw failure('colour_raster_invalid');
  const width = Number(token()), height = Number(token()), max = Number(token());
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > maxDimension || height > maxDimension || max !== 255) throw failure('colour_raster_invalid');
  if (at >= bytes.length) throw failure('colour_raster_invalid');
  if (bytes[at] === 13 && bytes[at+1] === 10) at += 2; else at++;
  const byteLength = width * height * channels;
  if (at + byteLength > bytes.length) throw failure('colour_raster_invalid');
  const pixels = bytes.subarray(at, at + byteLength);
  return { width, height, pixels, nextOffset: at + byteLength };
}

function parseNetpbm(bytes, expectedMagic, channels, maxDimension) {
  const frame = parseNetpbmAt(bytes, 0, expectedMagic, channels, maxDimension);
  if (frame.nextOffset !== bytes.length) throw failure('colour_raster_invalid');
  return { width: frame.width, height: frame.height, pixels: frame.pixels };
}

export function readPpm(bytes, maxDimension = 1200) {
  return parseNetpbm(bytes, 'P6', 3, maxDimension);
}

export function readPpmSequence(bytes, expectedCount, maxDimension = 1200) {
  const frames = new Array(expectedCount);
  let at = 0;
  for (let i = 0; i < expectedCount; i++) {
    const frame = parseNetpbmAt(bytes, at, 'P6', 3, maxDimension);
    frames[i] = { width: frame.width, height: frame.height, pixels: frame.pixels };
    at = frame.nextOffset;
  }
  if (at !== bytes.length) throw failure('colour_raster_invalid');
  return frames;
}

export function readPgm(bytes, maxDimension = 1200) {
  return parseNetpbm(bytes, 'P5', 1, maxDimension);
}

export function splitContiguousPageChunks(pageNumbers, maxChunkPages = 8, minChunkPages = 6) {
  if (!pageNumbers.length) return [];
  const runs = [];
  let start = pageNumbers[0], end = pageNumbers[0];
  for (let i = 1; i < pageNumbers.length; i++) {
    const page = pageNumbers[i];
    if (page === end + 1) end = page;
    else { runs.push([start, end]); start = end = page; }
  }
  runs.push([start, end]);
  const chunkSize = Math.min(maxChunkPages, Math.max(minChunkPages, Math.ceil(pageNumbers.length / RENDER_CONCURRENCY)));
  const chunks = [];
  for (const [from, to] of runs) {
    for (let at = from; at <= to; at += chunkSize) {
      chunks.push([at, Math.min(to, at + chunkSize - 1)]);
    }
  }
  return chunks;
}

export function estimateRasters1200Bytes(pageNumbers, boxes) {
  let total = 0;
  for (const page of pageNumbers) {
    const box = boxes.get(page);
    if (!box || !(box.widthMilli > 0 && box.heightMilli > 0)) return Infinity;
    const scale = 1200 / Math.max(box.widthMilli, box.heightMilli);
    const w = Math.max(1, Math.ceil(box.widthMilli * scale));
    const h = Math.max(1, Math.ceil(box.heightMilli * scale));
    total += w * h * 3;
  }
  return total;
}

/**
 * Render PDF pages at 1200px in bounded contiguous chunks, invoking `onPage`
 * immediately per chunk and discarding rasters right away unless `keepRasters`
 * is true (only when total estimated bytes fit within MAX_CACHE_BYTES).
 */
export async function processPdfRasters1200(input, directory, pageNumbers, boxes, started, onPage, { keepRasters = false } = {}) {
  const largeDoc = pageNumbers.length > 24;
  const chunks = largeDoc
    ? splitContiguousPageChunks(pageNumbers, 6, 4)
    : splitContiguousPageChunks(pageNumbers, 8, 6);
  const concurrency = largeDoc ? Math.min(2, RENDER_CONCURRENCY) : RENDER_CONCURRENCY;
  const pageIndexByNumber = new Map(pageNumbers.map((page, index) => [page, index]));
  const results = new Array(pageNumbers.length);
  const retained = keepRasters ? new Array(pageNumbers.length) : null;
  // When rasters are not retained, stream frame-by-frame into one 6 MiB scratch
  // buffer + one 256 KiB file read buffer per worker so peak memory stays
  // tightly bounded even on 200-page PDFs (B4) across Node 22 and 24.
  const workerCount = Math.min(concurrency, chunks.length);
  const scratches = !keepRasters ? Array.from({ length: workerCount }, () => Buffer.allocUnsafe(MAX_OUTPUT)) : null;
  const readBufs = !keepRasters ? Array.from({ length: workerCount }, () => Buffer.allocUnsafe(256 * 1024)) : null;
  await mapBounded(chunks, concurrency, async ([from, to], _idx, workerId) => {
    if (Date.now() - started > 90000) throw failure('colour_render_timeout');
    const count = to - from + 1;
    if (!keepRasters) {
      await streamPpmFrames(
        'pdftoppm',
        ['-f', String(from), '-l', String(to), '-cropbox', '-scale-to', '1200', input],
        directory,
        {
          expectedCount: count,
          maxDimension: 1200,
          maxFrameBytes: MAX_OUTPUT,
          scratch: scratches[workerId],
          tempFile: path.join(directory, `chunk-1200-${workerId}.ppm`),
          readBuf: readBufs[workerId],
          onFrame: (i, frame) => {
            const page = from + i;
            const idx = pageIndexByNumber.get(page);
            const { widthMilli, heightMilli } = boxes.get(page);
            results[idx] = onPage({ page, widthMilli, heightMilli, ...frame }, idx);
          },
        },
      );
      return;
    }
    const ppmBytes = await runColourStdout(
      'pdftoppm',
      ['-f', String(from), '-l', String(to), '-cropbox', '-scale-to', '1200', input],
      directory,
      { maxOutput: MAX_OUTPUT * count },
    );
    const frames = readPpmSequence(ppmBytes, count, 1200);
    for (let i = 0; i < frames.length; i++) {
      const page = from + i;
      const idx = pageIndexByNumber.get(page);
      const { widthMilli, heightMilli } = boxes.get(page);
      const raster = { page, widthMilli, heightMilli, ...frames[i] };
      results[idx] = onPage(raster, idx);
      retained[idx] = raster;
    }
  });
  return { results, retained };
}

export async function inspectPdfBoxes(input, directory) {
  const info = await runColourCommand('pdfinfo', ['-f', '1', '-l', String(COLOUR_MAX_PAGES), '-box', input], directory, { capture: true });
  const total = Number(/^Pages:\s+(\d+)/m.exec(info)?.[1]);
  if (!Number.isSafeInteger(total) || total < 1 || total > COLOUR_MAX_PAGES) throw failure('colour_page_limit');
  if (/^Encrypted:\s+yes/m.test(info)) throw failure('colour_protected_document');
  const boxes = new Map();
  for (let page = 1; page <= total; page++) {
    const box = new RegExp(`^Page\\s+${page}\\s+CropBox:\\s+([-\\d.]+)\\s+([-\\d.]+)\\s+([-\\d.]+)\\s+([-\\d.]+)`, 'm').exec(info);
    if (!box) continue;
    let widthMilli = Math.round((Number(box[3]) - Number(box[1])) * 25400 / 72);
    let heightMilli = Math.round((Number(box[4]) - Number(box[2])) * 25400 / 72);
    const rotation = Number(new RegExp(`^Page\\s+${page}\\s+rot:\\s+(-?\\d+)`, 'm').exec(info)?.[1] || 0);
    if (Math.abs(rotation) % 180 === 90) [widthMilli, heightMilli] = [heightMilli, widthMilli];
    if (widthMilli > 0 && heightMilli > 0) boxes.set(page, { widthMilli, heightMilli });
  }
  return { total, boxes };
}

export async function mapBounded(items, concurrency, fn) {
  const results = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async (_, workerId) => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx, workerId);
    }
  }));
  return results;
}

export async function renderColourAnalysis(source,file,request) {
  const pdf = file.detectedContentType === 'application/pdf';
  if (pdf) {
    const cached = getCachedSourceRasters(file);
    if (cached) {
      return cached.pages.map(raster => ({
        page: raster.page, widthMilli: raster.widthMilli || null, heightMilli: raster.heightMilli || null,
        ...measurePrintedColour(raster, request.paper, request.layout, request.thresholds),
      }));
    }
  }
  const directory = await fs.mkdtemp(path.join(os.tmpdir(),'gridgo-colour-'));
  const started = Date.now();
  try {
    const stat = await fs.stat(source);
    if (!stat.size || stat.size > COLOUR_MAX_SOURCE) throw failure('colour_source_too_large');
    const input = path.join(directory,'source');
    await fs.link(source, input).catch(() => fs.copyFile(source, input));
    if (pdf) {
      const { total, boxes } = await inspectPdfBoxes(input, directory);
      const pageNumbers = Array.from({ length: total }, (_, i) => i + 1);
      for (const page of pageNumbers) {
        if (!boxes.has(page)) throw failure('colour_page_size_unknown');
      }
      const keepRasters = estimateRasters1200Bytes(pageNumbers, boxes) <= MAX_CACHE_BYTES;
      const { results, retained } = await processPdfRasters1200(
        input, directory, pageNumbers, boxes, started,
        raster => ({
          page: raster.page, widthMilli: raster.widthMilli || null, heightMilli: raster.heightMilli || null,
          ...measurePrintedColour(raster, request.paper, request.layout, request.thresholds),
        }),
        { keepRasters },
      );
      if (retained) setCachedSourceRasters(file, { total, pages: retained });
      return results;
    }
    await fs.writeFile(path.join(directory,'policy.xml'), '<policymap><policy domain="delegate" rights="none" pattern="*"/><policy domain="path" rights="none" pattern="@*"/><policy domain="coder" rights="none" pattern="*"/><policy domain="coder" rights="read" pattern="{PNG,JPEG,WEBP}"/><policy domain="coder" rights="write" pattern="PPM"/></policymap>', {mode:0o600});
    const output = path.join(directory,'page.ppm');
    const coder = {'image/png':'png','image/jpeg':'jpeg','image/webp':'webp'}[file.detectedContentType];
    if (!coder) throw failure('colour_file_unsupported');
    await runColourCommand('convert',['-limit','memory','64MiB','-limit','map','64MiB','-limit','disk','0','-limit','thread','1',`${coder}:${input}[0]`,'-auto-orient','-background','white','-alpha','remove','-alpha','off','-resize','1200x1200>','-depth','8',`ppm:${output}`],directory);
    const outStat = await fs.stat(output);
    if (outStat.size > MAX_OUTPUT) throw failure('colour_raster_invalid');
    const raster = readPpm(await fs.readFile(output));
    let widthMilli = file.detected?.widthMilli, heightMilli = file.detected?.heightMilli;
    // EXIF auto-orientation may exchange image axes.
    if (widthMilli && heightMilli && (raster.width > raster.height) !== (widthMilli > heightMilli)) [widthMilli,heightMilli] = [heightMilli,widthMilli];
    return [{page:1, widthMilli:widthMilli || null,heightMilli:heightMilli || null,
      ...measurePrintedColour({...raster,widthMilli,heightMilli},request.paper,request.layout,request.thresholds)}];
  } finally {await fs.rm(directory,{recursive:true,force:true});}
}
