import test from 'node:test';
import assert from 'node:assert/strict';
import sharp from 'sharp';
import { createDatabase } from '../src/database.js';
import { loadStore, saveStore } from '../src/postgres-store.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { defaultAddProductsServices } from '../src/add-products.js';
import {
  PHOTO_VARIANT_PIXEL_LIMIT_CODE,
  PHOTO_VARIANT_SKIPPED_PIXEL_LIMIT_STATUS,
  PHOTO_VARIANT_VERSION,
  backfillPhotoVariants,
  photoVariantKey,
} from '../src/photo-variants.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';

const DATABASE_URL = process.env.DATABASE_URL;
const skip = !DATABASE_URL;

// AT from reschedule fixture is 2026-08-25T02:00:00.000Z (Tuesday 10:00 Manila, inside default 08:00-18:00).
const OPEN_AT = '2026-12-11T02:00:00.000Z';   // Friday 10:00 AM Manila (open)
const CLOSED_SUNDAY_AT = '2026-12-13T04:00:00.000Z'; // Sunday 12:00 PM Manila (closed all day; opens Mon 08:00 = 2026-12-14T00:00:00.000Z)

const TRUNCATE_SQL = `TRUNCATE users, platform_settings, taxonomy_categories, accepted_file_formats,
  add_products_services, audit_log RESTART IDENTITY CASCADE`;

async function makePhotoBytes(width, height, format = 'jpeg') {
  const base = sharp({ create: { width, height, channels: 3, background: { r: 30, g: 90, b: 180 } } });
  return format === 'png' ? base.png().toBuffer() : base.jpeg({ quality: 88 }).toBuffer();
}

function createMemoryStorage() {
  const objects = new Map();
  const puts = [];
  const handler = (req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    const key = decodeURIComponent(pathname.replace(/^\/[^/]+\//, ''));
    if (req.method === 'HEAD') {
      if (pathname === '/reschedule-test' || pathname === '/reschedule-test/') {
        res.writeHead(200);
        res.end();
        return;
      }
      const entry = objects.get(key);
      if (!entry) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Length': String(entry.body.length), 'Content-Type': entry.contentType, ETag: '"mem"' });
      res.end();
      return;
    }
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        objects.set(key, { body, contentType: req.headers['content-type'] || 'application/octet-stream' });
        puts.push({ key, size: body.length, contentType: req.headers['content-type'] });
        res.writeHead(200, { ETag: '"mem"' });
        res.end();
      });
      return;
    }
    if (req.method === 'GET') {
      const entry = objects.get(key);
      if (!entry) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Length': String(entry.body.length), 'Content-Type': entry.contentType });
      res.end(entry.body);
      return;
    }
    if (req.method === 'DELETE') {
      objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  };
  return { objects, puts, handler };
}

