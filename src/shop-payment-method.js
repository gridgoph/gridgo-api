/**
 * The shop gets its share of this order in cash: from the client at its counter,
 * or from the rider of a cash delivery. GRIDGO never owes that share.
 *
 * A confirmed payment decides first, then the method chosen last. The older
 * snapshot and release may still name cash the client never paid, when the shop
 * was replaced and the client then paid GRIDGO by QR.
 */
export function shopPaidInCash(order) {
  if (!order) return false;
  if (order.cash) return true;
  const initial = order.payments?.initial;
  if (initial?.status === 'confirmed' && initial.confirmationSource) return initial.confirmationSource === 'counter_cash';
  if (order.paymentMethod === 'qr_manual') return false;
  return order.paymentMethod === 'counter_cash' || Boolean(order.clientPayment?.methods?.includes('counter_cash'))
    || order.expressOrder?.paymentRelease?.method === 'cash_at_pickup';
}

/** Cash at pickup let the shop start, but the client has since chosen QR. */
export const staleCashRelease = order => order?.paymentMethod === 'qr_manual'
  && order.expressOrder?.paymentRelease?.method === 'cash_at_pickup';

/** The snapshot follows the payment when it still names cash that was never paid. */
export function refreshClientPayment(order) {
  if (order.clientPayment?.methods?.includes('counter_cash') && !shopPaidInCash(order)) order.clientPayment = clientPaymentSnapshot(order);
}

export function chooseOnlinePayment(order) {
  order.paymentMethod = 'qr_manual';
  refreshClientPayment(order);
}

/**
 * A cash choice belongs to the shop that would have taken the cash. When the
 * order moves before any cash was paid, the client chooses again.
 */
export function clearUnpaidCashChoice(order) {
  const e = order.expressOrder, initial = order.payments?.initial;
  if (e?.paymentRelease?.method !== 'cash_at_pickup' || initial?.status !== 'not_submitted') return;
  delete e.paymentRelease;
  delete e.paymentStart;
  delete order.paymentMethod;
  order.paymentStatus = 'unpaid';
  Object.assign(initial, { method: 'qr_manual', submittedAt: null });
  order.clientPayment = clientPaymentSnapshot(order);
}

/** Every path that releases or reserves a shop share passes here. */
export function assertShopNotPaidInCash(order) {
  if (shopPaidInCash(order)) throw Object.assign(
    new Error('This order is paid to the shop in cash, so the shop already keeps its share. Do not send a payout for it.'),
    { code: 'shop_paid_in_cash', status: 409 });
}

export function clientPaymentSnapshot(order) {
  const methods=[];
  if(order.cash)methods.push('cash_to_rider');
  else if(order.paymentMethod==='counter_cash')methods.push('counter_cash');
  else if(!order.coversOrderTotal)methods.push('in_app_qr');
  if(order.voucher||order.voucherDiscountMinor>0||order.coversOrderTotal)methods.push('voucher');
  return {methods,settlement:order.orderType==='express'?'daily':'staged'};
}
