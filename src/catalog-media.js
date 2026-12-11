import { pipeline } from 'node:stream/promises';
import { approvedCatalogView } from './catalog-review-state.js';
import { reviewCatalogView } from './review-data.js';
import { publicCatalogMediaFile } from './supplier-catalog.js';
import {
  hasCurrentPhotoVariants, isPhotoVariantEligible, photoLinks,
  PHOTO_VARIANT_NAMES, PHOTO_VARIANT_SPECS, photoVariantKey,
} from './photo-variants.js';

const EXTENSIONS = { 'image/jpeg': 'jpeg', 'image/png': 'png', 'image/webp': 'webp' };
const FILE_ID = /^[a-zA-Z0-9_-]{1,128}$/;
const REFRESH_MS = 5 * 60 * 1000;
const CACHE_POLICY = 'public, no-cache, max-age=0, must-revalidate';

export function catalogMediaOrigin(env) {
  const value = env.GRIDGO_CATALOG_MEDIA_ORIGIN?.trim().replace(/\/+$/, '');
  if (!value) return null;
  const url = new URL(value);
  if (url.origin !== value || !(url.protocol === 'https:' || (url.protocol === 'http:' && env.NODE_ENV !== 'production'))) {
    throw new Error('GRIDGO_CATALOG_MEDIA_ORIGIN must be an API origin (HTTPS in production)');
  }
  return value;
}

// Always take the anonymous view, even for a staff preview or a private cart.
// A scoped read without enough catalogue facts keeps the existing signed URL.
function anonymousView(store) {
  return approvedCatalogView(reviewCatalogView(store, null));
}

function visiblePhoto(view, fileId) {
  const file = publicCatalogMediaFile(view, fileId);
  if (!isPhotoVariantEligible(file) || file.deletedAt || file.deleteRequestedAt) return null;
  if (file.purpose === 'supplier_shop_image' && !view.supplierShopMedia.some(
    row => row.fileId === fileId && ['logo', 'cover'].includes(row.slot),
  )) return null;
  return file;
}

function originalName(file) {
  return `original.${EXTENSIONS[file.detectedContentType]}`;
}

export function catalogMediaLinks(store, origin) {
  if (!origin) return;
  let view;
  const links = new Map();
  return fileId => {
    if (!FILE_ID.test(fileId)) return null;
    if (links.has(fileId)) return links.get(fileId);
    view ??= anonymousView(store);
    const file = visiblePhoto(view, fileId);
    const base = `${origin}/catalog/media/${fileId}/`;
    // Keep a refresh time for released clients. Visibility is checked at every
    // read, independently of this hint, and the URL has no signing timestamp.
    const result = file && photoLinks(file, {
      url: base + originalName(file), expiresAt: new Date(Date.now() + REFRESH_MS).toISOString(),
    }, base + PHOTO_VARIANT_SPECS.thumb.suffix, base + PHOTO_VARIANT_SPECS.medium.suffix);
    links.set(fileId, result);
    return result;
  };
}

export async function serveCatalogMedia(req, res, pathname, { load, storage, send }) {
  const [, , , fileId, name, extra] = pathname.split('/');
  const missing = () => send(res, 404, { error: 'catalog_media_not_found' });
  if (extra !== undefined || !FILE_ID.test(fileId)) return missing();
  const variant = PHOTO_VARIANT_NAMES.find(key => PHOTO_VARIANT_SPECS[key].suffix === name);
  if (!variant && !/^original\.(jpeg|png|webp)$/.test(name)) return missing();

  const file = visiblePhoto(anonymousView(await load(fileId)), fileId);
  if (!file || (variant ? !hasCurrentPhotoVariants(file) : name !== originalName(file))) return missing();

  // Immutable file IDs and versioned copy recipes identify the bytes. Never
  // answer a conditional GET before checking today's publication and slot.
  const etag = `"${fileId}/${name}"`;
  const headers = { ...res.gridgoCorsHeaders, 'Cache-Control': CACHE_POLICY, ETag: etag };
  const matches = req.headers['if-none-match']?.split(',').some(value =>
    value.trim() === '*' || value.trim().replace(/^W\//, '') === etag);
  if (matches) {
    res.writeHead(304, headers);
    return res.end();
  }

  const descriptor = variant ? file.photoVariants[variant] : file;
  const key = variant ? photoVariantKey(file.objectKey, variant) : file.objectKey;
  const stream = req.method === 'HEAD' ? null : await storage.getObject(key);
  res.writeHead(200, {
    ...headers, 'Content-Type': variant ? descriptor.contentType : file.detectedContentType,
    'Content-Length': descriptor.size, 'X-Content-Type-Options': 'nosniff',
  });
  if (!stream) return res.end();
  await pipeline(stream, res);
}
