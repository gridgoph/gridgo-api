import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createDatabase } from '../src/database.js';
import {
  loadStore,
  saveStore,
  loadExpressReadStore,
  loadColourSourceStore,
  loadColourSaveStore,
  saveColourAnalysisDirect,
  finishExpressOutputUpload,
} from '../src/postgres-store.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { defaultAcceptedFileFormats } from '../src/reference-data.js';
import { defaultProductTemplates } from '../src/product-template-data.js';
import { defaultAddProductsServices, defaultCategoryAddProducts } from '../src/add-products.js';
import { DEFAULT_SERVICE_FEE_SCHEDULE } from '../src/service-fee.js';
import { createColourWorker, createExpressPdfMaterializer } from '../src/colour-worker.js';
import { measureExpressPrint, renderExpressPrint } from '../src/express-print-renderer.js';
import { ensureExpressPreview } from '../src/express-print.js';
import { quotedExpressPrinters, routeOrderMatch } from '../src/order-match-routes.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, actors, id, AT } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { previewPdf, planPdf } from './helpers/preview-fixtures.mjs';

const skip = !process.env.DATABASE_URL;
const location = { lat: 7.06, lng: 125.6 };

function memoryStorageServer(objects, { onPut = null } = {}) {
  return (req, res) => {
    const key = decodeURIComponent((req.url || '/').split('?')[0].replace(/^\/[^/]+\//, ''));
    if (req.method === 'PUT') {
      const chunks = [];
      req.on('data', chunk => chunks.push(chunk));
      req.on('end', () => {
        const body = Buffer.concat(chunks);
        if (onPut && onPut(key, body, res) === false) return;
        objects.set(key, body);
        res.writeHead(200, { ETag: '"etag"' });
        res.end();
      });
      return;
    }
    if (req.method === 'HEAD') {
      const buf = objects.get(key);
      if (!buf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'application/octet-stream' });
      res.end();
      return;
    }
    if (req.method === 'GET') {
      const buf = objects.get(key);
      if (!buf) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'Content-Length': String(buf.length), 'Content-Type': 'application/octet-stream' });
      res.end(buf);
      return;
    }
    if (req.method === 'DELETE') {
      objects.delete(key);
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(405);
    res.end();
  };
}

function directMemoryStorage(objects) {
  return {
    statObject: async key => {
      const buf = objects.get(key);
      if (!buf) throw Object.assign(new Error('not_found'), { code: 'NoSuchKey' });
      return { size: buf.length };
    },
    getObject: async key => {
      const buf = objects.get(key);
      if (!buf) throw Object.assign(new Error('not_found'), { code: 'NoSuchKey' });
      return Readable.from([buf]);
    },
    putObject: async ({ key, body }) => {
      objects.set(key, Buffer.isBuffer(body) ? Buffer.from(body) : Buffer.from(body));
    },
    deleteObject: async key => {
      objects.delete(key);
    },
  };
}

function seedMixedMarketplace(store) {
  store.taxonomy = defaultTaxonomy();
  store.settings.expressAskPriceVisible = true;
  store.settings.knock = { enabled: true };
  store.settings.closedShopPrice = { enabled: true };
  for (const item of store.catalogItems) item.active = false;

  const baseProfile = store.supplierProfiles.find(p => p.userId === 'supplier');
  const baseUser = store.users.find(u => u.id === 'supplier');
  const baseApproval = store.approvalCases.find(a => a.userId === 'supplier' && a.kind === 'supplier');
  const baseService = store.supplierServices.find(s => s.supplierId === 'supplier');
  const baseItem = store.catalogItems[0];
  const openSchedule = {
    utcOffsetMinutes: 480,
    week: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 7 * 60, closesMinute: 20 * 60 })),
    closures: [],
  };
  const closedSchedule = {
    utcOffsetMinutes: 480,
    week: [0, 1, 2, 3, 4, 5, 6].map(weekday => ({ weekday, opensMinute: 19 * 60, closesMinute: 21 * 60 })),
    closures: [],
  };

  function addShop(userId, { name, lat, lng, schedule = openSchedule, home = false, askOnly = false, plans = false, a3 = false, docPricing = { bw: 250, light: 450, full: 700 } }) {
    store.users.push({
      ...structuredClone(baseUser),
      id: userId, role: 'supplier', name, email: `${userId}@example.invalid`,
      clerkUserId: `clerk_${userId}`, createdAt: AT, accountStatus: 'active',
    });
    store.userRoleMemberships.push({ userId, role: 'supplier', createdAt: AT });
    store.approvalCases.push({
      ...structuredClone(baseApproval),
      id: `appr_${userId}`, userId, kind: 'supplier', status: 'approved',
      createdAt: AT, updatedAt: AT,
    });
    store.supplierProfiles.push({
      ...structuredClone(baseProfile),
      userId,
      shopName: name,
      contactName: name,
      shop: { lat, lng, label: `${name}, Davao City` },
      schedule,
      visibleToClients: true,
      expressEnabled: true,
      isClosed: false,
      homePrinter: home ? {
        startedAt: AT, starterApprovedAt: AT, online: true, barangay: 'Poblacion',
        location: { lat, lng }, pinConsent: { accepted: true, at: AT }, privacyAgreement: { accepted: true, at: AT },
      } : null,
      pickupAvailable: true,
      supplierType: home ? 'home' : 'shop',
    });
    if (home) {
      store.files.push({
        fileId: `qr_${userId}`, ownerId: userId, purpose: 'supplier_payout_qr', state: 'ready',
        objectKey: `private/qr_${userId}.png`, declaredContentType: 'image/png', detectedContentType: 'image/png',
        originalFilename: 'qr.png', size: 100, createdAt: AT, readyAt: AT, references: [],
      });
      store.supplierPayoutAccounts.push({
        supplierId: userId, provider: 'gcash', accountName: name, accountNumber: '09171234567',
        institution: 'GCash', qrFileId: `qr_${userId}`, version: 1, updatedAt: AT,
      });
    }
    const svcId = `svc_${userId}`;
    store.supplierServices.push({
      ...structuredClone(baseService),
      id: svcId, supplierId: userId, categoryCode: 'document_publication', state: 'live',
      referenceRateMinor: 300, turnaroundHours: 2, capacityDaily: 500, createdAt: AT, updatedAt: AT,
    });
    store.supplierServiceFileFormats.push({ supplierServiceId: svcId, formatCode: 'pdf' });
    if (askOnly) return;

    const itemId = `item_${userId}_doc`;
    const photoId = `photo_${userId}_doc`;
    store.files.push({
      fileId: photoId, ownerId: userId, purpose: 'catalog_item_photo', state: 'ready',
      objectKey: `private/${photoId}.png`, declaredContentType: 'image/png', detectedContentType: 'image/png',
      originalFilename: 'photo.png', size: 100, createdAt: AT, readyAt: AT, references: [],
    });
    store.catalogItemPhotos.push({ catalogItemId: itemId, fileId: photoId, sortOrder: 0, createdAt: AT });
    store.catalogItems.push({
      ...structuredClone(baseItem),
      id: itemId, supplierId: userId, supplierServiceId: svcId,
      categoryCode: 'document_publication', subcategoryCode: 'document_printing',
      name: `${name} Documents`, description: 'Express docs', active: true, reviewStatus: 'approved',
      express: true, pricingUnit: 'per_page', basePriceMinor: docPricing.bw, fromPriceMinor: docPricing.bw,
      turnaroundMode: 'override', turnaroundHours: 2, printLayouts: ['fit_to_paper'],
      expressPricing: {
        a4: docPricing,
        short: docPricing,
        long: docPricing,
        ...(a3 ? { a3: { bw: 900, light: 1200, full: 1800 } } : {}),
      },
      createdAt: AT, updatedAt: AT,
    });
    if (plans) {
      const planSvcId = `svc_${userId}_plan`;
      store.supplierServices.push({
        ...structuredClone(baseService),
        id: planSvcId, supplierId: userId, categoryCode: 'specialized_prototyping', state: 'live',
        referenceRateMinor: 5000, turnaroundHours: 4, capacityDaily: 50, createdAt: AT, updatedAt: AT,
      });
      store.supplierServiceFileFormats.push({ supplierServiceId: planSvcId, formatCode: 'pdf' });
      const planItemId = `item_${userId}_plan`;
      const planPhotoId = `photo_${userId}_plan`;
      store.files.push({
        fileId: planPhotoId, ownerId: userId, purpose: 'catalog_item_photo', state: 'ready',
        objectKey: `private/${planPhotoId}.png`, declaredContentType: 'image/png', detectedContentType: 'image/png',
        originalFilename: 'photo.png', size: 100, createdAt: AT, readyAt: AT, references: [],
      });
      store.catalogItemPhotos.push({ catalogItemId: planItemId, fileId: planPhotoId, sortOrder: 0, createdAt: AT });
      store.catalogItems.push({
        ...structuredClone(baseItem),
        id: planItemId, supplierId: userId, supplierServiceId: planSvcId,
        categoryCode: 'specialized_prototyping', subcategoryCode: 'blueprint_cad_plotting',
        name: `${name} Plans`, description: 'Express plans', active: true, reviewStatus: 'approved',
        express: true, pricingUnit: 'per_page', basePriceMinor: 4500, fromPriceMinor: 4500,
        turnaroundMode: 'override', turnaroundHours: 4, printLayouts: ['fit_to_paper'],
        expressPricing: { plans: { whiteprint: { '24x36': { bw: 4500, colour: 7500 } } } },
        createdAt: AT, updatedAt: AT,
      });
    }
  }

  addShop('shop_open_1', { name: 'Open Print A', lat: 7.061, lng: 125.601, a3: true, plans: true, docPricing: { bw: 200, light: 400, full: 600 } });
  addShop('shop_open_2', { name: 'Open Print B', lat: 7.063, lng: 125.602, docPricing: { bw: 300, light: 500, full: 800 } });
  addShop('shop_closed', { name: 'Closed Hours Print', lat: 7.062, lng: 125.6015, schedule: closedSchedule, docPricing: { bw: 300, light: 500, full: 700 } });
  addShop('shop_ask', { name: 'Ask Price Shop', lat: 7.064, lng: 125.603, askOnly: true });
  addShop('shop_home', { name: 'Home Printer', lat: 7.0615, lng: 125.6005, home: true, docPricing: { bw: 200, light: 400, full: 600 } });

  // Also add a Regular (non-Express) catalog item for Regular quote parity.
  store.files.push({
    fileId: 'photo_regular_flyer', ownerId: 'shop_open_1', purpose: 'catalog_item_photo', state: 'ready',
    objectKey: 'private/photo_regular_flyer.png', declaredContentType: 'image/png', detectedContentType: 'image/png',
    originalFilename: 'photo.png', size: 100, createdAt: AT, readyAt: AT, references: [],
  });
  store.catalogItemPhotos.push({ catalogItemId: 'item_regular_flyer', fileId: 'photo_regular_flyer', sortOrder: 0, createdAt: AT });
  store.catalogItems.push({
    ...structuredClone(baseItem),
    id: 'item_regular_flyer', supplierId: 'shop_open_1', supplierServiceId: 'svc_shop_open_1',
    categoryCode: 'document_publication', subcategoryCode: 'document_printing',
    name: 'Regular Flyers', description: 'Standard flyers', active: true, reviewStatus: 'approved',
    express: false, pricingUnit: 'per_unit', basePriceMinor: 500, fromPriceMinor: 500,
    turnaroundMode: 'override', turnaroundHours: 24, printLayouts: ['fit_to_paper'], createdAt: AT, updatedAt: AT,
  });
}

