import test from 'node:test';
import assert from 'node:assert/strict';
import { actors, id } from './fixtures/reschedule.js';
import { paperFixture, at, args, document, plan, request, location } from './fixtures/paper-prices.js';
import { paperPrices, updatePaperPrices } from '../src/paper-prices.js';
import { PAPER_PREVIEW, paperEligibility, paperRestriction, paperMarketOptIn } from '../src/paper-eligibility.js';
import { canPrintPaperOrder } from '../src/paper-express.js';
import {
  routeOrderMatch,
  quotedExpressPrinters,
  createExpressDraft,
  checkoutBasket,
  checkedArtworkRequest,
} from '../src/order-match-routes.js';
import { commitExpressAcceptance, draftBody } from '../src/express-accept-first.js';
import { knockPricing } from '../src/express-knocks.js';
import { prepareJob, shopQuotes } from '../src/order-flow-catalog.js';
import { printerMap } from '../src/one-order-map.js';
import { routeScanCopy } from '../src/scan-copy.js';

function setup(trial = true) {
  const store = paperFixture();
  store[PAPER_PREVIEW] = trial;
  const read = () => paperPrices(store, 'supplier', true);
  const patch = (body) =>
    updatePaperPrices(store, 'supplier', true, { expectedVersion: read().version, ...body }, args);
  const listing = (type) => read().listings.find((row) => row.productType === type);
  const edit = (type, expressPricing) => patch({ listings: [{ itemId: listing(type).itemId, expressPricing }] });
  const map = (file) =>
    quotedExpressPrinters(store, actors.client, { ...request(file), includeUnavailable: true }, at, {
      forMap: true,
    });
  const draft = (file) =>
    createExpressDraft(store, actors.client, { ...request(file), supplierId: 'supplier' }, id, at).body;
  const send = (preview) =>
    checkoutBasket(
      store,
      actors.client,
      store.carts.find((c) => c.id === preview.cartId),
      { looksRight: true, expressConfirmation: preview.confirmation },
      id,
      at,
      checkedArtworkRequest(store.cartLines),
    );
  async function call(path, body, key) {
    const route = path.startsWith('/scan') ? routeScanCopy : routeOrderMatch;
    const response = await route({
      ...args,
      store,
      user: actors.client,
      url: new URL(path, 'http://api.test'),
      req: { method: body ? 'POST' : 'GET', headers: { 'idempotency-key': key } },
      readBody: async () => body,
      publicOrder: (order) => ({ id: order.id }),
    });
    return response.body;
  }
  return { store, read, patch, listing, edit, map, draft, send, call };
}

const hidden = (reply, reason) => {
  assert.deepEqual(reply.shops, []);
  assert.deepEqual(reply.paperHidden, [{ reason, count: 1 }]);
};

test('unknown width never shrinks a live listing, size and service choices never erase rates', async () => {
  const { read, store, patch, map, call, draft } = setup();
  const before = read();
  assert.equal(before.printerWidthInches, null);
  assert.equal(before.needsPrinterWidth, true);
  assert.deepEqual(store.paperPreferences, {});
  const paths = [
    '/express/shops/locations?productType=plans&paper=a0',
    '/express/shops?lat=7.06&lng=125.6&productType=plans&paper=a0',
  ];
  for (const path of paths) assert.equal((await call(path)).shops.length, 1);
  assert.equal(map(plan).shops.length, 1);
  const saved = patch({ printerWidthInches: 24, sizes: { plans: { a1: false } } });
  assert.equal(saved.needsPrinterWidth, false);
  for (const path of paths) hidden(await call(path), 'printer_width');
  for (const paper of ['a0', '30x40']) hidden(map({ ...plan, paper }), 'printer_width');
  hidden(map({ ...plan, paper: 'a1' }), 'size_off');
  assert.throws(() => draft(plan), { code: 'paper_unavailable' });
  assert.equal(paperRestriction(store, 'supplier', { productType: 'plans', paper: '24x36' }), null);
  assert.equal(paperRestriction(store, 'supplier', { productType: 'plans', paper: '36x42' }), 'printer_width');
  patch({ printerWidthInches: 36, services: { plans: false } });
  hidden(map(plan), 'service_off');
  patch({ services: { plans: true } });
  assert.equal(map(plan).shops.length, 1);
  hidden(map({ ...plan, paper: 'a1' }), 'size_off');
  assert.deepEqual(read().listings, before.listings);
  assert.equal(store.auditLog.at(-1).action, 'shop.paper_prices_updated');
  assert.throws(() => patch({ expectedVersion: before.version, trueScale: false }), {
    code: 'paper_prices_stale',
  });
});

