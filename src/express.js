import { listingPrintLayouts } from './print-layout.js';
import { expressFlag, expressTableListing, tableExpressPriced } from './add-products-express.js';

export function documentExpressNeedsLayout(item) {
  return item?.subcategoryCode === 'document_printing' && listingPrintLayouts(item).length === 0;
}

/** The legacy listing switch remains editable. It never bypasses scheduling.
 * Existing orders retain their Express tag and immutable promises. */
export function listingExpress(item, settings) {
  // `settings` carries the Add products switch (tableListingTakesPartInExpress).
  return expressFlag(settings, item) && !documentExpressNeedsLayout(item)
    // An Add products table sells on Express only from its approved price rows.
    && (!expressTableListing(settings, item) || tableExpressPriced(item));
}

const documentPriceFields = [
  { key: 'bwMinor', label: 'B&W', colour: 'bw', tiers: ['bw'] },
  { key: 'colourMinor', label: 'Colour', colour: 'colour', tiers: ['light', 'full'] },
];
const EXPRESS_PRODUCTS = {
  documents: {
    name: 'Documents', unit: 'page', subcategoryCode: 'document_printing', pricingUnits: ['per_page'],
    priceFields: documentPriceFields, nightAllowed: true, papers: ['a4', 'short', 'long'],
    paperVariants: { a3: { name: 'A3', papers: ['a3'], requiresManualSelection: true } },
  },
  plans: {
    name: 'Plans', unit: 'sheet', subcategoryCode: 'blueprint_cad_plotting', pricingUnits: ['per_unit', 'per_page'],
    requiresManualSelection: true, pricePath: ['planType', 'paper', 'ink'], priceFields: [{ key: 'sheetMinor', label: 'Price' }],
  },
};

export function expressPriceSettings(type = 'documents', paper) {
  if (typeof type !== 'string' || !Object.hasOwn(EXPRESS_PRODUCTS, type)) return null;
  const settings = EXPRESS_PRODUCTS[type];
  const variant = typeof paper === 'string' && settings.paperVariants && Object.hasOwn(settings.paperVariants, paper) ? settings.paperVariants[paper] : null;
  return { ...settings, ...variant, ...expressProductSettings(type, paper) };
}

export function expressPriceProducts() {
  return Object.entries(EXPRESS_PRODUCTS).flatMap(([type, settings]) =>
    [expressPriceSettings(type), ...Object.keys(settings.paperVariants || {}).map(paper => expressPriceSettings(type, paper))]);
}

/** Product IDs and billing units shared by checkout, routing and price cards. */
export function expressProductSettings(type = 'documents', paper) {
  const settings = Object.hasOwn(EXPRESS_PRODUCTS, type) ? EXPRESS_PRODUCTS[type] : null;
  const variants = settings?.paperVariants;
  const variant = typeof paper === 'string' && variants && Object.hasOwn(variants, paper) ? variants[paper] : null;
  return { type, code: variant ? paper : type, unit: variant?.unit ?? settings?.unit ?? 'unit',
    requiresManualSelection: variant?.requiresManualSelection ?? settings?.requiresManualSelection ?? false };
}

export function expressOrderProduct(type, prints, unitCount) {
  const products = prints.map(print => expressProductSettings(print.productType ?? type, print.paper));
  const product = products.find(row => row.requiresManualSelection) ?? products[0] ?? expressProductSettings(type);
  return { ...product, unitCount: unitCount ?? prints.reduce((total, print) =>
    total + (print.pages?.printed ?? 0) * (print.copies ?? 1), 0) };
}

export function expressProductForOrder(order) {
  const express = order.expressOrder;
  return express.product ?? expressOrderProduct(express.routing?.productType, express.printSettings || []);
}