test('optimized Express printer read and Regular quote match full-store pricing byte-for-byte across open, closed, ask-price, home, A3 and Plans', { skip }, async t => {
  const db = createDatabase(process.env);
  const reset = () => resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  t.after(async () => { await reset(); await db.close(); });
  await reset();

  const store = fixture();
  seedMixedMarketplace(store);

  const docBytes = previewPdf();
  const planBytes = planPdf(1728, 2592);
  const objects = new Map([
    ['private/doc.pdf', docBytes],
    ['private/plan.pdf', planBytes],
  ]);
  const docFile = {
    fileId: 'file_doc', ownerId: 'client', purpose: 'artwork', state: 'ready',
    objectKey: 'private/doc.pdf', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
    originalFilename: 'doc.pdf', size: docBytes.length, createdAt: AT, readyAt: AT,
    detected: { pageCount: 2 }, artworkCheck: { status: 'passed' }, references: [],
  };
  const planFile = {
    fileId: 'file_plan', ownerId: 'client', purpose: 'artwork', state: 'ready',
    objectKey: 'private/plan.pdf', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
    originalFilename: 'plan.pdf', size: planBytes.length, createdAt: AT, readyAt: AT,
    detected: { pageCount: 1 }, artworkCheck: { status: 'passed' }, references: [],
  };
  store.files.push(docFile, planFile);

  const docSpec = { fileId: 'file_doc', copies: 2, printVersion: 2, paper: 'a4', colourMode: 'auto', orientation: 'auto', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };
  const a3Spec = { fileId: 'file_doc', copies: 1, printVersion: 2, paper: 'a3', colourMode: 'auto', orientation: 'auto', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };
  const planSpec = { fileId: 'file_plan', copies: 1, printVersion: 2, paper: '24x36', planType: 'whiteprint', colour: 'bw', orientation: 'auto', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };

  ensureExpressPreview(store, docFile, docSpec, 'documents', AT);
  ensureExpressPreview(store, docFile, a3Spec, 'documents', AT);
  ensureExpressPreview(store, planFile, planSpec, 'plans', AT);
  await db.transaction(() => saveStore(db, store));

  const storage = directMemoryStorage(objects);
  const worker = createColourWorker({
    database: db,
    load: () => loadStore(db),
    loadSource: fileId => loadColourSourceStore(db, fileId),
    loadForSave: file => loadColourSaveStore(db, file),
    saveDirect: saveColourAnalysisDirect,
    save: value => saveStore(db, value),
    storage,
    measureExpress: measureExpressPrint,
    renderExpress: renderExpressPrint,
    now: () => AT,
    id,
  });
  await worker();

  // Verify Stage 1 settled all 3 analyses while outputs remain pending_upload.
  const afterStage1 = await loadStore(db);
  const stage1Outputs = afterStage1.files.filter(f => f.expressRendering);
  assert.equal(stage1Outputs.length, 3);
  assert.ok(stage1Outputs.every(f => f.state === 'pending_upload' && f.size === 0));

  const scenarios = [
    { name: 'docs pickup', productType: 'documents', fulfillmentMode: 'pickup', files: [docSpec] },
    { name: 'docs delivery', productType: 'documents', fulfillmentMode: 'delivery', dropoff: { ...location, label: 'Dropoff' }, files: [docSpec] },
    { name: 'a3 pickup', productType: 'documents', fulfillmentMode: 'pickup', files: [a3Spec] },
    { name: 'plans 24x36 pickup', productType: 'plans', fulfillmentMode: 'pickup', files: [planSpec] },
  ];

  const stage1Snapshots = new Map();
  for (const sc of scenarios) {
    const body = {
      location,
      fulfillmentMode: sc.fulfillmentMode,
      ...(sc.dropoff ? { dropoff: sc.dropoff } : {}),
      productType: sc.productType,
      files: sc.files,
      sort: 'nearest',
      shopsOnly: false,
      verifiedOnly: false,
      acceptFirst: true,
      includeUnavailable: true,
    };
    const scopedStore = await loadExpressReadStore(db, 'clerk_client', '/express/shops', sc.files, { productType: sc.productType, includeUnavailable: true, at: AT });
    const fullStore = await loadStore(db);
    const scopedOut = quotedExpressPrinters(scopedStore, scopedStore.users.find(u => u.id === 'client'), body, AT, { forMap: true });
    const fullOut = quotedExpressPrinters(fullStore, fullStore.users.find(u => u.id === 'client'), body, AT, { forMap: true });
    assert.deepEqual(scopedOut, fullOut, `scoped vs full store parity (${sc.name})`);
    stage1Snapshots.set(sc.name, scopedOut);

    if (sc.name === 'docs pickup') {
      assert.ok(scopedOut.shops.some(s => s.supplierId === 'shop_open_1' && s.selectable && s.quote?.totalMinor > 0), 'open shop priced');
      assert.ok(scopedOut.shops.some(s => s.supplierId === 'shop_closed' && !s.selectable && s.quote?.totalMinor > 0), 'closed shop priced');
      assert.ok(scopedOut.shops.some(s => s.supplierId === 'shop_ask' && s.askPrice === true), 'ask-for-price shop included');
    }
    if (sc.name === 'docs delivery') {
      assert.ok(scopedOut.shops.some(s => s.supplierId === 'shop_home' && s.printerType === 'home' && s.quote?.totalMinor > 0), 'home printer priced on delivery');
    }
    if (sc.name === 'plans 24x36 pickup') {
      assert.ok(scopedOut.shops.some(s => s.supplierId === 'shop_open_1' && s.selectable && s.quote?.totalMinor > 0), 'plan shop priced');
    }
  }

  // Regular quote parity using full store (verifying matchIndexFor does not alter Regular pricing).
  const fullForRegular = await loadStore(db);
  const regBody = { catalogItemId: 'item_regular_flyer', quantity: 10, fulfillmentMode: 'pickup' };
  const regQuote1 = await routeOrderMatch({ req: { method: 'POST' }, url: new URL('http://test/me/catalog-quotes'), store: fullForRegular, user: actors.client, readBody: async () => regBody, id, now: () => AT });
  const regQuote2 = await routeOrderMatch({ req: { method: 'POST' }, url: new URL('http://test/me/catalog-quotes'), store: await loadStore(db), user: actors.client, readBody: async () => regBody, id, now: () => AT });
  assert.equal(regQuote1.status, 200);
  assert.deepEqual(regQuote1.body, regQuote2.body);

  // Now materialize Stage 2 for all outputs and verify Stage-1 prices === Stage-2 prices byte-for-byte.
  const materializer = createExpressPdfMaterializer({
    database: db,
    load: () => loadStore(db),
    loadSource: fileId => loadColourSourceStore(db, fileId),
    loadForSave: (file, outputFileId) => loadColourSaveStore(db, file, outputFileId),
    finishDirect: finishExpressOutputUpload,
    save: value => saveStore(db, value),
    storage,
    renderExpress: renderExpressPrint,
    backgroundDelayMs: 0,
    now: () => AT,
  });
  await materializer.drain();

  const afterStage2 = await loadStore(db);
  const stage2Outputs = afterStage2.files.filter(f => f.expressRendering);
  assert.ok(stage2Outputs.every(f => f.state === 'ready' && f.size > 0), 'all outputs materialized to ready');
  assert.ok(stage2Outputs.every(f => objects.get(f.objectKey)?.subarray(0, 5).toString('ascii') === '%PDF-'), 'private PDFs stored');

  for (const sc of scenarios) {
    const body = {
      location,
      fulfillmentMode: sc.fulfillmentMode,
      ...(sc.dropoff ? { dropoff: sc.dropoff } : {}),
      productType: sc.productType,
      files: sc.files,
      sort: 'nearest',
      shopsOnly: false,
      verifiedOnly: false,
      acceptFirst: true,
      includeUnavailable: true,
    };
    const scopedStore = await loadExpressReadStore(db, 'clerk_client', '/express/shops', sc.files, { productType: sc.productType, includeUnavailable: true, at: AT });
    const stage2Out = quotedExpressPrinters(scopedStore, scopedStore.users.find(u => u.id === 'client'), body, AT, { forMap: true });
    assert.deepEqual(stage2Out, stage1Snapshots.get(sc.name), `Stage-1 vs Stage-2 price parity (${sc.name})`);
  }
});

