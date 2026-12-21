import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import pg from 'pg';
import { setTimeout as delay } from 'node:timers/promises';
import { createDatabase, DOMAIN_MUTATION_LOCK } from '../src/database.js';
import { loadStore, saveStore, loadColourSourceStore, loadColourSaveStore, loadExpressReadStore } from '../src/postgres-store.js';
import { createColourWorker, COLOUR_EXPRESS_STREAK } from '../src/colour-worker.js';
import { queueColourRequest, sourceColourRequest } from '../src/colour-analysis.js';
import { ensureExpressPreview } from '../src/express-print.js';
import { setupOrders, instrument } from './fixtures/order-reads.js';
import { setupSaveParity } from './fixtures/save-parity.js';
import { parityApiForTest } from './fixtures/read-parity.js';
import { quotedExpressPrinters } from '../src/order-match-routes.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, id, AT } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { previewPdf, planPdf } from './helpers/preview-fixtures.mjs';

// Express printer list wait (the client's printer step cannot ask for printers
// until every file is prepared). Production on 4 December 2026: a preview
// requested right after an upload took 37-332 s, an idle one 6 s, because the
// colour worker ran one job per wake-up, dropped wake-ups while busy and left
// the rest to the 30 s lifecycle tick. The test server's tick is one hour, so a
// stranded job fails these budgets instead of passing late.
const skip = !process.env.DATABASE_URL;
const PREVIEW_BUDGET_MS = 20_000; // three real renders plus five source analyses, measured ~3 s locally
const PRINTER_LIST_BUDGET_MS = 1_000; // the brief's server budget for a typical printer read
const location = { lat: 7.06, lng: 125.6 };
const reset = db => resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');

function artwork(fileId, bytes, pageCount, ownerId = 'client') {
  return { fileId, ownerId, purpose: 'artwork', state: 'ready', objectKey: `private/${fileId}.pdf`,
    declaredContentType: 'application/pdf', detectedContentType: 'application/pdf', originalFilename: `${fileId}.pdf`,
    size: bytes.length, detected: { pageCount }, artworkCheck: { status: 'passed' }, createdAt: AT, references: [] };
}

test('a wake-up during a running colour drain is kept, Express preparations go first, and a drain is bounded', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await reset(db);
  const store = fixture();
  store.orders = []; store.orderJobs = []; store.orderLineItems = []; store.orderLineItemOptions = []; store.orderInvoices = [];
  const bytes = previewPdf();
  // An older upload by someone else, then the client's fresh upload: both queue
  // their upload-time source analysis, exactly as POST /files does.
  const older = artwork('older_upload', bytes, 2, 'other'), fresh = artwork('fresh_upload', bytes, 2);
  for (const file of [older, fresh]) { store.files.push(file); queueColourRequest(file, sourceColourRequest(store.settings), AT); }
  await db.transaction(() => saveStore(db, store));

  const order = [];
  let releaseFirst, firstStarted;
  const gate = new Promise(resolve => { releaseFirst = resolve; });
  const started = new Promise(resolve => { firstStarted = resolve; });
  const stubs = {
    storage: { statObject: async () => ({ size: bytes.length }), getObject: async () => Readable.from(bytes), putObject: async () => {} },
    render: async (_input, file) => {
      order.push(`${file.fileId}:source`);
      if (order.length === 1) { firstStarted(); await gate; }
      return [{ page: 1, strongColourBps: 0, printColour: 'bw' }, { page: 2, strongColourBps: 0, printColour: 'bw' }];
    },
    renderExpress: async (_input, file) => {
      order.push(`${file.fileId}:express`);
      return { bytes: Buffer.from('%PDF-prepared'), pages: [{ page: 1, strongColourBps: 0, printColour: 'bw' }, { page: 2, strongColourBps: 0, printColour: 'bw' }] };
    },
  };
  const worker = (options = {}) => createColourWorker({ database: db, load: () => loadStore(db),
    loadSource: fileId => loadColourSourceStore(db, fileId), loadForSave: file => loadColourSaveStore(db, file),
    save: value => saveStore(db, value), id, now: () => AT, ...stubs, ...options });

  const drain = worker();
  const running = drain();
  await started;
  // The client reaches Preview while the worker converts the older upload.
  const input = { fileId: 'fresh_upload', copies: 1, printVersion: 2, paper: 'a4', colourMode: 'auto', orientation: 'auto',
    sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };
  let key;
  await db.transaction(async () => {
    const current = await loadStore(db);
    const file = current.files.find(row => row.fileId === 'fresh_upload');
    const result = ensureExpressPreview(current, file, input, 'documents', AT);
    assert.equal(result.queued, true);
    key = result.key;
    await saveStore(db, current);
  });
  const queuedAt = performance.now();
  // The save's post-commit wake-up arrives while the drain is busy.
  await drain();
  releaseFirst();
  await running;
  const waited = performance.now() - queuedAt;
  const after = await loadStore(db);
  const prepared = after.files.find(row => row.fileId === 'fresh_upload').colourAnalyses.find(row => row.key === key);
  assert.equal(prepared.status, 'ready', 'the preparation queued during a busy drain waited for the next tick');
  assert.ok(waited < 2_000, `prepared ${Math.round(waited)} ms after it was queued`);
  // The interactive preparation ran before the fresh file's own source analysis.
  assert.deepEqual(order, ['older_upload:source', 'fresh_upload:express', 'fresh_upload:source']);
  assert.ok(after.files.every(file => !file.colourAnalyses?.some(job => job.status === 'pending')));

  // One drain call is bounded; the lifecycle tick resumes the rest.
  await db.transaction(async () => {
    const current = await loadStore(db);
    for (const fileId of ['older_upload', 'fresh_upload']) {
      const file = current.files.find(row => row.fileId === fileId);
      assert.equal(ensureExpressPreview(current, file, { ...input, fileId, orientation: 'landscape' }, 'documents', AT).queued, true);
    }
    await saveStore(db, current);
  });
  await worker({ maxJobs: 1 })();
  const pending = (await loadStore(db)).files.flatMap(file => (file.colourAnalyses || []).filter(job => job.status === 'pending'));
  assert.equal(pending.length, 1);
});