function seedShopProfileStore({ shopProfileEnabled = false, withPhotos = true, reviewCount = 5 } = {}) {
  const store = fixture();
  store.taxonomy = defaultTaxonomy();
  store.addProductsServices = defaultAddProductsServices();
  store.acceptedFileFormats.push({
    code: 'canva_link',
    displayName: 'Canva link',
    inputKind: 'url',
    extensions: [],
    mimeTypes: [],
    active: true,
  });
  store.settings.shopProfile = { enabled: shopProfileEnabled };

  const client = store.users.find((u) => u.id === 'client');
  client.name = 'Elena Morales';

  const profile = store.supplierProfiles.find((p) => p.userId === 'supplier');
  profile.shopName = 'Civic Print Lab';
  profile.pickupAvailable = true;
  profile.schedule = {
    utcOffsetMinutes: 480,
    week: [1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, opensMinute: 480, closesMinute: 1080 })),
    closures: [],
  };

  // Update the existing document listing and add a second service (flyers) so
  // multi-service grouping, Express tags and photo chips are exercised.
  const docService = store.supplierServices.find((s) => s.supplierId === 'supplier');
  docService.categoryCode = 'document_publication';
  store.supplierServiceFileFormats.push({ supplierServiceId: docService.id, formatCode: 'canva_link' });

  const docItem = store.catalogItems.find((i) => i.supplierId === 'supplier');
  docItem.subcategoryCode = 'document_printing';
  docItem.name = 'Document printing';
  docItem.pricingUnit = 'per_page';
  docItem.basePriceMinor = 300;
  docItem.express = true;
  docItem.expressPricing = { a4: { bw: 300, light: 500, full: 1000 } };
  docItem.printLayouts = ['standard'];
  docItem.templateData = {
    stockPhotos: [{ url: '/catalog/templates/stock_should_never_show.jpg', altText: 'GRIDGO sample' }],
  };

  const flyerService = {
    id: 'service_flyers',
    supplierId: 'supplier',
    categoryCode: 'marketing_collateral',
    state: 'live',
    referenceRateMinor: 15000,
    turnaroundHours: 24,
    pricingBasis: 'per_package',
    standardTurnaroundHours: 24,
    rushEnabled: false,
    version: 1,
    createdAt: AT,
    updatedAt: AT,
  };
  store.supplierServices.push(flyerService);
  store.supplierServiceFileFormats.push(
    { supplierServiceId: flyerService.id, formatCode: 'pdf' },
    { supplierServiceId: flyerService.id, formatCode: 'canva_link' },
  );
  const flyerItem = {
    id: 'item_flyers',
    supplierId: 'supplier',
    supplierServiceId: flyerService.id,
    subcategoryCode: 'flyers',
    name: 'A5 Flyers',
    description: 'Glossy flyers',
    basePriceMinor: 25000,
    pricingUnit: 'per_package',
    packageQty: 100,
    turnaroundMode: 'inherit',
    turnaroundHours: null,
    fileFormatMode: 'inherit',
    active: true,
    sortOrder: 1,
    version: 1,
    createdAt: AT,
    updatedAt: AT,
    reviewStatus: 'approved',
    templateData: {
      addProductsServiceId: 'aps_flyers',
      stockPhotos: [{ url: '/catalog/templates/flyer_stock.jpg', altText: 'Stock' }],
    },
  };
  store.catalogItems.push(flyerItem);

  if (withPhotos) {
    const docPhotoFile = store.files.find((f) => f.fileId === 'photo_supplier');
    docPhotoFile.objectKey = 'catalog_item_photo/2026/12/doc_sample.jpg';
    docPhotoFile.photoVariants = {
      version: PHOTO_VARIANT_VERSION,
      generatedAt: OPEN_AT,
      thumb: { key: photoVariantKey(docPhotoFile.objectKey, 'thumb'), width: 400, height: 300, size: 12000, contentType: 'image/webp' },
      medium: { key: photoVariantKey(docPhotoFile.objectKey, 'medium'), width: 1200, height: 900, size: 48000, contentType: 'image/webp' },
    };

    // Flyer listing photo (intentionally without photoVariants yet, to verify fallback to original URL)
    store.files.push({
      fileId: 'photo_flyer_1',
      ownerId: 'supplier',
      purpose: 'catalog_item_photo',
      originalFilename: 'flyer.jpg',
      declaredContentType: 'image/jpeg',
      detectedContentType: 'image/jpeg',
      size: 24000,
      state: 'ready',
      objectKey: 'catalog_item_photo/2026/12/flyer_1.jpg',
      createdAt: AT,
      references: [{ type: 'supplier_catalog_item', id: flyerItem.id, field: 'photos' }],
    });
    store.catalogItemPhotos.push({
      catalogItemId: flyerItem.id,
      fileId: 'photo_flyer_1',
      sortOrder: 0,
      altText: 'Flyer stack',
      createdAt: AT,
    });

    // Logo and cover ("Shop front")
    const logoKey = 'supplier_shop_image/2026/12/logo.png';
    const coverKey = 'supplier_shop_image/2026/12/cover.jpg';
    store.files.push(
      {
        fileId: 'file_logo',
        ownerId: 'supplier',
        purpose: 'supplier_shop_image',
        originalFilename: 'logo.png',
        declaredContentType: 'image/png',
        detectedContentType: 'image/png',
        size: 18000,
        state: 'ready',
        objectKey: logoKey,
        photoVariants: {
          version: PHOTO_VARIANT_VERSION,
          generatedAt: OPEN_AT,
          thumb: { key: photoVariantKey(logoKey, 'thumb'), width: 400, height: 400, size: 9000, contentType: 'image/webp' },
          medium: { key: photoVariantKey(logoKey, 'medium'), width: 800, height: 800, size: 22000, contentType: 'image/webp' },
        },
        createdAt: AT,
        references: [{ type: 'supplier_shop_media', id: 'supplier', field: 'logo' }],
      },
      {
        fileId: 'file_cover',
        ownerId: 'supplier',
        purpose: 'supplier_shop_image',
        originalFilename: 'cover.jpg',
        declaredContentType: 'image/jpeg',
        detectedContentType: 'image/jpeg',
        size: 95000,
        state: 'ready',
        objectKey: coverKey,
        photoVariants: {
          version: PHOTO_VARIANT_VERSION,
          generatedAt: OPEN_AT,
          thumb: { key: photoVariantKey(coverKey, 'thumb'), width: 400, height: 267, size: 11000, contentType: 'image/webp' },
          medium: { key: photoVariantKey(coverKey, 'medium'), width: 1200, height: 800, size: 42000, contentType: 'image/webp' },
        },
        createdAt: AT,
        references: [{ type: 'supplier_shop_media', id: 'supplier', field: 'cover' }],
      },
    );
    store.supplierShopMedia = [
      { supplierId: 'supplier', slot: 'logo', fileId: 'file_logo', updatedAt: AT },
      { supplierId: 'supplier', slot: 'cover', fileId: 'file_cover', updatedAt: AT },
    ];
  } else {
    // No real photos on listings or shop media; addProductsServiceId lets listing stay public without photos.
    store.catalogItemPhotos = [];
    store.supplierShopMedia = [];
    docItem.templateData.addProductsServiceId = 'aps_documents';
  }

  // Seed completed orders and reviews.
  const baseOrder = store.orders[0];
  baseOrder.state = 'completed';
  store.orderLineItems = [];
  store.shopReviews = [];
  for (let i = 0; i < reviewCount; i += 1) {
    const orderId = i === 0 ? baseOrder.id : `ord_rev_${i}`;
    if (i > 0) {
      store.orders.push({ ...structuredClone(baseOrder), id: orderId });
    }
    store.orderLineItems.push({
      id: `oli_rev_${i}`,
      orderId,
      jobId: null,
      sourceCatalogItemId: i % 2 === 0 ? docItem.id : flyerItem.id,
      sourceSupplierServiceId: i % 2 === 0 ? docService.id : flyerService.id,
      itemNameSnapshot: i % 2 === 0 ? 'Document printing' : 'A5 Flyers',
      descriptionSnapshot: '',
      pricingBasisSnapshot: 'per_page',
      pricingUnitSnapshot: 'per_page',
      turnaroundHoursSnapshot: 24,
      baseUnitPriceMinor: 300,
      effectiveUnitPriceMinor: 300,
      quantity: 10,
      lineSubtotalMinor: 3000,
      acceptedFormatCodesSnapshot: ['pdf'],
      sortOrder: 0,
      snapshotFinalized: true,
      createdAt: AT,
    });
    store.shopReviews.push({
      id: `rev_${i}`,
      orderId,
      supplierId: 'supplier',
      clientId: 'client',
      qualityStars: i === 0 ? 4 : 5,
      speedStars: 5,
      valueStars: 4,
      tags: ['Clear print', ...(i === 0 ? ['Accepted fast'] : [])],
      comment: i === 0 ? 'Call 09171234567 near 12 Oak Street' : `Crisp output on batch ${i}`,
      createdAt: new Date(Date.parse('2026-12-01T08:00:00.000Z') + i * 3600000).toISOString(),
    });
  }

  return store;
}

async function persistStore(db, store) {
  await resetDatabase(db, TRUNCATE_SQL);
  const reviews = store.shopReviews || [];
  store.shopReviews = [];
  await db.transaction(() => saveStore(db, store));
  if (reviews.length) {
    store.shopReviews = reviews;
    await db.transaction(() => saveStore(db, store));
  }
}

