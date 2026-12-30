import test from 'node:test';
import assert from 'node:assert/strict';
import { actors, id } from './fixtures/reschedule.js';
import { at, legacyPaperListing, legacyPlanRequest, paperFixture, request } from './fixtures/paper-prices.js';
import { PAPER_PREVIEW } from '../src/paper-eligibility.js';
import { createExpressDraft } from '../src/order-match-routes.js';
import { knockPricing } from '../src/express-knocks.js';
import { draftBody } from '../src/express-accept-first.js';
import { createExpressSnapshot } from '../src/express-orders.js';

const file = { ...legacyPlanRequest.files[0], fileId: 'pages', paper: 'long' };

test('legacy pay-at-checkout preview uses the shop option price and released drafts retain platform rates', () => {
  for (const preview of [false, true]) {
    const store = paperFixture();
    legacyPaperListing(store, 'documents');
    store[PAPER_PREVIEW] = preview;
    createExpressDraft(store, actors.client, { ...request(file), acceptFirst: false, supplierId: 'supplier' }, id, at);
    assert.equal(store.cartLines[0].expressPrint.rateMinor, preview ? 500 : 300);
  }
});

test('preview Knock and reroute retain a non-default stock or exclude the listing', () => {
  const store = paperFixture();
  const item = legacyPaperListing(store, 'documents');
  const group = { ...store.catalogOptionGroups.find(g => g.catalogItemId === item.id),
    id: id('cog'), name: 'Paper stock', sortOrder: 2 };
  store.catalogOptionGroups.push(group);
  for (const [i, label] of ['Plain', 'Premium'].entries()) {
    store.catalogOptions.push({ id: id('cop'), optionGroupId: group.id, label, active: true,
      priceModifierMinor: i * 500, sortOrder: i });
  }
  store[PAPER_PREVIEW] = true;
  createExpressDraft(store, actors.client, { ...request({ ...file, paperStock: 'Premium' }), supplierId: 'supplier' }, id, at);
  const cart = store.carts[0], lines = store.cartLines;
  const order = { fulfillmentMode: 'pickup', expressOrder: createExpressSnapshot(cart, lines, at) };
  delete store[PAPER_PREVIEW];
  assert.equal(draftBody(order).files[0].paperStock, 'Premium');
  const price = () => knockPricing(store, actors.client, cart, lines, 'supplier', at);
  assert.equal(price().listPriceMinor, 3 * 1000);
  store.catalogOptions.at(-1).active = false;
  assert.equal(price(), null);
  store.catalogOptionGroups = store.catalogOptionGroups.filter(g => g.id !== group.id);
  assert.equal(price(), null);
});
