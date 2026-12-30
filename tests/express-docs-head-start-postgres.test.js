import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { createDatabase } from '../src/database.js';
import { saveStore } from '../src/postgres-store.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { renderExpressPrint } from '../src/express-print-renderer.js';
import { expressPrintRequest } from '../src/express-print.js';
import { resetDatabase } from './fixtures/reset-database.js';
import { fixture, AT } from './fixtures/reschedule.js';
import { apiForTest, domainClockEnv } from './fixtures/reschedule-http.js';
import { pagesPdf, mixedDocumentPdf, NEAR_THRESHOLD_PAGES } from './helpers/document-pdf.mjs';

const skip = !process.env.DATABASE_URL;
const location = { lat: 7.06, lng: 125.6 };
const SPOOL = path.join(process.cwd(), '.tmp', 'uploads');
// The path dev and PR 703 take: no head start, and a pending preview answers 202 at once.
const OLD_PATH = { EXPRESS_MEASURE_PREWARM: '0', EXPRESS_PREVIEW_HOLD_MS: '0' };
// The longest wait the API allows, so a busy test machine cannot turn a first answer into a 202.
const LONG_HOLD = { EXPRESS_PREVIEW_HOLD_MS: '6000' };

/** Open shops with different A4 rates, one closed by its hours and one home printer. */
function seedShops(store) {
  store.taxonomy = defaultTaxonomy();
  for (const item of store.catalogItems) item.active = false;
  const template = store.supplierProfiles.find(row => row.userId === 'supplier');
  for (let i = 0; i < 8; i++) {
    const shopId = `shop_0${i + 1}`;
    const lat = location.lat + i * 0.002, lng = location.lng + i * 0.001;
    const closed = i === 5, home = i === 6;
    store.users.push({ id: shopId, role: 'supplier', email: `${shopId}@example.invalid`, name: `Shop ${shopId}`,
      clerkUserId: `clerk_${shopId}`, createdAt: AT, verificationStatus: 'approved' });
    store.userRoleMemberships.push({ userId: shopId, role: 'supplier', createdAt: AT });
    store.approvalCases.push({ id: `case_${shopId}`, userId: shopId, kind: 'supplier', status: 'approved', version: 1,
      applicationRevision: 1, submittedAt: AT, decidedAt: AT, createdAt: AT, updatedAt: AT });
    store.supplierProfiles.push({
      ...structuredClone(template), userId: shopId, shopName: `Shop ${shopId}`, shop: { lat, lng, label: `Pickup ${shopId}` },
      ...(closed ? { schedule: { utcOffsetMinutes: 480, week: [{ weekday: 0, opensMinute: 1200, closesMinute: 1260 }], closures: [] } } : {}),
      ...(home ? { supplierType: 'home', barangay: 'Poblacion', homePrinter: { barangay: 'Poblacion', street: 'St', startedAt: AT, starterApprovedAt: AT, onboardingLiveAt: AT, online: true, allowHomePickup: true, location: { lat, lng, at: AT }, pinConsent: { accepted: true }, privacyAgreement: { accepted: true } } } : {}),
    });
    const serviceId = `service_${shopId}`, itemId = `item_${shopId}`, photoId = `photo_${shopId}`;
    store.supplierServices.push({ id: serviceId, supplierId: shopId, categoryCode: 'document_publication', state: 'live', referenceRateMinor: 1000,
      pricingBasis: 'per_unit', standardTurnaroundHours: 1, turnaroundHours: 1, version: 1, createdAt: AT, updatedAt: AT });
    store.supplierServiceFileFormats.push({ supplierServiceId: serviceId, formatCode: 'pdf' });
    store.files.push({ fileId: photoId, ownerId: shopId, purpose: 'catalog_item_photo', state: 'ready', objectKey: `private/${photoId}`,
      originalFilename: 'photo.png', declaredContentType: 'image/png', detectedContentType: 'image/png', size: 100, createdAt: AT });
    store.catalogItemPhotos.push({ catalogItemId: itemId, fileId: photoId, sortOrder: 0, createdAt: AT });
    store.catalogItems.push({ id: itemId, supplierId: shopId, supplierServiceId: serviceId, subcategoryCode: 'document_printing',
      name: `Documents ${shopId}`, description: 'Express printing', basePriceMinor: 1000, pricingUnit: 'per_page', express: true,
      printLayouts: ['fit_to_paper'], turnaroundMode: 'inherit', fileFormatMode: 'inherit', active: true, sortOrder: 0, version: 1, createdAt: AT, updatedAt: AT,
      expressPricing: { a4: { bw: 200 + (i % 4) * 100, light: 400 + (i % 3) * 100, full: 600 + (i % 3) * 100 }, short: { bw: 200, light: 400, full: 600 }, long: { bw: 300, light: 500, full: 700 } } });
    store.catalogOptionGroups.push({ id: `size_${itemId}`, catalogItemId: itemId, name: 'Size', kind: 'spec', required: true, sortOrder: 0, version: 1, createdAt: AT, updatedAt: AT });
    ['A4', 'Short', 'Long'].forEach((size, sortOrder) => store.catalogOptions.push({ id: `size_${itemId}_${size}`, optionGroupId: `size_${itemId}`,
      label: size, specBinding: { fieldCode: 'size', value: size }, active: true, priceModifierMinor: 0, sortOrder, version: 1, createdAt: AT, updatedAt: AT }));
  }
  store.settings.expressAskPriceVisible = true;
  store.settings.releaseSwitches = { ...(store.settings.releaseSwitches || {}), closedShopPrice: { enabled: true }, knock: { enabled: true } };
}

