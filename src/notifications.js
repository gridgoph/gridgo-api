import { copyCustodyWarning, isCopyCustodyNotice } from './scan-copy-settings.js';
import { STARTER_JOB_LIMIT, STARTER_MAX_TOTAL_MINOR, starterJobCount, starterMissing, starterWorkActive } from './rider-starter.js';
import { effectiveDeliveryFeeMinor } from './delivery-pin-policy.js';
import { supplementTotals } from './order-change-policy.js';
import { supplierCanWork } from "./supplier-verification.js";
import { foundingUserCopy } from './tester-campaigns.js';
import { sameReviewData } from './review-data.js';
import { availableDispatch, riderOfferVisible } from "./dispatch-policy.js";
import { supplierArtworkReleased } from "./artwork-gates.js";
import { paymentSettled } from "./operational-model.js";
import { isTestOperationsUser, reviewSubject } from "./test-operations.js";
export const NOTIFICATION_LIST_DEFAULT_LIMIT = 40;
export const NOTIFICATION_LIST_MAX_LIMIT = 100;

/** Availability events reach the current shop owners and every privileged inbox.
 * Delivery remains at save(), after the domain transaction commits. */
export function notifyShopAvailability(store,supplierId,draft,{at,id}) {
  const members=(store.shopMemberships||[]).filter(m=>m.shopId===supplierId);
  const owners=members.length?members.filter(m=>m.status==='active'&&m.role==='owner').map(m=>m.userId):[supplierId];
  for(const recipient of [...owners.map(userId=>({userId,role:'supplier'})),...privilegedAdminMemberships(store)])
    (store.notifications||=[]).push({id:id('ntf'),at,userId:recipient.userId,appRole:recipient.role,...draft,shopId:supplierId,read:false});
  for(const resource of ['notifications','availability','jobs'])queueInvalidate(store,{resource,supplierId,userIds:owners});
}

/** Refetch pings that only Operations and Super Admin may receive. */
export const STAFF_INVALIDATE_RESOURCES = Object.freeze(["issue-reports", "early-access", "chat", "account-deletion-requests", "legal", "privacy-requests"]);

export const INVALIDATE_RESOURCES = Object.freeze([
  "orders",
  "calls",
  "jobs",
  "approvals",
  "escalations",
  "claims",
  "dispatch",
  "payouts",
  "carts", "notifications", "identity", "catalog", "services", "availability", "settings", "location", "credits", "files",
  ...STAFF_INVALIDATE_RESOURCES,
]);

/** Party alert streams drop these; only an Operations or Super Admin session may apply them. */
export function invalidateFrameVisible(resource, role) {
  if (resource === 'files') return role === 'client';
  if (!STAFF_INVALIDATE_RESOURCES.includes(resource)) return true;
  return role === "ops_admin" || role === "super_admin";
}

const pendingInvalidates = new WeakMap();

export function notificationSnapshot(notifications, userId) {
  for (let index = notifications.length - 1; index >= 0; index -= 1) {
    if (notifications[index].userId === userId) return notifications[index].id;
  }
  return null;
}

export function parseNotificationListLimit(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 1) return NOTIFICATION_LIST_DEFAULT_LIMIT;
  return Math.min(Math.floor(n), NOTIFICATION_LIST_MAX_LIMIT);
}

const CLIENT_EVENT_STATES = {
  order_needs_qa: "needs_qa", order_client_correction: "client_correction",
  order_proof_approval: "proof_approval", supplier_assignment_final_price: "awaiting_checkout",
  order_in_production: "production", order_shop_qc: "supplier_self_qc",
  order_ready_for_dispatch: "ready_for_dispatch", order_rider_assigned: "rider_assigned",
  order_picked_up: "picked_up", order_out_for_delivery: "out_for_delivery",
  order_ready_for_pickup: "awaiting_collection", order_cancelled: "cancelled",
  order_completed: "completed",
};

const FINAL_PAYMENT_ACTION_STATES = new Set([
  "production", "supplier_self_qc", "ready_for_dispatch", "rider_assigned",
  "picked_up", "out_for_delivery", "awaiting_collection",
]);