for (const layout of ['analysis file older', 'analysis file newer', 'analysis and preparations on one file']) {
  test(`Express priority is bounded: a stream of preparations cannot starve an upload analysis (${layout})`, { skip }, async t => {
    const db = createDatabase(process.env);
    t.after(() => db.close());
    await reset(db);
    const store = fixture();
    store.orders = []; store.orderJobs = []; store.orderLineItems = []; store.orderLineItemOptions = []; store.orderInvoices = [];
    const bytes = previewPdf();
    const shared = layout === 'analysis and preparations on one file';
    const client = artwork('client_upload', bytes, 2), upload = shared ? client : artwork('other_upload', bytes, 2, 'other');
    store.files.push(...(shared ? [client] : layout === 'analysis file older' ? [upload, client] : [client, upload]));
    queueColourRequest(upload, sourceColourRequest(store.settings), AT);
    // Five distinct preparations, the first queued before the worker starts.
    for (const [paper, orientation] of [['a4', 'auto'], ['a4', 'portrait'], ['a4', 'landscape'], ['short', 'auto'], ['long', 'auto']]) {
      assert.equal(ensureExpressPreview(store, client, { fileId: client.fileId, copies: 1, printVersion: 2, paper, colourMode: 'auto',
        orientation, sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] }, 'documents', AT).queued, true);
    }
    await db.transaction(() => saveStore(db, store));
    const order = [];
    const pages = [{ page: 1, strongColourBps: 0, printColour: 'bw' }, { page: 2, strongColourBps: 0, printColour: 'bw' }];
    await createColourWorker({ database: db, load: () => loadStore(db), loadSource: fileId => loadColourSourceStore(db, fileId),
      loadForSave: file => loadColourSaveStore(db, file), save: value => saveStore(db, value), id, now: () => AT,
      storage: { statObject: async () => ({ size: bytes.length }), getObject: async () => Readable.from(bytes), putObject: async () => {} },
      render: async (_input, file) => { order.push(`${file.fileId}:source`); return pages; },
      renderExpress: async (_input, file) => { order.push(`${file.fileId}:express`); return { bytes: Buffer.from('%PDF-prepared'), pages }; } })();
    assert.deepEqual(order, [...Array(COLOUR_EXPRESS_STREAK).fill('client_upload:express'), `${upload.fileId}:source`,
      ...Array(5 - COLOUR_EXPRESS_STREAK).fill('client_upload:express')]);
  });
}

// About forty Davao shops: production's whole shop table on 2 December 2026
// was thirty rows, a handful with Express.
const SHOPS = Array.from({ length: 40 }, (_, index) => {
  const n = String(index + 1).padStart(2, '0');
  return { id: `shop_${n}`, index, a3: index < 30, plans: index < 12 || index >= 38, express: index < 36 };
});

function seedShops(store) {
  const template = store.supplierProfiles.find(row => row.userId === 'supplier');
  for (const shop of SHOPS) {
    const lat = location.lat + (shop.index % 8) * 0.001, lng = location.lng + Math.floor(shop.index / 8) * 0.001;
    store.users.push({ id: shop.id, role: 'supplier', email: `${shop.id}@example.invalid`, name: `Shop ${shop.id}`,
      clerkUserId: `clerk_${shop.id}`, createdAt: AT, verificationStatus: 'approved' });
    store.userRoleMemberships.push({ userId: shop.id, role: 'supplier', createdAt: AT });
    store.approvalCases.push({ id: `case_${shop.id}`, userId: shop.id, kind: 'supplier', status: 'approved', version: 1,
      applicationRevision: 1, submittedAt: AT, decidedAt: AT, createdAt: AT, updatedAt: AT });
    store.supplierProfiles.push({ ...structuredClone(template), userId: shop.id, shopName: `Shop ${shop.id}`, shop: { lat, lng, label: 'Pickup' } });
    const lines = [['documents', 'document_publication', 'document_printing', 'per_page', {
      a4: { bw: 200, light: 400, full: 600 }, ...(shop.a3 ? { a3: { bw: 500, light: 800, full: 1200 } } : {}) },
    shop.a3 ? ['A4', 'A3'] : ['A4']]];
    if (shop.plans) lines.push(['plans', 'specialized_prototyping', 'blueprint_cad_plotting', 'per_unit',
      { plans: { whiteprint: { '24x36': { bw: 9000, colour: 15000 } } } }, ['24x36']]);
    for (const [kind, categoryCode, subcategoryCode, pricingUnit, expressPricing, sizes] of lines) {
      const serviceId = `service_${shop.id}_${kind}`, itemId = `item_${shop.id}_${kind}`, photoId = `photo_${shop.id}_${kind}`;
      store.supplierServices.push({ id: serviceId, supplierId: shop.id, categoryCode, state: 'live', referenceRateMinor: 1000,
        pricingBasis: 'per_unit', standardTurnaroundHours: 1, turnaroundHours: 1, version: 1, createdAt: AT, updatedAt: AT });
      store.supplierServiceFileFormats.push({ supplierServiceId: serviceId, formatCode: 'pdf' });
      store.files.push({ fileId: photoId, ownerId: shop.id, purpose: 'catalog_item_photo', state: 'ready', objectKey: `private/${photoId}`,
        originalFilename: 'photo.png', declaredContentType: 'image/png', detectedContentType: 'image/png', size: 100, createdAt: AT });
      store.catalogItemPhotos.push({ catalogItemId: itemId, fileId: photoId, sortOrder: 0, createdAt: AT });
      store.catalogItems.push({ id: itemId, supplierId: shop.id, supplierServiceId: serviceId, subcategoryCode,
        name: `${kind} ${shop.id}`, description: 'Express printing', basePriceMinor: 1000, pricingUnit, express: shop.express,
        printLayouts: ['fit_to_paper'], expressPricing, turnaroundMode: 'inherit', fileFormatMode: 'inherit',
        active: true, sortOrder: 0, version: 1, createdAt: AT, updatedAt: AT });
      // The paper sizes the shop set up at onboarding; A3 needs its own.
      store.catalogOptionGroups.push({ id: `size_${itemId}`, catalogItemId: itemId, name: 'Size', kind: 'spec', required: true,
        sortOrder: 0, version: 1, createdAt: AT, updatedAt: AT });
      sizes.forEach((size, sortOrder) => store.catalogOptions.push({ id: `size_${itemId}_${size}`, optionGroupId: `size_${itemId}`,
        label: size, specBinding: { fieldCode: 'size', value: size }, active: true, priceModifierMinor: 0, sortOrder,
        version: 1, createdAt: AT, updatedAt: AT }));
    }
  }
}

