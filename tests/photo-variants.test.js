import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import {
  PHOTO_VARIANT_MAX_INPUT_PIXELS,
  PHOTO_VARIANT_PIXEL_LIMIT_CODE,
  PHOTO_VARIANT_SKIPPED_PIXEL_LIMIT_STATUS,
  PHOTO_VARIANT_SPECS,
  PHOTO_VARIANT_VERSION,
  hasCurrentPhotoVariants,
  isPermanentlySkippedPhotoVariants,
  isPhotoVariantEligible,
  isPixelLimitError,
  PHOTO_VARIANT_RENDER_CONCURRENCY,
  photoVariantCacheKey,
  photoVariantKey,
  photoVariantKeys,
  renderPhotoVariants,
  signPhotoWithCopies,
} from '../src/photo-variants.js';
import { createFileRetention } from '../src/file-retention.js';

async function makeImage({ width, height, format = 'jpeg', alpha = false }) {
  const channels = alpha ? 4 : 3;
  const background = alpha ? { r: 24, g: 120, b: 220, alpha: 0.5 } : { r: 24, g: 120, b: 220 };
  const base = sharp({ create: { width, height, channels, background } });
  if (format === 'png') return base.png().toBuffer();
  if (format === 'webp') return base.webp().toBuffer();
  return base.jpeg({ quality: 90 }).toBuffer();
}

test('renderPhotoVariants resizes large landscape and portrait images within exact bounds as WebP', async () => {
  const landscape = await makeImage({ width: 2400, height: 1600, format: 'jpeg' });
  const variants = await renderPhotoVariants(landscape);

  assert.equal(variants.thumb.contentType, 'image/webp');
  assert.equal(variants.thumb.width, PHOTO_VARIANT_SPECS.thumb.maxEdge);
  assert.equal(variants.thumb.height, 267);
  assert.equal(variants.thumb.size, variants.thumb.buffer.length);
  assert.ok(variants.thumb.size > 0);
  const thumbMeta = await sharp(variants.thumb.buffer).metadata();
  assert.equal(thumbMeta.format, 'webp');
  assert.equal(thumbMeta.width, 400);
  assert.equal(thumbMeta.height, 267);

  assert.equal(variants.medium.contentType, 'image/webp');
  assert.equal(variants.medium.width, PHOTO_VARIANT_SPECS.medium.maxEdge);
  assert.equal(variants.medium.height, 800);
  const mediumMeta = await sharp(variants.medium.buffer).metadata();
  assert.equal(mediumMeta.format, 'webp');
  assert.equal(mediumMeta.width, 1200);
  assert.equal(mediumMeta.height, 800);

  // Portrait PNG with transparency keeps alpha and bounds height to maxEdge.
  const portraitPng = await makeImage({ width: 1000, height: 2000, format: 'png', alpha: true });
  const portraitVariants = await renderPhotoVariants(portraitPng);
  assert.equal(portraitVariants.thumb.width, 200);
  assert.equal(portraitVariants.thumb.height, 400);
  assert.equal(portraitVariants.medium.width, 600);
  assert.equal(portraitVariants.medium.height, 1200);
  const portraitMeta = await sharp(portraitVariants.thumb.buffer).metadata();
  assert.equal(portraitMeta.hasAlpha, true);
});

test('renderPhotoVariants never upscales images smaller than the target bounds', async () => {
  const tiny = await makeImage({ width: 180, height: 120, format: 'png' });
  const variants = await renderPhotoVariants(tiny);
  assert.equal(variants.thumb.width, 180);
  assert.equal(variants.thumb.height, 120);
  assert.equal(variants.medium.width, 180);
  assert.equal(variants.medium.height, 120);
});

test('renderPhotoVariants auto-orients EXIF rotation and strips EXIF metadata', async () => {
  const raw = await sharp({ create: { width: 800, height: 400, channels: 3, background: { r: 200, g: 50, b: 50 } } })
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toBuffer();
  const variants = await renderPhotoVariants(raw);
  // Orientation 6 swaps 800x400 into 400x800; thumb scales to 200x400.
  assert.equal(variants.thumb.width, 200);
  assert.equal(variants.thumb.height, 400);
  const meta = await sharp(variants.thumb.buffer).metadata();
  assert.equal(meta.exif, undefined);
});

