import fs from 'node:fs';
import { expressPrintRequest } from './express-print.js';
import { prewarmExpressMeasureInWorker } from './express-print-worker.js';

const positiveInteger = (value, fallback) => {
  const number = Number(value);
  return Number.isSafeInteger(number) && number >= 0 ? number : fallback;
};

/**
 * The paper the client apps choose first for an uploaded document: the file's
 * own paper when Express offers it, otherwise A4. A3 is never a first choice.
 * A different first choice by an app only means the head start is not used.
 */
export function firstExpressPaper(detected) {
  const name = typeof detected?.pageSize === 'string' ? detected.pageSize.toLowerCase() : null;
  if (name === 'a4') return 'a4';
  if (name === 'letter') return 'short';
  const width = detected?.widthMilli, height = detected?.heightMilli;
  if (width > 0 && height > 0) {
    const short = Math.min(width, height) / 1000, long = Math.max(width, height) / 1000;
    if (Math.abs(short - 215.9) <= 2 && Math.abs(long - 330.2) <= 2) return 'long';
  }
  return 'a4';
}

/** The Stage-1 request an app sends first for this upload, or null when no head start applies. */
export function firstExpressRequest(settings, file, { maxPages, maxBytes }) {
  if (file?.purpose !== 'artwork' || file.detectedContentType !== 'application/pdf') return null;
  if (!Number.isSafeInteger(file.size) || file.size <= 0 || file.size > maxBytes) return null;
  const pages = file.detected?.pageCount;
  if (!Number.isSafeInteger(pages) || pages < 1 || pages > maxPages) return null;
  // Larger than A3 is a plan: Plans measure on the bounded 1200 px grid the
  // upload analysis already keeps.
  const width = file.detected?.widthMilli, height = file.detected?.heightMilli;
  if (width > 0 && height > 0 && Math.max(width, height) > 430_000) return null;
  try {
    return expressPrintRequest(settings, {
      paper: firstExpressPaper(file.detected), colourMode: 'auto', orientation: 'auto', sides: 'one',
      layout: 'fit_to_paper', pageRange: null,
    }, 'documents');
  } catch {
    return null;
  }
}

/**
 * Starts reading an accepted upload's pages while its bytes are still on the
 * API's disk, so the first Express preview finds them measured. It only fills
 * the measuring worker's in-memory per-page store: no row, no stored object
 * and no order can come from it, and a failed or cancelled upload leaves an
 * entry nobody can ask for. At most `maxRunning` uploads are read at once;
 * further uploads skip the head start instead of queueing work.
 */
export function createExpressMeasurePrewarm({
  env = process.env,
  measure = prewarmExpressMeasureInWorker,
  link = (from, to) => fs.promises.link(from, to),
  unlink = target => fs.promises.unlink(target),
} = {}) {
  const enabled = env.EXPRESS_MEASURE_PREWARM !== '0';
  const maxPages = positiveInteger(env.EXPRESS_PREWARM_MAX_PAGES, 40);
  const maxBytes = positiveInteger(env.EXPRESS_PREWARM_MAX_BYTES, 32 * 1024 * 1024);
  const maxRunning = positiveInteger(env.EXPRESS_PREWARM_MAX_RUNNING, 2);
  const running = new Set();

  /**
   * Resolves once the bytes are held for the head start (or at once when none
   * applies). `done` settles when the read has finished and never rejects.
   */
  async function start(settings, file, tempPath) {
    const skipped = { started: false, done: Promise.resolve({ pages: 0 }) };
    if (!enabled || !tempPath || running.size >= maxRunning) return skipped;
    const request = firstExpressRequest(settings, file, { maxPages, maxBytes });
    if (!request) return skipped;
    // The upload handler deletes its spool file when it answers; a hard link
    // keeps the same bytes readable for the head start without copying them.
    const source = `${tempPath}.measure`;
    try {
      await link(tempPath, source);
    } catch {
      return skipped;
    }
    const done = (async () => {
      try {
        const pages = await measure(source, {
          fileId: file.fileId, objectKey: file.objectKey, size: file.size, ownerId: file.ownerId,
          contentSha256: file.contentSha256 ?? null, detectedContentType: file.detectedContentType, detected: file.detected,
        }, request, file.detected.pageCount);
        return { pages };
      } catch (error) {
        // A head start is an optimisation: the first preview measures as before.
        return { pages: 0, error: error?.code || 'express_prewarm_failed' };
      } finally {
        await unlink(source).catch(() => {});
      }
    })();
    running.add(done);
    void done.finally(() => running.delete(done));
    return { started: true, done };
  }

  return { start, enabled, running: () => running.size };
}