/** In-memory object storage that counts reads per key and can refuse writes. */
function memoryStorage(objects, state = {}) {
  state.gets ||= new Map();
  return async (req, res) => {
    const [, bucket, ...parts] = new URL(req.url, 'http://storage').pathname.split('/');
    const key = decodeURIComponent(parts.join('/'));
    if (!key && bucket) { res.writeHead(200).end(); return; }
    if (req.method === 'PUT') {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      if (state.refusePut?.(key)) { res.writeHead(500).end(); return; }
      objects.set(key, Buffer.concat(chunks));
      res.writeHead(200, { ETag: '"fixture"' }).end();
      return;
    }
    if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204).end(); return; }
    const bytes = objects.get(key);
    if (!bytes) { res.writeHead(404).end(); return; }
    if (req.method === 'GET') state.gets.set(key, (state.gets.get(key) || 0) + 1);
    res.writeHead(200, { 'Content-Length': bytes.length, ETag: '"fixture"' }).end(req.method === 'HEAD' ? undefined : bytes);
  };
}

const reset = db => resetDatabase(db, 'TRUNCATE voucher_campaigns, users, platform_settings, taxonomy_categories, accepted_file_formats RESTART IDENTITY CASCADE');
async function database() {
  const db = createDatabase(process.env);
  await reset(db);
  const store = fixture();
  seedShops(store);
  await db.transaction(() => saveStore(db, store));
  return db;
}

const printOf = (fileId, print = {}) => ({ fileId, copies: 1, printVersion: 2, paper: 'a4', colourMode: 'auto', orientation: 'auto', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [], ...print });

async function upload(api, name, bytes) {
  const form = new FormData();
  form.append('purpose', 'artwork');
  form.append('file', new Blob([bytes], { type: 'application/pdf' }), name);
  const res = await api('client', 'POST', '/files', form);
  return res;
}

/** The preview as an app reads it: asks, and asks again while pending. */
async function preview(api, spec) {
  const body = { productType: 'documents', files: [spec] };
  let res = await api('client', 'POST', '/express/preview', body);
  const first = res.status;
  let asks = 1;
  while (res.status === 202 && asks < 400) { await delay(25); res = await api('client', 'POST', '/express/preview', body); asks++; }
  return { first, asks, res };
}

/** Every centavo amount in a response, with its path. */
function money(value, at = '', out = []) {
  if (Array.isArray(value)) value.forEach((row, i) => money(row, `${at}[${i}]`, out));
  else if (value && typeof value === 'object') for (const [key, row] of Object.entries(value)) {
    if (/Minor$/.test(key) && (typeof row === 'number' || row === null)) out.push([`${at}.${key}`, row]);
    else money(row, `${at}.${key}`, out);
  }
  return out;
}

