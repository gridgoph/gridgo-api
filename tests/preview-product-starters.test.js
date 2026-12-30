import test from 'node:test';
import assert from 'node:assert/strict';
import {defaultTaxonomy} from '../src/taxonomy.js';
import {defaultAcceptedFileFormats} from '../src/reference-data.js';
import {editorOptions} from '../src/preview-product-options.js';
import {productForm, configuredProduct} from '../src/preview-product-pricing.js';

function options(acceptedFileFormats = defaultAcceptedFileFormats()) {
  return editorOptions({taxonomy: defaultTaxonomy(), acceptedFileFormats, supplierServices: [
    {supplierId: 'shop', id: 'one', state: 'live', categoryCode: 'marketing_collateral'},
  ]}, 'shop').productTypes;
}
function sample(code) {
  const type = options().find(t => t.code === code);
  return productForm({...type.starter, subcategoryCode: code, categoryCode: type.categoryCode, photoFileIds: ['own']}, true);
}
const ids = (form, ...names) => names.map(name => form.groups.flatMap(g => g.options).find(o => o.name === name).id);

test('editable examples use draft shapes without adding services, paper drafts or actual shop files', () => {
  const rows = options();
  assert.equal(rows.find(t => t.code === 'custom_apparel').usable, false);
  assert.equal(rows.find(t => t.code === 'tarpaulins_outdoor_banners').usable, true);
  assert.ok(rows.filter(t => t.starter).length >= 16);
  for (const t of rows) {
    if (t.paperDestination) assert.equal(t.starter, undefined);
    if (!t.starter) continue;
    assert.deepEqual(Object.keys(t.starter).sort(), ['description','formatCodes','groups','name','pricing','productionTime']);
    assert.throws(() => productForm(t.starter, true), err => err.details.field === 'photoFileIds');
    assert.equal(sample(t.code).name, t.starter.name);
  }
});

test('shirt options change each piece, the next tier applies once and an edit cannot leak to the next shop', () => {
  const form = sample('custom_apparel');
  const optionIds = ids(form, '2XL', 'Navy', 'Back print');
  assert.equal(configuredProduct(form, {quantity: 1, optionIds}).priceMinor, 21500);
  assert.equal(configuredProduct(form, {quantity: 20, optionIds}).priceMinor, 400000);
  form.groups[0].options[0].name = 'Renamed';
  form.pricing.tiers[0].priceMinor = 1;
  const next = sample('custom_apparel');
  assert.equal(next.groups[0].options[0].name, 'S');
  assert.equal(next.pricing.tiers[0].priceMinor, 14500);
});

test('pole pockets charge by billable area and card prices follow the whole peso rule', () => {
  const form = sample('tarpaulins_outdoor_banners');
  const price = widthMilli => configuredProduct(form, {widthMilli, heightMilli: 4000, quantity: 1,
    optionIds: ids(form, 'Pole pockets')}).priceMinor;
  assert.equal(price(1000), 14400);
  assert.equal(price(3000), 21600);
  assert.throws(() => price(6001), err => err.details.field === 'widthMilli');
  const cards = sample('business_cards');
  assert.equal(cards.pricing.tiers[0].minQty, 100);
  assert.ok(cards.pricing.tiers.every(t => t.priceMinor % 100 === 0));
});

test('a 3D request uses the live registry and never promises that an unsupported file uploads', () => {
  const type = formats => options(formats).find(t => t.code === 'three_d_printing_scale_models').starter;
  assert.deepEqual(type().formatCodes, ['stl','other_link']);
  assert.equal(type().pricing.mode, 'ask');
  assert.deepEqual(type([{code:'stl',active:true}]).formatCodes, []);
  assert.deepEqual(type([{code:'stl',active:false},{code:'other_link',inputKind:'url'}]).formatCodes, ['other_link']);
  assert.deepEqual(options([]).find(t => t.code === 'flyers').starter.formatCodes, []);
});
