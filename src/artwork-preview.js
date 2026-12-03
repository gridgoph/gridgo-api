import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DOCX_CONTENT_TYPE } from './docx.js';
import { renderArtworkPreview, PREVIEW_MAX_SOURCE, previewError } from './artwork-preview-renderer.js';

const DOCUMENTS = ['application/pdf'];
const IMAGES = ['image/jpeg', 'image/png', 'image/webp'];
export const PREVIEW_MAX_PAGES = 200;
export const previewObjectKey = (key, page = 1) => page === 1 ? `${key}.preview-v1.png` : `${key}.preview-v1.page-${page}.png`;
export const isPreviewDocument = file => file?.purpose === 'artwork' && DOCUMENTS.includes(file.detectedContentType);
export function expressPreviewPageCount(file) {
  const count = file?.detected?.pageCount;
  return isPreviewDocument(file) && file.expressRendering && Number.isSafeInteger(count) && count > 0 && count <= PREVIEW_MAX_PAGES ? count : 0;
}
const pageState = (file, page) => page === 1 ? file?.preview : file?.previewPages?.[page];
function setPageState(file, page, state) {
  if (page === 1) file.preview = state;
  else (file.previewPages ||= {})[page] = state;
}
export function publicArtworkPreviewPage(file, page) {
  return { page, status:pageState(file,page)?.status || 'pending',
    downloadUrlPath:`/files/${file.fileId}/preview-url?page=${page}`, retryPath:`/files/${file.fileId}/preview?page=${page}` };
}
export function publicArtworkPreview(file) {
  if (file?.purpose !== 'artwork' || file.state !== 'ready') return undefined;
  const supported = DOCUMENTS.includes(file.detectedContentType) || IMAGES.includes(file.detectedContentType);
  const word = file.detectedContentType === DOCX_CONTENT_TYPE;
  return {
    ...(file.expressRendering?.request?.express?.paperColour==='blue'?{paperColour:'blue'}:{}),
    status: !supported ? 'unsupported' : IMAGES.includes(file.detectedContentType) ? 'ready' : file.preview?.status || 'pending',
    downloadUrlPath: `/files/${file.fileId}/preview-url`, retryPath: `/files/${file.fileId}/preview`,
    ...(expressPreviewPageCount(file) ? {pages:Array.from({length:expressPreviewPageCount(file)},(_,i)=>publicArtworkPreviewPage(file,i+1))} : {}),
    ...(word ? { error: 'preview_word_not_available' } : file.preview?.error ? { error: file.preview.error } : {}),
  };
}
export function logPreviewFailure(fileId, phase, error) {
  // Codes only: renderer stderr may contain private document text/paths.
  const reason = String(error?.code || 'preview_internal_error').replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 80);
  console.warn(JSON.stringify({ event: 'artwork_preview_failed', fileId, phase, reason }));
}

