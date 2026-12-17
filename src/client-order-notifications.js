import { isExpressDocumentOrder, expressOfferFields, expressOfferCopy } from './express-offers.js';
import { sameReviewData } from './review-data.js';
import { riderPackingFlow } from './shop-handover.js';
import { supplierArtworkReleased } from "./artwork-gates.js";
import { paymentSettled } from "./operational-model.js";
import { manilaTimeLabel } from "./shop-money-settings.js";
import { availableDispatch, riderOfferVisible } from "./dispatch-policy.js";
import { privilegedAdminMemberships, eligibleRiderIds, finalPaymentAction } from "./notifications.js";

/**
 * Client inbox rows for a job moving without the client doing the moving.
 *
 * `GET /notifications` is not a view of `orders`. Seed and some live
 * transitions used to write the job and skip the inbox, which is why a phone
 * full of orders still said "you are all caught up". This is the one place
 * that names the client-facing copy for a state and writes the row once.
 */

const COPY = {
  needs_qa: {
    type: "order_needs_qa",
    title: "Operations is checking your artwork",
    body: "GRIDGO is reviewing the files on this job. We'll tell you if anything needs a change.",
  },
  client_correction: {
    type: "order_client_correction",
    title: "Artwork needs a change",
    body: "Operations asked you to fix the artwork. Open the job to see what to send back.",
  },
  proof_approval: {
    type: "order_proof_approval",
    title: "Approve the proof",
    body: "Check the proof and approve it so the shop can start.",
  },
  awaiting_checkout: {
    type: "supplier_assignment_final_price",
    title: "Final quote ready",
    body: "Review the final quote, fulfillment choice, and payment plan.",
  },
  production: {
    type: "order_in_production",
    title: "Your job is in production",
    body: "The shop has started printing this order.",
  },
  supplier_self_qc: {
    type: "order_shop_qc",
    title: "The shop is checking the finished job",
    body: "Printing is done. The shop is checking the work before it leaves.",
  },
  ready_for_dispatch: {
    type: "order_ready_for_dispatch",
    title: "Packed and waiting for a rider",
    body: "The rider and supplier will check this job together before it leaves the shop.",
  },
  rider_assigned: {
    type: "order_rider_assigned",
    title: "A rider is on the way to the shop",
    body: "A GRIDGO rider is on the way to check this job with the supplier before collecting it.",
  },
  picked_up: {
    type: "order_picked_up",
    title: "Picked up from the shop",
    body: "The rider has the package. Delivery is next.",
  },
  out_for_delivery: {
    type: "order_out_for_delivery",
    title: "Out for delivery",
    body(order) {
      return order.deliveryPin ? "Your order is on the way to the saved delivery pin. Open the order to see its confirmation status."
        : "Your order is on the way. Confirm your drop-off pin or choose a new spot in the app.";
    },
  },
  awaiting_collection: {
    type: "order_ready_for_pickup",
    title(order) {
      return collectionPending(order) ? "Payment is being checked" : collectionOwed(order) ? "Settle, then collect" : "Waiting at the counter";
    },
    body(order) {
      if (collectionPending(order)) return "Your order is at GRIDGO Office. Your final payment is awaiting Operations confirmation before collection.";
      return collectionOwed(order)
        ? "Your order is waiting at GRIDGO Office. Settle the remaining balance in the app, then collect it at the counter."
        : "Your order is waiting for you at the GRIDGO Office counter.";
    },
  },
  delivered: {
    type: "order_delivered",
    title: "Delivered",
    body: "The rider has handed over this order.",
  },
  issue_window_open: {
    type: "order_delivered",
    title: "Delivered",
    body: "The rider has handed over this order. You have a short window to raise an issue if something is wrong.",
  },
  cancelled: {
    type: "order_cancelled",
    title: "Your job was cancelled",
    body: "This order is no longer going ahead.",
  },
  completed: {
    type: "order_completed",
    title: "Job complete",
    body: "Your order is complete and the check window has closed.",
  },
};

/**
 * A collecting client is not being delivered to. The rider only moves the job
 * from the shop to GRIDGO's own counter — telling them it is "out for delivery"
 * sends them looking out a window for something sitting on our shelf.
 */
