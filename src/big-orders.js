/**
 * Per-product big order limits and the Admin big order queue (gridgo-api#562).
 * Contract: docs/BIG_ORDERS_API.md.
 *
 * Outside design preview, per-product limits live on `add_products_services.data.bigOrderLimit` and are
 * seeded with the starting values from report 7C573DCD. Staff edit limits
 * through `PATCH /ops/big-order-limits/:serviceId` (or the full service PUT),
 * audited and clearing `seededVersion` so later seeds preserve staff edits.
 *
 * The ordinary big-order notice and Admin queue sit behind the Super Admin
 * release switch `bigOrders.enabled` (defaults off). While off, orders are
 * never marked as big orders and client/queue routes return 404. Fixed-price
 * Express can use the limits independently of that switch.
 */
import { bigOrderPreview, previewStaff, savePreviewLimit } from "./big-order-preview.js";
import { orderFlowStatus } from "./order-flow-status.js";
import { adminRequestsOnly, bigOrdersEnabled } from "./big-orders-settings.js";
import { liveCategoryCode, serviceProjection } from "./add-products.js";
import { assertExpectedVersion } from "./supplier-catalog.js";
import { identityHasMembership } from "./authorization-context.js";
import { privilegedAdminMemberships, queueInvalidate, queueOrderInvalidate } from "./notifications.js";
import { publicOrderFor } from "./operational-model.js";

export const BIG_ORDER_STATUSES = Object.freeze([
  "pending_review",
  "in_review",
  "coordinating",
  "ready_for_standard_flow",
  "closed",
]);
const OPEN_STATUSES = new Set(["pending_review", "in_review", "coordinating"]);
const MAX_NOTES = 100;
const MAX_LIMIT_QUANTITY = 1_000_000;
const DEFAULT_PAGE_LIMIT = 50;
const MAX_PAGE_LIMIT = 200;