export function createArtworkPreviews({
  database, readFile, savePage, storage, onChange = () => {},
  render = renderArtworkPreview, now = () => new Date().toISOString(),
}) {
  async function renderPage(file, page, sourcePath) {
    if (file.size > PREVIEW_MAX_SOURCE) throw previewError('preview_source_too_large', 422);
    const options = { page, paperColour: file.expressRendering?.request?.express?.paperColour || 'white' };
    if (sourcePath) return render(sourcePath, file.detectedContentType, options);
    const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gridgo-preview-source-'));
    try {
      const input = path.join(directory, 'source');
      const stat = await storage.statObject(file.objectKey);
      if (stat.size !== file.size) throw previewError('preview_source_mismatch', 409);
      let size = 0;
      const limit = new Transform({ transform(chunk, encoding, callback) {
        size += chunk.length;
        callback(size > PREVIEW_MAX_SOURCE || size > file.size ? previewError('preview_source_too_large', 422) : null, chunk);
      } });
      await pipeline(await storage.getObject(file.objectKey), limit,
        fs.createWriteStream(input, { mode: 0o600 }), { signal: AbortSignal.timeout(30_000) });
      if (size !== file.size) throw previewError('preview_source_mismatch', 409);
      return await render(input, file.detectedContentType, options);
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  }

  async function generate(file, { page, sourcePath, loadRead, authorize, warm }) {
    let bytes, failure;
    try { bytes = await renderPage(file, page, sourcePath); }
    catch (error) { failure = error; }

    // Hold only the source row across derivative publication. A retention write
    // either commits delete_pending first or waits and deletes the bytes last.
    const latest = await readFile(file.fileId, { forUpdate: true });
    if (authorize) {
      const graph = await loadRead();
      await authorize(graph, graph.files.find(row => row.fileId === file.fileId));
    }
    if (latest?.state !== 'ready' || latest.objectKey !== file.objectKey) {
      if (warm) return {};
      throw previewError('preview_source_changed', 409);
    }
    if (!failure) {
      try {
        await storage.putObject({ key: previewObjectKey(file.objectKey, page), body: bytes, size: bytes.length,
          contentType: 'image/png', privateFinancial: true });
      } catch (error) { failure = error; }
    }
    // Retrying a good rendition never discards its metadata on a failed read
    // or render. A pending rendition records its terminal failure for polling.
    if (!failure || pageState(latest, page)?.status !== 'ready') {
      const state = failure
        ? { status: 'failed', error: failure.code?.startsWith('preview_') ? failure.code : 'preview_generation_failed' }
        : { status: 'ready', size: bytes.length };
      const value = { ...state, attemptedAt: now(), version: 1 };
      await savePage(latest, page, value);
      await onChange(latest);
      setPageState(latest, page, value);
    }
    return { file: latest, error: failure };
  }

  async function resolve(fileId, { authorize, sourcePath, retry = false, page = 1, loadRead, warm = false, maxTtlSeconds } = {}) {
    const result = await database.transaction(async () => {
      let file;
      if (loadRead) {
        const graph = await loadRead();
        file = graph.files.find(row => row.fileId === fileId);
        await authorize(graph, file);
      } else {
        file = await readFile(fileId);
      }
      if (warm && (file?.state !== 'ready' || !isPreviewDocument(file) || pageState(file, page))) return {};
      // Keep Word originals usable, but never render or sign old Word previews.
      if (file.purpose === 'artwork' && file.detectedContentType === DOCX_CONTENT_TYPE) throw previewError('preview_word_not_available', 422);
      const image = IMAGES.includes(file.detectedContentType);
      if (file.purpose !== 'artwork' || (!isPreviewDocument(file) && !image)) throw previewError('preview_not_supported', 422);
      if (!Number.isSafeInteger(page) || page < 1 || page > (expressPreviewPageCount(file) || 1)) throw previewError('invalid_preview_page', 400);

      if (!image && (pageState(file, page)?.status !== 'ready' || retry)) {
        // Bound conversion across replicas. A queued upload can wait for the
        // next worker tick, while an interactive caller gets the legacy 503.
        const locked = (await database.query("SELECT pg_try_advisory_xact_lock(hashtext('gridgo-preview-renderer')) AS locked")).rows[0].locked;
        if (!locked) return { error: previewError('preview_busy', 503) };
        if (pageState(file, page)?.attemptedAt && Date.parse(now()) - Date.parse(pageState(file, page).attemptedAt) < 30_000) {
          return { error: previewError(pageState(file, page).error || 'preview_retry_later', 429) };
        }
        const generated = await generate(file, { page, sourcePath, loadRead, authorize, warm });
        if (generated.error || warm) return generated;
        file = generated.file;
      }

      const key = image ? file.objectKey : previewObjectKey(file.objectKey, page);
      try {
        const stat = await storage.statObject(key);
        if (stat.size !== (image ? file.size : pageState(file, page).size)) throw previewError('preview_object_mismatch', 409);
        const signed = await storage.presignGet(key, { privateFinancial: true, ...(maxTtlSeconds ? { maxTtlSeconds } : {}) });
        return { value: { fileId, contentType: image ? file.detectedContentType : 'image/png', page, ...signed } };
      } catch (error) {
        return { error };
      }
    }, { lockKey: `gridgo-preview:${fileId}` });
    if (result.error) {
      const error = result.error.code && Number.isInteger(result.error.status)
        ? result.error : previewError('preview_generation_failed');
      if (!(warm && error.code === 'preview_busy')) logPreviewFailure(warm ? undefined : fileId, warm ? 'upload' : 'request', error);
      if (warm && result.file) return; // The attempt and its failure are already committed.
      throw error;
    }
    return result.value;
  }

  return { resolve, prewarm: fileId => resolve(fileId, { warm: true }) };
}
