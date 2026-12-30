import assert from 'node:assert/strict';
import test from 'node:test';
import { hasOwnPaperPrices, nextManilaMidnight, setupProgress, waitingAssignment } from '../src/shop-setup.js';
import { routeSupplierCatalog } from '../src/catalog-routes.js';
import { defaultTaxonomy } from '../src/taxonomy.js';
import { createSignupDocuments } from '../src/document-capabilities.js';
import { actors, AT, fixture, id } from './fixtures/reschedule.js';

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
  for (const [status, waiting] of [['pending', true], ['discussing', false], ['withdrawn', false], ['accepted', false]]) {
    assert.equal(waitingAssignment({ ...express, shopAcceptance: { status } }, AT), waiting);
  }
  assert.ok(!waitingAssignment({ ...express, shopAcceptance: { status: 'pending', deadlineAt: AT } }, AT));
});

test('only a live Express discussion awaiting the shop hides setup', () => {
  const order = { state: 'supplier_assigned', supplierId: 'supplier',
    shopAcceptance: { status: 'discussing', supplierId: 'supplier', deadlineAt: AT },
    expressOrder: { acceptFlow: 2, priceDiscussion: { status: 'discussing', supplierId: 'supplier',
      deadlineAt: new Date(Date.parse(AT) + 1).toISOString() } } };
  const discussion = order.expressOrder.priceDiscussion;
  assert.equal(waitingAssignment(order, AT), true);
  assert.equal(waitingAssignment(order, discussion.deadlineAt), false);
  for (const status of ['price_sent', 'timed_out', 'agreed']) {
    discussion.status = status;
    assert.equal(waitingAssignment(order, AT), false, status);
  }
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

function legacySignup(colours = ['bw'], savedAt = '2026-10-06T00:00:00.000Z', paper = 'a4') {
  const store = fixture();
  store.taxonomy = defaultTaxonomy();
  const [service] = createSignupDocuments(store, 'supplier', {
    papers: [paper], colours, duplex: true, finishing: {},
    ...(paper === 'a3' ? { a3PricesMinor: { bw: 1200, colour: 2400 } } : {}),
  }, { id, at: AT });
  const item = store.catalogItems.find(row => row.supplierServiceId === service.id);
  const save = (method, path, body) => routeSupplierCatalog({
    store, user: actors.supplier, req: { method, headers: {} }, url: new URL(path, 'http://api.test'),
    readBody: async () => body, id, now: () => savedAt,
  });
  return { store, item, save };
}

for (const [label, code, price] of [
  ['Black and white', 'bw', 500], ['Monochrome', 'bw', 500], ['B/W', 'bw', 500],
  ['Full Color', 'colour', 300], ['Colour print', 'colour', 300],
]) test('a saved ' + label + ' price can equal the other signup default', async () => {
  const { store, save } = legacySignup(['bw', 'colour']);
  const item = store.catalogItems.find(row => row.basePriceMinor === (code === 'bw' ? 300 : 500));
  const group = store.catalogOptionGroups.find(row => row.catalogItemId === item.id && row.name === 'Colour');
  const option = store.catalogOptions.find(row => row.optionGroupId === group.id);
  assert.equal((await save('PATCH', `/me/catalog-option-groups/${group.id}/options/${option.id}`,
    { expectedVersion: option.version, label })).status, 200);
  assert.equal(hasOwnPaperPrices(store), false);
  assert.equal((await save('PATCH', '/me/catalog-items/' + item.id,
    { expectedVersion: item.version, basePriceMinor: price })).status, 200);
  assert.equal(hasOwnPaperPrices(store), true);
});

test('a deleted colour group cannot hide a saved change to the other signup rate', async () => {
  const { store, item, save } = legacySignup(['bw', 'colour']);
  const group = store.catalogOptionGroups.find(row => row.catalogItemId === item.id && row.name === 'Colour');
  const path = '/me/catalog-items/' + item.id;
  assert.equal((await save('DELETE', path + '/option-groups/' + group.id, { expectedVersion: group.version })).status, 200);
  assert.equal(hasOwnPaperPrices(store), false);
  assert.equal((await save('PATCH', path, { expectedVersion: item.version, basePriceMinor: 500 })).status, 200);
  assert.equal(item.approvedSnapshot, null);
  assert.equal(hasOwnPaperPrices(store), true);
});

test('an older pending price change can be identified from its approved snapshot', async () => {
  const { store, item, save } = legacySignup(['bw', 'colour']);
  item.reviewStatus = 'approved';
  const group = store.catalogOptionGroups.find(row => row.catalogItemId === item.id && row.name === 'Colour');
  await save('DELETE', `/me/catalog-items/${item.id}/option-groups/${group.id}`, { expectedVersion: group.version });
  assert.equal(hasOwnPaperPrices(store), false);
  item.basePriceMinor = 500;
  assert.equal(hasOwnPaperPrices(store), true);
  assert.equal(item.approvedSnapshot.item.basePriceMinor, 300);
});

for (const label of ['Colour', 'Custom ink']) test('renaming B&W to ' + label + ' alone leaves the signup price unchanged', async () => {
  const { store, item, save } = legacySignup(['bw', 'colour']);
  const group = store.catalogOptionGroups.find(row => row.catalogItemId === item.id && row.name === 'Colour');
  const option = store.catalogOptions.find(row => row.optionGroupId === group.id);
  assert.equal((await save('PATCH', `/me/catalog-option-groups/${group.id}/options/${option.id}`,
    { expectedVersion: group.version, label })).status, 200);
  assert.equal(hasOwnPaperPrices(store), false);
  const patch = basePriceMinor => save('PATCH', '/me/catalog-items/' + item.id, { expectedVersion: item.version, basePriceMinor });
  assert.equal((await patch(300)).status, 200);
  assert.equal(hasOwnPaperPrices(store), false);
  assert.equal((await patch(500)).status, 200);
  assert.equal(hasOwnPaperPrices(store), true);
});

for (const paper of ['a4', 'a3']) test('older ' + paper + ' shop prices count after a custom colour label', async () => {
  const { store, item, save } = legacySignup(['bw'], AT, paper);
  if (paper === 'a4') item.basePriceMinor = 987; // An ordinary edit saved before price evidence was recorded.
  const amount = paper === 'a4' ? 987 : 1200;
  assert.equal(item.basePriceMinor, amount);
  assert.equal(hasOwnPaperPrices(store), true);
  const group = store.catalogOptionGroups.find(row => row.catalogItemId === item.id && row.name === 'Colour');
  const option = store.catalogOptions.find(row => row.optionGroupId === group.id);
  assert.equal((await save('PATCH', `/me/catalog-option-groups/${group.id}/options/${option.id}`,
    { expectedVersion: group.version, label: 'Custom ink' })).status, 200);
  assert.equal(item.basePriceMinor, amount);
  assert.equal(hasOwnPaperPrices(store), true);
});

for (const patch of [{ priceModifierMinor: 125 }, { priceMultiplierBps: 12500 }]) {
  test('a shop price survives renaming its colour option with ' + Object.keys(patch)[0], async () => {
    const { store, item, save } = legacySignup();
    const group = store.catalogOptionGroups.find(row => row.catalogItemId === item.id && row.name === 'Colour');
    const option = store.catalogOptions.find(row => row.optionGroupId === group.id);
    const update = body => save('PATCH', `/me/catalog-option-groups/${group.id}/options/${option.id}`,
      { expectedVersion: group.version, ...body });
    assert.equal((await update(patch)).status, 200);
    assert.equal(hasOwnPaperPrices(store), true);
    assert.equal((await update({ label: 'Custom ink' })).status, 200);
    assert.equal(hasOwnPaperPrices(store), true);
    assert.equal((await update({ priceModifierMinor: 0, priceMultiplierBps: 10000 })).status, 200);
    assert.equal(hasOwnPaperPrices(store), false);
  });
}

test('a separate listing saved at signup time still counts at the default rate', async () => {
  const { store, item, save } = legacySignup(['bw', 'colour'], AT);
  const response = await save('POST', '/me/catalog-items', { supplierServiceId: item.supplierServiceId,
    subcategoryCode: 'document_printing', name: 'Separate print', pricingUnit: 'per_page', basePriceMinor: 300 });
  assert.equal(response.status, 201);
  assert.equal(hasOwnPaperPrices(store), true);
});

test('editing the generated rate counts even while its approved price remains unchanged', async () => {
  const { store, item, save } = legacySignup();
  item.reviewStatus = 'approved';
  const patch = body => save('PATCH', '/me/catalog-items/' + item.id, { expectedVersion: item.version, ...body });
  assert.equal(item.basePriceMinor, 300);
  await patch({ name: 'Renamed print' });
  assert.equal(hasOwnPaperPrices(store), false);
  await patch({ basePriceMinor: 987 });
  assert.equal(hasOwnPaperPrices(store), true);
  assert.equal(item.basePriceMinor, 987);
  assert.equal(item.approvedSnapshot.item.basePriceMinor, 300);
});

test('a separate listing on the same service counts even at the platform rate', async () => {
  const { store, item, save } = legacySignup();
  await save('POST', '/me/catalog-items', { supplierServiceId: item.supplierServiceId,
    subcategoryCode: 'document_printing', name: 'Separate print', pricingUnit: 'per_page', basePriceMinor: 300 });
  assert.equal(hasOwnPaperPrices(store), true);
  assert.equal(item.basePriceMinor, 300);
});

test('a saved option rate counts on a generated listing', () => {
  const { store, item } = legacySignup();
  const group = store.catalogOptionGroups.find(row => row.catalogItemId === item.id && row.name === 'Paper size');
  store.catalogOptions.find(row => row.optionGroupId === group.id).priceModifierMinor = 125;
  assert.equal(hasOwnPaperPrices(store), true);
});

for (const [name, method, change] of [
  ['Paper size', 'DELETE', {}],
  ['Colour', 'PATCH', { name: 'Ink', required: false }],
  ['Colour', 'DELETE', {}],
]) test(method + ' on ' + name + ' alone leaves a generated price incomplete', async () => {
  const { store, item, save } = legacySignup();
  const group = store.catalogOptionGroups.find(row => row.catalogItemId === item.id && row.name === name);
  const result = await save(method, `/me/catalog-items/${item.id}/option-groups/${group.id}`,
    { expectedVersion: group.version, ...change });
  assert.equal(result.status, 200);
  assert.equal(hasOwnPaperPrices(store), false);
  await save('PATCH', '/me/catalog-items/' + item.id, { expectedVersion: item.version, basePriceMinor: 987 });
  assert.equal(hasOwnPaperPrices(store), true);
});

for (const [label, patch, done] of [
  ['a doubled price', { priceMultiplierBps: 20000 }, true],
  ['an unchanged multiplier', { priceMultiplierBps: 10000 }, false],
  ['an unbound A4 label', { specBinding: null }, false],
  ['an unbound A4 label with a discount', { specBinding: null, priceMultiplierBps: 7500 }, true],
]) test('a legacy size option with ' + label + ' reflects the saved price', async () => {
  const { store, item, save } = legacySignup();
  const group = store.catalogOptionGroups.find(row => row.catalogItemId === item.id && row.name === 'Paper size');
  const option = store.catalogOptions.find(row => row.optionGroupId === group.id);
  assert.equal(hasOwnPaperPrices(store), false);
  await save('PATCH', `/me/catalog-option-groups/${group.id}/options/${option.id}`,
    { expectedVersion: option.version, ...patch });
  assert.equal(hasOwnPaperPrices(store), done);
});
