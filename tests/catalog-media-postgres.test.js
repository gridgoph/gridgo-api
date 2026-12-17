import test from 'node:test';
import assert from 'node:assert/strict';
import { PHOTO_VARIANT_VERSION } from '../src/photo-variants.js';
import { PURPOSE_POLICIES } from '../src/attachments.js';
import { createDatabase } from '../src/database.js';
import { saveStore } from '../src/postgres-store.js';
import { catalogMediaLinks, catalogMediaOrigin } from '../src/catalog-media.js';
import { startListingReview, retainApprovedPhotos } from '../src/catalog-review-state.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { AT, fixture } from './fixtures/reschedule.js';
import { apiForTest } from './fixtures/reschedule-http.js';

const origin = 'https://api.example.invalid';
const allow = 'public, no-cache, max-age=0, must-revalidate';
const deny = 'private, no-store, max-age=0';

test('only the two public photo purposes can get stable links, even with a listing association', () => {
  const store = fixture();
  const photo = store.files[0];
  const links = () => catalogMediaLinks(store, origin)(photo.fileId);
  for (const purpose of Object.keys(PURPOSE_POLICIES)) {
    photo.purpose = purpose;
    assert.equal(Boolean(links()), purpose === 'catalog_item_photo', purpose);
  }
  photo.purpose = 'supplier_shop_image';
  store.supplierShopMedia.push({ supplierId: 'supplier', fileId: photo.fileId, slot: 'logo' });
  assert.ok(links());
  store.supplierShopMedia[0].slot = 'cover';
  assert.ok(links());
  store.supplierShopMedia[0].slot = 'other';
  assert.equal(links(), null);
  store.supplierShopMedia[0].slot = 'logo';
  store.supplierProfiles[0].homePrinter = {};
  assert.equal(links(), null);
  delete store.supplierProfiles[0].homePrinter;
  photo.purpose = 'catalog_item_photo';
  for (const change of [{ state: 'delete_pending' }, { deleteRequestedAt: AT }, { deletedAt: AT }, { detectedContentType: 'image/svg+xml' }]) {
    store.files[0] = { ...photo, ...change };
    assert.equal(links(), null);
  }
  store.files[0] = photo;
  const item = store.catalogItems[0];
  for (const change of [{ reviewStatus: 'pending' }, { reviewStatus: 'needs_revision' }, { active: false }, { suspendedAt: AT }]) {
    store.catalogItems[0] = { ...item, ...change };
    assert.equal(links(), null);
  }
  store.catalogItems[0] = item;
  store.users.find(row => row.id === 'supplier').reviewData = true;
  assert.equal(links(), null);
});

test('media origin is opt-in and must be a fixed HTTPS origin in production', () => {
  assert.equal(catalogMediaOrigin({}), null);
  assert.equal(catalogMediaOrigin({ GRIDGO_CATALOG_MEDIA_ORIGIN: origin + '/' }), origin);
  for (const value of ['http://api.example.invalid', origin + '/path', origin + '?query', 'https://user@api.example.invalid']) {
    assert.throws(() => catalogMediaOrigin({ NODE_ENV: 'production', GRIDGO_CATALOG_MEDIA_ORIGIN: value }));
  }
});

