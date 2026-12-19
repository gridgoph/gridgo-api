import { Worker } from 'node:worker_threads';

const IDLE_TTL_MS = 30_000;
const THREAD_URL = new URL('./express-print-thread.js', import.meta.url);

function createWorkerSlot() {
  let worker = null;
  let idleTimer = null;
  let nextId = 1;
  let active = null;
  const queue = [];

  function clearIdle() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
  }

  function scheduleIdle() {
    clearIdle();
    if (!worker || active || queue.length) return;
    worker.unref();
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (worker && !active && !queue.length) {
        const current = worker;
        worker = null;
        void current.terminate();
      }
    }, IDLE_TTL_MS);
    idleTimer.unref();
  }

  function resetWorker(code) {
    clearIdle();
    const current = worker;
    worker = null;
    if (current) void current.terminate();
    if (active) {
      const job = active;
      active = null;
      job.reject(Object.assign(new Error(code), { code, status: 422 }));
    }
    pump();
  }

  function spawnWorker() {
    const instance = new Worker(THREAD_URL, {
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8' },
      execArgv: [],
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    instance.on('message', result => {
      if (!active || result.id !== active.id) return;
      const job = active;
      active = null;
      if (result.error) {
        const code = result.error === 'colour_cache_miss'
          ? 'colour_cache_miss'
          : /^colour_[a-z_]+$/.test(result.error) ? result.error : 'colour_print_worker_failed';
        job.reject(Object.assign(new Error(code), { code, status: 422 }));
      } else if (job.mode === 'render') {
        if (!Array.isArray(result.pages) || !(result.bytes instanceof Uint8Array) || result.bytes.length > 64 * 1024 * 1024) {
          job.reject(Object.assign(new Error('colour_print_worker_failed'), { code: 'colour_print_worker_failed', status: 422 }));
        } else {
          const { buffer, byteOffset, byteLength } = result.bytes;
          job.resolve({ pages: result.pages, bytes: Buffer.from(buffer, byteOffset, byteLength) });
        }
      } else if (!Array.isArray(result.pages)) {
        job.reject(Object.assign(new Error('colour_print_worker_failed'), { code: 'colour_print_worker_failed', status: 422 }));
      } else {
        job.resolve(job.mode === 'colour' ? result.pages : { pages: result.pages, read: result.read ?? null, reused: result.reused ?? null });
      }
      pump();
    });
    instance.on('error', () => {
      if (worker === instance) resetWorker('colour_print_worker_failed');
    });
    instance.on('exit', () => {
      if (worker === instance) resetWorker('colour_print_worker_failed');
    });
    worker = instance;
    return instance;
  }

  function pump() {
    if (active) return;
    if (!queue.length) {
      scheduleIdle();
      return;
    }
    clearIdle();
    const job = queue.shift();
    active = job;
    const instance = worker || spawnWorker();
    instance.ref();
    instance.postMessage({
      id: job.id,
      mode: job.mode,
      source: job.source,
      file: job.file,
      request: job.request,
      measuredPages: job.measuredPages,
    });
  }

  return function run(mode, source, file, request, { measuredPages = null, background = false } = {}) {
    return new Promise((resolve, reject) => {
      const job = {
        id: nextId++,
        mode,
        source,
        background,
        file: {
          fileId: file.fileId,
          objectKey: file.objectKey,
          size: file.size,
          // Names the uploaded bytes for the per-page measurement store.
          ownerId: file.ownerId ?? null,
          contentSha256: file.contentSha256 ?? null,
          detectedContentType: file.detectedContentType,
          detected: file.detected ? { widthMilli: file.detected.widthMilli, heightMilli: file.detected.heightMilli } : null,
        },
        request,
        measuredPages,
        resolve,
        reject,
      };
      // A client waiting on a preview never queues behind a head-start read:
      // background jobs wait for every interactive job already queued.
      const firstBackground = background ? -1 : queue.findIndex(row => row.background);
      if (firstBackground === -1) queue.push(job);
      else queue.splice(firstBackground, 0, job);
      pump();
    });
  };
}

// Fast measurement and upload source analysis share one warm worker so they
// hit the same bounded 1200px raster cache. Full 300-DPI PDF generation runs
// in its own warm worker so a heavy plan render never blocks pricing.
const runFast = createWorkerSlot();
const runPdf = createWorkerSlot();

/** Native conversion and bounded pixel/deflate work stay off the HTTP event loop. */
export function renderExpressPrintInWorker(source, file, request, options) {
  return runPdf('render', source, file, request, options);
}

export function measureExpressPrintInWorker(source, file, request) {
  return runFast('measure', source, file, request);
}

export function renderColourAnalysisInWorker(source, file, request) {
  return runFast('colour', source, file, request);
}

/** Pages one head-start job reads before it yields the worker to waiting previews. */
export const PREWARM_SLICE_PAGES = 8;

/**
 * Upload-time head start: reads the pages of a document at the placement its
 * first preview will ask for and leaves the numbers in the measuring worker's
 * per-page store. It writes nothing to PostgreSQL or storage and shares the
 * measuring worker, so it adds no parallel page readers and no memory beyond
 * one Stage-1 measurement. It runs in slices behind interactive previews.
 */
export async function prewarmExpressMeasureInWorker(source, file, request, pageCount) {
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) return 0;
  let measured = 0;
  for (let from = 1; from <= pageCount; from += PREWARM_SLICE_PAGES) {
    const to = Math.min(pageCount, from + PREWARM_SLICE_PAGES - 1);
    const slice = { ...request, express: { ...request.express, pageRange: from === to ? String(from) : `${from}-${to}` } };
    const result = await runFast('measure', source, file, slice, { background: true });
    measured += result.pages.length;
  }
  return measured;
}