test('shop profile read: switch off/on, full projection, <5 reviews, empty shop, closed hours, hidden/suspended/home gates', { skip }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, TRUNCATE_SQL);

  // 1. Switch OFF (default): 404 not_found, existing routes unchanged.
  const initial = seedShopProfileStore({ shopProfileEnabled: false, withPhotos: true, reviewCount: 5 });
  await persistStore(db, initial);
  const api = await apiForTest(t, domainClockEnv(OPEN_AT));

  const offRes = await api('client', 'GET', '/shops/supplier/profile');
  assert.equal(offRes.status, 404);
  assert.deepEqual(offRes.body, { error: 'not_found' });
  const offAnon = await api(null, 'GET', '/shops/supplier/profile');
  assert.equal(offAnon.status, 404);

  // Existing /shops/:id/ratings still works identically when shopProfile is off.
  const existingRatings = await api('client', 'GET', '/shops/supplier/ratings');
  assert.equal(existingRatings.status, 200);
  assert.equal(existingRatings.body.summary.count, 5);

  // 2. Flip shopProfile ON via Super Admin settings.
  const settingsBefore = await api('admin', 'GET', '/settings');
  const flipOn = await api('admin', 'PATCH', '/settings', {
    expectedVersion: settingsBefore.body.version,
    reason: 'Enable shop profile test',
    shopProfile: { enabled: true },
  });
  assert.equal(flipOn.status, 200, JSON.stringify(flipOn.body));
  assert.deepEqual(flipOn.body.settings.shopProfile, { enabled: true });

  // Auth, role, method and query checks.
  assert.equal((await api(null, 'GET', '/shops/supplier/profile')).status, 401);
  assert.equal((await api('supplier', 'GET', '/shops/supplier/profile')).status, 403);
  assert.equal((await api('ops', 'GET', '/shops/supplier/profile')).status, 403);
  assert.equal((await api('client', 'POST', '/shops/supplier/profile', {})).status, 405);
  assert.equal((await api('client', 'GET', '/shops/supplier/profile?lat=7.07')).status, 400);
  assert.equal((await api('client', 'GET', '/shops/missing_shop/profile')).status, 404);

  // 3. Full profile read (open shop, 2 services, real photos + cover, 5 reviews).
  const fullRes = await api('client', 'GET', '/shops/supplier/profile?lat=7.08&lng=125.62');
  assert.equal(fullRes.status, 200, JSON.stringify(fullRes.body));
  assert.equal(fullRes.headers.get('cache-control'), 'private, no-store');
  const { profile } = fullRes.body;

  assert.equal(profile.supplierId, 'supplier');
  assert.equal(profile.printerType, 'shop');
  assert.equal(profile.name, 'Civic Print Lab');
  assert.equal(profile.initials, 'CP');
  assert.equal(profile.verified, true);
  assert.equal(profile.verificationLevel, 'verified');
  assert.ok(Number.isFinite(profile.distanceMeters) && profile.distanceMeters > 0);
  assert.equal(profile.distanceApproximate, false);
  assert.deepEqual(profile.fulfillment, { pickup: true, delivery: true });

  // Logo signed with small copy.
  assert.equal(profile.logo.fileId, 'file_logo');
  assert.equal(profile.logo.hasSmallCopy, true);
  assert.match(profile.logo.thumbUrl, /\.thumb-v1\.webp/);
  assert.match(profile.logo.mediumUrl, /\.medium-v1\.webp/);
  assert.ok(profile.logo.downloadUrl && !profile.logo.downloadUrl.includes('.thumb-v1.webp'));

  // Hours (Friday 10:00 AM Manila -> open until 18:00 Manila = 10:00Z).
  assert.equal(profile.hours.isOpenNow, true);
  assert.equal(profile.hours.closedToday, false);
  assert.equal(profile.hours.usingDefaultHours, false);
  assert.equal(profile.hours.closesAt, '2026-12-11T10:00:00.000Z');
  assert.equal(profile.hours.nextOpeningAt, null);
  assert.equal(profile.hours.weekly.length, 7);
  assert.equal(profile.hours.weekly[6].weekday, 0);
  assert.equal(profile.hours.weekly[6].closed, true);

  // Accepted formats split cleanly into files and links.
  assert.ok(profile.acceptedFormats.files.some((f) => f.code === 'pdf'));
  assert.ok(profile.acceptedFormats.links.some((f) => f.code === 'canva_link'));

  // Services: client-facing prices (> supplier base prices), symbols, units, Express flag.
  assert.equal(profile.services.length, 2);
  const docSvc = profile.services.find((s) => s.subcategoryCode === 'document_printing');
  const flyerSvc = profile.services.find((s) => s.subcategoryCode === 'flyers');
  assert.equal(docSvc.symbol, 'document');
  assert.equal(docSvc.express, true);
  assert.equal(docSvc.unit, 'page');
  assert.ok(docSvc.fromPriceMinor > 300, 'client price includes service fee, never raw supplier base price');
  assert.equal(flyerSvc.symbol, 'flyer');
  assert.equal(flyerSvc.express, false);
  assert.equal(flyerSvc.unit, 'pack');
  assert.equal(flyerSvc.packageQty, 100);
  assert.ok(flyerSvc.fromPriceMinor > 25000);

  // Their work: real listing photos + cover as "Shop front"; NEVER GRIDGO stockPhotos.
  const serialized = JSON.stringify(fullRes.body);
  assert.ok(!serialized.includes('stock_should_never_show'), 'GRIDGO stock photos must never appear');
  assert.ok(!serialized.includes('flyer_stock'), 'GRIDGO stock photos must never appear');
  assert.equal(profile.work.photoCount, 3);
  assert.equal(profile.work.photos.length, 3);
  assert.equal(profile.work.samplePhotos.length, 3);
  assert.deepEqual(profile.work.samplePhotos, profile.work.photos);
  for (const photo of [profile.logo, ...profile.work.photos]) {
    for (const key of ['url', 'listingId', 'thumbWidth', 'thumbHeight', 'mediumWidth', 'mediumHeight']) {
      assert.equal(Object.hasOwn(photo, key), false);
    }
    assert.ok(photo.thumbUrl && photo.mediumUrl && photo.downloadUrl && photo.downloadUrlExpiresAt);
    assert.ok(photo.thumbCacheKey && photo.mediumCacheKey);
  }
  t.diagnostic(`Profile response with logo, three photos and five reviews: ${Buffer.byteLength(serialized)} bytes`);
  assert.ok(Buffer.byteLength(serialized) < 15000);
  assert.deepEqual(profile.work.chips.map((c) => c.key), ['document_printing', 'flyers', 'shop_front']);
  assert.equal(profile.work.chips.find((c) => c.key === 'shop_front').label, 'Shop front');
  const docPhoto = profile.work.photos.find((p) => p.fileId === 'photo_supplier');
  assert.equal(docPhoto.hasSmallCopy, true);
  assert.match(docPhoto.thumbUrl, /\.thumb-v1\.webp/);
  assert.match(docPhoto.mediumUrl, /\.medium-v1\.webp/);
  const unbackfilledPhoto = profile.work.photos.find((p) => p.fileId === 'photo_flyer_1');
  assert.equal(unbackfilledPhoto.hasSmallCopy, false);
  assert.equal(unbackfilledPhoto.thumbUrl, unbackfilledPhoto.downloadUrl, 'falls back to original URL before backfill');

  // Reviews (>=5): stars visible, comment privacy enforced, no private IDs leaked.
  assert.equal(profile.reviews.starsVisible, true);
  assert.equal(profile.reviews.summary.count, 5);
  assert.equal(profile.reviews.summary.average, 4.8);
  assert.equal(profile.reviews.summary.starBars[0].stars, 5);
  assert.equal(profile.reviews.summary.starBars[0].count, 4);
  assert.equal(profile.reviews.items.length, 5);
  assert.equal(profile.reviews.items[0].reviewer, 'Elena M.');
  assert.equal(profile.reviews.items[0].qualityStars, 5);
  assert.ok(profile.reviews.items[0].orderedItem);
  // rev_0 had a phone number and address -> suppressed to null.
  const redactedReview = profile.reviews.items.find((r) => r.id === 'rev_0');
  assert.equal(redactedReview.comment, null);
  for (const forbidden of ['09171234567', 'Oak Street', 'clientId', 'orderId', 'clerk_supplier', 'contactName', 'basePriceMinor']) {
    assert.ok(!serialized.includes(forbidden), `response must never leak ${forbidden}`);
  }

  // 4. Fewer than 5 reviews (Decision #3): words, name, orderedItem shown; NO stars, average, or count.
  const fewReviews = seedShopProfileStore({ shopProfileEnabled: true, withPhotos: true, reviewCount: 2 });
  await persistStore(db, fewReviews);
  const fewRes = await api('client', 'GET', '/shops/supplier/profile');
  assert.equal(fewRes.status, 200);
  const few = fewRes.body.profile.reviews;
  assert.equal(few.starsVisible, false);
  assert.equal(few.summary, null);
  assert.equal(few.items.length, 2);
  assert.equal(few.items[0].reviewer, 'Elena M.');
  assert.equal(few.items[0].comment, 'Crisp output on batch 1');
  assert.equal(few.items[0].orderedItem, 'A5 Flyers');
  assert.equal('qualityStars' in few.items[0], false, 'stars must be omitted below 5 reviews');
  assert.equal('qualityStars' in few.featuredReview, false);

  // 5. Shop with no photos and no reviews (even when listings have stockPhotos).
  const emptyShop = seedShopProfileStore({ shopProfileEnabled: true, withPhotos: false, reviewCount: 0 });
  await persistStore(db, emptyShop);
  const emptyRes = await api('client', 'GET', '/shops/supplier/profile');
  assert.equal(emptyRes.status, 200);
  assert.equal(emptyRes.body.profile.logo, null);
  assert.deepEqual(emptyRes.body.profile.work, { photoCount: 0, samplePhotos: [], chips: [], photos: [] });
  assert.deepEqual(emptyRes.body.profile.reviews, {
    starsVisible: false,
    minimumReviewsForStars: 5,
    summary: null,
    featuredReview: null,
    items: [],
  });

  // 6. Temporarily closed shop (opening time unknown -> Decision #4: nextOpeningAt null + weekly hours).
  const tempClosed = seedShopProfileStore({ shopProfileEnabled: true, withPhotos: false, reviewCount: 0 });
  const tempProfile = tempClosed.supplierProfiles.find((p) => p.userId === 'supplier');
  tempProfile.isClosed = true;
  delete tempProfile.schedule; // also check default hours flag
  await persistStore(db, tempClosed);
  const tempRes = await api('client', 'GET', '/shops/supplier/profile');
  assert.equal(tempRes.status, 200);
  assert.equal(tempRes.body.profile.hours.isOpenNow, false);
  assert.equal(tempRes.body.profile.hours.temporarilyClosed, true);
  assert.equal(tempRes.body.profile.hours.closedToday, true);
  assert.equal(tempRes.body.profile.hours.usingDefaultHours, true);
  assert.equal(tempRes.body.profile.hours.nextOpeningAt, null);
  assert.equal(tempRes.body.profile.hours.weekly.length, 7);

  // 7. Hidden shop (mapVisibility.clients = false) -> 404.
  const hidden = seedShopProfileStore({ shopProfileEnabled: true, withPhotos: false, reviewCount: 0 });
  hidden.supplierProfiles.find((p) => p.userId === 'supplier').mapVisibility = { clients: false, shops: true, riders: true, version: 2 };
  await persistStore(db, hidden);
  assert.equal((await api('client', 'GET', '/shops/supplier/profile')).status, 404);

  // 8. Suspended account -> 404.
  const suspendedUser = seedShopProfileStore({ shopProfileEnabled: true, withPhotos: false, reviewCount: 0 });
  Object.assign(suspendedUser.users.find((u) => u.id === 'supplier'), {
    accountStatus: 'suspended',
    accountStatusReason: 'Policy hold',
    accountStatusAt: OPEN_AT,
    accountStatusBy: 'admin',
  });
  await persistStore(db, suspendedUser);
  assert.equal((await api('client', 'GET', '/shops/supplier/profile')).status, 404);

  // 9. Suspended approval case -> 404.
  const suspendedApproval = seedShopProfileStore({ shopProfileEnabled: true, withPhotos: false, reviewCount: 0 });
  Object.assign(suspendedApproval.approvalCases.find((c) => c.userId === 'supplier' && c.kind === 'supplier'), {
    status: 'suspended',
    suspensionReason: 'Verification hold',
    decidedAt: OPEN_AT,
    decidedBy: 'admin',
  });
  await persistStore(db, suspendedApproval);
  assert.equal((await api('client', 'GET', '/shops/supplier/profile')).status, 404);

  // 10. Test shop (reviewData: true) hidden from real client -> 404.
  const reviewShop = seedShopProfileStore({ shopProfileEnabled: true, withPhotos: false, reviewCount: 0 });
  reviewShop.orders = [];
  reviewShop.orderJobs = [];
  reviewShop.orderLineItems = [];
  reviewShop.users.find((u) => u.id === 'supplier').reviewData = true;
  await persistStore(db, reviewShop);
  assert.equal((await api('client', 'GET', '/shops/supplier/profile')).status, 404);

  // 11. Home printer redaction: barangay only, no logo/cover, rounded 500m distance, private text scrubbed.
  const homeStore = seedShopProfileStore({ shopProfileEnabled: true, withPhotos: true, reviewCount: 1 });
  const hp = homeStore.supplierProfiles.find((p) => p.userId === 'supplier');
  hp.shopName = 'Private Home Shop Name';
  hp.homePrinter = {
    startedAt: AT,
    starterApprovedAt: AT,
    online: true,
    pinConsent: { accepted: true },
    privacyAgreement: { accepted: true },
    street: 'Hidden Palm Lane',
    barangay: 'Matina Crossing',
    pickupPoint: { description: 'Blue Corner Gate' },
  };
  // Home printers only expose document_printing express listings.
  homeStore.catalogItems = homeStore.catalogItems.filter((i) => i.subcategoryCode === 'document_printing');
  homeStore.catalogItemPhotos = homeStore.catalogItemPhotos.filter((p) => p.catalogItemId === homeStore.catalogItems[0].id);
  homeStore.shopReviews[0].comment = 'Met at Hidden Palm Lane';
  await persistStore(db, homeStore);
  const homeRes = await api('client', 'GET', '/shops/supplier/profile?lat=7.071&lng=125.611');
  assert.equal(homeRes.status, 200, JSON.stringify(homeRes.body));
  assert.equal(homeRes.body.profile.printerType, 'home');
  assert.equal(homeRes.body.profile.name, 'Matina Crossing');
  assert.equal(homeRes.body.profile.barangay, 'Matina Crossing');
  assert.equal(homeRes.body.profile.logo, null);
  assert.equal(homeRes.body.profile.distanceApproximate, true);
  assert.equal(homeRes.body.profile.distanceMeters % 500, 0);
  assert.equal(homeRes.body.profile.work.photos.some((p) => p.kind === 'shop_front'), false);
  assert.equal(homeRes.body.profile.reviews.items[0].comment, null);
  const homeText = JSON.stringify(homeRes.body);
  for (const secret of ['Private Home Shop Name', 'Hidden Palm Lane', 'Blue Corner Gate']) {
    assert.ok(!homeText.includes(secret), `home printer response must not leak ${secret}`);
  }
});

