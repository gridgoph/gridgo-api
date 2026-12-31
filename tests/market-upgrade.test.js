// Agreements saved before market prices must finish on their own terms.
// The hashes below came from running these requests on the released version
// (bf8af39) and on the preview version before R11's hash fix (ec1a41f).
import test from 'node:test';
import assert from 'node:assert/strict';
import { actors } from './fixtures/reschedule.js';
import { paperFixture, preparePaperFile, signupPaperListings, document, request, at } from './fixtures/paper-prices.js';
import { PAPER_PREVIEW } from '../src/paper-eligibility.js';
import { routeOrderFlow } from '../src/order-flow.js';
import { checkoutBasket, checkedArtworkRequest, createExpressDraft, expressConfirmation, quotedExpressPrinters } from '../src/order-match-routes.js';

const market = { enabled: true, version: 1, rates: { a4: { bw: 500, light: 1000, full: 1000 } } };
const jobs = {
  // Four B&W pages: 1200 to the shop, 1700 from the client.
  fixed: { target: 'shop', coverage: [0, 0, 0, 0], box: 'bw.a4', pay: 1200, total: 1700 },
  mixed: { target: 'shop', coverage: [0, 1000, 6000], box: 'light.a4', pay: 2600 },
  admin: { target: 'admin', coverage: [0, 0, 0, 0], box: 'bw.a4', pay: 1200, total: 1700 },
  one: { target: 'one', coverage: [0, 1000, 6000], box: 'light.a4', pay: 2600 },
  negotiated: { target: 'admin', coverage: [0, 1000, 6000], box: 'light.a4', unitMinor: 700, pay: 2100 },
};
const dated = { target: 'one', date: '2026-10-14', coverage: [0, 1000, 6000], box: 'light.a4', pay: 2600 };
const saved = {
  fixed: { released: '1a768f85e4797b5e04f1ca87281fb28713b629aa5d4e07692aec19fbff678f97',
    preview: '42df468a26d018aa8227101e8a6593f1c3870aa4b29654322bf7cdac819d9116',
    confirmation: 'c083a621fca67aa4206b87a268d9b9248dc4940cee40dd9ad9194e3b428c703f', cart: 'cart_n5', line: 'line_n6' },
  mixed: { released: 'b16946345a83d5b373e852ef21b4a8b8378313924a3d77257e054329ec611c75',
    preview: '479cd38915fdce465cd32fb0e8ebcf3e08484248d42d68a0838416256ff24544',
    confirmation: '00c9c11fdf9072513b85ece89709d5ae6da206d8872115e067ac871d0b67da39', cart: 'cart_n5', line: 'line_n6' },
  admin: { released: '1a768f85e4797b5e04f1ca87281fb28713b629aa5d4e07692aec19fbff678f97',
    preview: '42df468a26d018aa8227101e8a6593f1c3870aa4b29654322bf7cdac819d9116',
    confirmation: '8d52cbdce9c4e48adc783063819f69c5a66648a186b384d4931569603a95d342', cart: 'cart_n4', line: 'line_n5' },
  one: { released: 'b16946345a83d5b373e852ef21b4a8b8378313924a3d77257e054329ec611c75',
    preview: '479cd38915fdce465cd32fb0e8ebcf3e08484248d42d68a0838416256ff24544',
    confirmation: '696f717eb3cdc066e82a6ba29840a12b3fd8d3f24401fcecca4c13a28b6fa435', cart: 'cart_n13', line: 'line_n14',
    quote: '876c12ace8b3cf8b79611afd7c34e53d943e217f7ddf0d25c83799d873b4e213' },
  negotiated: { released: 'cdd29126d7ef1243c716a5fc49006d2002db47962fbfbdbb06c00621c1741ab4',
    preview: 'c266995bc6fbd2a1edd00b96a4a6c83344a4e71ca206f2fa936843d37b64b054',
    confirmation: '664cc0356ba7744d1b9008f3ef6d4f7f4c5cd619bbd0491180f32608ca60d698', cart: 'cart_n4', line: 'line_n5' },
};

// Random fixture IDs become a stable sequence, so saved hashes repeat.
function stable(store) {
  const ids = new Map();
  return JSON.parse(JSON.stringify(store).replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, value => {
    if (!ids.has(value)) ids.set(value, String(ids.size + 1));
    return ids.get(value);
  }));
}