async function priced(api, spec, analysisKey) {
  const res = await api('client', 'POST', '/express/shops', {
    location, fulfillmentMode: 'pickup', productType: 'documents', files: [{ ...spec, previewKey: analysisKey }],
    sort: 'nearest', shopsOnly: false, verifiedOnly: false, acceptFirst: true, includeUnavailable: true,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body.shops.map(shop => ({
    supplierId: shop.supplierId, selectable: shop.selectable, expressAvailable: shop.expressAvailable,
    unavailableReason: shop.unavailableReason ?? null, askPrice: shop.askPrice ?? false, closedPrice: shop.closedPrice ?? false,
    money: money(shop),
  }));
}

const DOCUMENTS = [
  { name: 'mixed5.pdf', bytes: mixedDocumentPdf(5), prints: [{}] },
  { name: 'tiers.pdf', bytes: pagesPdf(NEAR_THRESHOLD_PAGES), prints: [
    {}, { colourMode: 'choose', colourPages: '1-3, 8' }, { colourMode: 'all_bw' }, { pageRange: '2-6', copies: 3 },
  ] },
];

/** Uploads each document and reads the preview and the priced printers for each of its print settings. */
async function quoteAll(api) {
  const results = [];
  for (const doc of DOCUMENTS) {
    const up = await upload(api, doc.name, doc.bytes);
    assert.equal(up.status, 201, JSON.stringify(up.body));
    const fileId = up.body.file.fileId;
    for (const print of doc.prints) {
      const spec = printOf(fileId, print);
      const { first, res } = await preview(api, spec);
      assert.equal(res.status, 200, JSON.stringify(res.body));
      const file = res.body.files[0];
      assert.equal(file.status, 'ready', JSON.stringify(file));
      results.push({
        name: `${doc.name} ${JSON.stringify(print)}`, first, fileId, spec, analysisKey: file.analysisKey, outputFileId: file.outputFileId,
        pages: file.pages.map(({ preview: _preview, ...page }) => page), counts: file.counts, print: file.print,
        shops: await priced(api, spec, file.analysisKey),
      });
    }
  }
  return results;
}

/** What dev measures for these bytes: every page read and measured by the full print render. */
async function devMeasured(t, bytes, spec) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gridgo-head-start-pg-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'source.pdf');
  await fs.writeFile(source, bytes);
  const request = expressPrintRequest(fixture().settings, spec, 'documents');
  const { pages } = await renderExpressPrint(source, { fileId: 'direct', objectKey: 'direct', size: bytes.length, detectedContentType: 'application/pdf' }, request);
  return pages.map(page => [page.page, page.strongColourBps, page.strongPixels, page.sampledPixels, page.printColour]);
}
const measuredOf = res => res.body.files[0].pages.map(page => [page.page, page.strongColourBps, page.strongPixels, page.sampledPixels, page.printColour]);

const measureLines = output => [...output.matchAll(/express_measure pages=(\d+) read=(\d+) reused=(\d+)/g)]
  .map(([, pages, read, reused]) => ({ pages: Number(pages), read: Number(read), reused: Number(reused) }));