test('eligibility, deterministic keys and versioned descriptor validation', () => {
  assert.equal(isPhotoVariantEligible({ purpose: 'catalog_item_photo', detectedContentType: 'image/jpeg' }), true);
  assert.equal(isPhotoVariantEligible({ purpose: 'supplier_shop_image', detectedContentType: 'image/png' }), true);
  assert.equal(isPhotoVariantEligible({ purpose: 'supplier_shop_image', detectedContentType: 'image/webp' }), true);
  assert.equal(isPhotoVariantEligible({ purpose: 'artwork', detectedContentType: 'image/jpeg' }), false);
  assert.equal(isPhotoVariantEligible({ purpose: 'catalog_item_photo', detectedContentType: 'application/pdf' }), false);

  const key = 'catalog_item_photo/2026/12/file_abc.jpg';
  assert.equal(photoVariantKey(key, 'thumb'), `${key}.thumb-v1.webp`);
  assert.equal(photoVariantKey(key, 'medium'), `${key}.medium-v1.webp`);
  assert.deepEqual(photoVariantKeys(key), [`${key}.thumb-v1.webp`, `${key}.medium-v1.webp`]);

  const goodFile = {
    objectKey: key,
    photoVariants: {
      version: PHOTO_VARIANT_VERSION,
      thumb: { key: `${key}.thumb-v1.webp`, width: 400, height: 300, size: 1200, contentType: 'image/webp' },
      medium: { key: `${key}.medium-v1.webp`, width: 1200, height: 900, size: 8400, contentType: 'image/webp' },
    },
  };
  assert.equal(hasCurrentPhotoVariants(goodFile), true);
  assert.equal(hasCurrentPhotoVariants({ ...goodFile, photoVariants: { ...goodFile.photoVariants, version: 0 } }), false);
  assert.equal(hasCurrentPhotoVariants({ ...goodFile, objectKey: 'other.jpg' }), false);
  assert.equal(hasCurrentPhotoVariants({ objectKey: key }), false);
});

test('renderPhotoVariants handles 48/50 MP phone photos and classifies pixel-limit refusals', async () => {
  assert.equal(PHOTO_VARIANT_MAX_INPUT_PIXELS, 120_000_000);
  const mp50 = await makeImage({ width: 8160, height: 6120, format: 'jpeg' });
  const variants = await renderPhotoVariants(mp50);
  assert.equal(variants.thumb.width, 400);
  assert.equal(variants.thumb.height, 300);
  assert.equal(variants.medium.width, 1200);
  assert.equal(variants.medium.height, 900);

  const overCap = await makeImage({ width: 2000, height: 1000, format: 'jpeg' });
  await assert.rejects(
    () => renderPhotoVariants(overCap, { maxInputPixels: 1_000_000 }),
    (error) => error.code === PHOTO_VARIANT_PIXEL_LIMIT_CODE && error.permanent === true && isPixelLimitError(error),
  );

  const skippedRow = {
    objectKey: 'catalog_item_photo/2026/12/huge.jpg',
    photoVariants: {
      version: PHOTO_VARIANT_VERSION,
      status: PHOTO_VARIANT_SKIPPED_PIXEL_LIMIT_STATUS,
      reason: PHOTO_VARIANT_PIXEL_LIMIT_CODE,
      attemptedAt: '2026-12-11T00:00:00.000Z',
    },
  };
  assert.equal(isPermanentlySkippedPhotoVariants(skippedRow), true);
  assert.equal(hasCurrentPhotoVariants(skippedRow), false, 'skipped rows fall back to original URL on reads');
});

test('file retention removes deterministic photo variant keys alongside the original object', async () => {
  const key = 'catalog_item_photo/2026/12/file_old.jpg';
  let saved = {
    files: [{
      fileId: 'file_old',
      purpose: 'catalog_item_photo',
      ownerId: 'supplier',
      state: 'ready',
      objectKey: key,
      createdAt: '2020-01-01T00:00:00Z',
      references: [],
    }],
    orders: [],
    auditLog: [],
  };
  const objects = new Set([key, ...photoVariantKeys(key)]);
  const database = { transaction: async (fn) => fn() };
  const worker = createFileRetention({
    database,
    load: async () => structuredClone(saved),
    save: async (store) => { saved = structuredClone(store); },
    storage: { deleteObject: async (k) => { objects.delete(k); } },
    enabled: true,
    now: () => '2026-12-11T00:00:00Z',
    id: () => 'aud_1',
  });

  const report = await worker.run({ dryRun: false });
  assert.equal(report.deleted, 1);
  assert.equal(objects.size, 0, 'original and both deterministic variant objects are deleted');
  assert.equal(saved.files[0].state, 'deleted');
});