const COMMON = { copies: 1, printVersion: 2, sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };
const KINDS = {
  documents: { productType: 'documents', file: { ...COMMON, fileId: 'doc', paper: 'a4', colourMode: 'auto', orientation: 'auto' } },
  a3: { productType: 'documents', file: { ...COMMON, fileId: 'a3', paper: 'a3', colourMode: 'auto', orientation: 'auto' } },
  plans: { productType: 'plans', file: { ...COMMON, fileId: 'plan', paper: '24x36', planType: 'whiteprint', colour: 'bw', orientation: 'auto' } },
};
// The shops that print each type, and those greyed in its product family.
const EXPECTED = {
  documents: SHOPS.filter(shop => shop.express),
  a3: SHOPS.filter(shop => shop.express && shop.a3),
  plans: SHOPS.filter(shop => shop.express && shop.plans),
};
const printerRead = (kind, file, extra = {}) => ({ location, fulfillmentMode: 'pickup', productType: KINDS[kind].productType,
  files: [file], sort: 'nearest', shopsOnly: false, verifiedOnly: false, acceptFirst: true, includeUnavailable: true, ...extra });
const serverTiming = response => Object.fromEntries(String(response.headers.get('server-timing')).split(',')
  .map(part => /^\s*(\w+);dur=([\d.]+)/.exec(part)).filter(Boolean).map(([, name, value]) => [name, Number(value)]));
const ids = shops => shops.map(shop => shop.supplierId).sort();
// A read that waits for the domain lock fails here instead of hanging the test.
const unlocked = (request, label) => Promise.race([request, delay(5 * PRINTER_LIST_BUDGET_MS)
  .then(() => { throw new Error(`${label} waited for the domain lock`); })]);
async function holdLock(t, name) {
  const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  t.after(() => holder.end());
  await holder.query('BEGIN');
  await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [name]);
  return holder;
}
const availableCards = response => response.body.shops.filter(shop => shop.expressAvailable !== false);
function assertPrinterSets(response, kind) {
  assert.deepEqual(ids(availableCards(response)), EXPECTED[kind].map(shop => shop.id));
  // Every other approved shop of the product family is still on the map, greyed after the printers.
  const greyed = response.body.shops.filter(shop => shop.expressAvailable === false);
  assert.deepEqual(ids(greyed), SHOPS.filter(shop => (kind !== 'plans' || shop.plans) && !EXPECTED[kind].includes(shop)).map(shop => shop.id));
}
/** MinIO stand-in: the worker reads the uploads and writes prepared PDFs. */
function memoryStorage(objects) {
  return async (req, res) => {
    const [, bucket, ...parts] = new URL(req.url, 'http://storage').pathname.split('/');
    const key = parts.join('/');
    if (!key && bucket) { res.writeHead(200).end(); return; }
    if (req.method === 'PUT') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      objects.set(key, Buffer.concat(chunks));
      res.writeHead(200, { ETag: '"fixture"' }).end();
      return;
    }
    const bytes = objects.get(key);
    if (!bytes) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Length': bytes.length, ETag: '"fixture"' }).end(req.method === 'HEAD' ? undefined : bytes);
  };
}

