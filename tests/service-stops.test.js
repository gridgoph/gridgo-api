import test from 'node:test';
import assert from 'node:assert/strict';
import { expressPriceSettings } from '../src/express.js';
import { coversProduct, lineScope } from '../src/service-stops.js';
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
