import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { saveFilePhotoVariants } from './postgres-store.js';

/**
 * Small photo copies for listing photos and shop identity images (gridgo-client#560).
 *
 * Every `catalog_item_photo` and `supplier_shop_image` gets two EXIF-stripped,
 * auto-oriented WebP copies alongside its original object in MinIO, on upload
 * (no release switch) and through the backfill for older rows:
 *
 * - `thumb`:  at most 400 px on the longest edge (grid tiles, shop panel preview, logo)
 * - `medium`: at most 1200 px on the longest edge (listing gallery, full-width photo)
 *
 * The original stays the full-screen zoom source.
 *
 * Keys are deterministic suffixes of the original `objectKey`, so upload
 * compensation, retention deletion and backfill reruns never orphan bytes.
 * Source images smaller than a target size are never upscaled.
 */

export const PHOTO_VARIANT_VERSION = 1;
export const PHOTO_VARIANT_PURPOSES = Object.freeze(['catalog_item_photo', 'supplier_shop_image']);
export const PHOTO_VARIANT_CONTENT_TYPES = Object.freeze(['image/jpeg', 'image/png', 'image/webp']);
export const PHOTO_VARIANT_OUTPUT_CONTENT_TYPE = 'image/webp';
/** Matches the 15 MiB policy cap on both purposes with headroom for legacy rows. */
export const PHOTO_VARIANT_MAX_SOURCE_BYTES = 20 * 1024 * 1024;
/** Allows 48/50 MP phone photos while still guarding libvips against decompression bombs. */
export const PHOTO_VARIANT_MAX_INPUT_PIXELS = 120_000_000;
export const PHOTO_VARIANT_TIMEOUT_SECONDS = 15;
export const PHOTO_VARIANT_PIXEL_LIMIT_CODE = 'photo_input_exceeds_pixel_limit';
export const PHOTO_VARIANT_SKIPPED_PIXEL_LIMIT_STATUS = 'skipped_pixel_limit';

// The suffix also identifies a copy in public URLs and ETags. Keep all
// three in step with descriptor freshness and the device cache key.
export const PHOTO_VARIANT_SPECS = Object.freeze({
  thumb: Object.freeze({ maxEdge: 400, quality: 78, suffix: `thumb-v${PHOTO_VARIANT_VERSION}.webp` }),
  medium: Object.freeze({ maxEdge: 1200, quality: 82, suffix: `medium-v${PHOTO_VARIANT_VERSION}.webp` }),
});

export const PHOTO_VARIANT_NAMES = Object.freeze(Object.keys(PHOTO_VARIANT_SPECS));
/** At most this many renders run at once in one process (uploads share one API process). */
export const PHOTO_VARIANT_RENDER_CONCURRENCY = 2;
export const PHOTO_VARIANT_BACKFILL_BATCH_SIZE = 100;

export function photoVariantKey(objectKey, variant) {
  const spec = PHOTO_VARIANT_SPECS[variant];
  if (!objectKey || !spec) throw new Error(`Unknown photo variant: ${variant}`);
  return `${objectKey}.${spec.suffix}`;
}

/**
 * The client's cache key for one copy: the file id plus the copy's recipe.
 * A file id names one stored object that is never rewritten, and a recipe
 * change bumps the version, so the bytes behind a key never change.
 */
export function photoVariantCacheKey(fileId, variant) {
  if (!fileId || !PHOTO_VARIANT_SPECS[variant]) throw new Error(`Unknown photo variant: ${variant}`);
  return `${fileId}:${variant}-v${PHOTO_VARIANT_VERSION}`;
}

export function photoVariantKeys(objectKey) {
  if (!objectKey) return [];
  return PHOTO_VARIANT_NAMES.map((variant) => photoVariantKey(objectKey, variant));
}

export function isPhotoVariantEligible(file) {
  return Boolean(
    file
    && PHOTO_VARIANT_PURPOSES.includes(file.purpose)
    && PHOTO_VARIANT_CONTENT_TYPES.includes(file.detectedContentType),
  );
}

export function isPixelLimitError(error) {
  return error?.code === PHOTO_VARIANT_PIXEL_LIMIT_CODE
    || /pixel limit/i.test(String(error?.message || ''));
}

function validVariantDescriptor(descriptor, expectedKey) {
  return Boolean(
    descriptor
    && typeof descriptor === 'object'
    && descriptor.key === expectedKey
    && descriptor.contentType === PHOTO_VARIANT_OUTPUT_CONTENT_TYPE
    && Number.isInteger(descriptor.width) && descriptor.width > 0
    && Number.isInteger(descriptor.height) && descriptor.height > 0
    && Number.isInteger(descriptor.size) && descriptor.size > 0,
  );
}