test('both actual-size layouts, duplex, individual colours and every measured page must qualify', () => {
  const { store, patch, map } = setup();
  patch({ trueScale: false, twoSided: false });
  hidden(map({ ...document, sides: 'two' }), 'two_sided');
  hidden(map({ ...plan, paper: 'a1', layout: 'actual_size_centered' }), 'true_scale');
  assert.equal(
    paperRestriction(store, 'supplier', {
      ...plan,
      productType: 'plans',
      layout: 'actual_size_original_position',
    }),
    'true_scale',
  );
  assert.equal(map(plan).shops.length, 1);
  const doc = store.catalogItems.find((item) => item.supplierServiceId === 'documents');
  const plans = store.catalogItems.find((item) => item.supplierServiceId === 'plans');
  assert.equal(
    paperEligibility(store, plans, { ...plan, productType: 'plans', colour: 'colour' }),
    'price_missing',
  );
  for (const planType of ['blue_ink', 'blue_paper']) {
    assert.equal(
      paperEligibility(store, plans, { ...plan, productType: 'plans', planType, colour: 'blue' }),
      'price_missing',
    );
  }
  assert.equal(map(document).shops.length, 1);
  delete doc.expressPricing.a4.light;
  hidden(map(document), 'price_missing');
  assert.equal(paperEligibility(store, doc, { ...document, colour: 'bw' }), null);
  assert.equal(
    paperEligibility(store, doc, { paper: 'a3', colour: 'bw' }, { legacyRateMinor: 300 }),
    'price_missing',
  );
});

test('a price edit updates the same table and retains its prior approved matrix through further edits', () => {
  const { store, listing, edit, map, patch, read } = setup();
  const original = listing('documents').expressPricing;
  const total = map(document).shops[0].price.totalMinor;
  edit('documents', { a4: { light: 1200 } });
  const doc = listing('documents');
  assert.equal(doc.reviewStatus, 'pending');
  assert.deepEqual(doc.expressPricing.a4, { bw: 300, light: 1200, full: 1500 });
  assert.deepEqual(doc.approvedExpressPricing, original);
  assert.equal(map(document).shops[0].price.totalMinor, total);
  const item = store.catalogItems.find((row) => row.id === doc.itemId);
  const option = store.catalogOptions.find((row) => item.templateData.optionKeys[row.id] === 'light.a4');
  assert.equal(item.basePriceMinor + option.priceModifierMinor, 1200);
  edit('documents', { a4: { bw: null } });
  assert.deepEqual(listing('documents').expressPricing.a4, { light: 1200, full: 1500 });
  assert.deepEqual(listing('documents').approvedExpressPricing, original);
  edit('plans', { plans: { whiteprint: { a1: { bw: 7400 } } } });
  const rates = listing('plans').expressPricing.plans.whiteprint;
  assert.deepEqual(rates.a1, rates['24x36']);
  assert.equal(rates.a1.bw, 7400);
  assert.equal(rates.a0.bw, 5500);
  assert.throws(() => edit('plans', { plans: { whiteprint: { a1: { bw: 5000 }, '24x36': { bw: 6000 } } } }), {
    code: 'invalid_paper_prices',
  });
  const expectedVersion = read().version;
  item.version++;
  assert.throws(() => patch({ expectedVersion, twoSided: false }), { code: 'paper_prices_stale' });
});