test('head start, reuse and the held preview price Documents to the centavo like the path without them, and leave the 300-DPI print file unchanged', { skip }, async t => {
  const db = await database();
  let before, after, output = '';
  const objects = new Map();
  await t.test('the path without them: pending previews answer 202 and every page is read on request', async tt => {
    let log = '';
    const api = await apiForTest(tt, { ...domainClockEnv(AT), ...OLD_PATH }, { storageHandler: memoryStorage(objects), onOutput: text => { log += text; } });
    before = await quoteAll(api);
    assert.ok(before.every(row => row.first === 202), 'a new preparation answers 202 first');
    assert.ok(measureLines(log).some(line => line.read === line.pages && line.reused === 0));
  });
  const api = await apiForTest(t, { ...domainClockEnv(AT), ...LONG_HOLD }, { storageHandler: memoryStorage(objects), onOutput: text => { output += text; } });
  // Stop the API before truncation so its background work cannot deadlock with it.
  t.after(async () => { try { await reset(db); } finally { await db.close(); } });
  after = await quoteAll(api);

  assert.equal(after.length, before.length);
  let pricedShops = 0;
  for (const [i, row] of after.entries()) {
    const old = before[i];
    assert.equal(row.analysisKey, old.analysisKey, row.name);
    assert.deepEqual(row.pages, old.pages, row.name);
    assert.deepEqual(row.counts, old.counts, row.name);
    assert.deepEqual(row.print, old.print, row.name);
    assert.deepEqual(row.shops, old.shops, row.name);
    pricedShops += row.shops.filter(shop => shop.money.some(([at, value]) => /totalMinor$/.test(at) && value > 0)).length;
    // The first answer already carries the pages: no 202, no second request.
    assert.equal(row.first, 200, row.name);
  }
  assert.ok(pricedShops >= after.length * 4, 'shops were really priced');
  const tiers = new Set(after.flatMap(row => row.pages.map(page => page.tier)));
  assert.deepEqual([...tiers].sort(), ['bw', 'full', 'light']);
  // Every preview was served from pages read at upload or by an earlier preview: none was read again.
  const lines = measureLines(output);
  assert.equal(lines.length, after.length, output);
  assert.ok(lines.every(line => line.read === 0 && line.reused === line.pages), JSON.stringify(lines));

  // The print file a draft sends to the shop is byte for byte the one rendered from the upload directly.
  const row = after.find(entry => entry.name.startsWith('tiers.pdf {}'));
  const draft = await api('client', 'POST', '/express/drafts', {
    supplierId: 'shop_01', location, fulfillmentMode: 'pickup', acceptFirst: true, files: [{ ...row.spec, previewKey: row.analysisKey }],
  });
  assert.equal(draft.status, 201, JSON.stringify(draft.body));
  const out = (await db.query('SELECT state, object_key, data FROM files WHERE file_id = $1', [row.outputFileId])).rows[0];
  assert.equal(out.state, 'ready');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gridgo-head-start-pg-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const source = path.join(dir, 'tiers.pdf');
  await fs.writeFile(source, DOCUMENTS[1].bytes);
  const direct = await renderExpressPrint(source, { fileId: 'direct', objectKey: 'direct', size: DOCUMENTS[1].bytes.length, detectedContentType: 'application/pdf' }, out.data.expressRendering.request);
  assert.ok(objects.get(out.object_key).equals(direct.bytes), 'print file bytes');
  assert.deepEqual(direct.pages.map(({ outputPage: _o, ...page }) => page), row.pages.map(({ page, widthMilli, heightMilli, strongColourBps, strongPixels, sampledPixels, printColour }) =>
    ({ page, widthMilli, heightMilli, strongColourBps, strongPixels, sampledPixels, printColour })));
});

