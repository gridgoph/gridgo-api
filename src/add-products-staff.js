/**
 * Staff edits of a shop's Add products data from the dashboard
 * (gridgo-supplier#347, CEO Q10: "Staff edits from the dashboard go live at
 * once and are audited").
 *
 * - `POST /ops/shops/:supplierId/template-products` and its `PUT …/:itemId`
 *   take the shop's own v2 price-table body plus a required `reason`. The table
 *   is validated by the shop's own save (src/add-products-save.js) and goes
 *   live at once, with no price check.
 * - `PUT /ops/shops/:supplierId/accepted-formats` takes the shop's own
 *   "Same for all my services" body plus a required `reason`
 *   (src/add-products-golive.js).
 *
 * Every staff edit writes an audit row with the staff user, the reason and the
 * before and after values, and tells the shop (and Operations and Super Admin)
 * in their inbox, as a listing take-down does.
 * Contract: docs/PRODUCT_TEMPLATES_API.md#staff-edits-of-add-products-data.
 */
import { fail } from "./product-template-common.js";
import { privilegedAdminMemberships, queueInvalidate } from "./notifications.js";

export const STAFF_REASON_MAX = 2000;

/** The required staff reason, trimmed; the body without it for the shop's own validation. */
export function staffReason(body) {
  const { reason, ...rest } = body;
  const value = typeof reason === "string" ? reason.trim() : "";
  if (!value) fail("reason_required", "Enter a reason. The shop sees it, and GRIDGO keeps it in the audit log.", 400, { field: "reason" });
  if (value.length > STAFF_REASON_MAX) fail("reason_too_long", "The reason must be at most 2,000 characters.", 400, { field: "reason" });
  return { reason: value, body: rest };
}

/** A listing's own files: `{mode, formatCodes}` (codes only for its own override). */
export function listingFiles(store, item) {
  const mode = item.fileFormatMode || "inherit";
  return {
    mode,
    formatCodes: mode === "override"
      ? (store.catalogItemFileFormats || []).filter((r) => r.catalogItemId === item.id).map((r) => r.formatCode).sort()
      : [],
  };
}

/** What a staff table edit can change, for the audit row's before and after. */
export function addProductsAuditView(store, item) {
  const groupId = item.templateData?.groupId || `${item.id}_template_variants`;
  const keys = item.templateData?.optionKeys || {};
  const prices = {};
  for (const option of (store.catalogOptions || []).filter((o) => o.optionGroupId === groupId).sort((a, b) => a.sortOrder - b.sortOrder))
    prices[keys[option.id] ?? option.id] = item.basePriceMinor + option.priceModifierMinor;
  return {
    prices,
    unit: { choice: item.templateData?.addProductsUnit ?? null, pricingUnit: item.pricingUnit ?? null, packageQty: item.packageQty ?? null, unitName: item.unitName ?? null },
    minimumOrderQuantity: item.minimumOrderQuantity ?? null,
    rowNames: structuredClone(item.templateData?.rowNames || {}),
    readyTime: item.templateData?.readyTime ?? null,
    readyByClose: item.readyByClose === true,
    supplierServiceId: item.supplierServiceId ?? null,
    files: listingFiles(store, item),
    expressPricing: item.expressPricing ? structuredClone(item.expressPricing) : null,
    reviewStatus: item.reviewStatus || "approved",
  };
}

/**
 * Tell the shop, and Operations and Super Admin, what staff changed and why.
 * One inbox row each, like a listing take-down's notice.
 */
export function staffEditNotice(store, args, { supplierId, catalogItemId = null, title, staffTitle, body }) {
  const at = args.now();
  const staff = privilegedAdminMemberships(store);
  const recipients = [{ userId: supplierId, role: "supplier" }, ...staff];
  store.notifications ||= [];
  for (const r of recipients)
    store.notifications.push({
      id: args.id("ntf"), userId: r.userId, appRole: r.role, type: "add_products_staff_edit",
      title: r.role === "supplier" ? title : staffTitle, body, ...(catalogItemId ? { catalogItemId } : {}), read: false, at,
    });
  const userIds = [...new Set(recipients.map((r) => r.userId))];
  queueInvalidate(store, { resource: "notifications", userIds });
  queueInvalidate(store, { resource: "catalog", ...(catalogItemId ? { id: catalogItemId } : {}), supplierId, userIds });
}
