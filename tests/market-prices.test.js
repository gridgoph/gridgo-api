import test from 'node:test';
import assert from 'node:assert/strict';
import { actors, id } from './fixtures/reschedule.js';
import {
  paperFixture, at, args, document, request, location, legacyPaperListing,
  signupPaperListings, splitLegacyColours, preparePaperFile,
} from './fixtures/paper-prices.js';
import { PAPER_PREVIEW } from '../src/paper-eligibility.js';
import { hasOwnPaperPrices } from '../src/shop-setup.js';
import { routeSupplierCatalog } from '../src/catalog-routes.js';
import { startListingReview } from '../src/catalog-review-state.js';
import { marketSummary } from '../src/market-prices.js';
import { marketPatch } from '../src/market-admin.js';
import { paperPrices, updatePaperPrices } from '../src/paper-prices.js';
import {
  quotedExpressPrinters,
  createExpressDraft,
  checkoutBasket,
  expressConfirmation,
  checkedArtworkRequest,
} from '../src/order-match-routes.js';
import { staffExpressProjection } from '../src/shop-staff-order.js';
import { createExpressSnapshot, declineExpress, publicExpress, startExpressAcceptance } from '../src/express-orders.js';
import { canPrintPaperOrder, directoryRestriction } from '../src/paper-express.js';
import { expressPrinterOrder } from '../src/express-printers.js';
import { commitExpressAcceptance, draftBody, routeAcceptFirst } from '../src/express-accept-first.js';
import { acceptShopKnock, knockFacts, knockPricing } from '../src/express-knocks.js';
import { printerMap } from '../src/one-order-map.js';
import { prepareJob, shopQuotes } from '../src/order-flow-catalog.js';
import { routeOrderFlow } from '../src/order-flow.js';

const a3 = {
  fileId: 'pages',
  copies: 1,
  paper: 'a3',
  sides: 'one',
  colour: 'bw',
  layout: 'fit_to_paper',
  acceptedWarnings: [],
};
function setup() {
  const store = paperFixture();
  const item = store.catalogItems.find((row) => row.supplierServiceId === 'documents');
  const prefs = (store.paperPreferences.supplier = {
    services: { documents: true },
    sizes: { documents: { a3: true, a4: true, long: true } },
  });
  const policy = {
    enabled: true,
    version: 1,
    shops: new Set(['supplier']),
    rates: { a4: { bw: 500, light: 1000, full: 1000 }, a3: { bw: 2000, light: 4500, full: 4500 } },
  };
  store.marketPolicies = [policy];
  store[PAPER_PREVIEW] = true;
  const map = (file = a3, extras = {}) =>
    quotedExpressPrinters(store, actors.client, { ...request(file), ...extras }, at, { forMap: true }).shops;
  const draft = (file = a3) =>
    createExpressDraft(store, actors.client, { ...request(file), supplierId: 'supplier' }, id, at).body;
  const send = (d, options) =>
    checkoutBasket(
      store,
      actors.client,
      store.carts.find((c) => c.id === d.cartId),
      { looksRight: true, expressConfirmation: d.confirmation },
      id,
      at,
      checkedArtworkRequest(store.cartLines),
      options,
    ).order;
  return { store, item, prefs, policy, map, draft, send };
}

test('approved signup defaults use published market terms on the map, draft, send and acceptance', () => {
  const { store, map, draft, send, policy } = setup();
  const items = signupPaperListings(store);
  assert.equal(hasOwnPaperPrices({ ...store, catalogItems: items }), false);
  const file = { ...a3, paper: 'a4', catalogItemId: items[0].id };
  const [card] = map(file);
  assert.equal(card.quote.printingMinor, 1500);
  assert.equal(card.priceSource, 'market');
  assert.equal(card.cheapestEligible, false);
  assert.equal(marketSummary(store, 'supplier', at).marketCount, 3);
  assert.deepEqual(paperPrices(store, 'supplier', true).market.rows.a4.bw, { priceMinor: 500, priceSource: 'market' });
  const d = draft(file);
  assert.equal(d.quote.totalMinor, card.price.totalMinor);
  assert.equal(d.printPreview[0].priceSource, 'market');
  assert.equal(d.printPreview[0].rateMinor, undefined);
  const knock = knockPricing(store, actors.client, store.carts[0], store.cartLines, 'supplier', at);
  assert.equal(knock.listPriceMinor, 1500);
  assert.equal(knock.pricingSnapshot[0].priceSource, 'market');
  policy.rates.a4.bw = 600;
  assert.throws(() => send(d), { code: 'express_preview_required' });
  policy.rates.a4.bw = 500;
  const order = send(d);
  assert.equal(order.expressOrder.priceSource, 'market');
  assert.equal(order.totalMinor, card.price.totalMinor);
  assert.equal(store.orderLineItems[0].expressPrint.rateMinor, 500);
  policy.shops.clear();
  commitExpressAcceptance(store, store.orders[0], { at, id, actorId: 'supplier' });
  assert.equal(store.orders[0].supplierSubtotalMinor, 1500);
  assert.equal(items[0].basePriceMinor, 300);
});

test('signup price origin follows approved bases, selected options and historical settings only in market preview', () => {
  const { store, map, policy, prefs } = setup();
  const [bw] = signupPaperListings(store);
  const file = { ...a3, paper: 'a4' };
  store[PAPER_PREVIEW] = false;
  assert.equal(map(file)[0].quote.printingMinor, 900);
  store[PAPER_PREVIEW] = true;
  policy.shops.clear();
  assert.equal(map(file)[0].quote.printingMinor, 900);
  policy.shops.add('supplier');
  prefs.marketEnabled = false;
  assert.equal(map(file)[0].priceSource, 'shop');
  prefs.marketEnabled = true;
  delete policy.rates.a4;
  assert.equal(map(file).length, 0);
  assert.equal(directoryRestriction(store, 'supplier', 'documents', 'a4', at), 'price_missing');
  policy.rates.a4 = { bw: 500 };
  store.auditLog.push({ action: 'settings.operational_update', at, before: { expressRates: store.settings.expressRates } });
  store.settings.expressRates = { bwMinor: 400, colourMinor: 700 };
  assert.equal(map(file)[0].quote.printingMinor, 1500);
  bw.shopBasePriceSet = true;
  assert.equal(map(file)[0].quote.printingMinor, 900);
  delete bw.shopBasePriceSet;
  const duplex = store.catalogOptions.find(o => o.label === 'Back-to-back');
  duplex.priceModifierMinor = 100;
  assert.equal(map({ ...file, sides: 'two' })[0].quote.printingMinor, 1200);
  assert.equal(map(file)[0].priceSource, 'market');
  startListingReview(store, bw);
  bw.basePriceMinor = 850;
  assert.equal(map(file)[0].quote.printingMinor, 1500);
  bw.approvedSnapshot = null;
  bw.reviewStatus = 'approved';
  assert.equal(map(file)[0].quote.printingMinor, 2550);
});

test('an approved separate legacy price beats a named signup default and the market summary agrees', () => {
  const { store, map } = setup();
  const [bw] = signupPaperListings(store);
  const other = legacyPaperListing(store, 'documents');
  Object.assign(other, { active: true, basePriceMinor: 725 });
  store.catalogItems = [...store.catalogItems.filter(row => row !== other), other];
  const [card] = map({ ...a3, paper: 'a4', catalogItemId: bw.id });
  assert.equal(card.quote.printingMinor, 2175);
  assert.equal(card.priceSource, 'shop');
  assert.deepEqual(marketSummary(store, 'supplier', at).rows.a4.bw, { priceMinor: 725, priceSource: 'shop' });
});

test('mixed signup files use only compatible approved variants and preserve each shop-set tier', () => {
  for (const saved of ['neither', 'bw', 'colour']) {
    const { store, map, draft, send } = setup();
    const [bw, colour] = signupPaperListings(store);
    if (saved === 'bw') bw.basePriceMinor = 400;
    if (saved === 'colour') colour.basePriceMinor = 800;
    const expected = saved === 'bw' ? 2400 : saved === 'colour' ? 2100 : 2500;
    assert.equal(map(document)[0].quote.printingMinor, expected);
    const d = draft(document);
    assert.deepEqual(d.printPreview[0].pagePricing.pages.map(p => p.priceSource), [
      saved === 'bw' ? 'shop' : 'market', ...Array(2).fill(saved === 'colour' ? 'shop' : 'market'),
    ]);
    bw.active = false;
    assert.equal(map(document).length, 0);
    assert.throws(() => send(d), { code: 'paper_unavailable' });
    bw.active = true;
    send(d);
    assert.equal(store.orders[0].supplierSubtotalMinor, expected);
    bw.active = false;
    assert.equal(canPrintPaperOrder(store, store.orders[0], 'supplier', at), false);
  }
});

function replaceColourListing(store, original) {
  original.active = false;
  const later = legacyPaperListing(store, 'documents');
  Object.assign(later, { active: true, supplierServiceId: original.supplierServiceId, basePriceMinor: 800, createdAt: at });
  const group = store.catalogOptionGroups.find(g => g.catalogItemId === later.id && g.name === 'Colour');
  for (const option of store.catalogOptions.filter(o => o.optionGroupId === group.id)) {
    option.active = option.label === 'Colour';
    option.priceModifierMinor = 0;
  }
  return later;
}

test('a later approved colour listing can pair with the original B&W signup variant', () => {
  const { store, map, draft, send } = setup();
  const [bw, original] = signupPaperListings(store);
  const later = replaceColourListing(store, original);
  const [card] = map(document);
  assert.equal(card?.quote.printingMinor, 2100);
  assert.equal(card.priceSource, 'mixed');
  assert.equal(card.cheapestEligible, false);
  const d = draft(document);
  assert.equal(d.quote.totalMinor, card.price.totalMinor);
  assert.deepEqual(d.printPreview[0].pagePricing.pages.map(p => p.priceSource), ['market', 'shop', 'shop']);
  later.supplierServiceId = 'documents';
  assert.equal(map(document).length, 0);
  later.supplierServiceId = bw.supplierServiceId;
  bw.reviewStatus = 'pending';
  assert.equal(map(document).length, 0);
  assert.throws(() => send(d), { code: 'paper_unavailable' });
  bw.reviewStatus = 'approved';
  send(d);
  assert.equal(store.orders[0].supplierSubtotalMinor, 2100);
});

test('changing the colour listing after send preserves the mixed signup terms at acceptance', () => {
  const { store, draft, send } = setup();
  const [, colour] = signupPaperListings(store);
  send(draft(document));
  const [order] = store.orders;
  const terms = structuredClone(order.expressOrder.printSettings);
  replaceColourListing(store, colour);
  commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
  assert.deepEqual(order.expressOrder.printSettings, terms);
  assert.equal(order.supplierSubtotalMinor, 2500);
});

test('rerouting finds the later colour listing and signup B&W at the new shop', () => {
  const { store, send } = setup();
  const [, colour] = signupPaperListings(store);
  replaceColourListing(store, colour);
  addPricierReplacement(store);
  store.catalogItems.find(row => row.id === 'item_replacement').expressPricing.a4 = { bw: 800, light: 800, full: 800 };
  send(createExpressDraft(store, actors.client, { ...request(document), supplierId: 'replacement' }, id, at).body);
  const [first] = store.orders;
  declineExpress(store, first, { at, id, actorId: 'replacement', reason: 'Busy' });
  assert.equal(first.expressOrder.reroute.status, 'moved');
  const second = store.orders.find(o => o.id === first.expressOrder.reroute.nextOrderId);
  assert.equal(second.supplierId, 'supplier');
  assert.equal(second.supplierSubtotalMinor, 2100);
  assert.equal(first.supplierSubtotalMinor, 2400);
});

async function catalogRequest(store, method, path, user, body) {
  const result = await routeSupplierCatalog({ store, user, req: { method, headers: {} },
    url: new URL(path, 'http://test'), readBody: async () => body, id, now: () => at });
  assert.equal(result.status, 200);
}

async function approveListing(store, item) {
  assert.equal(item.reviewStatus, 'pending');
  await catalogRequest(store, 'POST', '/ops/catalog-reviews/' + item.id + '/decision', actors.ops,
    { expectedVersion: item.version, status: 'approved', photosUnbranded: true });
  assert.equal(item.reviewStatus, 'approved');
}