test('Express previews queued behind upload analyses are ready in seconds, and the printer list stays complete and fast while the domain lock is held', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await reset(db);
  const store = fixture();
  store.taxonomy = defaultTaxonomy();
  // Only the seeded Express shops: the fixture's flyer shops are not printers.
  for (const item of store.catalogItems) item.active = false;
  seedShops(store);
  const objects = new Map();
  const sources = [['backlog_1', previewPdf(), 2, 'other'], ['backlog_2', previewPdf(), 2, 'other'],
    ['doc', previewPdf(), 2, 'client'], ['a3', planPdf(842, 1191), 1, 'client'], ['plan', planPdf(1728, 2592), 1, 'client']];
  for (const [fileId, bytes, pageCount, ownerId] of sources) {
    const file = artwork(fileId, bytes, pageCount, ownerId);
    objects.set(file.objectKey, bytes);
    store.files.push(file);
    // Just uploaded: each waits for its upload-time source analysis.
    queueColourRequest(file, sourceColourRequest(store.settings), AT);
  }
  await db.transaction(() => saveStore(db, store));
  const api = await apiForTest(t, domainClockEnv(AT), { storageHandler: memoryStorage(objects) });
  const kinds = KINDS;
  // The client's Preview step: every print type asks at once and polls until ready.
  const started = performance.now();
  const prepared = Object.fromEntries(await Promise.all(Object.entries(kinds).map(async ([kind, { productType, file }]) => {
    let result;
    do {
      result = await api('client', 'POST', '/express/preview', { productType, files: [file] });
      if (result.status !== 202) break;
      await delay(250);
    } while (performance.now() - started < PREVIEW_BUDGET_MS);
    const elapsed = Math.round(performance.now() - started);
    t.diagnostic(`${kind} preview ready after ${elapsed} ms`);
    assert.equal(result.status, 200, `${kind} still preparing after ${elapsed} ms: ${JSON.stringify(result.body)}`);
    assert.equal(result.body.files[0].status, 'ready', JSON.stringify(result.body.files[0].fallback));
    return [kind, { ...file, previewKey: result.body.files[0].analysisKey }];
  })));

  const printers = kind => api('client', 'POST', '/express/shops', printerRead(kind, prepared[kind]));

  // An unrelated order's issue window has elapsed: request-time upkeep takes
  // the domain lock to complete it, which a lock-free read must not wait for.
  await db.transaction(async () => {
    const current = await loadStore(db);
    Object.assign(current.orders.find(order => order.id === 'order'), { state: 'issue_window_open',
      issueWindowOpenedAt: '2026-10-02T00:00:00.000Z', issueWindowExpiresAt: '2026-10-04T23:00:00.000Z' });
    await saveStore(db, current);
  });
  const orderState = async () => (await db.query("SELECT state FROM orders WHERE id = 'order'")).rows[0].state;

  // A long mutation (a whole-store save, a sweep) holds the domain lock.
  const holder = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await holder.connect();
  t.after(() => holder.end());
  await holder.query('BEGIN');
  await holder.query('SELECT pg_advisory_xact_lock(hashtext($1))', [DOMAIN_MUTATION_LOCK]);
  try {
    for (const kind of Object.keys(kinds)) {
      const before = performance.now();
      const response = await unlocked(printers(kind), `${kind} printer list`);
      const elapsed = performance.now() - before;
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const timing = serverTiming(response);
      t.diagnostic(`${kind} printer list: ${Math.round(elapsed)} ms, ${response.body.shops.length} cards, ${JSON.stringify(timing)}`);
      assert.ok(elapsed < PRINTER_LIST_BUDGET_MS, `${kind} printer list took ${Math.round(elapsed)} ms`);
      assert.equal(timing.lock, 0);
      assert.equal(timing.save, 0);
      assertPrinterSets(response, kind);
      assert.ok(availableCards(response).every(shop => shop.selectable && Number.isSafeInteger(shop.quote?.totalMinor)));
    }
    // A poll whose preparation is already queued or done writes nothing and answers.
    const poll = await unlocked(api('client', 'POST', '/express/preview', { productType: 'documents', files: [kinds.documents.file] }), 'preview poll');
    assert.equal(poll.status, 200);
    assert.equal(serverTiming(poll).lock, 0);
    assert.equal(serverTiming(poll).save, 0);
    assert.equal(await orderState(), 'issue_window_open', 'a lock-free read ran domain upkeep');
    // A poll that must queue a preparation still commits it under the lock.
    let answered = false;
    const queueing = api('client', 'POST', '/express/preview', { productType: 'documents',
      files: [{ ...kinds.documents.file, orientation: 'landscape' }] }).then(response => { answered = true; return response; });
    await delay(750);
    assert.equal(answered, false, 'a preparation was queued without the domain lock');
    await holder.query('COMMIT');
    const queued = await queueing;
    assert.ok([200, 202].includes(queued.status), JSON.stringify(queued.body));
    assert.equal(queued.body.files[0].status, queued.status === 200 ? 'ready' : 'pending');
    const saved = (await loadStore(db)).files.find(file => file.fileId === 'doc').colourAnalyses;
    assert.ok(saved.some(job => job.key === queued.body.files[0].analysisKey));
    // Locked requests keep the request-time upkeep.
    assert.equal(await orderState(), 'completed');
  } finally {
    await holder.query('ROLLBACK').catch(() => {});
  }
});