const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const isStaff = (user) => Boolean(user) && ["ops_admin", "super_admin"].some((r) => identityHasMembership(user, r));
const bySort = (a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || String(a.id).localeCompare(String(b.id));

function fail(status, code, message = code, details = {}) {
  throw Object.assign(new Error(message), { status, code, details });
}

/** Validate a per-product `bigOrderLimit`: null or `{ quantity, unit }`. */
export function validateBigOrderLimit(value) {
  if (value === null) return null;
  if (!isObject(value)) fail(400, "invalid_big_order_limit", "Send null or { quantity, unit }.", { field: "bigOrderLimit" });
  const extra = Object.keys(value).find((k) => !["quantity", "unit"].includes(k));
  if (extra) fail(400, "invalid_big_order_limit", `Unknown field ${extra}.`, { field: `bigOrderLimit.${extra}` });
  if (!Number.isSafeInteger(value.quantity) || value.quantity < 1 || value.quantity > MAX_LIMIT_QUANTITY) {
    fail(400, "invalid_big_order_limit", `Use a whole number from 1 to ${MAX_LIMIT_QUANTITY}.`, { field: "bigOrderLimit.quantity" });
  }
  if (typeof value.unit !== "string" || !value.unit.trim() || value.unit.trim().length > 20) {
    fail(400, "invalid_big_order_limit", "Enter bigOrderLimit.unit (up to 20 characters).", { field: "bigOrderLimit.unit" });
  }
  return { quantity: value.quantity, unit: value.unit.trim() };
}

function activeServices(store) {
  return (store.addProductsServices || []).filter(
    (s) => s.active !== false && (!store.taxonomy || liveCategoryCode(store.taxonomy, s.subcategoryCode)),
  );
}

/**
 * Resolve the Add products service whose `bigOrderLimit` governs a listing or
 * request line. Explicit `serviceId` (including a v2 listing's
 * `templateData.addProductsServiceId`) wins; Express lines match by `express`;
 * otherwise subcategory matches prefer an open service with a configured limit.
 */
export function resolveBigOrderService(store, { item = null, line = null, serviceId = null, subcategoryCode = null, express = null } = {}) {
  const services = activeServices(store);
  const targetId = serviceId || item?.templateData?.addProductsServiceId || null;
  if (targetId) return services.find((s) => s.id === targetId) || null;
  const targetExpress = express || line?.expressPrint?.productType || null;
  if (targetExpress) return services.find((s) => s.express === targetExpress) || null;
  const sub = subcategoryCode || item?.subcategoryCode || null;
  if (!sub) return null;
  const candidates = services.filter((s) => s.subcategoryCode === sub).sort(bySort);
  return candidates.find((s) => s.status === "open" && s.bigOrderLimit != null)
    || candidates.find((s) => s.status === "open")
    || candidates.find((s) => s.bigOrderLimit != null)
    || candidates[0]
    || null;
}

/**
 * Quantity of one cart/order line expressed in the product's limit unit:
 * - Express / per-page lines count total printed pages or sheets (pages x copies,
 *   or colourPricing.totalSheets when colour-priced);
 * - per-package listings multiply ordered packs by `packageQty` (e.g. packs of
 *   100 flyers or dozens of shirts -> pieces);
 * - all other units use `line.quantity`.
 */
export function effectiveLineQuantityForLimit(item, line) {
  const rawQty = Number.isSafeInteger(line?.quantity) && line.quantity > 0 ? line.quantity : 0;
  if (!rawQty) return 0;
  const isPageBased = Boolean(line?.expressPrint) || item?.pricingUnit === "per_page";
  if (isPageBased) {
    if (Number.isSafeInteger(line?.colourPricing?.totalSheets) && line.colourPricing.totalSheets > 0) {
      return line.colourPricing.totalSheets;
    }
    const perCopy = Number.isSafeInteger(line?.documentPages?.printed) && line.documentPages.printed > 0
      ? line.documentPages.printed
      : Number.isSafeInteger(line?.measurement?.pages) && line.measurement.pages > 0
        ? line.measurement.pages
        : 1;
    const total = BigInt(perCopy) * BigInt(rawQty);
    return total > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(total);
  }
  if (item?.pricingUnit === "per_package" && Number.isSafeInteger(item?.packageQty) && item.packageQty > 1) {
    const total = BigInt(rawQty) * BigInt(item.packageQty);
    return total > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(total);
  }
  return rawQty;
}

/**
 * Evaluate a list of `{ item, line }` entries against current per-product big
 * order limits. Aggregates quantities per product across multiple lines in the
 * same order. Returns `{ isBigOrder: false, triggers: [] }` while the
 * `bigOrders` release switch is off.
 */
export function evaluateBigOrder(store, entries) {
  if (!bigOrdersEnabled(store?.settings)) return { isBigOrder: false, triggers: [] };
  return compareProductLimits(store, entries);
}

// Pricing has its own rollout. Compare the same per-product quantities even
// when the Admin queue and public big-order notice are still off.
function compareProductLimits(store, entries, preview = false) {
  const totals = new Map();
  for (const entry of entries || []) {
    const service = resolveBigOrderService(store, entry)
      || (preview && entry.item && resolveBigOrderService(store, {
        subcategoryCode: entry.item.subcategoryCode, express: entry.line?.expressPrint?.productType,
      }));
    if (!service || !service.bigOrderLimit) continue;
    // Configured packs are priced once as a whole job. Only the accepted
    // server quote supplies the count and pack size, never a cart spec.
    const selection = preview && entry.productSelection;
    const qty = selection?.mode === 'pack' ? selection.quantity * selection.packQty
      : entry.quantity != null && !entry.line
      ? (Number.isSafeInteger(entry.quantity) && entry.quantity > 0 ? entry.quantity : 0)
      : effectiveLineQuantityForLimit(entry.item, entry.line);
    if (!qty) continue;
    const current = totals.get(service.id) || { service, orderedQuantity: 0n };
    current.orderedQuantity += BigInt(qty);
    totals.set(service.id, current);
  }
  const products = [];
  for (const { service, orderedQuantity } of totals.values()) {
    if (preview || orderedQuantity >= BigInt(service.bigOrderLimit.quantity)) {
      products.push({
        ...(preview ? { version: service.version } : {}),
        serviceId: service.id,
        serviceName: service.name,
        subcategoryCode: service.subcategoryCode,
        express: service.express ?? null,
        orderedQuantity: orderedQuantity > BigInt(Number.MAX_SAFE_INTEGER) ? Number.MAX_SAFE_INTEGER : Number(orderedQuantity),
        limitQuantity: service.bigOrderLimit.quantity,
        limitUnit: service.bigOrderLimit.unit,
      });
    }
  }
  products.sort((a, b) => a.serviceId.localeCompare(b.serviceId));
  const triggers = products.filter(row => row.orderedQuantity >= row.limitQuantity);
  return { isBigOrder: triggers.length > 0, triggers, ...(preview ? { products } : {}) };
}

// This is the only preview comparison. The same result follows the request
// into its order, even after policy edits or a change to rollout switches.
export function previewDecision(policy, entries, checkedAt) {
  const result = compareProductLimits({ addProductsServices: policy.services }, entries, true);
  return checkedAt ? { ...result, checkedAt } : result;
}

/** One shop product's whole count against its own type's limit. Packs count in pieces. */
export function productDecision(policy, subcategoryCode, selection, at) {
  return previewDecision(policy, [{ item: { subcategoryCode }, quantity: selection.quantity, productSelection: selection }], at);
}

// Group amounts are computed from active members' selected pages and copies.
// These totals are also available to the timer without loading private files.
export function groupLimitTriggers(policy, group) {
  if (!policy) return [];
  return previewDecision(policy, (group.amounts || []).map(row => ({
    express: 'documents', quantity: row.pageCount,
  }))).triggers;
}

export function directOrderDecision(policy, entries, at) {
  if (!policy) return null;
  const result = previewDecision(policy, entries, at);
  if (result.isBigOrder) fail(409, "big_order_request_required",
    "Send this big order to GRIDGO or lower the quantity.", { target: "admin", triggers: result.triggers });
  return result;
}

export function snapshotExpressPriceMode(store, order, entries, policy = null) {
  const express = order.expressOrder;
  if (store.settings?.fixedPriceExpress?.enabled !== true || express?.acceptFlow !== 2 || express.askPrice) return;
  const decision = order.bigOrderDecision ?? (policy ? previewDecision(policy, entries) : compareProductLimits(store, entries));
  express.priceMode = decision.isBigOrder ? "discussion" : "fixed";
}

function notifyAdmins(store, { type, title, body, orderId = null, orderFlowRequestId = null, at, id, audience }) {
  const admins = privilegedAdminMemberships(store).filter(m => !audience || audience.has(m.userId));
  store.notifications ||= [];
  for (const admin of admins) {
    store.notifications.push({
      id: id("ntf"),
      at,
      userId: admin.userId,
      appRole: admin.role,
      type,
      title,
      body,
      ...(orderId ? { orderId } : {}),
      ...(orderFlowRequestId ? { orderFlowRequestId } : {}),
      read: false,
    });
  }
  if (admins.length) queueInvalidate(store, { resource: "notifications", userIds: admins.map((a) => a.userId) });
}

/**
 * Checkout hook: if `bigOrders.enabled` is true and any product in the order
 * reaches its configured `bigOrderLimit` (at or above), snapshot `order.bigOrder` onto the
 * order, audit `order.big_order_flagged`, and notify Operations/Super Admin.
 * Never alters money, payments, payout stages, or Express pricing.
 */
export function applyBigOrderAtCheckout(store, order, entries, { user, at, createId }) {
  const evaluation = evaluateBigOrder(store, entries);
  if (!evaluation.isBigOrder) return null;
  order.bigOrder = newBigOrder(evaluation.triggers, at);
  store.auditLog ||= [];
  store.auditLog.push({
    id: createId("aud"),
    at,
    actorId: user.id,
    actorRole: "client",
    action: "order.big_order_flagged",
    entityType: "order",
    entityId: order.id,
    orderId: order.id,
    detail: { triggers: structuredClone(evaluation.triggers) },
  });
  const summary = evaluation.triggers
    .map((t) => `${t.serviceName}: ${t.orderedQuantity} ${t.limitUnit} (limit ${t.limitQuantity})`)
    .join("; ");
  notifyAdmins(store, {
    type: "ops_big_order_queued",
    title: "Big order needs Admin review",
    body: `Order ${order.invoiceNumber || order.id} reached the big order limit (${summary}).`,
    orderId: order.id,
    at,
    id: createId,
  });
  return order.bigOrder;
}

/* ------------------------------------------------------------------ */
/* Projections                                                        */
/* ------------------------------------------------------------------ */

function limitRow(store, service) {
  return {
    serviceId: service.id,
    version: service.version,
    subcategoryCode: service.subcategoryCode,
    categoryCode: liveCategoryCode(store.taxonomy, service.subcategoryCode),
    name: service.name,
    status: service.status,
    active: service.active !== false,
    express: service.express ?? null,
    bigOrderLimit: service.bigOrderLimit ? { ...service.bigOrderLimit } : null,
  };
}

function publicStaffUser(store, userId) {
  if (!userId) return null;
  const member = (store.users || []).find((u) => u.id === userId);
  if (!member) return { id: userId, name: null, role: null };
  return { id: member.id, name: member.name || null, role: member.role || null };
}

export function newBigOrder(triggers, at) {
  return {
    version: 1, flaggedAt: at, status: "pending_review", triggers, assignedAdminId: null, assignedAt: null,
    notes: [], shopNotes: null, decision: null, history: [], updatedAt: at,
  };
}

// Requests share queue filters, pagination, assignment, notes and history.
// They have no order (or order FK in audit/inbox) until commercial checkout.
function queueEntries(store, at, preview) {
  const live = bigOrdersEnabled(store.settings);
  const liveRequests = live && (store.settings.newOrderFlow?.enabled === true || adminRequestsOnly(store.settings));
  const entries = (store.orders || []).filter(o => o.bigOrder && (o.bigOrderDecision ? preview : live));
  return entries.concat((store.orderFlowRequests || []).filter(r => r.bigOrder && !r.orderId && !r.replacedBy
    && (r.bigOrderDecision ? preview : liveRequests))
    .map(r => ({ id: r.id, request: r, bigOrderDecision: r.bigOrderDecision, state: orderFlowStatus(r, at), clientId: r.clientId, supplierId: r.selection?.supplierId ?? r.product?.supplierId,
      fulfillmentMode: r.selection ? (r.selection.addressId ? "delivery" : "pickup") : null,
      createdAt: r.createdAt, bigOrder: r.bigOrder, orderType: r.express ? "express" : "regular" })));
}

function clientSummary(store, clientId) {
  const client = (store.users || []).find((u) => u.id === clientId);
  if (!client) return { id: clientId, name: null, email: null };
  return { id: client.id, name: client.name || null, email: client.email || null };
}

function supplierSummary(store, supplierId) {
  if (!supplierId) return null;
  const profile = (store.supplierProfiles || []).find((p) => p.userId === supplierId);
  const user = (store.users || []).find((u) => u.id === supplierId);
  return { id: supplierId, shopName: profile?.shopName || user?.name || null };
}

function queueSummary(store, order) {
  const bo = order.bigOrder;
  const lines = (store.orderLineItems || []).filter((l) => l.orderId === order.id);
  return {
    orderId: order.request ? null : order.id,
    ...(order.bigOrderDecision ? { bigOrderDecision: order.bigOrderDecision, date: order.request?.date ?? bo.date } : {}),
    ...(order.request ? { requestId: order.id, requestVersion: order.request.version } : {}),
    invoiceNumber: order.invoiceNumber || null,
    orderState: order.state,
    orderType: order.orderType || "regular",
    fulfillmentMode: order.request ? order.fulfillmentMode : order.fulfillmentMode || "delivery",
    createdAt: order.createdAt,
    totalMinor: order.totalMinor ?? null,
    lineCount: lines.length,
    client: clientSummary(store, order.clientId),
    supplier: supplierSummary(store, order.supplierId),
    bigOrder: {
      version: bo.version,
      status: bo.status,
      flaggedAt: bo.flaggedAt,
      updatedAt: bo.updatedAt,
      triggers: structuredClone(bo.triggers || []),
      assignedAdmin: publicStaffUser(store, bo.assignedAdminId),
      assignedAt: bo.assignedAt ?? null,
      noteCount: (bo.notes || []).length,
      shopNotes: bo.shopNotes ?? null,
      decision: bo.decision ? { ...bo.decision, actor: publicStaffUser(store, bo.decision.actorId) } : null,
    },
  };
}

function queueDetail(store, order, viewer, preview) {
  const bo = order.bigOrder;
  const lines = (store.orderLineItems || [])
    .filter((l) => l.orderId === order.id)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id))
    .map((l) => ({
      id: l.id,
      sourceCatalogItemId: l.sourceCatalogItemId ?? null,
      itemName: l.itemNameSnapshot || null,
      pricingUnit: l.pricingUnitSnapshot || null,
      packageQty: l.packageQtySnapshot ?? null,
      quantity: l.quantity,
      lineSubtotalMinor: l.lineSubtotalMinor ?? null,
      documentPages: l.documentPages ? structuredClone(l.documentPages) : null,
    }));
  return {
    ...queueSummary(store, order),
    bigOrder: {
      ...queueSummary(store, order).bigOrder,
      notes: (bo.notes || []).map((n) => ({
        ...structuredClone(n),
        actor: publicStaffUser(store, n.actorId),
      })),
      history: (bo.history || []).map((h) => ({
        ...structuredClone(h),
        actor: publicStaffUser(store, h.actorId),
      })),
    },
    lines,
    order: order.request ? null : publicOrderFor(order, viewer, store, { previewStaff: !!preview }),
    ...(order.request ? { request: { ...order.request.input, date: order.request.date, need: order.request.need,
      ...(order.request.product ? { productSelection: structuredClone(order.request.product.selection), supplierId: order.request.product.supplierId } : {}) } } : {}),
  };
}

