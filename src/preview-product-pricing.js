// The editor can save a partial form. Only a complete, canonical form can
// become an approved product. No caller-supplied prices enter a selection.
import { productionTimeFields } from './production-time.js';
import { paperDestination } from './preview-product-options.js';

export function productError(field, code = 'invalid_product', status = 400) {
  throw Object.assign(new Error(code), {status, code, details: {field}});
}
const requireValue = (ok, field) => { if (!ok) productError(field); };
export function object(value, field = 'body') {
  requireValue(value && typeof value === 'object' && !Array.isArray(value), field);
  return value;
}
export function label(value, field, max = 70, required = true) {
  requireValue(typeof value === 'string' && !value.includes('\0') && value.trim().length <= max && (!required || value.trim()), field);
  return value.trim();
}
const integer = (n, field, max = 99_999_999, min = 1) => {
  requireValue(Number.isSafeInteger(n) && n >= min && n <= max, field);
  return n;
};
const list = (rows, field, max, min = 1) => {
  requireValue(Array.isArray(rows) && rows.length >= min && rows.length <= max, field);
  return rows;
};
function unique(values, field) {
  requireValue(new Set(values).size === values.length, field);
  return values;
}
const codes = (values, field, max, min) => unique(list(values, field, max, min).map(v => label(v, field, 120)), field);
const measure = (n, field) => integer(n, field, 9_999_999);

function pricingForm(pricing, complete, subcategoryCode) {
  const p = object(pricing, 'pricing');
  const mode = p.mode;
  const result = {mode};
  const rate = value => {
    const amount = integer(value, 'priceMinor');
    if (['custom_apparel','flyers','business_cards','brochures','id_photos','stickers_packaging_labels'].includes(subcategoryCode)
        && ['each','table','pack'].includes(mode)) requireValue(amount % 100 === 0, 'priceMinor');
    return amount;
  };
  if (mode === 'ask') {
    if (p.printerMaxWidthFeet != null) result.printerMaxWidthFeet = integer(p.printerMaxWidthFeet, 'printerMaxWidthFeet', 20);
    return result;
  }
  if (mode === 'each') {
    let last = 0;
    result.tiers = list(p.tiers ?? [], 'tiers', 20, complete ? 1 : 0).map(row => {
      const minQty = integer(row?.minQty, 'minQty', 100_000, last + 1);
      last = minQty;
      return {minQty, priceMinor: rate(row.priceMinor)};
    });
  } else if (mode === 'table') {
    result.cells = list(p.cells ?? [], 'cells', 24, complete ? 1 : 0).map(row => ({
      id: label(row?.id, 'cellId'), size: label(row.size, 'size', 24), material: label(row.material, 'material', 24),
      priceMinor: rate(row.priceMinor),
    }));
    const cells = result.cells;
    unique(cells.map(c => c.id), 'cellId');
    unique(cells.map(c => JSON.stringify([c.size,c.material]).toLowerCase()), 'cells');
    requireValue(new Set(cells.map(c => c.size)).size <= 6 && new Set(cells.map(c => c.material)).size <= 4, 'cells');
  } else {
    requireValue(['job','unit','length','pack','area'].includes(mode), 'mode');
    if (complete || p.priceMinor != null) result.priceMinor = rate(p.priceMinor);
    if (mode === 'pack' && (complete || p.packQty != null)) result.packQty = integer(p.packQty, 'packQty', 10000, 2);
    if (mode === 'unit') result.unit = label(p.unit ?? '', 'unit', 70, complete);
    if (mode === 'length') {
      if (complete || p.unit != null) {
        requireValue(['metre','foot'].includes(p.unit), 'unit');
        result.unit = p.unit;
      }
      if (complete || p.minLengthMilli != null) result.minLengthMilli = measure(p.minLengthMilli, 'minLengthMilli');
    }
    if (mode === 'area') {
      if (complete || p.printerMaxWidthFeet != null) result.printerMaxWidthFeet = integer(p.printerMaxWidthFeet, 'printerMaxWidthFeet', 20);
      if (complete || p.minWidthMilli != null) result.minWidthMilli = integer(p.minWidthMilli, 'minWidthMilli', (result.printerMaxWidthFeet ?? 20) * 1000);
      if (complete || p.minHeightMilli != null) result.minHeightMilli = measure(p.minHeightMilli, 'minHeightMilli');
    }
  }
  return result;
}

