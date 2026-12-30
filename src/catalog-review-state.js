import { inheritShopMoneyDeadlines } from './shop-money-policy.js';
/** Approved composite snapshots isolate supplier drafts from every client price path. */
import { canonicalColourPricing } from './colour-pricing.js';
import { inheritQuoteViewer } from './quote-listings.js';
import { orphanedBoxes, withoutOrphanedBoxes } from './add-products-orphans.js';
import { isReadOnlyStore } from './read-only-stores.js';

// Legacy signup created fixed size/colour variants alongside the service.
// Only those variants started at platform prices, with zero option modifiers.
// A3 always required a shop price, as did later ordinary catalogue listings.
export function legacySignupCapability(store, item) {
  if (item.subcategoryCode !== 'document_printing') return null;
  const service = store.supplierServices?.find(row => row.id === item.supplierServiceId);
  const capability = service?.documentCapabilities;
  if (!capability || capability.pricesMinor || item.expressPricing || item.templateData?.expressAskPrice
    || item.createdAt !== service.createdAt) return null;
  return capability;
}

// A pending edit made before shop_base_price_set still carries the last
// approved price. Preserve this fact when approval retires the snapshot.
export function savedShopBasePrice(item) {
  const approved = item.approvedSnapshot?.item?.basePriceMinor;
  return item.basePriceMinor > 0 && (item.shopBasePriceSet === true ||
    (Number.isSafeInteger(approved) && approved !== item.basePriceMinor));
}

export const CATALOG_REVIEW_TABLES = [
  "catalogItems", "catalogOptionGroups", "catalogOptions", "catalogItemPhotos",
  "catalogPriceTiers", "catalogSpeedTiers", "catalogItemFileFormats",
];
const LIVE_FIELDS = ["name", "description", "active", "sortOrder", "suspendedAt", "suspendReason", "suspendedBy", "turnaroundMode", "turnaroundDays", "minimumTurnaroundDays", "turnaroundMinutes", "minimumTurnaroundMinutes", "turnaroundHours", "minimumTurnaroundHours", "express",
  // Same day on an Add products table (ready before the shop closes today) is part of the live ready time.
  "readyByClose",
  // A sample offer applies at once and never reopens review (docs/SAMPLE_FIRST_API.md).
  "sampleAvailable", "samplePriceMinor"];

export function listingSnapshot(store, item) {
  const { approvedSnapshot, reviewStatus, reviewReason, reviewedAt, reviewedBy, ...record } = item;
  const snapshot = { item: structuredClone(record) };
  if (record.colourPricing != null) snapshot.item.colourPricing = canonicalColourPricing(record.colourPricing);
  const groups = (store.catalogOptionGroups || []).filter(row => row.catalogItemId === item.id);
  for (const key of CATALOG_REVIEW_TABLES.slice(1)) {
    snapshot[key] = structuredClone((store[key] || []).filter(row => key === "catalogOptions"
      ? groups.some(group => group.id === row.optionGroupId) : row.catalogItemId === item.id));
  }
  return snapshot;
}

export function sensitiveSnapshot(snapshot) {
  const value = structuredClone(snapshot);
  // Normalize optional defaults so a released client's text-only PATCH cannot
  // open a review merely by materializing null pricing fields on an old row.
  const fields = ["supplierServiceId", "subcategoryCode", "basePriceMinor", "pricingUnit", "packageQty", "measureUnit",
    "minimumWidthMilli", "minimumHeightMilli", "minimumLengthMilli", "minimumOrderQuantity", "printerMaxWidthFeet", "printLayouts", "fileFormatMode", "pricedByColour", "oneColour", "colourPricing", "expressPricing",
    // What a price is per (Add products); null on every other listing.
    "unitName"];
  value.item = Object.fromEntries(fields.map(key => [key, snapshot.item[key] ??
    (key === "pricedByColour" || key === "oneColour" ? false : key === "pricingUnit" ? "per_unit" : key === "fileFormatMode" ? "inherit" : key === "printLayouts" ? [] : null)]));
  value.item.colourPricing = canonicalColourPricing(value.item.colourPricing);
  function stable(record) {
    if (Array.isArray(record)) return record.map(stable);
    if (record && typeof record === "object") return Object.fromEntries(Object.keys(record).sort()
      .filter(key => !["version", "createdAt", "updatedAt"].includes(key)).map(key => [key, stable(record[key])]));
    return record;
  }
  return JSON.stringify(stable(value));
}

export function startListingReview(store, item, previous = listingSnapshot(store, item)) {
  if ((item.reviewStatus || "approved") === "approved") item.approvedSnapshot = previous;
  item.reviewStatus = "pending";
  item.reviewReason = null;
  item.reviewedAt = null;
  item.reviewedBy = null;
  retainApprovedPhotos(store, item);
}

