import { templatePhotoKey } from './product-template-media.js';
import { signPhotoWithCopies } from './photo-variants.js';
/**
 * Attach public or short-lived signed download URLs to catalog sample photos.
 *
 * Public catalog and match payloads carry photos with `fileId` and a metadata
 * `url` (`/catalog/media/:fileId`). That path is not image bytes — the client
 * needs `downloadUrl`. Keep this walk cheap: decorate whatever photo
 * stubs are already on the response; do not re-hydrate shops.
 *
 * Every linked stored photo also carries `thumbUrl` / `mediumUrl` (400 px and
 * 1200 px WebP copies, or the original until the copies exist), their stable
 * `thumbCacheKey` / `mediumCacheKey`, and `hasSmallCopy`; see
 * `signPhotoWithCopies` and docs/STORAGE_API.md#small-photo-copies.
 */

function collectShopItems(shop, items) {
  for (const service of shop?.services || []) {
    for (const item of service.items || []) {
      if (item?.photos) items.push(item);
    }
  }
}

/** Catalog items that already carry a photos array on this response body. */
export function catalogItemsWithPhotos(body) {
  const items = [];
  if (body?.item?.photos) items.push(body.item);
  if (Array.isArray(body?.items)) {
    for (const item of body.items) {
      if (item?.photos) items.push(item);
      else if (item?.item?.photos) items.push(item.item);
    }
  }
  for (const listings of [body?.listings, body?.otherListings, body?.productTypes]) {
    for (const item of listings || []) {
      if (item?.photos) items.push(item);
    }
  }
  if (Array.isArray(body?.cart?.lines)) {
    for (const line of body.cart.lines) {
      if (line?.listing?.photos) items.push(line.listing);
    }
  }
  for (const template of body?.templates || []) if (template?.stockPhotos) items.push({ photos: template.stockPhotos });
  // GET /catalog/shops/:id is `{ shop: { services: [ { items } ] } }`.
  // Without this walk the client category wall gets fileId but no downloadUrl,
  // so every tile reads "No sample".
  if (body?.shop) collectShopItems(body.shop, items);
  if (Array.isArray(body?.shops)) {
    for (const shop of body.shops) collectShopItems(shop, items);
  }
  // Express printer cards carry the shop logo in the same photo stub shape.
  for (const shop of [body?.shop, ...(Array.isArray(body?.shops) ? body.shops : [])]) {
    if (shop?.logo?.fileId) items.push({ photos: [shop.logo] });
  }
  for (const order of [body?.order, ...(Array.isArray(body?.orders) ? body.orders : [])]) {
    if (order?.logo?.fileId) items.push({ photos: [order.logo] });
  }
  return items;
}

/**
 * @param {object} store
 * @param {object} body response body that may nest catalog items
 * @param {{ findFile: Function, publicLinks?: Function, presignGet: (key: string) => Promise<{ url: string, expiresAt: string }> }} deps
 */
export async function decorateCatalogPhotoUrls(store, body, { findFile, presignGet, publicLinks }) {
  // Shop boards historically carry metadata only for logo and cover. Add
  // byte links here only when the anonymous catalogue can serve them.
  if (publicLinks) {
    for (const shop of [body?.shop, ...(Array.isArray(body?.shops) ? body.shops : [])]) {
      for (const media of shop?.media || []) Object.assign(media, publicLinks(media.fileId));
    }
  }
  for (const item of catalogItemsWithPhotos(body)) {
    for (const photo of item.photos || []) {
      const file = photo.fileId ? findFile(store, photo.fileId) : null;
      try {
        if (file?.objectKey) {
          Object.assign(photo, publicLinks?.(file.fileId) ?? await signPhotoWithCopies(file, presignGet));
          continue;
        }
        // A GRIDGO stock photo has no stored file and no copies.
        const key = templatePhotoKey(photo.url);
        if (!key) continue;
        const signed = await presignGet(key);
        Object.assign(photo, {
          downloadUrl: signed.url,
          downloadUrlExpiresAt: signed.expiresAt,
          hasSmallCopy: false,
          thumbUrl: signed.url,
          thumbCacheKey: null,
          mediumUrl: signed.url,
          mediumCacheKey: null,
        });
      } catch {
        // Keep fileId as the identity even if signing is unavailable.
      }
    }
  }
}
