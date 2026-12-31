import { createHash } from 'node:crypto';
import { printSize } from './artwork-inspection.js';
import { catalogGroupsForItem, publicCatalogItem, listingFitsPrinterCap } from './supplier-catalog.js';
import { publicAcceptedFormats } from './file-formats.js';
import { specialInstructions } from './special-instructions.js';
import { listingPrintLayouts } from './print-layout.js';
import { shopVisibleTo } from './shop-map-visibility.js';
import { liveCategoryCode } from './add-products.js';

const reject = (code, status = 400) => { throw Object.assign(new Error(code), { code, status }); };
const normalize = s => s.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const key = s => createHash('sha256').update(normalize(s)).digest('hex').slice(0, 20);
const sintra = /\b(sintra|foam\s*board|pvc\s*board)\b/i;
const board = /\b(sintra|foam\s*board|pvc\s*board|menu\s*board|standee)\b/i;

/** The preview service and product choice that stand for one custom listing, or null. */
export function customListingChoice(item) {
  if (item.templateData?.addProductsServiceId || item.quoteRequestId || item.pricedByColour
      || !['per_area', 'per_unit'].includes(item.pricingUnit)) return null;
  const type = item.subcategoryCode;
  if (!['tarpaulins_outdoor_banners', 'business_store_signages', 'posters_standees'].includes(type)) return null;
  const family = type === 'tarpaulins_outdoor_banners' ? 'tarpaulin'
    : type === 'posters_standees' || board.test(item.name) ? 'marketing' : 'signage';
  const measureUnit = item.pricingUnit === 'per_area' ? item.measureUnit : null;
  // Marketing groups posters and signs, but their piece limits differ.
  // Keep the existing keys for services with just one subcategory.
  return { type, family, measureUnit, serviceId: 'listing_' + family + '_' + (measureUnit ?? 'piece'),
    box: family === 'marketing' ? key(type + ':' + normalize(item.name)) : key(item.name) };
}

/** The request control and choice ID for one option of a custom listing. */
export const customOptionChoice = (group, option) => ['option_' + key(group.name), key(option.label)];

// Some families only have template or custom listings. Keep their prices and
// capabilities in the approved catalogue. Never seed a new Add products row.
export function sizedServices(store, client, at, category, serviceId, profiles, blockers) {
  const families = new Map();
  for (const item of store.catalogItems) {
    const choice = customListingChoice(item);
    if (!choice) continue;
    const { type, family, measureUnit, serviceId: id, box } = choice;
    const profile = profiles.get(item.supplierId);
    if (!profile?.shop || profile.homePrinter || profile.supplierType === 'home' || item.supplierId === client.id
        || !shopVisibleTo(profile, client) || blockers(item.supplierId, profile).length) continue;
    const listing = publicCatalogItem(store, item, { at });
    if (!listing || !liveCategoryCode(store.taxonomy, type)) continue;
    const categoryCode = family === 'signage' ? 'recognition_awards_signage' : 'marketing_collateral';
    if ((category && category !== categoryCode) || (serviceId && id !== serviceId)) continue;
    const name = { tarpaulin: 'Tarpaulins & banners', signage: 'Signage', marketing: 'Marketing boards & standees' }[family];
    if (!families.has(id)) families.set(id, { categoryCode, sort: 500, listings: [], print: {
      serviceId: id, name, symbol: 'banner', description: '', status: 'open', express: null,
      readyLine: 'Check available dates', rates: [], formats: [], measureUnit, quantityStep: 1,
      quantityUnit: 'pcs', perPage: false, controls: [{ key: 'box', label: 'Product', options: [] }],
    } });
    const entry = families.get(id);
    const products = entry.print.controls[0].options;
    if (!products.some(o => o.id === box)) products.push({ id: box, label: item.name, type });
    entry.listings.push({ item, profile, listing, options: new Map([[box, null]]),
      acceptedCodes: listing.acceptedFormats.map(f => f.code), custom: true });
  }
  for (const { print, listings } of families.values()) {
    const products = print.controls[0].options;
    const names = new Set(), repeated = new Set();
    for (const { label } of products) {
      const name = normalize(label);
      if (names.has(name)) repeated.add(name);
      names.add(name);
    }
    print.controls[0].options = products.map(({ id, label, type }) => {
      const category = repeated.has(normalize(label)) && store.taxonomy.subcategories.find(s => s.code === type);
      return { id, label: category ? label + ' (' + category.name + ')' : label };
    });
    print.formats = publicAcceptedFormats(store).filter(f => listings.some(row => row.acceptedCodes.includes(f.code)));
    const layouts = [...new Set(listings.flatMap(row => listingPrintLayouts(row.item)))];
    if (layouts.length) print.controls.push({ key: 'layout', label: 'Print layout', options: layouts.map(id => ({ id, label: id })) });
  }
  return [...families.values()];
}