test('closed shop by weekly hours reports closedToday, nextOpeningAt and weekly schedule', { skip }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, TRUNCATE_SQL);

  const store = seedShopProfileStore({ shopProfileEnabled: true, withPhotos: false, reviewCount: 0 });
  await db.transaction(() => saveStore(db, store));
  const api = await apiForTest(t, domainClockEnv(CLOSED_SUNDAY_AT));

  const res = await api('client', 'GET', '/shops/supplier/profile');
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const { hours } = res.body.profile;
  assert.equal(hours.isOpenNow, false);
  assert.equal(hours.temporarilyClosed, false);
  assert.equal(hours.closedToday, true);
  assert.equal(hours.closesAt, null);
  assert.equal(hours.nextOpeningAt, '2026-12-14T00:00:00.000Z'); // Monday 08:00 Asia/Manila
  assert.equal(hours.todayWindows.length, 0);
  assert.equal(hours.weekly.length, 7);
  assert.equal(hours.weekly[0].weekday, 1);
  assert.equal(hours.weekly[0].opensMinute, 480);
  assert.equal(hours.weekly[0].closesMinute, 1080);
});

test('POST /files makes small photo copies with the shopProfile switch off; backfill covers older uploads and permanent pixel-limit skips', { skip }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  await resetDatabase(db, TRUNCATE_SQL);

  // The shopProfile switch stays OFF: copies no longer depend on it.
  const store = seedShopProfileStore({ shopProfileEnabled: false, withPhotos: false, reviewCount: 0 });
  await db.transaction(() => saveStore(db, store));

  const mem = createMemoryStorage();
  const api = await apiForTest(t, {}, { storageHandler: mem.handler });

  // 1. Upload a 1600x1200 JPEG listing photo: the original plus both copies are stored.
  const jpegBytes = await makePhotoBytes(1600, 1200, 'jpeg');
  const form = new FormData();
  form.append('purpose', 'catalog_item_photo');
  form.append('file', new Blob([jpegBytes], { type: 'image/jpeg' }), 'sample-work.jpg');
  const uploaded = await api('supplier', 'POST', '/files', form);
  assert.equal(uploaded.status, 201, JSON.stringify(uploaded.body));
  const uploadedId = uploaded.body.file.fileId;
  // Existing POST /files response shape stays unchanged.
  assert.equal(uploaded.body.file.photoVariants, undefined);

  const afterUpload = await db.query('SELECT object_key, data FROM files WHERE file_id = $1', [uploadedId]);
  const uploadedKey = afterUpload.rows[0].object_key;
  const savedVariants = afterUpload.rows[0].data.photoVariants;
  assert.equal(savedVariants.version, PHOTO_VARIANT_VERSION);
  assert.equal(savedVariants.thumb.width, 400);
  assert.equal(savedVariants.thumb.height, 300);
  assert.equal(savedVariants.medium.width, 1200);
  assert.equal(savedVariants.medium.height, 900);
  assert.ok(mem.objects.has(uploadedKey));
  assert.ok(mem.objects.has(photoVariantKey(uploadedKey, 'thumb')));
  assert.ok(mem.objects.has(photoVariantKey(uploadedKey, 'medium')));

  const thumbMeta = await sharp(mem.objects.get(photoVariantKey(uploadedKey, 'thumb')).body).metadata();
  assert.equal(thumbMeta.format, 'webp');
  assert.equal(thumbMeta.width, 400);
  assert.equal(thumbMeta.height, 300);

  // 2. A shop logo (supplier_shop_image) gets copies too; an artwork image never does.
  const logoBytes = await makePhotoBytes(900, 900, 'png');
  const logoForm = new FormData();
  logoForm.append('purpose', 'supplier_shop_image');
  logoForm.append('file', new Blob([logoBytes], { type: 'image/png' }), 'logo.png');
  const logoUpload = await api('supplier', 'POST', '/files', logoForm);
  assert.equal(logoUpload.status, 201, JSON.stringify(logoUpload.body));
  const logoRow = await db.query('SELECT object_key, data FROM files WHERE file_id = $1', [logoUpload.body.file.fileId]);
  assert.equal(logoRow.rows[0].data.photoVariants.thumb.width, 400);
  assert.equal(logoRow.rows[0].data.photoVariants.medium.width, 900, 'smaller than 1200 is not upscaled');
  await db.query('DELETE FROM files WHERE file_id = $1', [logoUpload.body.file.fileId]);

  const artForm = new FormData();
  artForm.append('purpose', 'artwork');
  artForm.append('file', new Blob([jpegBytes], { type: 'image/jpeg' }), 'art.jpg');
  const artUpload = await api('client', 'POST', '/files', artForm);
  assert.equal(artUpload.status, 201, JSON.stringify(artUpload.body));
  const artRow = await db.query('SELECT object_key, data FROM files WHERE file_id = $1', [artUpload.body.file.fileId]);
  assert.equal(artRow.rows[0].data.photoVariants, undefined);
  assert.equal(mem.objects.has(photoVariantKey(artRow.rows[0].object_key, 'thumb')), false);
  await db.query('DELETE FROM files WHERE file_id = $1', [artUpload.body.file.fileId]);

  // 3. A truncated/corrupt JPEG upload still succeeds (201) without photoVariants.
  const truncatedJpeg = jpegBytes.subarray(0, 64);
  const corruptForm = new FormData();
  corruptForm.append('purpose', 'catalog_item_photo');
  corruptForm.append('file', new Blob([truncatedJpeg], { type: 'image/jpeg' }), 'truncated.jpg');
  const corruptRes = await api('supplier', 'POST', '/files', corruptForm);
  assert.equal(corruptRes.status, 201, JSON.stringify(corruptRes.body));
  const corruptRow = await db.query('SELECT object_key, data FROM files WHERE file_id = $1', [corruptRes.body.file.fileId]);
  assert.equal(corruptRow.rows[0].data.photoVariants, undefined);
  // Remove the truncated test row before backfill dry-run/execute assertions.
  await db.query('DELETE FROM files WHERE file_id = $1', [corruptRes.body.file.fileId]);

  // 4. Seed two legacy photos (one catalog_item_photo, one supplier_shop_image) WITHOUT photoVariants,
  //    plus an artwork image (ineligible) to test the backfill command.
  const legacyCatalogKey = 'catalog_item_photo/2026/08/legacy_cat.jpg';
  const legacyCoverKey = 'supplier_shop_image/2026/08/legacy_cover.png';
  const legacyArtworkKey = 'artwork/2026/08/client_art.jpg';
  const catBytes = await makePhotoBytes(2000, 1000, 'jpeg');
  const coverBytes = await makePhotoBytes(900, 900, 'png');
  mem.objects.set(legacyCatalogKey, { body: catBytes, contentType: 'image/jpeg' });
  mem.objects.set(legacyCoverKey, { body: coverBytes, contentType: 'image/png' });
  mem.objects.set(legacyArtworkKey, { body: catBytes, contentType: 'image/jpeg' });

  const currentStore = await loadStore(db);
  currentStore.files.push(
    {
      fileId: 'file_legacy_cat',
      ownerId: 'supplier',
      purpose: 'catalog_item_photo',
      originalFilename: 'legacy.jpg',
      declaredContentType: 'image/jpeg',
      detectedContentType: 'image/jpeg',
      size: catBytes.length,
      state: 'ready',
      objectKey: legacyCatalogKey,
      createdAt: AT,
      references: [],
    },
    {
      fileId: 'file_legacy_cover',
      ownerId: 'supplier',
      purpose: 'supplier_shop_image',
      originalFilename: 'cover.png',
      declaredContentType: 'image/png',
      detectedContentType: 'image/png',
      size: coverBytes.length,
      state: 'ready',
      objectKey: legacyCoverKey,
      createdAt: AT,
      references: [],
    },
    {
      fileId: 'file_legacy_art',
      ownerId: 'client',
      purpose: 'artwork',
      originalFilename: 'art.jpg',
      declaredContentType: 'image/jpeg',
      detectedContentType: 'image/jpeg',
      size: catBytes.length,
      state: 'ready',
      objectKey: legacyArtworkKey,
      createdAt: AT,
      references: [],
    },
  );
  await db.transaction(() => saveStore(db, currentStore));

  // Direct storage adapter backed by the same in-memory map.
  const storageAdapter = {
    getObject: async (key) => {
      const entry = mem.objects.get(key);
      if (!entry) throw Object.assign(new Error('missing'), { code: 'storage_object_missing' });
      return (async function* () { yield entry.body; }());
    },
    putObject: async ({ key, body, contentType }) => {
      mem.objects.set(key, { body: Buffer.from(body), contentType });
      return { key, etag: 'mem' };
    },
    deleteObject: async (key) => { mem.objects.delete(key); },
  };

  // Dry run: counts accurately without writing anything.
  // 2 fixture photos + 1 uploadedId (has variants) + 2 legacy = 5 scanned.
  const dry = await backfillPhotoVariants({ database: db, storage: storageAdapter, dryRun: true });
  assert.equal(dry.dryRun, true);
  assert.equal(dry.scanned, 5);
  assert.equal(dry.skipped, 1); // uploadedId already has variants
  assert.equal(dry.eligible, 4); // 2 fixture + legacy_cat + legacy_cover
  assert.equal(dry.eligibleBytes, currentStore.files
    .filter((f) => ['catalog_item_photo', 'supplier_shop_image'].includes(f.purpose) && f.fileId !== uploadedId)
    .reduce((sum, f) => sum + Number(f.size || 0), 0));
  assert.equal(dry.processed, 0);
  assert.equal(mem.objects.has(photoVariantKey(legacyCatalogKey, 'thumb')), false);

  // Give both fixture catalog photos real bytes so the execute run succeeds cleanly on all 4 eligible rows.
  for (const fixturePhoto of currentStore.files.filter((f) => f.purpose === 'catalog_item_photo' && !mem.objects.has(f.objectKey))) {
    mem.objects.set(fixturePhoto.objectKey, { body: await makePhotoBytes(300, 200, 'png'), contentType: 'image/png' });
  }

  // Execute run: creates variants for all 4 eligible photos, ignores artwork.
  const exec1 = await backfillPhotoVariants({ database: db, storage: storageAdapter, dryRun: false });
  assert.equal(exec1.dryRun, false);
  assert.equal(exec1.scanned, 5);
  assert.equal(exec1.eligible, 4);
  assert.equal(exec1.skipped, 1);
  assert.equal(exec1.processed, 4);
  assert.equal(exec1.failed, 0);
  assert.ok(exec1.bytesOriginal > 0 && exec1.bytesThumb > 0 && exec1.bytesMedium > 0);
  assert.ok(exec1.elapsedMs >= 0 && exec1.msPerProcessedPhoto >= 0);
  assert.ok(mem.objects.has(photoVariantKey(legacyCatalogKey, 'thumb')), 'backfill covers older uploads');
  assert.equal(mem.objects.has(photoVariantKey(legacyArtworkKey, 'thumb')), false, 'artwork is never touched');

  const catThumb = await sharp(mem.objects.get(photoVariantKey(legacyCatalogKey, 'thumb')).body).metadata();
  assert.equal(catThumb.width, 400);
  assert.equal(catThumb.height, 200);
  const coverMedium = await sharp(mem.objects.get(photoVariantKey(legacyCoverKey, 'medium')).body).metadata();
  assert.equal(coverMedium.width, 900, 'smaller than 1200 is not upscaled');
  assert.equal(coverMedium.height, 900);

  // Second execute run: completely idempotent (0 eligible, 0 processed, 5 skipped).
  const exec2 = await backfillPhotoVariants({ database: db, storage: storageAdapter, dryRun: false });
  assert.equal(exec2.scanned, 5);
  assert.equal(exec2.eligible, 0);
  assert.equal(exec2.skipped, 5);
  assert.equal(exec2.processed, 0);
  assert.equal(exec2.failed, 0);

  // 5. Backfill permanent pixel-limit skip: an oversized row is marked skipped_pixel_limit
  //    instead of failing, and later --limit 1 runs skip it and make progress on the next row.
  const oversizedKey = 'catalog_item_photo/2026/07/oversized_pixel_limit.jpg';
  const normalAfterKey = 'catalog_item_photo/2026/07/normal_after_limit.jpg';
  const oversizedBytes = await makePhotoBytes(2000, 1000, 'jpeg'); // 2 MP (> 1 MP test cap)
  const smallBytes = await makePhotoBytes(400, 300, 'jpeg');       // 0.12 MP (<= 1 MP test cap)
  mem.objects.set(oversizedKey, { body: oversizedBytes, contentType: 'image/jpeg' });
  mem.objects.set(normalAfterKey, { body: smallBytes, contentType: 'image/jpeg' });

  const afterExecStore = await loadStore(db);
  afterExecStore.files.push(
    {
      fileId: 'file_z_oversized',
      ownerId: 'supplier',
      purpose: 'catalog_item_photo',
      originalFilename: 'oversized.jpg',
      declaredContentType: 'image/jpeg',
      detectedContentType: 'image/jpeg',
      size: oversizedBytes.length,
      state: 'ready',
      objectKey: oversizedKey,
      createdAt: '2026-07-01T00:00:00.000Z', // earlier createdAt so it sorts first
      references: [],
    },
    {
      fileId: 'file_z_after',
      ownerId: 'supplier',
      purpose: 'catalog_item_photo',
      originalFilename: 'normal.jpg',
      declaredContentType: 'image/jpeg',
      detectedContentType: 'image/jpeg',
      size: smallBytes.length,
      state: 'ready',
      objectKey: normalAfterKey,
      createdAt: '2026-07-02T00:00:00.000Z',
      references: [],
    },
  );
  await db.transaction(() => saveStore(db, afterExecStore));

  // Batch 1 (--limit 1): hits pixel limit on file_z_oversized, marks it permanently skipped, does NOT fail.
  const batch1 = await backfillPhotoVariants({
    database: db, storage: storageAdapter, dryRun: false, limit: 1, maxInputPixels: 1_000_000,
  });
  assert.equal(batch1.failed, 0);
  assert.equal(batch1.processed, 0);
  assert.equal(batch1.skippedPixelLimit, 1);
  assert.deepEqual(batch1.errors, []);
  const markedRow = await db.query("SELECT data->'photoVariants' AS pv FROM files WHERE file_id = 'file_z_oversized'");
  assert.equal(markedRow.rows[0].pv.status, PHOTO_VARIANT_SKIPPED_PIXEL_LIMIT_STATUS);
  assert.equal(markedRow.rows[0].pv.reason, PHOTO_VARIANT_PIXEL_LIMIT_CODE);

  // Batch 2 (--limit 1): skips the already-marked row without retrying and processes file_z_after.
  const batch2 = await backfillPhotoVariants({
    database: db, storage: storageAdapter, dryRun: false, limit: 1, maxInputPixels: 1_000_000,
  });
  assert.equal(batch2.failed, 0);
  assert.equal(batch2.processed, 1);
  assert.equal(batch2.skippedPixelLimit, 1);
  assert.ok(mem.objects.has(photoVariantKey(normalAfterKey, 'thumb')));

  // Batch 3: nothing left eligible.
  const batch3 = await backfillPhotoVariants({
    database: db, storage: storageAdapter, dryRun: false, maxInputPixels: 1_000_000,
  });
  assert.equal(batch3.eligible, 0);
  assert.equal(batch3.processed, 0);
  assert.equal(batch3.failed, 0);
  assert.equal(batch3.skippedPixelLimit, 1);

  // Verify a concurrent domain saveStore with stale files snapshot preserves photoVariants.
  await db.transaction(() => saveStore(db, currentStore));
  const preserved = await db.query('SELECT data->\'photoVariants\' AS pv FROM files WHERE file_id = $1', ['file_legacy_cat']);
  assert.equal(preserved.rows[0].pv.version, PHOTO_VARIANT_VERSION);
  assert.equal(preserved.rows[0].pv.thumb.width, 400);
});

