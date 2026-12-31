/**
 * Express prices written from a shop's Add products table (gridgo-supplier#347,
 * server PR S3). Contract: docs/PRODUCT_TEMPLATES_API.md#express-from-the-table
 * and docs/EXPRESS_API.md#express-prices-from-an-add-products-table.
 *
 * A v2 save of a service marked `express: documents | plans` also writes the
 * listing's Express price rows (`expressPricing`) from the same filled boxes,
 * so the table is the one place the shop enters those prices:
 *
 * - Documents: each row writes its tier (B&W -> bw, Light colour -> light,
 *   Full colour -> full) for each paper of its column. A paper with no filled
 *   box has no row, so it is not offered on Express (A3 only when filled).
 * - Plans: each row writes its plan type and ink; each column writes every
 *   size of its pair (A2 and 20x30, A1 and 24x36, 30x40, A0 and 36x42).
 *
 * Only the cells the shop saved are written. Nothing here touches another
 * listing. A table listing prices only from those rows: never from its
 * options, the platform's default rates, or another listing.
 */
import { listingPrintLayouts, PRINT_LAYOUTS } from "./print-layout.js";

const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const positive = (n) => Number.isSafeInteger(n) && n > 0;
const configurationRequired = () => {
  throw Object.assign(new Error("express_listing_configuration_required"), { status: 409, code: "express_listing_configuration_required" });
};

/** A listing saved from an Add products Express service (Documents or Plans). */
export function isTableExpressItem(item) {
  return Boolean(item?.templateData?.addProductsServiceId && item.templateData.addProductsExpress);
}

/**
 * THE switch predicate: whether a listing takes part in Express as an Add
 * products table may. Every older listing does; a table only while
 * `addProducts.enabled` is on. It is the only place any Express read consults
 * the switch, through the three readers below. With the switch off a table is
 * read exactly as dev reads it: an earlier (S2) table as it is, a table with
 * Express rows as if those rows, its Express flag and its table marker did not
 * exist. Nothing is rewritten; turned on again, the table returns as saved.
 */
export function tableListingTakesPartInExpress(settings, item) {
  return !isTableExpressItem(item) || settings?.addProducts?.enabled === true;
}
/** A table listing Express prices from its own boxes (table branches). */
export const expressTableListing = (settings, item) => isTableExpressItem(item) && tableListingTakesPartInExpress(settings, item);
/** The listing's Express opt-in flag, as Express reads must see it. */
export const expressFlag = (settings, item) => item?.express === true && tableListingTakesPartInExpress(settings, item);
/** The listing's Express price rows, as Express reads must see them. */
export const expressPricingOf = (settings, item) => (tableListingTakesPartInExpress(settings, item) ? item?.expressPricing : undefined);

/**
 * Same day on an Add products Express table (CEO answer of 6 December 2026):
 * ready before the shop closes today, not two hours. Read through the switch,
 * so a switched-off table is never read as Same day.
 */
export const readyByCloseListing = (settings, item) => item?.readyByClose === true && expressTableListing(settings, item);

/** Whether a table listing has any Express price row to sell from. */
export function tableExpressPriced(item) {
  const pricing = item?.expressPricing;
  if (!isObject(pricing)) return false;
  if (item.templateData.addProductsExpress === "plans")
    return Object.values(pricing.plans || {}).some((sizes) => Object.values(sizes || {}).some((tiers) => Object.values(tiers || {}).some(positive)));
  return Object.entries(pricing).some(([paper, tiers]) => paper !== "plans" && Object.values(tiers || {}).some(positive));
}

/**
 * The Express price rows a saved table writes: `{a4:{bw,light,full}, …}` for
 * Documents (only the tiers filled), `{plans:{<type>:{<size>:{<ink>}}}}` for
 * Plans. `rows` are the saved boxes `{axes:{row,column}, priceMinor}`.
 */
export function expressPricingFromTable(service, rows) {
  const boxes = expressBoxes(service, rows);
  const pricing = {};
  for (const { optionKey, priceMinor } of rows) {
    const box = boxes[optionKey];
    if (!box) continue;
    if (service.express === "documents") {
      for (const paper of box.papers) for (const tier of box.tiers) (pricing[paper] ||= {})[tier] = priceMinor;
    } else {
      const type = ((pricing.plans ||= {})[box.planType] ||= {});
      for (const size of box.sizes) for (const tier of box.tiers) (type[size] ||= {})[tier] = priceMinor;
    }
  }
  return pricing;
}

/**
 * Which Express rows each saved box writes, kept on the listing
 * (`template.expressBoxes`) so a later edit of the service definition never
 * changes what an already saved listing sells until the shop saves again,
 * except that client views drop a box no longer on the table
 * (src/add-products-orphans.js).
 */
export function expressBoxes(service, rows) {
  const tableRows = new Map(service.table.rows.map((r) => [r.key, r]));
  const columns = new Map(service.table.columns.map((c) => [c.key, c]));
  const boxes = {};
  for (const { optionKey, axes } of rows) {
    const row = tableRows.get(axes.row)?.express, column = columns.get(axes.column)?.express;
    if (!row || !column) continue;
    boxes[optionKey] = service.express === "documents"
      ? { papers: [...column.papers], tiers: [...row.tiers] }
      : { planType: row.planType, sizes: [...column.sizes], tiers: [...row.tiers] };
  }
  return boxes;
}