export function finalPaymentAction(order) {
  if (!FINAL_PAYMENT_ACTION_STATES.has(order?.state)) return null;
  const initial = order.payments?.initial ?? order.payments?.downpayment;
  const final = order.payments?.final_online ?? order.payments?.balance;
  if (initial?.status !== "confirmed"
      || !Number.isSafeInteger(final?.amountMinor) || final.amountMinor <= 0
      || !["not_submitted", "pending_confirmation"].includes(final.status)) return null;
  return { installment: "final_online", status: final.status === "pending_confirmation" ? "pending_confirmation" : "due", amountMinor: final.amountMinor };
}

/** Inbox row with current action metadata; stored event copy remains historical. */
export function publicNotification(notification, order) {
  const item = {
    id: notification.id,
    userId: notification.userId,
    title: notification.title,
    body: notification.body,
    read: Boolean(notification.read),
    ...(notification.reviewData ? { reviewData: true } : {}),
    at: notification.at,
  };
  if (isCopyCustodyNotice(notification)) return { ...item, ...copyCustodyWarning };
  if (notification.type) item.type = notification.type;
  if (notification.type === 'founding_tester_awarded') item.title = foundingUserCopy(item.title);
  if (notification.type === 'founding_tester_reminder') item.body = foundingUserCopy(item.body);
  // Old voucher notices contain the campaign name but no campaign purpose.
  if (notification.type?.startsWith('voucher_') && /^(Thank you, Founding Tester|Founding Tester invite reward):/i.test(item.body)) {
    item.body = foundingUserCopy(item.body);
  }
  if (notification.type === 'printer_demand') {
    item.shopId = notification.shopId;
    item.expiresAt = notification.expiresAt;
    if (notification.demandVersion != null) item.demandVersion = notification.demandVersion;
  }
  if (notification.type === 'express_knock') {
    item.shopId = notification.shopId;
    if (notification.knockId) item.knockId = notification.knockId;
    if (notification.knockCount != null) item.knockCount = notification.knockCount;
    if (notification.expiresAt) item.expiresAt = notification.expiresAt;
  }
  if (notification.type === 'express_knock_answer') {
    if (notification.knockId) item.knockId = notification.knockId;
    if (notification.knockStatus) item.knockStatus = notification.knockStatus;
  }
  if (notification.groupId) item.groupId = notification.groupId;
  if (notification.type === 'shop_invite_claimed') item.shopId = notification.shopId;
  if (notification.type === "support_message" && notification.threadId) item.threadId = notification.threadId;
  if (notification.voucherId) item.voucherId = notification.voucherId;
  if (notification.organizationUserId) item.organizationUserId = notification.organizationUserId;
  if (notification.type === "organization_officer_confirmation") {
    item.officerId = notification.officerId;
    item.actions = ["confirm_officer", "change_officer"];
  }
  if (CLIENT_EVENT_STATES[notification.type]) item.eventState = CLIENT_EVENT_STATES[notification.type];
  if (notification.orderId) item.orderId = notification.orderId;
  if (notification.imageUrl) item.imageUrl = notification.imageUrl;
  if (notification.announcementId) item.announcementId = notification.announcementId;
  if (notification.releaseChannel) {
    item.releaseChannel = notification.releaseChannel;
    if (notification.releaseTrack) item.releaseTrack = notification.releaseTrack;
    item.storeTarget = notification.storeTarget;
    if (notification.releaseBuild) item.releaseBuild = notification.releaseBuild;
  }
  if (notification.approvalCaseId) item.approvalCaseId = notification.approvalCaseId;
  if (notification.quoteRequestId) item.quoteRequestId = notification.quoteRequestId;
  if (notification.orderFlowRequestId) Object.assign(item, { orderFlowRequestId: notification.orderFlowRequestId });
  if (notification.oneOrderFlow) item.oneOrderFlow = true;
  if (notification.catalogItemId) item.catalogItemId = notification.catalogItemId;
  if (order?.title) item.orderTitle = order.title;
  if (order?.state) {
    const privateShopEvent = ["supplier", "ops_admin", "super_admin"].includes(notification.appRole);
    item.orderState = order.state === "payout_released" && !privateShopEvent ? "completed" : order.state;
  }
  if (order?.fulfillmentMode === "pickup" || order?.fulfillmentMode === "delivery") {
    item.fulfillmentMode = order.fulfillmentMode;
  }
  if (order?.fulfillmentMode === "pickup" && order.state === "awaiting_collection") {
    const final = order.payments?.final_online;
    item.collectHold = Boolean(final?.status) && !paymentSettled(final) && final.status !== "legacy_confirmed";
  }
  if (notification.userId === order?.clientId && (!notification.appRole || notification.appRole === "client")) {
    const action = finalPaymentAction(order);
    if (action) item.paymentAction = action;
  }
  return item;
}