export function hasCurrentPhotoVariants(file) {
  if (!file?.objectKey || file.photoVariants?.version !== PHOTO_VARIANT_VERSION) return false;
  return PHOTO_VARIANT_NAMES.every((variant) =>
    validVariantDescriptor(file.photoVariants[variant], photoVariantKey(file.objectKey, variant)));
}

/** True when the backfill permanently skipped this row because it exceeded the pixel cap. */
export function isPermanentlySkippedPhotoVariants(file) {
  return file?.photoVariants?.version === PHOTO_VARIANT_VERSION
    && file?.photoVariants?.status === PHOTO_VARIANT_SKIPPED_PIXEL_LIMIT_STATUS;
}

let activeRenders = 0;
const waitingRenders = [];

/** Bound concurrent renders in this process, so a burst of uploads cannot take every core. */
async function withRenderSlot(work) {
  if (activeRenders >= PHOTO_VARIANT_RENDER_CONCURRENCY) {
    await new Promise((resolve) => waitingRenders.push(resolve));
  } else {
    activeRenders += 1;
  }
  try {
    return await work();
  } finally {
    const next = waitingRenders.shift();
    if (next) next();
    else activeRenders -= 1;
  }
}

/**
 * Signed links for one stored photo: the original (`downloadUrl`, the
 * full-screen zoom source) plus `thumbUrl` and `mediumUrl`.
 *
 * Before a file has copies (not backfilled yet, or permanently skipped for its
 * pixel count) `thumbUrl` and `mediumUrl` are the original's link and their
 * cache keys are the bare file id, so a cache key always names the bytes its
 * link returns. All three links are signed together and share
 * `downloadUrlExpiresAt`.
 */
export async function signPhotoWithCopies(file, presignGet) {
  const hasCopies = hasCurrentPhotoVariants(file);
  const [original, thumb, medium] = await Promise.all([
    presignGet(file.objectKey),
    hasCopies ? presignGet(photoVariantKey(file.objectKey, 'thumb')) : null,
    hasCopies ? presignGet(photoVariantKey(file.objectKey, 'medium')) : null,
  ]);
  return photoLinks(file, original, thumb?.url, medium?.url, hasCopies);
}

export function photoLinks(file, original, thumbUrl, mediumUrl, hasCopies = hasCurrentPhotoVariants(file)) {
  return {
    downloadUrl: original.url,
    downloadUrlExpiresAt: original.expiresAt,
    hasSmallCopy: hasCopies,
    thumbUrl: hasCopies ? thumbUrl : original.url,
    thumbCacheKey: hasCopies ? photoVariantCacheKey(file.fileId, 'thumb') : file.fileId,
    mediumUrl: hasCopies ? mediumUrl : original.url,
    mediumCacheKey: hasCopies ? photoVariantCacheKey(file.fileId, 'medium') : file.fileId,
  };
}

/**
 * Render `thumb` and `medium` WebP copies from a file path or Buffer in one
 * shared decode pipeline. Auto-orients EXIF rotation, strips metadata by
 * default, preserves aspect ratio and alpha transparency, and never enlarges
 * smaller images.
 */
export async function renderPhotoVariants(
  input,
  { maxInputPixels = PHOTO_VARIANT_MAX_INPUT_PIXELS, timeoutSeconds = PHOTO_VARIANT_TIMEOUT_SECONDS } = {},
) {
  try {
    return await withRenderSlot(() => renderOnce(input, { maxInputPixels, timeoutSeconds }));
  } catch (error) {
    if (isPixelLimitError(error)) {
      throw Object.assign(new Error(PHOTO_VARIANT_PIXEL_LIMIT_CODE), {
        code: PHOTO_VARIANT_PIXEL_LIMIT_CODE,
        permanent: true,
      });
    }
    throw error;
  }
}

async function renderOnce(input, { maxInputPixels, timeoutSeconds }) {
  const base = sharp(input, { limitInputPixels: maxInputPixels, failOn: 'error' })
    .timeout({ seconds: timeoutSeconds })
    .rotate();
  const entries = await Promise.all(PHOTO_VARIANT_NAMES.map(async (variant) => {
    const { maxEdge, quality } = PHOTO_VARIANT_SPECS[variant];
    const { data, info } = await base
      .clone()
      .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true })
      .webp({ quality })
      .toBuffer({ resolveWithObject: true });
    return [variant, {
      buffer: data,
      width: info.width,
      height: info.height,
      size: data.length,
      contentType: PHOTO_VARIANT_OUTPUT_CONTENT_TYPE,
    }];
  }));
  return Object.fromEntries(entries);
}