test('an opted-in printer read lists the shops offering each print while its preview is pending; released clients and settled reads are unchanged', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await reset(db);
  const store = fixture();
  store.taxonomy = defaultTaxonomy();
  for (const item of store.catalogItems) item.active = false;
  seedShops(store);
  const objects = new Map();
  for (const [fileId, bytes, pageCount] of [['doc', previewPdf(), 2], ['a3', planPdf(842, 1191), 1], ['plan', planPdf(1728, 2592), 1], ['unprepared', previewPdf(), 2]]) {
    const file = artwork(fileId, bytes, pageCount);
    objects.set(file.objectKey, bytes);
    store.files.push(file);
  }
  await db.transaction(() => saveStore(db, store));
  // Another replica is converting: every preparation stays pending until it ends.
  const renderer = await holdLock(t, 'gridgo-colour-renderer');
  const api = await apiForTest(t, domainClockEnv(AT), { storageHandler: memoryStorage(objects) });
  const keys = {};
  for (const [kind, { productType, file }] of Object.entries(KINDS)) {
    const queued = await api('client', 'POST', '/express/preview', { productType, files: [file] });
    assert.equal(queued.status, 202, JSON.stringify(queued.body));
    keys[kind] = queued.body.files[0].analysisKey;
  }
  // Released clients (1.0.763 and older) never send the flag and keep the refusal.
  for (const extra of [{}, { allowPendingPreviews: false }]) {
    const refused = await api('client', 'POST', '/express/shops', printerRead('documents', KINDS.documents.file, extra));
    assert.equal(refused.status, 409, JSON.stringify(refused.body));
    assert.equal(refused.body.error, 'express_preview_pending');
  }
  const malformed = await api('client', 'POST', '/express/shops', printerRead('documents', KINDS.documents.file, { allowPendingPreviews: 'yes' }));
  assert.equal(malformed.status, 400);
  assert.equal(malformed.body.error, 'invalid_express_filter');

  // The pending read answers at once, even while a long mutation holds the domain lock.
  const pendingShops = {};
  const domain = await holdLock(t, DOMAIN_MUTATION_LOCK);
  try {
    for (const kind of Object.keys(KINDS)) {
      const before = performance.now();
      const response = await unlocked(api('client', 'POST', '/express/shops', printerRead(kind, KINDS[kind].file, { allowPendingPreviews: true })), `${kind} pending read`);
      const elapsed = performance.now() - before;
      assert.equal(response.status, 200, JSON.stringify(response.body));
      const timing = serverTiming(response);
      t.diagnostic(`${kind} pending read: ${Math.round(elapsed)} ms, ${availableCards(response).length} offering, ${JSON.stringify(timing)}`);
      assert.ok(elapsed < PRINTER_LIST_BUDGET_MS, `${kind} pending read took ${Math.round(elapsed)} ms`);
      assert.equal(timing.lock, 0);
      assert.equal(timing.save, 0);
      assert.equal(response.body.pricesPending, true);
      assert.deepEqual(response.body.pendingPreviews, [{ fileId: KINDS[kind].file.fileId, analysisKey: keys[kind], status: 'pending' }]);
      assertPrinterSets(response, kind);
      for (const shop of availableCards(response)) {
        assert.equal(shop.pricePending, true);
        assert.equal(shop.quote, null);
        assert.equal(shop.price, null);
        assert.equal(shop.selectable, true);
        assert.equal(shop.deliveryMinimumMet, true);
        assert.ok(shop.name && Number.isFinite(shop.location?.lat) && Number.isFinite(shop.location?.lng) && shop.readyAt, JSON.stringify(shop));
      }
      pendingShops[kind] = ids(availableCards(response));
    }
    // A file whose preparation was never asked for is named, so the client can queue it.
    const unprepared = await unlocked(api('client', 'POST', '/express/shops',
      printerRead('documents', { ...KINDS.documents.file, fileId: 'unprepared' }, { allowPendingPreviews: true })), 'unprepared read');
    assert.equal(unprepared.status, 200, JSON.stringify(unprepared.body));
    assert.deepEqual(unprepared.body.pendingPreviews.map(row => [row.fileId, row.status]), [['unprepared', 'not_requested']]);
    assertPrinterSets(unprepared, 'documents');
  } finally {
    await domain.query('ROLLBACK');
  }

  // The conversion ends; the next preparation wakes the worker, which drains every pending job.
  await renderer.query('COMMIT');
  const wake = await api('client', 'POST', '/express/preview', { productType: 'documents',
    files: [{ ...KINDS.documents.file, fileId: 'unprepared' }] });
  assert.ok([200, 202].includes(wake.status), JSON.stringify(wake.body));
  const started = performance.now();
  for (const [kind, { productType, file }] of Object.entries(KINDS)) {
    let result;
    do {
      result = await api('client', 'POST', '/express/preview', { productType, files: [file] });
      if (result.status !== 202) break;
      await delay(250);
    } while (performance.now() - started < PREVIEW_BUDGET_MS);
    assert.equal(result.status, 200, `${kind} still preparing: ${JSON.stringify(result.body)}`);
    const prepared = { ...file, previewKey: result.body.files[0].analysisKey };
    const settled = await api('client', 'POST', '/express/shops', printerRead(kind, prepared, { allowPendingPreviews: true }));
    const released = await api('client', 'POST', '/express/shops', printerRead(kind, prepared));
    assert.equal(settled.status, 200, JSON.stringify(settled.body));
    // Settled, the flag changes nothing: exactly the response released clients get.
    assert.deepEqual(settled.body, released.body);
    assert.equal(Object.hasOwn(settled.body, 'pricesPending'), false);
    // The shops offered while pending are the shops priced once settled.
    assert.deepEqual(ids(availableCards(settled)), pendingShops[kind]);
    assertPrinterSets(settled, kind);
    assert.ok(availableCards(settled).every(shop => !Object.hasOwn(shop, 'pricePending') && Number.isSafeInteger(shop.quote?.totalMinor)));
  }
});

