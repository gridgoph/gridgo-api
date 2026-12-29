import test from 'node:test';
import assert from 'node:assert/strict';
import { actors, id } from './fixtures/reschedule.js';
import {
  paperFixture,
  at,
  args,
  document,
  plan,
  request,
  location,
  legacyPaperListing,
  compatibleLegacyDocuments,
  splitLegacyColours,
  legacyPlanRequest,
} from './fixtures/paper-prices.js';
import { paperPrices, updatePaperPrices } from '../src/paper-prices.js';
import { PAPER_PREVIEW, paperEligibility, paperRestriction, paperMarketOptIn } from '../src/paper-eligibility.js';
import { datedPaperFacts } from '../src/paper-catalog.js';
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
import { listingSnapshot } from '../src/catalog-review-state.js';
import { prepareCatalogDecision } from '../src/catalog-review-routes.js';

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

test('a custom shared colour box cannot be overwritten as two independent prices', () => {
  const store = paperFixture({ sharedColour: true });
  const read = () => paperPrices(store, 'supplier', true);
  const doc = read().listings.find((row) => row.productType === 'documents');
  assert.deepEqual(doc.expressPricing.a4, { bw: 300, light: 800, full: 800 });
  assert.equal(doc.editable, false);
  const before = read();
  for (const change of [{ light: 1200 }, { full: null }]) {
    assert.throws(() => updatePaperPrices(store, 'supplier', true, {
      expectedVersion: before.version,
      listings: [{ itemId: doc.itemId, expressPricing: { a4: change } }],
    }, args), { code: 'paper_listing_read_only' });
  }
  assert.deepEqual(read(), before);
});

