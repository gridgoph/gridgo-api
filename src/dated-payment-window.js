import { activeOrderSql } from './order-removal.js';
import { notifyOrderParties } from './client-order-notifications.js';
import { notifyRequest } from './order-flow-notices.js';
import { sameReviewData } from './review-data.js';

// The agreement is already ordered. Its original quote timer no longer
// closes it. Orders placed before submitBy was recorded retain the earlier
// of the agreement's last safe checkout instant and 24 hours from checkout.
export async function datedPaymentDue(db, at) {
  const result = await db.query(`SELECT 1 FROM order_flow_requests r
    JOIN orders o ON o.id=r.order_id AND o.client_id=r.client_id AND o.supplier_id=r.supplier_id
    JOIN order_payments p ON p.order_id=o.id AND p.code='initial'
    CROSS JOIN LATERAL (SELECT COALESCE((p.data->>'submitBy')::timestamptz,
      LEAST(o.created_at + interval '24 hours', (r.data->>'expiresAt')::timestamptz)) AS deadline) d
    WHERE r.status='ordered' AND r.data->>'oneOrderFlow'='true' AND r.data->>'mode'='dated'
      AND o.review_data=COALESCE((r.data->>'reviewData')::boolean, false)
      AND o.data->>'oneOrderFlow'='true' AND o.state='awaiting_initial_payment' AND ${activeOrderSql('o.id')}
      AND p.method='qr_manual' AND p.status='not_submitted' AND p.amount_minor>0
      AND p.data->>'submittedAt' IS NULL AND p.data->>'rejectedAt' IS NULL
      AND ($1::timestamptz >= deadline + interval '15 minutes'
        OR ($1::timestamptz < deadline AND r.data->>'paymentReminderAt' IS NULL
          AND $1::timestamptz >= deadline - LEAST(interval '1 hour', (deadline-o.created_at)/2)))
    LIMIT 1`, [at]);
  return result.rowCount > 0;
}

// Only the lifecycle timer closes an unpaid order. Receipt submission uses
// the same lock, so it can still win until cancellation actually commits.
export function checkDatedPayment(store, order, { at, id, audit }) {
  const initial = order.payments?.initial;
  if (!order.oneOrderFlow || order.expressOrder || order.cash || order.bigOrder
      || order.state !== 'awaiting_initial_payment' || initial?.status !== 'not_submitted'
      || initial.method !== 'qr_manual' || !(initial.amountMinor > 0) || initial.submittedAt || initial.rejectedAt) return false;
  const row = store.orderFlowRequests.find(r => r.oneOrderFlow && r.mode === 'dated' && r.status === 'ordered'
    && r.orderId === order.id && r.clientId === order.clientId && r.supplierId === order.supplierId);
  if (!row || !sameReviewData(row, order)) return false;
  const placed = Date.parse(order.createdAt);
  const deadline = initial.submitBy ? Date.parse(initial.submitBy) : Math.min(placed + 86400000, Date.parse(row.expiresAt));
  if (!Number.isFinite(deadline)) return false;
  const expired = Date.parse(at) >= deadline + 15 * 60000;
  if (!expired) {
    const reminder = deadline - Math.min(3600000, (deadline - placed) / 2);
    if (row.paymentReminderAt || Date.parse(at) < reminder || Date.parse(at) >= deadline) return false;
    row.paymentReminderAt = at;
    notifyRequest({ store, id, at, submitBy: new Date(deadline).toISOString() }, row, 'payment_reminder');
  } else {
    // System cancellation lets the ordinary save boundary return a held
    // voucher and member perk without recording a client cancellation.
    const note = 'No payment receipt was submitted before the deadline.';
    Object.assign(order, { state: 'cancelled', updatedAt: at, cancelledAt: at, cancelledBy: null, cancellationReason: note });
    order.timeline.push({ at, state: 'cancelled', by: 'system', note });
    for (const job of store.orderJobs) {
      if (job.orderId === order.id) Object.assign(job, { state: 'cancelled', updatedAt: at });
    }
    const notices = notifyOrderParties(store, order, { createId: id, at });
    if (notices.client) notices.client.body = note + ' If you already sent money, contact GRIDGO with your payment reference.';
    // Before artwork review the printer can see the request only.
    if (!notices.created.some(n => n.appRole === 'supplier')) notifyRequest({ store, id, at }, row, 'payment_expired');
  }
  const action = expired ? 'payment_expired' : 'payment_reminder';
  const submitBy = new Date(deadline).toISOString();
  audit(store, { actor: null, action: 'order_flow.' + action, entityType: 'order', entityId: order.id,
    orderId: order.id, detail: { submitBy } });
  return true;
}