async function saveSignupColourOption(store, item, patch, pending) {
  const group = store.catalogOptionGroups.find(g => g.catalogItemId === item.id && g.name === 'Colour');
  const option = store.catalogOptions.find(o => o.optionGroupId === group.id);
  await catalogRequest(store, 'PATCH', `/me/catalog-option-groups/${group.id}/options/${option.id}`, actors.supplier,
    { expectedVersion: group.version, ...patch });
  assert.equal(item.reviewStatus, 'pending');
  pending?.();
  await approveListing(store, item);
}

function waitingKnock(store) {
  const cart = store.carts[0];
  const { listPriceMinor, pricingSnapshot } = knockPricing(store, actors.client, cart, store.cartLines, 'supplier', at);
  const row = {
    id: 'knock', client_id: cart.clientId, supplier_id: 'supplier', cart_id: cart.id, status: 'waiting',
    created_at: at, expires_at: '2026-10-05T03:05:00.000Z', facts: knockFacts(cart, store.cartLines),
    list_price_minor: listPriceMinor, pricing_snapshot: pricingSnapshot,
  };
  if (pricingSnapshot[0].priceSource) {
    row.facts.priceSource = new Set(pricingSnapshot.map(s => s.priceSource)).size === 1
      ? pricingSnapshot[0].priceSource : 'mixed';
    row.facts.items.forEach((item, i) => { item.priceSource = pricingSnapshot[i].priceSource; });
  }
  const database = { async query(sql, params) {
    if (sql.includes('FOR UPDATE')) return { rows: [row] };
    assert.match(sql, /UPDATE express_knocks/);
    return { rows: [{ ...row, status: 'accepted', answered_at: params[1], order_id: params[3] }] };
  } };
  const accept = () => acceptShopKnock(database, {
    id: row.id, user: actors.supplier, at, createId: id, loadAcceptStore: async () => store, save: async () => {},
  });
  return { row, accept };
}

async function mixedSignupKnock({ removeSurcharge = true } = {}) {
  const { store, draft, map, prefs } = setup();
  const [bw, colour] = signupPaperListings(store);
  await saveSignupColourOption(store, colour, { priceModifierMinor: 300 });
  draft(document);
  const { row, accept } = waitingKnock(store);
  assert.equal(row.list_price_minor, 2100);
  if (removeSurcharge) await saveSignupColourOption(store, colour, { priceModifierMinor: 0 });
  assert.equal(map(document)[0].quote.printingMinor, removeSurcharge ? 2500 : 2100);
  return { store, bw, colour, prefs, row, accept };
}

const clearTier = (store, item, tier) => editTier(store, item, tier, null);

async function editTier(store, item, tier, amount) {
  updatePaperPrices(store, 'supplier', true, {
    expectedVersion: paperPrices(store, 'supplier', true).version,
    listings: [{ itemId: item.id, expressPricing: { a4: { [tier]: amount } } }],
  }, args);
  await approveListing(store, item);
}

// Exercise the same edit before either Knock decision and after a direct send.
async function savedJob(context, files, stage, edit) {
  const { store, send } = context;
  const draft = createExpressDraft(store, actors.client, { ...request(files[0]), supplierId: 'supplier', files }, id, at).body;
  const knock = stage === 'direct' ? null : waitingKnock(store);
  if (!knock) send(draft);
  else if (stage === 'confirmation') await knock.accept();
  await edit();
  if (stage === 'knock') await knock.accept();
  const [order] = store.orders;
  const terms = structuredClone(order.expressOrder.printSettings);
  commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
  assert.equal(order.shopAcceptance.status, 'accepted');
  assert.equal(order.totalMinor, draft.quote.totalMinor);
  assert.equal(order.supplierPlatformPayoutMinor, draft.quote.printingMinor);
  assert.deepEqual(order.expressOrder.printSettings, terms);
  return order;
}

function borrowedLight() {
  const context = sparseStockListings('80 gsm', '80 gsm');
  context.primary.expressPricing = { a4: { full: 1500 } };
  context.sibling.expressPricing = { a4: { light: 800, full: 1700 } };
  return context;
}

for (const stage of ['direct', 'knock', 'confirmation']) {
  test(`a cleared sibling Light rate keeps the saved mixed page charges at ${stage}`, async () => {
    const context = borrowedLight();
    const { store, sibling, map } = context;
    const order = await savedJob(context, [document], stage, async () => {
      await clearTier(store, sibling, 'light');
      assert.equal(map(document)[0].quote.printingMinor, 3000);
    });
    assert.equal(order.supplierSubtotalMinor, 2800);
    const [print] = order.expressOrder.printSettings;
    assert.deepEqual(print.marketResolved, { borrowedTiers: ['light'] });
    assert.deepEqual(print.pagePricing.pages.map(p => [p.priceSource, p.priceMinor]),
      [['market', 500], ['shop', 800], ['shop', 1500]]);
  });

  test(`a cleared shop-only file keeps its rate alongside a market file at ${stage}`, async () => {
    const context = setup();
    const { store, item, map } = context;
    const files = [{ ...a3, paper: 'a4' }, a3];
    const order = await savedJob(context, files, stage, async () => {
      await clearTier(store, item, 'bw');
      assert.equal(map(a3, { files })[0].quote.printingMinor, 7500);
    });
    assert.equal(order.supplierSubtotalMinor, 6900);
    assert.deepEqual(order.expressOrder.printSettings.map(p => [p.priceSource, p.rateMinor]),
      [['shop', 300], ['market', 2000]]);
  });
}

test('a saved shop-only Knock keeps a cleared sibling price without market consent', async () => {
  const { store, draft, primary, sibling, map } = borrowedLight();
  store.paperPreferences.supplier.marketEnabled = false;
  primary.expressPricing.a4.bw = 300;
  draft(document);
  const { row, accept } = waitingKnock(store);
  assert.equal(row.pricing_snapshot[0].priceSource, 'shop');
  assert.deepEqual(row.pricing_snapshot[0].marketResolved, { borrowedTiers: ['light'] });
  await clearTier(store, sibling, 'light');
  assert.equal(map(document).length, 0);
  sibling.active = false;
  await assert.rejects(accept(), { status: 409, code: 'express_listing_unavailable' });
  assert.equal(store.orders.length, 0);
  sibling.active = true;
  await accept();
  const [order] = store.orders;
  commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
  assert.equal(order.supplierSubtotalMinor, 2600);
  assert.equal(order.expressOrder.printSettings[0].priceSource, 'shop');
});

test('saved rates cannot authorize a stale draft or a new recipient with a missing rate', async () => {
  for (const borrowed of [true, false]) {
    const { store, draft, send, sibling, item } = borrowed ? borrowedLight() : setup();
    const file = borrowed ? document : { ...a3, paper: 'a4' };
    const stale = draft(file);
    send(draft(file));
    const [order] = store.orders;
    const reroute = { ...order, supplierId: 'other' };
    assert.equal(canPrintPaperOrder(store, reroute, 'supplier', at), true);
    await clearTier(store, borrowed ? sibling : item, borrowed ? 'light' : 'bw');
    assert.throws(() => send(stale), { code: borrowed ? 'express_preview_required' : 'paper_unavailable' });
    assert.equal(canPrintPaperOrder(store, order, 'supplier', at), true);
    assert.equal(canPrintPaperOrder(store, reroute, 'supplier', at), false);
  }
});

test('a single-listing order can move to matching approved sibling prices without changing its terms', () => {
  const { store, primary, sibling, stock, addStock, prefs, send, map } = sparseStockListings('80 gsm', '80 gsm');
  prefs.marketEnabled = false;
  assert.equal(map(document)[0].quote.printingMinor, 2300);
  addPricierReplacement(store);
  const original = store.catalogItems.find(row => row.id === 'item_replacement');
  original.expressPricing.a4 = { bw: 300, light: 800, full: 1500 };
  addStock(original, '80 gsm');
  send(createExpressDraft(store, actors.client, { ...request(document), supplierId: 'replacement' }, id, at).body);
  const [order] = store.orders;
  const terms = structuredClone(order.expressOrder.printSettings);
  assert.equal(terms[0].priceSource, 'shop');
  assert.equal(terms[0].marketResolved, undefined);
  assert.equal(terms[0].paperStock, '80 gsm');
  const eligible = () => canPrintPaperOrder(store, order, 'supplier', at);
  assert.equal(eligible(), true);
  stock.label = '60 gsm';
  assert.equal(eligible(), false);
  stock.label = '80 gsm';
  stock.active = false;
  assert.equal(eligible(), false);
  stock.active = true;
  sibling.reviewStatus = 'pending';
  assert.equal(eligible(), false);
  sibling.reviewStatus = 'approved';
  delete primary.expressPricing.a4.light;
  prefs.marketEnabled = true;
  assert.equal(eligible(), false);
  primary.expressPricing.a4.light = 950;
  assert.equal(eligible(), true);
  assert.deepEqual(order.expressOrder.printSettings, terms);
  assert.equal(order.supplierSubtotalMinor, 2600);
  assert.equal(order.supplierPlatformPayoutMinor, 2600);
});

test('a new recipient can still pair ordinary legacy colour and B&W options without a market policy', () => {
  const { store, draft, send } = setup();
  send(draft(document));
  const [order] = store.orders;
  const { sibling } = splitLegacyColours(store);
  delete store.marketPolicies;
  const eligible = () => canPrintPaperOrder(store, { ...order, supplierId: 'other' }, 'supplier', at);
  assert.equal(eligible(), true);
  sibling.basePriceMinor = 0;
  assert.equal(eligible(), false);
});

test('every shop tier needs a live approved price at a new recipient, including non-borrowed Light', async () => {
  const { store, primary, sibling, draft, send, map } = sparseStockListings('80 gsm', '80 gsm');
  store.paperPreferences.supplier.marketEnabled = false;
  send(draft(document));
  const [order] = store.orders;
  const print = order.expressOrder.printSettings[0];
  assert.equal(print.priceSource, 'shop');
  assert.deepEqual(print.marketResolved, { borrowedTiers: ['bw'] });
  const recipient = () => canPrintPaperOrder(store, { ...order, supplierId: 'other' }, 'supplier', at);
  assert.equal(recipient(), true);
  await clearTier(store, primary, 'light');
  assert.equal(map(document).length, 0);
  assert.equal(recipient(), false);
  store.paperPreferences.supplier.marketEnabled = true;
  assert.equal(map(document)[0].priceSource, 'mixed');
  assert.equal(recipient(), false);
  store.paperPreferences.supplier.marketEnabled = false;
  sibling.expressPricing.a4.light = 950;
  assert.equal(recipient(), true);
  delete primary.expressPricing.a4.full;
  assert.equal(recipient(), false);
  commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
  assert.equal(order.supplierSubtotalMinor, 2300);
  // A different shop can cover all three tiers without borrowing or opting in.
  primary.expressPricing.a4 = { bw: 400, light: 950, full: 1200 };
  sibling.active = false;
  assert.equal(recipient(), true);
});

test('a new shop needs prices for the shop pages of mixed work even when market rates are available', async () => {
  const { store, item, policy, draft, send } = setup();
  await clearTier(store, item, 'light');
  send(draft(document));
  const [order] = store.orders;
  const terms = structuredClone(order.expressOrder.printSettings);
  addPricierReplacement(store);
  store.paperPreferences.replacement = { services: { documents: true }, sizes: { documents: { a4: true } } };
  policy.shops.add('replacement');
  const prices = store.catalogItems.find(row => row.id === 'item_replacement').expressPricing.a4;
  const eligible = () => canPrintPaperOrder(store, order, 'replacement', at);
  assert.equal(eligible(), false);
  prices.full = 1900;
  assert.equal(eligible(), true);
  delete policy.rates.a4.light;
  assert.equal(eligible(), false);
  prices.light = 850;
  assert.equal(eligible(), true);
  assert.equal(canPrintPaperOrder(store, order, 'supplier', at), true);
  assert.deepEqual(order.expressOrder.printSettings, terms);
});

test('an approved positive shop rate change invalidates only unsent previews using that tier', async () => {
  for (const file of [document, { ...a3, paper: 'a4' }]) {
    const { store, item, draft, send, map } = setup();
    const stale = draft(file);
    const knock = waitingKnock(store);
    await editTier(store, item, file === document ? 'light' : 'bw', 900);
    assert.equal(map(file)[0].quote.printingMinor, 2700);
    assert.throws(() => send(stale), { status: 409, code: 'express_preview_required' });
    assert.equal(store.orders.length, 0);
    await knock.accept();
    const [order] = store.orders;
    commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
    assert.equal(order.supplierSubtotalMinor, stale.quote.printingMinor);
  }
});

