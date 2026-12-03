import { listingPrintLayouts } from './print-layout.js';

export function documentExpressNeedsLayout(item) {
  return item?.subcategoryCode === 'document_printing' && listingPrintLayouts(item).length === 0;
}

/** The legacy listing switch remains editable. It never bypasses scheduling.
 * Existing orders retain their Express tag and immutable promises. */
export function listingExpress(item) {
  return item?.express === true && !documentExpressNeedsLayout(item);
}

const EXPRESS_PRODUCTS = {
  documents: { unit: 'page', paperVariants: { a3: { requiresManualSelection: true } } },
  plans: { unit: 'sheet', requiresManualSelection: true },
};

/** Product IDs and billing units shared by checkout, routing and price cards. */
export function expressProductSettings(type = 'documents', paper) {
  const settings = Object.hasOwn(EXPRESS_PRODUCTS, type) ? EXPRESS_PRODUCTS[type] : null;
  const variants = settings?.paperVariants;
  const variant = variants && Object.hasOwn(variants, paper) ? variants[paper] : null;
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