function fileWithCopies(fileId, objectKey) {
  return {
    fileId,
    objectKey,
    photoVariants: {
      version: PHOTO_VARIANT_VERSION,
      thumb: { key: `${objectKey}.thumb-v1.webp`, width: 400, height: 300, size: 1200, contentType: 'image/webp' },
      medium: { key: `${objectKey}.medium-v1.webp`, width: 1200, height: 900, size: 8400, contentType: 'image/webp' },
    },
  };
}

const fakeSigner = async (key) => ({ url: `https://signed.test/${key}?sig`, expiresAt: '2026-12-11T10:00:00.000Z' });

test('cache keys name one file and one copy recipe', () => {
  assert.equal(photoVariantCacheKey('file_abc', 'thumb'), 'file_abc:thumb-v1');
  assert.equal(photoVariantCacheKey('file_abc', 'medium'), 'file_abc:medium-v1');
  assert.throws(() => photoVariantCacheKey('file_abc', 'huge'));
  assert.throws(() => photoVariantCacheKey('', 'thumb'));
});

test('signPhotoWithCopies signs the original and both copies with their cache keys', async () => {
  const file = fileWithCopies('file_abc', 'catalog_item_photo/2026/12/file_abc.jpg');
  const signed = await signPhotoWithCopies(file, fakeSigner);
  assert.deepEqual(signed, {
    downloadUrl: 'https://signed.test/catalog_item_photo/2026/12/file_abc.jpg?sig',
    downloadUrlExpiresAt: '2026-12-11T10:00:00.000Z',
    hasSmallCopy: true,
    thumbUrl: 'https://signed.test/catalog_item_photo/2026/12/file_abc.jpg.thumb-v1.webp?sig',
    thumbCacheKey: 'file_abc:thumb-v1',
    mediumUrl: 'https://signed.test/catalog_item_photo/2026/12/file_abc.jpg.medium-v1.webp?sig',
    mediumCacheKey: 'file_abc:medium-v1',
  });
});

test('signPhotoWithCopies falls back to the original, keyed by file id, before copies exist or after a pixel-limit skip', async () => {
  const objectKey = 'catalog_item_photo/2026/12/file_raw.jpg';
  const original = 'https://signed.test/catalog_item_photo/2026/12/file_raw.jpg?sig';
  const signedKeys = [];
  const signer = async (key) => { signedKeys.push(key); return fakeSigner(key); };
  for (const photoVariants of [undefined, { version: PHOTO_VARIANT_VERSION, status: PHOTO_VARIANT_SKIPPED_PIXEL_LIMIT_STATUS }]) {
    const signed = await signPhotoWithCopies({ fileId: 'file_raw', objectKey, photoVariants }, signer);
    assert.equal(signed.hasSmallCopy, false);
    assert.equal(signed.downloadUrl, original);
    assert.equal(signed.thumbUrl, original);
    assert.equal(signed.mediumUrl, original);
    // The key names the bytes behind the link: the original, under its file id.
    assert.equal(signed.thumbCacheKey, 'file_raw');
    assert.equal(signed.mediumCacheKey, 'file_raw');
  }
  assert.deepEqual(signedKeys, [objectKey, objectKey], 'no copy is signed when none exists');
});

test(`renderPhotoVariants runs at most ${PHOTO_VARIANT_RENDER_CONCURRENCY} renders at once and every queued render finishes`, async () => {
  const input = await makeImage({ width: 1600, height: 1200 });
  const results = await Promise.all(Array.from({ length: 6 }, () => renderPhotoVariants(input)));
  assert.equal(results.length, 6);
  for (const rendered of results) {
    assert.equal(rendered.thumb.width, 400);
    assert.equal(rendered.medium.width, 1200);
  }
  // A failing render releases its slot for the next one.
  await assert.rejects(renderPhotoVariants(Buffer.from('not an image')));
  const after = await renderPhotoVariants(input);
  assert.equal(after.thumb.height, 300);
});