test('legacy rates remain precise, sparse edits never rewrite another tier or copy a second price list', () => {
  const { store, listing, edit, patch } = setup();
  const item = store.catalogItems.find((row) => row.id === listing('documents').itemId);
  delete item.templateData;
  item.expressPricing.a4.light = 755;
  patch({ services: { documents: false } });
  assert.equal(listing('documents').approvedExpressPricing.a4.light, 755);
  edit('documents', { a4: { full: 2300 } });
  assert.deepEqual(item.expressPricing.a4, { bw: 300, light: 755, full: 2300 });
  assert.equal(listing('documents').approvedExpressPricing.a4.full, 1500);
  assert.deepEqual(Object.keys(store.paperPreferences.supplier).sort(), ['services', 'version']);
});

test('reject invalid sizes, widths, cross-shop edits and staff price writes before persisting', () => {
  const { store, read, patch, edit } = setup();
  for (const body of [
    { services: { unknown: true } },
    { printerWidthInches: 30 },
    { sizes: { plans: { a4: false } } },
    { scanners: [{ supplierServiceId: 'service_replacement', maxScanWidthMm: 610 }] },
    { scanners: [{ supplierServiceId: 'plans', maxScanWidthMm: 610, scanFeesMinor: { a0: 900 } }] },
    { scanners: [{ supplierServiceId: 'plans', maxScanWidthMm: 914, scanFeesMinor: { a0: 499 } }] },
  ]) {
    assert.throws(() => patch(body), { code: 'invalid_paper_prices' });
  }
  for (const rate of [0, -500, 10.5, 510, '500'])
    assert.throws(() => edit('documents', { a4: { bw: rate } }), { code: 'invalid_paper_prices' });
  assert.throws(() => patch({ listings: [{ itemId: 'item_replacement', expressPricing: { a4: { bw: 700 } } }] }), {
    code: 'paper_listing_read_only',
  });
  assert.throws(
    () => updatePaperPrices(store, 'supplier', false, { expectedVersion: read().version, twoSided: false }, args),
    { status: 403 },
  );
  assert.deepEqual(store.paperPreferences, {});
});

test('preview checkout, Knock, reroute and acceptance recheck the settings while keeping agreed money frozen', () => {
  const { store, draft, send, patch } = setup();
  const d = draft({ ...document, sides: 'two' });
  const knock = () => knockPricing(store, actors.client, store.carts[0], store.cartLines, 'supplier', at);
  assert.equal(knock().listPriceMinor, 2600);
  patch({ twoSided: false });
  assert.equal(knock(), null);
  assert.throws(() => send(d), { code: 'paper_unavailable' });
  patch({ twoSided: true });
  send(d);
  const order = store.orders[0],
    total = order.totalMinor;
  assert.equal(order.expressOrder.paperPreview, true);
  assert.equal(canPrintPaperOrder(store, order, 'supplier', at), true);
  delete store[PAPER_PREVIEW];
  patch({ services: { documents: false } });
  assert.throws(() => commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' }), {
    code: 'paper_unavailable',
  });
  assert.equal(
    quotedExpressPrinters(store, actors.client, draftBody(order), at, { forMap: true }).shops.length,
    0,
  );
  patch({ services: { documents: true } });
  store.catalogItems.find((item) => item.supplierServiceId === 'documents').expressPricing.a4.full = 2500;
  commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
  assert.equal(order.totalMinor, total);
  assert.equal(order.shopAcceptance.status, 'accepted');
});

test('released orders ignore new restrictions and an untrusted body cannot opt in', () => {
  const { store, draft, send, patch, map } = setup(false);
  const d = draft({ ...plan, paperPreview: true });
  patch({ services: { plans: false }, printerWidthInches: 24 });
  assert.equal(map(plan).shops.length, 1);
  assert.equal(map(plan).paperHidden, undefined);
  send(d);
  const order = store.orders[0];
  assert.equal(order.expressOrder.paperPreview, undefined);
  store[PAPER_PREVIEW] = true;
  assert.equal(
    quotedExpressPrinters(store, actors.client, draftBody(order), at, { forMap: true }).shops.length,
    1,
  );
  commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
  assert.equal(order.shopAcceptance.status, 'accepted');
});