export function retainApprovedPhotos(store, item) {
  const photos = [...(item.approvedSnapshot?.catalogItemPhotos || []), ...(store.catalogItemPhotos || []).filter(row => row.catalogItemId === item.id)];
  const fileIds = new Set(photos.map(row => row.fileId));
  for (const file of store.files || []) {
    if (!fileIds.has(file.fileId)) file.references = (file.references || []).filter(row => !(row.type === "supplier_catalog_item" && row.id === item.id));
  }
  for (const photo of photos) {
    const file = (store.files || []).find(row => row.fileId === photo.fileId);
    if (!file) continue;
    file.references ||= [];
    if (!file.references.some(row => row.type === "supplier_catalog_item" && row.id === item.id)) {
      file.references.push({ type: "supplier_catalog_item", id: item.id, field: "photos" });
    }
  }
}

const APPROVED_VIEW = Symbol("approvedCatalogView");
const READ_ONLY_APPROVED_VIEW = Symbol("readOnlyApprovedCatalogView");

// A read-only store cannot change, so its orphaned boxes are found once: the
// many nested view calls of one read stop rescanning every option.
const readOnlyOrphans = new WeakMap();
function orphansFor(store, view) {
  if (!isReadOnlyStore(store)) return orphanedBoxes(view);
  let found = readOnlyOrphans.get(store);
  if (!found) readOnlyOrphans.set(store, (found = orphanedBoxes(view)));
  return found;
}

// Views taken once for the length of one projection (withSettledCatalogView).
const settledViews = new WeakMap();

/**
 * Run `read(view)` with `approvedCatalogView(store)` taken once: every nested
 * call on `store` inside `read` returns that same view instead of rebuilding
 * it. `read` must only project; the view is released when it returns, so a
 * writable store that changes afterwards is judged afresh.
 */
export function withSettledCatalogView(store, read) {
  if (store[APPROVED_VIEW] || settledViews.has(store)) return read(approvedCatalogView(store));
  const view = approvedCatalogView(store);
  settledViews.set(store, view);
  try {
    return read(view);
  } finally {
    settledViews.delete(store);
  }
}
function catalogView(store) {
  const readOnly = isReadOnlyStore(store) || Boolean(store[READ_ONLY_APPROVED_VIEW]);
  const view = inheritQuoteViewer(store, { ...store, [APPROVED_VIEW]: true, [READ_ONLY_APPROVED_VIEW]: readOnly });
  inheritShopMoneyDeadlines(store, view);
  for (const key of CATALOG_REVIEW_TABLES) view[key] = [...(store[key] || [])];
  return view;
}

export const isReadOnlyApprovedCatalogView = store => Boolean(store?.[READ_ONLY_APPROVED_VIEW]);

/**
 * Shallow-clone an already-approved catalog view with transient overrides
 * (such as empty draft cart arrays or an open-hours copy of one profile),
 * preserving `[APPROVED_VIEW]` (and `[READ_ONLY_APPROVED_VIEW]` only when
 * derived from a read-only store) so per-shop quotes never rebuild snapshots
 * or rescan orphaned boxes on every shop.
 */
export function cloneApprovedCatalogView(store, patch = {}) {
  const view = approvedCatalogView(store);
  const readOnly = isReadOnlyStore(store) || Boolean(view[READ_ONLY_APPROVED_VIEW]);
  return { ...view, ...patch, [APPROVED_VIEW]: true, [READ_ONLY_APPROVED_VIEW]: readOnly };
}

/**
 * What clients see: approved versions of listings under review, without the
 * Add products prices the current table can no longer show
 * (src/add-products-orphans.js).
 */
export function approvedCatalogView(store) {
  if (store[APPROVED_VIEW]) return store;
  if (settledViews.has(store)) return settledViews.get(store);
  const revisions = (store.catalogItems || []).filter(item => item.approvedSnapshot);
  if (!revisions.length) return withoutOrphanedBoxes(store, catalogView, orphansFor(store, store));
  const view = catalogView(store);
  for (const draft of revisions) {
    const snapshot = draft.approvedSnapshot;
    const item = { ...snapshot.item, reviewStatus: "approved" };
    if (item.colourPricing != null) item.colourPricing = canonicalColourPricing(item.colourPricing);
    for (const key of LIVE_FIELDS) {
      if (Object.hasOwn(draft, key)) item[key] = draft[key];
      else delete item[key];
    }
    view.catalogItems = view.catalogItems.map(row => row.id === draft.id ? item : row);
    const groupIds = new Set((store.catalogOptionGroups || []).filter(row => row.catalogItemId === draft.id).map(row => row.id));
    for (const key of CATALOG_REVIEW_TABLES.slice(1)) {
      view[key] = view[key].filter(row => key === "catalogOptions" ? !groupIds.has(row.optionGroupId) : row.catalogItemId !== draft.id);
      view[key].push(...(snapshot[key] || []).map(row => {
        if (key === "catalogOptions") return { ...row, sourceOptionId: (store.catalogOptions || []).some(option => option.id === row.id) ? row.id : null };
        if (key === "catalogOptionGroups") return { ...row, sourceOptionGroupId: (store.catalogOptionGroups || []).some(group => group.id === row.id) ? row.id : null };
        return row;
      }));
    }
  }
  return withoutOrphanedBoxes(view, (own) => own, orphansFor(store, view));
}
