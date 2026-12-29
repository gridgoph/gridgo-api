import assert from 'node:assert/strict';
import test from 'node:test';
import { hasOwnPaperPrices, nextManilaMidnight, setupProgress, waitingAssignment } from '../src/shop-setup.js';
import { createSignupDocuments } from '../src/document-capabilities.js';
import { AT, fixture, id } from './fixtures/reschedule.js';

test('the checklist skips any combination of saved facts and stops when complete', () => {
  const keys = ['hours', 'prices', 'payoutQr', 'photo'];
  for (let mask = 0; mask < 16; mask++) {
    const facts = Object.fromEntries(keys.map((key, i) => [key, Boolean(mask & (1 << i))]));
    const setup = setupProgress('shop', { ...facts, jobWaiting: false }, AT);
    const missing = keys.filter(key => !facts[key]);
    assert.deepEqual(setup.steps.filter(step => !step.done).map(step => step.key), missing);
    assert.equal(setup.current, missing[0] ?? null);
    assert.equal(setup.currentNumber, missing.length ? keys.indexOf(missing[0]) + 1 : null);
    assert.equal(setup.completed, 4 - missing.length);
    assert.equal(setup.complete, !missing.length);
    assert.equal(setup.show, Boolean(missing.length));
    assert.equal(setupProgress('shop', { ...facts, jobWaiting: true }, AT).show, false);
  }
});

test('remind later expires exactly at midnight in Manila, even across a year boundary', () => {
  const now = '2026-12-31T15:59:59.999Z';
  const snoozedUntil = nextManilaMidnight(now);
  assert.equal(snoozedUntil, '2026-12-31T16:00:00.000Z');
  assert.equal(setupProgress('s', { snoozedUntil }, now).show, false);
  assert.equal(setupProgress('s', { snoozedUntil }, snoozedUntil).show, true);
  assert.equal(nextManilaMidnight(snoozedUntil), '2027-01-01T16:00:00.000Z');
});

test('only released work awaiting a response suppresses the automatic sheet', () => {
  const order = { supplierId: 's', state: 'supplier_assigned' };
  assert.ok(waitingAssignment(order, AT));
  assert.ok(!waitingAssignment({ ...order, fileCheck: { status: 'pending' } }, AT));
  const express = { ...order, expressOrder: { acceptFlow: 2 } };
  for (const [status, waiting] of [['pending', true], ['discussing', true], ['withdrawn', false], ['accepted', false]]) {
    assert.equal(waitingAssignment({ ...express, shopAcceptance: { status } }, AT), waiting);
  }
  assert.ok(!waitingAssignment({ ...express, shopAcceptance: { status: 'pending', deadlineAt: AT } }, AT));
});

test('shop-set paper prices exclude unrelated or private quote products and disabled scan fees', () => {
  const store = fixture();
  assert.equal(hasOwnPaperPrices(store), false);
  const item = store.catalogItems[0];
  Object.assign(item, { subcategoryCode: 'document_printing', pricingUnit: 'per_page' });
  assert.equal(hasOwnPaperPrices(store), true);
  item.quoteRequestId = 'private';
  assert.equal(hasOwnPaperPrices(store), false);
  store.supplierScanCopyServices.push({ enabled: false, scanFeesMinor: { a4: 500 } });
  assert.equal(hasOwnPaperPrices(store), false);
  store.supplierScanCopyServices[0].enabled = true;
  assert.equal(hasOwnPaperPrices(store), true);
  store.supplierScanCopyServices[0].scanFeesMinor.a4 = 0;
  assert.equal(hasOwnPaperPrices(store), true);
});

test('old signups generated from platform rates do not complete the own-prices step', () => {
  const store = fixture();
  const documents = { papers: ['a4'], colours: ['bw', 'colour'], duplex: true, finishing: {} };
  createSignupDocuments(store, 'supplier', documents, { id, at: AT });
  assert.equal(hasOwnPaperPrices(store), false);
  createSignupDocuments(store, 'supplier', { ...documents, papers: ['a3'], a3PricesMinor: { bw: 1200, colour: 2400 } },
    { id, at: AT });
  assert.equal(hasOwnPaperPrices(store), true);
});
