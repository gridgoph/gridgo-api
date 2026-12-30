import { collectedVoucherFundingMinor } from './voucher-funding.js';
import { isReviewData } from './review-data.js';
import { supplementTotals, changePayoutsFor, changePaymentsFor } from './order-change-policy.js';
import { deliveryPinCollectedMinor } from './delivery-pin-policy.js';
import { rescheduleHold } from './order-reschedule-policy.js';
/** Option B: cash already collected, with earned obligations protected. */
export class RefundError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    Object.assign(this, { status, code, details });
  }
}

export function refundFail(status, code, message, details) {
  throw new RefundError(status, code, message, details);
}

export function refundMinor(value, field) {
  if (!Number.isSafeInteger(value) || value < 0) {
    refundFail(400, 'invalid_refund_amount', `${field} must be non-negative integer centavos.`, { field });
  }
  return value;
}

export function sumMinor(values) {
  const sum = values.reduce((total, value) => total + BigInt(refundMinor(value, 'amountMinor')), 0n);
  return refundMinor(Number(sum), 'totalMinor');
}

export const ACTIVE_REFUND_STATUSES = ['requested', 'reviewed', 'approved', 'destination_review', 'payment_in_progress', 'payment_unknown'];
const PRODUCTION_STATES = new Set(['production', 'supplier_self_qc', 'ready_for_dispatch', 'rider_assigned',
  'picked_up', 'out_for_delivery', 'awaiting_collection', 'delivered', 'issue_window_open', 'completed', 'payout_released']);

export function productionStarted(order) {
  return PRODUCTION_STATES.has(order.state)
    || (order.timeline || []).some((event) => PRODUCTION_STATES.has(event.state))
    || (order.payoutMilestones || []).some((stage) => stage.status === 'released');
}

export function handoverCompleted(order) {
  return Boolean(order.issueWindowOpenedAt)
    || ['delivered', 'issue_window_open', 'completed', 'payout_released'].includes(order.state)
    || (order.timeline || []).some((event) => event.state === 'delivered');
}

export function deliveryCompleted(order) {
  return handoverCompleted(order) || order.state === 'awaiting_collection'
    || (order.timeline || []).some((event) => event.state === 'awaiting_collection');
}

/**
 * Reserved credits that adjust a price without stopping work: a lower delivery
 * pin and a cheaper substitute shop. Neither is a work hold or a terminal settlement.
 */
export const ADJUSTMENT_REFUND_KINDS = Object.freeze(['delivery_pin', 'shop_move', 'scan_copy_correction']);
export const ADJUSTMENT_DISPOSITIONS = Object.freeze(['delivery_adjustment', 'price_adjustment']);
export const terminalSettlement = (row) => !ADJUSTMENT_DISPOSITIONS.includes(row.disposition);

export function refundHold(store, order) {
  if (order.shopFailureRefund?.waiting) return true;
  return (store?.refundRequests || []).some((request) => request.orderId === order.id && !ADJUSTMENT_REFUND_KINDS.includes(request.kind)
    && ACTIVE_REFUND_STATUSES.includes(request.status));
}

export function refundSettlementFor(store, order) {
  return (store?.refundSettlements || []).filter((row) => row.orderId === order.id && terminalSettlement(row))
    .sort((a, b) => a.sequence - b.sequence).at(-1) || null;
}

export function supplierRefundPayouts(store, order) {
  return (store?.refundSupplierPayouts || []).filter((row) => row.orderId === order.id).map((row) => ({
    ...row, code: 'refund_settlement', label: 'Agreed refund settlement payout',
    releaseRequires: 'Operations records the exact remaining shop obligation with reference and wallet transfer evidence.',
  }));
}

/**
 * `releasedReceipt` is Operations deciding a receipt that already released the shop: money already sent,
 * decided without reopening work, so the shop recovery and an unsettled refund do not stop it.
 */