test('two-stage Express preparation materializes Stage 2 transparently on demand for drafts, preview-url and download-url, and handles source deletion cleanly', { skip }, async t => {
  const db = createDatabase(process.env);
  const reset = () => resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  await reset();

  const store = fixture();
  seedMixedMarketplace(store);
  const docBytes = previewPdf();
  const objects = new Map([['private/doc_live.pdf', docBytes], ['private/doc_del.pdf', docBytes]]);
  const liveFile = {
    fileId: 'file_live', ownerId: 'client', purpose: 'artwork', state: 'ready',
    objectKey: 'private/doc_live.pdf', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
    originalFilename: 'live.pdf', size: docBytes.length, createdAt: AT, readyAt: AT,
    detected: { pageCount: 2 }, artworkCheck: { status: 'passed' }, references: [],
  };
  const delFile = {
    ...liveFile, fileId: 'file_del', objectKey: 'private/doc_del.pdf', originalFilename: 'del.pdf',
  };
  store.files.push(liveFile, delFile);
  await db.transaction(() => saveStore(db, store));

  const api = await apiForTest(t, domainClockEnv(AT), { storageHandler: memoryStorageServer(objects) });
  // Stop the API before truncation so its background work cannot deadlock with it.
  t.after(async () => { try { await reset(); } finally { await db.close(); } });
  const spec = { fileId: 'file_live', copies: 1, printVersion: 2, paper: 'a4', colourMode: 'auto', orientation: 'auto', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };

  // 1. Trigger preview and poll until Stage 1 marks it ready.
  let prev = await api('client', 'POST', '/express/preview', { productType: 'documents', files: [spec] });
  for (let i = 0; i < 60 && prev.status === 202; i++) {
    await new Promise(r => setTimeout(r, 25));
    prev = await api('client', 'POST', '/express/preview', { productType: 'documents', files: [spec] });
  }
  assert.equal(prev.status, 200);
  assert.equal(prev.body.files[0].status, 'ready');
  const outputFileId = prev.body.files[0].outputFileId;
  assert.ok(outputFileId);

  // 2. Immediately call priced /express/shops, /files/:id/preview-url, /files/:id/download-url, and /express/drafts.
  const shops = await api('client', 'POST', '/express/shops', {
    location, fulfillmentMode: 'pickup', productType: 'documents',
    files: [{ ...spec, previewKey: prev.body.files[0].analysisKey }],
    sort: 'nearest', shopsOnly: false, verifiedOnly: false, acceptFirst: true, includeUnavailable: true,
  });
  assert.equal(shops.status, 200);
  assert.ok(shops.body.shops.some(s => s.supplierId === 'shop_open_1' && s.quote?.totalMinor > 0));

  const previewUrl = await api('client', 'GET', `/files/${outputFileId}/preview-url?page=1`);
  assert.equal(previewUrl.status, 200, JSON.stringify(previewUrl.body));
  assert.ok(previewUrl.body.url);

  const downloadUrl = await api('client', 'GET', `/files/${outputFileId}/download-url`);
  assert.equal(downloadUrl.status, 200, JSON.stringify(downloadUrl.body));
  assert.ok(downloadUrl.body.url);

  const draft = await api('client', 'POST', '/express/drafts', {
    supplierId: 'shop_open_1', location, fulfillmentMode: 'pickup', acceptFirst: true,
    files: [{ ...spec, previewKey: prev.body.files[0].analysisKey }],
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  assert.equal(draft.body.quote.totalMinor, shops.body.shops.find(s => s.supplierId === 'shop_open_1').quote.totalMinor);

  // Confirm outputFile is now immutable state='ready' with real PDF bytes.
  const outRow = (await db.query('SELECT state, size_bytes, object_key FROM files WHERE file_id = $1', [outputFileId])).rows[0];
  assert.equal(outRow.state, 'ready');
  assert.ok(outRow.size_bytes > 0);
  assert.equal(objects.get(outRow.object_key)?.subarray(0, 5).toString('ascii'), '%PDF-');

  // 3. Source deleted before Stage 2 runs: Stage 2 fails cleanly without leaving a ready output or orphan bytes.
  const storage = directMemoryStorage(objects);
  const storeForDel = await loadStore(db);
  const delSrc = storeForDel.files.find(f => f.fileId === 'file_del');
  const delSpec = { ...spec, fileId: 'file_del' };
  const { key: delKey } = ensureExpressPreview(storeForDel, delSrc, delSpec, 'documents', AT);
  await db.transaction(() => saveStore(db, storeForDel));

  const delWorker = createColourWorker({
    database: db, load: () => loadStore(db),
    loadSource: fileId => loadColourSourceStore(db, fileId),
    loadForSave: file => loadColourSaveStore(db, file),
    saveDirect: saveColourAnalysisDirect,
    save: value => saveStore(db, value),
    storage, measureExpress: measureExpressPrint, renderExpress: renderExpressPrint, now: () => AT, id,
  });
  await delWorker();
  const afterDelStage1 = await loadStore(db);
  const delOutId = afterDelStage1.files.find(f => f.fileId === 'file_del').colourAnalyses.find(a => a.key === delKey).outputFileId;
  const delOutKey = afterDelStage1.files.find(f => f.fileId === delOutId).objectKey;
  assert.equal(afterDelStage1.files.find(f => f.fileId === delOutId).state, 'pending_upload');

  // Mark source as deleteRequested before Stage 2 runs.
  await db.query(`UPDATE files SET data = jsonb_set(data, '{deleteRequestedAt}', to_jsonb($2::text)) WHERE file_id = $1`, ['file_del', AT]);
  const delMat = createExpressPdfMaterializer({
    database: db, load: () => loadStore(db),
    loadSource: fileId => loadColourSourceStore(db, fileId),
    loadForSave: (file, outId) => loadColourSaveStore(db, file, outId),
    finishDirect: finishExpressOutputUpload,
    save: value => saveStore(db, value),
    storage, renderExpress: renderExpressPrint, backgroundDelayMs: 0, now: () => AT,
  });
  await delMat.materialize(delOutId);

  const delOutRow = (await db.query('SELECT state, size_bytes FROM files WHERE file_id = $1', [delOutId])).rows[0];
  assert.notEqual(delOutRow.state, 'ready', 'deleted source must never produce a ready output');
  assert.equal(objects.has(delOutKey), false, 'deleted source must leave no orphan bytes in storage');
});

test('B2: Ask price send and Order-flow Express succeed while Stage 2 is still pending_upload', { skip }, async t => {
  const db = createDatabase(process.env);
  const reset = () => resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE');
  await reset();

  const store = fixture();
  Object.assign(store, {
    orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [],
    acceptedFileFormats: defaultAcceptedFileFormats(),
    productTemplates: defaultProductTemplates(),
    addProductsServices: defaultAddProductsServices(),
  });
  seedMixedMarketplace(store);
  for (const c of store.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  Object.assign(store.settings, {
    serviceFeeSchedule: DEFAULT_SERVICE_FEE_SCHEDULE,
    addProducts: { enabled: true, autoApprove: true },
    hubPickupEnabled: true,
    newOrderFlow: { enabled: true },
    bigOrders: { enabled: true },
  });

  const docBytes = previewPdf();
  const objects = new Map([
    ['private/ask_stage2.pdf', docBytes],
    ['private/oflow_stage2.pdf', docBytes],
  ]);
  const makeArt = (fileId, objectKey) => ({
    fileId, ownerId: 'client', purpose: 'artwork', state: 'ready',
    objectKey, declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
    originalFilename: `${fileId}.pdf`, size: docBytes.length, createdAt: AT, readyAt: AT,
    detected: { pageCount: 2 }, artworkCheck: { status: 'passed' }, references: [],
  });
  const askFile = makeArt('file_ask_stage2', 'private/ask_stage2.pdf');
  const flowFile = makeArt('file_oflow_stage2', 'private/oflow_stage2.pdf');
  store.files.push(askFile, flowFile);

  const askSpec = { fileId: 'file_ask_stage2', copies: 1, printVersion: 2, paper: 'a4', colourMode: 'auto', orientation: 'auto', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };
  const flowSpec = { fileId: 'file_oflow_stage2', copies: 1, colour: 'colour', colourMode: 'auto', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };
  await db.transaction(() => saveStore(db, store));

  const api = await apiForTest(t, domainClockEnv(AT), { storageHandler: memoryStorageServer(objects) });
  // Stop the API before truncation so its background work cannot deadlock with it.
  t.after(async () => { try { await reset(); } finally { await db.close(); } });

  // Create approved ap_document_printing table for shop_open_1 before seeding Stage-1 pending_upload outputs.
  const tbl = await api('shop_open_1', 'POST', '/me/template-products', {
    addProductsServiceId: 'ap_document_printing',
    readyTime: 60,
    prices: [
      { optionKey: 'bw.a4', priceMinor: 200 },
      { optionKey: 'light.a4', priceMinor: 400 },
      { optionKey: 'full.a4', priceMinor: 600 },
    ],
  });
  assert.equal(tbl.status, 201, JSON.stringify(tbl.body));

  // Queue and run Stage 1 ONLY so both outputs sit in state='pending_upload' right before the HTTP calls.
  const preStage1 = await loadStore(db);
  const { key: askKey } = ensureExpressPreview(preStage1, preStage1.files.find(f => f.fileId === 'file_ask_stage2'), askSpec, 'documents', AT);
  const { key: flowKey } = ensureExpressPreview(preStage1, preStage1.files.find(f => f.fileId === 'file_oflow_stage2'), flowSpec, 'documents', AT);
  await db.transaction(() => saveStore(db, preStage1));

  const stage1Worker = createColourWorker({
    database: db, load: () => loadStore(db),
    loadSource: fileId => loadColourSourceStore(db, fileId),
    loadForSave: file => loadColourSaveStore(db, file),
    saveDirect: saveColourAnalysisDirect,
    save: value => saveStore(db, value),
    storage: directMemoryStorage(objects),
    measureExpress: measureExpressPrint, renderExpress: renderExpressPrint, now: () => AT, id,
  });
  await stage1Worker();

  const afterStage1 = await loadStore(db);
  const askOutId = afterStage1.files.find(f => f.fileId === 'file_ask_stage2').colourAnalyses.find(a => a.key === askKey).outputFileId;
  const flowOutId = afterStage1.files.find(f => f.fileId === 'file_oflow_stage2').colourAnalyses.find(a => a.key === flowKey).outputFileId;
  assert.equal(afterStage1.files.find(f => f.fileId === askOutId).state, 'pending_upload');
  assert.equal(afterStage1.files.find(f => f.fileId === flowOutId).state, 'pending_upload');

  // 1. POST /express/ask-price while output is still pending_upload must materialize Stage 2 and return 201 (not 409).
  const askRes = await api('client', 'POST', '/express/ask-price', {
    location, fulfillmentMode: 'pickup', acceptFirst: true, looksRight: true,
    productType: 'documents', supplierId: 'shop_ask',
    files: [{ ...askSpec, previewKey: askKey }],
  });
  assert.equal(askRes.status, 201, JSON.stringify(askRes.body));
  const askOutRow = (await db.query('SELECT state, size_bytes FROM files WHERE file_id = $1', [askOutId])).rows[0];
  assert.equal(askOutRow.state, 'ready', 'Ask price send must materialize Stage 2 output');
  assert.ok(askOutRow.size_bytes > 0);

  // 2. Order-flow /shops must return quoted shops while output is still pending_upload,
  //    and /requests must materialize Stage 2 and return 201.
  assert.equal((await db.query('SELECT state FROM files WHERE file_id = $1', [flowOutId])).rows[0].state, 'pending_upload');

  const flowJob = { serviceId: 'ap_document_printing', quantity: 1, specs: { box: 'light.a4', sides: 'one', layout: 'fit_to_paper' }, fileIds: ['file_oflow_stage2'], artworkLinks: [] };
  const flowShops = await api('client', 'POST', '/me/order-flow/shops', { ...flowJob, origin: location });
  assert.equal(flowShops.status, 200, JSON.stringify(flowShops.body));
  assert.ok(flowShops.body.shops.some(s => s.supplierId === 'shop_open_1'), `Order-flow /shops must not return empty during Stage 2: ${JSON.stringify(flowShops.body)}`);
  assert.equal((await db.query('SELECT state FROM files WHERE file_id = $1', [flowOutId])).rows[0].state, 'pending_upload', 'read-only /shops must not block on Stage 2');

  const flowReq = await api('client', 'POST', '/me/order-flow/requests', {
    ...flowJob, target: 'shop', supplierId: 'shop_open_1', addressId: null, origin: location, date: '2026-10-05',
  });
  assert.equal(flowReq.status, 201, JSON.stringify(flowReq.body));
  const flowOutRow = (await db.query('SELECT state, size_bytes FROM files WHERE file_id = $1', [flowOutId])).rows[0];
  assert.equal(flowOutRow.state, 'ready', 'Order-flow request creation must materialize Stage 2 output');
  assert.ok(flowOutRow.size_bytes > 0);
});

test('B5: concurrent Stage-2 materializations never hold DB connections or block unrelated queries', { skip }, async t => {
  const db = createDatabase({ ...process.env, DATABASE_POOL_MAX: '4' });
  const reset = () => resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  t.after(async () => { await reset(); await db.close(); });
  await reset();

  const store = fixture();
  store.taxonomy = defaultTaxonomy();
  const docBytes = previewPdf();
  const objects = new Map();
  const outputIds = [];

  for (let i = 1; i <= 6; i++) {
    const srcId = `src_pool_${i}`;
    const outId = `out_pool_${i}`;
    const srcKey = `private/${srcId}.pdf`;
    objects.set(srcKey, docBytes);
    const spec = { fileId: srcId, copies: 1, printVersion: 2, paper: 'a4', colourMode: 'auto', orientation: 'auto', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };
    const srcFile = {
      fileId: srcId, ownerId: 'client', purpose: 'artwork', state: 'ready',
      objectKey: srcKey, declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
      originalFilename: `p${i}.pdf`, size: docBytes.length, createdAt: AT, readyAt: AT,
      detected: { pageCount: 2 }, artworkCheck: { status: 'passed' }, references: [],
    };
    const { analysis, key, request } = ensureExpressPreview(store, srcFile, spec, 'documents', AT);
    Object.assign(analysis, { status: 'ready', completedAt: AT, outputFileId: outId, pages: [{ page: 1, strongColourBps: 0, printColour: 'bw', outputPage: 1 }] });
    const outFile = {
      fileId: outId, objectKey: `artwork/express/${outId}.pdf`, ownerId: 'client', purpose: 'artwork',
      originalFilename: 'print-ready.pdf', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
      state: 'pending_upload', size: 0, detected: { pageCount: 1 }, artworkCheck: { status: 'passed', checkedAt: AT },
      createdAt: AT, references: [],
      expressRendering: { key, request: structuredClone(request), sourceFileId: srcId },
    };
    store.files.push(srcFile, outFile);
    outputIds.push(outId);
  }
  await db.transaction(() => saveStore(db, store));

  // Serialize mock renders (mimicking the single PDF worker FIFO queue, 250ms each).
  let queueTail = Promise.resolve();
  const serializedRender = () => {
    const next = queueTail.then(async () => {
      await delay(250);
      return { pages: [{ page: 1, strongColourBps: 0, printColour: 'bw', outputPage: 1 }], bytes: Buffer.from('%PDF-1.4\n%%EOF\n') };
    });
    queueTail = next.catch(() => {});
    return next;
  };

  const materializer = createExpressPdfMaterializer({
    database: db, load: () => loadStore(db),
    loadSource: fileId => loadColourSourceStore(db, fileId),
    loadForSave: (file, outId) => loadColourSaveStore(db, file, outId),
    finishDirect: finishExpressOutputUpload,
    save: value => saveStore(db, value),
    storage: directMemoryStorage(objects),
    renderExpress: serializedRender,
    backgroundDelayMs: 0,
    now: () => AT,
  });

  // Launch 6 concurrent materializations against a pool of max 4 connections.
  const allDone = Promise.all(outputIds.map(outId => materializer.ensureReady(outId)));
  await delay(60);

  // While all 6 are rendering/queued, an unrelated DB query must return immediately.
  const t0 = performance.now();
  const probe = await db.query('SELECT 1 AS ok');
  const probeMs = performance.now() - t0;
  assert.equal(probe.rows[0].ok, 1);
  assert.ok(probeMs < 200, `unrelated query waited ${Math.round(probeMs)} ms while 6 Stage-2 materializations ran on a pool of 4`);

  await allDone;
  const { rows } = await db.query('SELECT file_id, state, size_bytes FROM files WHERE file_id = ANY($1::text[])', [outputIds]);
  assert.equal(rows.length, 6);
  assert.ok(rows.every(r => r.state === 'ready' && r.size_bytes > 0), 'all 6 outputs materialized cleanly');
});

/**
 * Builds a small valid multi-page A4 PDF (~6.1 MiB source) reusing one
 * 1200x1700 pseudo-random RGB Image XObject across `pages` pages.
 * Stage 1 measures all pages cleanly, while Stage 2 300-DPI zlib encoding
 * exceeds the 64 MiB output cap and fails with `colour_output_too_large`.
 */
function oversizeStage2NoisePdf(pages = 16) {
  const imgW = 1200, imgH = 1700;
  // Deterministic PRNG bytes (fast, incompressible) so tests are reproducible.
  const imgBytes = Buffer.allocUnsafe(imgW * imgH * 3);
  let state = 0x9e3779b9;
  for (let i = 0; i < imgBytes.length; i += 4) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    const rem = imgBytes.length - i;
    if (rem >= 4) imgBytes.writeUInt32LE(state >>> 0, i);
    else for (let j = 0; j < rem; j++) imgBytes[i + j] = (state >>> (j * 8)) & 0xff;
  }
  const contentStream = Buffer.from('q 595.28 0 0 841.89 0 0 cm /Im0 Do Q\n', 'ascii');
  const objects = [];
  // 1: Catalog, 2: Pages, 3: Image XObject, 4: Content stream, 5..4+pages: Page objects
  const pageRefs = Array.from({ length: pages }, (_, i) => `${5 + i} 0 R`).join(' ');
  objects.push(Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'ascii'));
  objects.push(Buffer.from(`<< /Type /Pages /Kids [${pageRefs}] /Count ${pages} >>`, 'ascii'));
  objects.push(Buffer.concat([
    Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${imgW} /Height ${imgH} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Length ${imgBytes.length} >>\nstream\n`, 'ascii'),
    imgBytes,
    Buffer.from('\nendstream', 'ascii'),
  ]));
  objects.push(Buffer.concat([
    Buffer.from(`<< /Length ${contentStream.length} >>\nstream\n`, 'ascii'),
    contentStream,
    Buffer.from('\nendstream', 'ascii'),
  ]));
  for (let i = 0; i < pages; i++) {
    objects.push(Buffer.from(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /XObject << /Im0 3 0 R >> >> /Contents 4 0 R >>`,
      'ascii',
    ));
  }
  const parts = [Buffer.from('%PDF-1.4\n%\xff\xff\xff\xff\n', 'latin1')];
  const offsets = [0];
  let pos = parts[0].length;
  for (let i = 0; i < objects.length; i++) {
    offsets.push(pos);
    const hdr = Buffer.from(`${i + 1} 0 obj\n`, 'ascii');
    const ftr = Buffer.from('\nendobj\n', 'ascii');
    parts.push(hdr, objects[i], ftr);
    pos += hdr.length + objects[i].length + ftr.length;
  }
  const xrefPos = pos;
  const xref = [`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`];
  for (let i = 1; i <= objects.length; i++) xref.push(`${String(offsets[i]).padStart(10, '0')} 00000 n \n`);
  xref.push(`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`);
  parts.push(Buffer.from(xref.join(''), 'ascii'));
  return Buffer.concat(parts);
}

test('N1: One order flow /shops and /calendar price shops and dates while Stage 2 is pending_upload, and /requests materializes Stage 2', { skip }, async t => {
  const db = createDatabase(process.env);
  const reset = () => resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE');
  await reset();

  const store = fixture();
  Object.assign(store, {
    orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [],
    acceptedFileFormats: defaultAcceptedFileFormats(),
    productTemplates: defaultProductTemplates(),
    addProductsServices: defaultAddProductsServices(),
  });
  seedMixedMarketplace(store);
  for (const c of store.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  Object.assign(store.settings, {
    serviceFeeSchedule: DEFAULT_SERVICE_FEE_SCHEDULE,
    addProducts: { enabled: true, autoApprove: true },
    hubPickupEnabled: true,
    oneOrderFlow: { enabled: true },
    bigOrders: { enabled: true },
  });

  const docBytes = previewPdf();
  const objects = new Map([['private/one_flow_stage2.pdf', docBytes]]);
  store.files.push({
    fileId: 'file_one_flow', ownerId: 'client', purpose: 'artwork', state: 'ready',
    objectKey: 'private/one_flow_stage2.pdf', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
    originalFilename: 'one_flow.pdf', size: docBytes.length, createdAt: AT, readyAt: AT,
    detected: { pageCount: 2 }, artworkCheck: { status: 'passed' }, references: [],
  });
  await db.transaction(() => saveStore(db, store));

  const api = await apiForTest(t, domainClockEnv(AT), { storageHandler: memoryStorageServer(objects) });
  // Stop the API before truncation so its background work cannot deadlock with it.
  t.after(async () => { try { await reset(); } finally { await db.close(); } });

  const tbl = await api('shop_open_1', 'POST', '/me/template-products', {
    addProductsServiceId: 'ap_document_printing',
    readyTime: 60,
    prices: [
      { optionKey: 'bw.a4', priceMinor: 200 },
      { optionKey: 'light.a4', priceMinor: 400 },
      { optionKey: 'full.a4', priceMinor: 600 },
    ],
  });
  assert.equal(tbl.status, 201, JSON.stringify(tbl.body));

  // Queue and run Stage 1 ONLY so the Express output stays in state='pending_upload'.
  const flowSpec = { fileId: 'file_one_flow', copies: 1, colour: 'colour', colourMode: 'auto', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };
  const preStage1 = await loadStore(db);
  const { key: flowKey } = ensureExpressPreview(preStage1, preStage1.files.find(f => f.fileId === 'file_one_flow'), flowSpec, 'documents', AT);
  await db.transaction(() => saveStore(db, preStage1));

  const stage1Worker = createColourWorker({
    database: db, load: () => loadStore(db),
    loadSource: fileId => loadColourSourceStore(db, fileId),
    loadForSave: file => loadColourSaveStore(db, file),
    saveDirect: saveColourAnalysisDirect,
    save: value => saveStore(db, value),
    storage: directMemoryStorage(objects),
    measureExpress: measureExpressPrint, renderExpress: renderExpressPrint, now: () => AT, id,
  });
  await stage1Worker();

  const afterStage1 = await loadStore(db);
  const outId = afterStage1.files.find(f => f.fileId === 'file_one_flow').colourAnalyses.find(a => a.key === flowKey).outputFileId;
  assert.equal(afterStage1.files.find(f => f.fileId === outId).state, 'pending_upload');

  const jobBase = {
    serviceId: 'ap_document_printing',
    quantity: 1,
    specs: { box: 'light.a4', sides: 'one', layout: 'fit_to_paper' },
    fileIds: ['file_one_flow'],
    artworkLinks: [],
  };

  // 1. POST /me/one-order-flow/shops during Stage 2 must price shop_open_1 (never specs_unavailable).
  const mapRes = await api('client', 'POST', '/me/one-order-flow/shops', { ...jobBase, mode: 'now', origin: location });
  assert.equal(mapRes.status, 200, JSON.stringify(mapRes.body));
  const shopCard = mapRes.body.shops?.find(s => s.supplierId === 'shop_open_1');
  assert.ok(shopCard, `shop_open_1 missing from map: ${JSON.stringify(mapRes.body)}`);
  assert.equal(shopCard.selectable, true, `shop_open_1 must be selectable during Stage 2: ${JSON.stringify(shopCard)}`);
  assert.equal(shopCard.unavailabilityReason, null);
  assert.ok(shopCard.price?.totalMinor > 0, `shop_open_1 must have a price: ${JSON.stringify(shopCard)}`);
  assert.ok(shopCard.selectionToken, 'selectionToken must be returned');
  assert.equal(mapRes.body.pick?.supplierId, 'shop_open_1', 'map pick must select shop_open_1 during Stage 2');
  assert.ok(mapRes.body.earliestDay, 'map earliestDay must not be null during Stage 2');

  // 2. POST /me/one-order-flow/calendar during Stage 2 must return real dates and prices.
  const calRes = await api('client', 'POST', '/me/one-order-flow/calendar', { ...jobBase, days: 7 });
  assert.equal(calRes.status, 200, JSON.stringify(calRes.body));
  assert.ok(calRes.body.earliestDay, `calendar earliestDay must not be null: ${JSON.stringify(calRes.body)}`);
  assert.equal(calRes.body.expressAvailable, true, 'calendar expressAvailable must be true during Stage 2');
  assert.ok(calRes.body.days?.some(d => d.status === 'secured' && d.priceMinor > 0), `calendar must have priced days: ${JSON.stringify(calRes.body.days)}`);

  // Both read-only routes must leave Stage 2 pending_upload.
  assert.equal((await db.query('SELECT state FROM files WHERE file_id = $1', [outId])).rows[0].state, 'pending_upload');

  // 3. POST /me/one-order-flow/requests materializes Stage 2 and creates the request.
  const reqRes = await api('client', 'POST', '/me/one-order-flow/requests', {
    ...jobBase, mode: 'now', origin: location, supplierId: 'shop_open_1', selectionToken: shopCard.selectionToken,
  });
  assert.equal(reqRes.status, 201, JSON.stringify(reqRes.body));
  const outRow = (await db.query('SELECT state, size_bytes FROM files WHERE file_id = $1', [outId])).rows[0];
  assert.equal(outRow.state, 'ready', 'One order flow request must materialize Stage 2');
  assert.ok(outRow.size_bytes > 0);
});

test('N2a: Stage-2 > 64 MiB failure after Stage-1 ready returns 409 express_preview_required instead of a silent 201 fallback draft until preview is re-polled', { skip }, async t => {
  const db = createDatabase(process.env);
  const reset = () => resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  await reset();

  const store = fixture();
  seedMixedMarketplace(store);
  const noisePdf = oversizeStage2NoisePdf(16);
  const objects = new Map([['private/noise_oversize.pdf', noisePdf]]);
  store.files.push({
    fileId: 'file_noise_big', ownerId: 'client', purpose: 'artwork', state: 'ready',
    objectKey: 'private/noise_oversize.pdf', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
    originalFilename: 'noise_oversize.pdf', size: noisePdf.length, createdAt: AT, readyAt: AT,
    detected: { pageCount: 16 }, artworkCheck: { status: 'passed' }, references: [],
  });
  await db.transaction(() => saveStore(db, store));

  const spec = { fileId: 'file_noise_big', copies: 1, printVersion: 2, paper: 'a4', colourMode: 'auto', orientation: 'auto', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };

  // Queue and run Stage 1 ONLY so the analysis is 'ready' and output is 'pending_upload'.
  const preStage1 = await loadStore(db);
  const { key: previewKey } = ensureExpressPreview(preStage1, preStage1.files.find(f => f.fileId === 'file_noise_big'), spec, 'documents', AT);
  await db.transaction(() => saveStore(db, preStage1));

  const stage1Worker = createColourWorker({
    database: db, load: () => loadStore(db),
    loadSource: fileId => loadColourSourceStore(db, fileId),
    loadForSave: file => loadColourSaveStore(db, file),
    saveDirect: saveColourAnalysisDirect,
    save: value => saveStore(db, value),
    storage: directMemoryStorage(objects),
    measureExpress: measureExpressPrint, renderExpress: renderExpressPrint, now: () => AT, id,
  });
  await stage1Worker();

  const afterStage1 = await loadStore(db);
  const analysis1 = afterStage1.files.find(f => f.fileId === 'file_noise_big').colourAnalyses.find(a => a.key === previewKey);
  assert.equal(analysis1.status, 'ready');
  const outId = analysis1.outputFileId;
  assert.equal(afterStage1.files.find(f => f.fileId === outId).state, 'pending_upload');

  const api = await apiForTest(t, domainClockEnv(AT), { storageHandler: memoryStorageServer(objects) });
  // Stop the API before truncation so its background work cannot deadlock with it.
  t.after(async () => { try { await reset(); } finally { await db.close(); } });

  // 1. Draft while Stage 2 is pending_upload triggers on-demand Stage 2 -> fails with > 64 MiB -> MUST return 409 (never 201 fallback).
  const draft1 = await api('client', 'POST', '/express/drafts', {
    supplierId: 'shop_open_1', location, fulfillmentMode: 'pickup', acceptFirst: true,
    files: [{ ...spec, previewKey }],
  });
  assert.equal(draft1.status, 409, `Expected 409 on Stage-2 oversize failure, got ${draft1.status}: ${JSON.stringify(draft1.body)}`);
  assert.equal(draft1.body.error, 'express_preview_required');

  const outRow = (await db.query('SELECT state FROM files WHERE file_id = $1', [outId])).rows[0];
  assert.equal(outRow.state, 'deleted', 'failed Stage-2 output must be marked deleted');

  // 2. A second draft attempt BEFORE re-polling preview (background-failed race) MUST ALSO return 409.
  const draft2 = await api('client', 'POST', '/express/drafts', {
    supplierId: 'shop_open_1', location, fulfillmentMode: 'pickup', acceptFirst: true,
    files: [{ ...spec, previewKey }],
  });
  assert.equal(draft2.status, 409, `Expected 409 before preview refresh, got ${draft2.status}: ${JSON.stringify(draft2.body)}`);
  assert.equal(draft2.body.error, 'express_preview_required');

  // 3. Re-poll POST /express/preview -> exposes the failed status and fallback notice to the client.
  const prev = await api('client', 'POST', '/express/preview', { productType: 'documents', files: [spec] });
  assert.equal(prev.status, 200, JSON.stringify(prev.body));
  assert.equal(prev.body.files[0].status, 'failed');
  assert.equal(prev.body.files[0].fallback?.originalFile, true);
  assert.equal(prev.body.files[0].fallback?.reason, 'colour_output_too_large');

  // 4. After the client has seen the fallback preview, an explicit fallback draft succeeds with renderStatus='fallback'.
  const draft3 = await api('client', 'POST', '/express/drafts', {
    supplierId: 'shop_open_1', location, fulfillmentMode: 'pickup', acceptFirst: true,
    files: [{ ...spec, previewKey }],
  });
  assert.equal(draft3.status, 201, JSON.stringify(draft3.body));
  assert.equal(draft3.body.printPreview?.[0]?.renderStatus, 'fallback');
  assert.equal(draft3.body.printPreview?.[0]?.fallback?.reason, 'colour_output_too_large');
});

test('N2b: transient storage PUT error during Stage 2 returns 409 and leaves output pending_upload so retry succeeds', { skip }, async t => {
  const db = createDatabase(process.env);
  const reset = () => resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
  await reset();

  const store = fixture();
  seedMixedMarketplace(store);
  const docBytes = previewPdf();
  const objects = new Map([['private/put_retry.pdf', docBytes]]);
  store.files.push({
    fileId: 'file_put_retry', ownerId: 'client', purpose: 'artwork', state: 'ready',
    objectKey: 'private/put_retry.pdf', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
    originalFilename: 'put_retry.pdf', size: docBytes.length, createdAt: AT, readyAt: AT,
    detected: { pageCount: 2 }, artworkCheck: { status: 'passed' }, references: [],
  });
  await db.transaction(() => saveStore(db, store));

  const spec = { fileId: 'file_put_retry', copies: 1, printVersion: 2, paper: 'a4', colourMode: 'auto', orientation: 'auto', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };

  // Queue and run Stage 1 ONLY so the output sits in state='pending_upload'.
  const preStage1 = await loadStore(db);
  const { key: previewKey } = ensureExpressPreview(preStage1, preStage1.files.find(f => f.fileId === 'file_put_retry'), spec, 'documents', AT);
  await db.transaction(() => saveStore(db, preStage1));

  const stage1Worker = createColourWorker({
    database: db, load: () => loadStore(db),
    loadSource: fileId => loadColourSourceStore(db, fileId),
    loadForSave: file => loadColourSaveStore(db, file),
    saveDirect: saveColourAnalysisDirect,
    save: value => saveStore(db, value),
    storage: directMemoryStorage(objects),
    measureExpress: measureExpressPrint, renderExpress: renderExpressPrint, now: () => AT, id,
  });
  await stage1Worker();

  const afterStage1 = await loadStore(db);
  const outId = afterStage1.files.find(f => f.fileId === 'file_put_retry').colourAnalyses.find(a => a.key === previewKey).outputFileId;
  assert.equal(afterStage1.files.find(f => f.fileId === outId).state, 'pending_upload');

  let failExpressPut = true;
  let failedPutCount = 0;
  const api = await apiForTest(t, domainClockEnv(AT), {
    storageHandler: memoryStorageServer(objects, {
      onPut(key, _body, res) {
        if (failExpressPut && key.startsWith('artwork/express/')) {
          failedPutCount++;
          res.writeHead(500, { 'Content-Type': 'text/plain' });
          res.end('simulated transient storage outage');
          return false;
        }
        return true;
      },
    }),
  });
  // Stop the API before truncation so its background work cannot deadlock with it.
  t.after(async () => { try { await reset(); } finally { await db.close(); } });

  // 1. Draft while storage PUT is returning 500 -> MUST return 409 (never 201 fallback),
  //    output MUST stay pending_upload, and analysis MUST stay ready.
  const draftFail = await api('client', 'POST', '/express/drafts', {
    supplierId: 'shop_open_1', location, fulfillmentMode: 'pickup', acceptFirst: true,
    files: [{ ...spec, previewKey }],
  });
  assert.equal(draftFail.status, 409, `Expected 409 on transient storage PUT failure, got ${draftFail.status}: ${JSON.stringify(draftFail.body)}`);
  assert.equal(draftFail.body.error, 'express_preview_required');
  assert.ok(failedPutCount >= 1, 'storage PUT must have been attempted and failed');

  const outAfterFail = (await db.query('SELECT state FROM files WHERE file_id = $1', [outId])).rows[0];
  assert.equal(outAfterFail.state, 'pending_upload', 'transient PUT error must leave output pending_upload');
  const srcAfterFail = (await db.query('SELECT data FROM files WHERE file_id = $1', ['file_put_retry'])).rows[0].data;
  assert.equal(srcAfterFail.colourAnalyses.find(a => a.key === previewKey).status, 'ready', 'transient PUT error must NOT mark analysis failed');

  // 2. Storage recovers -> retry POST /express/drafts -> succeeds with 201 and ready 300-DPI PDF!
  failExpressPut = false;
  const draftOk = await api('client', 'POST', '/express/drafts', {
    supplierId: 'shop_open_1', location, fulfillmentMode: 'pickup', acceptFirst: true,
    files: [{ ...spec, previewKey }],
  });
  assert.equal(draftOk.status, 201, JSON.stringify(draftOk.body));
  assert.equal(draftOk.body.printPreview?.[0]?.renderStatus, 'ready');
  const outAfterRetry = (await db.query('SELECT state, size_bytes, object_key FROM files WHERE file_id = $1', [outId])).rows[0];
  assert.equal(outAfterRetry.state, 'ready', 'retry after storage recovery must materialize output to ready');
  assert.ok(outAfterRetry.size_bytes > 0);
  assert.equal(objects.get(outAfterRetry.object_key)?.subarray(0, 5).toString('ascii'), '%PDF-');
});

test('B-1: Operations offer on a big-order Express Plans request succeeds even when Stage 2 fails with stage2FailureUnseen set', { skip }, async t => {
  const db = createDatabase(process.env);
  const reset = () => resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats, product_templates, add_products_services RESTART IDENTITY CASCADE');
  await reset();

  const store = fixture();
  Object.assign(store, {
    orders: [], orderJobs: [], orderLineItems: [], orderLineItemOptions: [], orderInvoices: [],
    acceptedFileFormats: defaultAcceptedFileFormats(),
    productTemplates: defaultProductTemplates(),
    addProductsServices: defaultAddProductsServices(),
  });
  seedMixedMarketplace(store);
  for (const c of store.taxonomy.categories) Object.assign(c, defaultCategoryAddProducts()[c.code]);
  Object.assign(store.settings, {
    serviceFeeSchedule: DEFAULT_SERVICE_FEE_SCHEDULE,
    addProducts: { enabled: true, autoApprove: true },
    hubPickupEnabled: true,
    newOrderFlow: { enabled: true },
    bigOrders: { enabled: true },
  });

  const planBytes = planPdf(1440, 2160);
  const objects = new Map([['private/big_plan_stage2.pdf', planBytes]]);
  store.files.push({
    fileId: 'file_big_plan', ownerId: 'client', purpose: 'artwork', state: 'ready',
    objectKey: 'private/big_plan_stage2.pdf', declaredContentType: 'application/pdf', detectedContentType: 'application/pdf',
    originalFilename: 'big_plan.pdf', size: planBytes.length, createdAt: AT, readyAt: AT,
    detected: { pageCount: 1 }, artworkCheck: { status: 'passed' }, references: [],
  });
  await db.transaction(() => saveStore(db, store));

  const api = await apiForTest(t, domainClockEnv(AT), { storageHandler: memoryStorageServer(objects) });
  // Stop the API before truncation so its background work cannot deadlock with it.
  t.after(async () => { try { await reset(); } finally { await db.close(); } });

  // Publish an approved Plans table for shop_open_1.
  const tbl = await api('shop_open_1', 'POST', '/me/template-products', {
    addProductsServiceId: 'ap_plans',
    readyTime: 60,
    prices: [{ optionKey: 'whiteprint_bw.a2_20x30', priceMinor: 2000 }],
  });
  assert.equal(tbl.status, 201, JSON.stringify(tbl.body));

  // 1. Client sends a big-order Plans request to Admin (150 copies).
  const reqBody = {
    serviceId: 'ap_plans',
    quantity: 150,
    specs: { box: 'whiteprint_bw.a2_20x30', layout: 'fit_to_paper' },
    fileIds: ['file_big_plan'],
    artworkLinks: [],
    target: 'admin',
    need: 'Large plan set for site review',
    date: '2026-10-05',
  };
  const created = await api('client', 'POST', '/me/order-flow/requests', reqBody);
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const requestId = created.body.deal.id;

  // 2. Wait for Stage 1 (or run it directly) so analysis is 'ready' with pending_upload output,
  //    then fail Stage 2 permanently with colour_output_too_large so stage2FailureUnseen=true is set.
  const stage1Worker = createColourWorker({
    database: db, load: () => loadStore(db),
    loadSource: fileId => loadColourSourceStore(db, fileId),
    loadForSave: file => loadColourSaveStore(db, file),
    saveDirect: saveColourAnalysisDirect,
    save: value => saveStore(db, value),
    storage: directMemoryStorage(objects),
    measureExpress: measureExpressPrint, renderExpress: renderExpressPrint, now: () => AT, id,
  });
  await stage1Worker();

  const afterStage1 = await loadStore(db);
  const src1 = afterStage1.files.find(f => f.fileId === 'file_big_plan');
  const planAnalysis = src1.colourAnalyses.find(a => a.request?.express?.productType === 'plans');
  assert.equal(planAnalysis?.status, 'ready');
  const outId = planAnalysis.outputFileId;

  // Ensure the output is pending_upload (in case background drain already ran on apiForTest, reset for deterministic failure injection).
  await db.query(`UPDATE files SET state = 'pending_upload', size_bytes = 0 WHERE file_id = $1`, [outId]);

  const failingMaterializer = createExpressPdfMaterializer({
    database: db, load: () => loadStore(db),
    loadSource: fileId => loadColourSourceStore(db, fileId),
    loadForSave: (file, idArg) => loadColourSaveStore(db, file, idArg),
    finishDirect: finishExpressOutputUpload,
    save: value => saveStore(db, value),
    storage: directMemoryStorage(objects),
    renderExpress: async () => { throw Object.assign(new Error('oversize'), { code: 'colour_output_too_large' }); },
    backgroundDelayMs: 0,
    now: () => AT,
  });
  const matOutcome = await failingMaterializer.materialize(outId);
  assert.equal(matOutcome.status, 'failed');

  const srcAfterFail = (await db.query('SELECT data FROM files WHERE file_id = $1', ['file_big_plan'])).rows[0].data;
  const failedEntry = srcAfterFail.colourAnalyses.find(a => a.key === planAnalysis.key);
  assert.equal(failedEntry.status, 'failed');
  assert.equal(failedEntry.error, 'colour_output_too_large');
  assert.equal(failedEntry.stage2FailureUnseen, true);

  // 3. Operations assigns the big order and sends an offer -> MUST succeed with 200 (never 409 express_preview_required).
  const assign = await api('ops', 'POST', `/ops/big-orders/${requestId}/assign`, { expectedVersion: 1 });
  assert.equal(assign.status, 200, JSON.stringify(assign.body));

  const offer = await api('ops', 'POST', `/ops/order-flow/requests/${requestId}/reply`, {
    expectedVersion: 1,
    action: 'offer',
    readyAt: '2026-10-05T08:00:00.000Z',
    supplierId: 'shop_open_1',
    addressId: null,
    fileChecked: true,
    shopConfirmed: true,
  });
  assert.equal(offer.status, 200, `Operations offer must not be blocked by stage2FailureUnseen: ${JSON.stringify(offer.body)}`);
  assert.equal(offer.body.deal.status, 'discussing');
  assert.ok(offer.body.deal.events?.[0]?.totalMinor > 0, `expected positive offer totalMinor: ${JSON.stringify(offer.body.deal)}`);

  // 4. Client accepts the Operations offer on the already-sent request -> MUST also succeed with 200.
  const accept = await api('client', 'POST', `/me/order-flow/requests/${requestId}/reply`, {
    expectedVersion: offer.body.deal.version,
    action: 'accept',
    offerId: offer.body.deal.events[0].id,
  });
  assert.equal(accept.status, 200, `Client accept on offered big order must succeed: ${JSON.stringify(accept.body)}`);
  assert.equal(accept.body.deal.status, 'agreed');

  // 5. Client's own direct Express draft on that same unseen-failed variant is STILL refused with 409 express_preview_required.
  const directDraft = await api('client', 'POST', '/express/drafts', {
    supplierId: 'shop_open_1', location, fulfillmentMode: 'pickup', productType: 'plans', acceptFirst: true,
    files: [{
      fileId: 'file_big_plan', copies: 1, printVersion: 2, paper: 'a2', planType: 'whiteprint', colour: 'bw',
      orientation: 'auto', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [], previewKey: planAnalysis.key,
    }],
  });
  assert.equal(directDraft.status, 409, `Direct client draft must still be gated by stage2FailureUnseen: ${JSON.stringify(directDraft.body)}`);
  assert.equal(directDraft.body.error, 'express_preview_required');
});