test('two uploads at once, a cancelled upload and an upload storage refuses: each ends clean and exact', { skip }, async t => {
  const db = await database();
  const objects = new Map(), storage = {};
  let output = '';
  const api = await apiForTest(t, { ...domainClockEnv(AT), ...LONG_HOLD }, { storageHandler: memoryStorage(objects, storage), onOutput: text => { output += text; } });
  // Stop the API before truncation so its background work cannot deadlock with it.
  t.after(async () => { try { await reset(db); } finally { await db.close(); } });
  const spool = async () => (await fs.readdir(SPOOL).catch(() => [])).sort();
  const spoolSettles = async baseline => {
    for (let n = 0; n < 400; n++) {
      if (JSON.stringify(await spool()) === JSON.stringify(baseline)) return true;
      await delay(25);
    }
    return false;
  };
  const baseline = await spool();
  // Uploaded originals only: prepared print files become ready on their own in the background.
  const readyFiles = async () => (await db.query("SELECT count(*)::int AS c FROM files WHERE state = 'ready' AND purpose = 'artwork' AND NOT (data ? 'expressRendering')")).rows[0].c;

  // Two different documents uploaded and previewed at the same moment.
  const docs = [mixedDocumentPdf(7, { salt: 'one' }), pagesPdf(NEAR_THRESHOLD_PAGES)];
  const flows = await Promise.all(docs.map(async (bytes, i) => {
    const up = await upload(api, `at-once-${i}.pdf`, bytes);
    assert.equal(up.status, 201, JSON.stringify(up.body));
    const spec = printOf(up.body.file.fileId);
    const seen = await preview(api, spec);
    return { spec, ...seen, shops: await priced(api, spec, seen.res.body.files[0].analysisKey) };
  }));
  assert.deepEqual(flows.map(flow => flow.first), [200, 200]);
  for (const [i, flow] of flows.entries()) assert.deepEqual(measuredOf(flow.res), await devMeasured(t, docs[i], flow.spec), `document ${i}`);
  assert.deepEqual(flows[0].res.body.files[0].counts, { bw: 2, light: 3, full: 2 });
  assert.notDeepEqual(flows[0].shops, flows[1].shops);
  assert.ok(measureLines(output).every(line => line.read === 0), output);
  assert.ok(await spoolSettles(baseline), 'no upload bytes left behind');

  // An upload the client abandons half way: no file, nothing left on disk, the API keeps serving.
  const ready = await readyFiles();
  const bytes = mixedDocumentPdf(6, { salt: 'cancelled' });
  const boundary = '----gridgo-test-boundary';
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="purpose"\r\n\r\nartwork\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cancelled.pdf"\r\nContent-Type: application/pdf\r\n\r\n`),
    bytes, Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  await api('client', 'POST', '/files', null, { sendRequest: (origin, authorization) => new Promise(resolve => {
    const req = http.request(`${origin}/files`, { method: 'POST', headers: { ...authorization,
      'Content-Type': `multipart/form-data; boundary=${boundary}`, 'Content-Length': body.length } });
    req.on('error', () => resolve());
    req.write(body.subarray(0, Math.floor(body.length / 2)), () => setTimeout(() => { req.destroy(); resolve(); }, 150));
  }) });
  assert.ok(await spoolSettles(baseline), 'a cancelled upload leaves nothing in the spool');
  assert.equal(await readyFiles(), ready);

  // Storage refuses the upload after the head start began: no ready file, and the held bytes are released.
  const refused = mixedDocumentPdf(4, { salt: 'refused' });
  storage.refusePut = key => key.startsWith('artwork/') && !key.startsWith('artwork/express/');
  const failed = await upload(api, 'refused.pdf', refused);
  assert.notEqual(failed.status, 201, JSON.stringify(failed.body));
  assert.ok(failed.status >= 500, JSON.stringify(failed.body));
  storage.refusePut = null;
  assert.ok(await spoolSettles(baseline), 'a refused upload leaves nothing in the spool');
  assert.equal(await readyFiles(), ready);

  // The same bytes uploaded again are a new file, priced exactly, with no page read twice.
  const mark = output.length;
  const again = await upload(api, 'refused.pdf', refused);
  assert.equal(again.status, 201, JSON.stringify(again.body));
  const seen = await preview(api, printOf(again.body.file.fileId));
  assert.equal(seen.first, 200);
  assert.deepEqual(measuredOf(seen.res), await devMeasured(t, refused, printOf(again.body.file.fileId)));
  assert.deepEqual(seen.res.body.files[0].pages.map(page => page.tier), ['light', 'full', 'bw', 'light']);
  assert.deepEqual(measureLines(output.slice(mark)), [{ pages: 4, read: 0, reused: 4 }]);
  assert.equal(await readyFiles(), ready + 1);
  assert.ok(await spoolSettles(baseline));
});

