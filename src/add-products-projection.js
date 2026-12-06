/**
 * Read-side fields of a listing saved through the shop "Add products" flow
 * (gridgo-supplier#347, server PR S2): the unit noun, the minimum order in
 * pieces and the price table's layout. Listings saved any other way have no
 * `unitName` and get none of these fields, so their responses stay as they
 * were. Kept import-free so the catalogue projections can load it without a
 * cycle.
 */

/** True for a listing saved from an Add products service. */
export const isAddProductsListing = (item) => typeof item?.unitName === "string";

/** The stored minimum (ordered units, packs for a pack unit) shown back in pieces. */
export function minimumOrderPieces(item) {
  const minimum = item.minimumOrderQuantity ?? null;
  if (minimum == null) return null;
  return item.pricingUnit === "per_package" && Number.isSafeInteger(item.packageQty) ? minimum * item.packageQty : minimum;
}

/** The table layout saved with the listing, the shop's row names applied. */
export function listingTable(item) {
  const table = item.templateData?.table;
  if (!table) return null;
  const names = item.templateData.rowNames || {};
  const axis = (entries) => entries.map(({ key, label, hint }) => ({ key, label, hint: hint ?? null }));
  return {
    rowHeader: table.rowHeader,
    rows: table.rows.map(({ key, label, hint }) => ({ key, label, hint: hint ?? null, shopName: names[key] ?? null })),
    columns: axis(table.columns),
    extraAxis: table.extraAxis ? { key: table.extraAxis.key, label: table.extraAxis.label, values: axis(table.extraAxis.values) } : null,
  };
}

/** `{unitName, minimumOrderPieces, table}` for an Add products listing, `{}` otherwise. */
export function addProductsListingFields(item) {
  if (!isAddProductsListing(item)) return {};
  return { unitName: item.unitName, minimumOrderPieces: minimumOrderPieces(item), table: listingTable(item) };
}