test('checkout compares only applied tiers and leaves released drafts on their original terms', async () => {
  for (const preview of [true, false]) {
    const { store, item, draft, send } = setup();
    store[PAPER_PREVIEW] = preview;
    const d = draft({ ...a3, paper: 'a4' });
    await editTier(store, item, preview ? 'light' : 'bw', 900);
    send(d);
    assert.equal(store.orders[0].supplierSubtotalMinor, 900);
  }
});

test('pay-at-checkout requires a refreshed preview even if two rate changes cancel out', () => {
  const { store, item, send } = setup();
  const makeDraft = () => createExpressDraft(store, actors.client,
    { ...request(document), supplierId: 'supplier', acceptFirst: false }, id, at).body;
  const stale = makeDraft();
  Object.assign(item.expressPricing.a4, { bw: 400, light: 700 });
  assert.throws(() => send(stale), { status: 409, code: 'express_preview_required' });
  const fresh = makeDraft();
  assert.equal(fresh.quote.printingMinor, stale.quote.printingMinor);
  store.files.push({ fileId: 'proof', objectKey: 'client/test.jpg', ownerId: 'client', purpose: 'payment_proof', state: 'ready', references: [] });
  checkoutBasket(store, actors.client, store.carts.find(c => c.id === fresh.cartId), {
    looksRight: true, expressConfirmation: fresh.confirmation,
    payment: { method: 'qr_manual', reference: 'test-payment', proofFileId: 'proof' },
  }, id, at, checkedArtworkRequest(store.cartLines));
  assert.deepEqual(store.orders[0].expressOrder.printSettings[0].pagePricing.pages.map(page => page.priceMinor),
    [400, 700, 1500]);
});

test('a negotiated document rate must match the agreement on each page', () => {
  const { store, draft, send } = setup();
  const d = draft(document);
  const print = store.cartLines[0].expressPrint;
  print.rateMinor = 700;
  print.pagePricing.subtotalMinor = 2100;
  for (const page of print.pagePricing.pages) page.priceMinor = 700;
  d.confirmation = expressConfirmation(store.carts[0], store.cartLines);
  assert.throws(() => send(d, { agreement: { unitMinor: 750 } }), { code: 'express_preview_required' });
  send(d, { agreement: { unitMinor: 700 } });
  assert.equal(store.orders[0].supplierSubtotalMinor, 2100);
});

test('a changed legacy B&W sibling or colour option invalidates a mixed shop draft', () => {
  const { store, draft, send } = setup();
  const { item, sibling } = splitLegacyColours(store);
  const stale = draft(document);
  for (const listing of [sibling, item]) {
    listing.basePriceMinor += 100;
    assert.throws(() => send(stale), { status: 409, code: 'express_preview_required' });
    assert.equal(store.orders.length, 0);
    listing.basePriceMinor -= 100;
  }
  send(stale);
  assert.equal(store.orders[0].supplierSubtotalMinor, 2500);
});

test('a changed signup multiplier invalidates a shop draft and a generated base cannot qualify a new shop', async () => {
  const { store, draft, send } = setup();
  const [bw] = signupPaperListings(store);
  const file = { ...a3, paper: 'a4' };
  await saveSignupColourOption(store, bw, { priceMultiplierBps: 20000 });
  const d = draft(file);
  assert.equal(d.quote.printingMinor, 1800);
  await saveSignupColourOption(store, bw, { priceMultiplierBps: 30000 });
  assert.throws(() => send(d), { status: 409, code: 'express_preview_required' });
  send(draft(file));
  const [order] = store.orders;
  const eligible = () => canPrintPaperOrder(store, { ...order, supplierId: 'other' }, 'supplier', at);
  assert.equal(eligible(), true);
  await saveSignupColourOption(store, bw, { priceMultiplierBps: 10000 });
  assert.equal(eligible(), false);
  commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
  assert.equal(order.supplierSubtotalMinor, 2700);
});

test('an unpriced sibling still needs matching stock, layout, service, equipment and approval', async () => {
  const { store, draft, send, sibling, stock } = borrowedLight();
  send(draft(document));
  const [order] = store.orders;
  await clearTier(store, sibling, 'light');
  const service = store.supplierServices.find(s => s.id === sibling.supplierServiceId);
  for (const [target, key, value] of [
    [stock, 'label', '60 gsm'], [sibling, 'printLayouts', ['actual_size_centered']],
    [sibling, 'supplierServiceId', 'other'], [sibling, 'reviewStatus', 'pending'], [sibling, 'active', false],
    [service, 'documentCapabilities', { papers: ['a4'], colours: ['bw'], duplex: true }],
    [store.paperPreferences.supplier.sizes.documents, 'a4', false],
  ]) {
    const before = target[key];
    target[key] = value;
    assert.throws(() => commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' }),
      { code: 'paper_unavailable' }, key);
    assert.equal(order.shopAcceptance.status, 'pending');
    target[key] = before;
  }
  commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
  assert.equal(order.supplierSubtotalMinor, 2800);
});

