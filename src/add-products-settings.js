/**
 * Platform switch for the shop "Add products" flow. Both default off: the shop
 * app keeps the v1 flow until `enabled`, and `autoApprove` (read by the later
 * save release) publishes new Add products listings without the price check.
 * Kept import-free so operational settings can load it without a cycle.
 */
export const addProductsSettings = (settings) => ({ enabled: false, autoApprove: false, ...settings?.addProducts });

export function validateAddProductsSettings(settings) {
  const value = settings?.addProducts;
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some((k) => !["enabled", "autoApprove"].includes(k))
    || Object.values(value).some((v) => typeof v !== "boolean")) {
    throw Object.assign(new Error("invalid_add_products_settings"), { status: 400, code: "invalid_add_products_settings" });
  }
}
