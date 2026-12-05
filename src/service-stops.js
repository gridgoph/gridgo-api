import { resolveCategoryCode } from './taxonomy.js';

// A staff stop of a supplier service line (`supplier_service_stops`). The shop
// owns its line rows and may delete, resubmit or recategorize them, so only
// this record proves that staff stopped a line. It keeps the line's category
// and product-family scope from the moment of the stop, and staff making that
// line live again clears it. Contract: docs/EXPRESS_API.md#ask-price-b5d1c667-eff9504f.

// The product families the line's listings name, plus Documents for a declared
// document line. Null means a legacy broad line: the whole category.
export function serviceScope(store, service) {
  const codes = new Set((store.catalogItems || [])
    .filter(item => item.supplierServiceId === service.id && item.subcategoryCode).map(item => item.subcategoryCode));
  if (service.documentCapabilities && typeof service.documentCapabilities === 'object') codes.add('document_printing');
  return codes.size ? [...codes].sort() : null;
}

/** Record or renew the stop. Call at every staff path that suspends a line. */
export function recordServiceStop(store, service, { at, actorId = null, reason = null }) {
  const stop = { supplierServiceId: service.id, supplierId: service.supplierId, categoryCode: service.categoryCode,
    subcategoryCodes: serviceScope(store, service), stoppedAt: at, stoppedBy: actorId, reason, clearedAt: null, clearedBy: null };
  const stops = store.supplierServiceStops ||= [];
  const index = stops.findIndex(row => row.supplierServiceId === service.id);
  if (index < 0) stops.push(stop); else stops[index] = stop;
}

/** Clear the line's stop. Call only where staff make that line live. */
export function clearServiceStop(store, service, { at, actorId = null }) {
  const stop = (store.supplierServiceStops || []).find(row => row.supplierServiceId === service.id && !row.clearedAt);
  if (stop) Object.assign(stop, { clearedAt: at, clearedBy: actorId });
}

/**
 * Stops that still hold for a shop: each uncleared record at its recorded
 * scope, and every line suspended right now at its current category. A line
 * moved to another category while suspended therefore holds both.
 */
export function activeServiceStops(store, supplierId) {
  const recorded = (store.supplierServiceStops || []).filter(row => row.supplierId === supplierId && !row.clearedAt)
    .map(row => ({ categoryCode: row.categoryCode, subcategoryCodes: row.subcategoryCodes ?? null }));
  const current = (store.supplierServices || []).filter(row => row.supplierId === supplierId && row.state === 'suspended')
    .map(row => ({ categoryCode: row.categoryCode, subcategoryCodes: null }));
  return [...recorded, ...current];
}

/** Whether a stop covers one product family (a taxonomy subcategory). */
export function stopCovers(taxonomy, stop, subcategory) {
  return resolveCategoryCode(taxonomy, stop.categoryCode)?.code === subcategory.categoryCode
    && (stop.subcategoryCodes == null || stop.subcategoryCodes.includes(subcategory.code));
}