test('paper copies check scanner, original fee and output separately and freeze the trial on send', async () => {
  const { store, patch, call, read } = setup();
  const scan = { originalSize: 'a0', printPaper: 'a1', location, sheets: 2, supplierId: 'supplier' };
  const shops = (extra) => call('/scan-copy/shops', { ...scan, ...extra });
  const scanner = (fields) => patch({ scanners: [{ supplierServiceId: 'plans', ...fields }] });
  scanner({ enabled: true, maxScanWidthMm: 914, scanFeesMinor: { a0: 4550 } });
  assert.equal((await shops()).shops.length, 1);
  hidden(await shops({ originalSize: 'a1' }), 'scan_fee_missing');
  await assert.rejects(() => shops({ originalSize: 'other' }), { code: 'invalid_custom_width' });
  hidden(await shops({ colour: 'colour' }), 'price_missing');
  scanner({ maxScanWidthMm: 610 });
  hidden(await shops(), 'scanner_width');
  scanner({ maxScanWidthMm: 914 });
  assert.equal(read().scanners.find((row) => row.supplierServiceId === 'plans').scanFeesMinor.a0, 4550);
  patch({ printerWidthInches: 24, trueScale: false });
  hidden(await shops({ printPaper: 'a0' }), 'printer_width');
  hidden(await shops(), 'true_scale');
  assert.equal((await shops({ trueScale: false })).shops.length, 1);
  patch({ services: { scanCopy: false } });
  hidden(await shops(), 'service_off');
  await assert.rejects(() => call('/scan-copy/orders', scan), { code: 'scan_copy_shop_unavailable' });
  patch({ services: { scanCopy: true }, trueScale: true });
  const reply = await call('/scan-copy/orders', scan, 'copy');
  const order = store.orders[0];
  assert.equal(order.scanCopy.paperPreview, true);
  assert.equal(canPrintPaperOrder(store, order, 'supplier', at), true);
  scanner({ scanFeesMinor: { a0: 5200 } });
  assert.equal(order.scanCopy.frozenScanFeesMinor.a0, 4550);
  assert.deepEqual(await call('/scan-copy/orders', scan, 'copy'), reply);
  assert.equal(store.orders.length, 1);
  delete store[PAPER_PREVIEW];
  await assert.rejects(() => call('/scan-copy/orders', scan, 'copy'), { code: 'scan_copy_idempotency_conflict' });
  await assert.rejects(() => shops(), { code: 'invalid_original_size' });
});

test('market opt-in is explicit, bounded by equipment and never supplies a price itself', () => {
  const { store, patch, map } = setup();
  const print = { ...plan, productType: 'plans' };
  assert.equal(paperMarketOptIn(store, 'supplier', print), false);
  patch({ services: { plans: true }, sizes: { plans: { a0: true } }, printerWidthInches: 24 });
  assert.equal(paperMarketOptIn(store, 'supplier', print), false);
  patch({ printerWidthInches: 36 });
  assert.equal(paperMarketOptIn(store, 'supplier', print), true);
  patch({ services: { plans: false } });
  assert.equal(paperMarketOptIn(store, 'supplier', print), false);
  hidden(map(plan), 'service_off');
});

test('the order-flow map and printer step suppress disabled pins on Express jobs', () => {
  const { store, patch } = setup();
  const input = {
    serviceId: 'ap_document_printing',
    quantity: 1,
    fileIds: ['pages'],
    specs: { box: 'bw.a4', sides: 'one', layout: 'fit_to_paper' },
  };
  const job = prepareJob(store, actors.client, input, at, true);
  const pins = () => printerMap(store, job, { mode: 'now', origin: location }, id).body;
  assert.equal(pins().shops.length, 1);
  assert.equal(shopQuotes(store, job, location, id).length, 1);
  patch({ services: { documents: false } });
  hidden(pins(), 'service_off');
  assert.equal(shopQuotes(store, job, location, id).length, 0);
});