/** Render and store both copies in MinIO, returning the JSONB descriptor for `files.data`. */
export async function uploadPhotoVariants({
  objectKey,
  input,
  storage,
  maxInputPixels = PHOTO_VARIANT_MAX_INPUT_PIXELS,
  timeoutSeconds = PHOTO_VARIANT_TIMEOUT_SECONDS,
  now = () => new Date().toISOString(),
}) {
  const rendered = await renderPhotoVariants(input, { maxInputPixels, timeoutSeconds });
  const descriptor = { version: PHOTO_VARIANT_VERSION, generatedAt: now() };
  for (const variant of PHOTO_VARIANT_NAMES) {
    const item = rendered[variant];
    const key = photoVariantKey(objectKey, variant);
    const sha256 = createHash('sha256').update(item.buffer).digest('hex');
    await storage.putObject({
      key,
      body: item.buffer,
      size: item.size,
      sha256,
      contentType: item.contentType,
    });
    descriptor[variant] = {
      key,
      width: item.width,
      height: item.height,
      size: item.size,
      contentType: item.contentType,
    };
  }
  return descriptor;
}

/** Delete deterministic variant objects from storage. Missing keys are ignored by storage. */
export async function deletePhotoVariants(storage, objectKey) {
  if (!objectKey) return;
  for (const key of photoVariantKeys(objectKey)) {
    await storage.deleteObject(key);
  }
}

async function readStreamBounded(stream, maxBytes, timeoutMs = 30_000) {
  const chunks = [];
  let total = 0;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(Object.assign(new Error('photo_source_timeout'), { code: 'photo_source_timeout' })), timeoutMs);
  timer.unref?.();
  try {
    for await (const chunk of stream) {
      if (controller.signal.aborted) throw controller.signal.reason;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        stream.destroy?.();
        throw Object.assign(new Error('photo_source_too_large'), { code: 'photo_source_too_large' });
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total);
  } finally {
    clearTimeout(timer);
  }
}

function sanitizeErrorCode(error) {
  const raw = error?.code || error?.name || 'photo_variant_failed';
  return String(raw).replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 64) || 'photo_variant_failed';
}

/**
 * Backfill for existing listing photos and shop images; safe to re-run and to stop at any time.
 *
 * - Default `dryRun: true` inspects PostgreSQL only and writes nothing to MinIO or PostgreSQL.
 * - Reads `files` in keyset pages of `batchSize` rows (oldest first), so memory stays
 *   bounded whatever the photo count.
 * - Renders one photo at a time. Each finished photo commits on its own, so a stopped
 *   run loses nothing and the next run resumes where it stopped: rows that already
 *   carry current v1 descriptors, or a permanent `skipped_pixel_limit` marker, are skipped.
 * - Rows that hit a permanent pixel-limit refusal during `--execute` are marked
 *   `skipped_pixel_limit` so later runs (and `--limit N` batches) skip them without retrying.
 * - `pauseMs` sleeps between rendered photos, leaving the CPU to the API.
 * - Never takes the global domain lock; updates each file row individually with a
 *   state/object_key guard so concurrent deletions or replacements are never overwritten.
 */
