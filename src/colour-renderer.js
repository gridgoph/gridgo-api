import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { measurePrintedColour } from './colour-pricing.js';
import { getCachedSourceRasters, setCachedSourceRasters } from './colour-raster-cache.js';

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

export function runColourStdout(command,args,directory,{timeout=25000,maxOutput=MAX_OUTPUT}={}) {
  return new Promise((resolve,reject) => {
    const child = spawn('prlimit',['--as=1073741824','--cpu=20','--nofile=128','--',command,...args],{
      cwd:directory,detached:true,stdio:['ignore','pipe','ignore'],
      env:{PATH:'/usr/local/bin:/usr/bin:/bin',HOME:directory,TMPDIR:directory,LANG:'C.UTF-8',MAGICK_CONFIGURE_PATH:directory},
    });
    const chunks = [];
    let total = 0, timedOut = false, overflow = false;
    const kill = () => { try {process.kill(-child.pid,'SIGKILL');} catch {} };
    child.stdout.on('data',chunk => {
      total += chunk.length;
      if (total > maxOutput) { overflow = true; kill(); return; }
      chunks.push(chunk);
    });
    const timer = setTimeout(() => {timedOut = true; kill();},timeout);
    child.once('error',() => {clearTimeout(timer);reject(failure('colour_renderer_unavailable'));});
    child.once('close',code => {
      clearTimeout(timer);
      if (timedOut) reject(failure('colour_render_timeout'));
      else if (overflow) reject(failure('colour_raster_invalid'));
      else if (code !== 0) reject(failure('colour_render_failed'));
      else resolve(Buffer.concat(chunks, total));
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

export async function renderPdfRasters1200(input, directory, pageNumbers, boxes, started) {
  const chunks = splitContiguousPageChunks(pageNumbers);
  const chunkResults = await mapBounded(chunks, RENDER_CONCURRENCY, async ([from, to]) => {
    if (Date.now() - started > 90000) throw failure('colour_render_timeout');
    const count = to - from + 1;
    const ppmBytes = await runColourStdout(
      'pdftoppm',
      ['-f', String(from), '-l', String(to), '-cropbox', '-scale-to', '1200', input],
      directory,
      { maxOutput: MAX_OUTPUT * count },
    );
    const frames = readPpmSequence(ppmBytes, count, 1200);
    return frames.map((raster, idx) => {
      const page = from + idx;
      const { widthMilli, heightMilli } = boxes.get(page);
      return { page, widthMilli, heightMilli, ...raster };
    });
  });
  return chunkResults.flat();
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
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await fn(items[idx], idx);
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
      const rasters = await renderPdfRasters1200(input, directory, pageNumbers, boxes, started);
      setCachedSourceRasters(file, { total, pages: rasters });
      return rasters.map(raster => ({
        page: raster.page, widthMilli: raster.widthMilli || null, heightMilli: raster.heightMilli || null,
        ...measurePrintedColour(raster, request.paper, request.layout, request.thresholds),
      }));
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