const COLLECT_COPY = {
  supplier_self_qc: {
    type: "order_shop_qc",
    title: "The shop is checking the finished job",
    body: "Printing is done. The shop is checking the work before it comes to the office.",
  },
  ready_for_dispatch: {
    type: "order_ready_for_dispatch",
    title: "Packed for the office",
    body: "This job is packed. A rider will check it with the supplier before bringing it to GRIDGO Office.",
  },
  rider_assigned: {
    type: "order_rider_assigned",
    title: "A rider is collecting it",
    body: "A GRIDGO rider is on the way to check this job with the supplier before taking it to the office.",
  },
  picked_up: {
    type: "order_picked_up",
    title: "On the way to GRIDGO Office",
    body: "The rider has your order and is bringing it to the counter.",
  },
  out_for_delivery: {
    type: "order_out_for_delivery",
    title: "On the way to GRIDGO Office",
    body: "Your order is heading to the GRIDGO Office counter. We'll tell you when you can collect it.",
  },
  delivered: {
    type: "order_delivered",
    title: "Collected",
    body: "This order was collected at the GRIDGO Office counter.",
  },
  issue_window_open: {
    type: "order_delivered",
    title: "Collected",
    body: "This order was collected at the GRIDGO Office counter. You have a short window to raise an issue if something is wrong.",
  },
  cancelled: {
    type: "order_cancelled",
    title: "Your job was cancelled",
    body: "This order is no longer going ahead.",
  },
  completed: {
    type: "order_completed",
    title: "Job complete",
    body: "This order was collected at the GRIDGO Office counter and the check window has closed.",
  },
};

/**
 * Express pickup is collected at the shop's own counter, not GRIDGO Office.
 * Version 2 orders show their PIN only after "I'm on my way".
 */
const EXPRESS_PICKUP_COPY = {
  production: {
    type: "order_in_production",
    title: "Printing has started",
    body: "The shop is printing your order now. We'll tell you when it's ready. You don't need to keep the app open.",
  },
  supplier_self_qc: {
    type: "order_shop_qc",
    title: "Almost ready",
    body: "Printing is done. The shop is checking your order.",
  },
  ready_for_dispatch: {
    type: "order_ready_for_pickup",
    title: "Your print is ready!",
    body(order) {
      return order.expressOrder?.handoverVersion === 2
        ? "Tap I'm on my way when you leave. Your 6-digit pickup PIN shows then."
        : "Show your pickup code at the shop counter.";
    },
  },
  delivered: {
    type: "order_delivered",
    title: "Picked up",
    body: "You picked up your print. Rate the shop in the app.",
  },
  issue_window_open: {
    type: "order_delivered",
    title: "Picked up",
    body: "You picked up your print. Rate the shop in the app. Something wrong? Report it in the app today.",
  },
  completed: {
    type: "order_completed",
    title: "Order complete",
    body: "Thanks for printing with GRIDGO Express.",
  },
};

function collectionPending(order) {
  return (order?.payments?.final_online ?? order?.payments?.balance)?.status === "pending_confirmation";
}

function collectionOwed(order) {
  const final = order?.payments?.final_online ?? order?.payments?.balance;
  return Boolean(final?.status) && !paymentSettled(final) && final.status !== "legacy_confirmed";
}

function resolveCopy(entry, order) {
  if (!entry) return null;
  return {
    type: entry.type,
    title: typeof entry.title === "function" ? entry.title(order) : entry.title,
    body: typeof entry.body === "function" ? entry.body(order) : entry.body,
  };
}

export function stateOccurrence(order) {
  let state;
  let occurrence = "legacy";
  for (const [index, entry] of (order.timeline || []).entries()) {
    if (entry.state && entry.state !== state) {
      state = entry.state;
      occurrence = `${index}:${entry.at || "legacy"}`;
    }
  }
  const marker = state === order.state ? occurrence : order.createdAt || "legacy";
  return `${order.state}:${marker}`;
}

