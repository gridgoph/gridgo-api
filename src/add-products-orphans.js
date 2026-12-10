/**
 * Saved Add products prices the current table can no longer show
 * (gridgo-supplier#347, decided 8 December 2026, answer 2). Contract:
 * docs/PRODUCT_TEMPLATES_API.md#prices-no-longer-on-the-table.
 *
 * A listing saved from an Add products service keeps one option per filled box,
 * keyed `<row>.<column>[.<extra>]`. When Operations (or a seed revision) later
 * removes that row, column or sheet size from the service's table, or takes the
 * whole service off the shop's Add products list (hidden, or back to SOON), the
 * saved box is "orphaned": the shop app lists it as "No longer on the table"
 * and clients must not see, match on or pay it until the shop saves the table
 * again. This is the shop app's own rule (a saved key is shown only when it is
 * one of the current table's boxes), so the two never disagree.
 *
 * Nothing is rewritten: the shop's own reads keep every saved price, and the
 * client side drops orphaned boxes only in `approvedCatalogView`, the one view
 * every client price path already reads.
 */
import { derivedOptions } from "./add-products.js";

const BOX_FIELD = "add_products_box";
const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);

// One key set per service table object; a service edit replaces its row.
const tableKeys = new WeakMap();

/** The boxes the service's current table shows, or an empty set when it shows none. */
function currentBoxes(service) {
  if (!service || service.active === false || service.status !== "open" || !isObject(service.table)) return new Set();
  let keys = tableKeys.get(service.table);
  if (!keys) tableKeys.set(service.table, (keys = new Set(derivedOptions(service.table).map((o) => o.key))));
  return keys;
}

/** The saved box an option prices, or null for any other option (Extras included). */
export function savedBoxKey(item, option) {
  if (option?.specBinding?.fieldCode === BOX_FIELD && typeof option.specBinding.value === "string") return option.specBinding.value;
  const key = item?.templateData?.optionKeys?.[option?.id];
  return typeof key === "string" ? key : null;
}

/**
 * `Map<itemId, Set<optionKey>>` of the orphaned boxes of every Add products
 * listing in `store` (as the store holds it: pass the approved view for what
 * clients see). Empty when no listing has one; no option table is scanned
 * unless the store holds an Add products listing.
 */
export function orphanedBoxes(store) {
  const tables = new Map();
  for (const item of store.catalogItems || []) {
    const serviceId = item.templateData?.addProductsServiceId;
    if (serviceId) tables.set(item.id, { item, serviceId });
  }
  const found = new Map();
  if (!tables.size) return found;
  const services = new Map((store.addProductsServices || []).map((s) => [s.id, s]));
  const groups = new Map();
  for (const group of store.catalogOptionGroups || []) if (tables.has(group.catalogItemId)) groups.set(group.id, group.catalogItemId);
  if (!groups.size) return found;
  for (const option of store.catalogOptions || []) {
    const itemId = groups.get(option.optionGroupId);
    if (!itemId) continue;
    const { item, serviceId } = tables.get(itemId);
    const key = savedBoxKey(item, option);
    if (key == null || currentBoxes(services.get(serviceId)).has(key)) continue;
    if (!found.has(itemId)) found.set(itemId, new Set());
    found.get(itemId).add(key);
  }
  return found;
}

/** The Express rows the kept boxes write, as `"paper|tier"` or `"plans|type|size|tier"`. */
function keptExpressRows(boxes) {
  const rows = new Set();
  for (const box of Object.values(boxes)) {
    if (!isObject(box)) continue;
    for (const tier of box.tiers || []) {
      if (box.planType) for (const size of box.sizes || []) rows.add(`plans|${box.planType}|${size}|${tier}`);
      else for (const paper of box.papers || []) rows.add(`${paper}|${tier}`);
    }
  }
  return rows;
}

/** A listing's Express rows without those only orphaned boxes wrote. */
function keptExpressPricing(pricing, boxes) {
  if (!isObject(pricing)) return pricing;
  const kept = keptExpressRows(boxes);
  const out = {};
  for (const [paper, tiers] of Object.entries(pricing)) {
    if (!isObject(tiers)) continue;
    if (paper === "plans") {
      for (const [type, sizes] of Object.entries(tiers)) for (const [size, inks] of Object.entries(sizes || {}))
        for (const [ink, price] of Object.entries(inks || {}))
          if (kept.has(`plans|${type}|${size}|${ink}`)) ((((out.plans ||= {})[type] ||= {})[size] ||= {})[ink] = price);
    } else {
      for (const [tier, price] of Object.entries(tiers)) if (kept.has(`${paper}|${tier}`)) (out[paper] ||= {})[tier] = price;
    }
  }
  return out;
}

/**
 * The client copy of `view` (already the approved view, or the store itself
 * when nothing is under review): orphaned boxes are removed from the options,
 * and from an Express table's `expressBoxes` and `expressPricing`. A listing
 * left with no box reads as unavailable (`option_group:<id>` blocker; off
 * Express). Rows are copied, never mutated, so the source store is untouched.
 * `copy(view)` makes the writable shell when `view` is the store itself.
 */
export function withoutOrphanedBoxes(view, copy) {
  const orphans = orphanedBoxes(view);
  if (!orphans.size) return view;
  const out = copy(view);
  const items = new Map((out.catalogItems || []).filter((i) => orphans.has(i.id)).map((i) => [i.id, i]));
  const groups = new Map((out.catalogOptionGroups || []).filter((g) => items.has(g.catalogItemId)).map((g) => [g.id, g.catalogItemId]));
  out.catalogOptions = (out.catalogOptions || []).filter((option) => {
    const itemId = groups.get(option.optionGroupId);
    return !itemId || !orphans.get(itemId).has(savedBoxKey(items.get(itemId), option));
  });
  out.catalogItems = out.catalogItems.map((item) => {
    const gone = orphans.get(item.id);
    if (!gone || !isObject(item.templateData?.expressBoxes)) return item;
    const expressBoxes = Object.fromEntries(Object.entries(item.templateData.expressBoxes).filter(([key]) => !gone.has(key)));
    return {
      ...item,
      templateData: { ...item.templateData, expressBoxes },
      expressPricing: keptExpressPricing(item.expressPricing, expressBoxes),
    };
  });
  return out;
}
