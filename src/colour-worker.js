import { artworkFileIdsFor } from './artwork-attachments.js';
import { lockCartFeeSchedules } from './order-match-routes.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { DOMAIN_MUTATION_LOCK } from './database.js';
import { renderExpressPrintInWorker } from './express-print-worker.js';
import { renderColourAnalysis, COLOUR_MAX_SOURCE } from './colour-renderer.js';
import { colourPriceChecks } from './colour-analysis.js';
import { privilegedAdminMemberships, queueInvalidate } from './notifications.js';

/** Jobs one drain call may run back to back; the lifecycle tick resumes the rest. */
export const COLOUR_DRAIN_MAX_JOBS = 50;
/** Express preparations run in a row before a waiting upload-time analysis. */
export const COLOUR_EXPRESS_STREAK = 3;

async function downloadSourceToTemp(storage, file, directory) {
  if (file.size > COLOUR_MAX_SOURCE) throw Object.assign(new Error(), { code: 'colour_source_too_large' });
  if ((await storage.statObject(file.objectKey)).size !== file.size) throw Object.assign(new Error(), { code: 'colour_source_mismatch' });
  const input = path.join(directory, 'source');
  let size = 0;
  const limit = new Transform({
    transform(chunk, encoding, callback) {
      size += chunk.length;
      callback(size > file.size || size > COLOUR_MAX_SOURCE ? new Error('source_limit') : null, chunk);
    },
  });
  await pipeline(await storage.getObject(file.objectKey), limit, fs.createWriteStream(input, { mode: 0o600 }), { signal: AbortSignal.timeout(30000) });
  if (size !== file.size) throw Object.assign(new Error(), { code: 'colour_source_mismatch' });
  return input;
}