test('file-free pins and unchanged polls avoid whole-store loads; changed preparations commit once', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await reset(db);
  const store = fixture();
  store.taxonomy = defaultTaxonomy();
  for (const item of store.catalogItems) item.active = false;
  seedShops(store);
  store.settings.expressAskPriceVisible = true;
  const a3Only = store.catalogItems.find(item => item.id === 'item_shop_09_documents');
  delete a3Only.expressPricing.a4;
  store.catalogOptions = store.catalogOptions.filter(option => option.id !== 'size_item_shop_09_documents_A4');
  const profile = id => store.supplierProfiles.find(shop => shop.userId === id);
  profile('shop_01').mapVisibility = { clients: false, shops: true, riders: true, version: 1 };
  profile('shop_02').isClosed = true;
  Object.assign(profile('shop_05'), { shopName: 'Private family name', homePrinter: {
    barangay: 'Sample barangay', street: 'Private street', startedAt: AT, starterApprovedAt: AT,
    online: true, location: { ...profile('shop_05').shop, at: AT }, pinConsent: { accepted: true },
    privacyAgreement: { accepted: true },
  } });
  store.users.find(user => user.id === 'shop_03').reviewData = true;
  const bytes = previewPdf();
  store.files.push(artwork('doc', bytes, 2));
  await db.transaction(() => saveStore(db, store));
  const api = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true, rejectFullLoad: true,
    storageHandler: memoryStorage(new Map([['private/doc.pdf', bytes]])) });
  const full = await parityApiForTest(t, true, Date.parse(AT), { stableFixture: true });
  const legacy = printerRead('documents', { fileId: 'doc', copies: 2, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] });
  const pending = printerRead('documents', KINDS.documents.file, { allowPendingPreviews: true });
  for (const [client, options] of [['client', legacy], ['client', pending], ['other', pending]]) {
    const baseline = await full(client, 'POST', '/express/shops', options);
    const candidate = await api(client, 'POST', '/express/shops', options);
    assert.equal(candidate.status, baseline.status);
    assert.deepEqual(candidate.body, baseline.body);
    if (options === legacy) {
      assert.equal(candidate.status, 200, JSON.stringify(candidate.body));
      assert.ok(candidate.body.shops.some(shop => Number.isSafeInteger(shop.quote?.totalMinor)));
    }
  }
  const directory = '/express/shops/locations?productType=documents&paper=a4';
  const holder = await holdLock(t, DOMAIN_MUTATION_LOCK);
  try {
    const response = await unlocked(api('client', 'GET', directory), 'file-free directory');
    assert.equal(response.status, 200, JSON.stringify(response.body));
    assert.match(response.headers.get('cache-control'), /private/);
    const byId = new Map(response.body.shops.map(shop => [shop.supplierId, shop]));
    assert.equal(byId.has('shop_01'), false);
    assert.equal(byId.has('shop_03'), false);
    assert.equal(byId.get('shop_02')?.availability, 'closed_now');
    assert.equal(byId.get('shop_04')?.availability, 'open');
    assert.equal(byId.get('shop_40')?.availability, 'express_off');
    assert.equal(byId.get('shop_05')?.location, null);
    assert.equal(byId.get('shop_05')?.name, 'Sample barangay');
    const a3 = await api('client', 'GET', '/express/shops/locations?productType=documents&paper=a3');
    assert.equal(a3.body.shops.find(shop => shop.supplierId === 'shop_32')?.availability, 'product_not_offered');
    const allDocuments = await api('client', 'GET', '/express/shops/locations?productType=documents');
    assert.equal(allDocuments.body.shops.find(shop => shop.supplierId === 'shop_09')?.availability, 'open');
    assert.equal(a3.body.shops.find(shop => shop.supplierId === 'shop_09')?.availability, 'open');
    assert.equal(byId.get('shop_09')?.availability, 'product_not_offered');
    for (const [paper, expected] of [['24x36', 'open'], ['a2', 'product_not_offered']]) {
      const plans = await api('client', 'GET', '/express/shops/locations?productType=plans&paper=' + paper);
      assert.equal(plans.status, 200);
      assert.equal(plans.body.shops.find(shop => shop.supplierId === 'shop_04')?.availability, expected, paper);
    }
    for (const pin of byId.values()) assert.deepEqual(Object.keys(pin).sort(),
      ['availability', 'barangay', 'location', 'name', 'printerType', 'supplierId']);
    assert.equal((await api(null, 'GET', directory)).status, 401);
  } finally { await holder.query('ROLLBACK'); }

  const prep = { productType: 'documents', files: [KINDS.documents.file] };
  assert.equal((await api('other', 'POST', '/express/preview', prep)).status, 409);
  const invalid = await api('client', 'POST', '/express/preview',
    { ...prep, files: [...prep.files, { ...KINDS.documents.file, fileId: 'missing' }] });
  assert.equal(invalid.status, 409);
  assert.equal((await db.query("SELECT data ? 'colourAnalyses' AS queued FROM files WHERE file_id='doc'")).rows[0].queued, false);
  const writer = await parityApiForTest(t, false, Date.parse(AT), { stableFixture: true, storageHandler: memoryStorage(new Map([['private/doc.pdf', bytes]])) });
  const requests = await Promise.all([1, 2].map(() => writer('client', 'POST', '/express/preview', prep)));
  assert.ok([200, 202].includes((await api('client', 'POST', '/express/preview', prep)).status));
  assert.ok(requests.every(res => [200, 202].includes(res.status)), JSON.stringify(requests.map(res => res.body)));
  const saved = (await db.query("SELECT data FROM files WHERE file_id='doc'")).rows[0].data;
  assert.equal(saved.colourAnalyses.length, 1);
  assert.equal(saved.colourAnalyses[0].key, requests[0].body.files[0].analysisKey);
});

