import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { fixture, addShop, caller } from './fixtures/scheduling.js';
import { routeExpressOrders } from '../src/express-routes.js';
import { routeOrderMatch, prepareArtworkCheckout, prepareExpressDraftLinks, prepareExpressKnockLinks, expressConfirmation } from '../src/order-match-routes.js';
import { publicOrderFor } from '../src/operational-model.js';

// Wednesday 09:00, Asia/Manila.
const AT = '2026-09-23T01:00:00.000Z';
const location = { lat: 7.064, lng: 125.6085 };
const file = { fileId: 'file_art', copies: 1, colour: 'bw', paper: 'a4', sides: 'one', layout: 'fit_to_paper', acceptedWarnings: [] };
const canva = { formatCode: 'canva_link', url: 'https://www.canva.com/design/DAGabc123/view' };
const drive = { formatCode: 'google_drive', url: 'https://drive.google.com/file/d/abc123/view', label: 'Back cover' };
const PRIVATE = 'This link requires sign-in. Enable public link sharing or upload the artwork.';
const MISSING = 'That design could not be found. Check the sharing link.';

function setup() {
  const { store, client } = fixture({ express: true });
  addShop(store, 'shop_c', { lat: 7.07, lng: 125.61 });
  for (const item of store.catalogItems) Object.assign(item, { express: true, pricingUnit: 'per_page', subcategoryCode: 'document_printing',
    printLayouts: ['fit_to_paper'], basePriceMinor: 300 });
  for (const service of store.supplierServices) Object.assign(service, { categoryCode: 'document_publication', turnaroundHours: 1, standardTurnaroundHours: 1 });
  store.files.find(f => f.fileId === 'file_art').detected = { pageCount: 3 };
  store.users.find(u => u.id === client.id).accountType = 'individual';
  let n = 0;
  const id = prefix => `${prefix}_t${++n}`;
  const express = (action, user, orderId, body = {}) => routeExpressOrders({ req: { method: 'POST' },
    url: new URL(`http://test/orders/${orderId}/express/${action}`), store, user, readBody: async () => body, id, now: () => AT,
    audit: (s, event) => (s.auditLog ||= []).push({ id: id('aud'), at: AT, ...event }) });
  return { store, client, call: caller(store, client, AT), express };
}
const draftBody = (files, extra = {}) => ({ supplierId: 'shop_a', location, fulfillmentMode: 'pickup', files, ...extra });
// The confirmation exactly as it was hashed before links existed.
function confirmationBeforeLinks(cart, lines) {
  return createHash('sha256').update(JSON.stringify({ cartId: cart.id, fulfillmentMode: cart.fulfillmentMode, dropoff: cart.defaultDropoff ?? null,
    lines: lines.map(l => ({ id: l.id, catalogItemId: l.catalogItemId, optionIds: l.optionIds, dropoff: l.dropoff ?? null, supplierId: l.supplierId, fileId: l.artworkFileId,
      quantity: l.quantity, documentPages: l.documentPages, print: l.expressPrint, layout: l.printLayout, note: l.specialInstructions || '' })) },
  (_key, value) => value && !Array.isArray(value) && typeof value === 'object'
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest('hex');
}
async function checkout(ctx, draft, checker, payment = { method: 'qr_manual', reference: 'EXPRESS-LINK', proofFileId: 'file_qr' }) {
  const pathname = `/me/carts/${draft.body.cartId}/checkout`, req = { method: 'POST' };
  await prepareArtworkCheckout({ req, pathname, store: ctx.store, user: ctx.client, checker });
  return routeOrderMatch({ req, url: new URL(`http://gridgo.test${pathname}`), store: ctx.store, user: ctx.client,
    readBody: async () => ({ looksRight: true, expressConfirmation: draft.body.confirmation, ...(payment ? { payment } : {}) }),
    id: prefix => `${prefix}_c${Math.random().toString(36).slice(2)}`, now: () => AT });
}

test('an Express draft keeps design links beside the file at the same price; a draft without links keeps its confirmation', async () => {
  const ctx = setup();
  const plain = await ctx.call('POST', '/express/drafts', draftBody([file]));
  const linked = await ctx.call('POST', '/express/drafts', draftBody([{ ...file, artworkLinks: [canva, drive] }]));
  assert.equal(plain.status, 201); assert.equal(linked.status, 201);
  const linesOf = draft => ctx.store.cartLines.filter(l => l.cartId === draft.body.cartId);
  const cartOf = draft => ctx.store.carts.find(c => c.id === draft.body.cartId);
  assert.deepEqual(linesOf(linked)[0].artworkLinks, [canva, drive]);
  assert.equal(Object.hasOwn(linesOf(plain)[0], 'artworkLinks'), false);
  // The file alone is priced.
  assert.deepEqual(linked.body.quote, plain.body.quote);
  // Without links the hash is byte-for-byte the old one; with links it binds them.
  assert.equal(plain.body.confirmation, confirmationBeforeLinks(cartOf(plain), linesOf(plain)));
  assert.notEqual(linked.body.confirmation, confirmationBeforeLinks(cartOf(linked), linesOf(linked)));
  assert.equal(linked.body.confirmation, expressConfirmation(cartOf(linked), linesOf(linked)));
  // An empty list is no links.
  const empty = await ctx.call('POST', '/express/drafts', draftBody([{ ...file, artworkLinks: [] }]));
  assert.equal(empty.body.confirmation, confirmationBeforeLinks(cartOf(empty), linesOf(empty)));
});

test('Express draft links take the cart line validation and link set', async () => {
  const ctx = setup();
  const refused = links => assert.rejects(ctx.call('POST', '/express/drafts', draftBody([{ ...file, artworkLinks: links }])));
  await assert.rejects(ctx.call('POST', '/express/drafts', draftBody([{ ...file, artworkLinks: [{ formatCode: 'canva_link', url: 'https://drive.google.com/file/d/x/view' }] }])),
    { code: 'invalid_artwork_links' });
  await assert.rejects(ctx.call('POST', '/express/drafts', draftBody([{ ...file, artworkLinks: [{ formatCode: 'figma', url: 'https://www.figma.com/file/x' }] }])),
    { code: 'invalid_artwork_links' });
  await assert.rejects(ctx.call('POST', '/express/drafts', draftBody([{ ...file, artworkLinks: 'https://www.canva.com/design/x/view' }])),
    { code: 'invalid_artwork_links' });
  // The file counts against the ten-attachment limit.
  const nine = Array.from({ length: 10 }, (_, i) => ({ formatCode: 'canva_link', url: `https://www.canva.com/design/ID${i}/view` }));
  await assert.rejects(ctx.call('POST', '/express/drafts', draftBody([{ ...file, artworkLinks: nine }])), { code: 'artwork_attachment_limit_exceeded' });
  // An unresolved short link never reaches a stored draft.
  await assert.rejects(ctx.call('POST', '/express/drafts', draftBody([{ ...file, artworkLinks: [{ formatCode: 'canva_link', url: 'https://canva.link/abc' }] }])),
    { code: 'artwork_link_unresolved' });
  await refused([{ formatCode: 'other_link', url: 'http://example.com/design' }]);
  // Every link format is accepted although the Express listing names only PDF.
  for (const link of [canva, drive, { formatCode: 'dropbox', url: 'https://www.dropbox.com/s/x/a.pdf' },
    { formatCode: 'we_transfer', url: 'https://we.tl/t-abc' }, { formatCode: 'other_link', url: 'https://example.com/design' }]) {
    assert.equal((await ctx.call('POST', '/express/drafts', draftBody([{ ...file, artworkLinks: [link] }]))).status, 201, link.formatCode);
  }
});

test('the draft pre-hook resolves canva.link short links before the transaction', async () => {
  const ctx = setup();
  const body = draftBody([{ ...file, artworkLinks: [{ formatCode: 'other_link', url: 'https://canva.link/abc', label: 'Front' }] }, file]);
  const checked = [];
  await prepareExpressDraftLinks({ req: { method: 'POST' }, pathname: '/express/drafts', user: ctx.client, body,
    checker: async link => { checked.push(link.url); return { url: 'https://www.canva.com/design/DAGabc123/view', formatCode: 'canva_link' }; } });
  assert.deepEqual(checked, ['https://canva.link/abc']);
  assert.deepEqual(body.files[0].artworkLinks, [{ ...canva, label: 'Front' }]);
  assert.equal(Object.hasOwn(body.files[1], 'artworkLinks'), false);
  const draft = await ctx.call('POST', '/express/drafts', body);
  assert.deepEqual(ctx.store.cartLines.find(l => l.cartId === draft.body.cartId).artworkLinks, [{ ...canva, label: 'Front' }]);
  // A link that is not a Canva design is refused as on a cart line.
  const bad = draftBody([{ ...file, artworkLinks: [{ formatCode: 'canva_link', url: 'https://canva.link/abc' }] }]);
  await assert.rejects(prepareExpressDraftLinks({ req: { method: 'POST' }, pathname: '/express/drafts', user: ctx.client, body: bad,
    checker: async () => ({ url: 'https://www.canva.com/login', formatCode: 'canva_link' }) }), { code: 'artwork_link_unresolved' });
  // Other routes and link-free drafts do no network work.
  const untouched = draftBody([{ ...file, artworkLinks: [canva] }]);
  await prepareExpressDraftLinks({ req: { method: 'POST' }, pathname: '/express/drafts', user: ctx.client, body: untouched, checker: async () => assert.fail('no check') });
  await prepareExpressDraftLinks({ req: { method: 'POST' }, pathname: '/express/shops', user: ctx.client, body: bad, checker: async () => assert.fail('no check') });
});

test('printer-list quotes read the links without changing the price', async () => {
  const ctx = setup();
  const read = files => ctx.call('POST', '/express/shops', { location, fulfillmentMode: 'pickup', files });
  const plain = await read([file]);
  const linked = await read([{ ...file, artworkLinks: [canva, { formatCode: 'canva_link', url: 'https://canva.link/abc' }] }]);
  assert.equal(linked.status, 200);
  assert.deepEqual(linked.body.shops.map(s => s.quote?.totalMinor), plain.body.shops.map(s => s.quote?.totalMinor));
  await assert.rejects(read([{ ...file, artworkLinks: [{ formatCode: 'canva_link', url: 'https://example.com' }] }]), { code: 'invalid_artwork_links' });
});

test('checkout refuses a private or missing Express link with the cart wording and keeps checked links on the order', async () => {
  const ctx = setup();
  const draft = await ctx.call('POST', '/express/drafts', draftBody([{ ...file, artworkLinks: [canva] }]));
  for (const [access, message] of [['sign_in_required', PRIVATE], ['not_found', MISSING]]) {
    await assert.rejects(checkout(ctx, draft, async () => ({ ok: false, access, message })), error => {
      assert.equal(error.code, 'artwork_link_check_failed');
      assert.equal(error.message, `${message} Make the link viewable by anyone with the link, then retry checkout; or remove the link and upload the file instead.`);
      assert.equal(error.details?.url ?? error.url, canva.url);
      return true;
    });
  }
  assert.equal(ctx.store.orders.length, 0);
  // Checkout without the pre-hook's check cannot place the links.
  const pathname = `/me/carts/${draft.body.cartId}/checkout`;
  await assert.rejects(routeOrderMatch({ req: { method: 'POST' }, url: new URL(`http://gridgo.test${pathname}`), store: ctx.store, user: ctx.client,
    readBody: async () => ({ looksRight: true, expressConfirmation: draft.body.confirmation, payment: { method: 'qr_manual', reference: 'X', proofFileId: 'file_qr' } }),
    id: prefix => prefix, now: () => AT }), { code: 'artwork_check_required' });

  const checked = [];
  const placed = await checkout(ctx, draft, async link => { checked.push(link.url); return { ok: true }; });
  assert.equal(placed.status, 201);
  assert.deepEqual(checked, [canva.url]);
  const order = ctx.store.orders.find(o => o.id === placed.body.order.id);
  assert.equal(order.orderType, 'express');
  assert.deepEqual(ctx.store.orderLineItems.find(l => l.orderId === order.id).artworkLinks, [canva]);
  // Client, shop and Operations all see the link beside the file, the shop
  // once Operations passes the file check like any artwork.
  assert.deepEqual(publicOrderFor(order, { id: 'shop_a', role: 'supplier' }, ctx.store).productionItems, []);
  order.fileCheck = { status: 'passed' };
  ctx.store.users.push({ id: 'ops_1', role: 'ops_admin' });
  for (const user of [ctx.client, { id: 'shop_a', role: 'supplier' }, { id: 'ops_1', role: 'ops_admin' }]) {
    const item = publicOrderFor(order, user, ctx.store).productionItems[0];
    assert.deepEqual(item.artworkLinks, [canva], user.role);
    assert.deepEqual(item.artworkAttachments, [{ kind: 'file', fileId: 'file_art' }, { kind: 'link', ...canva }], user.role);
  }
});

test('an Express checkout without links runs no link check', async () => {
  const ctx = setup();
  const draft = await ctx.call('POST', '/express/drafts', draftBody([file]));
  const placed = await checkout(ctx, draft, async () => assert.fail('no check'));
  assert.equal(placed.status, 201);
  assert.deepEqual(publicOrderFor(ctx.store.orders[0], ctx.client, ctx.store).productionItems[0].artworkLinks, []);
});

test('an accept-first move to another shop keeps the checked links', async () => {
  const ctx = setup();
  const draft = await ctx.call('POST', '/express/drafts', draftBody([{ ...file, artworkLinks: [canva] }], { acceptFirst: true }));
  const placed = await checkout(ctx, draft, async () => ({ ok: true }), null);
  assert.equal(placed.status, 201);
  const order = ctx.store.orders.find(o => o.id === placed.body.order.id);
  assert.equal((await ctx.express('decline', { id: 'shop_a', role: 'supplier' }, order.id, { reason: 'Printer jammed' })).status, 200);
  const next = ctx.store.orders.find(o => o.id === order.expressOrder.reroute?.nextOrderId);
  assert.ok(next, 'moved to another shop');
  assert.notEqual(next.supplierId, 'shop_a');
  assert.deepEqual(ctx.store.orderLineItems.find(l => l.orderId === next.id).artworkLinks, [canva]);
  assert.deepEqual(publicOrderFor(next, { id: next.supplierId, role: 'supplier' }, ctx.store).productionItems[0].artworkLinks, [canva]);
});

test('a knock checks the draft links before it is sent', async () => {
  const ctx = setup();
  const draft = await ctx.call('POST', '/express/drafts', draftBody([{ ...file, artworkLinks: [canva] }], { acceptFirst: true }));
  const cartId = draft.body.cartId;
  await assert.rejects(prepareExpressKnockLinks({ store: ctx.store, user: ctx.client, cartId, checker: async () => ({ ok: false, access: 'sign_in_required', message: PRIVATE }) }),
    { code: 'artwork_link_check_failed' });
  const checked = [];
  await prepareExpressKnockLinks({ store: ctx.store, user: ctx.client, cartId, checker: async link => { checked.push(link.url); return { ok: true }; } });
  assert.deepEqual(checked, [canva.url]);
  // Another client's or an unknown draft is left to the knock route's own refusals.
  await prepareExpressKnockLinks({ store: ctx.store, user: { id: 'someone_else', role: 'client' }, cartId, checker: async () => assert.fail('no check') });
  await prepareExpressKnockLinks({ store: ctx.store, user: ctx.client, cartId: 'missing', checker: async () => assert.fail('no check') });
});
