import test from 'node:test';
import assert from 'node:assert/strict';
import { expressPriceSettings } from '../src/express.js';
import { activeServiceStops, coversProduct, keepStopBeforeShopChange, lineScope, liveLineScope, recordServiceStop } from '../src/service-stops.js';
import { defaultTaxonomy } from '../src/taxonomy.js';

const taxonomy = defaultTaxonomy();
const family = code => taxonomy.subcategories.find(row => row.code === code);
// The product family each Ask price request needs, from the real configs.
const requests = {
  Documents: family(expressPriceSettings('documents').subcategoryCode),
  A3: family(expressPriceSettings('documents', 'a3').subcategoryCode),
  Booklets: family('booklets'),
  Plans: family(expressPriceSettings('plans').subcategoryCode),
};

// One answer for stops and live lines alike: a holder is { categoryCode, subcategoryCodes }.
const holders = {
  'Documents line': { categoryCode: 'document_publication', subcategoryCodes: ['document_printing'] },
  'Booklets-only line': { categoryCode: 'document_publication', subcategoryCodes: ['booklets'] },
  'Documents and Booklets line': { categoryCode: 'document_publication', subcategoryCodes: ['booklets', 'document_printing'] },
  'legacy broad document line': { categoryCode: 'document_publication', subcategoryCodes: null },
  'Plans line': { categoryCode: 'specialized_prototyping', subcategoryCodes: ['blueprint_cad_plotting'] },
  '3D-only line': { categoryCode: 'specialized_prototyping', subcategoryCodes: ['three_d_printing_scale_models'] },
  'legacy broad prototyping line': { categoryCode: 'specialized_prototyping', subcategoryCodes: null },
  'legacy alias line': { categoryCode: 'large_format', subcategoryCodes: null },
  'deleted line of unknown category': { categoryCode: null, subcategoryCodes: null },
  'live line with no published listing': { categoryCode: 'document_publication', subcategoryCodes: [] },
};

const expected = {
  'Documents line': { Documents: true, A3: true, Booklets: false, Plans: false },
  'Booklets-only line': { Documents: false, A3: false, Booklets: true, Plans: false },
  'Documents and Booklets line': { Documents: true, A3: true, Booklets: true, Plans: false },
  'legacy broad document line': { Documents: true, A3: true, Booklets: true, Plans: false },
  'Plans line': { Documents: false, A3: false, Booklets: false, Plans: true },
  '3D-only line': { Documents: false, A3: false, Booklets: false, Plans: false },
  'legacy broad prototyping line': { Documents: false, A3: false, Booklets: false, Plans: true },
  'legacy alias line': { Documents: false, A3: false, Booklets: false, Plans: false },
  'deleted line of unknown category': { Documents: true, A3: true, Booklets: true, Plans: true },
  'live line with no published listing': { Documents: false, A3: false, Booklets: false, Plans: false },
};

test('One coverage answer for stops and live lines across Documents, A3, Booklets and Plans', () => {
  const actual = Object.fromEntries(Object.entries(holders).map(([name, holder]) => [name,
    Object.fromEntries(Object.entries(requests).map(([request, subcategory]) => [request, coversProduct(taxonomy, holder, subcategory)]))]));
  assert.deepEqual(actual, expected);
});

test('A line scope keeps only product families of its own category and falls back to the whole category', () => {
  const store = { taxonomy, catalogItems: [
    { supplierServiceId: 'docs', subcategoryCode: 'booklets' },
    { supplierServiceId: 'moved', subcategoryCode: 'booklets' },
  ] };
  const scope = line => lineScope(store, line).subcategoryCodes;
  assert.deepEqual(scope({ id: 'docs', categoryCode: 'document_publication' }), ['booklets']);
  assert.deepEqual(scope({ id: 'declared', categoryCode: 'document_publication', documentCapabilities: {} }), ['document_printing']);
  assert.equal(scope({ id: 'plain', categoryCode: 'document_publication' }), null);
  // A line moved to another category keeps no stale family: it is broad there.
  assert.equal(scope({ id: 'moved', categoryCode: 'marketing_collateral' }), null);
});

test('A live line covers only the families of its published listings', () => {
  const store = { taxonomy, catalogItems: [
    { supplierServiceId: 'live', subcategoryCode: 'booklets', reviewStatus: 'approved', active: true },
    { supplierServiceId: 'live', subcategoryCode: 'document_printing', reviewStatus: 'pending', active: true },
    { supplierServiceId: 'live', subcategoryCode: 'document_printing', reviewStatus: 'approved', active: false },
    { supplierServiceId: 'live', subcategoryCode: 'document_printing', reviewStatus: 'approved', active: true, suspendReason: 'Taken down' },
    { supplierServiceId: 'grandfathered', subcategoryCode: 'document_printing', active: true },
  ] };
  const live = id => liveLineScope(store, { id, categoryCode: 'document_publication', documentCapabilities: {} }).subcategoryCodes;
  // Unreviewed, archived or taken-down listings and a declaration widen nothing.
  assert.deepEqual(live('live'), ['booklets']);
  assert.deepEqual(live('grandfathered'), ['document_printing']);
  assert.deepEqual(live('empty'), []);
});

test('A suspension with no record covers its whole category, and capturing it never narrows a record', () => {
  const line = { id: 'line', supplierId: 'shop', categoryCode: 'document_publication', state: 'suspended', suspendedAt: '2026-10-01T00:00:00.000Z', suspendedBy: 'ops' };
  const store = { taxonomy, supplierServices: [line], supplierServiceStops: [],
    catalogItems: [{ supplierServiceId: 'line', subcategoryCode: 'booklets' }] };
  // The shop added a Booklets listing after an unrecorded suspension: still the whole category.
  assert.deepEqual(activeServiceStops(store, 'shop'), [{ categoryCode: 'document_publication', subcategoryCodes: null }]);
  keepStopBeforeShopChange(store, line, '2026-10-02T00:00:00.000Z');
  assert.deepEqual(store.supplierServiceStops.map(row => [row.id, row.subcategoryCodes, row.stoppedAt, row.stoppedBy]),
    [['line:document_publication', null, '2026-10-01T00:00:00.000Z', 'ops']]);
  // A record staff wrote is the scope that holds, and the capture leaves it alone.
  const recorded = { ...store, supplierServiceStops: [] };
  recordServiceStop(recorded, line, { at: '2026-10-01T00:00:00.000Z', actorId: 'ops', reason: 'Booklets only' });
  keepStopBeforeShopChange(recorded, line, '2026-10-02T00:00:00.000Z');
  assert.deepEqual(activeServiceStops(recorded, 'shop'), [{ categoryCode: 'document_publication', subcategoryCodes: ['booklets'] }]);
  assert.equal(recorded.supplierServiceStops[0].reason, 'Booklets only');
});