test('catalogue reads carry thumbUrl/mediumUrl and cache keys next to every photo, with and without copies', { skip }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  // shopProfile stays OFF: catalogue copies do not depend on it.
  const store = seedShopProfileStore({ shopProfileEnabled: false, withPhotos: true, reviewCount: 0 });
  const docItem = store.catalogItems.find((item) => item.supplierId === 'supplier' && item.id !== 'item_flyers');
  store.settings.featuredPrints = { version: 1, catalogItemIds: [docItem.id, 'item_flyers'] };
  await persistStore(db, store);
  const mem = createMemoryStorage();
  const api = await apiForTest(t, {}, { storageHandler: mem.handler });

  const withCopies = (photo, fileId) => {
    assert.equal(photo.fileId, fileId);
    assert.equal(photo.hasSmallCopy, true);
    assert.match(photo.downloadUrl, /doc_sample\.jpg\?/);
    assert.match(photo.thumbUrl, /doc_sample\.jpg\.thumb-v1\.webp\?/);
    assert.match(photo.mediumUrl, /doc_sample\.jpg\.medium-v1\.webp\?/);
    assert.equal(photo.thumbCacheKey, `${fileId}:thumb-v1`);
    assert.equal(photo.mediumCacheKey, `${fileId}:medium-v1`);
    assert.ok(photo.downloadUrlExpiresAt);
  };
  const withoutCopies = (photo, fileId) => {
    assert.equal(photo.fileId, fileId);
    assert.equal(photo.hasSmallCopy, false);
    assert.match(photo.downloadUrl, /flyer_1\.jpg\?/);
    assert.equal(photo.thumbUrl, photo.downloadUrl);
    assert.equal(photo.mediumUrl, photo.downloadUrl);
    assert.equal(photo.thumbCacheKey, fileId);
    assert.equal(photo.mediumCacheKey, fileId);
  };

  // Shop board (category wall and listing sheet source).
  const board = await api('client', 'GET', '/catalog/shops/supplier');
  assert.equal(board.status, 200, JSON.stringify(board.body));
  const boardItems = board.body.shop.services.flatMap((service) => service.items || []);
  withCopies(boardItems.find((item) => item.id === docItem.id).photos[0], 'photo_supplier');
  withoutCopies(boardItems.find((item) => item.id === 'item_flyers').photos[0], 'photo_flyer_1');

  // Home Featured prints.
  const featured = await api('client', 'GET', '/featured-prints');
  assert.equal(featured.status, 200, JSON.stringify(featured.body));
  const featuredPhotos = Object.fromEntries(featured.body.items.map((item) => [item.id, item.photos[0]]));
  withCopies(featuredPhotos[docItem.id], 'photo_supplier');
  withoutCopies(featuredPhotos.item_flyers, 'photo_flyer_1');

  // Backfilling the flyer photo switches that same photo to its copies on the next read.
  const flyerKey = 'catalog_item_photo/2026/12/flyer_1.jpg';
  mem.objects.set(flyerKey, { body: await makePhotoBytes(1600, 1000, 'jpeg'), contentType: 'image/jpeg' });
  const storageAdapter = {
    getObject: async (key) => (async function* () { yield mem.objects.get(key).body; }()),
    putObject: async ({ key, body, contentType }) => { mem.objects.set(key, { body: Buffer.from(body), contentType }); },
    deleteObject: async (key) => { mem.objects.delete(key); },
  };
  const filled = await backfillPhotoVariants({ database: db, storage: storageAdapter, dryRun: false });
  assert.equal(filled.failed, 1, 'fixture photos without stored bytes fail and stay retryable');
  const again = await api('client', 'GET', '/catalog/shops/supplier');
  const flyerPhoto = again.body.shop.services.flatMap((service) => service.items || [])
    .find((item) => item.id === 'item_flyers').photos[0];
  assert.equal(flyerPhoto.hasSmallCopy, true);
  assert.match(flyerPhoto.thumbUrl, /flyer_1\.jpg\.thumb-v1\.webp\?/);
  assert.equal(flyerPhoto.thumbCacheKey, 'photo_flyer_1:thumb-v1');
});

