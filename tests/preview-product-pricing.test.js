import test from 'node:test';
import assert from 'node:assert/strict';
import {productForm, configuredProduct, displayProduct, priceStep, priceSummary} from '../src/preview-product-pricing.js';
import {editorOptions} from '../src/preview-product-options.js';
import {defaultTaxonomy} from '../src/taxonomy.js';

const draft = {
  name: 'Custom cards', description: 'Laser cut', categoryCode: 'marketing_collateral', custom: true,
  photoFileIds: ['owned'], formatCodes: ['pdf'], productionTime: {mode: 'days', minDays: 1, maxDays: 1},
  groups: [
    {kind: 'spec', name: 'Stock', options: [{id: 'thin', name: 'Thin', extraMinor: 25}, {id: 'thick', name: 'Thick', extraMinor: 50}]},
    {kind: 'addon', name: 'Finish', options: [{id: 'gold', name: 'Gold', extraMinor: 100},
      {id: 'edge', name: 'Trim', extraMinor: 10}, {id: 'silver', name: 'Silver', active: false, extraMinor: 250}]},
  ],
};
const form = (pricing, fields = {}) => productForm({...draft, pricing, ...fields}, true);
const choice = {quantity: 2, optionIds: ['thin']};
const price = (pricing, input = {}) => configuredProduct(form(pricing), {...choice, ...input}).priceMinor;

test('preview rates use centavos, quantity breaks, pack counts, cell IDs, custom units and whole jobs', () => {
  const tiers = {mode: 'each', tiers: [{minQty: 2, priceMinor: 725}, {minQty: 5, priceMinor: 650}]};
  assert.equal(price(tiers), 1500);
  assert.equal(price(tiers, {quantity: 5}), 3375);
  assert.throws(() => price(tiers, {quantity: 1}), {code: 'invalid_product'});
  assert.equal(price({mode: 'pack', packQty: 50, priceMinor: 1000}), 2050);
  assert.equal(price({mode: 'unit', unit: 'ream', priceMinor: 400}), 850);
  assert.equal(price({mode: 'job', priceMinor: 8000}, {quantity: 1}), 8025);
  assert.throws(() => price({mode: 'job', priceMinor: 8000}));
  const table = {mode: 'table', cells: [{id: 'a', size: 'A4', material: 'Matte', priceMinor: 900}]};
  assert.equal(price(table, {cellId: 'a'}), 1850);
  assert.throws(() => price(table, {cellId: 'gone'}));
  const ask = configuredProduct(form({mode: 'ask'}), choice);
  assert.equal(ask.priceMinor, null);
  assert.equal(ask.extrasMinor, 50);
});

test('preview measurements apply the floor per print, then round area and price half up, rush once', () => {
  const area = {mode: 'area', minWidthMilli: 1000, minHeightMilli: 1000, printerMaxWidthFeet: 6, priceMinor: 975};
  assert.equal(price(area, {widthMilli: 900, heightMilli: 500}), 2000);
  assert.equal(price(area, {widthMilli: 1111, heightMilli: 1111}), 2469);
  assert.throws(() => price(area, {widthMilli: 6001, heightMilli: 500}));
  assert.throws(() => price({...area, priceMinor: 99_999_999}, {quantity: 100_000, widthMilli: 6000, heightMilli: 9_999_999}));
  const length = {mode: 'length', unit: 'metre', minLengthMilli: 1500, priceMinor: 976};
  assert.equal(price(length, {lengthMilli: 1, quantity: 1}), 1502);
  const rush = {feeMinor: 501, productionTime: {mode: 'same_day', hours: 0.5}};
  const result = configuredProduct(form(length, {rush}), {...choice, lengthMilli: 2000, rush: true, optionIds: ['thick','gold','edge']});
  assert.equal(result.priceMinor, 5045);
  assert.deepEqual(result.productionTime, rush.productionTime);
  assert.equal(result.selection.choices.length, 3);
});

test('draft completion, stable choices and public amounts reject malformed or retired selections', () => {
  const pricing = {mode: 'each', tiers: [{minQty: 1, priceMinor: 725}]};
  assert.equal(productForm({name: 'Partial'}).name, 'Partial');
  for (const fields of [{photoFileIds: []}, {formatCodes: []}, {groups: []}, {groups: [draft.groups[1]]},
    {groups: [draft.groups[0], draft.groups[0]]}, {pricing: {mode: 'job', priceMinor: 0.1}},
    {pricing: {mode: 'pack', packQty: 1, priceMinor: 12}}, {subcategoryCode: 'flyers'},
    {pricing: {...pricing, tiers: [...pricing.tiers, ...pricing.tiers]}}]) {
    assert.throws(() => form(pricing, fields), {code: 'invalid_product'});
  }
  for (const optionIds of [[], ['thin','thin'], ['thin','thick'], ['thin','silver'], ['thin','missing'], ['edge']]) {
    assert.throws(() => price(pricing, {optionIds}), {code: 'invalid_product'});
  }
  const shown = displayProduct(form(pricing), n => n * 2);
  assert.equal(shown.clientFromPriceMinor, 1500);
  assert.equal(shown.groups[0].options[1].clientExtraMinor, 50);
  assert.doesNotMatch(JSON.stringify(shown), /silver|"priceMinor"|"extraMinor"|"photoFileIds"/);
});

