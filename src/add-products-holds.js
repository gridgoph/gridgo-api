/**
 * What keeps a saved Add products table off sale besides its price check
 * (gridgo-supplier#347, server part 4; report section 3.10: "either way,
 * existing holds still apply"). Nothing here enforces a hold: the ordinary
 * public blockers in src/supplier-catalog.js do that. This only names them for
 * the shop's Review result ("held with reason") and the Operations notice.
 * Contract: docs/PRODUCT_TEMPLATES_API.md#files-and-save-and-go-live.
 */
import { catalogItemBlockers } from "./supplier-catalog.js";

// Moment-to-moment availability (open now, paused for missed jobs or money
// owed) and the price check itself are not holds on a table.
const NOT_HOLDS = new Set(["listing_not_approved", "shop_closed", "shop_missed_jobs", "shop_payment_overdue"]);

// Codes a more specific hold already explains.
const COVERED = {
  service_suspended: ["service_not_live"],
  listing_taken_down: ["item_inactive"],
  shop_suspended: ["supplier_not_approved"],
};

const MESSAGES = {
  service_suspended: "GRIDGO suspended this service. It goes on sale when the service is restored.",
  service_not_live: "This service is not live yet. It goes on sale when the service is live.",
  shop_suspended: "GRIDGO suspended your shop. It goes on sale when your shop is restored.",
  account_inactive: "Your account is on hold. It goes on sale when the hold is lifted.",
  listing_taken_down: "GRIDGO took this product down. It goes on sale when the take-down is lifted and you turn it back on.",
  item_inactive: "This product is turned off. Turn it on to sell it.",
  supplier_not_approved: "Your shop is not verified yet. It goes on sale when your shop is approved.",
  verification_recovery: "Settle what your shop owes from verification. It goes on sale then.",
  verification_deadline: "Your verification deadline passed. Finish verification to sell it.",
  payout_qr: "Add your payout QR. It goes on sale then.",
  accepted_file_formats: "Choose the files you accept. It goes on sale then.",
};
const SETUP = "Finish your shop setup. It goes on sale then.";

/** The holds on a saved table, as `{code, message}` the app can show; empty when none. */
export function addProductsHolds(store, item, at) {
  const codes = [];
  const add = (code) => { if (!codes.includes(code)) codes.push(code); };
  const line = (store.supplierServices || []).find((s) => s.id === item.supplierServiceId);
  if (line?.state === "suspended") add("service_suspended");
  const shop = (store.approvalCases || []).find((c) => c.userId === item.supplierId && c.kind === "supplier");
  if (["suspended", "rejected"].includes(shop?.status)) add("shop_suspended");
  if (item.suspendReason || item.suspendedAt) add("listing_taken_down");
  for (const code of catalogItemBlockers(store, item, { publicOnly: true, at, express: Boolean(item.templateData?.addProductsExpress) }))
    if (!NOT_HOLDS.has(code)) add(code);
  const covered = new Set(codes.flatMap((code) => COVERED[code] || []));
  return codes.filter((code) => !covered.has(code)).map((code) => ({
    code,
    message: MESSAGES[code] || SETUP,
    ...(code === "listing_taken_down" && item.suspendReason ? { reason: item.suspendReason } : {}),
  }));
}

/** `live`, `in_review` or `held` (with its holds), for the Review screen's result. */
export function addProductsResult(store, item, at) {
  const holds = addProductsHolds(store, item, at);
  return { status: holds.length ? "held" : item.reviewStatus === "approved" ? "live" : "in_review", holds };
}