function expectBigOrderVersion(body, bigOrder) {
  if (body.expectedVersion == null) return;
  if (!Number.isSafeInteger(body.expectedVersion) || body.expectedVersion !== bigOrder.version) {
    fail(409, "big_order_version_conflict", "This big order changed. Refresh it and try again.", { version: bigOrder.version });
  }
}

function queueTab(order) {
  if (order.bigOrder.status === "closed" || ["expired", "declined", "completed", "cancelled", "payout_released"].includes(order.state)) return "done";
  return order.bigOrder.status === "pending_review" ? "requests" : "in_progress";
}

function findBigOrder(store, orderId, at, preview) {
  const order = queueEntries(store, at, preview).find(o => o.id === orderId);
  if (!order) fail(404, "big_order_not_found", "Big order not found.");
  return order;
}

function trimText(value, field, max, { required = true, code = "invalid_big_order_action" } = {}) {
  if (value == null && !required) return null;
  if (typeof value !== "string") fail(400, code, `${field} must be text.`, { field });
  const trimmed = value.trim();
  if (required && !trimmed) fail(400, code, `${field} is required.`, { field });
  if (trimmed.length > max) fail(400, code, `${field} must be at most ${max} characters.`, { field });
  return trimmed || null;
}

function isActiveStaffMember(store, userId) {
  return privilegedAdminMemberships(store).some((m) => m.userId === userId);
}