test('a shop-only measured file keeps saved prices without enabling fresh work or overriding a disabled size', async () => {
  const { store, draft, send, item, map } = setup();
  store.paperPreferences.supplier.marketEnabled = false;
  send(draft(document));
  const [order] = store.orders;
  await clearTier(store, item, 'full');
  assert.equal(map(document).length, 0);
  store.paperPreferences.supplier.sizes.documents.a4 = false;
  assert.throws(() => commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' }), { code: 'paper_unavailable' });
  store.paperPreferences.supplier.sizes.documents.a4 = true;
  commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
  assert.equal(order.supplierSubtotalMinor, 2600);
});

test('an ordinary legacy colour listing keeps its separate B&W option after a price change', async () => {
  for (const stage of ['direct', 'knock', 'confirmation']) {
    const context = setup();
    const { store, map } = context;
    const { sibling } = splitLegacyColours(store);
    delete store.marketPolicies;
    const order = await savedJob(context, [document], stage, () => {
      sibling.basePriceMinor = 0;
      assert.equal(map(document).length, 0);
    });
    const [print] = order.expressOrder.printSettings;
    assert.equal(print.priceSource, 'shop');
    assert.equal(print.marketResolved, undefined);
    assert.equal(order.supplierSubtotalMinor, 2500);
    sibling.active = false;
    assert.equal(canPrintPaperOrder(store, order, 'supplier', at), false);
  }
});

test('an ordinary legacy B&W sibling still needs its A3 option for a mixed A3 order', () => {
  const { store, draft, send } = setup();
  const { item, sibling } = splitLegacyColours(store);
  delete store.marketPolicies;
  const file = { ...document, fileId: 'a3-mixed', paper: 'a3' };
  preparePaperFile(store, [file], [0, 1000, 6000]);
  const size = store.catalogOptionGroups.find(g => g.catalogItemId === item.id && g.name === 'Size');
  const option = store.catalogOptions.find(o => o.optionGroupId === size.id && o.label === 'A4');
  option.label = 'A3';
  const group = { ...size, id: id('cog'), catalogItemId: sibling.id };
  store.catalogOptionGroups.push(group);
  store.catalogOptions.push({ ...option, id: id('cop'), optionGroupId: group.id });
  send(draft(file));
  const [order] = store.orders;
  assert.equal(canPrintPaperOrder(store, order, 'supplier', at), true);
  store.catalogOptionGroups = store.catalogOptionGroups.filter(g => g.id !== group.id);
  assert.equal(canPrintPaperOrder(store, order, 'supplier', at), false);
  // A complete replacement matrix alone cannot supply a missing A3 control.
  addPricierReplacement(store);
  const other = store.catalogItems.find(row => row.id === 'item_replacement');
  other.expressPricing.a3 = { bw: 300, light: 800, full: 1500 };
  assert.equal(canPrintPaperOrder(store, order, 'replacement', at), false);
  store.catalogOptionGroups.push({ ...group, catalogItemId: other.id });
  assert.equal(canPrintPaperOrder(store, order, 'replacement', at), true);
});

for (const tier of ['bw', 'full']) {
  test(`mixed Knock keeps the approved page prices after clearing the shop's ${tier} rate`, async () => {
    const { store, item, map, draft } = setup();
    await clearTier(store, item, 'light');
    const original = draft(document);
    const { row, accept } = waitingKnock(store);
    assert.equal(row.list_price_minor, 2800);
    await clearTier(store, item, tier);
    assert.equal(map(document)[0].quote.printingMinor, tier === 'bw' ? 3000 : 2300);
    if (tier === 'full') delete store.marketPolicies;
    const policies = store.marketPolicies;
    const saved = structuredClone(row.pricing_snapshot[0]);
    await accept();
    assert.equal(store.marketPolicies, policies);
    const [order] = store.orders;
    const print = store.orderLineItems[0].expressPrint;
    assert.equal(print.priceSource, 'mixed');
    assert.equal(print.rateMinor, 1500);
    assert.deepEqual(print.pagePricing, saved.pagePricing);
    assert.deepEqual(print.pagePricing.pages.map(p => [p.priceSource, p.priceMinor]),
      [['shop', 300], ['market', 1000], ['shop', 1500]]);
    assert.equal(order.totalMinor, original.quote.totalMinor);
    assert.equal(order.serviceFeeMinor, original.quote.gridgoFeeMinor);
    assert.equal(order.supplierSubtotalMinor, 2800);
    commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
    assert.equal(order.supplierSubtotalMinor, 2800);
    assert.equal(order.supplierPlatformPayoutMinor, 2800);
    assert.equal(order.payoutPlanVersion, 4);
    assert.deepEqual(order.payoutMilestones.map(m => [m.code, m.amountMinor]), [['delivered', 2800]]);
    assert.equal(item.expressPricing.a4[tier], undefined);
  });
}

test('shop-only Knocks keep measured and whole-file prices after a box is cleared without market consent', async () => {
  for (const [file, total] of [[document, 2600], [{ ...a3, paper: 'a4', colour: 'colour' }, 4500]]) {
    const { store, item, draft, map } = setup();
    store.paperPreferences.supplier.marketEnabled = false;
    draft(file);
    const { row, accept } = waitingKnock(store);
    assert.equal(row.list_price_minor, total);
    await clearTier(store, item, 'full');
    assert.equal(map(file).length, 0);
    await accept();
    const [order] = store.orders;
    commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
    assert.equal(order.supplierSubtotalMinor, total);
    assert.equal(order.expressOrder.printSettings[0].priceSource, 'shop');
  }
});

test('a saved price cannot replace a removed table box, equipment or explicit paper choice', async () => {
  for (const change of ['box', 'equipment', 'service', 'size', 'layout']) {
    const { store, item, draft } = setup();
    await clearTier(store, item, 'light');
    draft(document);
    const { accept } = waitingKnock(store);
    await clearTier(store, item, 'bw');
    const service = store.addProductsServices.find(s => s.id === item.templateData.addProductsServiceId);
    if (change === 'box') service.table = { ...service.table, rows: service.table.rows.filter(r => r.key !== 'bw') };
    if (change === 'equipment') store.supplierServices.find(s => s.id === 'documents').documentCapabilities =
      { papers: ['a4'], colours: ['colour'], duplex: true };
    if (change === 'service') delete store.paperPreferences.supplier.services.documents;
    if (change === 'size') delete store.paperPreferences.supplier.sizes.documents.a4;
    if (change === 'layout') item.printLayouts = ['actual_size_centered'];
    await assert.rejects(accept(), { status: 409, code: 'express_listing_unavailable' }, change);
    assert.equal(store.orders.length, 0);
  }
});

test('a Knock borrowing an approved shop tier still needs the same stock on a live sibling', async () => {
  const { store, draft, stock, sibling } = sparseStockListings('80 gsm', '80 gsm');
  draft(document);
  const { row, accept } = waitingKnock(store);
  assert.deepEqual(row.pricing_snapshot[0].marketResolved, { borrowedTiers: ['bw'] });
  stock.label = '60 gsm';
  await assert.rejects(accept(), { status: 409, code: 'express_listing_unavailable' });
  stock.label = '80 gsm';
  sibling.active = false;
  await assert.rejects(accept(), { status: 409, code: 'express_listing_unavailable' });
  sibling.active = true;
  sibling.expressPricing.a4.bw = 700;
  await accept();
  assert.equal(store.orders[0].supplierSubtotalMinor, 2300);
});

test('a multi-file Knock preserves distinct option prices for the same paper and tier', async () => {
  const { store } = setup();
  const [, colour] = signupPaperListings(store);
  await saveSignupColourOption(store, colour, { priceMultiplierBps: 20000 });
  const duplex = store.catalogOptions.find(o => o.label === 'Back-to-back' &&
    store.catalogOptionGroups.some(g => g.id === o.optionGroupId && g.catalogItemId === colour.id));
  duplex.priceModifierMinor = 100;
  createExpressDraft(store, actors.client, { ...request(document), supplierId: 'supplier',
    files: [document, { ...document, sides: 'two', copies: 2 }] }, id, at);
  const { row, accept } = waitingKnock(store);
  assert.deepEqual(row.pricing_snapshot.map(s => s.rateMinor), [1000, 1200]);
  await saveSignupColourOption(store, colour, { priceMultiplierBps: 10000 });
  store.paperPreferences.supplier.marketEnabled = false;
  delete store.marketPolicies;
  await accept();
  const [order] = store.orders;
  assert.deepEqual(order.expressOrder.printSettings.map(p => p.pagePricing), row.pricing_snapshot.map(s => s.pagePricing));
  commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
  assert.equal(order.supplierSubtotalMinor, 8300);
});

test('unmeasured market and released legacy Knocks retain their saved per-page terms', async () => {
  for (const trial of [true, false]) {
    const { store, draft } = setup();
    store[PAPER_PREVIEW] = trial;
    const item = legacyPaperListing(store, 'documents');
    if (trial) item.expressPricing = { a4: { light: 800 } };
    draft({ ...a3, paper: 'a4', copies: 2 });
    const { row, accept } = waitingKnock(store);
    const [snap] = row.pricing_snapshot;
    assert.equal(snap.priceSource, trial ? 'market' : undefined);
    assert.equal(snap.pagePricing, undefined);
    item.basePriceMinor += 100;
    delete store.marketPolicies;
    await accept();
    const [order] = store.orders;
    assert.equal(order.supplierSubtotalMinor, 6 * snap.rateMinor);
    assert.equal(store.orderLineItems[0].expressPrint.priceSource, snap.priceSource);
    commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
  }
});

test('released prepared Knocks preserve untagged prices and reject a malformed tier', async () => {
  const { store, item, draft } = setup();
  store[PAPER_PREVIEW] = false;
  draft(document);
  const { row, accept } = waitingKnock(store);
  const [snap] = row.pricing_snapshot;
  assert.equal(snap.priceSource, undefined);
  snap.pagePricing.pages[0].tier = 'unknown';
  await assert.rejects(accept(), { status: 409, code: 'knock_price_changed' });
  snap.pagePricing.pages[0].tier = 'bw';
  // The total stays the same, but both page rates changed.
  item.expressPricing.a4.full -= 500;
  item.expressPricing.a4.bw += 500;
  await accept();
  assert.deepEqual(store.orderLineItems[0].expressPrint.pagePricing, snap.pagePricing);
  assert.equal(store.orders[0].supplierSubtotalMinor, 2600);
});

test('invalid Knock pricing refuses before creating a draft or order, even with the same total', async () => {
  for (const corrupt of [
    row => { row.pricing_snapshot = [null]; },
    row => { row.pricing_snapshot = []; },
    row => { row.pricing_snapshot = null; },
    (_, snap) => { snap.priceSource = 'shop'; },
    (_, snap) => { delete snap.priceSource; },
    (_, snap) => { snap.rateMinor = Number.MAX_SAFE_INTEGER + 1; },
    (_, snap) => { snap.paperStock = {}; },
    (_, snap) => { snap.paper = 'a3'; },
    (_, snap) => { snap.colour = 'bw'; },
    (_, snap) => { snap.rateMinor += 1; },
    (_, snap) => { snap.marketResolved = { borrowedTiers: ['unknown'] }; },
    (_, snap) => { delete snap.pagePricing; },
    (_, snap) => { snap.pagePricing.pages = {}; },
    (_, snap) => { snap.pagePricing.pages[1] = null; },
    (_, snap) => { snap.pagePricing.pages[1].tier = 'unknown'; },
    (_, snap) => { snap.pagePricing.pages[0].tier = 'unknown'; },
    (_, snap) => { snap.pagePricing.pages[1].priceMinor = 0; },
    (_, snap) => { snap.pagePricing.pages[1].tier = 'bw'; },
    (_, snap) => { snap.pagePricing.pages[1].priceSource = 'mixed'; },
    (_, snap) => { snap.pagePricing.pages[1].priceMinor = '800'; },
    (_, snap) => { snap.pagePricing.pages.reverse(); },
    (_, snap) => { snap.pagePricing.counts.full++; },
    (_, snap) => { snap.pagePricing.subtotalMinor++; },
  ]) {
    const { store, row, accept } = await mixedSignupKnock();
    corrupt(row, row.pricing_snapshot[0]);
    await assert.rejects(accept(), { status: 409, code: 'knock_price_changed' }, String(corrupt));
    assert.equal(store.orders.length, 0);
    assert.equal(store.carts.length, 1);
    assert.equal(store.carts[0].state, 'draft');
  }
});

test('a mixed Knock keeps its saved page prices with or without an approved surcharge removal', async () => {
  for (const removeSurcharge of [false, true]) {
    const { store, row, accept } = await mixedSignupKnock({ removeSurcharge });
    const result = await accept();
    assert.equal(result.knock.status, 'accepted');
    const print = store.orderLineItems[0].expressPrint;
    assert.equal(print.priceSource, 'mixed');
    assert.deepEqual(print.pagePricing, row.pricing_snapshot[0].pagePricing);
    assert.deepEqual(print.pagePricing.pages.map(p => [p.priceSource, p.priceMinor]),
      [['market', 500], ['shop', 800], ['shop', 800]]);
    assert.equal(store.orders[0].supplierSubtotalMinor, 2100);
    commitExpressAcceptance(store, store.orders[0], { at, id, actorId: 'supplier' });
    assert.equal(store.orders[0].supplierSubtotalMinor, 2100);
  }
});

test('saved Knock prices still require a live job, approved shop and both printable variants', async () => {
  for (const [change, code] of [
    [({ bw }) => { bw.active = false; }, 'express_listing_unavailable'],
    [({ colour }) => { colour.active = false; }, 'express_listing_unavailable'],
    [({ store, bw }) => {
      store.supplierServices.find(s => s.id === bw.supplierServiceId).documentCapabilities.colours = ['colour'];
    }, 'express_listing_unavailable'],
    [({ prefs }) => { prefs.sizes.documents.a4 = false; }, 'paper_unavailable'],
    [({ store }) => { store.users.find(u => u.id === 'supplier').accountStatus = 'suspended'; }, 'supplier_not_approved'],
    [({ store }) => { store.files.find(f => f.fileId === 'pages').ownerId = 'other'; }, 'knock_unavailable'],
    [({ row }) => { row.list_price_minor += 100; }, 'knock_price_changed'],
    [({ row }) => { row.expires_at = at; }, 'knock_expired'],
    [({ row }) => { row.status = 'withdrawn'; }, 'knock_withdrawn'],
  ]) {
    const fixture = await mixedSignupKnock();
    change(fixture);
    await assert.rejects(fixture.accept(), { code });
    assert.equal(fixture.store.orders.length, 0);
  }
});

test('an approved signup multiplier prices selected pages once and the market summary agrees', async () => {
  const { store, map, draft, send, policy } = setup();
  const [bw] = signupPaperListings(store);
  const file = { ...a3, paper: 'a4' };
  await saveSignupColourOption(store, bw, { priceMultiplierBps: 20000 },
    () => assert.equal(map(file)[0].quote.printingMinor, 1500));
  const [card] = map(file);
  assert.equal(card.quote.printingMinor, 1800);
  assert.equal(card.priceSource, 'shop');
  assert.deepEqual(marketSummary(store, 'supplier', at).rows.a4.bw, { priceMinor: 600, priceSource: 'shop' });
  assert.equal(map(document)[0].quote.printingMinor, 2600);
  const duplex = store.catalogOptions.find(o => o.label === 'Back-to-back');
  duplex.priceModifierMinor = 100;
  assert.equal(map({ ...file, sides: 'two' })[0].quote.printingMinor, 2400);
  assert.equal(map({ ...document, sides: 'two' })[0].quote.printingMinor, 2800);
  store[PAPER_PREVIEW] = false;
  assert.equal(map(file)[0].quote.printingMinor, 900);
  store[PAPER_PREVIEW] = true;
  policy.shops.clear();
  assert.equal(map(file)[0].quote.printingMinor, 900);
  policy.shops.add('supplier');
  const d = draft(file);
  assert.equal(d.quote.totalMinor, card.price.totalMinor);
  send(d);
  assert.equal(store.orders[0].supplierSubtotalMinor, 1800);
  assert.equal(store.orderLineItems[0].expressPrint.rateMinor, 600);
});

test('the market setting alone prices nothing until the shop switches on that paper', () => {
  const { store, prefs, map } = setup();
  const a4 = { ...a3, paper: 'a4' };
  signupPaperListings(store);
  const source = file => map(file)[0]?.priceSource;
  // Enabled market prices, with no paper saved or only the other one.
  for (const documents of [undefined, {}, { a4: false }, { a3: true }]) {
    Object.assign(prefs, { marketEnabled: true, services: { documents: true }, sizes: { documents } });
    assert.notEqual(source(a4), 'market', JSON.stringify(documents));
    assert.equal(marketSummary(store, 'supplier', at).rows.a4?.bw?.priceSource === 'market', false);
  }
  prefs.sizes = { documents: { a4: true } };
  assert.equal(source(a4), 'market');
  assert.equal(marketSummary(store, 'supplier', at).rows.a3, undefined);
});

test('a file with pages at different rates shows its amount and no average page price', () => {
  const { store, item, map, draft } = setup();
  // PHP 5 and PHP 10.01: the average, 7.51 twice, is not a price anybody set.
  item.expressPricing.a4 = { bw: 500, light: 1001, full: 1001 };
  const file = { ...document, fileId: 'two_pages', copies: 2 };
  preparePaperFile(store, [file], [0, 1000]);
  const lineOf = quote => { const [{ pages, copies, unitPriceMinor, amountMinor }] = quote.printingLines; return [pages, copies, unitPriceMinor, amountMinor]; };
  assert.deepEqual(lineOf(map(file)[0].quote), [2, 2, null, 3002]);
  const { quote } = draft(file);
  assert.deepEqual(lineOf(quote), [2, 2, null, 3002]);
  assert.equal(quote.printingMinor, 3002);
  // Pages at one rate keep it, whichever tiers they use.
  item.expressPricing.a4 = { bw: 1001, light: 1001, full: 1001 };
  assert.deepEqual(lineOf(map(file)[0].quote), [2, 2, 1001, 4004]);
  // Without a price source the field is as released.
  store[PAPER_PREVIEW] = false;
  const released = map(file, { paperPreview: false })[0].quote.printingLines[0];
  assert.equal('priceSource' in released, false);
  assert.equal(released.unitPriceMinor, 1001);
});

test('market-only size needs explicit paper, enrollment, equipment, listing and service', () => {
  const { store, prefs, policy, map, item } = setup();
  const before = structuredClone(item);
  assert.equal(map()[0].quote.printingMinor, 6000);
  assert.equal(map({ ...a3, colour: 'colour' })[0].quote.printingMinor, 13500);
  assert.deepEqual(item, before);
  assert.equal(map({ ...a3, paper: 'long' }).length, 0);
  delete prefs.services.documents;
  assert.equal(map().length, 0);
  prefs.services.documents = true;
  delete prefs.sizes.documents.a3;
  assert.equal(map().length, 0);
  prefs.sizes.documents.a3 = true;
  prefs.marketEnabled = false;
  assert.equal(map().length, 0);
  prefs.marketEnabled = true;
  policy.enabled = false;
  assert.equal(map().length, 0);
  assert.equal(map(document)[0].priceSource, 'shop');
  policy.enabled = true;
  policy.shops.clear();
  assert.equal(map().length, 0);
  policy.shops.add('supplier');
  store[PAPER_PREVIEW] = false;
  assert.equal(map(a3, { paperPreview: true, marketEnabled: true }).length, 0);
  store[PAPER_PREVIEW] = true;
  const line = store.supplierServices.find((s) => s.id === 'documents');
  line.documentCapabilities = { papers: ['a4'], colours: ['bw'], duplex: false };
  assert.equal(map().length, 0);
  line.documentCapabilities.papers.push('a3');
  assert.equal(map({ ...a3, colour: 'colour' }).length, 0);
  assert.equal(map({ ...a3, sides: 'two' }).length, 0);
  assert.equal(map().length, 1);
  item.active = false;
  assert.equal(map().length, 0);
  item.active = true;
  item.reviewStatus = 'pending';
  assert.equal(map().length, 0);
  item.reviewStatus = 'approved';
  line.state = 'suspended';
  assert.equal(map().length, 0);
});

test('an approved unpriced document listing works and a real legacy option always wins', () => {
  const { store, item, map, draft, send } = setup();
  const group = item.templateData.groupId;
  store.catalogOptionGroups = store.catalogOptionGroups.filter((g) => g.id !== group);
  store.catalogOptions = store.catalogOptions.filter((o) => o.optionGroupId !== group);
  delete item.expressPricing;
  item.templateData = { expressAskPrice: 'documents' };
  item.basePriceMinor = 0;
  assert.equal(map(document)[0].priceSource, 'market');
  assert.equal(map(document)[0].quote.printingMinor, 2500);
  assert.equal(map(a3)[0].quote.printingMinor, 6000);
  const d = draft(document);
  assert.equal(send(d).expressOrder.priceSource, 'market');
  item.basePriceMinor = 735;
  assert.equal(map(document)[0].quote.printingMinor, 2205);
  assert.equal(map(document)[0].priceSource, 'shop');
  assert.equal(marketSummary(store, 'supplier', at).marketCount, 3);
  assert.equal(marketSummary(store, 'supplier', at).rows.a4.bw.priceMinor, 735);
});

test('mixed measured pages, fee, source, confirmation, Knock and order audit agree', () => {
  const { store, item, map, policy, draft, send } = setup();
  delete item.expressPricing.a4.light;
  const card = map(document)[0];
  assert.equal(card.quote.printingMinor, 2800);
  assert.equal(card.priceSource, 'mixed');
  assert.equal(card.quote.printingLines[0].priceSource, 'mixed');
  assert.equal(card.canDiscussPrice, true);
  assert.equal(card.cheapestEligible, false);
  const d = draft(document);
  assert.equal(d.quote.totalMinor, card.price.totalMinor);
  assert.equal(d.quote.priceSource, 'mixed');
  const pages = d.printPreview[0].pagePricing.pages;
  assert.deepEqual(
    pages.map((p) => p.priceSource),
    ['shop', 'market', 'shop'],
  );
  assert.ok(pages.every((p) => !('priceMinor' in p)));
  assert.ok(!('rateMinor' in d.printPreview[0]));
  const knock = knockPricing(store, actors.client, store.carts[0], store.cartLines, 'supplier', at);
  assert.equal(knock.listPriceMinor, 2800);
  assert.equal(knock.pricingSnapshot[0].priceSource, 'mixed');
  policy.rates.a4.light = 1200;
  assert.throws(() => send(d), { code: 'express_preview_required' });
  policy.rates.a4.light = 1000;
  const order = send(d);
  assert.equal(order.totalMinor, d.quote.totalMinor);
  assert.equal(order.expressOrder.priceSource, 'mixed');
  const saved = store.orders[0];
  const staff = staffExpressProjection(publicExpress(saved, actors.supplier));
  assert.equal(staff.priceSource, 'mixed');
  assert.equal(staff.printSettings[0].priceSource, 'mixed');
  assert.deepEqual(
    staff.printSettings[0].pageMix.pages.map((p) => p.priceSource),
    ['shop', 'market', 'shop'],
  );
  assert.ok(!/priceMinor|rateMinor/.test(JSON.stringify(staff)));
  assert.equal(saved.supplierSubtotalMinor, 2800);
  assert.equal(saved.serviceFeeMinor, d.quote.gridgoFeeMinor);
  assert.deepEqual(
    publicExpress(saved, actors.supplier).printSettings[0].pagePricing.pages.map((p) => p.priceMinor),
    [300, 1000, 1500],
  );
  assert.equal(store.orderLineItems[0].expressPrint.priceSource, 'mixed');
  assert.equal(
    store.auditLog.find((r) => r.action === 'order_match.checkout').detail.printTerms[0].priceSource,
    'mixed',
  );
  delete store[PAPER_PREVIEW];
  assert.equal(quotedExpressPrinters(store, actors.client, draftBody(saved), at).shops[0].priceSource, 'mixed');
  policy.enabled = false;
  const service = store.addProductsServices.find((row) => row.id === item.templateData.addProductsServiceId);
  const table = service.table;
  service.table = { ...table, rows: table.rows.filter((row) => row.key !== 'light') };
  assert.equal(canPrintPaperOrder(store, saved, 'supplier', at), false);
  service.table = table;
  commitExpressAcceptance(store, saved, { at, id, actorId: 'supplier' });
  assert.equal(saved.totalMinor, d.quote.totalMinor);
  assert.equal(saved.supplierSubtotalMinor, 2800);
});

test('shop choice, counts and own edits never alter the market table', () => {
  const { store, item, policy } = setup();
  store.marketExisting = new Set(['supplier']);
  const read = () => paperPrices(store, 'supplier', true);
  assert.deepEqual(read().market.rows.a3.bw, { priceMinor: 2000, priceSource: 'market' });
  assert.equal(read().market.rows.a4.light.priceSource, 'shop');
  assert.equal(read().market.needsChoice, true);
  assert.equal(read().market.marketCount, 3);
  assert.equal(paperPrices(store, 'supplier', false).market, undefined);
  const patch = (marketEnabled) =>
    updatePaperPrices(store, 'supplier', true, { expectedVersion: read().version, marketEnabled }, args);
  assert.equal(patch(false).market.marketCount, 0);
  assert.equal(read().market.needsChoice, false);
  assert.equal(patch(true).market.marketCount, 3);
  assert.throws(() => patch('yes'), { code: 'invalid_paper_prices' });
  item.expressPricing.a3 = { bw: 200, light: 755, full: 900 };
  assert.equal(read().market.marketCount, 0);
  assert.equal(policy.rates.a3.light, 4500);
});

test('price hints follow actual discussion mode and market prices cannot win cheapest', () => {
  const { store, map } = setup();
  const market = map()[0],
    own = map(document)[0];
  assert.equal(own.cheapestEligible, true);
  assert.equal(market.cheapestEligible, false);
  assert.equal(market.canDiscussPrice, true);
  market.price.totalMinor = 1;
  assert.ok(expressPrinterOrder(store, location, 'cheapest')(market, own) > 0);
  assert.equal(map(a3, { acceptFirst: false })[0].canDiscussPrice, false);
  assert.equal(map(a3, { paymentMethod: 'cash' })[0].canDiscussPrice, false);
  assert.equal(map(a3, { groupId: 'group' })[0].canDiscussPrice, false);
  store.settings.fixedPriceExpress = { enabled: true };
  assert.equal(map()[0].canDiscussPrice, false);
  const job = prepareJob(
    store,
    actors.client,
    {
      serviceId: 'ap_document_printing',
      quantity: 1,
      fileIds: ['pages'],
      specs: { box: 'bw.a3', sides: 'one', layout: 'fit_to_paper' },
    },
    at,
    true,
  );
  const result = printerMap(store, job, { mode: 'now', origin: location }, id).body;
  assert.equal(result.shops[0].priceSource, 'market');
  assert.equal(result.shops[0].canDiscussPrice, false);
  assert.equal(result.shops[0].cheapestEligible, false);
  assert.ok(!result.pick.reasons.includes('Lowest printing total'));
  assert.equal(shopQuotes(store, job, location, id)[0].priceSource, 'market');
});

test('sparse policy edits reject stale, invalid, extra keys and preserve independent tiers', () => {
  const { policy } = setup();
  const edit = (patch) => marketPatch(policy, { expectedVersion: 1, reason: 'Test policy', ...patch });
  for (const patch of [
    {},
    { enabled: 1 },
    { reason: ' ', enabled: true },
    { rates: [] },
    { rates: { plans: { bw: 200 } } },
    { rates: { a4: { colour: 100 } } },
    { rates: { a3: { bw: 0 } } },
    { rates: { a4: { bw: 125 } } },
    { rates: { a4: { light: '500' } } },
    { reviewData: true, enabled: false },
  ])
    assert.throws(() => edit(patch), { code: 'invalid_market_prices' });
  assert.throws(() => edit({ expectedVersion: 2, enabled: false }), { code: 'market_prices_stale' });
  const updated = edit({ rates: { a4: { bw: null, full: 1200 } } });
  assert.deepEqual(updated.rates.a4, { light: 1000, full: 1200 });
  assert.equal(updated.version, 2);
  assert.equal(policy.rates.a4.bw, 500);
});

test('a frozen A3 market job needs a supported table box or a compatible legacy size', () => {
  const { store, item, policy, draft, send } = setup();
  send(draft());
  const order = store.orders[0];
  const terms = structuredClone(order.expressOrder.printSettings);
  policy.enabled = false;
  const accept = () => commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
  const service = store.addProductsServices.find((row) => row.id === item.templateData.addProductsServiceId);
  service.table = { ...service.table, columns: service.table.columns.filter((col) => col.key !== 'a3') };
  assert.throws(accept, { code: 'paper_unavailable' });
  legacyPaperListing(store, 'documents');
  assert.throws(accept, { code: 'paper_unavailable' });
  assert.equal(order.shopAcceptance.status, 'pending');
  store.catalogOptions.find((option) => option.label === 'A4').label = 'A3';
  accept();
  assert.equal(order.shopAcceptance.status, 'accepted');
  assert.deepEqual(order.expressOrder.printSettings, terms);
  assert.equal(order.supplierSubtotalMinor, 6000);
});

test('frozen market work still requires the selected stock and duplex option', () => {
  const { store, draft, send } = setup();
  const item = legacyPaperListing(store, 'documents');
  item.expressPricing = { a4: { light: 800 } };
  function addOption(name, label) {
    const group = { id: id('cog'), name, catalogItemId: item.id, kind: 'spec', required: true };
    const option = { id: id('cop'), label, optionGroupId: group.id, active: true, priceModifierMinor: 0 };
    store.catalogOptionGroups.push(group);
    store.catalogOptions.push(option);
    return option;
  }
  const stock = addOption('Paper stock', '80gsm bond');
  const sides = addOption('Sides', 'Two sides');
  send(draft({ ...a3, paper: 'a4', sides: 'two' }));
  const order = store.orders[0];
  const print = order.expressOrder.printSettings[0];
  assert.equal(print.priceSource, 'market');
  assert.equal(print.paperStock, '80gsm bond');
  const supported = () => canPrintPaperOrder(store, order, 'supplier', at);
  assert.equal(supported(), true);
  stock.label = '60gsm bond';
  assert.equal(supported(), false);
  stock.label = '80gsm bond';
  sides.label = 'One side';
  assert.equal(supported(), false);
  sides.label = 'Two sides';
  assert.equal(supported(), true);
});

function sparseStockListings(primaryStock, siblingStock) {
  const context = setup();
  const { store } = context;
  const primary = legacyPaperListing(store, 'documents');
  primary.expressPricing = { a4: { light: 700, full: 1200 } };
  const sibling = {
    ...primary, id: id('sci'), templateData: { expressAskPrice: true }, expressPricing: { a4: { bw: 400 } },
  };
  store.catalogItems.push(sibling);
  function stock(item, label) {
    if (!label) return null;
    const group = { id: id('cog'), name: 'Paper stock', catalogItemId: item.id, kind: 'spec', required: true };
    const option = { id: id('cop'), label, optionGroupId: group.id, active: true, priceModifierMinor: 0 };
    store.catalogOptionGroups.push(group);
    store.catalogOptions.push(option);
    return option;
  }
  stock(primary, primaryStock);
  return { ...context, primary, sibling, stock: stock(sibling, siblingStock), addStock: stock };
}

test('mixed quotes resolve the primary stock before borrowing, including absent stock on either listing', () => {
  for (const [primary, other] of [['80 gsm', '60 gsm'], ['80 gsm', null], [null, '60 gsm']]) {
    const { store, map, draft, send, policy } = sparseStockListings(primary, other);
    const card = map(document)[0];
    assert.equal(card.priceSource, 'mixed');
    assert.equal(card.cheapestEligible, false);
    assert.equal(card.quote.printingMinor, 2400);
    const d = draft(document);
    assert.equal(d.quote.printingMinor, card.quote.printingMinor);
    assert.equal(d.printPreview[0].paperStock, primary);
    assert.deepEqual(d.printPreview[0].pagePricing.pages.map((page) => page.priceSource), ['market', 'shop', 'shop']);
    const knock = knockPricing(store, actors.client, store.carts[0], store.cartLines, 'supplier', at);
    assert.equal(knock.listPriceMinor, 2400);
    assert.equal(knock.pricingSnapshot[0].paperStock ?? null, primary);
    send(d);
    const order = store.orders[0];
    assert.equal(order.supplierSubtotalMinor, 2400);
    assert.equal(draftBody(order).files[0].paperStock ?? null, primary);
    policy.shops.clear();
    commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
    assert.equal(order.totalMinor, d.quote.totalMinor);
  }
});

test('compatible shop tiers price a mixed file without market rates or consent', () => {
  for (const mode of ['opt-out', 'switch-off', 'unenrolled', 'no-policy', 'no-rate', 'inferred']) {
    const { store, prefs, policy, map, draft, send, stock, sibling } = sparseStockListings('80 gsm', '80 gsm');
    if (mode === 'opt-out') prefs.marketEnabled = false;
    if (mode === 'switch-off') policy.enabled = false;
    if (mode === 'unenrolled') policy.shops.clear();
    if (mode === 'no-policy') delete store.marketPolicies;
    if (mode === 'no-rate') delete policy.rates.a4;
    if (mode === 'inferred') store.paperPreferences = {};

    // No market fallback may fill a gap or bridge a stock mismatch.
    stock.label = '60 gsm';
    assert.equal(map(document).length, 0, mode);
    stock.label = '80 gsm';
    sibling.active = false;
    assert.equal(map(document).length, 0, mode);
    sibling.active = true;

    const [card] = map(document);
    assert.equal(card.priceSource, 'shop', mode);
    assert.equal(card.cheapestEligible, true, mode);
    assert.equal(card.quote.printingMinor, 2300, mode);
    const d = draft(document);
    assert.deepEqual(d.printPreview[0].pagePricing.pages.map(page => page.priceSource), ['shop', 'shop', 'shop']);
    send(d);
    const [order] = store.orders;
    const settings = structuredClone(order.expressOrder.printSettings);
    store.paperPreferences.supplier = { services: { documents: false } };
    assert.equal(canPrintPaperOrder(store, order, 'supplier', at), false, mode);
    store.paperPreferences.supplier = { sizes: { documents: { a4: false } } };
    assert.equal(canPrintPaperOrder(store, order, 'supplier', at), false, mode);
    store.paperPreferences.supplier = {};
    sibling.expressPricing.a4.bw = 900;
    commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
    assert.deepEqual(order.expressOrder.printSettings, settings);
    assert.equal(order.supplierSubtotalMinor, 2300, mode);
  }
});

test('compatible sparse tiers recheck stock at send and acceptance and keep their agreed charges', () => {
  const { store, map, draft, send, sibling, stock, policy } = sparseStockListings('80 gsm', '80 gsm');
  const card = map(document)[0];
  assert.equal(card.priceSource, 'shop');
  assert.equal(card.quote.printingMinor, 2300);
  const d = draft(document);
  assert.equal(d.printPreview[0].marketResolved, undefined);
  stock.label = '60 gsm';
  assert.throws(() => send(d), { code: 'express_preview_required' });
  stock.label = '80 gsm';
  send(d);
  const order = store.orders[0];
  const terms = structuredClone(order.expressOrder.printSettings);
  const accept = () => commitExpressAcceptance(store, order, { at, id, actorId: 'supplier' });
  stock.label = '60 gsm';
  assert.throws(accept, { code: 'paper_unavailable' });
  stock.label = '80 gsm';
  sibling.active = false;
  assert.throws(accept, { code: 'paper_unavailable' });
  sibling.active = true;
  sibling.expressPricing.a4.bw = 900;
  policy.enabled = false;
  accept();
  assert.deepEqual(order.expressOrder.printSettings, terms);
  assert.equal(order.supplierSubtotalMinor, 2300);
  assert.equal(order.totalMinor, d.quote.totalMinor);
});

test('review and hidden shops do not contribute to trial map prices or exclusion counts', () => {
  const { store, prefs } = setup();
  const read = () => quotedExpressPrinters(
    store, actors.client, { ...request(a3), includeUnavailable: true }, at, { forMap: true },
  );
  const owner = store.users.find((row) => row.id === 'supplier');
  const profile = store.supplierProfiles.find((row) => row.userId === 'supplier');
  for (const review of [false, true]) {
    owner.reviewData = review;
    profile.mapVisibility = { clients: review, shops: true, riders: true };
    for (const enabled of [true, false]) {
      prefs.services.documents = enabled;
      const reply = read();
      assert.deepEqual(reply.shops, []);
      assert.deepEqual(reply.paperHidden, []);
    }
  }
});

function addPricierReplacement(store) {
  Object.assign(store.catalogItems.find((row) => row.id === 'item_replacement'), {
    subcategoryCode: 'document_printing', express: true, pricingUnit: 'per_page',
    printLayouts: ['fit_to_paper'], expressPricing: { a4: { bw: 800 } },
  });
  store.supplierServices.find((row) => row.id === 'service_replacement').categoryCode = 'document_publication';
}

test('a pricier replacement and its checkout use the saved limit even after preview withdrawal', async () => {
  for (const preview of [true, false]) {
    const { store, policy, draft, send } = setup();
    store.settings.fixedPriceExpress = { enabled: true };
    const service = store.addProductsServices.find(s => s.id === 'ap_document_printing');
    service.bigOrderLimit = { quantity: 3, unit: 'pages' };
    const services = [{ ...service, bigOrderLimit: { quantity: 6, unit: 'pages' } }];
    send(draft({ ...a3, paper: 'a4' }), preview ? { policy: { services } } : {});
    const [order] = store.orders;
    if (preview) assert.equal(order.bigOrderDecision.isBigOrder, false);
    addPricierReplacement(store);
    store.paperPreferences.replacement = { services: { documents: true }, sizes: { documents: { a4: true } } };
    policy.shops.add('replacement');
    store[PAPER_PREVIEW] = false;
    declineExpress(store, order, { at, id, actorId: 'supplier', reason: 'Busy' });
    const { status, candidate } = order.expressOrder.reroute;
    assert.equal(status, 'price_check');
    assert.equal(candidate.supplierId, 'replacement');
    assert.equal(candidate.canDiscussPrice, !preview);
    const reply = await routeAcceptFirst({ req: { method: 'POST' }, store, user: actors.client, id, now: () => at,
      url: new URL('http://test/orders/' + order.id + '/express/reroute'),
      readBody: async () => ({ action: 'accept', expectedTotalMinor: candidate.totalMinor }) });
    const next = store.orders.find(o => o.id === reply.body.orderId);
    assert.deepEqual(next.bigOrderDecision, order.bigOrderDecision);
    assert.equal(next.expressOrder.priceMode, preview ? 'fixed' : 'discussion');
  }
});

test('market timeout routing requires live recipient consent while the assigned shop keeps its terms', () => {
  for (const mode of [
    'inferred', 'service-only', 'size-only', 'explicit', 'opt-out', 'revoked', 'policy-off',
    'review', 'express-off', 'shop', 'released',
  ]) {
    const { store, item, policy } = setup();
    const trial = mode !== 'released';
    store[PAPER_PREVIEW] = trial;
    if (trial && mode !== 'shop') delete item.expressPricing.a4.bw;
    const body = { ...request({ ...a3, paper: 'a4' }), acceptFirst: false, supplierId: 'supplier' };
    const { cartId } = createExpressDraft(store, actors.client, body, id, at).body;
    const cart = store.carts.find((row) => row.id === cartId);
    const lines = store.cartLines.filter((line) => line.cartId === cartId);
    const order = {
      id: id('order'), clientId: 'client', supplierId: 'supplier', orderType: 'express',
      state: 'supplier_assigned', fulfillmentMode: 'pickup', pickup: location, timeline: [],
      expressOrder: createExpressSnapshot(cart, lines, at),
    };
    store.orders.push(order);
    startExpressAcceptance(order, at);
    const terms = structuredClone(order.expressOrder.printSettings);
    assert.equal(terms[0].priceSource, !trial ? undefined : mode === 'shop' ? 'shop' : 'market');
    assert.equal(order.expressOrder.acceptFlow, undefined);
    // The replacement has its own approved rate. Only an explicit paper
    // choice authorizes it to take an already market-priced assignment.
    addPricierReplacement(store);
    const explicit = ['explicit', 'opt-out', 'revoked', 'policy-off', 'review', 'express-off'].includes(mode);
    store.paperPreferences.replacement = {
      services: explicit || mode === 'service-only' ? { documents: true } : {},
      sizes: explicit || mode === 'size-only' ? { documents: { a4: true } } : {},
      marketEnabled: mode !== 'opt-out',
    };
    policy.shops.add('replacement');
    if (mode === 'revoked') policy.shops.delete('replacement');
    if (mode === 'review') store.users.find((u) => u.id === 'replacement').reviewData = true;
    if (mode === 'express-off') store.supplierProfiles.find((p) => p.userId === 'replacement').expressEnabled = false;
    store[PAPER_PREVIEW] = !trial;
    policy.enabled = mode !== 'policy-off';
    // Existing assignments survive both withdrawal and opting out, even
    // when the market rate has since changed.
    policy.rates.a4.bw = 1200;
    policy.shops.delete('supplier');
    store.paperPreferences.supplier.marketEnabled = false;
    assert.equal(canPrintPaperOrder(store, order, 'supplier', at), true, mode);
    const eligible = ['explicit', 'shop', 'released'].includes(mode);
    assert.equal(canPrintPaperOrder(store, order, 'replacement', at), eligible, mode);
    declineExpress(store, order, { at: order.shopAcceptance.deadlineAt, id, kind: 'timed_out' });
    assert.equal(order.supplierId, eligible ? 'replacement' : 'supplier', mode);
    assert.equal(order.state, eligible ? 'supplier_assigned' : 'cancelled', mode);
    assert.deepEqual(order.expressOrder.printSettings, terms);
    if (mode === 'explicit') {
      policy.shops.delete('replacement');
      store.paperPreferences.replacement.marketEnabled = false;
      assert.equal(canPrintPaperOrder(store, order, 'replacement', at), true);
    }
  }
});

test('negotiated unit prices on market, mixed and borrowed-sibling documents honor agreedUnitMinor and keep consent and option checks', async () => {
  for (const mode of ['market', 'mixed', 'borrowed']) {
    const base = mode === 'borrowed' ? sparseStockListings('80 gsm', '80 gsm') : setup();
    const { store, item, draft, send, policy } = base;
    if (mode === 'market') {
      await clearTier(store, item, 'light');
      await clearTier(store, item, 'full');
    } else if (mode === 'mixed') {
      await clearTier(store, item, 'light');
    }
    const file = mode === 'market' ? { ...a3, paper: 'a4', colour: 'colour' } : document;
    const d = draft(file);
    const cart = store.carts.find(c => c.id === d.cartId);
    const line = store.cartLines.find(l => l.cartId === d.cartId);
    assert.equal(line.expressPrint.priceSource, mode === 'borrowed' ? 'shop' : mode, mode);
    if (mode === 'borrowed') assert.ok(line.expressPrint.marketResolved, mode);

    const agreedUnitMinor = 700;
    line.expressPrint.rateMinor = agreedUnitMinor;
    if (line.expressPrint.pagePricing) {
      line.expressPrint.pagePricing = {
        ...line.expressPrint.pagePricing,
        subtotalMinor: agreedUnitMinor * line.expressPrint.pagePricing.pages.length,
        pages: line.expressPrint.pagePricing.pages.map(page => ({ ...page, priceMinor: agreedUnitMinor })),
      };
    }
    const confirmation = expressConfirmation(cart, [line]);

    // Without an agreed unit price, a negotiated rate differing from live rates is rejected.
    assert.throws(() => send({ ...d, confirmation }), { code: 'express_preview_required' }, mode);
    // A mismatched agreement unit price is also rejected.
    assert.throws(() => send({ ...d, confirmation }, { agreement: { unitMinor: agreedUnitMinor + 100 } }),
      { code: 'express_preview_required' }, mode);

    // Consent, paper switch and option checks still block checkout even with a matching agreement.
    if (mode !== 'borrowed') {
      delete store.paperPreferences.supplier.sizes.documents.a4;
      assert.throws(() => send({ ...d, confirmation }, { agreement: { unitMinor: agreedUnitMinor } }),
        { code: 'paper_unavailable' }, mode);
      store.paperPreferences.supplier.sizes.documents.a4 = true;
      policy.rates.a4.full = 1200;
      policy.rates.a4.light = 1200;
    } else {
      base.stock.label = '60 gsm';
      assert.throws(() => send({ ...d, confirmation }, { agreement: { unitMinor: agreedUnitMinor } }),
        { code: 'express_preview_required' }, mode);
      base.stock.label = '80 gsm';
    }

    const order = send({ ...d, confirmation }, { agreement: { unitMinor: agreedUnitMinor } });
    const saved = store.orders.find(o => o.id === order.id);
    assert.equal(saved.supplierSubtotalMinor, agreedUnitMinor * line.documentPages.printed, mode);
    assert.equal(saved.expressOrder.printSettings[0].priceSource, mode === 'borrowed' ? 'shop' : mode, mode);
  }
});

test('Operations checks, offers, freezes and checks out Admin requests for market-only boxes', async () => {
  const { store, item, policy } = setup();
  store.settings.newOrderFlow = { enabled: true };
  store.settings.bigOrders = { enabled: true };
  store.orderFlowRequests = [];
  store.files.find(f => f.fileId === 'pages').detected.pageCount = 1000;
  // Shop prices A4 B&W only; A4 colour is market-only.
  await clearTier(store, item, 'light');
  await clearTier(store, item, 'full');
  const service = store.addProductsServices.find(s => s.id === 'ap_document_printing');
  service.bigOrderLimit = { quantity: 1000, unit: 'pages' };

  let marketQueries = 0;
  const db = {
    async query(sql) {
      if (sql.includes('FROM preview_market_prices')) {
        marketQueries++;
        return {
          rows: [{
            review_data: false,
            enabled: policy.enabled,
            rates: structuredClone(policy.rates),
            version: policy.version,
            shops: [...policy.shops],
          }],
        };
      }
      return { rows: [] };
    },
  };
  let keyCounter = 0;
  const call = (user, path, body, { paperPreview = false } = {}) => {
    store[PAPER_PREVIEW] = paperPreview;
    return routeOrderFlow({
      req: { method: 'POST', headers: { 'idempotency-key': 'k' + ++keyCounter } },
      url: new URL('http://test' + path),
      store,
      user,
      readBody: async () => body,
      now: () => at,
      id,
      audit: () => {},
      database: db,
      presign: async () => ({ url: 'http://test/file' }),
    });
  };

  // Client submits 1,000 A4 colour pages to Admin in paper preview.
  const created = await call(actors.client, '/me/order-flow/requests', {
    target: 'admin',
    serviceId: 'ap_document_printing',
    quantity: 1,
    fileIds: ['pages'],
    specs: { box: 'full.a4', sides: 'one', layout: 'fit_to_paper' },
    date: '2026-10-06',
    need: 'Need 1000 full colour A4 pages',
  }, { paperPreview: true });
  assert.equal(created.status, 201);
  const row = store.orderFlowRequests[0];
  assert.equal(row.paperPreview, true);
  assert.equal(row.supplierId, null);
  assert.equal(row.marketRates, undefined);
  row.bigOrder.assignedAdminId = actors.ops.id;

  // Clear marketPolicies to simulate an Ops request with no unrelated preview Express orders.
  delete store.marketPolicies;
  const checked = await call(actors.ops, `/ops/order-flow/requests/${row.id}/reply`, {
    expectedVersion: row.version,
    action: 'check',
  });
  assert.equal(checked.status, 200);
  assert.equal(row.fileChecked, true);
  assert.equal(marketQueries, 1);

  // Ops offers negotiated ₱7/page on the ₱10 market-only box.
  delete store.marketPolicies;
  const offered = await call(actors.ops, `/ops/order-flow/requests/${row.id}/reply`, {
    expectedVersion: row.version,
    action: 'offer',
    supplierId: 'supplier',
    addressId: null,
    shopConfirmed: true,
    fileChecked: true,
    unitMinor: 700,
    readyAt: '2026-10-06T06:00:00.000Z',
  });
  assert.equal(offered.status, 200);
  assert.equal(offered.body.deal.priceSource, 'market');
  assert.equal(marketQueries, 2);
  assert.deepEqual(row.marketRates, { a4: { full: 1000 } });
  assert.equal(row.unitMinor, 700);
  const offerId = row.events.find(e => e.status === 'open').id;

  // After offer, live market rates change, market prices are disabled, and the shop opts out.
  policy.rates.a4.full = 1400;
  policy.enabled = false;
  store.paperPreferences.supplier.marketEnabled = false;
  delete store.marketPolicies;

  // Client accepts and checks out without sending the paper-preview header.
  const accepted = await call(actors.client, `/me/order-flow/requests/${row.id}/reply`, {
    expectedVersion: row.version,
    action: 'accept',
    offerId,
  });
  assert.equal(accepted.status, 200);
  assert.equal(row.status, 'agreed');

  // Losing explicit size consent still blocks checkout.
  delete store.paperPreferences.supplier.sizes.documents.a4;
  await assert.rejects(
    call(actors.client, `/me/order-flow/requests/${row.id}/checkout`, {
      expectedVersion: row.version,
      payment: { method: 'qr' },
      looksRight: true,
      expressConfirmation: row.payment.expressConfirmation,
    }),
    { code: 'invalid_order_specs' },
  );
  store.paperPreferences.supplier.sizes.documents.a4 = true;

  const done = await call(actors.client, `/me/order-flow/requests/${row.id}/checkout`, {
    expectedVersion: row.version,
    payment: { method: 'qr' },
    looksRight: true,
    expressConfirmation: row.payment.expressConfirmation,
  });
  assert.equal(done.status, 200);
  assert.equal(marketQueries, 2);
  const order = store.orders.find(o => o.id === done.body.orderId);
  assert.equal(order.supplierSubtotalMinor, 700000);
  assert.equal(order.totalMinor, row.offerMinor);
  assert.equal(order.expressOrder.printSettings[0].priceSource, 'market');
});

test('Operations re-offer uses live market policy and non-paperPreview Admin requests stay isolated', async () => {
  const { store, item, policy } = setup();
  store.settings.newOrderFlow = { enabled: true };
  store.settings.bigOrders = { enabled: true };
  store.orderFlowRequests = [];
  store.files.find(f => f.fileId === 'pages').detected.pageCount = 1000;
  await clearTier(store, item, 'light');
  await clearTier(store, item, 'full');
  store.addProductsServices.find(s => s.id === 'ap_document_printing').bigOrderLimit = { quantity: 1000, unit: 'pages' };

  let marketQueries = 0;
  const db = {
    async query(sql) {
      if (sql.includes('FROM preview_market_prices')) {
        marketQueries++;
        return {
          rows: [{
            review_data: false,
            enabled: policy.enabled,
            rates: structuredClone(policy.rates),
            version: policy.version,
            shops: [...policy.shops],
          }],
        };
      }
      return { rows: [] };
    },
  };
  let keyCounter = 0;
  const call = (user, path, body, { paperPreview = false } = {}) => {
    store[PAPER_PREVIEW] = paperPreview;
    return routeOrderFlow({
      req: { method: 'POST', headers: { 'idempotency-key': 'k' + ++keyCounter } },
      url: new URL('http://test' + path),
      store,
      user,
      readBody: async () => body,
      now: () => at,
      id,
      audit: () => {},
      database: db,
      presign: async () => ({ url: 'http://test/file' }),
    });
  };

  // Non-paperPreview Admin request for shop-priced B&W never loads marketPolicies.
  delete store.marketPolicies;
  await call(actors.client, '/me/order-flow/requests', {
    target: 'admin',
    serviceId: 'ap_document_printing',
    quantity: 1,
    fileIds: ['pages'],
    specs: { box: 'bw.a4', sides: 'one', layout: 'fit_to_paper' },
    date: '2026-10-06',
    need: 'Need 1000 B&W A4 pages',
  }, { paperPreview: false });
  const bwRow = store.orderFlowRequests[0];
  assert.equal(bwRow.paperPreview, undefined);
  bwRow.bigOrder.assignedAdminId = actors.ops.id;
  await call(actors.ops, `/ops/order-flow/requests/${bwRow.id}/reply`, {
    expectedVersion: bwRow.version,
    action: 'check',
  });
  assert.equal(marketQueries, 0);

  // Paper-preview Admin request offered with market prices cannot be freshly re-offered after market prices are disabled.
  store.marketPolicies = [policy];
  await call(actors.client, '/me/order-flow/requests', {
    target: 'admin',
    serviceId: 'ap_document_printing',
    quantity: 1,
    fileIds: ['pages'],
    specs: { box: 'full.a4', sides: 'one', layout: 'fit_to_paper' },
    date: '2026-10-06',
    need: 'Need 1000 full colour A4 pages',
  }, { paperPreview: true });
  const colourRow = store.orderFlowRequests[1];
  colourRow.bigOrder.assignedAdminId = actors.ops.id;
  delete store.marketPolicies;
  await call(actors.ops, `/ops/order-flow/requests/${colourRow.id}/reply`, {
    expectedVersion: colourRow.version,
    action: 'offer',
    supplierId: 'supplier',
    addressId: null,
    shopConfirmed: true,
    fileChecked: true,
    unitMinor: 700,
    readyAt: '2026-10-06T06:00:00.000Z',
  });
  assert.deepEqual(colourRow.marketRates, { a4: { full: 1000 } });

  policy.enabled = false;
  delete store.marketPolicies;
  await assert.rejects(
    call(actors.ops, `/ops/order-flow/requests/${colourRow.id}/reply`, {
      expectedVersion: colourRow.version,
      action: 'offer',
      supplierId: 'supplier',
      addressId: null,
      shopConfirmed: true,
      fileChecked: true,
      unitMinor: 800,
      readyAt: '2026-10-06T06:30:00.000Z',
    }),
    { code: 'invalid_order_specs' },
  );
});

async function lightBoxOrderFlowFixture({ fileId, coverage = null, failed = false, withOtherShop = false }) {
  const { store, item, policy } = setup();
  store.settings.newOrderFlow = { enabled: true };
  store.settings.bigOrders = { enabled: true };
  store.orderFlowRequests = [];
  await clearTier(store, item, 'light');
  await clearTier(store, item, 'full');
  const docInput = { ...document, fileId, colour: 'colour', colourMode: 'auto', orientation: undefined };
  preparePaperFile(store, [docInput], coverage ?? [0, 6000]);
  if (failed) {
    const file = store.files.find(f => f.fileId === fileId);
    file.colourAnalyses[0] = {
      ...file.colourAnalyses[0],
      status: 'failed',
      outputFileId: null,
      pages: [],
      stage2FailureUnseen: true,
    };
  }
  if (withOtherShop) {
    const otherItem = store.catalogItems.find(row => row.id === 'item_replacement');
    const otherService = store.supplierServices.find(row => row.id === 'service_replacement');
    otherService.categoryCode = 'document_publication';
    store.supplierServiceFileFormats.push({ supplierServiceId: otherService.id, formatCode: 'pdf' });
    const otherGroup = { id: 'cog_other_light', name: 'Print options', catalogItemId: otherItem.id, kind: 'spec', required: true };
    const otherOpt = { id: 'cop_other_light', label: 'Light colour · A4', optionGroupId: otherGroup.id, active: true, priceModifierMinor: 0 };
    store.catalogOptionGroups.push(otherGroup);
    store.catalogOptions.push(otherOpt);
    Object.assign(otherItem, {
      subcategoryCode: 'document_printing',
      express: true,
      pricingUnit: 'per_page',
      basePriceMinor: 900,
      printLayouts: ['fit_to_paper'],
      expressPricing: { a4: { bw: 400, light: 900, full: 1500 } },
      templateData: {
        addProductsServiceId: 'ap_document_printing',
        addProductsServiceVersion: item.templateData.addProductsServiceVersion,
        addProductsExpress: 'documents',
        groupId: otherGroup.id,
        optionKeys: { [otherOpt.id]: 'light.a4' },
        expressBoxes: { 'light.a4': { papers: ['a4'], tiers: ['light'] } },
      },
    });
    store.paperPreferences.replacement = { services: { documents: true }, sizes: { documents: { a4: true } } };
  }
  let marketQueries = 0;
  const db = {
    async query(sql) {
      if (sql.includes('FROM preview_market_prices')) {
        marketQueries++;
        return {
          rows: [{
            review_data: false,
            enabled: policy.enabled,
            rates: structuredClone(policy.rates),
            version: policy.version,
            shops: [...policy.shops],
          }],
        };
      }
      return { rows: [] };
    },
  };
  let keyCounter = 0;
  const call = (user, path, body, { paperPreview = false } = {}) => {
    store[PAPER_PREVIEW] = paperPreview;
    return routeOrderFlow({
      req: { method: 'POST', headers: { 'idempotency-key': 'k' + ++keyCounter } },
      url: new URL('http://test' + path),
      store,
      user,
      readBody: async () => body,
      now: () => at,
      id,
      audit: () => {},
      database: db,
      presign: async () => ({ url: 'http://test/file' }),
    });
  };
  return { store, item, policy, call, queries: () => marketQueries };
}

for (const spec of [
  { name: '[0, 6000] mixed', fileId: 'light_mixed', coverage: [0, 6000], expectedSubtotal: 1300, expectedSource: 'mixed', expectedRates: { a4: { full: 1000 } } },
  { name: '[6000] full only', fileId: 'light_full', coverage: [6000], expectedSubtotal: 1000, expectedSource: 'market', expectedRates: { a4: { full: 1000 } } },
  { name: 'failed preparation', fileId: 'light_failed', failed: true, expectedSubtotal: 2000, expectedSource: 'market', expectedRates: { a4: { full: 1000 } } },
]) {
  test(`light.a4 with ${spec.name} succeeds from Admin offer to checkout without freezing a light tier`, async () => {
    const { store, policy, call, queries } = await lightBoxOrderFlowFixture(spec);
    store.addProductsServices.find(s => s.id === 'ap_document_printing').bigOrderLimit = { quantity: 1, unit: 'pages' };

    const created = await call(actors.client, '/me/order-flow/requests', {
      target: 'admin',
      serviceId: 'ap_document_printing',
      quantity: 1,
      fileIds: [spec.fileId],
      specs: { box: 'light.a4', sides: 'one', layout: 'fit_to_paper' },
      date: '2026-10-06',
      need: 'Light colour A4 pages',
    }, { paperPreview: true });
    assert.equal(created.status, 201);
    const row = store.orderFlowRequests[0];
    row.bigOrder.assignedAdminId = actors.ops.id;

    delete store.marketPolicies;
    const offered = await call(actors.ops, `/ops/order-flow/requests/${row.id}/reply`, {
      expectedVersion: row.version,
      action: 'offer',
      supplierId: 'supplier',
      addressId: null,
      shopConfirmed: true,
      fileChecked: true,
      readyAt: '2026-10-06T06:00:00.000Z',
    });
    assert.equal(offered.status, 200);
    assert.equal(offered.body.deal.priceSource, spec.expectedSource);
    assert.deepEqual(row.marketRates, spec.expectedRates);
    assert.equal(row.shopPayMinor, spec.expectedSubtotal);
    const offerId = row.events.find(e => e.status === 'open').id;

    // Client accepts with unchanged live policy first, then checks out after withdrawal/opt-out/rate drift.
    const accepted = await call(actors.client, `/me/order-flow/requests/${row.id}/reply`, {
      expectedVersion: row.version,
      action: 'accept',
      offerId,
    });
    assert.equal(accepted.status, 200);
    assert.equal(accepted.body.deal.priceSource, spec.expectedSource);

    policy.rates.a4.full = 1600;
    policy.enabled = false;
    store.paperPreferences.supplier.marketEnabled = false;
    policy.shops.clear();
    delete store.marketPolicies;

    // Losing explicit paper consent still blocks checkout.
    delete store.paperPreferences.supplier.sizes.documents.a4;
    await assert.rejects(
      call(actors.client, `/me/order-flow/requests/${row.id}/checkout`, {
        expectedVersion: row.version,
        payment: { method: 'qr' },
        looksRight: true,
        expressConfirmation: row.payment.expressConfirmation,
      }),
      { code: 'invalid_order_specs' },
    );
    store.paperPreferences.supplier.sizes.documents.a4 = true;

    const done = await call(actors.client, `/me/order-flow/requests/${row.id}/checkout`, {
      expectedVersion: row.version,
      payment: { method: 'qr' },
      looksRight: true,
      expressConfirmation: row.payment.expressConfirmation,
    });
    assert.equal(done.status, 200);
    assert.equal(queries(), 1);
    const order = store.orders.find(o => o.id === done.body.orderId);
    assert.equal(order.supplierSubtotalMinor, spec.expectedSubtotal);
    assert.equal(order.totalMinor, row.offerMinor);
    assert.equal(order.expressOrder.printSettings[0].priceSource, spec.expectedSource);
  });

  test(`light.a4 with ${spec.name} succeeds through fixed Print now shop acceptance and checkout`, async () => {
    for (const withOtherShop of [false, true]) {
      const { store, policy, call, queries } = await lightBoxOrderFlowFixture({ ...spec, withOtherShop });
      if (spec.failed) {
        // Client sees the fallback during shop quote before submitting a fixed Print now request.
        const shops = await call(actors.client, '/me/order-flow/shops', {
          serviceId: 'ap_document_printing',
          quantity: 1,
          fileIds: [spec.fileId],
          specs: { box: 'light.a4', sides: 'one', layout: 'fit_to_paper' },
          origin: location,
        }, { paperPreview: true });
        assert.equal(shops.status, 200);
      }

      const created = await call(actors.client, '/me/order-flow/requests', {
        target: 'shop',
        serviceId: 'ap_document_printing',
        quantity: 1,
        fileIds: [spec.fileId],
        specs: { box: 'light.a4', sides: 'one', layout: 'fit_to_paper' },
        date: '2026-10-06',
        supplierId: 'supplier',
        addressId: null,
      }, { paperPreview: true });
      assert.equal(created.status, 201);
      const row = store.orderFlowRequests[0];
      assert.deepEqual(row.marketRates, spec.expectedRates);
      assert.equal(row.shopPayMinor, spec.expectedSubtotal);

      // Shop accepts with no settings change at all (previously failed with invalid_order_specs or shop_ineligible).
      const accepted = await call(actors.supplier, `/supplier/order-flow/requests/${row.id}/reply`, {
        expectedVersion: row.version,
        action: 'accept',
        fileChecked: true,
      });
      assert.equal(accepted.status, 200);
      assert.equal(row.status, 'agreed');

      // Checkout still succeeds after market switch off, shop opt-out, unenrollment and live rate drift.
      policy.rates.a4.full = 1600;
      policy.enabled = false;
      store.paperPreferences.supplier.marketEnabled = false;
      policy.shops.clear();
      delete store.marketPolicies;

      const done = await call(actors.client, `/me/order-flow/requests/${row.id}/checkout`, {
        expectedVersion: row.version,
        payment: { method: 'qr' },
        looksRight: true,
        expressConfirmation: row.payment.expressConfirmation,
      });
      assert.equal(done.status, 200);
      assert.equal(queries(), 0);
      const order = store.orders.find(o => o.id === done.body.orderId);
      assert.equal(order.supplierSubtotalMinor, spec.expectedSubtotal);
      assert.equal(order.totalMinor, row.offerMinor);
      assert.equal(order.expressOrder.printSettings[0].priceSource, spec.expectedSource);
    }
  });
}

test('all-B&W file in a market-only light.a4 box survives market withdrawal, opt-out and unenrollment', async () => {
  for (const flow of ['admin', 'fixed']) {
    for (const withdrawal of ['policy-off', 'shop-opt-out', 'unenrolled']) {
      const { store, policy, call, queries } = await lightBoxOrderFlowFixture({
        fileId: 'light_bw_only',
        coverage: [0, 0],
      });
      if (flow === 'admin') {
        store.addProductsServices.find(s => s.id === 'ap_document_printing').bigOrderLimit = { quantity: 1, unit: 'pages' };
      }

      const created = await call(actors.client, '/me/order-flow/requests', {
        target: flow === 'admin' ? 'admin' : 'shop',
        serviceId: 'ap_document_printing',
        quantity: 1,
        fileIds: ['light_bw_only'],
        specs: { box: 'light.a4', sides: 'one', layout: 'fit_to_paper' },
        date: '2026-10-06',
        ...(flow === 'admin' ? { need: 'All B&W in light box' } : { supplierId: 'supplier', addressId: null }),
      }, { paperPreview: true });
      assert.equal(created.status, 201, `${flow}:${withdrawal}`);
      const row = store.orderFlowRequests[0];

      let offerId;
      if (flow === 'admin') {
        row.bigOrder.assignedAdminId = actors.ops.id;
        delete store.marketPolicies;
        const offered = await call(actors.ops, `/ops/order-flow/requests/${row.id}/reply`, {
          expectedVersion: row.version,
          action: 'offer',
          supplierId: 'supplier',
          addressId: null,
          shopConfirmed: true,
          fileChecked: true,
          readyAt: '2026-10-06T06:00:00.000Z',
        });
        assert.equal(offered.status, 200, `${flow}:${withdrawal}`);
        assert.equal(offered.body.deal.priceSource, 'shop', `${flow}:${withdrawal}`);
        offerId = row.events.find(e => e.status === 'open').id;
      }

      assert.equal(row.marketRates, undefined, `${flow}:${withdrawal}`);
      assert.equal(row.shopPayMinor, 600, `${flow}:${withdrawal}`);

      // Withdraw market pricing in the requested way and clear cached policies.
      if (withdrawal === 'policy-off') policy.enabled = false;
      if (withdrawal === 'shop-opt-out') store.paperPreferences.supplier.marketEnabled = false;
      if (withdrawal === 'unenrolled') policy.shops.clear();
      delete store.marketPolicies;
      const queriesBefore = queries();

      // Losing explicit paper consent or colour equipment still blocks acceptance.
      delete store.paperPreferences.supplier.sizes.documents.a4;
      await assert.rejects(
        flow === 'admin'
          ? call(actors.client, `/me/order-flow/requests/${row.id}/reply`, {
            expectedVersion: row.version, action: 'accept', offerId,
          })
          : call(actors.supplier, `/supplier/order-flow/requests/${row.id}/reply`, {
            expectedVersion: row.version, action: 'accept', fileChecked: true,
          }),
        { code: 'invalid_order_specs' },
        `${flow}:${withdrawal}:no-size`,
      );
      store.paperPreferences.supplier.sizes.documents.a4 = true;

      const svc = store.supplierServices.find(s => s.id === 'documents');
      const oldCaps = svc.documentCapabilities;
      svc.documentCapabilities = { papers: ['a4'], colours: ['bw'], duplex: true };
      await assert.rejects(
        flow === 'admin'
          ? call(actors.client, `/me/order-flow/requests/${row.id}/reply`, {
            expectedVersion: row.version, action: 'accept', offerId,
          })
          : call(actors.supplier, `/supplier/order-flow/requests/${row.id}/reply`, {
            expectedVersion: row.version, action: 'accept', fileChecked: true,
          }),
        { code: 'invalid_order_specs' },
        `${flow}:${withdrawal}:no-colour-equipment`,
      );
      svc.documentCapabilities = oldCaps;

      // Acceptance and checkout succeed using the shop's own B&W rate with no live market query.
      const accepted = flow === 'admin'
        ? await call(actors.client, `/me/order-flow/requests/${row.id}/reply`, {
          expectedVersion: row.version, action: 'accept', offerId,
        })
        : await call(actors.supplier, `/supplier/order-flow/requests/${row.id}/reply`, {
          expectedVersion: row.version, action: 'accept', fileChecked: true,
        });
      assert.equal(accepted.status, 200, `${flow}:${withdrawal}`);

      const done = await call(actors.client, `/me/order-flow/requests/${row.id}/checkout`, {
        expectedVersion: row.version,
        payment: { method: 'qr' },
        looksRight: true,
        expressConfirmation: row.payment.expressConfirmation,
      });
      assert.equal(done.status, 200, `${flow}:${withdrawal}`);
      assert.equal(queries(), queriesBefore, `${flow}:${withdrawal}:no-live-policy-query`);
      const order = store.orders.find(o => o.id === done.body.orderId);
      assert.equal(order.supplierSubtotalMinor, 600, `${flow}:${withdrawal}`);
      assert.equal(order.totalMinor, row.offerMinor, `${flow}:${withdrawal}`);
      assert.equal(order.expressOrder.printSettings[0].priceSource, 'shop', `${flow}:${withdrawal}`);
    }
  }
});
