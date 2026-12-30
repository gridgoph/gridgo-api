import { createHash } from 'node:crypto';
import { catalogGroupsForItem } from './supplier-catalog.js';
import { expressCatalogOptions } from './express-orders.js';
import { isTableExpressItem } from './add-products-express.js';
import { paperProduct, documentPapers } from './paper-eligibility.js';

// A first matrix retires option fallback for the whole listing. Quote the
// listing's own active options, including paused papers, before applying edits.
// A single matrix cell cannot preserve different stock or duplex prices, or
// fractional pesos (supplier_catalog_express_prices stores whole pesos).
function legacyDocumentPrices(store, source, papers) {
  // Quote the option path, never a pending or partial matrix.
  const item = { ...source, expressPricing: null, approvedSnapshot: null };
  const groups = catalogGroupsForItem(store, item.id, { includeInactiveOptions: false });
  const otherAxes = groups.filter(
    (group) =>
      group.kind !== 'addon' &&
      /paper|material|stock|sides/i.test(group.name) &&
      !/size|colou?r/i.test(group.name) &&
      !group.options.some((o) => o.specBinding?.fieldCode === 'size'),
  );
  if (otherAxes.some((group) => new Set(group.options.map((o) => o.priceModifierMinor)).size > 1)) return null;
  // selectedCatalogPrice normally reads the approved snapshot. Seed a pending
  // revision from its own options, never from a different approved version.
  const view = {
    settings: store.settings,
    supplierProfiles: store.supplierProfiles,
    supplierServices: store.supplierServices,
    catalogItems: [item],
    catalogOptionGroups: groups,
    catalogOptions: groups.flatMap((group) => group.options),
  };
  const scanner = store.supplierScanCopyServices?.find(
    row => row.supplierId === item.supplierId && row.supplierServiceId === item.supplierServiceId,
  );
  const prices = {};
  for (const paper of papers) {
    for (const colour of ['bw', 'colour']) {
      let rate;
      for (const sides of ['one', 'two']) {
        const print = { productType: 'documents', paper, colour, sides };
        try {
          const { rateMinor } = expressCatalogOptions(view, item, print, { ownPrice: true });
          // A new matrix takes precedence on released checkouts too. All
          // three pricing paths must agree before seeding untouched cells.
          if (expressCatalogOptions(view, item, print).rateMinor !== rateMinor ||
              (scanner?.enabled && item.basePriceMinor !== rateMinor)) return null;
          if (rateMinor % 100 || (rate != null && rate !== rateMinor)) return null;
          rate = rateMinor;
        } catch (error) {
          if (['invalid_money', 'invalid_catalog_options'].includes(error.code)) return null;
          if (!['document_capability_unavailable', 'express_listing_configuration_required'].includes(error.code))
            throw error;
        }
      }
      if (rate == null) continue;
      const row = (prices[paper] ||= {});
      if (colour === 'bw') row.bw = rate;
      else row.light = row.full = rate;
    }
  }
  // A legacy colour-only listing can borrow B&W pages from a sibling.
  // Converting it to an explicit matrix would break those mixed files.
  if (
    Object.values(prices).some((rates) => rates.full && !rates.bw) &&
    store.catalogItems.some(
      (row) =>
        row.id !== item.id &&
        row.supplierServiceId === item.supplierServiceId &&
        paperProduct(row) === 'documents' &&
        !isTableExpressItem(row) &&
        row.express,
    )
  )
    return null;
  return prices;
}

const conflict = 'legacy_option_price_conflict';
const legacy = item => paperProduct(item) === 'documents' && !item.templateData?.addProductsServiceId &&
  !item.templateData?.managed;

// Only the first conversion of a wholly option-priced listing needs all
// offered sizes. On partial matrices fallback is independent for each size.
export function legacyGrid(store, item) {
  if (!legacy(item)) return {};
  const changed = changedConversion(store, item);
  if (changed) return { readOnlyReason: 'legacy_conversion_changed', readOnlySizes: { [changed]: 'legacy_conversion_changed' } };
  if (!item.expressPricing) {
    const prices = legacyDocumentPrices(store, item, documentPapers);
    return prices && Object.keys(prices).length ? { conversionPrices: prices } : { readOnlyReason: conflict };
  }
  const conversionPrices = {}, readOnlySizes = {};
  for (const paper of documentPapers) {
    if (item.expressPricing[paper]) continue;
    const prices = legacyDocumentPrices(store, item, [paper]);
    if (!prices) readOnlySizes[paper] = conflict;
    else if (prices[paper]) conversionPrices[paper] = prices[paper];
  }
  return {
    ...(Object.keys(conversionPrices).length ? { conversionPrices } : {}),
    ...(Object.keys(readOnlySizes).length ? { readOnlySizes } : {}),
  };
}

// Keep only a comparison token in the private pending revision. Never
// store another rate table or replace an earlier token on a second edit.
function fingerprint(row) {
  return createHash('sha256').update(JSON.stringify(row)).digest('hex');
}

export function recordConversions(item, converted) {
  if (!item.approvedSnapshot || !Object.keys(converted).length) return;
  const tokens = (item.approvedSnapshot.paperConversions ||= {});
  for (const [paper, row] of Object.entries(converted)) tokens[paper] ??= fingerprint(row);
}

export function changedConversion(store, item) {
  const approved = item.approvedSnapshot;
  if (!approved || !legacy(item)) return null;
  for (const paper of documentPapers) {
    const token = approved.paperConversions?.[paper];
    const row = item.expressPricing?.[paper];
    // Older pending sparse additions predate the comparison token. Ordinary
    // catalogue writes supply complete rows and retain their review rules.
    const previous = approved.item?.expressPricing?.[paper];
    if (previous && row && ((previous.bw && !row.bw) || (previous.full && !row.full))) return paper;
    if (!token && (!row || previous || (row.bw && row.light && row.full))) continue;
    const fallback = legacyDocumentPrices(store, item, [paper])?.[paper];
    if (!fallback || (token && fingerprint(fallback) !== token) ||
        Object.keys(fallback).some(tier => !row?.[tier])) return paper;
  }
  return null;
}