export function clientNotificationDraft(order) {
  if (order?.groupOrder) return null;
  if (!order?.clientId || !order.id || !order.state) return null;
  if (order.state === 'cancelled' && order.expressOrder?.knock && ['knock_missed', 'knock_declined'].includes(order.expressOrder?.reroute?.reason)) return null;
  const collecting = order.fulfillmentMode === "pickup";
  const expressPickup = collecting && order.orderType === "express";
  const copy = resolveCopy(
    (expressPickup && EXPRESS_PICKUP_COPY[order.state]) || (collecting && COLLECT_COPY[order.state]) || COPY[order.state],
    order,
  );
  if (!copy) return null;
  if (order.state === 'client_correction' && order.fileCheck?.reasonCode === 'prohibited_item') {
    copy.title = 'Your order is on hold';
    copy.body = `Operations paused your order for a prohibited item. ${order.fileCheck.reason} Contact GRIDGO support if you need help.`;
  }
  if (!expressPickup && riderPackingFlow(order) && order.state === 'ready_for_dispatch') {
    copy.title = 'Ready for rider pickup';
    copy.body = 'The rider will check the unpacked products. The shop will then pack them in front of the rider.';
  }
  if (!expressPickup && riderPackingFlow(order) && order.state === 'supplier_self_qc') {
    copy.title = 'GRIDGO is reviewing the finished products';
    copy.body = 'Printing is finished. GRIDGO is checking the product photos before rider pickup.';
  }
  const action = finalPaymentAction(order);
  if (action && order.state !== "awaiting_collection") {
    copy.body += action.status === "pending_confirmation"
      ? " Your final payment is awaiting Operations confirmation."
      : ` Pay the remaining balance by QR in the app and upload the receipt. Operations must confirm it before ${collecting ? "collection" : "handover"}.`;
  }
  return {
    userId: order.clientId,
    appRole: "client",
    type: copy.type,
    occurrenceKey: stateOccurrence(order),
    orderId: order.id,
    title: copy.title,
    body: copy.body,
    read: false,
  };
}

const SHOP_COPY = {
  supplier_assigned: {
    type: "shop_job_assigned",
    title: "A job was assigned to you",
    body: "Open Jobs to review the assignment.",
  },
  payment_authorized: {
    type: "shop_job_may_start",
    title: "You can start this job",
    body: "Payment is clear. Open Jobs to begin production.",
  },
  production: {
    type: "shop_job_in_production",
    title: "A job is on your board",
    body: "This job is in production. Start the run from Jobs.",
  },
  supplier_self_qc: {
    type: "shop_job_self_qc",
    title: "Check the finished job",
    body: "Printing is done. Pack the job and mark it ready; the rider checks it with you at pickup.",
  },
  ready_for_dispatch: {
    type: "shop_job_ready_for_dispatch",
    title: "Ready for a rider",
    body: "This job is available to riders. Check it together when your rider arrives, before handing it over.",
  },
  client_correction: {
    type: "shop_job_client_correction",
    title: "Waiting on the client",
    body: "This job is paused while the client fixes the artwork.",
  },
  rider_assigned: {
    type: "shop_job_rider_assigned",
    title: "A rider is coming",
    body: "A GRIDGO rider is on the way. Complete the pickup checks together before handing over this job.",
  },
  picked_up: {
    type: "shop_job_picked_up",
    title: "Collected from the shop",
    body: "The rider has this job.",
  },
  out_for_delivery: {
    type: "shop_job_out_for_delivery",
    title: "A rider has this job",
    body: "It has left the shop.",
  },
  cancelled: {
    type: "shop_job_cancelled",
    title: "A job was cancelled",
    body: "This assigned job is no longer active.",
  },
};

const RIDER_ASSIGNED_COPY = {
  rider_assigned: {
    type: "order_rider_assigned",
    title: "You have this job",
    body: "Go to the shop and complete all six pickup checks with the supplier before taking the package.",
  },
  picked_up: {
    type: "order_picked_up",
    title: "Pickup checks passed",
    body: "The package is with you. Start delivery when you are ready.",
  },
  out_for_delivery: {
    type: "order_out_for_delivery",
    title: "You are carrying this job",
    body: "Head to the drop-off. The client can see you moving.",
  },
  awaiting_collection: {
    type: "order_ready_for_pickup",
    title: "Left at GRIDGO Office",
    body: "The client will collect this job at the counter.",
  },
  cancelled: {
    type: "order_cancelled",
    title: "A job was cancelled",
    body: "This delivery is no longer active.",
  },
};

function sameLiveNotification(store, draft) {
  return (store.notifications || []).find(
    (notification) =>
      notification.userId === draft.userId
      && notification.type === draft.type
      && (notification.appRole ?? null) === (draft.appRole ?? null)
      && (draft.type === "dispatch_available" ? (notification.offerId ?? null) === (draft.offerId ?? null) : (notification.occurrenceKey ?? null) === (draft.occurrenceKey ?? null))
      && (notification.orderId ?? null) === (draft.orderId ?? null)
      && (notification.approvalCaseId ?? null) === (draft.approvalCaseId ?? null),
  );
}