test('public originals and copies revalidate against the current approved version before any cache reuse',
  { skip: !process.env.DATABASE_URL }, async t => {
    const db = createDatabase(process.env);
    t.after(() => db.close());
    await resetDatabase(db, 'TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
    const store = fixture();
    const item = store.catalogItems[0];
    const old = store.files[0];
    const privatePurposes = ['artwork', 'payment_proof', 'verification_document', 'client_shop_chat_attachment', 'delivery_photo'];
    const objects = new Map();
    function addFile(fileId, purpose, copies = false) {
      const file = { ...old, fileId, purpose, objectKey: 'private/' + fileId, size: fileId.length, photoVariants: null, references: [] };
      store.files.push(file);
      objects.set(file.objectKey, fileId);
      if (copies) addCopies(file);
    }
    function addCopies(file) {
      file.photoVariants = { version: PHOTO_VARIANT_VERSION };
      for (const name of ['thumb', 'medium']) {
        const key = `${file.objectKey}.${name}-v${PHOTO_VARIANT_VERSION}.webp`;
        file.photoVariants[name] = { key, contentType: 'image/webp', size: name.length, width: 1, height: 1 };
        objects.set(key, name);
      }
    }
    objects.set(old.objectKey, 'original');
    old.size = 8;
    addCopies(old);
    for (const slot of ['cover', 'logo']) {
      addFile(slot, 'supplier_shop_image', true);
      store.supplierShopMedia.push({ supplierId: 'supplier', slot, fileId: slot, updatedAt: AT });
    }
    for (const purpose of privatePurposes) addFile(purpose, purpose);
    addFile('next', 'catalog_item_photo');
    store.catalogOptionGroups.push({ id: 'size', catalogItemId: item.id, name: 'Size', required: true,
      sortOrder: 0, createdAt: AT, updatedAt: AT });
    store.catalogOptions.push({ id: 'small', optionGroupId: 'size', label: 'Small', priceModifierMinor: 0,
      active: true, sortOrder: 0, createdAt: AT, updatedAt: AT });
    startListingReview(store, item);
    store.catalogItemPhotos[0].fileId = 'next';
    retainApprovedPhotos(store, item);
    await db.transaction(() => saveStore(db, store));

    const reads = [];
    const api = await apiForTest(t, { GRIDGO_CATALOG_MEDIA_ORIGIN: origin }, {
      storageHandler(req, res) {
        if (req.method === 'HEAD') return res.end();
        const key = req.url.split('?')[0].replace('/reschedule-test/', '');
        reads.push(key);
        const body = objects.get(key);
        if (!body) res.writeHead(404);
        res.end(body);
      },
    });
    const path = url => new URL(url).pathname;
    const read = (url, headers, method = 'GET') => api(null, method, path(url), null, { raw: true, headers });
    const refused = async (url, etag = '*') => {
      const result = await read(url, { 'If-None-Match': etag });
      assert.equal(result.status, 404, url);
      assert.equal(result.headers.get('cache-control'), deny);
      assert.equal(result.headers.get('etag'), null);
    };
    const listing = async () => (await api(null, 'GET', '/catalog/items/item_supplier')).body.item.photos[0];
    const photo = await listing();
    assert.equal(photo.downloadUrl, origin + '/catalog/media/photo_supplier/original.png');
    assert.equal((await listing()).thumbUrl, photo.thumbUrl);
    assert.equal(photo.thumbCacheKey, `photo_supplier:thumb-v${PHOTO_VARIANT_VERSION}`);
    assert.equal((await api(null, 'GET', photo.url)).body.fileId, old.fileId);
    const draft = (await api('supplier', 'GET', '/me/catalog-items/item_supplier')).body.item.photos[0];
    assert.equal(draft.fileId, 'next');
    assert.match(draft.downloadUrl, /X-Amz-Signature=/);
    assert.equal(await (await fetch(draft.downloadUrl)).text(), 'next');
    reads.length = 0;
    const shop = (await api(null, 'GET', '/catalog/shops/supplier')).body.shop;
    assert.equal(shop.media.length, 2);
    for (const media of [photo, ...shop.media]) {
      const original = media.slot || 'original';
      for (const [url, bytes] of [[media.downloadUrl, original], [media.thumbUrl, 'thumb'], [media.mediumUrl, 'medium']]) {
        // A validator from the previous recipe must fetch the new bytes.
        const copy = bytes !== original;
        const tagFor = version => `"${media.fileId}/${bytes}-v${version}.webp"`;
        const result = await read(url, copy ? { 'If-None-Match': tagFor(PHOTO_VARIANT_VERSION - 1) } : {});
        assert.equal(result.status, 200, result.body);
        assert.equal(result.body, bytes);
        assert.equal(result.headers.get('content-type'), bytes === original ? 'image/png' : 'image/webp');
        assert.equal(result.headers.get('cache-control'), allow);
        const etag = result.headers.get('etag');
        assert.ok(etag);
        if (copy) assert.equal(etag, tagFor(PHOTO_VARIANT_VERSION));
        const count = reads.length;
        const cached = await read(url, { 'If-None-Match': 'W/' + etag });
        assert.equal(cached.status, 304);
        assert.equal(cached.headers.get('cache-control'), allow);
        assert.equal(cached.body, '');
        assert.equal(reads.length, count);
      }
    }
    assert.equal(reads.length, 9);
    for (const id of [...privatePurposes, 'next', 'missing']) {
      await refused(origin + '/catalog/media/' + id + '/original.png');
    }
    await refused(photo.downloadUrl.replace('png', 'jpeg'));
    await refused(photo.thumbUrl.replace(`-v${PHOTO_VARIANT_VERSION}.`, `-v${PHOTO_VARIANT_VERSION + 1}.`));
    assert.equal(reads.length, 9);
    // An unavailable object must never give an error response a public TTL.
    objects.delete(old.objectKey);
    const unavailable = await read(photo.downloadUrl);
    assert.ok(unavailable.status >= 400);
    assert.equal(unavailable.headers.get('cache-control'), deny);
    reads.length = 0;

    const approved = await api('admin', 'POST', '/ops/catalog-reviews/item_supplier/decision',
      { status: 'approved', expectedVersion: item.version, photosUnbranded: true });
    assert.equal(approved.status, 200, JSON.stringify(approved.body));
    for (const url of [photo.downloadUrl, photo.thumbUrl, photo.mediumUrl]) await refused(url);
    const next = await listing();
    assert.notEqual(next.downloadUrl, photo.downloadUrl);
    assert.equal(next.thumbUrl, next.downloadUrl);
    assert.equal((await read(next.downloadUrl)).body, 'next');
    await refused(next.downloadUrl.replace('original.png', `thumb-v${PHOTO_VARIANT_VERSION}.webp`));
    const head = await read(next.downloadUrl, {}, 'HEAD');
    assert.equal(head.status, 200);
    assert.equal(head.headers.get('cache-control'), allow);
    const suspended = await api('admin', 'POST', '/catalog-items/item_supplier/suspend', { reason: 'Replace the sample' });
    assert.equal(suspended.status, 200);
    await refused(next.downloadUrl, head.headers.get('etag'));
    for (const media of shop.media) await refused(media.thumbUrl);
    assert.equal(reads.length, 1);
  });