export function assertRefundWorkAllowed(store, order, { releasedReceipt = false } = {}) {
  if(order.groupOrder?.shopDecision?.status==='pending')refundFail(409,'group_shop_decision_pending','The host is reviewing the replacement shop.');
  if (rescheduleHold(order)) refundFail(409, 'reschedule_fulfillment_stopped', 'Resolve the deadline request before continuing production or fulfillment.');
  if (!releasedReceipt && order.shopRecovery && order.shopRecovery.status !== 'accepted') {
    refundFail(409, 'shop_recovery_pending', 'Resolve the shop replacement or refund before continuing.');
  }
  if ((!releasedReceipt && refundHold(store, order)) || refundSettlementFor(store, order)) {
    refundFail(409, 'refund_fulfillment_stopped', 'This order is stopped for a refund. Resolve the refund before continuing.');
  }
}

export function collectedRefundComponents(order, store = null) {
  if (isReviewData(order)) return { principalMinor: 0, feeMinor: 0, deliveryMinor: 0 };
  if (Object.values(order.payments || {}).some((payment) => payment.status === 'confirmed' && payment.amountMinor > 0 && payment.method !== 'qr_manual')) {
    refundFail(409, 'refund_collection_reconciliation_required', 'Only verified cash transfers are refundable. Pilot Credits are never cash.');
  }
  const components = { principalMinor: 0, feeMinor: 0, deliveryMinor: 0 };
  const names = { supplier_principal: 'principalMinor', service_fee: 'feeMinor', delivery_pass_through: 'deliveryMinor' };
  for (const allocation of order.paymentAllocations || []) {
    if (order.payments?.[allocation.paymentCode]?.status !== 'confirmed') continue;
    const field = names[allocation.component];
    if (field) components[field] = sumMinor([components[field], allocation.amountMinor]);
  }
  const verified = sumMinor(Object.values(order.payments || {}).filter((payment) => payment.status === 'confirmed')
    .map((payment) => payment.amountMinor));
  if (sumMinor(Object.values(components)) !== verified) {
    refundFail(409, 'refund_collection_reconciliation_required', 'Operations must reconcile verified payment allocations before settlement.');
  }
  components.deliveryMinor = sumMinor([components.deliveryMinor, deliveryPinCollectedMinor(order)]);
  const supplement = supplementTotals(store, order);
  components.principalMinor = sumMinor([components.principalMinor, supplement.principalMinor]);
  components.feeMinor = refundMinor(Number(BigInt(components.feeMinor) + BigInt(supplement.feeMinor)), 'feeMinor');
  return components;
}

/**
 * Anything verified as collected on the order, or a refund that already governs it: a confirmed
 * installment (a zero-cash voucher settlement included), a confirmed change or supplement payment,
 * a paid delivery adjustment, an open refund or a settlement. Closing such an order unpaid would
 * strand that money, so it goes through the refund path instead.
 */
export function collectionOnOrder(store, order) {
  return Object.values(order.payments || {}).some((payment) => payment?.status === 'confirmed')
    || changePaymentsFor(store, order).length > 0
    || deliveryPinCollectedMinor(order) > 0
    || refundHold(store, order) || Boolean(refundSettlementFor(store, order));
}

/** A consumed, settled voucher can need a remedy even when no client cash moved. */
export function noCashVoucherRemedy(order, store = null) {
  return Boolean(order?.voucher && !isReviewData(order) && !refundSettlementFor(store, order) && order.payments?.initial?.status === 'confirmed'
    && sumMinor(Object.values(collectedRefundComponents(order, store))) === 0
    && sumMinor(['supplier_principal', 'service_fee', 'delivery_pass_through'].map(component => collectedVoucherFundingMinor(order, component))) > 0);
}

/** Cumulative proportional rounding gives the final refund the exact remainder. */
function proportionalFee(order, principal, collected, earlier, store) {
  const basis = refundMinor(order.supplierSubtotalMinor + supplementTotals(store, order).principalMinor, 'supplierSubtotalMinor');
  if (!basis) return 0;
  const cumulativePrincipal = BigInt(sumMinor([earlier.principalMinor, principal]));
  const denominator = BigInt(basis);
  const cumulativeFee = Number((BigInt(refundMinor(order.serviceFeeMinor - (order.voucherServiceFeeMinor || 0) + supplementTotals(store, order).feeMinor, 'serviceFeeMinor')) * cumulativePrincipal + denominator / 2n) / denominator);
  return Math.max(0, Math.min(collected.feeMinor - earlier.feeMinor, cumulativeFee - earlier.feeMinor));
}