test('backfill pages in batches, resumes after a stop, and retries only what failed', { skip }, async (t) => {
  const db = createDatabase({ DATABASE_URL });
  t.after(() => db.close());
  const store = seedShopProfileStore({ shopProfileEnabled: false, withPhotos: false, reviewCount: 0 });
  store.files = store.files.filter((file) => !['catalog_item_photo', 'supplier_shop_image'].includes(file.purpose));
  const mem = createMemoryStorage();
  // Seven photos sharing one created_at (the keyset must still order them by file id),
  // one with copies already, one missing its bytes.
  const sameInstant = '2026-11-01T00:00:00.123456Z';
  for (let i = 0; i < 7; i += 1) {
    const fileId = `file_batch_${i}`;
    const objectKey = `catalog_item_photo/2026/11/${fileId}.jpg`;
    const bytes = await makePhotoBytes(800, 600, 'jpeg');
    if (i !== 4) mem.objects.set(objectKey, { body: bytes, contentType: 'image/jpeg' });
    store.files.push({
      fileId, ownerId: 'supplier', purpose: 'catalog_item_photo', originalFilename: `${fileId}.jpg`,
      declaredContentType: 'image/jpeg', detectedContentType: 'image/jpeg', size: bytes.length,
      state: 'ready', objectKey, createdAt: sameInstant, references: [],
      ...(i === 1 ? {
        photoVariants: {
          version: PHOTO_VARIANT_VERSION,
          thumb: { key: photoVariantKey(objectKey, 'thumb'), width: 400, height: 300, size: 10, contentType: 'image/webp' },
          medium: { key: photoVariantKey(objectKey, 'medium'), width: 800, height: 600, size: 20, contentType: 'image/webp' },
        },
      } : {}),
    });
  }
  await persistStore(db, store);
  const storageAdapter = {
    getObject: async (key) => {
      const entry = mem.objects.get(key);
      if (!entry) throw Object.assign(new Error('missing'), { code: 'storage_object_missing' });
      return (async function* () { yield entry.body; }());
    },
    putObject: async ({ key, body, contentType }) => { mem.objects.set(key, { body: Buffer.from(body), contentType }); },
    deleteObject: async (key) => { mem.objects.delete(key); },
  };
  const variantState = async () => Object.fromEntries((await db.query(
    "SELECT file_id, data->'photoVariants'->'thumb'->>'width' AS w FROM files WHERE file_id LIKE 'file_batch_%' ORDER BY file_id",
  )).rows.map((row) => [row.file_id, row.w]));

  // First run stops after two photos (an operator Ctrl-C between photos looks the same).
  const sleeps = [];
  const first = await backfillPhotoVariants({
    database: db, storage: storageAdapter, dryRun: false, limit: 2, batchSize: 2, pauseMs: 5,
    sleep: async (ms) => { sleeps.push(ms); },
  });
  assert.equal(first.processed, 2);
  assert.deepEqual(sleeps, [5], 'pauses between photos, never before the first');
  assert.deepEqual(await variantState(), {
    file_batch_0: '400', file_batch_1: '400', file_batch_2: '400',
    file_batch_3: null, file_batch_4: null, file_batch_5: null, file_batch_6: null,
  });

  // A dry run in the partial state counts only what is left.
  const dry = await backfillPhotoVariants({ database: db, storage: storageAdapter, dryRun: true, batchSize: 2 });
  assert.equal(dry.scanned, 7);
  assert.equal(dry.eligible, 4);
  assert.equal(dry.batches, 4);

  // The resumed run pages through every batch, finishes the rest, and reports the missing object.
  const progress = [];
  const resumed = await backfillPhotoVariants({
    database: db, storage: storageAdapter, dryRun: false, batchSize: 2, onProgress: (p) => progress.push(p),
  });
  assert.equal(resumed.scanned, 7);
  assert.equal(resumed.processed, 3);
  assert.equal(resumed.failed, 1);
  assert.deepEqual(resumed.errors.map((error) => error.fileId), ['file_batch_4']);
  assert.equal(progress.length, 4);
  assert.equal((await variantState()).file_batch_4, null);

  // Once its bytes are back, only that photo is retried.
  mem.objects.set('catalog_item_photo/2026/11/file_batch_4.jpg', { body: await makePhotoBytes(800, 600, 'jpeg'), contentType: 'image/jpeg' });
  const last = await backfillPhotoVariants({ database: db, storage: storageAdapter, dryRun: false, batchSize: 2 });
  assert.equal(last.eligible, 1);
  assert.equal(last.processed, 1);
  assert.equal(last.failed, 0);
  assert.ok(Object.values(await variantState()).every((width) => width === '400'));
});
