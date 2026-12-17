import test from "node:test";
import assert from "node:assert/strict";

import {
  catalogItemsWithPhotos,
  decorateCatalogPhotoUrls,
} from "../src/catalog-photo-urls.js";

test("catalogItemsWithPhotos walks match listings and cart line listings", () => {
  const listing = { id: "sci_a", photos: [{ fileId: "file_a" }] };
  const cartListing = { id: "sci_b", photos: [{ fileId: "file_b" }] };
  const collected = catalogItemsWithPhotos({
    listings: [listing],
    cart: { lines: [{ listing: cartListing }, { listing: { id: "stub" } }] },
  });
  assert.deepEqual(collected.map((item) => item.id), ["sci_a", "sci_b"]);
});

test("catalogItemsWithPhotos walks a staff index row's listing", () => {
  const listing = { id: "sci_sticker", photos: [{ fileId: "file_sticker" }] };
  const collected = catalogItemsWithPhotos({
    items: [{ shop: { supplierId: "shop", shopName: "Metre Press" }, item: listing }],
  });
  assert.deepEqual(collected.map((item) => item.id), ["sci_sticker"]);
});

test("catalogItemsWithPhotos walks a shop board's service items", () => {
  const collected = catalogItemsWithPhotos({
    shop: {
      supplierId: "user_lovis_printshop",
      services: [
        {
          id: "svc",
          items: [
            { id: "sci_flyers", photos: [{ fileId: "file_flyers" }] },
            { id: "sci_empty" },
          ],
        },
      ],
    },
  });
  assert.deepEqual(collected.map((item) => item.id), ["sci_flyers"]);
});

test("decorateCatalogPhotoUrls signs match listing photos without re-hydrating shops", async () => {
  const store = {
    files: [
      { fileId: "file_quickprint_flyers", objectKey: "dev/davao_quickprint/lst_flyers.jpg" },
    ],
  };
  const body = {
    shop: { supplierId: "user_davao_quickprint", shopName: "Davao Quickprint" },
    listings: [
      {
        id: "sci_davao_quickprint_flyers",
        name: "Flyers",
        photos: [
          {
            fileId: "file_quickprint_flyers",
            sortOrder: 0,
            altText: "Flyers",
            url: "/catalog/media/file_quickprint_flyers",
          },
        ],
      },
    ],
  };

  await decorateCatalogPhotoUrls(store, body, {
    findFile: (s, fileId) => s.files.find((row) => row.fileId === fileId),
    presignGet: async (key) => ({
      url: `https://signed.example/${key}?sig=1`,
      expiresAt: "2026-08-24T22:00:00.000Z",
    }),
  });

  const photo = body.listings[0].photos[0];
  assert.equal(photo.downloadUrl, "https://signed.example/dev/davao_quickprint/lst_flyers.jpg?sig=1");
  assert.equal(photo.downloadUrlExpiresAt, "2026-08-24T22:00:00.000Z");
  // Metadata url stays; clients must not treat it as image bytes.
  assert.equal(photo.url, "/catalog/media/file_quickprint_flyers");
});

test("decorateCatalogPhotoUrls keeps fileId when signing fails", async () => {
  const store = {
    files: [{ fileId: "file_a", objectKey: "missing.jpg" }],
  };
  const body = {
    listings: [{ id: "sci_a", photos: [{ fileId: "file_a", url: "/catalog/media/file_a" }] }],
  };
  await decorateCatalogPhotoUrls(store, body, {
    findFile: (s, fileId) => s.files.find((row) => row.fileId === fileId),
    presignGet: async () => {
      throw new Error("storage unavailable");
    },
  });
  assert.equal(body.listings[0].photos[0].downloadUrl, undefined);
  assert.equal(body.listings[0].photos[0].fileId, "file_a");
});

test("otherListings photos get the same signed URL decoration", async () => {
  const body = { otherListings: [{ photos: [{ fileId: "opaque", url: "/catalog/media/opaque" }] }] };
  await decorateCatalogPhotoUrls({}, body, {
    findFile: () => ({ objectKey: "private-key" }),
    presignGet: async () => ({ url: "https://signed.test/photo", expiresAt: "soon" }),
  });
  assert.equal(body.otherListings[0].photos[0].downloadUrl, "https://signed.test/photo");
});

test('client order shop logos use the existing private signer on detail and list payloads',async()=>{
 const body={order:{logo:{fileId:'logo',url:'/catalog/media/logo'}},orders:[{logo:{fileId:'logo',url:'/catalog/media/logo'}}]};
 await decorateCatalogPhotoUrls({},body,{findFile:()=>({objectKey:'private/logo'}),presignGet:async()=>({url:'https://signed.test/logo',expiresAt:'expiry'})});
 for(const order of [body.order,...body.orders]) {
  assert.equal(order.logo.downloadUrl,'https://signed.test/logo');assert.equal(order.logo.downloadUrlExpiresAt,'expiry');
 }
});

const COPY_SIGNER = {
  findFile: (s, fileId) => s.files.find((row) => row.fileId === fileId),
  presignGet: async (key) => ({ url: `https://signed.test/${key}?sig`, expiresAt: "2026-12-11T10:00:00.000Z" }),
};