export function listInbox(store, userId, options = {}) {
  const cap = parseNotificationListLimit(options.limit);
  const owned = (store.notifications || [])
    .filter((notification) => notificationVisible(store, notification, userId, options.role, { shopId: options.shopId }))
    .sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0));
  const ordersById = new Map((store.orders || []).map((order) => [order.id, order]));
  return {
    notifications: owned.slice(0, cap).map((notification) =>
      publicNotification(
        notification,
        notification.orderId ? ordersById.get(notification.orderId) ?? null : null,
      ),
    ),
    snapshot: Object.hasOwn(store, 'inboxSnapshot') ? store.inboxSnapshot : notificationSnapshot(store.notifications || [], userId),
  };
}

function addSubscriber(subscribers, userId, handler) {
  let handlers = subscribers.get(userId);
  if (!handlers) {
    handlers = new Set();
    subscribers.set(userId, handlers);
  }
  handlers.add(handler);
  let active = true;
  return () => {
    if (!active) return;
    active = false;
    handlers.delete(handler);
    if (handlers.size === 0) subscribers.delete(userId);
  };
}

function publishTo(subscribers, userId, payload, store) {
  for (const handler of subscribers.get(userId) || []) {
    try {
      handler(payload, store);
    } catch {
      // A broken/disconnected stream must not fail the already-persisted mutation.
    }
  }
}

export function createNotificationEvents() {
  const subscribers = new Map();
  const invalidateSubscribers = new Map();

  return {
    subscribe(userId, handler) {
      return addSubscriber(subscribers, userId, handler);
    },

    subscribeInvalidate(userId, handler) {
      return addSubscriber(invalidateSubscribers, userId, handler);
    },

    publish(notification, store) {
      publishTo(subscribers, notification.userId, notification, store);
    },

    publishInvalidate(userId, payload, store) {
      publishTo(invalidateSubscribers, userId, payload, store);
    },

    userIds() { return [...new Set([...subscribers.keys(), ...invalidateSubscribers.keys()])]; },

    subscriberCount(userId) {
      return subscribers.get(userId)?.size || 0;
    },
  };
}

/** Stream frames match GET /notifications — job title/state, never the order. */
export function formatNotificationEvent(notification, order) {
  const body = publicNotification(notification, order);
  return `id: ${notification.id}\nevent: notification\ndata: ${JSON.stringify(body)}\n\n`;
}

/**
 * Silent refetch ping. No `id:` field — reconnect refetch is enough; do not
 * resume invalidate history from Last-Event-ID.
 */
export function formatInvalidateEvent(payload) {
  const data = { resource: payload.resource };
  if (payload.id) data.id = payload.id;
  return `event: invalidate\ndata: ${JSON.stringify(data)}\n\n`;
}

/** Ops and Super Admin memberships, one row per (user, role). Invalidate uses unique ids. */
export function privilegedAdminMemberships(store) {
  const seen = new Set();
  const rows = [];
  for (const membership of store.userRoleMemberships || []) {
    if (membership.role !== "ops_admin" && membership.role !== "super_admin") continue;
    const key = `${membership.userId}:${membership.role}`;
    if (seen.has(key)) continue;
    seen.add(key);
    rows.push(membership);
  }
  return rows;
}

/** Identities that are ops or super_admin via memberships, not only users.role. */
export function opsAdminRecipientIds(store) {
  return [...new Set(privilegedAdminMemberships(store).map((membership) => membership.userId))];
}

export function orderFromNotification(store, notification) {
  if (!notification?.orderId) return null;
  return (store.orders || []).find((order) => order.id === notification.orderId) || null;
}