test('preview picker resolves aliases and separates the three paper destinations from ordinary services', () => {
  const taxonomy = defaultTaxonomy();
  taxonomy.subcategories.find(s => s.code === 'flyers').active = false;
  const service = {supplierId: 'own', categoryCode: 'apparel_sublimation', state: 'live', referenceRateMinor: 8900};
  const {services, productTypes} = editorOptions({taxonomy, supplierServices: [
    {...service, id: 'own-line'}, {...service, id: 'gone', state: 'withdrawn'},
    {...service, id: 'express', expressAskPriceOnly: true}, {...service, id: 'hidden', supplierId: 'other'},
  ]}, 'own');
  assert.deepEqual(services.map(s => [s.id, s.expressAskPriceOnly, s.usable]), [
    ['own-line', false, true], ['gone', false, false], ['express', true, false],
  ]);
  assert.doesNotMatch(JSON.stringify(services), /referenceRateMinor/);
  for (const [code, example] of [['custom_apparel','Shirts'],['drinkware','Mugs']]) {
    const type = productTypes.find(t => t.code === code);
    assert.ok(type.usable && type.examples.includes(example));
    assert.deepEqual(type.supplierServiceIds, ['own-line']);
  }
  assert.ok(!productTypes.some(t => t.code === 'flyers'));
  assert.equal(productTypes.find(t => t.code === 'booklets').usable, false);
  assert.deepEqual(productTypes.filter(t => t.paperDestination).map(t => [t.code,t.paperDestination,t.usable]), [
    ['document_printing','documents',false], ['blueprint_cad_plotting','plans',false], ['scan_copy','scanCopy',false],
  ]);
});

test('an incomplete price step can project rates before other fields, while totals require real selection inputs', () => {
  const show = draft => displayProduct(priceStep(draft, false), n => n * 2, {editor: true});
  for (const mode of ['table','each','unit','length','area','pack','job','ask']) {
    assert.equal(show({pricing:{mode}}).clientFromPriceMinor, null);
  }
  const partial = {pricing:{mode:'pack',priceMinor:732}, groups:draft.groups, photoFileIds:['foreign'], productionTime:{}};
  const item = show(partial);
  assert.equal(item.requiredExtraMinor,25);
  assert.equal(item.pricing.clientPriceMinor,1514);
  assert.equal(item.pricing.serviceFeeMinor,757);
  assert.throws(() => priceStep(partial, true), {code:'invalid_product'});
  const amount = configuredProduct(priceStep({pricing:{mode:'job',priceMinor:123}}, true), {quantity:1,optionIds:[]});
  assert.equal(amount.priceMinor,123);
  assert.throws(() => priceStep({...partial,subcategoryCode:' flyers '}, false), {code:'invalid_product'});
  const empty = show({pricing:{mode:'job',priceMinor:123}, groups:[{kind:'spec',options:[]}]});
  assert.equal(empty.clientFromPriceMinor,246);
  assert.equal(empty.requiredExtraMinor,0);
});

test('price summaries carry the correct labels for each independent form and omit unavailable rates', () => {
  const labels = pricing => priceSummary({pricing}).rates.map(row => row.label);
  assert.equal(priceSummary(null),null);
  assert.deepEqual(labels({mode:'each',tiers:[{minQty:12,priceMinor:230}]}), ['12+ pieces']);
  assert.deepEqual(labels({mode:'table',cells:[{id:'cell',size:'A3',material:'Gloss',priceMinor:456}]}), ['A3 · Gloss']);
  assert.deepEqual(labels({mode:'unit',unit:'ream',priceMinor:23}), ['Per ream']);
  assert.deepEqual(labels({mode:'length',unit:'foot',priceMinor:23}), ['Per foot']);
  assert.deepEqual(labels({mode:'pack',packQty:50,priceMinor:23}), ['50 per pack']);
  assert.deepEqual(labels({mode:'area',priceMinor:23}), ['Per sq ft']);
  assert.deepEqual(labels({mode:'job',priceMinor:23}), ['Whole job']);
  assert.deepEqual(labels({mode:'ask'}), []);
});