test('editability tracks the actual paper and plan groups even for boxes with no saved price', () => {
  const { store, listing } = setup();
  const docs = store.addProductsServices.find((line) => line.express === 'documents');
  const plans = store.addProductsServices.find((line) => line.express === 'plans');
  docs.table.columns.find((col) => col.express.papers.includes('short')).express.papers.push('long');
  plans.table.columns.find((col) => col.express.sizes.includes('a2')).express.sizes = ['a2'];
  assert.equal(listing('documents').editable, false);
  assert.equal(listing('plans').editable, false);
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

test('a legacy preview plan quotes and freezes the approved whiteprint rate, including named listings', () => {
  for (const trial of [true, false]) {
    const { store, send } = setup(trial);
    const item = legacyPaperListing(store, 'plans');
    const rate = trial ? 7500 : 3000;
    const card = quotedExpressPrinters(store, actors.client, legacyPlanRequest, at).shops[0];
    const body = { ...legacyPlanRequest, files: [{ ...legacyPlanRequest.files[0], catalogItemId: item.id }] };
    const draft = createExpressDraft(store, actors.client, body, id, at).body;
    assert.equal(store.cartLines[0].expressPrint.rateMinor, rate);
    assert.equal(card.quote.totalMinor, draft.quote.totalMinor);
    assert.equal(
      knockPricing(store, actors.client, store.carts[0], store.cartLines, 'supplier', at).listPriceMinor,
      rate,
    );
    send(draft);
    const order = store.orders[0];
    assert.equal(order.supplierSubtotalMinor, rate);
    item.expressPricing.plans.whiteprint.a1.bw = 9200;
    commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
    assert.equal(order.supplierSubtotalMinor, rate);
  }
});

test('a legacy scan quote and order use the same option surcharge only in preview', async () => {
  for (const trial of [true, false]) {
    const { store, call, patch } = setup(trial);
    legacyPaperListing(store, 'documents');
    patch({
      scanners: [
        { supplierServiceId: 'documents', enabled: true, maxScanWidthMm: 297, scanFeesMinor: { a4: 500 } },
      ],
    });
    const scan = {
      originalSize: 'a4',
      printPaper: 'a4',
      colour: 'colour',
      location,
      sheets: 2,
      copies: 5,
      supplierId: 'supplier',
    };
    const quote = (await call('/scan-copy/shops', scan)).shops[0].quote;
    await call('/scan-copy/orders', { ...scan, expectedTotalMinor: quote.totalMinor }, 'legacy-copy');
    const order = store.orders[0];
    assert.equal(order.scanCopy.printUnitPriceMinor, trial ? 1000 : 300);
    assert.equal(order.scanCopy.printTotalMinor, trial ? 10000 : 3000);
    assert.equal(order.totalMinor, quote.totalMinor);
  }
});

test('approving a first sparse document edit preserves options, Long and both colour tiers', () => {
  const { store, edit, map, listing } = setup();
  const item = compatibleLegacyDocuments(store);
  const before = map(document).shops[0].price.totalMinor;
  const options = structuredClone(store.catalogOptions);
  edit('documents', { a4: { bw: 600 } });
  assert.equal(map(document).shops[0].price.totalMinor, before);
  assert.equal(listing('documents').reviewStatus, 'pending');
  prepareCatalogDecision(
    store,
    item,
    { expectedVersion: item.version, status: 'approved', photosUnbranded: true },
    { ...args, req: { headers: {} }, user: actors.ops },
  )();
  assert.deepEqual(store.catalogOptions, options);
  assert.deepEqual(item.expressPricing, {
    a4: { bw: 600, light: 500, full: 500 },
    long: { bw: 300, light: 500, full: 500 },
  });
  assert.ok(map(document).shops[0].price.totalMinor > before);
  for (const [paper, colour, rate] of [
    ['a4', 'bw', 600],
    ['a4', 'colour', 500],
    ['long', 'bw', 300],
    ['long', 'colour', 500],
  ]) {
    const file = { ...legacyPlanRequest.files[0], fileId: 'pages', paper, colour };
    createExpressDraft(store, actors.client, { ...request(file), supplierId: 'supplier' }, id, at);
    assert.equal(store.cartLines.at(-1).expressPrint.rateMinor, rate);
  }
  for (const paper of ['short', 'a3'])
    hidden(map({ ...legacyPlanRequest.files[0], fileId: 'pages', paper }), 'price_missing');
});

test('zero is a configured scan fee only at a zero minimum, null still clears the fee', async () => {
  const { store, call, patch, read } = setup();
  const scanner = (a4) =>
    patch({
      scanners: [{ supplierServiceId: 'documents', enabled: true, maxScanWidthMm: 297, scanFeesMinor: { a4 } }],
    });
  const scan = { originalSize: 'a4', printPaper: 'a4', location, sheets: 2, supplierId: 'supplier' };
  const shops = () => call('/scan-copy/shops', scan);
  assert.throws(() => scanner(0), { code: 'invalid_paper_prices' });
  store.settings.scanAndCopy.minimumScanFeeMinor = 0;
  scanner(0);
  assert.equal(read().scanners.find((row) => row.supplierServiceId === 'documents').scanFeesMinor.a4, 0);
  assert.equal((await shops()).shops.length, 1);
  await call('/scan-copy/orders', scan, 'free-scan');
  const order = store.orders[0];
  assert.equal(order.scanCopy.scanTotalMinor, 0);
  assert.equal(order.scanCopy.printTotalMinor, 600);
  assert.equal(canPrintPaperOrder(store, order, 'supplier', at), true);
  store.settings.scanAndCopy.minimumScanFeeMinor = 1;
  hidden(await shops(), 'scan_fee_missing');
  store.settings.scanAndCopy.minimumScanFeeMinor = 0;
  scanner(null);
  hidden(await shops(), 'scan_fee_missing');
  assert.throws(() => scanner(-1), { code: 'invalid_paper_prices' });
});

test('a first sparse edit respects inactive options, capability limits and paused sizes', () => {
  const { store, edit, patch } = setup();
  const item = compatibleLegacyDocuments(store);
  const line = store.supplierServices.find((row) => row.id === 'documents');
  line.documentCapabilities = { papers: ['a4', 'long'], colours: ['bw', 'colour'], duplex: false };
  store.catalogOptions.find((row) => row.label === 'Colour').active = false;
  patch({ sizes: { documents: { long: false } } });
  for (const rates of [{ a4: { full: 900 } }, { short: { bw: 900 } }])
    assert.throws(() => edit('documents', rates), { code: 'invalid_paper_prices' });
  edit('documents', { a4: { bw: 300 } });
  assert.equal(item.expressPricing, undefined);
  assert.equal(item.reviewStatus, 'approved');
  edit('documents', { a4: { bw: 600 } });
  assert.deepEqual(item.expressPricing, { a4: { bw: 600 }, long: { bw: 300 } });
});

test('legacy option rates that a matrix cannot preserve stay read-only and are never rounded', () => {
  for (const kind of ['fractional', 'Sides', 'Paper stock']) {
    const { store, edit, listing } = setup();
    const item = compatibleLegacyDocuments(store);
    if (kind === 'fractional') item.basePriceMinor = 355;
    else {
      const group = store.catalogOptionGroups.find((row) => row.catalogItemId === item.id);
      const extra = { ...group, id: id('cog'), name: kind, sortOrder: 2 };
      store.catalogOptionGroups.push(extra);
      for (const [index, label] of ['One', 'Two'].entries()) {
        store.catalogOptions.push({
          id: id('cop'),
          optionGroupId: extra.id,
          label,
          active: true,
          priceModifierMinor: index * 500,
          sortOrder: index,
        });
      }
    }
    assert.equal(listing('documents').editable, false);
    assert.throws(() => edit('documents', { a4: { bw: 600 } }), { code: 'paper_listing_read_only' });
    assert.equal(item.expressPricing, undefined);
    assert.equal(item.reviewStatus, 'approved');
  }
});

test('legacy preview Plans never substitute an inch size, a different ink or the base price', () => {
  const { store } = setup();
  const item = legacyPaperListing(store, 'plans');
  const prices = item.expressPricing.plans.whiteprint;
  const quote = () => quotedExpressPrinters(store, actors.client, legacyPlanRequest, at);
  prices.a1 = { colour: 8900 };
  prices['24x36'] = { bw: 7500 };
  hidden(quote(), 'price_missing');
  prices.a1.bw = 7500;
  store.catalogOptions.find((row) => row.label === 'A1').label = '24x36';
  hidden(quote(), 'price_missing');
});

test('mixed legacy pages borrow only the approved B&W tier, including after a first sibling edit', () => {
  const { store, map, patch, draft } = setup();
  store.settings.expressRates = { bwMinor: 500, colourMinor: 1000 };
  const { item, sibling } = splitLegacyColours(store);
  const quote = () => map(document).shops[0].quote.printingMinor;
  assert.equal(quote(), 2500);
  assert.throws(() => patch({ listings: [{ itemId: item.id, expressPricing: { a4: { full: 2000 } } }] }), {
    code: 'paper_listing_read_only',
  });
  patch({ listings: [{ itemId: sibling.id, expressPricing: { a4: { bw: 800 } } }] });
  assert.equal(sibling.reviewStatus, 'pending');
  assert.equal(quote(), 2500);
  prepareCatalogDecision(
    store,
    sibling,
    { expectedVersion: sibling.version, status: 'approved', photosUnbranded: true },
    { ...args, req: { headers: {} }, user: actors.ops },
  )();
  assert.equal(sibling.basePriceMinor, 500);
  assert.equal(quote(), 2800);
  assert.equal(draft(document).quote.printingMinor, 2800);
  assert.deepEqual(store.cartLines.at(-1).expressPrint.pagePricing.pages.map((p) => p.priceMinor), [800, 1000, 1000]);
  delete sibling.expressPricing.a4;
  hidden(map(document), 'price_missing');
});

test('mixed legacy pages still need compatible B&W at checkout and acceptance without repricing', () => {
  const { store, map, draft, send } = setup();
  const { item, sibling } = splitLegacyColours(store);
  const option = (listing, name, label) => {
    const group = { id: id('cog'), catalogItemId: listing.id, name, kind: 'spec', required: true };
    const row = { id: id('cop'), optionGroupId: group.id, label, active: true, priceModifierMinor: 0 };
    store.catalogOptionGroups.push(group);
    store.catalogOptions.push(row);
    return row;
  };
  option(item, 'Stock', '80 gsm');
  const stock = option(sibling, 'Stock', '80 gsm');
  const size = option(sibling, 'Size', 'A4');
  const sides = option(sibling, 'Sides', 'Two sides');
  const file = { ...document, sides: 'two' };
  const d = draft(file);
  sibling.active = false;
  hidden(map(file), 'price_missing');
  assert.equal(knockPricing(store, actors.client, store.carts[0], store.cartLines, 'supplier', at), null);
  assert.throws(() => send(d), { code: 'paper_unavailable' });
  sibling.active = true;
  send(d);
  const order = store.orders[0];
  const terms = structuredClone(order.expressOrder.printSettings);
  const accept = () => commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
  sibling.active = false;
  assert.throws(accept, { code: 'paper_unavailable' });
  sibling.active = true;
  for (const [row, incompatible] of [[stock, '60 gsm'], [size, 'Long'], [sides, 'One side']]) {
    const original = row.label;
    row.label = incompatible;
    hidden(map(file), 'price_missing');
    assert.throws(accept, { code: 'paper_unavailable' });
    row.label = original;
  }
  sibling.basePriceMinor = 900;
  accept();
  assert.deepEqual(order.expressOrder.printSettings, terms);
  assert.equal(order.supplierSubtotalMinor, 2500);
  assert.equal(order.totalMinor, d.quote.totalMinor);
});

test('mixed files need both inks on the selected service through acceptance', () => {
  const { store, map, draft, send } = setup();
  const capability = { colours: ['colour'], papers: ['a4'], duplex: true };
  store.supplierServices.find(service => service.id === 'documents').documentCapabilities = capability;
  hidden(map(document), 'price_missing');
  assert.throws(() => draft(document), { code: 'express_listing_unavailable' });
  capability.colours.push('bw');
  const preview = draft(document);
  send(preview);
  const order = store.orders[0];
  const accept = () => commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
  capability.colours = ['colour'];
  assert.throws(accept, { code: 'paper_unavailable' });
  capability.colours.push('bw');
  accept();
  assert.equal(order.totalMinor, preview.quote.totalMinor);
});

test('a light-only legacy matrix covers prepared light pages but not full or unmeasured colour', async () => {
  const { store, map, draft, call } = setup();
  const item = legacyPaperListing(store, 'documents');
  item.expressPricing = { a4: { light: 800 } };
  const analysis = store.files.find((file) => file.fileId === document.fileId).colourAnalyses[0];
  for (const page of analysis.pages) Object.assign(page, { strongColourBps: 1000, printColour: 'colour' });
  assert.equal((await call('/express/shops/locations?productType=documents&paper=a4')).shops.length, 1);
  assert.equal(map(document).shops[0].quote.printingMinor, 2400);
  assert.equal(draft(document).quote.printingMinor, 2400);
  assert.equal(store.cartLines.at(-1).expressPrint.rateMinor, 800);
  analysis.pages[0].strongColourBps = 6000;
  hidden(map(document), 'price_missing');
  analysis.status = 'failed';
  hidden(map(document), 'price_missing');
  item.expressPricing.a4.full = 1200;
  assert.equal(map(document).shops[0].quote.printingMinor, 3600);
});

test('released prepared mixed files retain the sibling option price even with a higher approved matrix', () => {
  for (const trial of [false, true]) {
    const { store, map, draft, send } = setup(trial);
    const { sibling } = splitLegacyColours(store);
    sibling.expressPricing = { a4: { bw: 800 } };
    const file = { ...document, paperPreview: !trial };
    const expected = trial ? 2800 : 2500;
    assert.equal(map(file).shops[0].quote.printingMinor, expected);
    const preview = draft(file);
    assert.equal(preview.quote.printingMinor, expected);
    const print = store.cartLines.at(-1).expressPrint;
    assert.deepEqual(print.pagePricing.pages.map(p => p.priceMinor), [trial ? 800 : 500, 1000, 1000]);
    send(preview);
    assert.equal(store.orders.at(-1).supplierSubtotalMinor, expected);
  }
});

test('a released host request keeps legacy prepared pricing even when the acting member is in preview', () => {
  const { store } = setup();
  const { sibling } = splitLegacyColours(store);
  sibling.expressPricing = { a4: { bw: 800 } };
  const body = { ...request(document), [PAPER_PREVIEW]: false, supplierId: 'supplier' };
  const draft = createExpressDraft(store, actors.client, body, id, at).body;
  assert.equal(draft.quote.printingMinor, 2500);
  assert.equal(store.cartLines[0].expressPrint.paperPreview, undefined);
});

test('dated documents retain each applied tier and require every file on reassignment without copying prices', () => {
  const { store, draft } = setup();
  draft(document);
  const print = datedPaperFacts(store.cartLines.find(line => line.artworkFileId === document.fileId));
  assert.deepEqual(print.pagePricing, { pages: [{ tier: 'bw' }, { tier: 'light' }, { tier: 'full' }] });
  const order = { supplierId: 'other', catalogPaper: [print] };
  const supports = () => canPrintPaperOrder(store, order, 'supplier', at);
  assert.equal(supports(), true);
  const item = store.catalogItems.find(row => row.supplierServiceId === 'documents');
  delete item.expressPricing.a4.light;
  assert.equal(supports(), false);
  item.expressPricing.a4.light = 900;
  assert.equal(supports(), true);
  order.catalogPaper.push({ ...print, sides: 'two' });
  store.paperPreferences.supplier = { twoSided: false };
  assert.equal(supports(), false);
  assert.equal(canPrintPaperOrder(store, { supplierId: 'other' }, 'supplier', at), true);
});

test('a successful pending B&W probe clears earlier colour refusals for open and closed map pins', () => {
  const store = paperFixture({ documentPrices: { 'bw.a4': 300 } });
  store[PAPER_PREVIEW] = true;
  store.settings.closedShopPrice = { enabled: true };
  store.files.find(file => file.fileId === document.fileId).colourAnalyses = [];
  const map = (time, file = document) => quotedExpressPrinters(store, actors.client,
    { ...request(file), includeUnavailable: true, allowPendingPreviews: true }, time, { forMap: true });
  for (const time of [at, '2026-10-05T12:00:00.000Z']) {
    const pending = map(time);
    assert.equal(pending.pricesPending, true);
    assert.deepEqual(pending.shops.map(shop => shop.supplierId), ['supplier']);
    assert.equal(pending.shops[0].pricePending, true);
    assert.equal(pending.shops[0].selectable, time === at);
    assert.deepEqual(pending.paperHidden, []);
    hidden(map(time, { ...document, paper: 'long' }), 'price_missing');
  }
});

test('first matrix eligibility follows changes to platform rates and enabled scanner output pricing', () => {
  const { store, read, listing, patch, edit } = setup();
  const item = compatibleLegacyDocuments(store);
  const version = read().version;
  assert.equal(listing('documents').editable, true);
  store.settings.expressRates = { bwMinor: 350, colourMinor: 500 };
  assert.equal(listing('documents').editable, false);
  assert.throws(() => patch({ expectedVersion: version, services: { plans: false } }), { code: 'paper_prices_stale' });
  store.settings.expressRates.bwMinor = 300;
  patch({ scanners: [{ supplierServiceId: 'documents', enabled: true, maxScanWidthMm: 297, scanFeesMinor: { a4: 500 } }] });
  assert.equal(listing('documents').editable, false);
  assert.throws(() => edit('documents', { a4: { bw: 600 } }), { code: 'paper_listing_read_only' });
  assert.equal(item.expressPricing, undefined);
});

test('Long checkout and option rates stay distinct when an incompatible first A4 edit is refused', () => {
  const { store, edit, listing } = setup();
  const item = legacyPaperListing(store, 'documents');
  const file = { ...legacyPlanRequest.files[0], fileId: document.fileId, paper: 'long' };
  const rates = () => [false, true].map(preview => {
    const body = { ...request(file), [PAPER_PREVIEW]: preview, acceptFirst: false, supplierId: 'supplier' };
    createExpressDraft(store, actors.client, body, id, at);
    return store.cartLines.at(-1).expressPrint.rateMinor;
  });
  const options = structuredClone(store.catalogOptions);
  assert.deepEqual(rates(), [300, 500]);
  assert.equal(listing('documents').editable, false);
  assert.throws(() => edit('documents', { a4: { bw: 600 } }), { code: 'paper_listing_read_only' });
  assert.equal(item.expressPricing, undefined);
  assert.equal(item.reviewStatus, 'approved');
  assert.deepEqual(store.catalogOptions, options);
  assert.deepEqual(rates(), [300, 500]);
});

test('plan copies and Express honor fitted and actual-size layouts on the same approved output', async () => {
  const { store, patch, call, map } = setup();
  const item = store.catalogItems.find(row => row.supplierServiceId === 'plans');
  const scan = { originalSize: 'a1', printPaper: 'a1', location, sheets: 1, supplierId: 'supplier' };
  const shops = extra => call('/scan-copy/shops', { ...scan, ...extra });
  patch({ scanners: [{ supplierServiceId: 'plans', enabled: true, maxScanWidthMm: 610, scanFeesMinor: { a1: 1500 } }] });
  item.printLayouts = ['actual_size_centered'];
  hidden(await shops({ trueScale: false }), 'true_scale');
  hidden(await shops({ layout: 'fit_to_paper' }), 'true_scale');
  hidden(await shops({ layout: 'actual_size_original_position' }), 'true_scale');
  assert.equal((await shops({})).shops.length, 1);
  hidden(map({ ...plan, paper: 'a1' }), 'price_missing');
  assert.equal(map({ ...plan, paper: 'a1', layout: 'actual_size_centered' }).shops.length, 1);
  item.printLayouts = ['fit_to_paper'];
  hidden(await shops({}), 'true_scale');
  assert.equal((await shops({ trueScale: false })).shops.length, 1);
  await call('/scan-copy/orders', { ...scan, trueScale: false }, 'fitted');
  const order = store.orders[0];
  assert.equal(order.scanCopy.trueScale, false);
  assert.equal(canPrintPaperOrder(store, order, 'supplier', at), true);
  item.printLayouts = ['actual_size_original_position'];
  assert.equal(canPrintPaperOrder(store, order, 'supplier', at), false);
  assert.equal((await shops({ trueScale: true })).shops.length, 1);
  item.printLayouts = [];
  assert.equal((await shops({ trueScale: false })).shops.length, 1);
});

test('approved regular listings count toward setup without enabling Express or inventing a width', () => {
  const { store, read, patch } = setup();
  const plans = legacyPaperListing(store, 'plans');
  const docs = legacyPaperListing(store, 'documents');
  plans.express = docs.express = false;
  delete plans.expressPricing;
  const before = read();
  assert.deepEqual(before.services, { documents: true, plans: true, scanCopy: false });
  assert.equal(before.needsPrinterWidth, true);
  assert.equal(before.printerWidthInches, null);
  assert.deepEqual(paperPrices(store, 'supplier', false).services, before.services);
  assert.deepEqual(store.paperPreferences, {});
  plans.active = false;
  assert.equal(read().services.plans, false);
  plans.active = true;
  plans.reviewStatus = 'pending';
  assert.equal(read().services.plans, false);
  plans.approvedSnapshot = listingSnapshot(store, plans);
  assert.equal(read().services.plans, true, 'the previously approved revision remains visible');
  delete plans.approvedSnapshot;
  plans.reviewStatus = 'approved';
  plans.suspendReason = 'Unavailable';
  assert.equal(read().services.plans, false);
  delete plans.suspendReason;
  docs.quoteRequestId = 'private';
  assert.equal(read().services.documents, false);
  delete docs.quoteRequestId;
  const line = store.supplierServices.find(row => row.id === plans.supplierServiceId);
  line.state = 'paused';
  assert.equal(read().services.plans, false);
  line.state = 'live';
  const off = patch({ services: { documents: false, plans: false } });
  assert.equal(off.needsPrinterWidth, false);
  assert.equal(off.services.plans, false);
  assert.equal(off.services.documents, false);
  const on = patch({ services: { plans: true }, printerWidthInches: 36 });
  assert.equal(on.needsPrinterWidth, false);
  assert.equal(on.services.plans, true);
  assert.equal(plans.express, false);
  assert.equal(plans.expressPricing, undefined);
});