// One bounded job at a time across replicas; renderer lock is independent of
// the domain lock, so uploads, orders and payments proceed during conversion.
// A drain keeps taking jobs until none is pending, and a wake-up that arrives
// while it runs is kept, never dropped: a client's Express preparation queued
// during another file's conversion is the next job, not the next lifecycle
// tick's. Interactive Express preparations run before upload-time source
// analyses, at most COLOUR_EXPRESS_STREAK in a row: then the oldest waiting
// analysis runs, so a stream of previews cannot starve them. Pending records
// survive crashes and are picked up at startup/tick.
export function createColourWorker({
  database, load, loadSource, loadForSave, save, storage,
  render = renderColourAnalysis, renderExpress = renderExpressPrintInWorker,
  measureExpress = null, onProductionPending = null, saveDirect = null, onJobSettled = null, onMeasured = null,
  now = () => new Date().toISOString(), id = () => crypto.randomUUID(), maxJobs = COLOUR_DRAIN_MAX_JOBS,
}) {
  let running = null, wake = false, expressStreak = 0;
  /** Runs the next pending job; returns `{ done, nextFileId }` when one ran. */
  async function drainOne(hintFileId = null) {
    let done = false;
    let pendingOutputFileId = null;
    let nextFileId = null;
    let settledFileId = null;
    const expressFirst = expressStreak < COLOUR_EXPRESS_STREAK;
    await database.transaction(async () => {
      if (!(await database.query("SELECT pg_try_advisory_xact_lock(hashtext('gridgo-colour-renderer')) AS locked")).rows[0].locked) return;
      let fileId = hintFileId;
      if (!fileId) {
        const candidate = await database.query(`SELECT file_id FROM files
          WHERE state = 'ready' AND COALESCE(data->>'deleteRequestedAt', '') = ''
            AND data @? '$.colourAnalyses[*] ? (@.status == "pending")'
          ORDER BY (data @? '$.colourAnalyses[*] ? (@.status == "pending" && ${expressFirst ? '' : '!'}(exists(@.request.express)))') DESC, position LIMIT 1`);
        if (!candidate.rowCount) return;
        fileId = candidate.rows[0].file_id;
      }
      const store = await (loadSource ? loadSource(fileId) : load());
      const file = store.files.find(file => file.fileId === fileId && file.state === 'ready' && !file.deleteRequestedAt && file.colourAnalyses?.some(job => job.status === 'pending'));
      const job = file?.colourAnalyses.find(job => job.status === 'pending' && Boolean(job.request?.express) === expressFirst)
        ?? file?.colourAnalyses.find(job => job.status === 'pending');
      if (!job) return;
      const twoStage = Boolean(job.request.express && measureExpress);
      let pages, errorCode, production;
      const measureStarted = performance.now();
      // How a Stage-1 measurement was served: pages read now and pages reused.
      const noteMeasured = measured => {
        if (!onMeasured || measured?.read == null) return;
        try { onMeasured({ pages: measured.pages.length, read: measured.read, reused: measured.reused, ms: Math.round(performance.now() - measureStarted) }); } catch {}
      };
      try {
        if (twoStage && file.detectedContentType === 'application/pdf') {
          if (file.size > COLOUR_MAX_SOURCE) throw Object.assign(new Error(), { code: 'colour_source_too_large' });
          try {
            const measured = await measureExpress(null, file, job.request);
            pages = measured.pages;
            noteMeasured(measured);
          } catch (cacheErr) {
            if (cacheErr?.code !== 'colour_cache_miss') throw cacheErr;
          }
        }
        if (!pages) {
          const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gridgo-colour-source-'));
          try {
            const input = await downloadSourceToTemp(storage, file, directory);
            if (twoStage) {
              const measured = await measureExpress(input, file, job.request);
              pages = measured.pages;
              noteMeasured(measured);
            } else if (job.request.express) {
              production = await renderExpress(input, file, job.request);
              pages = production.pages;
            } else {
              pages = await render(input, file, job.request);
            }
          } finally {
            await fs.promises.rm(directory, { recursive: true, force: true });
          }
        }
      } catch (error) {
        errorCode = /^colour_[a-z_]+$/.test(error.code || '') ? error.code : 'colour_detection_failed';
      }
      done = true;
      settledFileId = file.fileId;
      expressStreak = job.request.express ? expressStreak + 1 : 0;
      await database.query('SELECT pg_advisory_xact_lock(hashtext($1))', [DOMAIN_MUTATION_LOCK]);
      if (saveDirect && (twoStage || !job.request.express)) {
        const { rows: [cartCheck] } = await database.query(
          `SELECT EXISTS (
            SELECT 1 FROM client_cart_lines l JOIN client_carts c ON c.id = l.cart_id
            WHERE c.state = 'draft' AND ((l.artwork_attachments IS NULL AND l.artwork_file_id = $1)
              OR l.artwork_attachments @> $2::jsonb)
          ) AS in_draft_cart`,
          [file.fileId, JSON.stringify([{ kind: 'file', fileId: file.fileId }])],
        );
        if (!cartCheck?.in_draft_cart) {
          const freshStore = await (loadSource ? loadSource(file.fileId) : load());
          const current = freshStore.files.find(row => row.fileId === file.fileId && row.state === 'ready' && !row.deleteRequestedAt && row.objectKey === file.objectKey);
          const pending = current?.colourAnalyses?.find(row => row.key === job.key && row.status === 'pending');
          if (!pending) return;
          let outputFile = null;
          if (twoStage && !errorCode) {
            const outputFileId = id('file'), objectKey = `artwork/express/${outputFileId}.pdf`;
            outputFile = {
              fileId: outputFileId, objectKey, ownerId: current.ownerId, purpose: 'artwork', originalFilename: 'print-ready.pdf',
              declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', state: 'pending_upload', size: 0,
              detected: { pageCount: pages.length }, artworkCheck: { status: 'passed', checkedAt: now() }, createdAt: now(), references: [],
              expressRendering: { key: job.key, request: structuredClone(job.request), sourceFileId: current.fileId },
            };
            pending.outputFileId = outputFileId;
            pendingOutputFileId = outputFileId;
          }
          Object.assign(pending, { status: errorCode ? 'failed' : 'ready', completedAt: now(), ...(errorCode ? { error: errorCode } : { pages }) });
          if (!errorCode && current.detected && job.request.layout === 'source') current.detected.pageCount = pages.length;
          if (current.colourAnalyses.some(row => row.status === 'pending' && row.request?.express)) nextFileId = current.fileId;
          await saveDirect(database, current, outputFile);
          return;
        }
      }
      const latest = await (loadForSave ? loadForSave(file) : load());
      const current = latest.files.find(row => row.fileId === file.fileId && row.state === 'ready' && !row.deleteRequestedAt && row.objectKey === file.objectKey);
      const pending = current?.colourAnalyses.find(row => row.key === job.key && row.status === 'pending');
      if (!pending) return;
      if (twoStage && !errorCode) {
        const outputFileId = id('file'), objectKey = `artwork/express/${outputFileId}.pdf`;
        latest.files.push({
          fileId: outputFileId, objectKey, ownerId: current.ownerId, purpose: 'artwork', originalFilename: 'print-ready.pdf',
          declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', state: 'pending_upload', size: 0,
          detected: { pageCount: pages.length }, artworkCheck: { status: 'passed', checkedAt: now() }, createdAt: now(), references: [],
          expressRendering: { key: job.key, request: structuredClone(job.request), sourceFileId: current.fileId },
        });
        pending.outputFileId = outputFileId;
        pendingOutputFileId = outputFileId;
      } else if (production && !errorCode) {
        const outputFileId = id('file'), objectKey = `artwork/express/${outputFileId}.pdf`;
        try {
          await storage.putObject({ key: objectKey, body: production.bytes, size: production.bytes.length, contentType: 'application/pdf', privateFinancial: true });
          latest.files.push({
            fileId: outputFileId, objectKey, ownerId: current.ownerId, purpose: 'artwork', originalFilename: 'print-ready.pdf',
            declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', state: 'ready', size: production.bytes.length,
            detected: { pageCount: pages.length }, artworkCheck: { status: 'passed', checkedAt: now() }, createdAt: now(), readyAt: now(), references: [],
            expressRendering: { key: job.key, request: structuredClone(job.request), sourceFileId: current.fileId },
          });
          pending.outputFileId = outputFileId;
        } catch { errorCode = 'colour_print_storage_failed'; }
      }
      Object.assign(pending, { status: errorCode ? 'failed' : 'ready', completedAt: now(), ...(errorCode ? { error: errorCode } : { pages }) });
      if (!errorCode && current.detected && job.request.layout === 'source') current.detected.pageCount = pages.length;
      const checks = colourPriceChecks(latest).filter(check => check.colourPricing.pages.some(page => page.fileId === current.fileId && page.analysisKey === job.key));
      if (checks.length && !pending.opsNoticeQueuedAt) {
        pending.opsNoticeQueuedAt = now();
        for (const recipient of privilegedAdminMemberships(latest)) {
          latest.notifications.push({ id: id('ntf'), userId: recipient.userId, appRole: recipient.role, type: 'colour_price_check', title: 'Artwork needs a shop price', body: 'A document page has no shop-set colour tier price. Review the colour price check queue.', read: false, at: now() });
          queueInvalidate(latest, { resource: 'notifications', userIds: [recipient.userId] });
        }
      }
      for (const cart of latest.carts.filter(cart => cart.state === 'draft' && latest.cartLines.some(line => line.cartId === cart.id && artworkFileIdsFor(line).includes(current.fileId)))) {
        lockCartFeeSchedules(latest, cart, now());
        queueInvalidate(latest, { resource: 'carts', id: cart.id, clientId: cart.clientId });
      }
      await save(latest);
    }, { lockKey: 'gridgo-colour-drain' });
    // After the commit: a preview request waiting on this file reads it again.
    if (settledFileId && onJobSettled) {
      try { onJobSettled(settledFileId); } catch {}
    }
    if (pendingOutputFileId && onProductionPending) {
      try { onProductionPending(pendingOutputFileId); } catch {}
    }
    return { done, nextFileId };
  }
  // tests/fixtures/save-parity.js switches the worker off at this declaration.
  return async function drain() {
    if (running) { wake = true; return; }
    running = (async () => {
      try {
        let jobs = 0;
        do {
          wake = false;
          let hintFileId = null;
          while (jobs < maxJobs) {
            const step = await drainOne(hintFileId);
            if (!step.done) break;
            hintFileId = step.nextFileId;
            jobs++;
          }
        } while (wake && jobs < maxJobs);
      } finally { running = null; }
    })();
    return running;
  };
}