test('a new preparation commits due survey, voucher, member perk and verification work', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  await setupSaveParity(db);
  const store = await loadStore(db);
  const at = new Date(Math.max(Date.now(), Date.parse(store.surveyLaunchedAt))).toISOString();
  const later = new Date(Date.parse(at) + 86400000).toISOString();
  Object.assign(store.orders.find(o => o.id === 'a_active'), { state: 'completed', issueWindowOpenedAt: at });
  store.files.push(artwork('doc', previewPdf(), 2));
  store.voucherCampaigns.push({ id: 'queue_campaign', name: 'Credit', code: 'QUEUE', purpose: 'manual', mode: 'assigned',
    status: 'active', valueMinor: 500, totalLimit: 100, perAccountLimit: 1, validityDays: 30, createdAt: at, updatedAt: at });
  store.vouchers.push({ id: 'queue_v', campaignId: 'queue_campaign', clientId: 'client', status: 'available', valueMinor: 500,
    issuedAt: at, expiresAt: later, emailAllowed: false, data: {} });
  store.voucherReservations.push({ id: 'queue_r', voucherId: 'queue_v', clientId: 'client', cartId: 'save_cart', status: 'reserved',
    expiresAt: later, createdAt: at, data: { orderIds: ['z_history'] } });
  store.supplierVerificationLedger.push({ id: 'queue_hold', supplierId: 'supplier', orderId: 'a_active', payoutKey: 'queue_stage',
    kind: 'held', amountMinor: 100, at, actorId: null, data: { reason: 'verification_open_jobs' } });
  await db.transaction(async () => {
    await saveStore(db, store);
    await db.query(`INSERT INTO organization_partners(user_id,label,status,partner_since,created_at,updated_at)
      VALUES('other','Partner','active',$1::timestamptz::date,$1,$1)`, [at]);
    await db.query(`INSERT INTO member_perk_settings(id,organization_user_id,enabled,amount_minor,max_orders_per_term,ends_at,budget_cap_minor,updated_at)
      VALUES('other','other',true,100,1,$1,100,$2)`, [later, at]);
    await db.query(`INSERT INTO organization_memberships(id,organization_user_id,client_id,status,source,term,term_ends_at,member_since,requested_at,created_at,updated_at)
      VALUES('queue_member','other','client','active','link','term',$1,$2::timestamptz::date,$2,$2,$2)`, [later, at]);
    await db.query(`INSERT INTO member_perk_uses(id,membership_id,organization_user_id,client_id,term,amount_minor,status,created_at,data)
      VALUES('queue_use','queue_member','other','client','term',100,'reserved',$1,'{"orderIds":["a_active"]}')`, [at]);
  });
  const api = await parityApiForTest(t, false, Date.parse(at), { stableFixture: true });
  await holdLock(t, 'gridgo-colour-renderer');
  const surveyCount = async () => (await db.query("SELECT 1 FROM order_surveys WHERE order_id='a_active'")).rowCount;
  assert.equal(await surveyCount(), 0);
  const response = await api('client', 'POST', '/express/preview', { productType: 'documents', files: [KINDS.documents.file] });
  assert.equal(response.status, 202, JSON.stringify(response.body));
  assert.equal(await surveyCount(), 1);
  const after = await loadStore(db);
  assert.equal(after.voucherReservations.find(row => row.id === 'queue_r').status, 'released');
  assert.equal(after.memberPerkUses.find(row => row.id === 'queue_use').status, 'confirmed');
  assert.deepEqual(after.supplierVerificationLedger.filter(row => row.payoutKey === 'queue_stage').map(row => row.kind), ['held', 'available']);
});

test('directory and recent offer reads exclude unrelated completed orders and payout history', { skip }, async t => {
  const db = createDatabase(process.env);
  t.after(() => db.close());
  const store = await setupOrders(db);
  store.taxonomy.subcategories.push({ id: 'doc_family', code: 'document_printing', categoryCode: 'marketing_collateral',
    name: 'Documents', active: true, sortOrder: 8 });
  store.catalogItems.find(item => item.id === 'item_supplier').subcategoryCode = 'document_printing';
  await db.transaction(() => saveStore(db, store));
  const directory = async () => {
    const { db: traced, queries } = instrument(db);
    const pins = await loadExpressReadStore(traced, 'clerk_client', '/express/shops/locations', [], { productType: 'documents', at: AT });
    assert.ok(!queries.some(q => /FROM (order_payments|payout_milestones|refund_supplier_payouts|order_change_payouts)\b/i.test(q.sql)));
    assert.ok(!pins.orders.some(o => o.id === 'z_history' || o.id.startsWith('archived_')));
    const workload = queries.find(q => /FROM orders WHERE .*state (?:<> ALL|NOT IN)/s.test(q.sql) && q.sql.includes('FROM order_jobs'));
    assert.ok(workload, 'captured the actual active-parent query');
    const assignments = queries.find(q => /FROM order_jobs WHERE/.test(q.sql) && !q.sql.includes('FROM orders WHERE'));
    const lineItems = queries.find(q => /FROM order_line_items WHERE/.test(q.sql));
    const scans = { orders: 0, order_jobs: 0, order_line_items: 0 };
    for (const query of [workload, assignments, lineItems]) {
      const { rows } = await db.query('EXPLAIN (ANALYZE, FORMAT JSON, COSTS OFF, TIMING OFF) ' + query.sql, query.values);
      const visit = node => {
        if (Object.hasOwn(scans, node['Relation Name'])) scans[node['Relation Name']] += node['Actual Loops'] *
          (node['Actual Rows'] + (node['Rows Removed by Filter'] || 0) + (node['Rows Removed by Index Recheck'] || 0));
        for (const child of node.Plans || []) visit(child);
      };
      visit(rows[0]['QUERY PLAN'][0].Plan);
    }
    assert.ok(scans.order_jobs > 0 && scans.orders > 0 && scans.order_line_items > 0);
    assert.ok(pins.orderJobs.some(job => job.id === 'job_cancelled_job'), 'keep cancelled assignments on active parents for queue de-duplication');
    return { rows: queries.reduce((n, q) => n + q.rows, 0), scans };
  };
  const before = await directory();
  const historical = store.orders.find(order => order.id === 'z_history');
  const job = store.orderJobs.find(row => row.orderId === historical.id);
  const line = store.orderLineItems.find(row => row.orderId === historical.id);
  for (let i = 0; i < 500; i++) {
    const orderId = `archived_${i}`;
    store.orders.push({ ...structuredClone(historical), id: orderId });
    store.orderJobs.push({ ...structuredClone(job), id: `job_${orderId}`, orderId, state: 'cancelled' });
    store.orderLineItems.push({ ...structuredClone(line), id: `line_${orderId}`, jobId: `job_${orderId}`, orderId });
  }
  await db.transaction(() => saveStore(db, store));
  await db.query('ANALYZE orders, order_jobs, order_line_items');
  const after = await directory();
  assert.equal(after.rows, before.rows);
  t.diagnostic(`rows inspected before/after 500 cancelled jobs: ${JSON.stringify(before.scans)} / ${JSON.stringify(after.scans)}`);
  for (const [name, count] of Object.entries(after.scans)) assert.ok(count <= Math.max(before.scans[name], 50), name + JSON.stringify({ before, after }));
  const priced = await loadExpressReadStore(db, 'clerk_client', '/express/shops', [], { at: AT });
  assert.ok(priced.orders.some(o => o.id === 'z_history'), 'a rated order remains an input to the priced card');
  assert.ok(!priced.orders.some(o => o.id.startsWith('archived_')));
  const publicPin = store.supplierProfiles.find(profile => profile.userId === 'supplier').shop;
  await db.query(`UPDATE orders SET data=jsonb_set(data,'{homePrinterHistory}',$1::jsonb)
    WHERE id='archived_1'`, [JSON.stringify([{ supplierId: 'former_home', barangay: 'Old barangay', pin: publicPin }])]);
  const pins = await loadExpressReadStore(db, 'clerk_client', '/express/shops/locations', [], { productType: 'documents', at: AT });
  assert.ok(pins.directoryPrivateLocations.has('supplier'), 'a current public pin at a historic home location must be masked');
  assert.ok(!pins.orders.some(o => o.id === 'archived_1'));
});