test('held previews keep no database connection or transaction, answer 202 when the wait runs out, and 200 as soon as the worker settles', { skip }, async t => {
  const db = await database();
  const objects = new Map();
  const api = await apiForTest(t, { ...domainClockEnv(AT), EXPRESS_MEASURE_PREWARM: '0', EXPRESS_PREVIEW_HOLD_MS: '2500', DATABASE_POOL_MAX: '2' },
    { storageHandler: memoryStorage(objects) });
  // Stop the API before truncation so its background work cannot deadlock with it.
  t.after(async () => { try { await reset(db); } finally { await db.close(); } });
  const specs = [];
  for (let i = 0; i < 5; i++) {
    const up = await upload(api, `held-${i}.pdf`, mixedDocumentPdf(1, { salt: `held ${i}` }));
    assert.equal(up.status, 201, JSON.stringify(up.body));
    specs.push(printOf(up.body.file.fileId));
  }
  const pendingJobs = async () => (await db.query(`SELECT count(*)::int AS c FROM files WHERE state = 'ready' AND data @? '$.colourAnalyses[*] ? (@.status == "pending")'`)).rows[0].c;
  // The upload preview renderer draws inside a transaction of its own, as it does on dev.
  // Let it and the page reader finish, so any transaction seen later belongs to a request.
  const openTransactions = async () => (await db.query(`SELECT pid || ' ' || xact_start AS id, left(query, 160) AS query FROM pg_stat_activity
    WHERE datname = current_database() AND pid <> pg_backend_pid() AND state LIKE 'idle in transaction%'`)).rows;
  const workersIdle = async () => {
    for (let n = 0, calm = 0; n < 600; n++) {
      calm = await pendingJobs() || (await openTransactions()).length ? 0 : calm + 1;
      if (calm >= 4) return true;
      await delay(50);
    }
    return false;
  };
  assert.ok(await workersIdle(), 'background workers finished the uploads');

  const ask = spec => api('client', 'POST', '/express/preview', { productType: 'documents', files: [spec] });
  let held;
  // While this test holds the page-reader lock no preparation can run: every preview stays pending.
  await db.transaction(async () => {
    const started = performance.now();
    held = specs.map(spec => ask(spec).then(res => ({ res, ms: performance.now() - started })));
    for (let n = 0; n < 400 && await pendingJobs() < specs.length; n++) await delay(25);
    assert.equal(await pendingJobs(), specs.length);
    // Five requests wait on a pool of two connections: none of them may be holding one.
    // A request that kept its transaction while it waits would show in every sample. One seen
    // in a single sample is some other request caught between two of its statements.
    let open = null;
    try {
      for (let sample = 0; sample < 6; sample++) {
        const rows = await openTransactions();
        if (rows.length) t.diagnostic(`open transaction in sample ${sample}: ${JSON.stringify(rows)}`);
        const seen = new Map(rows.map(row => [row.id, row.query]));
        open = open ? new Map([...open].filter(([id]) => seen.has(id))) : seen;
        const other = await api('client', 'GET', '/express/shops/locations?productType=documents&paper=a4');
        assert.equal(other.status, 200);
        await delay(100);
      }
      assert.deepEqual([...open], [], 'no transaction stays open while previews wait');
    } finally {
      // Never leave a request in flight behind a failed check.
      await Promise.allSettled(held);
    }
    const answers = await Promise.all(held);
    for (const { res, ms } of answers) {
      assert.equal(res.status, 202);
      assert.equal(res.body.files[0].status, 'pending');
      assert.ok(ms >= 2400, `held ${Math.round(ms)}ms`);
    }
  }, { lockKey: 'gridgo-colour-renderer' });

  // The lock is free: a waiting request is answered by the worker's own notice, well inside its wait.
  const started = performance.now();
  const waiting = ask(specs[0]).then(res => ({ res, ms: performance.now() - started }));
  await delay(100);
  const kick = await upload(api, 'kick.pdf', mixedDocumentPdf(1, { salt: 'kick' }));
  assert.equal(kick.status, 201);
  const { res, ms } = await waiting;
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(res.body.files[0].status, 'ready');
  assert.ok(ms < 2400, `answered after ${Math.round(ms)}ms`);
  for (const spec of specs.slice(1)) assert.equal((await preview(api, spec)).res.body.files[0].status, 'ready');
  // Leave the workers idle before the tables are emptied.
  assert.ok(await workersIdle());
});