function setup(name) {
  const job = jobs[name] ?? dated;
  const base = paperFixture();
  preparePaperFile(base, [{ ...document, fileId: 'job', colour: 'colour', orientation: undefined },
    { ...document, fileId: 'job', colour: 'bw', colourMode: 'all_bw', orientation: undefined }], job.coverage);
  const store = stable(base);
  Object.assign(store.settings, { newOrderFlow: { enabled: true }, bigOrders: { enabled: true } });
  store.orderFlowRequests = [];
  store.paperPreferences.supplier = { services: { documents: true }, sizes: { documents: { a4: true } } };
  if (job.target === 'one') store.settings.oneOrderFlow = { enabled: true };
  if (job.date) store.settings.hubPickupEnabled = true;
  if (job.target === 'admin') store.addProductsServices.find(s => s.id === 'ap_document_printing').bigOrderLimit = { quantity: 1, unit: 'pages' };
  const flow = job.target === 'one' ? 'one-order-flow' : 'order-flow';
  let count = 0, key = 0;
  const id = prefix => prefix + '_n' + ++count;
  const database = { query: async sql => ({ rows: sql.includes('FROM preview_market_prices')
    ? [{ review_data: false, enabled: true, rates: structuredClone(market.rates), version: 1, shops: ['supplier'] }]
    : job.target === 'one' && sql.includes('SELECT s.settings') ? [{ policy: { enabled: true } }] : [] }) };
  const call = async (user, path, body) => {
    store[PAPER_PREVIEW] = user === actors.client;
    return (await routeOrderFlow({ req: { method: 'POST', headers: { 'idempotency-key': 'k' + ++key } },
      url: new URL('http://test' + path), store, user, readBody: async () => structuredClone(body), now: () => at, id,
      audit: () => {}, database, presign: async () => ({ url: 'http://test/file' }) })).body;
  };
  const reply = (user, body) => call(user, `/${{ client: 'me', ops: 'ops', supplier: 'supplier' }[user.id]}/${flow}/requests/${row().id}/reply`,
    { expectedVersion: row().version, ...body });
  const row = () => store.orderFlowRequests[0];
  return {
    store, job, row,
    async open() {
      if (job.target === 'one') {
        const input = { ...(job.date ? { mode: 'dated', date: job.date } : { mode: 'now' }), serviceId: 'ap_document_printing', quantity: 1, fileIds: ['job'], artworkLinks: [],
          specs: { box: job.box, sides: 'one', layout: 'fit_to_paper' } };
        const { shops: [{ supplierId, selectionToken }] } = await call(actors.client, `/me/${flow}/shops`, input);
        await call(actors.client, `/me/${flow}/requests`, { ...input, supplierId, selectionToken });
        return row();
      }
      await call(actors.client, '/me/order-flow/requests', { target: job.target, serviceId: 'ap_document_printing', quantity: 1,
        fileIds: ['job'], specs: { box: job.box, sides: 'one', layout: 'fit_to_paper' }, date: '2026-10-14',
        ...(job.target === 'admin' ? { need: 'Pages' } : { supplierId: 'supplier', addressId: null }) });
      if (job.target !== 'admin') return row();
      row().bigOrder.assignedAdminId = 'ops';
      await reply(actors.ops, { action: 'offer', supplierId: 'supplier', addressId: null, shopConfirmed: true, fileChecked: true,
        readyAt: '2026-10-06T06:00:00.000Z', ...(job.unitMinor ? { unitMinor: job.unitMinor } : {}) });
      return row();
    },
    accept: () => job.target === 'admin'
      ? reply(actors.client, { action: 'accept', offerId: row().events.find(e => e.status === 'open').id })
      : reply(actors.supplier, { action: 'accept', fileChecked: true }),
    quote: () => call(actors.client, `/me/${flow}/requests/${row().id}/quote`, { expectedVersion: row().version, fulfillmentMode: 'pickup' }),
    checkout: quoteId => call(actors.client, `/me/${flow}/requests/${row().id}/checkout`, { ...(quoteId ? { quoteId } : {}), expectedVersion: row().version, looksRight: true,
      expressConfirmation: row().payment.expressConfirmation, payment: { method: 'qr' } }),
  };
}

// Put back what the older version stored for this request.
function restore(name, version, row) {
  const old = saved[name];
  if (row.original) row.original = old[version];
  if (row.binding) Object.assign(row, { binding: old[version], preview: { cartId: old.cart, lineIds: [old.line] } });
  if (row.payment) row.payment.expressConfirmation = old.confirmation;
  delete row.marketRates;
  for (const facts of [row.shop, row.payment])
    for (const key of ['priceSource', 'cheapestEligible', 'canDiscussPrice']) delete facts?.[key];
}
const quoteFor = async (run, name) => name === 'one' ? (await run.quote()).quoteId : undefined;