/**
 * Who should hear a refetch ping: every connected ops/admin for platform
 * resources, plus the assigned shop for jobs/orders/payouts and the
 * client/rider when the ping is about their order.
 */
export function invalidateAudienceIds(store, event) {
  if (STAFF_INVALIDATE_RESOURCES.includes(event?.resource)) return opsAdminRecipientIds(store);
  // Shop-scoped pings reach only current active members of that shop; streams re-check the selected shop.
  const ids = new Set(event.userIds || []);
  const order = (store.orders || []).find(row => row.id === event.id);
  if (event?.shopId) return order && !supplierArtworkReleased(order) ? [] : activeShopMemberIds(store, event.shopId);
  if (["notifications", "identity", "credits", "calls", "files"].includes(event.resource)) return [...ids];
  if (event.resource === "location") {
    const order = (store.orders || []).find(o => o.id === event.id);
    return (store.users || []).filter(u => canAccessOrder(store,u.id,order,{location:true})).map(u => u.id);
  }
  if (INVALIDATE_RESOURCES.includes(event.resource)) {
    for (const userId of opsAdminRecipientIds(store)) ids.add(userId);
  }
  if (
    event.supplierId
    && (event.resource === "jobs" || event.resource === "orders" || event.resource === "payouts")
    && !shopMembershipRemoved(store, event.supplierId, event.supplierId)
  ) {
    if (!order || supplierArtworkReleased(order)) ids.add(event.supplierId);
  }
  if (event.clientId && ["orders", "carts"].includes(event.resource)) ids.add(event.clientId);
  if (
    event.riderId
    && (event.resource === "dispatch" || event.resource === "orders" || event.resource === "jobs")
  ) {
    ids.add(event.riderId);
  }
  if (order && !supplierArtworkReleased(order) && ["jobs", "orders", "payouts"].includes(event.resource)) {
    for (const userId of ids) {
      if (hasRole(store, userId, "supplier") && !canAccessOrder(store, userId, order)) ids.delete(userId);
    }
  }
  return [...ids];
}

function shopMembershipRemoved(store, shopId, userId) {
  return (store.shopMemberships || []).some(m => m.shopId === shopId && m.userId === userId && m.status === "removed");
}

/** Active members of a shop, including a primary account that predates its explicit owner row. */
export function activeShopMemberIds(store, shopId) {
  const rows = (store.shopMemberships || []).filter(m => m.shopId === shopId);
  const ids = rows.filter(m => m.status === "active").map(m => m.userId);
  if (!rows.some(m => m.userId === shopId) && hasRole(store, shopId, "supplier")) ids.push(shopId);
  return [...new Set(ids)];
}

/** Whether a stream may carry a shop-scoped ping: effective supplier actor, that shop selected, membership still active. */
export function shopFrameVisible(store, userId, shopId, { actorRole, eventRole, streamShopId } = {}) {
  if (actorRole !== "supplier" || (eventRole && eventRole !== "supplier")) return false;
  if (!streamShopId || streamShopId !== shopId) return false;
  return activeShopMemberIds(store, shopId).includes(userId);
}

export function queueInvalidate(store, event) {
  if (!event?.resource || !INVALIDATE_RESOURCES.includes(event.resource)) return;
  let list = pendingInvalidates.get(store);
  if (!list) {
    list = [];
    pendingInvalidates.set(store, list);
  }
  // Shop-scoped pings keep their own row so their audience never merges into an unscoped one.
  const keyOf = row => `${row.resource}:${row.id || ""}:${row.shopId || ""}`;
  const key = keyOf(event);
  const prior = list.find((row) => keyOf(row) === key);
  if (prior) {
    prior.userIds = [...new Set([...(prior.userIds || []), ...(event.userIds || []), ...invalidateAudienceIds(store,prior), ...invalidateAudienceIds(store,event)])];
    for (const field of ['supplierId','clientId','riderId']) if (!prior[field] && event[field]) prior[field]=event[field];
    return;
  }
  list.push({
    resource: event.resource,
    ...(event.userIds ? { userIds: [...event.userIds] } : {}),
    ...(event.id ? { id: event.id } : {}),
    ...(event.supplierId ? { supplierId: event.supplierId } : {}),
    ...(event.clientId ? { clientId: event.clientId } : {}),
    ...(event.riderId ? { riderId: event.riderId } : {}),
    ...(event.shopId ? { shopId: event.shopId } : {}),
  });
}

