import { resolveCategoryCode } from './taxonomy.js';

// A staff stop of a supplier service line (`supplier_service_stops`). The shop
// owns its line rows and may delete, resubmit or recategorize them, so only
// this record proves that staff stopped a line. It is kept per line and
// category with the line's product-family scope at the moment of the stop, and
// staff making that line live again clears every record of the line.
// Contract: docs/EXPRESS_API.md#ask-price-b5d1c667-eff9504f.

/**
 * What a line covers: its category and the product families (taxonomy
 * subcategories of that category) its listings name, plus Documents for a
 * declared document line. Families outside its current category are dropped.
 * Null families mean a legacy broad line: the whole category.
 */
export function lineScope(store, line) {
  const category = resolveCategoryCode(store.taxonomy, line.categoryCode)?.code;
  const inCategory = code => (store.taxonomy?.subcategories || []).some(row => row.code === code && row.categoryCode === category);
  const codes = new Set((store.catalogItems || [])
    .filter(item => item.supplierServiceId === line.id && item.subcategoryCode && inCategory(item.subcategoryCode))
    .map(item => item.subcategoryCode));
  if (line.documentCapabilities && typeof line.documentCapabilities === 'object' && inCategory('document_printing')) codes.add('document_printing');
  return { categoryCode: line.categoryCode, subcategoryCodes: codes.size ? [...codes].sort() : null };
}

/**
 * The one coverage answer for a stop and for a live line, so the two can never
 * disagree: whether `holder` ({ categoryCode, subcategoryCodes }) covers the
 * requested product family. Product family where known, parent category for a
 * legacy broad holder. A stop of a line deleted before stops were recorded has
 * no known category and covers every product.
 */
export function coversProduct(taxonomy, holder, subcategory) {
  if (holder.categoryCode == null) return true;
  if (resolveCategoryCode(taxonomy, holder.categoryCode)?.code !== subcategory.categoryCode) return false;
  return !holder.subcategoryCodes?.length || holder.subcategoryCodes.includes(subcategory.code);
}

export const stopId = (serviceId, categoryCode) => `${serviceId}:${categoryCode ?? '*'}`;

// Both scopes: null (the whole category) wins.
const widerScope = (a, b) => a == null || b == null ? null : [...new Set([...a, ...b])].sort();

/**
 * Record a stop in the same transaction as the suspension. Call at every staff
 * path that suspends a line. A later stop of a line the shop moved adds a
 * record for the new category; one in the same category while the first still
 * holds keeps its time, actor and reason and only widens its scope.
 */
export function recordServiceStop(store, service, { at, actorId = null, reason = null }) {
  const id = stopId(service.id, service.categoryCode);
  const { subcategoryCodes } = lineScope(store, service);
  const stops = store.supplierServiceStops ||= [];
  const index = stops.findIndex(row => row.id === id);
  const held = index >= 0 && !stops[index].clearedAt ? stops[index] : null;
  const stop = held ? { ...held, subcategoryCodes: widerScope(held.subcategoryCodes, subcategoryCodes) }
    : { id, supplierServiceId: service.id, supplierId: service.supplierId, categoryCode: service.categoryCode,
      subcategoryCodes, stoppedAt: at, stoppedBy: actorId, reason, clearedAt: null, clearedBy: null };
  if (index < 0) stops.push(stop); else stops[index] = stop;
}

/**
 * Before a shop route takes a suspended line out of suspension (resubmit,
 * withdraw, delete or move), make sure its stop is on record. This captures a
 * suspension that an older API wrote without a record during a rollout.
 */
export function keepStopBeforeShopChange(store, service, at) {
  if (service.state !== 'suspended') return;
  recordServiceStop(store, service, { at: service.suspendedAt || at, actorId: service.suspendedBy ?? null, reason: service.suspendReason ?? null });
}

/** Clear every stop of the line. Call only where staff make that line live. */
export function clearServiceStop(store, service, { at, actorId = null }) {
  for (const stop of store.supplierServiceStops || []) {
    if (stop.supplierServiceId === service.id && !stop.clearedAt) Object.assign(stop, { clearedAt: at, clearedBy: actorId });
  }
}

/**
 * Stops that still hold for a shop: each uncleared record at its recorded
 * scope, and every line suspended right now at its current scope. A line moved
 * to another category while suspended therefore holds both.
 */
export function activeServiceStops(store, supplierId) {
  const recorded = (store.supplierServiceStops || []).filter(row => row.supplierId === supplierId && !row.clearedAt)
    .map(row => ({ categoryCode: row.categoryCode ?? null, subcategoryCodes: row.subcategoryCodes ?? null }));
  const current = (store.supplierServices || []).filter(row => row.supplierId === supplierId && row.state === 'suspended')
    .map(row => lineScope(store, row));
  return [...recorded, ...current];
}