function storedPhoto(fileId, { copies }) {
  const objectKey = `catalog_item_photo/2026/12/${fileId}.jpg`;
  return {
    fileId,
    objectKey,
    ...(copies ? {
      photoVariants: {
        version: 1,
        thumb: { key: `${objectKey}.thumb-v1.webp`, width: 400, height: 300, size: 9000, contentType: "image/webp" },
        medium: { key: `${objectKey}.medium-v1.webp`, width: 1200, height: 900, size: 60000, contentType: "image/webp" },
      },
    } : {}),
  };
}

test("catalogue photos carry thumbUrl and mediumUrl with cache keys, falling back to the original without copies", async () => {
  const store = { files: [storedPhoto("file_done", { copies: true }), storedPhoto("file_waiting", { copies: false })] };
  const photo = (fileId) => ({ fileId, sortOrder: 0, url: `/catalog/media/${fileId}` });
  // Featured prints (items), a shop board (shop.services[].items), match listings and a cart line in one walk.
  const body = {
    items: [{ id: "featured", photos: [photo("file_done")] }],
    shop: { services: [{ items: [{ id: "board", photos: [photo("file_waiting"), photo("file_done")] }] }] },
    listings: [{ id: "match", photos: [photo("file_done")] }],
    cart: { lines: [{ listing: { id: "line", photos: [photo("file_waiting")] } }] },
  };
  await decorateCatalogPhotoUrls(store, body, COPY_SIGNER);

  const done = body.items[0].photos[0];
  assert.equal(done.downloadUrl, "https://signed.test/catalog_item_photo/2026/12/file_done.jpg?sig");
  assert.equal(done.downloadUrlExpiresAt, "2026-12-11T10:00:00.000Z");
  assert.equal(done.hasSmallCopy, true);
  assert.equal(done.thumbUrl, "https://signed.test/catalog_item_photo/2026/12/file_done.jpg.thumb-v1.webp?sig");
  assert.equal(done.thumbCacheKey, "file_done:thumb-v1");
  assert.equal(done.mediumUrl, "https://signed.test/catalog_item_photo/2026/12/file_done.jpg.medium-v1.webp?sig");
  assert.equal(done.mediumCacheKey, "file_done:medium-v1");
  assert.equal(done.url, "/catalog/media/file_done", "metadata url is unchanged");
  assert.deepEqual(body.shop.services[0].items[0].photos[1], { ...photo("file_done"), ...done, sortOrder: 0 });
  assert.equal(body.listings[0].photos[0].thumbCacheKey, "file_done:thumb-v1");

  for (const waiting of [body.shop.services[0].items[0].photos[0], body.cart.lines[0].listing.photos[0]]) {
    assert.equal(waiting.hasSmallCopy, false);
    assert.equal(waiting.thumbUrl, waiting.downloadUrl);
    assert.equal(waiting.mediumUrl, waiting.downloadUrl);
    assert.equal(waiting.thumbCacheKey, "file_waiting");
    assert.equal(waiting.mediumCacheKey, "file_waiting");
  }
});

test("shop and order logos carry small copies too; GRIDGO stock photos have no cache key", async () => {
  const logo = storedPhoto("file_logo", { copies: true });
  const store = { files: [logo] };
  const body = {
    shops: [{ logo: { fileId: "file_logo", url: "/catalog/media/file_logo" } }],
    order: { logo: { fileId: "file_logo", url: "/catalog/media/file_logo" } },
    templates: [{ stockPhotos: [{ url: "/product-template-photos/lst_tarpaulins_outdoor_banners.jpg" }] }],
  };
  await decorateCatalogPhotoUrls(store, body, COPY_SIGNER);
  for (const signed of [body.shops[0].logo, body.order.logo]) {
    assert.equal(signed.thumbCacheKey, "file_logo:thumb-v1");
    assert.match(signed.thumbUrl, /file_logo\.jpg\.thumb-v1\.webp/);
    assert.match(signed.downloadUrl, /file_logo\.jpg\?sig$/);
  }
  const stock = body.templates[0].stockPhotos[0];
  assert.equal(stock.downloadUrl, "https://signed.test/reference/product-templates/lst_tarpaulins_outdoor_banners.jpg?sig");
  assert.equal(stock.hasSmallCopy, false);
  assert.equal(stock.thumbUrl, stock.downloadUrl);
  assert.equal(stock.mediumUrl, stock.downloadUrl);
  assert.equal(stock.thumbCacheKey, null);
  assert.equal(stock.mediumCacheKey, null);
});

test("a signing failure leaves no partial copy links", async () => {
  const store = { files: [storedPhoto("file_done", { copies: true })] };
  const body = { listings: [{ photos: [{ fileId: "file_done", url: "/catalog/media/file_done" }] }] };
  await decorateCatalogPhotoUrls(store, body, {
    findFile: COPY_SIGNER.findFile,
    presignGet: async (key) => {
      if (key.endsWith(".medium-v1.webp")) throw new Error("storage unavailable");
      return COPY_SIGNER.presignGet(key);
    },
  });
  assert.deepEqual(body.listings[0].photos[0], { fileId: "file_done", url: "/catalog/media/file_done" });
});