export function queueOrderInvalidate(store, order, resources) {
  if (!order) return;
  for (const resource of resources) {
    queueInvalidate(store, {
      resource,
      id: order.id,
      supplierId: order.supplierId || null,
      clientId: order.clientId || null,
      riderId: order.riderId || null,
    });
  }
}

/**
 * Order refresh whose shop audience travels only on the shop-scoped row:
 * client, rider and Operations keep their ordinary ping, and no unscoped copy
 * reaches the shop's primary account.
 */
export function queueShopOrderInvalidate(store, order, resources) {
  if (!order) return;
  for (const resource of resources) {
    queueInvalidate(store, { resource, id: order.id, clientId: order.clientId || null, riderId: order.riderId || null });
    if (order.supplierId && ["orders", "jobs", "payouts"].includes(resource)) {
      queueInvalidate(store, { resource, id: order.id, shopId: order.supplierId });
    }
  }
}

export function takeQueuedInvalidates(store) {
  const list = pendingInvalidates.get(store) || [];
  pendingInvalidates.delete(store);
  // When a shop-scoped ping covers an order resource, it alone carries the shop
  // audience: generic order pings (for example derived domain events) drop the
  // unscoped primary-account copy so it cannot reach another shop's stream.
  const scoped = new Set(list.filter(row => row.shopId).map(row => `${row.resource}:${row.id || ""}:${row.shopId}`));
  for (const row of list) {
    if (row.shopId || !row.supplierId || !scoped.has(`${row.resource}:${row.id || ""}:${row.supplierId}`)) continue;
    if (row.userIds && ![row.clientId, row.riderId].includes(row.supplierId)) row.userIds = row.userIds.filter(userId => userId !== row.supplierId);
    delete row.supplierId;
  }
  return list;
}

/** Hands refetch pings queued on a request view to the store that commits them. */
export function moveQueuedInvalidates(from, to) {
  for (const event of takeQueuedInvalidates(from)) queueInvalidate(to, event);
}

export function publishQueuedInvalidates(events, store) {
  for (const event of takeQueuedInvalidates(store)) {
    const frame = { resource: event.resource, ...(event.id ? { id: event.id } : {}), ...(event.shopId ? { shopId: event.shopId } : {}) };
    for (const userId of invalidateAudienceIds(store, event)) {
      events.publishInvalidate(userId, frame, store);
    }
  }
}

export const EVENT_ROLES = Object.freeze(['client', 'supplier', 'rider', 'ops_admin', 'super_admin', 'staff']);
export function hasRole(store, userId, role) {
  return (store.userRoleMemberships || []).some(m => m.userId === userId && m.role === role);
}
/** Supplier app access is separate from a supplier business membership. */
export function hasSupplierAppAccess(store, userId) {
  const memberships = (store.shopMemberships || []).filter(m => m.userId === userId);
  return memberships.some(m => m.status === 'active' && hasRole(store, m.shopId, 'supplier'))
    || (!memberships.some(m => m.shopId === userId) && hasRole(store, userId, 'supplier'));
}
export function approvedRole(store, userId, role) {
  if (!hasRole(store, userId, role)) return false;
  if (!['supplier', 'rider'].includes(role)) return true;
  const user = (store.users || []).find(u => u.id === userId);
  if ((user?.accountStatus ?? 'active') !== 'active') return false;
  const approval = (store.approvalCases || []).find(c => c.userId === userId && c.kind === role);
  // Explicit migration-era fallback only where a case is absent.
  return approval ? approval.status === 'approved' : (store.users || []).some(u => u.id === userId && u.role === role && u.verificationStatus === 'approved');
}
export function riderCanWork(store, userId) {
  return approvedRole(store, userId, 'rider') || starterWorkActive(store, userId);
}

export function riderDispatchLevel(store, riderId, at) {
  if (approvedRole(store, riderId, 'rider')) return 'approved';
  if (starterWorkActive(store, riderId) && starterJobCount(store, riderId) < STARTER_JOB_LIMIT
    && !starterMissing(store, riderId, at).length) return 'starter';
  return null;
}