/** The listing fields an Express table save sets besides its price rows. */
export function tableExpressFields(item) {
  // Every print layout, as an Ask price listing takes; Document printing on
  // Express needs at least one (documentExpressNeedsLayout).
  return { express: true, printLayouts: listingPrintLayouts(item).length ? listingPrintLayouts(item) : [...PRINT_LAYOUTS] };
}

/**
 * The box a print sells from on a table listing, and its rate. Documents need
 * a filled box for every tier the prepared pages print in (`tiers`), and only
 * those; before pages are known, the B&W box for a black-and-white print and
 * the Full colour box for colour (the whole-file rate it is then charged).
 * Per-page prices come from the rows in express-shop-pricing.js. Plans take
 * the box of the plan type, ink and size. A cell the shop left empty is not
 * offered: 409 express_listing_configuration_required, never a fallback.
 */
export function tableExpressOptions(store, item, print, { unpriced = false, tiers: pageTiers = null } = {}) {
  const kind = item.templateData.addProductsExpress;
  // Released prints name only Plans; anything else is Documents.
  const productType = print.productType ?? "documents";
  if (productType !== kind) configurationRequired();
  const optionKeys = item.templateData.optionKeys || {};
  const boxes = item.templateData.expressBoxes || {};
  let tier, rateMinor, fits;
  if (kind === "plans") {
    const ink = print.ink ?? (print.planType === "whiteprint" ? print.colour : "blue");
    rateMinor = item.expressPricing?.plans?.[print.planType]?.[print.paper]?.[ink];
    fits = (box) => box?.planType === print.planType && box.tiers.includes(ink) && box.sizes.includes(print.paper);
  } else {
    // The tiers the print actually needs: those of its prepared pages, or,
    // before pages are known, B&W or Full colour (the whole-file fallback rate).
    const tiers = pageTiers?.length ? pageTiers : [print.colour === "bw" ? "bw" : "full"];
    const rates = item.expressPricing?.[print.paper] || {};
    if (!unpriced && !tiers.every((t) => positive(rates[t]))) configurationRequired();
    // The box of the dearest tier present stands for the print on the order line.
    tier = ["full", "light", "bw"].find((t) => tiers.includes(t));
    rateMinor = rates[tier];
    fits = (box) => Boolean(box?.papers) && box.tiers.includes(tier) && box.papers.includes(print.paper);
  }
  if (!unpriced && !positive(rateMinor)) configurationRequired();
  const groups = (store.catalogOptionGroups || []).filter((g) => g.catalogItemId === item.id && (g.kind || "spec") === "spec");
  const groupIds = new Set(groups.map((g) => g.id));
  const option = (store.catalogOptions || []).find((o) => groupIds.has(o.optionGroupId) && o.active !== false
    && fits(boxes[optionKeys[o.id] ?? o.specBinding?.value]));
  // An approved table may have no saved option for a server-resolved
  // preview tier. No synthetic option or unrelated box is persisted.
  if (!option && item.marketSources?.[tier] && positive(rateMinor))
    return { optionIds: [], paperStock: null, rateMinor };
  if (!option) configurationRequired();
  return { optionIds: [option.id], paperStock: null, rateMinor: unpriced ? 0 : rateMinor };
}

/**
 * The approved version of a table listing that genuinely sells on Express: a
 * table saved with Express price rows (S3). A table saved before that (S2:
 * `express` false, no rows) is not, whatever its review state.
 */
export function approvedExpressTable(settings, item) {
  if (!tableListingTakesPartInExpress(settings, item)) return false;
  const approved = item?.approvedSnapshot ? item.approvedSnapshot.item : (item?.reviewStatus ?? "approved") === "approved" ? item : null;
  return Boolean(approved && isTableExpressItem(approved) && approved.express === true && tableExpressPriced(approved));
}

/**
 * The one rule for which listing prices a file at a shop: one file is priced
 * by ONE listing.
 * The shop's table listing prices the file when its approved table has a
 * filled box for everything the file needs (its paper and every tier present
 * in the print; for Plans its type, ink and size). Otherwise an older listing
 * prices the whole file if it alone can; otherwise the shop is not offered for
 * that file. Every page charge of the file comes from that one listing. Each
 * file of an order is resolved on its own, so two files may use two listings
 * of one shop. A `named` listing is only a hint: it is preferred among the
 * older listings that can price the file, never over the rule. `prices(item)`
 * answers whether a listing can price the file. Used by the map card, the
 * quote and the draft (checkout keeps the draft's listing).
 */
export function expressListingForFile(settings, candidates, named, prices) {
  const isTable = (item) => expressTableListing(settings, item);
  if (!candidates.some(isTable)) return named ?? candidates.find(prices) ?? null; // as before tables
  const table = candidates.find((item) => isTable(item) && prices(item));
  if (table) return table;
  if (named && !isTable(named) && prices(named)) return named;
  // None can: the named listing (or the first) answers why.
  return candidates.find((item) => !isTable(item) && prices(item)) ?? named ?? null;
}

/**
 * Table first: order one shop's Express listings so its Add products table
 * listings come before every other listing (map `catalogItemIds` and the
 * quoted card's listing order), stable within each group. Which listing
 * prices a file is decided by expressListingForFile.
 */
export function tableFirstExpressListings(settings, listings) {
  const isTable = (item) => expressTableListing(settings, item);
  return [...listings.filter(isTable), ...listings.filter((item) => !isTable(item))];
}
