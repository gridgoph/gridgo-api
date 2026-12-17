import { changesFor, changePaymentsFor, changePayoutsFor } from './order-change-policy.js';
import { refundSettlementFor, sumMinor } from './refund-policy.js';
import { assertShopNotPaidInCash, shopPaidInCash } from './shop-payment-method.js';

/*
 An order the shop was paid for in cash can still carry extras the client paid
 online. GRIDGO holds that money and owes the shop its share of it. The cash
 base is never part of this: every amount here comes from a confirmed
 `orderChangePayments` row.
*/

export const extraPayoutKey = (order, payment) => `change:${order.id}:${payment.changeId}`;

/**
 * Confirmed extras that belong to the shop doing the job. The shop named on the
 * extra agreed to it and prints it. A paid extra blocks a change of shop, so an
 * extra naming another shop is left for Operations and is owed to nobody here.
 */
function confirmedExtras(store, order) {
  const own = new Set(changesFor(store, order).filter(row => row.supplierId === order.supplierId).map(row => row.id));
  return changePaymentsFor(store, order).filter(payment => own.has(payment.changeId));
}

const paidChangeIds = (store, order) => new Set(changePayoutsFor(store, order).map(row => row.changeId));

/** Extras still to pay. A settlement or cancellation replaces them, as on any order. */
export function unpaidCashExtras(store, order) {
  if (order.state === 'cancelled' || refundSettlementFor(store, order)) return [];
  const paid = paidChangeIds(store, order);
  return confirmedExtras(store, order).filter(payment => !paid.has(payment.changeId));
}

/**
 * A refund remainder is payable only when the extra money GRIDGO still holds
 * covers all of it: extras collected, less client refunds and what the shop
 * already got. A larger remainder would include the cash base.
 */
export function remainderFromExtras(store, order, remainder) {
  if (remainder.orderId !== order.id || remainder.supplierId !== order.supplierId || remainder.status === 'superseded') return false;
  const forOrder = rows => (rows || []).filter(row => row.orderId === order.id);
  const spent = sumMinor([...forOrder(store.refundSettlements).map(row => row.principalMinor),
    ...changePayoutsFor(store, order).map(row => row.amountMinor),
    ...forOrder(store.refundSupplierPayouts).filter(row => row.status === 'released' && row.id !== remainder.id).map(row => row.amountMinor)]);
  return remainder.amountMinor + spent <= sumMinor(confirmedExtras(store, order).map(row => row.principalMinor));
}

/** What GRIDGO owes the shop on a cash order, paid or not: its extras, never the base. */
export function cashOrderEntitlementMinor(store, order) {
  const paid = paidChangeIds(store, order);
  return sumMinor([
    ...confirmedExtras(store, order).filter(payment => paid.has(payment.changeId)), ...unpaidCashExtras(store, order),
  ].map(row => row.principalMinor).concat((store.refundSupplierPayouts || [])
    .filter(row => remainderFromExtras(store, order, row)).map(row => row.amountMinor)));
}

/** On a cash delivery only the payout of an owed extra enters the journal; the rider paid the rest. */
export function cashOrderPayoutCounts(store, order, payout) {
  return payout.changeId ? confirmedExtras(store, order).some(payment => payment.changeId === payout.changeId)
    : remainderFromExtras(store, order, payout);
}

/**
 * Every path that reserves or releases a shop share passes here. On a cash
 * order only an unpaid online extra, at its exact amount, gets through.
 */
export function assertShopShareNotInCash(store, order, key, amountMinor) {
  if (!shopPaidInCash(order)) return;
  const extra = unpaidCashExtras(store, order).find(payment => extraPayoutKey(order, payment) === key);
  if (extra?.principalMinor === amountMinor) return;
  const remainder = (store.refundSupplierPayouts || []).find(row => `settlement:${row.id}` === key);
  if (remainder?.status === 'pending' && remainder.amountMinor === amountMinor && remainderFromExtras(store, order, remainder)) return;
  assertShopNotPaidInCash(order);
}