/* ------------------------------------------------------------------ */
/* Route dispatcher                                                   */
/* ------------------------------------------------------------------ */

export async function routeBigOrders({ req, url, store, user, readBody, now, id, audit, database }) {
  const pathname = url.pathname;
  const method = req.method;

  const isOpsLimitsList = pathname === "/ops/big-order-limits";
  const previewWrite = pathname.match(/^\/ops\/big-order-limits\/([^/]+)\/preview$/);
  const opsLimitOne = pathname.match(/^\/ops\/big-order-limits\/([^/]+)$/);
  const isClientLimits = pathname === "/me/big-order-limits";
  const isClientCheck = pathname === "/me/big-order-limits/check";
  const isOpsQueueList = pathname === "/ops/big-orders";
  const opsQueueOne = pathname.match(/^\/ops\/big-orders\/([^/]+)$/);
  const opsQueueAction = pathname.match(/^\/ops\/big-orders\/([^/]+)\/(assign|notes|status)$/);

  if (!isOpsLimitsList && !previewWrite && !opsLimitOne && !isClientLimits && !isClientCheck && !isOpsQueueList && !opsQueueOne && !opsQueueAction) {
    return null;
  }

  if (!user) fail(401, "unauthorized", "Sign in first.");

  const staffRole = ["super_admin", "ops_admin"].find(role => identityHasMembership(user, role));
  const role = pathname.startsWith("/ops/") ? staffRole : "client";
  const preview = role && await bigOrderPreview(database, user, role);
  if (previewWrite) {
    if (!preview || method !== "PATCH") fail(404, "not_found");
    if (!preview.canEdit) fail(403, "forbidden");
    const service = preview.services.find(row => row.id === previewWrite[1]);
    if (!service || !store.addProductsServices.some(row => row.id === service.id)) fail(404, "add_products_service_not_found");
    const body = await readBody(req);
    if (!isObject(body)) fail(400, "invalid_big_order_limit");
    assertExpectedVersion(req, body, "big_order_limit_stale", service.version);
    const reason = trimText(body.reason, "reason", 500, { code: "reason_required" });
    const next = validateBigOrderLimit(body.bigOrderLimit);
    if (next?.unit !== service.bigOrderLimit.unit) fail(400, "invalid_big_order_limit");
    const updated = await savePreviewLimit(database, service, next);
    audit(store, { actor: user, action: "design_preview.big_order_limit_update",
      entityType: "add_products_service", entityId: service.id, reason,
      detail: { previous: service.bigOrderLimit, current: next, version: updated.version } });
    notifyAdmins(store, { type: "big_order_limit_updated", title: "Big order limit updated",
      body: service.name + " now starts at " + next.quantity + " " + next.unit + ".",
      at: now(), id, audience: await previewStaff(database) });
    return { status: 200, body: { limit: limitRow(store, updated) }, mutated: true };
  }

  // 1. Staff big-order limits configuration (available even while switch is off
  // so Admin can review and edit per-product limits before enabling the rollout).
  if (isOpsLimitsList && method === "GET") {
    if (!isStaff(user)) fail(403, "forbidden", "Operations or Super Admin access required.");
    if (preview) return { status: 200, body: { enabled: true, canEdit: preview.canEdit,
      limits: preview.services.map(service => limitRow(store, service)) } };
    const limits = [...(store.addProductsServices || [])].sort(bySort).map((s) => limitRow(store, s));
    return { status: 200, body: { enabled: bigOrdersEnabled(store.settings), limits } };
  }

  if (opsLimitOne && method === "PATCH") {
    if (preview) fail(403, "forbidden");
    if (!isStaff(user)) fail(403, "forbidden", "Operations or Super Admin access required.");
    const serviceId = decodeURIComponent(opsLimitOne[1]);
    const service = (store.addProductsServices || []).find((s) => s.id === serviceId);
    if (!service) fail(404, "add_products_service_not_found", "Add products service not found.");
    const body = await readBody(req);
    if (!isObject(body)) fail(400, "invalid_big_order_limit", "Send a JSON object.", { field: "body" });
    assertExpectedVersion(req, body, "add_products_service_stale", service.version);
    const reason = trimText(body.reason, "reason", 500, { required: true, code: "reason_required" });
    if (!Object.hasOwn(body, "bigOrderLimit")) {
      fail(400, "invalid_big_order_limit", "Send bigOrderLimit (null to clear).", { field: "bigOrderLimit" });
    }
    const nextLimit = validateBigOrderLimit(body.bigOrderLimit);
    const previousLimit = service.bigOrderLimit ? structuredClone(service.bigOrderLimit) : null;
    const at = now();
    service.bigOrderLimit = nextLimit;
    service.version = (service.version || 0) + 1;
    // A staff limit edit ends seed ownership so a later seed never overwrites it.
    delete service.seededVersion;
    audit?.(store, {
      actor: user,
      action: "add_products_service.big_order_limit_update",
      entityType: "add_products_service",
      entityId: service.id,
      reason,
      detail: { previous: previousLimit, current: nextLimit, version: service.version },
    });
    notifyAdmins(store, {
      type: "big_order_limit_updated",
      title: "Big order limit updated",
      body: nextLimit
        ? `${service.name} big order limit set to ${nextLimit.quantity} ${nextLimit.unit}.`
        : `${service.name} big order limit cleared.`,
      at,
      id,
    });
    queueInvalidate(store, { resource: "catalog" });
    return {
      status: 200,
      body: { limit: limitRow(store, service), service: serviceProjection(store, service) },
      mutated: true,
    };
  }

  // The preview policy never changes live switch eligibility.
  if (!preview && !bigOrdersEnabled(store.settings)) fail(404, "not_found", "Not found.");

  // 2. Client big-order limit read & pre-checkout check.
  if (isClientLimits && method === "GET") {
    if (preview) return { status: 200, body: { limits: preview.services.map(service => limitRow(store, service)) } };
    const limits = activeServices(store)
      .filter((s) => s.bigOrderLimit != null)
      .sort(bySort)
      .map((s) => ({
        serviceId: s.id,
        subcategoryCode: s.subcategoryCode,
        categoryCode: liveCategoryCode(store.taxonomy, s.subcategoryCode),
        name: s.name,
        express: s.express ?? null,
        bigOrderLimit: { ...s.bigOrderLimit },
      }));
    return { status: 200, body: { limits } };
  }

  if (isClientCheck && method === "POST") {
    const canCheck = isStaff(user) || identityHasMembership(user, "client");
    if (!canCheck) fail(403, "forbidden", "Client or staff access required.");
    const body = await readBody(req);
    if (!isObject(body)) fail(400, "invalid_big_order_check", "Send a JSON object.", { field: "body" });
    const rawItems = Array.isArray(body.items) ? body.items : [body];
    if (!rawItems.length || rawItems.length > 50) {
      fail(400, "invalid_big_order_check", "Send 1 to 50 items to check.", { field: "items" });
    }
    const entries = rawItems.map((entry, idx) => {
      if (!isObject(entry)) fail(400, "invalid_big_order_check", "Each item must be an object.", { field: `items[${idx}]` });
      if (!Number.isSafeInteger(entry.quantity) || entry.quantity < 1) {
        fail(400, "invalid_big_order_check", "quantity must be a positive whole number.", { field: `items[${idx}].quantity` });
      }
      const serviceId = typeof entry.serviceId === "string" && entry.serviceId.trim() ? entry.serviceId.trim() : null;
      const subcategoryCode = typeof entry.subcategoryCode === "string" && entry.subcategoryCode.trim() ? entry.subcategoryCode.trim() : null;
      const express = typeof entry.express === "string" && entry.express.trim() ? entry.express.trim() : null;
      if (!serviceId && !subcategoryCode && !express) {
        fail(400, "invalid_big_order_check", "Provide serviceId, subcategoryCode, or express.", { field: `items[${idx}]` });
      }
      let quantity = entry.quantity;
      if (preview && Object.hasOwn(entry, "pages")) {
        const service = resolveBigOrderService({ addProductsServices: preview.services }, { serviceId, subcategoryCode, express });
        if (!service?.express || !Number.isSafeInteger(entry.pages) || entry.pages < 1 || !Number.isSafeInteger(quantity * entry.pages)) {
          fail(400, "invalid_big_order_check", "Use a positive page count for documents or plans.");
        }
        quantity *= entry.pages;
      }
      return { serviceId, subcategoryCode, express, quantity };
    });
    return { status: 200, body: preview ? previewDecision(preview, entries) : evaluateBigOrder(store, entries) };
  }

  // 3. Admin big order queue: list, detail, assign, notes, status.
  if (!isStaff(user)) fail(403, "forbidden", "Operations or Super Admin access required.");

  const at = now();
  if (isOpsQueueList && method === "GET") {
    const tab = preview && url.searchParams.get("tab");
    if (tab && !["requests", "in_progress", "done"].includes(tab)) fail(400, "invalid_big_order_tab");
    const statusParam = url.searchParams.get("status") || (tab ? "all" : "open");
    if (statusParam !== "open" && statusParam !== "all" && !BIG_ORDER_STATUSES.includes(statusParam)) {
      fail(400, "invalid_big_order_status", `status must be open, all, or one of: ${BIG_ORDER_STATUSES.join(", ")}.`);
    }
    const serviceIdParam = url.searchParams.get("serviceId") || null;
    const subParam = url.searchParams.get("subcategoryCode") || null;
    const assignedParam = url.searchParams.get("assignedTo") || null;
    const qParam = (url.searchParams.get("q") || "").trim().toLowerCase();
    const limitRaw = url.searchParams.get("limit");
    const limit = limitRaw == null ? DEFAULT_PAGE_LIMIT : Number(limitRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_PAGE_LIMIT) {
      fail(400, "invalid_limit", `limit must be a whole number from 1 to ${MAX_PAGE_LIMIT}.`);
    }
    const afterParam = url.searchParams.get("after") || null;

    const allBigOrders = queueEntries(store, at, preview)
      .sort((a, b) => String(b.bigOrder.flaggedAt || "").localeCompare(String(a.bigOrder.flaggedAt || "")) || b.id.localeCompare(a.id));

    const counts = {
      pending_review: 0,
      in_review: 0,
      coordinating: 0,
      ready_for_standard_flow: 0,
      closed: 0,
      open: 0,
      total: allBigOrders.length,
    };
    const tabs = { requests: 0, in_progress: 0, done: 0 };
    for (const o of allBigOrders) {
      if (preview) tabs[queueTab(o)]++;
      if (Object.hasOwn(counts, o.bigOrder.status)) counts[o.bigOrder.status] += 1;
      if (OPEN_STATUSES.has(o.bigOrder.status)) counts.open += 1;
    }

    let filtered = allBigOrders.filter((o) => {
      if (tab && queueTab(o) !== tab) return false;
      const bo = o.bigOrder;
      if (statusParam === "open" && !OPEN_STATUSES.has(bo.status)) return false;
      if (statusParam !== "open" && statusParam !== "all" && bo.status !== statusParam) return false;
      if (serviceIdParam && !(bo.triggers || []).some((t) => t.serviceId === serviceIdParam)) return false;
      if (subParam && !(bo.triggers || []).some((t) => t.subcategoryCode === subParam)) return false;
      if (assignedParam === "me" && bo.assignedAdminId !== user.id) return false;
      if (assignedParam === "unassigned" && bo.assignedAdminId != null) return false;
      if (assignedParam && assignedParam !== "me" && assignedParam !== "unassigned" && bo.assignedAdminId !== assignedParam) return false;
      if (qParam) {
        const client = clientSummary(store, o.clientId);
        const supplier = supplierSummary(store, o.supplierId);
        const haystack = [
          o.id,
          o.invoiceNumber,
          client.name,
          client.email,
          supplier?.shopName,
          ...(bo.triggers || []).map((t) => `${t.serviceName} ${t.subcategoryCode}`),
        ].filter(Boolean).join(" ").toLowerCase();
        if (!haystack.includes(qParam)) return false;
      }
      return true;
    });

    if (afterParam) {
      const idx = filtered.findIndex((o) => `${o.bigOrder.flaggedAt}|${o.id}` === afterParam || o.id === afterParam);
      if (idx >= 0) filtered = filtered.slice(idx + 1);
    }

    const page = filtered.slice(0, limit);
    const last = page.at(-1);
    const nextCursor = filtered.length > limit && last ? `${last.bigOrder.flaggedAt}|${last.id}` : null;
    return {
      status: 200,
      body: {
        items: page.map((o) => queueSummary(store, o)),
        counts,
        ...(preview ? { tabs } : {}),
        nextCursor,
      },
    };
  }

  if (opsQueueOne && method === "GET") {
    const orderId = decodeURIComponent(opsQueueOne[1]);
    const order = findBigOrder(store, orderId, at, preview);
    return { status: 200, body: { bigOrder: queueDetail(store, order, user, preview) } };
  }

  if (opsQueueAction && method === "POST") {
    const orderId = decodeURIComponent(opsQueueAction[1]);
    const action = opsQueueAction[2];
    const order = findBigOrder(store, orderId, at, preview);
    const bo = order.bigOrder;
    const audience = order.bigOrderDecision ? await previewStaff(database) : null;
    const body = await readBody(req);
    if (!isObject(body)) fail(400, "invalid_big_order_action", "Send a JSON object.", { field: "body" });
    expectBigOrderVersion(body, bo);

    if (action === "assign") {
      if (bo.status === "closed") fail(409, "big_order_closed", "Closed big orders cannot be reassigned.");
      const hasAssignee = Object.hasOwn(body, "assigneeId");
      const targetId = hasAssignee ? body.assigneeId : user.id;
      if (targetId !== null && (typeof targetId !== "string" || !targetId.trim() || !isActiveStaffMember(store, targetId.trim()) || (audience && !audience.has(targetId.trim())))) {
        fail(400, "invalid_big_order_assignee", "Assignee must be an active Operations or Super Admin member, or null to unassign.", { field: "assigneeId" });
      }
      const nextAssigneeId = targetId === null ? null : targetId.trim();
      const previousAssigneeId = bo.assignedAdminId ?? null;
      const previousStatus = bo.status;
      bo.assignedAdminId = nextAssigneeId;
      bo.assignedAt = nextAssigneeId ? at : null;
      if (nextAssigneeId && bo.status === "pending_review") {
        bo.status = "in_review";
        bo.history ||= [];
        bo.history.push({ from: previousStatus, to: "in_review", reason: "Assigned for Admin review", at, actorId: user.id, actorRole: user.role });
      }
      bo.updatedAt = at;
      bo.version += 1;
      audit?.(store, {
        actor: user,
        action: "order.big_order_assign",
        entityType: order.request ? "order_flow_request" : "order",
        entityId: order.id,
        orderId: order.request ? null : order.id,
        detail: { previousAssigneeId, assignedAdminId: nextAssigneeId, previousStatus, status: bo.status, version: bo.version },
      });
      notifyAdmins(store, {
        type: "ops_big_order_assigned",
        title: nextAssigneeId ? "Big order assigned" : "Big order unassigned",
        body: nextAssigneeId
          ? `Order ${order.invoiceNumber || order.id} was assigned for Admin handling.`
          : `Order ${order.invoiceNumber || order.id} was returned to the unassigned big order queue.`,
        orderId: order.request ? null : order.id,
        orderFlowRequestId: order.request?.id, audience,
        at,
        id,
      });
      if (!order.request) queueOrderInvalidate(store, order, ["orders"]);
      return { status: 200, body: { bigOrder: queueDetail(store, order, user, preview) }, mutated: true };
    }

    if (action === "notes") {
      const hasNote = Object.hasOwn(body, "note") && body.note !== undefined;
      const hasShopNotes = Object.hasOwn(body, "shopNotes") && body.shopNotes !== undefined;
      if (!hasNote && !hasShopNotes) {
        fail(400, "invalid_big_order_note", "Provide note or shopNotes.", { field: "note" });
      }
      let noteId = null;
      if (hasNote) {
        const text = trimText(body.note, "note", 1000, { required: true, code: "invalid_big_order_note" });
        bo.notes ||= [];
        if (bo.notes.length >= MAX_NOTES) fail(409, "big_order_note_limit", `A big order can hold at most ${MAX_NOTES} notes.`);
        noteId = id("bon");
        bo.notes.push({ id: noteId, actorId: user.id, actorRole: user.role, note: text, at });
      }
      if (hasShopNotes) {
        bo.shopNotes = body.shopNotes === null
          ? null
          : trimText(body.shopNotes, "shopNotes", 1000, { required: true, code: "invalid_big_order_note" });
      }
      bo.updatedAt = at;
      bo.version += 1;
      audit?.(store, {
        actor: user,
        action: "order.big_order_note",
        entityType: order.request ? "order_flow_request" : "order",
        entityId: order.id,
        orderId: order.request ? null : order.id,
        detail: { noteId, hasShopNotes, version: bo.version },
      });
      notifyAdmins(store, {
        type: "ops_big_order_note",
        title: "Big order note added",
        body: `Admin updated coordination notes on big order ${order.invoiceNumber || order.id}.`,
        orderId: order.request ? null : order.id,
        orderFlowRequestId: order.request?.id, audience,
        at,
        id,
      });
      if (!order.request) queueOrderInvalidate(store, order, ["orders"]);
      return { status: 200, body: { bigOrder: queueDetail(store, order, user, preview) }, mutated: true };
    }

    if (action === "status") {
      if (bo.status === "closed") fail(409, "big_order_closed", "Closed big orders cannot be changed.");
      const nextStatus = typeof body.status === "string" ? body.status.trim() : "";
      if (!BIG_ORDER_STATUSES.includes(nextStatus)) {
        fail(400, "invalid_big_order_status", `status must be one of: ${BIG_ORDER_STATUSES.join(", ")}.`, { field: "status" });
      }
      if (nextStatus === bo.status) {
        fail(409, "big_order_status_unchanged", "Big order is already in that status.");
      }
      const needsReason = nextStatus === "closed"
        || nextStatus === "ready_for_standard_flow"
        || bo.status === "ready_for_standard_flow";
      const reason = trimText(body.reason, "reason", 500, {
        required: needsReason,
        code: needsReason ? "reason_required" : "invalid_big_order_action",
      });
      if (Object.hasOwn(body, "shopNotes") && body.shopNotes !== undefined) {
        bo.shopNotes = body.shopNotes === null
          ? null
          : trimText(body.shopNotes, "shopNotes", 1000, { required: true, code: "invalid_big_order_note" });
      }
      const previousStatus = bo.status;
      if (order.request && nextStatus === "closed") {
        const request = order.request;
        request.version++;
        request.updatedAt = at;
        request.status = order.state = "declined";
        for (const event of request.events) if (event.status === "open") event.status = "superseded";
        store.notifications.push({ id: id("ntf"), at, userId: request.clientId, appRole: "client",
          type: "order_flow_update", orderFlowRequestId: request.id, title: "Request closed",
          body: "GRIDGO closed your big order request.", read: false });
        queueInvalidate(store, { resource: "notifications", userIds: [request.clientId] });
      }
      bo.status = nextStatus;
      bo.history ||= [];
      bo.history.push({ from: previousStatus, to: nextStatus, reason, at, actorId: user.id, actorRole: user.role });
      if (nextStatus === "ready_for_standard_flow" || nextStatus === "closed") {
        bo.decision = { action: nextStatus, reason, at, actorId: user.id, actorRole: user.role };
      } else {
        bo.decision = null;
      }
      bo.updatedAt = at;
      bo.version += 1;
      audit?.(store, {
        actor: user,
        action: "order.big_order_status_update",
        entityType: order.request ? "order_flow_request" : "order",
        entityId: order.id,
        orderId: order.request ? null : order.id,
        reason,
        detail: { previousStatus, status: nextStatus, reason, version: bo.version },
      });
      notifyAdmins(store, {
        type: "ops_big_order_status_updated",
        title: "Big order status updated",
        body: `Big order ${order.invoiceNumber || order.id} moved from ${previousStatus} to ${nextStatus}.`,
        orderId: order.request ? null : order.id,
        orderFlowRequestId: order.request?.id, audience,
        at,
        id,
      });
      if (!order.request) queueOrderInvalidate(store, order, ["orders"]);
      return { status: 200, body: { bigOrder: queueDetail(store, order, user, preview) }, mutated: true };
    }
  }

  return null;
}
