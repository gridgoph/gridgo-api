import { ADJUSTMENT_REFUND_KINDS, sumMinor, refundFail } from './refund-policy.js';

// A dispute outlives a separately released claim. Only Admin can close the issue.
export function paymentDispute(store, order) {
  return order?.heldPaymentVersion === 1 && store?.issues?.find(issue =>
    issue.orderId === order.id && !['resolved', 'dismissed'].includes(issue.status));
}

// This is the client's release clock, independent of actual supplier transfers.
// Never describe a pending receipt, counter collection or rider cash as held.
export function onlinePaymentClock(order) {
  return order.heldPaymentVersion === 1 && !order.cash && order.paymentMethod !== 'counter_cash'
    && order.expressOrder?.paymentRelease?.kind !== 'cash_at_pickup'
    && order.payments?.initial?.confirmationSource !== 'counter_cash';
}

export function heldPayment(store, order) {
  if (!onlinePaymentClock(order)) return null;
  const refund = store?.refundRequests?.findLast(row => row.orderId === order.id
    && !ADJUSTMENT_REFUND_KINDS.includes(row.kind) && !['withdrawn', 'rejected'].includes(row.status));
  const simulated = order.reviewData === true;
  const paid = Object.values(order.payments || {}).some(payment => payment.status === 'confirmed');
  const disputed = Boolean(paymentDispute(store, order));
  if (!paid && !refund && !disputed && !order.shopFailureRefund?.simulated && !order.shopFailureRefund?.waiting) return null;
  const status = disputed ? 'disputed'
    : refund ? (refund.status === 'paid' ? 'refunded' : 'refund_pending')
    : order.shopFailureRefund?.waiting ? 'refund_pending'
    : order.shopFailureRefund?.simulated ? 'refunded'
    : order.heldPaymentRelease ? 'released' : 'held';
  return { status, releaseDueAt: order.issueWindowExpiresAt ?? null,
    releasedAt: order.heldPaymentRelease?.at ?? null, releasedBy: order.heldPaymentRelease?.by ?? null,
    ...(simulated ? { simulated: true } : {}) };
}

function byOrder(rows) {
  const index = new Map();
  for (const row of rows) {
    if (!index.has(row.orderId)) index.set(row.orderId, []);
    index.get(row.orderId).push(row);
  }
  return index;
}

export function heldPaymentList(store, params) {
  const limit = Number(params.get('limit') ?? 50);
  const offset = Number(params.get('offset') ?? 0);
  if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isSafeInteger(offset) || offset < 0) {
    refundFail(400, 'invalid_held_payment_page', 'Use a limit of 1 to 100 and a nonnegative offset.');
  }
  const refunds = byOrder(store.refundRequests), disputes = byOrder(store.issues);
  const settlements = new Map(store.refundSettlements.map(row => [row.requestId, row]));
  const payments = new Map(store.refundPayments.map(row => [row.requestId, row]));
  const items = [];
  for (const order of store.orders) {
    if (order.removedAt || order.heldPaymentVersion !== 1) continue;
    const refundRequests = refunds.get(order.id) || [], issues = disputes.get(order.id) || [];
    const payment = heldPayment({ refundRequests, issues }, order);
    if (!payment || (params.has('status') && params.get('status') !== payment.status)) continue;
    items.push({ orderId: order.id, supplierId: order.supplierId, clientId: order.clientId,
      ...payment, createdAt: order.createdAt,
      confirmedInstallmentsMinor: sumMinor(Object.values(order.payments || {})
        .filter(row => row.status === 'confirmed').map(row => row.amountMinor)),
      refunds: refundRequests.map(({ id, kind, status, updatedAt }) => ({ id, kind, status, updatedAt,
        approvedMinor: settlements.get(id)?.totalMinor ?? null, paidAt: payments.get(id)?.paidAt ?? null })),
      disputes: issues.map(({ id, status, createdAt, resolvedAt }) => ({ id, status, createdAt, resolvedAt })) });
  }
  items.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.orderId.localeCompare(a.orderId));
  return { items: items.slice(offset, offset + limit), total: items.length };
}
