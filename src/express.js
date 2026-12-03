import { listingPrintLayouts } from './print-layout.js';

export function documentExpressNeedsLayout(item) {
  return item?.subcategoryCode === 'document_printing' && listingPrintLayouts(item).length === 0;
}

/** The legacy listing switch remains editable. It never bypasses scheduling.
 * Existing orders retain their Express tag and immutable promises. */
export function listingExpress(item) {
  return item?.express === true && !documentExpressNeedsLayout(item);
}
