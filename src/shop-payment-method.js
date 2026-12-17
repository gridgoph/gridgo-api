/**
 * The shop gets its share of this order in cash: from the client at its counter,
 * or from the rider of a cash delivery. GRIDGO never owes that share.
 */
export function shopPaidInCash(order) {
  return Boolean(order?.cash) || order?.paymentMethod === 'counter_cash'
    || Boolean(order?.clientPayment?.methods?.includes('counter_cash'))
    || order?.payments?.initial?.confirmationSource === 'counter_cash';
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