for (const name of Object.keys(jobs)) for (const version of ['released', 'preview']) {
  test(`${name}: an offer and an agreement saved by the ${version} version keep their price`, async () => {
    for (const stage of ['offer', 'agreement']) {
      const run = setup(name);
      const { store, job } = run;
      await run.open();
      if (stage === 'offer') restore(name, version, run.row());
      await run.accept();
      // Admin acceptance rebuilds the saved confirmation, never a new one.
      if (stage === 'offer' && job.target === 'admin') assert.equal(run.row().payment.expressConfirmation, saved[name].confirmation);
      if (stage === 'agreement') restore(name, version, run.row());
      // Neither does the payment. A Print now offer accepted today is a new agreement.
      const label = stage === 'offer' && job.target !== 'admin' ? 'shop' : undefined;
      assert.equal(run.row().payment.priceSource, label);
      const total = run.row().offerMinor;
      if (job.total) assert.equal(total, job.total);
      await run.checkout(await quoteFor(run, name));
      const [order] = store.orders;
      assert.deepEqual([store.orders.length, order.supplierSubtotalMinor, order.totalMinor], [1, job.pay, total], stage);
      // The order keeps the saved print facts. It gains no source it never had.
      if (stage === 'agreement') assert.equal(order.expressOrder.printSettings[0].priceSource, undefined);
      else if (job.target === 'admin') assert.equal(order.expressOrder.printSettings[0].priceSource, undefined);
    }
  });
}

test('a payment quote issued by the released version still pays, and the client can refresh it', async () => {
  const run = setup('one');
  await run.open();
  await run.accept();
  restore('one', 'released', run.row());
  run.row().lastQuote = { quoteId: saved.one.quote, fulfillmentMode: 'pickup', addressId: null };
  const quote = await run.quote();
  assert.equal(quote.quoteId, saved.one.quote);
  assert.deepEqual([Object.hasOwn(quote, 'priceSource'), Object.hasOwn(quote.payment, 'priceSource')], [false, false]);
  await run.checkout(saved.one.quote);
  assert.equal(run.store.orders[0].supplierSubtotalMinor, 2600);
});

test('an unlabelled agreement quotes the same terms and quote ID as a labelled one, now and dated', async () => {
  for (const name of ['one', 'dated']) {
    const run = setup(name);
    await run.open();
    await run.accept();
    const current = await run.quote();
    assert.deepEqual([current.priceSource, current.payment.priceSource], ['shop', 'shop'], name);
    if (name === 'one') restore(name, 'released', run.row());
    else for (const facts of [run.row().shop, run.row().payment])
      for (const key of ['priceSource', 'cheapestEligible', 'canDiscussPrice']) delete facts[key];
    const older = await run.quote();
    const { priceSource: _quote, ...terms } = current;
    const { priceSource: _payment, ...payment } = current.payment;
    if (name === 'one') {
      // The restored agreement has its own saved confirmation and quote ID.
      payment.expressConfirmation = saved.one.confirmation;
      terms.quoteId = saved.one.quote;
    }
    assert.deepEqual(older, { ...terms, payment }, name);
    await run.checkout(older.quoteId);
    assert.deepEqual([run.store.orders.length, run.store.orders[0].supplierSubtotalMinor, run.store.orders[0].totalMinor],
      [1, 2600, older.payment.totalMinor], name);
  }
});

test('an older agreement stops when a price, listing, shop term or saved hash really changed', async () => {
  const changes = {
    'one page tier': ({ item }) => { item.expressPricing.a4.light = 801; },
    'two prices with the same total': ({ item }) => { item.expressPricing.a4.light += 100; item.expressPricing.a4.full -= 100; },
    'a cleared price': ({ item }) => { delete item.expressPricing.a4.full; },
    'the listing version': ({ item }) => { item.version++; },
    'the shop pay': ({ row }) => { row.shopPayMinor--; },
    'the saved facts': ({ row }) => { row.binding = '0'.repeat(64); },
    'missing facts': ({ row }) => { delete row.binding; },
    'the saved confirmation': ({ row }) => { row.payment.expressConfirmation = '0'.repeat(64); },
  };
  for (const version of ['released', 'preview']) for (const [name, change] of Object.entries(changes)) {
    const run = setup('mixed');
    await run.open();
    await run.accept();
    restore('mixed', version, run.row());
    change({ store: run.store, row: run.row(), item: run.store.catalogItems.find(row => row.supplierServiceId === 'documents') });
    await assert.rejects(run.checkout(), error => error.status === 409 || error.code === 'invalid_order_specs', name);
    assert.equal(run.store.orders.length, 0, name);
  }
});