export async function backfillPhotoVariants({
  database,
  storage,
  dryRun = true,
  limit = null,
  batchSize = PHOTO_VARIANT_BACKFILL_BATCH_SIZE,
  pauseMs = 0,
  maxInputPixels = PHOTO_VARIANT_MAX_INPUT_PIXELS,
  now = () => new Date().toISOString(),
  clock = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  onProgress = null,
}) {
  if (limit !== null && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error('limit must be a positive integer');
  }
  if (!Number.isInteger(batchSize) || batchSize < 1) throw new Error('batchSize must be a positive integer');
  if (!Number.isInteger(pauseMs) || pauseMs < 0) throw new Error('pauseMs must be a non-negative integer');
  const startedAt = clock();

  const byPurpose = Object.fromEntries(PHOTO_VARIANT_PURPOSES.map((purpose) => [
    purpose,
    { scanned: 0, eligible: 0, skipped: 0, skippedPixelLimit: 0, processed: 0, failed: 0 },
  ]));
  const report = {
    dryRun: Boolean(dryRun),
    scanned: 0,
    eligible: 0,
    eligibleBytes: 0,
    skipped: 0,
    skippedPixelLimit: 0,
    processed: 0,
    failed: 0,
    bytesOriginal: 0,
    bytesThumb: 0,
    bytesMedium: 0,
    batches: 0,
    elapsedMs: 0,
    renderMs: 0,
    msPerProcessedPhoto: null,
    byPurpose,
    errors: [],
  };

  let cursor = null;
  let stop = false;
  let rendered = 0;
  while (!stop) {
    // created_at is read back as text so the keyset keeps its microseconds.
    const { rows } = await database.query(
      `SELECT file_id, purpose, detected_content_type, size_bytes, object_key,
              data->'photoVariants' AS photo_variants, created_at::text AS created_at_cursor
         FROM files
        WHERE state = 'ready'
          AND object_key IS NOT NULL
          AND purpose = ANY($1::text[])
          AND ($2::timestamptz IS NULL OR (created_at, file_id) > ($2::timestamptz, $3::text))
        ORDER BY created_at ASC, file_id ASC
        LIMIT $4`,
      [PHOTO_VARIANT_PURPOSES, cursor?.createdAt ?? null, cursor?.fileId ?? null, batchSize],
    );
    if (!rows.length) break;
    report.batches += 1;
    cursor = { createdAt: rows.at(-1).created_at_cursor, fileId: rows.at(-1).file_id };
    if (rows.length < batchSize) stop = true;

    for (const row of rows) {
      const file = {
        fileId: row.file_id,
        purpose: row.purpose,
        detectedContentType: row.detected_content_type,
        size: Number(row.size_bytes || 0),
        objectKey: row.object_key,
        photoVariants: row.photo_variants ?? null,
      };
      const bucket = byPurpose[file.purpose];
      report.scanned += 1;
      bucket.scanned += 1;

      if (!isPhotoVariantEligible(file) || hasCurrentPhotoVariants(file) || isPermanentlySkippedPhotoVariants(file)) {
        report.skipped += 1;
        bucket.skipped += 1;
        if (isPermanentlySkippedPhotoVariants(file)) {
          report.skippedPixelLimit += 1;
          bucket.skippedPixelLimit += 1;
        }
        continue;
      }

      if (limit !== null && report.eligible >= limit) {
        stop = true;
        break;
      }
      report.eligible += 1;
      report.eligibleBytes += file.size;
      bucket.eligible += 1;
      if (report.dryRun) continue;

      if (rendered > 0 && pauseMs > 0) await sleep(pauseMs);
      rendered += 1;
      const renderStartedAt = clock();
      try {
        if (file.size > PHOTO_VARIANT_MAX_SOURCE_BYTES) {
          throw Object.assign(new Error('photo_source_too_large'), { code: 'photo_source_too_large' });
        }
        const stream = await storage.getObject(file.objectKey);
        const source = await readStreamBounded(stream, PHOTO_VARIANT_MAX_SOURCE_BYTES);
        const descriptor = await uploadPhotoVariants({
          objectKey: file.objectKey,
          input: source,
          storage,
          maxInputPixels,
          now,
        });
        const saved = await saveFilePhotoVariants(database, file.fileId, file.objectKey, descriptor);
        if (!saved) {
          // The file transitioned out of ready or changed objectKey mid-flight; remove what we wrote.
          await deletePhotoVariants(storage, file.objectKey).catch(() => {});
          report.skipped += 1;
          bucket.skipped += 1;
          report.eligible -= 1;
          report.eligibleBytes -= file.size;
          bucket.eligible -= 1;
          continue;
        }
        report.processed += 1;
        bucket.processed += 1;
        report.bytesOriginal += source.length;
        report.bytesThumb += descriptor.thumb.size;
        report.bytesMedium += descriptor.medium.size;
      } catch (error) {
        if (isPixelLimitError(error)) {
          const marker = {
            version: PHOTO_VARIANT_VERSION,
            status: PHOTO_VARIANT_SKIPPED_PIXEL_LIMIT_STATUS,
            reason: PHOTO_VARIANT_PIXEL_LIMIT_CODE,
            attemptedAt: now(),
          };
          await saveFilePhotoVariants(database, file.fileId, file.objectKey, marker);
          report.skipped += 1;
          bucket.skipped += 1;
          report.skippedPixelLimit += 1;
          bucket.skippedPixelLimit += 1;
          continue;
        }
        report.failed += 1;
        bucket.failed += 1;
        report.errors.push({ fileId: file.fileId, code: sanitizeErrorCode(error) });
      } finally {
        report.renderMs += clock() - renderStartedAt;
      }
    }
    onProgress?.({ batches: report.batches, scanned: report.scanned, processed: report.processed, failed: report.failed });
  }

  report.elapsedMs = clock() - startedAt;
  report.msPerProcessedPhoto = report.processed ? Math.round(report.renderMs / report.processed) : null;
  return report;
}