export function writeDraft(store, draft, { id, at }) {
  if (!draft) return { notification: null, created: false };
  if (!id || !at) {
    throw new Error("order inbox write requires id and at");
  }
  if (!Array.isArray(store.notifications)) store.notifications = [];
  const existing = sameLiveNotification(store, draft);
  if (existing) return { notification: existing, created: false };
  const notification = { ...draft, id, at };
  store.notifications.push(notification);
  return { notification, created: true };
}

export function shopNotificationDraft(order) {
  if (!supplierArtworkReleased(order)) return null;
  if (!order?.supplierId || !order.id || !order.state) return null;
  const offer = isExpressDocumentOrder(order) && order.state === 'supplier_assigned' && order.shopAcceptance?.status === 'pending';
  const expressOffer = offer ? expressOfferFields(order) : null;
  const copy = offer ? { type: 'shop_express_offer', ...expressOfferCopy(expressOffer, order.updatedAt) } : SHOP_COPY[order.state];
  if (!copy) return null;
  return {
    userId: order.supplierId,
    appRole: "supplier",
    type: copy.type,
    occurrenceKey: stateOccurrence(order),
    orderId: order.id,
    title: copy.title,
    body: copy.body,
    ...(expressOffer ? { expressOffer, shopId: order.supplierId } : {}),
    read: false,
  };
}

export function riderNotificationDrafts(store, order) {
  if (!order?.id || !order.state) return [];
  const drafts = [];
  const assigned = order.riderId ? RIDER_ASSIGNED_COPY[order.state] : null;
  if (assigned && order.riderId) {
    drafts.push({
      userId: order.riderId,
      appRole: "rider",
      type: assigned.type,
      occurrenceKey: stateOccurrence(order),
      orderId: order.id,
      title: assigned.title,
      body: assigned.body,
      read: false,
    });
  }
  if (availableDispatch(order, store)) {
    for (const riderId of eligibleRiderIds(store)) {
      if (!sameReviewData(order, store.users?.find(u => u.id === riderId)) || !riderOfferVisible(order, riderId)) continue;
      drafts.push({
        userId: riderId,
        appRole: "rider",
        type: "dispatch_available",
        occurrenceKey: `dispatch:${order.dispatchOffer.id}`,
        offerId: order.dispatchOffer.id,
        orderId: order.id,
        title: "New delivery job",
        body: "Accept in Offers, then check the job with the supplier at pickup before taking the package.",
        read: false,
      });
    }
  }
  return drafts;
}

/**
 * Write the inbox row for this order's current state, once.
 *
 * Returns `{ notification, created }`. `created` is false when the same
 * live row already exists, so seed and a later live transition cannot
 * double-ping the same stop.
 */
export function ensureClientOrderNotification(store, order, { id, at }) {
  return writeDraft(store, clientNotificationDraft(order), { id, at });
}

function orderIsRated(store, order) {
  return (store.shopReviews || []).some((review) => review.orderId === order.id);
}

/**
 * Ask the client to rate a finished job, once.
 *
 * Separate from the "job complete" row so that row can stay a record and
 * this one can sit in Needs you. Occurrence is per order, not per state
 * visit — rating is asked once even if the job later moves to payout_released.
 */
export function rateReminderDraft(store, order) {
  if (!order?.clientId || !order.id) return null;
  // Express asks right after pickup or delivery (docs/ORDER_TRACKING_API.md).
  const expressDone = order.orderType === "express" && order.state === "issue_window_open";
  if (order.state !== "completed" && order.state !== "payout_released" && !expressDone) return null;
  if (orderIsRated(store, order)) return null;
  return {
    userId: order.clientId,
    appRole: "client",
    type: "order_rate_reminder",
    occurrenceKey: `rate:${order.id}`,
    orderId: order.id,
    title: "How did it go?",
    body: "Rate this job so GRIDGO can send your next one to a shop that did well by you.",
    read: false,
  };
}

/** The acknowledgement receipt is ready to open. Written once at checkout. */
export function receiptReadyDraft(order) {
  if (!order?.clientId || !order.id) return null;
  return {
    userId: order.clientId,
    appRole: "client",
    type: "order_receipt_ready",
    occurrenceKey: `receipt:${order.id}`,
    orderId: order.id,
    title: "Your receipt is ready",
    body: "Open the receipt to see printing, delivery and your payment reference.",
    read: false,
  };
}

export function notifyClientReceiptReady(store, order, { createId, at }) {
  if(order.groupOrder)return {notification:null,created:false};
  return writeDraft(store, receiptReadyDraft(order), { id: createId("ntf"), at });
}