test('market terms never pass as an untagged shop agreement, and new requests keep their source', async () => {
  const run = setup('mixed');
  const item = run.store.catalogItems.find(row => row.supplierServiceId === 'documents');
  delete item.expressPricing.a4.light;
  // The server loads the current market table for an enrolled client.
  run.store.marketPolicies = [{ ...market, shops: new Set(['supplier']) }];
  await run.open();
  await run.accept();
  assert.equal(run.row().payment.priceSource, 'mixed');
  assert.deepEqual(run.row().marketRates, { a4: { light: 1000 } });
  assert.equal(run.row().shopPayMinor, 2800);
  const { expressConfirmation: confirmation } = run.row().payment;
  // The same printing without its market source is not what was agreed.
  run.row().payment.expressConfirmation = saved.mixed.confirmation;
  await assert.rejects(run.checkout(), { code: 'express_preview_required' });
  run.row().payment.expressConfirmation = confirmation;
  await run.checkout();
  assert.equal(run.store.orders[0].expressOrder.printSettings[0].priceSource, 'mixed');
});

test('a shop hold blocks an older agreement and new market work, then releases both unchanged', async () => {
  for (const hold of [
    ({ profile }, on) => { profile.availability = { ...profile.availability, missedJobPause: { active: on } }; },
    ({ user }, on) => { user.accountStatus = on ? 'suspended' : 'active'; },
  ]) {
    const run = setup('fixed');
    await run.open();
    await run.accept();
    restore('fixed', 'released', run.row());
    const { store } = run;
    const shop = { profile: store.supplierProfiles.find(row => row.userId === 'supplier'), user: store.users.find(row => row.id === 'supplier') };
    const quote = () => {
      const view = { ...store, [PAPER_PREVIEW]: true, marketPolicies: [{ ...market, shops: new Set(['supplier']) }] };
      return quotedExpressPrinters(view, actors.client, request({ ...document, fileId: 'job', colour: 'bw', colourMode: 'all_bw', orientation: undefined }),
        at, { forMap: true }).shops.filter(row => row.supplierId === 'supplier' && row.selectable);
    };
    const item = store.catalogItems.find(row => row.supplierServiceId === 'documents');
    const priced = item.expressPricing.a4.bw;
    delete item.expressPricing.a4.bw;
    assert.equal(quote()[0].priceSource, 'market');
    hold(shop, true);
    assert.equal(quote().length, 0);
    item.expressPricing.a4.bw = priced;
    await assert.rejects(run.checkout(), error => error.status === 409);
    assert.equal(store.orders.length, 0);
    hold(shop, false);
    await run.checkout();
    assert.equal(store.orders[0].supplierSubtotalMinor, 1200);
  }
});

test('a draft saved at the signup price keeps it while new drafts at that shop use the market', () => {
  const store = paperFixture();
  signupPaperListings(store);
  store[PAPER_PREVIEW] = true;
  store.paperPreferences.supplier = { services: { documents: true }, sizes: { documents: { a4: true } } };
  const body = { ...request({ fileId: 'pages', copies: 1, paper: 'a4', sides: 'one', colour: 'bw', layout: 'fit_to_paper', acceptedWarnings: [] }), supplierId: 'supplier' };
  let count = 0;
  const id = prefix => prefix + '_d' + ++count;
  const draft = () => createExpressDraft(store, actors.client, body, id, at).body;
  const old = draft();
  const cart = store.carts.find(row => row.id === old.cartId);
  const lines = store.cartLines.filter(row => row.cartId === cart.id);
  for (const { expressPrint } of lines) delete expressPrint.priceSource;
  assert.deepEqual(lines.map(row => row.expressPrint.rateMinor), [300]);
  store.marketPolicies = [{ ...market, shops: new Set(['supplier']) }];
  const fresh = draft();
  const { expressPrint } = store.cartLines.find(row => row.cartId === fresh.cartId);
  assert.deepEqual([expressPrint.rateMinor, fresh.quote.priceSource], [500, 'market']);
  checkoutBasket(store, actors.client, cart, { looksRight: true, expressConfirmation: expressConfirmation(cart, lines) },
    id, at, checkedArtworkRequest(store.cartLines));
  const [order] = store.orders;
  assert.equal(order.supplierSubtotalMinor, 900);
  assert.equal(order.expressOrder.printSettings[0].priceSource, undefined);
});
