import { onlinePaymentClock } from './held-payments.js';
import { queueOrderInvalidate } from './notifications.js';
import { appendAudit } from './audit.js';
import { notifyRefund } from './refund-notifications.js';
import { recordRecoveryRefundChoice } from './shop-move-pricing.js';
import { ACTIVE_REFUND_STATUSES, collectionOnOrder, productionStarted, refundSettlementFor } from './refund-policy.js';

// Keep the trigger separate from intake. Never infer a payment from a
// screenshot, an unaccepted Express offer, or a cash-at-counter selection.
export function shouldRefundShopFailure(store, order, kind, actorRole = null) {
  // A deadline or a production warning alone never confirms shop fault.
  const confirmedLate = kind === 'late' && ['ops_admin', 'super_admin'].includes(actorRole);
  return onlinePaymentClock(order)
    && (confirmedLate || ['declined', 'cancelled', 'given_back'].includes(kind))
    && (collectionOnOrder(store, order) || order.payments?.initial?.status === 'pending_confirmation');
}

export function requestShopFailureRefund(store, order, { at, id, actor, kind = order.shopFailureRefund?.kind }) {
  const failure = order.shopFailureRefund ||= { kind, at };
  if (failure.requestId || failure.simulated || refundSettlementFor(store, order)) return;
  order.updatedAt = at;
  queueOrderInvalidate(store, order, ['orders', 'jobs', 'dispatch', 'payouts']);
  if (order.payments?.initial?.status === 'pending_confirmation'
    || store.refundRequests.some(row => row.orderId === order.id && ACTIVE_REFUND_STATUSES.includes(row.status))) {
    if (!failure.waiting) {
      failure.waiting = true;
      notifyRefund(store, { clientId: order.clientId }, order, 'waiting', id, at);
    }
    return;
  }
  delete failure.waiting;
  const reason = 'The shop could not fulfil this order. Return the full verified collection.';
  if (!collectionOnOrder(store, order) || order.reviewData) {
    // A rejected receipt alone is not money. Test orders must stay out of
    // every real refund ledger, including transfer preparation.
    const before = { state: order.state };
    failure.simulated = Boolean(order.reviewData && collectionOnOrder(store, order));
    order.state = 'cancelled';
    order.cancelledAt = at;
    order.cancellationReason = reason;
    (order.timeline ||= []).push({ at, state: 'cancelled', by: 'system', note: reason });
    for (const job of store.orderJobs || []) if (job.orderId === order.id) Object.assign(job, { state: 'cancelled', updatedAt: at });
    if (order.shopRecovery) order.shopRecovery.status = failure.simulated ? 'refunded' : 'refund_requested';
    appendAudit(store, { actor, action: 'order.shop_failure_cancelled', entityType: 'order', entityId: order.id,
      orderId: order.id, reason, detail: failure, before, after: { state: order.state } }, { at, id });
    notifyRefund(store, { clientId: order.clientId }, order, failure.simulated ? 'simulated' : 'unpaid', id, at);
    return;
  }
  const request = { id: id('refund'), orderId: order.id, clientId: order.clientId, policyVersion: 'available_funds_v1',
    status: 'requested', version: 1, kind: 'cancellation', reason, beforeProduction: !productionStarted(order), late: false,
    filingDeadlineAt: null, orderStateAtFiling: order.state, evidenceFileIds: [], destination: null, createdAt: at, updatedAt: at };
  failure.requestId = request.id;
  if (order.groupOrder) order.groupOrder.refundRequestId = request.id;
  recordRecoveryRefundChoice(order, request.id);
  store.refundRequests.push(request);
  store.refundEvents.push({ id: id('revent'), requestId: request.id, requestVersion: 1, actorId: actor?.id ?? null,
    kind: 'requested', reason, createdAt: at, data: { shopFailure: failure.kind } });
  appendAudit(store, { actor, action: 'refund.requested', entityType: 'refund_request', entityId: request.id,
    orderId: order.id, reason, detail: { shopFailure: failure.kind }, before: null, after: { status: request.status } }, { at, id });
  notifyRefund(store, request, order, 'requested', id, at);
}