/**
 * Client, shop, and rider inbox rows for this job's current state.
 *
 * One call so a transition cannot remember the client and forget the shop.
 * Each party is still written once per type. A finished unrated job also
 * gets the rating reminder, once.
 */
export function notifyOrderParties(store, order, { createId, at }) {
  if (typeof createId !== "function" || !at) {
    throw new Error("notifyOrderParties requires createId and at");
  }
  const created = [];
  const client = writeDraft(store, clientNotificationDraft(order), {
    id: createId("ntf"),
    at,
  });
  if (client.created) created.push(client.notification);
  const reminder = writeDraft(store, rateReminderDraft(store, order), {
    id: createId("ntf"),
    at,
  });
  if (reminder.created) created.push(reminder.notification);
  const shop = writeDraft(store, shopNotificationDraft(order), {
    id: createId("ntf"),
    at,
  });
  if (shop.created) created.push(shop.notification);
  for (const draft of riderNotificationDrafts(store, order)) {
    const rider = writeDraft(store, draft, { id: createId("ntf"), at });
    if (rider.created) created.push(rider.notification);
  }
  return { created, client: client.notification };
}

export function backfillClientOrderNotifications(store, createId, clock = () => new Date().toISOString()) {
  return backfillOrderInboxNotifications(store, createId, clock);
}

export function backfillOrderInboxNotifications(store, createId, clock = () => new Date().toISOString()) {
  const created = [];
  for (const order of store.orders || []) {
    const result = notifyOrderParties(store, order, {
      createId,
      at: order.updatedAt || clock(),
    });
    created.push(...result.created);
  }
  return created;
}

function writeEach(store, drafts, { createId, at }) {
  const created = [];
  for (const draft of drafts) {
    const result = writeDraft(store, draft, { id: createId("ntf"), at });
    if (result.created) created.push(result.notification);
  }
  return created;
}

function opsDrafts(store, fields) {
  return privilegedAdminMemberships(store).map((membership) => ({
    userId: membership.userId,
    appRole: membership.role,
    type: fields.type,
    title: fields.title,
    body: fields.body,
    read: false,
    ...(fields.occurrenceKey ? { occurrenceKey: fields.occurrenceKey } : {}),
    ...(fields.orderId ? { orderId: fields.orderId } : {}),
    ...(fields.approvalCaseId ? { approvalCaseId: fields.approvalCaseId } : {}),
  }));
}

export function notifyOpsJobNeedsQa(store, order, { createId, at }) {
  if (!order?.id) return [];
  return writeEach(
    store,
    opsDrafts(store, {
      type: "ops_job_needs_qa",
      orderId: order.id,
      title: "New job needs a check",
      body: order.payments?.initial?.confirmationSource === "gridgo_voucher"
        ? "A voucher-funded job is waiting for artwork review. No client transfer is required."
        : "A new job is waiting for payment confirmation and artwork review.",
    }),
    { createId, at },
  );
}

export function notifyOpsPaymentSubmitted(store, order, { createId, at }) {
  if (!order?.id) return [];
  return writeEach(
    store,
    opsDrafts(store, {
      type: "ops_payment_submitted",
      occurrenceKey: Object.entries(order.payments || {}).filter(([,p]) => p.submittedAt).map(([code,p]) => `${code}:${p.submittedAt}`).sort().join("|") || at,
      orderId: order.id,
      title: "Payment submitted",
      body: "A client submitted a QR payment for confirmation.",
    }),
    { createId, at },
  );
}

export function notifyOpsIssueReported(store, order, { createId, at }) {
  if (!order?.id) return [];
  return writeEach(
    store,
    opsDrafts(store, {
      type: "ops_issue_reported",
      orderId: order.id,
      title: "Client reported an issue",
      body: "A client opened an issue. The shop payout is held.",
    }),
    { createId, at },
  );
}

function signupBody(kind) {
  if (kind === "supplier") return "A supplier application is waiting for review.";
  if (kind === "rider") return "A rider application is waiting for review.";
  if (kind === "business_client") return "A business application is waiting for review.";
  return "A sign-up or reapply is waiting for review.";
}

export function notifyOpsSignupSubmitted(store, approvalCase, { createId, at }) {
  if (!approvalCase?.id) return [];
  return writeEach(
    store,
    opsDrafts(store, {
      type: "ops_signup_submitted",
      occurrenceKey: String(approvalCase.applicationRevision || approvalCase.version || approvalCase.submittedAt || at),
      approvalCaseId: approvalCase.id,
      title: "New application",
      body: signupBody(approvalCase.kind),
    }),
    { createId, at },
  );
}