export function calculateRefundSettlement(order, {
  store = null, beforeProduction, fullCollection = false, shopEntitlementMinor, riderEntitlementMinor, earlier = {}, principalMinor = undefined, settlementPaidMinor = 0,
}) {
  const collected = collectedRefundComponents(order, store);
  const funded = component => collectedVoucherFundingMinor(order, component);
  const principalTopupMinor = funded('supplier_principal');
  const deliveryTopupMinor = order.coversOrderTotal ? funded('delivery_pass_through') : (order.voucherDeliveryMinor || 0);
  const previous = Object.fromEntries(['principalMinor', 'feeMinor', 'deliveryMinor'].map((field) =>
    [field, refundMinor(earlier[field] ?? 0, field)]));
  const releasedMinor = sumMinor([settlementPaidMinor, ...changePayoutsFor(store, order).map(row => row.amountMinor), ...(order.payoutMilestones || []).filter((stage) => stage.status === 'released')
    .map((stage) => stage.amountMinor)]);
  refundMinor(shopEntitlementMinor, 'shopEntitlementMinor');
  refundMinor(riderEntitlementMinor, 'riderEntitlementMinor');
  if (riderEntitlementMinor > collected.deliveryMinor + deliveryTopupMinor - previous.deliveryMinor) {
    refundFail(409, 'refund_requires_super_admin', 'Verified delivery funds do not cover the rider obligation. Reconcile collection with Super Admin before approving.', { escalateTo: 'super_admin' });
  }
  if (shopEntitlementMinor < releasedMinor) {
    refundFail(409, 'refund_requires_super_admin', 'This settlement would recover a released shop payout. Refer it to Super Admin.', { escalateTo: 'super_admin' });
  }
  const remainingShopMinor = shopEntitlementMinor - releasedMinor;
  if (shopEntitlementMinor > collected.principalMinor + principalTopupMinor - previous.principalMinor
      || previous.feeMinor > collected.feeMinor || previous.deliveryMinor > collected.deliveryMinor) {
    refundFail(409, 'refund_exceeds_available_funds', 'Verified funds do not cover the agreed obligations. Refer this to Super Admin.', { escalateTo: 'super_admin' });
  }
  if (beforeProduction && (releasedMinor || shopEntitlementMinor || riderEntitlementMinor)) {
    refundFail(409, 'refund_requires_super_admin', 'A full pre-production refund conflicts with recorded obligations. Refer it to Super Admin.', { escalateTo: 'super_admin' });
  }
  const availablePrincipalMinor = Math.max(0, collected.principalMinor - previous.principalMinor - Math.max(0, releasedMinor + remainingShopMinor - principalTopupMinor));
  const principal = principalMinor ?? availablePrincipalMinor;
  refundMinor(principal, 'principalMinor');
  if (principal > availablePrincipalMinor || (beforeProduction && principal !== availablePrincipalMinor)) {
    refundFail(409, 'refund_exceeds_available_funds', 'The refund exceeds available funds. Refer the requested remedy to Super Admin.', {
      availablePrincipalMinor, escalateTo: 'super_admin',
    });
  }
  // Installments round the fee independently of principal. A full refund
  // returns that exact collection even if the shop had started production.
  const feeMinor = beforeProduction || fullCollection ? collected.feeMinor - previous.feeMinor : proportionalFee(order, principal, collected, previous, store);
  const deliveryMinor = deliveryCompleted(order) ? 0
    : Math.max(0, collected.deliveryMinor - previous.deliveryMinor - Math.max(0, riderEntitlementMinor - deliveryTopupMinor));
  const amounts = { principalMinor: principal, feeMinor, deliveryMinor };
  return { ...amounts, totalMinor: sumMinor(Object.values(amounts)), collected, previous, releasedMinor,
    remainingShopMinor, shopEntitlementMinor, riderEntitlementMinor, availablePrincipalMinor };
}