// A shared label is a choice across printers. Resolve both the option and
// price within the selected printer, with no shop IDs in the service read.
export function previewControls(store, { print, listings }) {
  if (print.express) return;
  const controls = new Map();
  for (const row of listings) {
    row.extras = new Map();
    for (const group of catalogGroupsForItem(store, row.item.id, { includeInactiveOptions: false })) {
      if (!row.custom && group.kind !== 'addon') continue;
      const name = 'option_' + key(group.name);
      if (!controls.has(name)) controls.set(name, { key: name, label: group.name, optional: true, options: [] });
      const control = controls.get(name);
      const choices = new Map();
      for (const option of group.options) {
        const id = key(option.label);
        choices.set(id, option.id);
        if (!control.options.some(o => o.id === id)) control.options.push({ id, label: option.label });
      }
      row.extras.set(name, { choices, required: group.required });
    }
  }
  for (const control of controls.values()) {
    control.optional = !listings.every(row => row.extras.get(control.key)?.required);
    print.controls.push(control);
  }
}

export function previewOptionIds(row, specs, measurement, store) {
  const ids = [row.options.get(specs.box)].filter(Boolean);
  for (const field of Object.keys(specs).filter(k => k.startsWith('option_'))) {
    const option = row.extras?.get(field)?.choices.get(specs[field]);
    if (!option) reject('shop_ineligible', 409);
    ids.push(option);
  }
  if (!listingFitsPrinterCap(row.item, { measurement, optionIds: ids }, store)) reject('shop_ineligible', 409);
  return ids;
}

const unitMm = { mm: 1, cm: 10, m: 1000, in: 25.4, ft: 304.8 };
const validDimension = n => Number.isSafeInteger(n) && n > 0;
export function previewFacts(print, input, files) {
  const special = specialInstructions(input.specialInstructions);
  const { measurement, sizeOverrideFileIds = [], sizeCounts } = input;
  const result = { specialInstructions: special };
  if (sizeCounts != null) {
    if (print.serviceId !== 'ap_shirts' || typeof sizeCounts !== 'object' || Array.isArray(sizeCounts)
      || Object.entries(sizeCounts).some(([size, n]) => !['S', 'M', 'L', 'XL'].includes(size) || !Number.isSafeInteger(n) || n < 0)
      || Object.values(sizeCounts).reduce((a, b) => a + b, 0) !== input.quantity) reject('invalid_order_specs');
    result.sizeCounts = sizeCounts;
  }
  if (!Array.isArray(sizeOverrideFileIds)) reject('invalid_order_specs');
  if (!print.measureUnit) {
    if (measurement != null || sizeOverrideFileIds.length) reject('invalid_measurement');
    return result;
  }
  const scale = unitMm[print.measureUnit];
  if (!scale || !validDimension(measurement?.width) || !validDimension(measurement?.height)
      || (measurement.unit !== undefined && measurement.unit !== print.measureUnit)) reject('invalid_measurement');
  const { width, height } = measurement;
  const changed = [];
  for (const { file } of files) {
    const detected = file.detected;
    if (!detected.printSize) continue;
    if (Math.round(detected.widthMilli / scale) !== width || Math.round(detected.heightMilli / scale) !== height)
      changed.push(file.fileId);
  }
  if (changed.some(fileId => !sizeOverrideFileIds.includes(fileId))) reject('size_confirmation_required', 409);
  if (sizeOverrideFileIds.length !== changed.length) reject('invalid_order_specs');
  return { ...result, measurement: { width, height }, sizeOverrideFileIds: changed };
}

export function previewDimensions(detected) {
  const size = printSize(detected);
  return size ? { printSize: size, widthMilli: detected.widthMilli, heightMilli: detected.heightMilli } : { printSize: null };
}

export function findService(print, query) {
  if (!query) return true;
  const text = normalize([print.name, print.description, ...print.controls.flatMap(c => c.options.map(o => o.label))].join(' '));
  return text.includes(normalize(query)) || (sintra.test(query) && print.serviceId.startsWith('listing_marketing_') && sintra.test(text));
}