/** Human labels for Operations progress pings. Actionable alerts stay separate. */
const OPS_PROGRESS = {
  submitted: ["Order received", "A client submitted this order."],
  needs_qa: ["Artwork check", "This order is in artwork and payment check."],
  client_correction: ["Waiting on artwork", "The client was asked to fix the artwork."],
  proof_approval: ["Proof with the client", "The client needs to approve the proof."],
  approved_for_matching: ["Ready to assign a shop", "This order is ready for a supplier."],
  supplier_assigned: ["Shop assigned", "Waiting for the shop to accept."],
  supplier_accepted: ["Shop accepted", "The shop accepted this order."],
  awaiting_checkout: ["Quote ready", "The client has a final quote to pay."],
  awaiting_initial_payment: ["Awaiting downpayment", "Waiting for the client to pay."],
  awaiting_downpayment: ["Awaiting downpayment", "Waiting for the client to pay."],
  initial_payment_review: ["Payment to confirm", "A downpayment is waiting for confirmation."],
  downpayment_review: ["Payment to confirm", "A downpayment is waiting for confirmation."],
  payment_authorized: ["Payment confirmed", "Downpayment is confirmed."],
  production: ["In production", "The shop has started printing."],
  supplier_self_qc: ["Packing at the shop", "The shop is packing the finished job (older app flow). Supplier and rider check it together at pickup."],
  ready_for_dispatch: ["Packed, rider needed", "The package is ready at the shop. The rider goes to the supplier and they check the job together before it leaves."],
  rider_assigned: ["Rider heading to the shop", "The rider is on the way to the supplier. They run the six pickup checks together before transport."],
  picked_up: ["Picked up", "The rider has collected this order."],
  out_for_delivery: ["Out for delivery", "The rider is delivering this order."],
  awaiting_collection: ["At the counter", "This order is waiting at GRIDGO Office."],
  delivered: ["Delivered", "This order was handed over."],
  issue_window_open: ["Issue window open", "The client can still raise an issue."],
  completed: ["Completed", "This order is complete."],
  cancelled: ["Cancelled", "This order was cancelled."],
  payout_released: ["Payout released", "Shop payout was recorded as released."],
};

/**
 * Ping every Operations and Super Admin membership when an order moves,
 * including steps that do not need an Operations action. Title carries the
 * order id. Drafts stay silent.
 */
export function notifyOpsOrderProgress(store, order, { createId, at }) {
  if (!order?.id || !order.state || order.state === "draft") return [];
  const copy = OPS_PROGRESS[order.state] || [
    "Order updated",
    `This order is now ${String(order.state).replaceAll("_", " ")}.`,
  ];
  return writeEach(
    store,
    opsDrafts(store, {
      type: "ops_order_progress",
      orderId: order.id,
      occurrenceKey: stateOccurrence(order),
      title: `${copy[0]} · ${order.id}`,
      body: copy[1],
    }),
    { createId, at },
  );
}

export function notifyShopPayoutHeld(store, order, { createId, at }) {
  if (!order?.id || !order.supplierId || !supplierArtworkReleased(order)) return [];
  const result = writeDraft(
    store,
    {
      userId: order.supplierId,
      appRole: "supplier",
      type: "shop_payout_held",
      occurrenceKey: `${order.updatedAt || at}:${(store.claims || []).filter(c => c.orderId === order.id).map(c => c.id + ":" + c.updatedAt).join("|")}`,
      orderId: order.id,
      title: "Payout on hold",
      body: "An issue or claim has held the payout on this job.",
      read: false,
    },
    { id: createId("ntf"), at },
  );
  return result.created ? [result.notification] : [];
}

export function notifyClientPaymentRejected(store, order, { createId, at, reason, retryBy = null }) {
  if (!order?.id || !order.clientId) return [];
  const result = writeDraft(
    store,
    {
      userId: order.clientId,
      appRole: "client",
      type: "order_payment_rejected",
      occurrenceKey: Object.entries(order.payments || {}).filter(([,p]) => p.rejectedAt).map(([code,p]) => `${code}:${p.rejectedAt}`).sort().join("|") || at,
      orderId: order.id,
      title: "Payment was not accepted",
      body: retryBy
        ? `Operations could not confirm this payment. Open the order and send a new receipt by ${manilaTimeLabel(retryBy)}.`
        : "Operations could not confirm this payment. Open the order to review and submit again.",
      read: false,
    },
    { id: createId("ntf"), at },
  );
  return result.created ? [result.notification] : [];
}