export function productForm(input, complete = false) {
  const d = object(input, 'draft');
  const form = {
    name: label(d.name ?? '', 'name', 70, complete),
    description: label(d.description ?? '', 'description', 500, complete),
    prep: label(d.prep ?? '', 'prep', 500, false), custom: d.custom === true,
    photoFileIds: codes(d.photoFileIds ?? [], 'photoFileIds', 8, complete ? 1 : 0),
    formatCodes: codes(d.formatCodes ?? [], 'formatCodes', 40, complete ? 1 : 0),
  };
  for (const key of ['categoryCode','subcategoryCode','supplierServiceId']) {
    if (d[key] != null) form[key] = label(d[key], key, 120);
  }
  if (paperDestination(form.subcategoryCode)) productError('subcategoryCode', 'paper_prices_required', 409);
  if (complete || d.pricing) form.pricing = pricingForm(d.pricing, complete, form.subcategoryCode);
  if (complete || d.productionTime) {
    productionTimeFields(d.productionTime, 480);
    form.productionTime = structuredClone(d.productionTime);
  }
  if (d.rush != null) {
    requireValue(form.productionTime && form.pricing?.mode !== 'ask', 'rush');
    productionTimeFields(d.rush.productionTime, 480);
    form.rush = {productionTime: structuredClone(d.rush.productionTime), feeMinor: integer(d.rush.feeMinor, 'feeMinor')};
  }
  form.groups = list(d.groups ?? [], 'groups', 6, complete ? 1 : 0).map(group => {
    const name = label(group?.name ?? '', 'group', 70, complete);
    requireValue(['spec','addon'].includes(group?.kind), 'kind');
    const options = list(group.options ?? [], 'options', 20, complete ? 1 : 0).map(o => {
      requireValue(o && (o.active === undefined || typeof o.active === 'boolean'), 'active');
      return {id: label(o.id, 'optionId'), name: label(o.name ?? '', 'option', 70, complete && o.active !== false),
        active: o.active !== false, extraMinor: integer(o.extraMinor ?? 0, 'extraMinor', 99_999_999, 0)};
    });
    if (complete) {
      const active = options.filter(o => o.active);
      requireValue(active.length, 'options');
      unique(active.map(o => o.name.toLowerCase()), 'option');
    }
    return {name, kind: group.kind, options};
  });
  unique(form.groups.flatMap(g => g.options.map(o => o.id)), 'optionId');
  if (complete) {
    unique(form.groups.map(g => g.name.toLowerCase()), 'group');
    requireValue(form.groups.some(g => g.kind === 'spec'), 'groups');
  }
  return form;
}

// Only the price step participates. Never sign photos or infer a production
// promise from an incomplete form. A sample total requires full pricing inputs.
export function priceStep(input, withSelection) {
  const {pricing, groups, subcategoryCode, rush} = object(input, 'draft');
  const form = productForm({groups, subcategoryCode});
  form.pricing = pricingForm(pricing, withSelection, form.subcategoryCode);
  if (rush?.feeMinor != null) {
    requireValue(form.pricing.mode !== 'ask', 'rush');
    form.rush = {feeMinor: integer(rush.feeMinor, 'feeMinor')};
  }
  return form;
}

const roundMilli = n => (n + 500n) / 1000n;
export function configuredProduct(form, body) {
  const p = form.pricing;
  const {mode} = p;
  const quantity = integer(body.quantity, 'quantity', mode === 'job' ? 1 : 100_000);
  const ids = new Set(codes(body.optionIds, 'optionIds', 120, 0));
  const selection = {name: form.name, description: form.description, mode, quantity, choices: []};
  let extras = 0;
  for (const g of form.groups) {
    const chosen = g.options.filter(o => o.active && ids.delete(o.id));
    requireValue(g.kind !== 'spec' || chosen.length === 1, 'optionIds');
    for (const o of chosen) {
      selection.choices.push({id: o.id, group: g.name, name: o.name});
      extras += o.extraMinor;
    }
  }
  requireValue(ids.size === 0, 'optionIds');
  requireValue(body.rush === undefined || typeof body.rush === 'boolean' && (!body.rush || form.rush), 'rush');
  requireValue(mode === 'table' || body.cellId == null, 'cellId');
  requireValue(mode === 'length' || body.lengthMilli == null, 'lengthMilli');
  requireValue(mode === 'area' || body.widthMilli == null && body.heightMilli == null, 'widthMilli');
  const productionTime = body.rush ? form.rush.productionTime : form.productionTime;
  if (body.rush) selection.rush = true;
  if (mode === 'ask') return {selection, productionTime, priceMinor: null, extrasMinor: extras * quantity};
  let rate = p.priceMinor;
  let milli = 1000n * BigInt(quantity);
  if (mode === 'each') {
    rate = p.tiers.findLast(t => t.minQty <= quantity)?.priceMinor;
    requireValue(rate, 'quantity');
  } else if (mode === 'table') {
    const cell = p.cells.find(c => c.id === body.cellId);
    requireValue(cell, 'cellId');
    Object.assign(selection, {cellId: cell.id, size: cell.size, material: cell.material});
    rate = cell.priceMinor;
  } else if (mode === 'area') {
    const widthMilli = integer(body.widthMilli, 'widthMilli', p.printerMaxWidthFeet * 1000);
    const heightMilli = measure(body.heightMilli, 'heightMilli');
    Object.assign(selection, {widthMilli, heightMilli, unit: 'foot'});
    milli = roundMilli(BigInt(Math.max(widthMilli * heightMilli, p.minWidthMilli * p.minHeightMilli)) * BigInt(quantity));
  } else if (mode === 'length') {
    selection.lengthMilli = measure(body.lengthMilli, 'lengthMilli');
    milli = BigInt(Math.max(selection.lengthMilli, p.minLengthMilli)) * BigInt(quantity);
  }
  if (p.packQty) selection.packQty = p.packQty;
  if (p.unit) selection.unit = p.unit;
  const priceMinor = Number(roundMilli(BigInt(rate + extras) * milli)) + (body.rush ? form.rush.feeMinor : 0);
  integer(priceMinor, 'priceMinor', Number.MAX_SAFE_INTEGER);
  return {selection, productionTime, priceMinor};
}