export function starterOrderEligible(store, order) {
  if (!order || order.cash || order.directStoreDueMinor > 0) return false;
  const total = order.totalMinor + effectiveDeliveryFeeMinor(order) - (order.deliveryFeeMinor || 0)
    + supplementTotals(store, order).totalMinor;
  if (!Number.isSafeInteger(total) || total < 0 || total > STARTER_MAX_TOTAL_MINOR) return false;
  const initial = order.payments?.initial ?? order.payments?.downpayment;
  const final = order.payments?.final_online ?? order.payments?.balance;
  if (!paymentSettled(initial) || initial.method?.startsWith('cash')
    || (final && (!paymentSettled(final) || final.method?.startsWith('cash')))) return false;
  const collected = (initial.status === 'confirmed' ? initial.amountMinor : 0)
    + (final?.status === 'confirmed' ? final.amountMinor : 0);
  return Number.isSafeInteger(collected) && collected >= order.totalMinor;
}

export function riderCanReceiveOrder(store, riderId, order, at = new Date().toISOString()) {
  const level = riderDispatchLevel(store, riderId, at);
  return level === 'approved' || (level === 'starter' && starterOrderEligible(store, order));
}

export function eligibleRiderIds(store) {
  return [...new Set((store.userRoleMemberships || []).filter(m => m.role === 'rider' && approvedRole(store,m.userId,'rider')).map(m => m.userId))];
}
export function canAccessOrder(store, userId, order, {role, location = false, offer = false} = {}) {
  if (!order) return false;
  if (!role || role === 'supplier') {
    const person = store.users?.find(row => row.id === userId);
    if ((person?.accountStatus || 'active') === 'active' && (store.shopMemberships || []).some(m => m.userId === userId && m.userId !== m.shopId && m.status === 'active'
      && supplierCanWork(store, m.shopId) && supplierArtworkReleased(order)
      && (order.supplierId === m.shopId || (!order.supplierId && !location && (store.orderJobs || []).filter(job => job.orderId === order.id && job.state !== 'cancelled').length > 1 && store.orderJobs?.some(job => job.orderId === order.id && job.supplierId === m.shopId && job.state !== 'cancelled'))))) return true;
  }
  const roles = role ? [role] : EVENT_ROLES;
  return roles.some(r => {
    if (!hasRole(store,userId,r)) return false;
    if (r === 'ops_admin' || r === 'super_admin') return true;
    if (r === 'client') return order.clientId === userId && (!location || order.fulfillmentMode !== 'pickup');
    if (r === 'supplier' ? !supplierCanWork(store,userId) : !riderCanWork(store,userId)) return false;
    if (r === 'supplier') return supplierArtworkReleased(order) && (order.supplierId === userId || (!location && !order.supplierId && (store.orderJobs || []).filter(j=>j.orderId===order.id&&j.state!=='cancelled').length>1 && (store.orderJobs || []).some(j => j.orderId === order.id && j.supplierId === userId && j.state !== 'cancelled')));
    return r === 'rider' && (order.riderId === userId || (!location && offer && sameReviewData(order, store.users?.find(u => u.id === userId)) && availableDispatch(order, store) && riderOfferVisible(order, userId) && riderCanReceiveOrder(store, userId, order)));
  });
}
const expressPriceShopNotices = new Set(['express_price_agreed', 'express_price_disagreed', 'express_price_timed_out', 'express_price_cancelled', 'express_price_rerouted', 'express_ask_price_missed']);

