/**
 * Platform release switch and role-safe order projection for per-product big
 * order limits and the Admin big order queue (gridgo-api#562). Defaults off:
 * absent on an older database means off, and while off no order is marked as a
 * big order and client/queue routes return 404. Kept import-free so
 * operational settings can load it without a cycle.
 */
export const bigOrdersSettings = (settings) => ({ enabled: false, ...settings?.bigOrders });

export const bigOrdersEnabled = (settings) => bigOrdersSettings(settings).enabled === true;

/**
 * Large-order requests run on the `order-flow` routes. `newOrderFlow` opens all
 * of those routes. Without it, the one order flow still hands large orders to
 * Admin there, and only those requests are open.
 */
export const adminRequestsOnly = (settings) => settings?.newOrderFlow?.enabled !== true
  && settings?.oneOrderFlow?.enabled === true && bigOrdersEnabled(settings);

export function validateBigOrdersSettings(settings) {
  const value = settings?.bigOrders;
  if (value === undefined) return;
  if (!value || typeof value !== "object" || Array.isArray(value)
    || Object.keys(value).some((k) => k !== "enabled")
    || typeof value.enabled !== "boolean") {
    throw Object.assign(new Error("invalid_big_orders_settings"), { status: 400, code: "invalid_big_orders_settings" });
  }
}

/**
 * Role-aware projection of `order.bigOrder` for `publicOrderFor`.
 * - Normal orders without `order.bigOrder` return `undefined` (omitted).
 * - Operations and Super Admin see the full queue record including notes,
 *   assignee, coordination notes, decision and history.
 * - The owning client and assigned supplier see only the non-internal big-order
 *   flag, queue status, timestamp and triggered limits.
 * - Riders and unrelated callers never see `bigOrder`.
 */
export function publicBigOrderFor(order, user, previewStaff = false) {
  if (!order?.bigOrder) return undefined;
  const role = user?.role;
  if (role === "ops_admin" || role === "super_admin") {
    if (order.bigOrderDecision && !previewStaff) return undefined;
    return structuredClone(order.bigOrder);
  }
  const ownsClient = role === "client" && user?.id === order.clientId;
  const isSupplier = role === "supplier" || role === "staff";
  if (ownsClient || isSupplier) {
    return {
      isBigOrder: true,
      status: order.bigOrder.status,
      flaggedAt: order.bigOrder.flaggedAt,
      triggers: structuredClone(order.bigOrder.triggers || []),
    };
  }
  return undefined;
}