test('a pending two-file order offers a shop that prints one file only in black and white and the other only in colour', async () => {
  const store = fixture();
  store.taxonomy = defaultTaxonomy();
  for (const item of store.catalogItems) item.active = false;
  seedShops(store);
  // shop_01 prints A4 only in black and white, and A3 only in colour, through two listings.
  const a4Item = store.catalogItems.find(item => item.id === 'item_shop_01_documents');
  a4Item.expressPricing = { a4: { bw: 200 } };
  store.catalogOptions = store.catalogOptions.filter(option => option.id !== 'size_item_shop_01_documents_A3');
  const a3Id = 'item_shop_01_a3';
  store.catalogItems.push({ ...structuredClone(a4Item), id: a3Id, name: 'A3 colour', expressPricing: { a3: { light: 1200, full: 1200 } } });
  store.files.push({ ...structuredClone(store.files.find(file => file.fileId === 'photo_shop_01_documents')), fileId: 'photo_shop_01_a3' });
  store.catalogItemPhotos.push({ catalogItemId: a3Id, fileId: 'photo_shop_01_a3', sortOrder: 0, createdAt: AT });
  store.catalogOptionGroups.push({ ...structuredClone(store.catalogOptionGroups.find(group => group.id === 'size_item_shop_01_documents')), id: `size_${a3Id}`, catalogItemId: a3Id });
  store.catalogOptions.push({ ...structuredClone(store.catalogOptions.find(option => option.id === 'size_item_shop_01_documents_A4')),
    id: `size_${a3Id}_A3`, optionGroupId: `size_${a3Id}`, label: 'A3', specBinding: { fieldCode: 'size', value: 'A3' } });

  const client = store.users.find(user => user.id === 'client');
  const files = [{ ...COMMON, fileId: 'mixed_a4', paper: 'a4', colourMode: 'auto', orientation: 'auto' },
    { ...COMMON, fileId: 'mixed_a3', paper: 'a3', colourMode: 'auto', orientation: 'auto' }];
  const settledPages = { mixed_a4: [{ page: 1, strongColourBps: 0, printColour: 'bw' }, { page: 2, strongColourBps: 0, printColour: 'bw' }],
    mixed_a3: [{ page: 1, strongColourBps: 5000, printColour: 'colour' }] };
  const previews = files.map(input => {
    const source = artwork(input.fileId, previewPdf(), settledPages[input.fileId].length);
    store.files.push(source);
    return { input, source, ...ensureExpressPreview(store, source, input, 'documents', AT) };
  });
  const read = (body, extra = {}) => quotedExpressPrinters(structuredClone(store), client, { location, fulfillmentMode: 'pickup',
    productType: 'documents', files: body, sort: 'nearest', shopsOnly: false, verifiedOnly: false, acceptFirst: true, includeUnavailable: true, ...extra }, AT, { forMap: true });
  const offered = body => ids(body.shops.filter(shop => shop.expressAvailable !== false));

  const pending = read(files, { allowPendingPreviews: true });
  assert.equal(pending.pricesPending, true);
  assert.deepEqual(pending.pendingPreviews.map(row => row.fileId), ['mixed_a4', 'mixed_a3']);
  const card = pending.shops.find(shop => shop.supplierId === 'shop_01');
  assert.equal(card?.expressAvailable, true, JSON.stringify(card));
  assert.equal(card.pricePending, true);
  assert.equal(card.quote, null);
  assert.equal(card.price, null);

  // The previews settle: A4 pages measure black and white, the A3 page colour.
  for (const { input, source, analysis, key } of previews) {
    Object.assign(analysis, { status: 'ready', outputFileId: `${input.fileId}_prepared`, completedAt: AT, pages: settledPages[input.fileId] });
    store.files.push({ ...structuredClone(source), fileId: `${input.fileId}_prepared`, objectKey: `private/${input.fileId}_prepared.pdf`,
      colourAnalyses: [], expressRendering: { key, sourceFileId: input.fileId }, references: [] });
  }
  const prepared = previews.map(({ input, key }) => ({ ...input, previewKey: key }));
  const settled = read(prepared, { allowPendingPreviews: true });
  assert.deepEqual(settled, read(prepared));
  const priced = settled.shops.find(shop => shop.supplierId === 'shop_01');
  assert.equal(Object.hasOwn(priced, 'pricePending'), false);
  assert.ok(Number.isSafeInteger(priced.quote?.totalMinor), JSON.stringify(priced));
  // The same shops before and after settling: every A3 printer, shop_01 included.
  assert.deepEqual(offered(pending), offered(settled));
  assert.deepEqual(offered(settled), EXPECTED.a3.map(shop => shop.id));
});