// A shop's confirmed cost for one job replaces its base rate per listed unit.
// Chosen extras, the billable minimum and the rush fee still apply on top.
export function withUnitRate(form, priceMinor) {
  const p = form.pricing;
  const rate = p.mode === 'each' ? {tiers: [{minQty: 1, priceMinor}]}
    : p.mode === 'table' ? {cells: p.cells.map(cell => ({...cell, priceMinor}))} : {priceMinor};
  return {...form, pricing: {...p, ...rate}};
}

// Project explicitly. Only client-facing amounts and enabled choices leave the shop.
export function displayProduct(form, money, {editor = false} = {}) {
  const {name, description, prep, custom, categoryCode, subcategoryCode, productionTime, formatCodes, pricing, rush} = form;
  let required = 0;
  const groups = form.groups.map(({name, kind, options}) => {
    const active = options.filter(o => o.active);
    const minimum = kind === 'spec' && active.length ? Math.min(...active.map(o => o.extraMinor)) : 0;
    required += minimum;
    return {name, kind, options: active.map(o => ({id: o.id, name: o.name, clientExtraMinor: money(o.extraMinor - minimum)}))};
  });
  const {priceMinor, tiers, cells, ...rates} = pricing;
  const priced = ({priceMinor, ...row}) => {
    const clientPriceMinor = money(priceMinor + required);
    return {...row, clientPriceMinor, ...(editor ? {serviceFeeMinor: clientPriceMinor - (priceMinor + required)} : {})};
  };
  if (tiers) rates.tiers = tiers.map(priced);
  if (cells) rates.cells = cells.map(priced);
  if (priceMinor) Object.assign(rates, priced({priceMinor}));
  const prices = rates.tiers ?? rates.cells ?? (priceMinor ? [rates] : []);
  return {name, description, prep, custom, categoryCode, subcategoryCode, productionTime, formatCodes, groups, pricing: rates,
    ...(editor ? {requiredExtraMinor: required} : {}),
    ...(rush ? {rush: {productionTime: rush.productionTime, clientFeeMinor: money(rush.feeMinor)}} : {}),
    clientFromPriceMinor: prices.length ? Math.min(...prices.map(row => row.clientPriceMinor)) : null};
}

// Keep each side's own breakpoints, pack size, units and cell labels. These
// are shop rates, never fee-inclusive totals or a comparison by array index.
export function priceSummary(form) {
  if (!form?.pricing) return null;
  const p = form.pricing;
  const rates = [];
  if (p.mode === 'each') {
    for (const {minQty, priceMinor} of p.tiers) rates.push({label: minQty + '+ pieces', minQty, priceMinor});
  } else if (p.mode === 'table') {
    for (const {id, size, material, priceMinor} of p.cells) rates.push({label: size + ' · ' + material, cellId: id, priceMinor});
  } else if (p.priceMinor != null) {
    const labels = {
      area: 'Per sq ft', job: 'Whole job', pack: p.packQty ? p.packQty + ' per pack' : 'Per pack',
      length: p.unit ? 'Per ' + p.unit : 'Per length', unit: p.unit ? 'Per ' + p.unit : 'Per unit',
    };
    rates.push({label: labels[p.mode], priceMinor: p.priceMinor});
  }
  return {mode: p.mode, rates, rushFeeMinor: form.rush?.feeMinor ?? null};
}
