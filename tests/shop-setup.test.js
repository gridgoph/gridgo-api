import assert from 'node:assert/strict';
import test from 'node:test';
import { hasOwnPaperPrices, nextManilaMidnight, setupProgress, waitingAssignment } from '../src/shop-setup.js';
import { appendAudit, finalizeAuditEntries } from '../src/audit.js';
import { expressCatalogOptions, expressRates } from '../src/express-orders.js';
import { approvedCatalogView } from '../src/catalog-review-state.js';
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

test('tables count filled rates only while enabled and do not inherit their derived base price', () => {
  const store = fixture();
  const item = store.catalogItems[0];
  Object.assign(item, { subcategoryCode: 'document_printing', pricingUnit: 'per_page',
    templateData: { addProductsServiceId: 'docs', addProductsExpress: 'documents' },
    expressPricing: { a4: { light: 560 } }, basePriceMinor: 560 });
  store.settings.addProducts = { enabled: false };
  assert.equal(hasOwnPaperPrices(store), false);
  store.settings.addProducts.enabled = true;
  assert.equal(hasOwnPaperPrices(store), true);
  item.expressPricing = {};
  assert.equal(hasOwnPaperPrices(store), false);
});

test('plans count their own saved size and ink even with custom option labels', () => {
  const store = fixture();
  const item = store.catalogItems[0];
  Object.assign(item, { subcategoryCode: 'blueprint_cad_plotting', pricingUnit: 'per_unit', basePriceMinor: 100,
    expressPricing: { plans: { whiteprint: { '24x36': { bw: 2000 } } } } });
  store.catalogOptionGroups.push({ id: 'ink', catalogItemId: item.id, kind: 'spec', name: 'Colour', required: true });
  store.catalogOptions.push({ id: 'ink-1', optionGroupId: 'ink', label: 'Custom ink', active: true });
  assert.equal(hasOwnPaperPrices(store), true);
  item.expressPricing = {};
  assert.equal(hasOwnPaperPrices(store), false);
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

function legacySignup(colours = ['bw'], savedAt = '2026-10-06T00:00:00.000Z', paper = 'a4', { finishing = {}, rates } = {}) {
  const store = fixture();
  store.taxonomy = defaultTaxonomy();
  if (rates === null) delete store.settings.expressRates;
  else if (rates) store.settings.expressRates = rates;
  const [service] = createSignupDocuments(store, 'supplier', {
    papers: [paper], colours, duplex: true, finishing,
    ...(paper === 'a3' ? { a3PricesMinor: { bw: 1200, colour: 2400 } } : {}),
  }, { id, at: AT });
  const item = store.catalogItems.find(row => row.supplierServiceId === service.id);
  const save = (method, path, body, user = actors.supplier) => routeSupplierCatalog({
    store, user, req: { method, headers: {} }, url: new URL(path, 'http://api.test'),
    readBody: async () => body, id, now: () => savedAt,
  });
  return { store, item, save };
}

function approvedLegacySignup(options) {
  const { store, item, save } = legacySignup(['bw', 'colour'], undefined, 'a4', options);
  item.reviewStatus = 'approved';
  store.catalogItemPhotos.push({ catalogItemId: item.id, fileId: 'photo_supplier', sortOrder: 0, createdAt: AT });
  const listing = '/me/catalog-items/' + item.id;
  const group = store.catalogOptionGroups.find(row => row.catalogItemId === item.id && row.name === 'Colour');
  const option = store.catalogOptions.find(row => row.optionGroupId === group.id);
  const patch = body => save('PATCH', listing, { expectedVersion: item.version, ...body });
  const editColour = body => save('PATCH', `/me/catalog-option-groups/${group.id}/options/${option.id}`,
    { expectedVersion: group.version, ...body });
  const rename = () => editColour({ label: 'Custom ink' });
  const remove = () => save('DELETE', listing + '/option-groups/' + group.id, { expectedVersion: group.version });
  const approve = async () => {
    assert.equal(item.reviewStatus, 'pending');
    const result = await save('POST', '/ops/catalog-reviews/' + item.id + '/decision',
      { expectedVersion: item.version, status: 'approved', photosUnbranded: true }, actors.ops);
    assert.equal(result.status, 200);
    assert.equal(Object.hasOwn(result.body.item, 'shopBasePriceSet'), false);
    assert.equal(item.approvedSnapshot, null);
  };
  return { store, item, patch, editColour, rename, remove, approve };
}

for (const action of ['rename', 'remove']) test('a pre-upgrade approved base at the other default survives colour ' + action, async () => {
  const setup = approvedLegacySignup();
  const { store, item, patch, approve } = setup;
  assert.equal(item.basePriceMinor, 300);
  assert.equal((await patch({ basePriceMinor: 500 })).status, 200);
  await approve();
  delete item.shopBasePriceSet; // Simulate a change approved before the price marker existed.
  assert.equal(hasOwnPaperPrices(store), true);
  assert.equal((await setup[action]()).status, 200);
  assert.equal(hasOwnPaperPrices(store), true);
  await approve();
  assert.equal(item.basePriceMinor, 500);
  assert.equal(hasOwnPaperPrices(store), true);
});

test('a first draft preserves an older base when the original colour group is deleted', async () => {
  const { store, item, remove, approve } = approvedLegacySignup();
  item.reviewStatus = 'pending';
  item.basePriceMinor = 500;
  await remove();
  assert.equal(item.approvedSnapshot, null);
  assert.equal(hasOwnPaperPrices(store), true);
  await approve();
  assert.equal(hasOwnPaperPrices(store), true);
});

test('a pre-upgrade pending rename retains the original approved variant through approval', async () => {
  const { store, item, rename, approve } = approvedLegacySignup();
  item.basePriceMinor = 500;
  await rename();
  delete item.shopBasePriceSet;
  assert.equal(hasOwnPaperPrices(store), true);
  await approve();
  assert.equal(hasOwnPaperPrices(store), true);
});

test('a platform change never makes a default into a saved base on colour edits', async () => {
  const { store, item, rename, approve } = approvedLegacySignup();
  const signup = { bwMinor: 300, colourMinor: 500 };
  store.auditLog.push({ action: 'settings.operational_update', at: '2026-10-05T01:00:00.000Z',
    before: { expressRates: signup } });
  store.settings.expressRates = { bwMinor: 400, colourMinor: 600 };
  await rename();
  await approve();
  assert.equal(Boolean(item.shopBasePriceSet), false);
  store.signupRates = new Map([[item.supplierServiceId, signup]]);
  assert.equal(hasOwnPaperPrices(store), false);
});

const changedRates = { bwMinor: 400, colourMinor: 600 };
for (const unrelatedFirst of [false, true]) test('implicit rates stay defaults after a settings change, unrelated first ' + unrelatedFirst, async () => {
  const { store, item, rename, approve, patch } = approvedLegacySignup({ rates: null });
  const change = (values, at) => {
    const previous = store.settings;
    store.settings = { ...previous, expressRates: expressRates(previous), ...values };
    appendAudit(store, { action: 'settings.operational_update', entityType: 'settings',
      detail: { previous, current: store.settings } }, { id, at });
  };
  if (unrelatedFirst) change({ issueWindowHours: 48 }, '2026-10-05T01:00:00.000Z');
  change({ expressRates: changedRates }, '2026-10-05T02:00:00.000Z');
  assert.equal(hasOwnPaperPrices(store), false);
  finalizeAuditEntries(store);
  store.auditLog = JSON.parse(JSON.stringify(store.auditLog));
  assert.equal(Object.hasOwn(store.auditLog[0].before, 'expressRates'), false);
  assert.equal(hasOwnPaperPrices(store), false);
  await rename();
  await approve();
  assert.equal(Boolean(item.shopBasePriceSet), false);
  assert.equal(hasOwnPaperPrices(store), false);
  await patch({ basePriceMinor: changedRates.bwMinor });
  assert.equal(hasOwnPaperPrices(store), true);
});

test('without a later settings change, signup uses the configured pair', async () => {
  const { store, item, rename, approve } = approvedLegacySignup({ rates: changedRates });
  assert.equal(item.basePriceMinor, changedRates.bwMinor);
  assert.equal(hasOwnPaperPrices(store), false);
  await rename();
  await approve();
  assert.equal(Boolean(item.shopBasePriceSet), false);
  store.signupRates = new Map([[item.supplierServiceId, null]]);
  assert.equal(hasOwnPaperPrices(store), false);
});

test('removing and restoring an option price never marks the generated base as saved', async () => {
  const { store, item, editColour, remove, approve } = approvedLegacySignup();
  for (const priceModifierMinor of [125, 0, 125]) {
    await editColour({ label: 'Custom ink', priceModifierMinor });
    assert.equal(hasOwnPaperPrices(store), priceModifierMinor > 0);
    await approve();
    assert.equal(hasOwnPaperPrices(store), priceModifierMinor > 0);
  }
  await remove();
  assert.equal(hasOwnPaperPrices(store), false);
  await approve();
  assert.equal(Boolean(item.shopBasePriceSet), false);
  assert.equal(hasOwnPaperPrices(store), false);
});

const tiers = { a4: { bw: 700, light: 800, full: 1000 } };
test('saved tiers survive a custom label and group removal, and clearing them restores the missing step', async () => {
  const { store, item, patch, rename, remove, approve } = approvedLegacySignup();
  const live = () => approvedCatalogView(store).catalogItems.find(row => row.id === item.id);
  assert.equal((await patch({ expressPricing: tiers })).status, 200);
  assert.equal(hasOwnPaperPrices(store), true);
  assert.equal(live().expressPricing, undefined);
  await rename();
  assert.equal(hasOwnPaperPrices(store), true);
  await approve();
  assert.deepEqual(live().expressPricing, tiers);
  assert.equal(hasOwnPaperPrices(store), true);
  await patch({ expressPricing: null });
  assert.deepEqual(live().expressPricing, tiers);
  assert.equal(hasOwnPaperPrices(store), false);
  await approve();
  assert.equal(hasOwnPaperPrices(store), false);
  await patch({ expressPricing: tiers });
  await remove();
  assert.equal(hasOwnPaperPrices(store), true);
  await approve();
  assert.equal(hasOwnPaperPrices(store), true);
  await patch({ expressPricing: {} });
  assert.equal(hasOwnPaperPrices(store), false);
  assert.equal(Boolean(item.shopBasePriceSet), false);
});

test('a base changed while tiers are set survives clearing the tiers and removing the colour', async () => {
  const { store, patch, remove, approve } = approvedLegacySignup();
  await patch({ expressPricing: tiers });
  await remove();
  await patch({ basePriceMinor: 500 });
  await approve();
  await patch({ expressPricing: null });
  assert.equal(hasOwnPaperPrices(store), true);
  await approve();
  assert.equal(hasOwnPaperPrices(store), true);
  await patch({ basePriceMinor: 0 });
  assert.equal(hasOwnPaperPrices(store), false);
  await approve();
  assert.equal(hasOwnPaperPrices(store), false);
  await patch({ basePriceMinor: 500 });
  await approve();
  assert.equal(hasOwnPaperPrices(store), true);
});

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
  delete item.shopBasePriceSet;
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

for (const explicitTiers of [false, true]) {
  test('a separate document listing keeps its saved price through colour review, tiers ' + explicitTiers, async () => {
    const { store, item, save } = legacySignup(['bw', 'colour']);
    const added = await save('POST', '/me/catalog-items', { supplierServiceId: item.supplierServiceId,
      subcategoryCode: 'document_printing', name: 'Separate print', pricingUnit: 'per_page', basePriceMinor: 987,
      ...(explicitTiers ? { expressPricing: tiers } : {}) });
    assert.equal(added.status, 201);
    const extra = store.catalogItems.find(row => row.id === added.body.item.id);
    if (explicitTiers) assert.deepEqual(extra.expressPricing, tiers);
    store.catalogItemPhotos.push({ catalogItemId: extra.id, fileId: 'photo_supplier', sortOrder: 0, createdAt: AT });
    const created = await save('POST', '/me/catalog-items/' + extra.id + '/option-groups', {
      expectedVersion: extra.version, name: 'Colour', kind: 'spec', required: true, options: [{ label: 'B&W' }],
    });
    assert.equal(created.status, 201);
    const approve = async () => {
      const response = await save('POST', '/ops/catalog-reviews/' + extra.id + '/decision',
        { expectedVersion: extra.version, status: 'approved', photosUnbranded: true }, actors.ops);
      assert.equal(response.status, 200);
    };
    await approve();
    assert.equal(hasOwnPaperPrices(store), true);
    const { group } = created.body;
    const edit = await save('PATCH', '/me/catalog-option-groups/' + group.id + '/options/' + group.options[0].id,
      { expectedVersion: group.version, label: 'Custom ink' });
    assert.equal(edit.status, 200);
    assert.equal(hasOwnPaperPrices(store), true);
    await approve();
    assert.equal(hasOwnPaperPrices(store), true);
    assert.equal(extra.basePriceMinor, 987);
  });
}

const colourTable = prices => ({ sizes: [{ paperSize: 'A4', tierSet: 'large_format', prices }] });
const rush = { label: 'Rush', turnaroundMinutes: 30 };

for (const [name, rates, clear] of [
  ['colour', { pricedByColour: true, colourPricing: colourTable({ up_to_25: 750 }) },
    { colourPricing: colourTable({ up_to_25: null }) }],
  ['volume', { priceTiers: [{ minQuantity: 1, unitPriceMinor: 550 }] }, { priceTiers: [] }],
  ['speed', { speedTiers: [{ ...rush, priceMinor: 850 }] }, { speedTiers: [{ ...rush, surchargeMinor: 850 }] }],
]) test('a zero-base document counts its saved ' + name + ' rate only until cleared', async () => {
  const { store, item, patch, approve } = approvedLegacySignup();
  await patch({ express: false, basePriceMinor: 0 });
  assert.equal(hasOwnPaperPrices(store), false);
  await patch(rates);
  assert.equal(hasOwnPaperPrices(store), true);
  await approve();
  assert.equal(hasOwnPaperPrices(store), true);
  await patch(clear);
  assert.equal(hasOwnPaperPrices(store), false);
  assert.equal(item.basePriceMinor, 0);
  assert.equal(hasOwnPaperPrices(approvedCatalogView(store)), true);
});

test('only enabled colour tables supply sheet prices, including an explicitly free tier', async () => {
  const { store, patch } = approvedLegacySignup();
  await patch({ express: false, basePriceMinor: 0, colourPricing: colourTable({ none: 600 }) });
  assert.equal(hasOwnPaperPrices(store), false);
  await patch({ pricedByColour: true, colourPricing: colourTable({ none: 0 }) });
  assert.equal(hasOwnPaperPrices(store), true);
  await patch({ colourPricing: colourTable({}), basePriceMinor: 800,
    priceTiers: [{ minQuantity: 1, unitPriceMinor: 700 }], speedTiers: [{ ...rush, priceMinor: 900 }] });
  assert.equal(hasOwnPaperPrices(store), false);
});

test('volume rates count at any orderable quantity, including a break below the minimum', async () => {
  const { store, patch } = approvedLegacySignup();
  const first = { minQuantity: 1, unitPriceMinor: 500 };
  const next = { minQuantity: 10, unitPriceMinor: 0 };
  await patch({ basePriceMinor: 0, minimumOrderQuantity: 10, priceTiers: [first] });
  assert.equal(hasOwnPaperPrices(store), true);
  await patch({ priceTiers: [first, next] });
  assert.equal(hasOwnPaperPrices(store), false);
  await patch({ priceTiers: [first, next, { minQuantity: 20, unitPriceMinor: 400 }] });
  assert.equal(hasOwnPaperPrices(store), true);
});

test('a flat rush fee alone cannot price a page or confirm an unchanged signup default', async () => {
  const { store, patch } = approvedLegacySignup();
  await patch({ speedTiers: [{ ...rush, surchargeMinor: 400 }] });
  assert.equal(hasOwnPaperPrices(store), false);
  await patch({ basePriceMinor: 0 });
  assert.equal(hasOwnPaperPrices(store), false);
});

test('the supplier profile omits the internal week marker without clearing it on edits', async () => {
  const { store, save } = legacySignup();
  const profile = store.supplierProfiles.find(row => row.userId === 'supplier');
  profile.weekFromDefault = true;
  for (const method of ['GET', 'PATCH']) {
    const response = await save(method, '/me/supplier-profile', { expectedVersion: 1, pickupAvailable: false });
    assert.equal(response.status, 200);
    assert.equal(Object.hasOwn(response.body.profile, 'weekFromDefault'), false);
    assert.equal(profile.weekFromDefault, true);
  }
});

test('an approved per-page spec can supply the entire price until removed', async () => {
  const { store, item, save } = legacySignup(['bw', 'colour']);
  const added = await save('POST', '/me/catalog-items', { supplierServiceId: item.supplierServiceId,
    subcategoryCode: 'document_printing', name: 'Separate print', pricingUnit: 'per_page', basePriceMinor: 0,
    express: true, printLayouts: ['fit_to_paper'] });
  const extra = store.catalogItems.find(row => row.id === added.body.item.id);
  assert.equal(hasOwnPaperPrices(store), false);
  store.catalogItemPhotos.push({ catalogItemId: extra.id, fileId: 'photo_supplier', sortOrder: 0, createdAt: AT });
  const { body: { group } } = await save('POST', '/me/catalog-items/' + extra.id + '/option-groups', {
    expectedVersion: extra.version, name: 'Colour', kind: 'spec', required: true,
    options: [{ label: 'B&W', priceModifierMinor: 987 }],
  });
  const approve = async () => {
    const result = await save('POST', '/ops/catalog-reviews/' + extra.id + '/decision',
      { expectedVersion: extra.version, status: 'approved', photosUnbranded: true }, actors.ops);
    assert.equal(result.status, 200);
  };
  await approve();
  assert.equal(expressCatalogOptions(store, extra, { paper: 'a4', colour: 'bw', sides: 'one' }, { ownPrice: true }).rateMinor, 987);
  assert.equal(hasOwnPaperPrices(store), true);
  const path = '/me/catalog-option-groups/' + group.id + '/options/' + group.options[0].id;
  const edit = async (body, method = 'PATCH') => {
    const result = await save(method, path, { expectedVersion: group.version, ...body });
    assert.equal(result.status, 200);
    group.version = result.body.groupVersion;
  };
  await edit({ label: 'Custom ink' });
  assert.equal(hasOwnPaperPrices(store), true);
  await approve();
  assert.equal(hasOwnPaperPrices(store), true);
  await edit({ active: false });
  assert.equal(hasOwnPaperPrices(store), false);
  await edit({ active: true, priceModifierMinor: 0, priceMultiplierBps: 20000 });
  assert.equal(hasOwnPaperPrices(store), false);
  await edit({ priceModifierMinor: 987, priceMultiplierBps: null });
  assert.equal(hasOwnPaperPrices(store), true);
  await edit({}, 'DELETE');
  assert.equal(hasOwnPaperPrices(store), false);
});

test('a zero base does not turn a discount, a multiplier or an add-on into a paper price', () => {
  const { store, item } = legacySignup();
  item.basePriceMinor = 0;
  const group = store.catalogOptionGroups.find(row => row.catalogItemId === item.id);
  const option = store.catalogOptions.find(row => row.optionGroupId === group.id);
  option.priceMultiplierBps = 20000;
  assert.equal(hasOwnPaperPrices(store), false);
  option.priceMultiplierBps = null;
  option.priceModifierMinor = -125;
  assert.equal(hasOwnPaperPrices(store), false);
  option.priceModifierMinor = 125;
  assert.equal(hasOwnPaperPrices(store), true);
  group.kind = 'addon';
  assert.equal(hasOwnPaperPrices(store), false);
});

for (const older of [false, true]) test('photo paper at the colour default counts until its listing is deleted, older ' + older, async () => {
  const { store, item, save } = legacySignup(['bw', 'colour'], undefined, 'a4',
    { finishing: { binding: 500, photo_paper: 500 } });
  const photo = store.catalogItems.find(row => row.supplierServiceId === item.supplierServiceId && row.pricingUnit === 'per_page' && !row.express);
  const listing = '/me/catalog-items/' + photo.id;
  if (older) delete photo.shopBasePriceSet;
  else assert.equal(photo.shopBasePriceSet, true);
  assert.equal(hasOwnPaperPrices(store), true);
  const renamed = await save('PATCH', listing, { expectedVersion: photo.version, name: 'Glossy print', basePriceMinor: 500 });
  assert.equal(renamed.status, 200);
  assert.equal(Object.hasOwn(renamed.body.item, 'shopBasePriceSet'), false);
  assert.equal(hasOwnPaperPrices(store), true);
  const group = store.catalogOptionGroups.find(row => row.catalogItemId === photo.id);
  assert.equal((await save('DELETE', listing + '/option-groups/' + group.id, { expectedVersion: group.version })).status, 200);
  assert.equal(photo.shopBasePriceSet, true);
  assert.equal(hasOwnPaperPrices(store), true);
  assert.equal((await save('DELETE', listing, { expectedVersion: photo.version })).status, 200);
  assert.equal(hasOwnPaperPrices(store), false);
});

for (const rename of ['group', 'option']) test('older photo paper survives a prior ' + rename + ' rename and approval', async () => {
  const { store, save } = legacySignup(['bw', 'colour'], undefined, 'a4', { finishing: { photo_paper: 300 } });
  const photo = store.catalogItems.at(-1);
  const group = store.catalogOptionGroups.find(row => row.catalogItemId === photo.id);
  const option = store.catalogOptions.find(row => row.optionGroupId === group.id);
  const edit = rename === 'group'
    ? await save('PATCH', '/me/catalog-items/' + photo.id + '/option-groups/' + group.id, { expectedVersion: group.version, name: 'Finish' })
    : await save('PATCH', '/me/catalog-option-groups/' + group.id + '/options/' + option.id, { expectedVersion: group.version, label: 'Glossy' });
  assert.equal(edit.status, 200);
  delete photo.shopBasePriceSet;
  assert.equal(hasOwnPaperPrices(store), true);
  store.catalogItemPhotos.push({ catalogItemId: photo.id, fileId: 'photo_supplier', sortOrder: 0, createdAt: AT });
  const approved = await save('POST', '/ops/catalog-reviews/' + photo.id + '/decision',
    { expectedVersion: photo.version, status: 'approved', photosUnbranded: true }, actors.ops);
  assert.equal(approved.status, 200);
  assert.equal(photo.shopBasePriceSet, true);
  assert.equal(hasOwnPaperPrices(store), true);
  await save('PATCH', '/me/catalog-items/' + photo.id, { expectedVersion: photo.version, basePriceMinor: 0 });
  assert.equal(hasOwnPaperPrices(store), false);
});

test('a default renamed Service after photo paper was removed is still a default', async () => {
  const { store, item, save } = legacySignup(['bw', 'colour'], undefined, 'a4', { finishing: { photo_paper: 300 } });
  const photo = store.catalogItems.at(-1);
  await save('DELETE', '/me/catalog-items/' + photo.id, { expectedVersion: photo.version });
  for (const group of store.catalogOptionGroups.filter(row => row.catalogItemId === item.id)) {
    const path = '/me/catalog-items/' + item.id + '/option-groups/' + group.id;
    const method = group.name === 'Sides' ? 'PATCH' : 'DELETE';
    const result = await save(method, path, { expectedVersion: group.version, name: 'Service' });
    assert.equal(result.status, 200);
  }
  assert.equal(hasOwnPaperPrices(store), false);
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