/**
 * Stage-2 Express production PDF materializer.
 * Builds the 300-DPI private production PDF for any measured Express output
 * currently in `state = 'pending_upload'`, either asynchronously right after
 * Stage 1 commits or synchronously on demand before a draft, checkout,
 * download or page-image preview needs the PDF bytes.
 */
export function createExpressPdfMaterializer({
  database, load, loadSource, loadForSave, save, storage,
  renderExpress = renderExpressPrintInWorker, finishDirect = null,
  backgroundDelayMs = 300,
  now = () => new Date().toISOString(), maxJobs = COLOUR_DRAIN_MAX_JOBS,
}) {
  const inFlight = new Map();
  let draining = null, wake = false, deferredTimer = null;

  async function runMaterialize(outputFileId) {
    // 1. Short read outside any open transaction so pooled DB connections are
    // never held while waiting in the PDF worker queue or rendering (B5).
    const outRow = (await database.query(
      `SELECT file_id, owner_id, state, object_key, data FROM files WHERE file_id = $1`,
      [outputFileId],
    )).rows[0];
    const rendering = outRow?.data?.expressRendering;
    if (outRow?.state === 'ready') return { status: 'ready', outputFileId };
    if (!outRow || outRow.state !== 'pending_upload' || outRow.data?.deleteRequestedAt || outRow.data?.deletedAt
      || !rendering?.sourceFileId || !rendering?.key || !rendering?.request) return { status: 'noop', outputFileId };
    const sourceStore = await (loadSource ? loadSource(rendering.sourceFileId) : load());
    const sourceFile = sourceStore.files.find(row => row.fileId === rendering.sourceFileId);
    const analysis = sourceFile?.colourAnalyses?.find(row => row.key === rendering.key && row.outputFileId === outputFileId);

    // 2. Download, render 300-DPI PDF, and upload completely outside any DB
    // transaction or advisory lock.
    let production, errorCode, transientError = false;
    if (!sourceFile || sourceFile.state !== 'ready' || sourceFile.deleteRequestedAt || sourceFile.deletedAt || !analysis) {
      errorCode = 'colour_source_mismatch';
    } else {
      const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'gridgo-express-pdf-'));
      let input;
      try {
        try {
          input = await downloadSourceToTemp(storage, sourceFile, directory);
        } catch (error) {
          if (error?.code === 'colour_source_too_large' || error?.code === 'colour_source_mismatch') {
            errorCode = error.code;
          } else if (error?.message === 'source_limit') {
            errorCode = 'colour_source_mismatch';
          } else {
            transientError = true;
            errorCode = 'colour_print_storage_failed';
          }
        }
        if (input && !errorCode) {
          production = await renderExpress(input, sourceFile, rendering.request, { measuredPages: analysis.pages || null });
        }
      } catch (error) {
        errorCode = /^colour_[a-z_]+$/.test(error.code || '') ? error.code : 'colour_detection_failed';
      } finally {
        await fs.promises.rm(directory, { recursive: true, force: true });
      }
    }
    let uploaded = false;
    if (production && !errorCode) {
      try {
        await storage.putObject({
          key: outRow.object_key, body: production.bytes, size: production.bytes.length,
          contentType: 'application/pdf', privateFinancial: true,
        });
        uploaded = true;
      } catch {
        transientError = true;
        errorCode = 'colour_print_storage_failed';
      }
    }
    // Transient storage/download errors leave the output pending_upload and the
    // analysis ready so a retry can materialize the 300-DPI PDF instead of
    // permanently flipping the preview to a fallback.
    if (transientError) {
      return { status: 'transient_error', errorCode: errorCode || 'colour_print_storage_failed', outputFileId };
    }

    // 3. Short commit transaction: re-check liveness under DOMAIN_MUTATION_LOCK
    // and transition pending_upload -> ready (or deleted on failure/deletion).
    let deleteObject = false;
    let commitStatus = (!errorCode && uploaded) ? 'ready' : 'failed';
    await database.transaction(async () => {
      await database.query('SELECT pg_advisory_xact_lock(hashtext($1))', [DOMAIN_MUTATION_LOCK]);
      if (finishDirect) {
        const outcome = await finishDirect(database, {
          outputFileId,
          size: production?.bytes?.length || 0,
          readyAt: now(),
          failed: Boolean(errorCode || !uploaded),
          errorCode,
          sourceFileId: rendering.sourceFileId,
          sourceObjectKey: sourceFile?.objectKey || null,
          analysisKey: rendering.key,
          completedAt: now(),
        });
        deleteObject = Boolean(outcome?.deleteObject);
        if (outcome?.alreadyReady || outcome?.committed) commitStatus = 'ready';
        else if (!errorCode && uploaded) commitStatus = 'stale';
        else commitStatus = 'failed';
        return;
      }
      const latest = await (loadForSave && sourceFile ? loadForSave(sourceFile, outputFileId) : load());
      const latestOutput = latest.files.find(row => row.fileId === outputFileId);
      if (latestOutput?.state === 'ready') { commitStatus = 'ready'; return; }
      const latestSource = latest.files.find(row => row.fileId === rendering.sourceFileId);
      const latestAnalysis = latestSource?.colourAnalyses?.find(row => row.key === rendering.key && row.outputFileId === outputFileId);
      if (!latestOutput || latestOutput.state !== 'pending_upload' || latestOutput.deleteRequestedAt || latestOutput.deletedAt
        || !latestSource || latestSource.state !== 'ready' || latestSource.deleteRequestedAt || latestSource.deletedAt
        || (sourceFile && latestSource.objectKey !== sourceFile.objectKey)) {
        deleteObject = true;
        commitStatus = errorCode ? 'failed' : 'stale';
        if (latestOutput && latestOutput.state === 'pending_upload') {
          latestOutput.state = 'deleted';
          latestOutput.objectKey = null;
          latestOutput.deletedAt = now();
          await save(latest);
        }
        return;
      }
      if (!errorCode && uploaded) {
        latestOutput.state = 'ready';
        latestOutput.size = production.bytes.length;
        latestOutput.readyAt = now();
        commitStatus = 'ready';
      } else {
        deleteObject = true;
        commitStatus = 'failed';
        latestOutput.state = 'deleted';
        latestOutput.objectKey = null;
        latestOutput.deletedAt = now();
        if (latestAnalysis) {
          Object.assign(latestAnalysis, {
            status: 'failed',
            error: errorCode || 'colour_detection_failed',
            outputFileId: null,
            completedAt: now(),
            stage2FailureUnseen: true,
          });
        }
      }
      await save(latest);
    });
    // Best-effort cleanup of any uploaded/stale object when commit rejected or failed (F4).
    if (deleteObject && outRow.object_key && typeof storage.deleteObject === 'function') {
      await storage.deleteObject(outRow.object_key).catch(() => {});
    }
    return { status: commitStatus, ...(errorCode ? { errorCode } : {}), outputFileId };
  }

  function assertMaterialized(outcome) {
    if (!outcome || outcome.status === 'ready' || outcome.status === 'noop') return;
    if (outcome.status === 'transient_error') {
      throw Object.assign(new Error('Print preparation is temporarily unavailable. Please try again.'), {
        status: 409,
        code: 'express_preview_required',
        details: { outputFileId: outcome.outputFileId, reason: outcome.errorCode || 'colour_print_storage_failed' },
      });
    }
    throw Object.assign(new Error('Print preparation changed. Refresh the preview and review the fallback before sending.'), {
      status: 409,
      code: 'express_preview_required',
      details: { outputFileId: outcome.outputFileId, reason: outcome.errorCode || 'colour_detection_failed' },
    });
  }

  function materialize(outputFileId) {
    const existing = inFlight.get(outputFileId);
    if (existing) return existing;
    const promise = runMaterialize(outputFileId).finally(() => {
      if (inFlight.get(outputFileId) === promise) inFlight.delete(outputFileId);
    });
    inFlight.set(outputFileId, promise);
    return promise;
  }

  async function ensureReady(outputFileId) {
    if (!outputFileId || typeof outputFileId !== 'string') return;
    const existing = inFlight.get(outputFileId);
    if (existing) return existing;
    const { rows } = await database.query(
      `SELECT 1 FROM files WHERE file_id = $1 AND state = 'pending_upload' AND data ? 'expressRendering'`,
      [outputFileId],
    );
    if (!rows.length) return;
    await materialize(outputFileId);
  }

  async function ensureReadyForSources(sources, clerkSubject) {
    if (!Array.isArray(sources) || !sources.length || !clerkSubject) return;
    const clean = v => typeof v === 'string' && v && !v.includes('\0') ? v : null;
    const keyedPairs = [];
    const unkeyedIds = new Set();
    for (const entry of sources) {
      if (typeof entry === 'string') {
        const id = clean(entry);
        if (id) unkeyedIds.add(id);
      } else if (entry && typeof entry === 'object') {
        const fileId = clean(entry.fileId);
        if (!fileId) continue;
        const previewKey = clean(entry.previewKey);
        if (previewKey) keyedPairs.push([fileId, previewKey]);
        else unkeyedIds.add(fileId);
      }
    }
    const targets = new Set();
    if (keyedPairs.length) {
      const { rows } = await database.query(
        `SELECT f.file_id FROM files f JOIN users u ON u.id = f.owner_id
         WHERE u.clerk_user_id = $1 AND f.state = 'pending_upload'
           AND f.data ? 'expressRendering'
           AND (f.data->'expressRendering'->>'sourceFileId', f.data->'expressRendering'->>'key')
             IN (SELECT s, k FROM unnest($2::text[], $3::text[]) AS t(s, k))`,
        [clerkSubject, keyedPairs.map(p => p[0]), keyedPairs.map(p => p[1])],
      );
      for (const row of rows) targets.add(row.file_id);
    }
    if (unkeyedIds.size) {
      const { rows } = await database.query(
        `SELECT f.file_id FROM files f JOIN users u ON u.id = f.owner_id
         WHERE u.clerk_user_id = $1 AND f.state = 'pending_upload'
           AND f.data ? 'expressRendering'
           AND f.data->'expressRendering'->>'sourceFileId' = ANY($2::text[])`,
        [clerkSubject, [...unkeyedIds]],
      );
      for (const row of rows) targets.add(row.file_id);
    }
    for (const fileId of targets) assertMaterialized(await materialize(fileId));
  }

  async function ensureReadyForOrderFlowRequest(requestId, clerkSubject) {
    if (!requestId || typeof requestId !== 'string' || requestId.includes('\0') || !clerkSubject) return;
    const { rows } = await database.query(
      `SELECT DISTINCT f.file_id FROM order_flow_requests r
       JOIN users u ON u.clerk_user_id = $2 AND (
         u.id = r.client_id OR u.id = r.supplier_id
         OR EXISTS (SELECT 1 FROM shop_memberships m WHERE m.user_id = u.id AND m.shop_id = r.supplier_id AND m.status = 'active')
       )
       CROSS JOIN LATERAL jsonb_array_elements(COALESCE(r.data->'job'->'files', '[]'::jsonb)) elem
       JOIN files f ON f.owner_id = r.client_id AND f.state = 'pending_upload' AND f.data ? 'expressRendering'
         AND f.data->'expressRendering'->>'sourceFileId' = elem->'file'->>'fileId'
       WHERE r.id = $1`,
      [requestId, clerkSubject],
    );
    for (const row of rows) assertMaterialized(await materialize(row.file_id));
  }

  async function ensureReadyForCart(cartId, clerkSubject) {
    if (!cartId || typeof cartId !== 'string' || cartId.includes('\0') || !clerkSubject) return;
    const { rows } = await database.query(
      `SELECT DISTINCT f.file_id FROM client_cart_lines l
       JOIN client_carts c ON c.id = l.cart_id
       JOIN users u ON u.id = c.client_id
       JOIN files f ON f.owner_id = c.client_id AND f.state = 'pending_upload' AND f.data ? 'expressRendering'
         AND (f.file_id = l.artwork_file_id OR f.file_id = l.express_print->>'outputFileId' OR f.data->'expressRendering'->>'sourceFileId' = l.artwork_file_id)
       WHERE c.id = $1 AND u.clerk_user_id = $2`,
      [cartId, clerkSubject],
    );
    for (const row of rows) assertMaterialized(await materialize(row.file_id));
  }

  async function drainOne() {
    const { rows } = await database.query(
      `SELECT file_id FROM files
       WHERE state = 'pending_upload' AND COALESCE(data->>'deleteRequestedAt', '') = ''
         AND COALESCE(data->>'deletedAt', '') = '' AND data ? 'expressRendering'
       ORDER BY position LIMIT 1`,
    );
    if (!rows.length) return false;
    const outcome = await materialize(rows[0].file_id);
    return outcome?.status === 'ready' || outcome?.status === 'failed' || outcome?.status === 'stale';
  }

  function drain() {
    if (draining) { wake = true; return draining; }
    draining = (async () => {
      try {
        let jobs = 0;
        do {
          wake = false;
          while (jobs < maxJobs && await drainOne()) jobs++;
        } while (wake && jobs < maxJobs);
      } finally { draining = null; }
    })();
    return draining;
  }

  function scheduleDrain() {
    if (draining) { wake = true; return; }
    if (deferredTimer) return;
    if (backgroundDelayMs <= 0) { void drain(); return; }
    deferredTimer = setTimeout(() => {
      deferredTimer = null;
      void drain().catch(() => {});
    }, backgroundDelayMs);
    deferredTimer.unref();
  }

  return { materialize, ensureReady, ensureReadyForSources, ensureReadyForCart, ensureReadyForOrderFlowRequest, drain, scheduleDrain };
}
