import { onlinePaymentClock } from './held-payments.js';
import { collectedRefundComponents, RefundError, sumMinor } from './refund-policy.js';
import { formatMinorPhp } from './payout-copy.js';
import { supplierArtworkReleased } from './artwork-gates.js';
import { privilegedAdminMemberships, queueOrderInvalidate } from './notifications.js';

function shopFailureNotice(store, order) {
  // Only verified cash still to be returned needs a receiving QR. Voucher
  // funding, unpaid installments and prior adjustments are not cash due.
  const intro = 'Your shop could not do this order.';
  try {
    const collected = sumMinor(Object.values(collectedRefundComponents(order, store)));
    const returned = sumMinor((store.refundSettlements || []).filter(row => row.orderId === order.id).map(row => row.totalMinor));
    const amount = collected - returned;
    if (amount > 0) return `${intro} Add your QR to get ${formatMinorPhp(amount)} back.`;
  } catch (error) {
    // A collection needing reconciliation must still enter the refund queue.
    if (!(error instanceof RefundError)) throw error;
  }
  return `${intro} Open your refund for details.`;
}

export function notifyRefund(store, request, order, kind, createId, at) {
  const recipients = [...(kind === 'supplier_paid' ? [] : [{ userId: request.clientId, role: 'client' }]),
    ...(order.supplierId && supplierArtworkReleased(order) ? [{ userId: order.supplierId, role: 'supplier' }] : []), ...privilegedAdminMemberships(store)];
  const copy = { simulated: 'Test order cancelled. The full refund is simulated.', unpaid: 'Order cancelled. No verified funds were collected.',
    waiting: 'The shop could not fulfil the order. Operations must check earlier payments before a refund.',
    requested: 'A refund was requested. Work and payouts are paused.', reviewed: 'Operations reviewed the refund request.',
    settled: 'A refund settlement was approved. No client transfer has been recorded yet.', paid: 'The client refund transfer was recorded.',
    rejected: 'The refund request was rejected. Open the request for the reason.', withdrawn: 'The refund request was withdrawn.',
    destination: 'The receiving QR changed and requires review.', attempt: 'A manual refund payment is reserved.',
    unknown: 'The refund payment needs reconciliation. Do not send another transfer.', failed: 'Operations confirmed that no refund transfer occurred.',
    no_cash_settled: 'The funded order remedy was completed. No client cash transfer was needed.',
    supplier_paid: 'The agreed shop settlement payout was recorded.' };
  store.notifications ||= [];
  const seen = new Set();
  for (const { userId, role } of recipients) {
    const key = `${userId}:${role}`;
    if (seen.has(key)) continue;
    seen.add(key);
    store.notifications.push({ id: createId('notif'), userId, appRole: role, orderId: order.id,
      type: `refund_${kind}`, title: 'Client refund',
      body: role === 'client' && kind === 'requested' && onlinePaymentClock(order) && order.shopFailureRefund?.requestId === request.id
        ? shopFailureNotice(store, order)
        : order.fileCheck?.refundRequestId === request.id && kind === 'requested'
        ? `Your order is on hold for a prohibited item. ${request.reason} Operations has opened a full refund request. No refund transfer has been recorded yet.`
        : request.kind === 'delivery_pin' ? 'The delivery-fee credit was updated. Fulfillment and shop entitlements continue unchanged.'
        : request.kind === 'shop_move' ? 'The replacement-shop price difference refund was updated. Your order continues with the replacement shop.'
        : request.kind === 'scan_copy_correction' ? 'The paper-original price difference refund was updated. Your order continues with the shop.' : role === 'supplier' && kind === 'rejected'
        ? 'The refund request was rejected. Open the order for its work and payout status.' : copy[kind], read: false, at });
  }
  queueOrderInvalidate(store, order, ['orders', 'payouts', 'claims']);
}