// The shop ID can belong to a registering manager. Resolve the actual
// owners both when addressing the stop notice and when delivering it.
export function copyCustodyOwnerIds(store, order) {
  const shopId = order?.supplierId, sc = order?.scanCopy, recovery = order?.shopRecovery;
  if (!shopId || order.orderType !== 'scan_copy' || order.state !== 'production'
    || sc?.paperPreview !== true || sc.status !== 'ops_review' || !sc.originalReceivedAt || sc.originalReturnedAt
    || (sc.originalReceivedShopId != null && sc.originalReceivedShopId !== shopId)
    || recovery?.originalSupplierId !== shopId || recovery.holdReason !== 'paper_unavailable'
    || !['ops_review', 'refund_requested'].includes(recovery.status)
    || !supplierCanWork(store, shopId) || !sameReviewData(order, store.users.find(row => row.id === shopId))) return [];

  return (store.shopMemberships || []).filter(member => member.shopId === shopId
    && member.role === 'owner' && member.status === 'active').map(member => member.userId).filter(userId => {
      const owner = store.users.find(row => row.id === userId);
      return owner && (owner.accountStatus ?? 'active') === 'active' && sameReviewData(order, owner);
    });
}

export function notificationVisible(store, notification, userId, role, { shopId = null } = {}) {
  if (!notification || notification.userId !== userId || notification.deletedAt != null) return false;
  if (['shop_job_assigned','shop_express_offer','express_knock'].includes(notification.type)) {
    const shop=notification.shopId || orderFromNotification(store,notification)?.supplierId || notification.userId;
    if ((store.shopTeamMemberSettings || []).some(m=>m.shopId===shop && m.userId===userId && m.jobAlerts===false))return false;
  }
  if (['clients_waiting_recap', 'market_price_reminder'].includes(notification.type)) {
    const members = (store.shopMemberships || []).filter(m => m.shopId === notification.shopId);
    if ((shopId && shopId !== notification.shopId) || (members.length
      ? !members.some(m => m.userId === userId && m.status === 'active' && m.role === 'owner')
      : notification.shopId !== userId)) return false;
  }
  if (notification.type === 'express_knock') {
    const knockShopId = notification.shopId || notification.userId;
    const person = (store.users || []).find(row => row.id === userId);
    if ((shopId && shopId !== knockShopId)
      || (person?.accountStatus ?? 'active') !== 'active'
      || !activeShopMemberIds(store, knockShopId).includes(userId)) return false;
  }
  if (notification.type === 'shop_express_offer') {
    // The domain shop ID is also the original account ID. It is not proof of
    // current membership after removal, even when another shop grants app access.
    const offerShopId = notification.shopId || notification.userId;
    const member = (store.shopMemberships || []).find(row => row.shopId === offerShopId && row.userId === userId);
    if (orderFromNotification(store, notification)?.supplierId !== offerShopId
      || (shopId && shopId !== offerShopId) || member?.status !== 'active'
      || !['owner', 'staff'].includes(member.role)
      || (notification.expressOffer?.earningsMinor != null && member.role !== 'owner')) return false;
  }
  // Test operations receive staff inbox rows only about review orders and accounts.
  if (isTestOperationsUser(store, userId) && !reviewSubject(store, notification)) return false;
  if (role && !(role === 'supplier' ? hasSupplierAppAccess(store, userId) : hasRole(store,userId,role))) return false;
  const requiredRole = notification.appRole || (notification.type?.startsWith('shop_') ? 'supplier' : notification.type?.startsWith('ops_') ? 'ops_admin' : null);
  let managerDispute = false;
  if (notification.type === 'shop_ownership_disputed' && requiredRole === 'supplier') {
    const member = (store.shopMemberships || []).find(m => m.shopId === notification.shopId && m.userId === userId);
    // Guided signup's registering account is the shop ID. This operational
    // notice does not grant other Managers or Staff access to Owner notices.
    managerDispute = notification.shopId === userId && (!shopId || shopId === notification.shopId)
      && member?.status === 'active' && member.role === 'staff'
      && (store.shopTeamMemberSettings || []).some(m => m.shopId === notification.shopId && m.userId === userId && m.manager === true);
    if (!managerDispute) return false;
  }
  // A former Owner keeps the business user ID; role demotion must also hide
  // their historical money notifications. Selected Staff context never mixes
  // in notices for another shop the same person happens to own.
  if (requiredRole === 'supplier' && (!role || role === 'supplier') && notification.type?.startsWith('express_file_replacement_')) {
    const order = orderFromNotification(store, notification);
    return Boolean(order?.supplierId === notification.shopId && (!shopId || shopId === notification.shopId)
      && (store.shopMemberships || []).some(member => member.shopId === notification.shopId && member.userId === userId && member.status === 'active'));
  }
  const staffContext = (store.shopMemberships || []).find(m => m.userId === userId && m.shopId === (shopId || notification.shopId || userId) && m.role === 'staff');
  if (staffContext && (!requiredRole || requiredRole === 'supplier') && (!role || role === 'supplier')) {
    if (staffContext.status !== 'active' || notification.expressOffer?.earningsMinor != null || (!managerDispute && !['shop_job_assigned', 'shop_express_offer', 'express_knock', 'client_shop_chat_message'].includes(notification.type) && !expressPriceShopNotices.has(notification.type))
      || (notification.shopId || orderFromNotification(store, notification)?.supplierId) !== staffContext.shopId) return false;
  }

  const legacySuperSeesOps = requiredRole === "ops_admin"
    && (!role || role === "super_admin")
    && !hasRole(store, userId, "ops_admin")
    && hasRole(store, userId, "super_admin");
  if (requiredRole && role && requiredRole !== role) {
    // Super-only accounts still see historical ops_admin-tagged rows. Dual members
    // get a super_admin-appRole copy and must not see the ops copy in that inbox.
    if (!legacySuperSeesOps) return false;
  }
  if (requiredRole && !(requiredRole === 'supplier' ? hasSupplierAppAccess(store, userId) : hasRole(store,userId,requiredRole)) && !(requiredRole==='ops_admin'&&hasRole(store,userId,'super_admin'))) return false;
  if ((notification.type === 'shop_invite_claimed' || (notification.type === 'order_flow_update' && notification.shopId)) && requiredRole === 'supplier'
    && ((shopId && shopId !== notification.shopId) || !(store.shopMemberships || []).some(member =>
      member.userId === userId && member.shopId === notification.shopId && member.role === 'owner' && member.status === 'active'))) return false;
  if (notification.audienceRoles && !(role ? notification.audienceRoles.includes(role) && hasRole(store,userId,role) : notification.audienceRoles.some(r=>hasRole(store,userId,r)))) return false;
  if (notification.approvalCaseId) {
    const c = (store.approvalCases || []).find(c => c.id === notification.approvalCaseId);
    return Boolean(c && ((c.userId === userId && (!role || role === (c.kind === 'business_client' ? 'client' : c.kind))) || ((!role || ['ops_admin','super_admin'].includes(role)) && opsAdminRecipientIds(store).includes(userId))));
  }
  // This recipient already has custody. Only the fixed stop notice can
  // cross the work hold, never another event, a job, a file or a change.
  if (isCopyCustodyNotice(notification)) {
    const order = orderFromNotification(store, notification);
    return notification.shopId === order?.supplierId && (!shopId || shopId === notification.shopId)
      && copyCustodyOwnerIds(store, order).includes(userId);
  }
  // The requesting shop retains this bounded historical outcome after a replacement.
  if (requiredRole === 'supplier' && notification.type?.startsWith('order_reschedule_')
      && orderFromNotification(store, notification)?.rescheduleRequest?.supplierId === userId) return true;
  if (notification.type === 'dispatch_available' && (!availableDispatch(orderFromNotification(store, notification), store)
    || !riderOfferVisible(orderFromNotification(store, notification), userId)
    || notification.offerId && notification.offerId !== orderFromNotification(store, notification)?.dispatchOffer?.id)) return false;
  // A price outcome belongs to the shop that discussed it, even when the work moves.
  if (requiredRole === 'supplier' && expressPriceShopNotices.has(notification.type)) {
    const order = orderFromNotification(store, notification);
    return Boolean(order?.expressOrder?.priceDiscussion?.supplierId === notification.shopId
      && (!shopId || notification.shopId === shopId)
      && (store.shopMemberships || []).some(member => member.shopId === notification.shopId && member.userId === userId && member.status === 'active'));
  }
  // Persisted recipient-scoped group notices grant no general order or file access.
  if(notification.groupId&&notification.type?.startsWith('group_')&&requiredRole==='client')return true;
  if (notification.orderId) return canAccessOrder(store,userId,orderFromNotification(store,notification),{role:role || (legacySuperSeesOps ? 'super_admin' : requiredRole),offer:notification.type === 'dispatch_available'});
  return true;
}
