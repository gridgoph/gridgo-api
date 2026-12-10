import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { saveFilePhotoVariants } from './postgres-store.js';

/**
 * Small photo copies for shop work photos and shop identity images (gridgo-client#560).
 *
 * Every `catalog_item_photo` and `supplier_shop_image` gets two EXIF-stripped,
 * auto-oriented WebP copies alongside its original object in MinIO:
 *
 * - `thumb`:  at most 400 px on the longest edge (grid tiles, shop panel preview, logo)
 * - `medium`: at most 1200 px on the longest edge (mobile full-screen photo view)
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
/** Guard libvips against decompression bombs (e.g. ~6300x6300 px). */
const MAX_INPUT_PIXELS = 40_000_000;

export const PHOTO_VARIANT_SPECS = Object.freeze({
  thumb: Object.freeze({ maxEdge: 400, quality: 78, suffix: 'thumb-v1.webp' }),
  medium: Object.freeze({ maxEdge: 1200, quality: 82, suffix: 'medium-v1.webp' }),
});

export const PHOTO_VARIANT_NAMES = Object.freeze(Object.keys(PHOTO_VARIANT_SPECS));

export function photoVariantKey(objectKey, variant) {
  const spec = PHOTO_VARIANT_SPECS[variant];
  if (!objectKey || !spec) throw new Error(`Unknown photo variant: ${variant}`);
  return `${objectKey}.${spec.suffix}`;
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

/**
 * Render `thumb` and `medium` WebP copies from a file path or Buffer.
 * Auto-orients EXIF rotation, strips metadata by default, preserves aspect
 * ratio and alpha transparency, and never enlarges smaller images.
 */
export async function renderPhotoVariants(input) {
  const out = {};
  for (const variant of PHOTO_VARIANT_NAMES) {
    const { maxEdge, quality } = PHOTO_VARIANT_SPECS[variant];
    const { data, info } = await sharp(input, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' })
      .rotate()
      .resize({ width: maxEdge, height: maxEdge, fit: 'inside', withoutEnlargement: true })
      .webp({ quality })
      .toBuffer({ resolveWithObject: true });
    out[variant] = {
      buffer: data,
      width: info.width,
      height: info.height,
      size: data.length,
      contentType: PHOTO_VARIANT_OUTPUT_CONTENT_TYPE,
    };
  }
  return out;
}

/** Render and store both copies in MinIO, returning the JSONB descriptor for `files.data`. */
export async function uploadPhotoVariants({ objectKey, input, storage, now = () => new Date().toISOString() }) {
  const rendered = await renderPhotoVariants(input);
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
 * One-time (and safely re-runnable) backfill for existing shop and listing photos.
 *
 * - Default `dryRun: true` inspects PostgreSQL only and writes nothing to MinIO or PostgreSQL.
 * - Already-backfilled files (matching current version and deterministic keys) are skipped.
 * - Never takes the global domain lock; updates each file row individually with a
 *   state/object_key guard so concurrent deletions or replacements are never overwritten.
 */
export async function backfillPhotoVariants({
  database,
  storage,
  dryRun = true,
  limit = null,
  now = () => new Date().toISOString(),
}) {
  if (limit !== null && (!Number.isInteger(limit) || limit < 1)) {
    throw new Error('limit must be a positive integer');
  }
  const { rows } = await database.query(
    `SELECT file_id, purpose, detected_content_type, size_bytes, object_key, data
       FROM files
      WHERE state = 'ready'
        AND object_key IS NOT NULL
        AND purpose = ANY($1::text[])
      ORDER BY created_at ASC, file_id ASC`,
    [PHOTO_VARIANT_PURPOSES],
  );

  const byPurpose = Object.fromEntries(PHOTO_VARIANT_PURPOSES.map((purpose) => [
    purpose,
    { scanned: 0, eligible: 0, skipped: 0, processed: 0, failed: 0 },
  ]));
  const report = {
    dryRun: Boolean(dryRun),
    scanned: 0,
    eligible: 0,
    skipped: 0,
    processed: 0,
    failed: 0,
    bytesOriginal: 0,
    bytesThumb: 0,
    bytesMedium: 0,
    byPurpose,
    errors: [],
  };

  for (const row of rows) {
    const file = {
      fileId: row.file_id,
      purpose: row.purpose,
      detectedContentType: row.detected_content_type,
      size: Number(row.size_bytes || 0),
      objectKey: row.object_key,
      photoVariants: row.data?.photoVariants ?? null,
    };
    const bucket = byPurpose[file.purpose];
    report.scanned += 1;
    bucket.scanned += 1;

    if (!isPhotoVariantEligible(file) || hasCurrentPhotoVariants(file)) {
      report.skipped += 1;
      bucket.skipped += 1;
      continue;
    }

    if (limit !== null && report.eligible >= limit) break;
    report.eligible += 1;
    bucket.eligible += 1;
    if (report.dryRun) continue;

    try {
      if (file.size > PHOTO_VARIANT_MAX_SOURCE_BYTES) {
        throw Object.assign(new Error('photo_source_too_large'), { code: 'photo_source_too_large' });
      }
      const stream = await storage.getObject(file.objectKey);
      const source = await readStreamBounded(stream, PHOTO_VARIANT_MAX_SOURCE_BYTES);
      const descriptor = await uploadPhotoVariants({ objectKey: file.objectKey, input: source, storage, now });
      const saved = await saveFilePhotoVariants(database, file.fileId, file.objectKey, descriptor);
      if (!saved) {
        // The file transitioned out of ready or changed objectKey mid-flight; remove what we wrote.
        await deletePhotoVariants(storage, file.objectKey).catch(() => {});
        report.skipped += 1;
        bucket.skipped += 1;
        report.eligible -= 1;
        bucket.eligible -= 1;
        continue;
      }
      report.processed += 1;
      bucket.processed += 1;
      report.bytesOriginal += source.length;
      report.bytesThumb += descriptor.thumb.size;
      report.bytesMedium += descriptor.medium.size;
    } catch (error) {
      report.failed += 1;
      bucket.failed += 1;
      report.errors.push({ fileId: file.fileId, code: sanitizeErrorCode(error) });
    }
  }

  return report;
}
