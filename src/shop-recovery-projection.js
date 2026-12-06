import { clientPricing } from './shop-move-pricing.js';

const clientOption = (option) => ({ optionId: option.optionId || null, promiseBy: option.promiseBy, pricing: clientPricing(option.pricing) });
const needsTopUp = (option) => option?.pricing?.rule === 'above_cap';

/** Operations rejected the receipt that released the shop and no new one was sent: nothing is paid to move. */
export const releasedReceiptRejected = (order) => Boolean(order.expressOrder?.paymentRelease?.receiptRejected)
  && order.payments?.initial?.status === 'not_submitted';

export function publicRecovery(order, user) {
  const recovery = order.shopRecovery;
  if (!recovery) return null;
  if (['ops_admin', 'super_admin'].includes(user?.role)) return structuredClone(recovery);
  if (user?.role === 'client' && user.id === order.clientId) {
    const open = recovery.status === 'awaiting_client';
    // After a rejected receipt the refund is the only choice, so no replacement is offered to any build.
    const proposal = releasedReceiptRejected(order) ? null : recovery.proposal;
    const options = proposal ? [proposal, ...(proposal.alternatives || [])] : [];
    return { id: recovery.id, status: recovery.status, fault: recovery.fault || 'shop',
      createdAt: recovery.createdAt, refundRequestId: recovery.refundRequestId || null,
      replacement: proposal ? clientOption(proposal) : null,
      alternatives: (proposal?.alternatives || []).map(clientOption),
      // Released builds show Accept only for an offer they can take without paying more.
      canAccept: open && Boolean(proposal) && !needsTopUp(proposal),
      canPickAlternative: open && Boolean(proposal?.alternatives?.length),
      canPayDifference: open && options.some(needsTopUp),
      canRefund: ['awaiting_client', 'ops_review', 'awaiting_payment'].includes(recovery.status),
      topUp: recovery.topUp ? { changeRequestId: recovery.topUp.changeRequestId, amountMinor: recovery.topUp.amountMinor } : null };
  }
  return { id: recovery.id, status: recovery.status };
}
