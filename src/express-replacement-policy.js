import { shopMoveTotals } from './shop-move-pricing.js';

export const EXPRESS_REPLACEMENT_LIMIT = 2;
export const EXPRESS_REPLACEMENT_WINDOW_MS = 60_000;
export const EXPRESS_ARTWORK_REDIRECT_TTL_SECONDS = 10;
export const EXPRESS_ARTWORK_DIRECT_URL_DRAIN_MS = 900_000;
export const EXPRESS_SHOP_ARTWORK_ROUTE = /^\/orders\/([^/]+)\/express\/artwork\/([^/]+)\/(download|preview)$/;
export const expressReplacementDefaults = Object.freeze({
  expressFileReplacementEnabled: false,
  expressFileReplacementScopedReadsEnabled: false,
  expressFileReplacementAcknowledgementRequired: false,
});

export function acknowledgeReplacementRule(settings, order, value, at) {
  const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };
  if (value !== undefined && typeof value !== 'boolean') fail(400, 'invalid_express_file_replacement_acknowledgement');
  const e = order.expressOrder;
  if (value === true) e.fileReplacementAcknowledgedAt ||= at;
  if (settings.expressFileReplacementEnabled === true && settings.expressFileReplacementAcknowledgementRequired === true
    && !e.fileReplacementAcknowledgedAt) fail(409, 'express_file_replacement_acknowledgement_required');
}

// A cancelled attempt can still quote another printer once the replacement
// refund is paid. Closed and superseded attempts no longer need live rates.
const heldStatuses = ['price_check', 'exhausted', 'retrying', 'discussion_choice', 'discussion_map'];
export const heldReroute = order => heldStatuses.includes(order.expressOrder?.reroute?.status);
export const replacementRefundPaid = order => order.expressOrder?.fileReplacementRefund?.status === 'paid';
export const refundedReplacementWaiting = order =>
  order.state === 'cancelled' && replacementRefundPaid(order) && heldReroute(order);

export const replacementHistory = order => order.expressOrder?.fileReplacements ?? [];
export const pendingReplacement = order => replacementHistory(order).find(row => row.shopAnswer === 'pending');
export const replacementAwaitingPayment = order => replacementHistory(order).find(row => row.shopAnswer === 'awaiting_payment');
export const replacementWorkHold = order => pendingReplacement(order) || replacementAwaitingPayment(order);
export const replacementCount = order => (order.expressOrder?.previousReplacementCount ?? 0)
  + replacementHistory(order).filter(row => !['awaiting_payment', 'payment_cancelled', 'payment_expired'].includes(row.shopAnswer)).length;
export const paidReplacementTotals = order => replacementHistory(order).filter(row => row.payment?.confirmedAt)
  .reduce((sum, row) => ({ principalMinor: sum.principalMinor + row.payment.principalMinor,
    feeMinor: sum.feeMinor + row.payment.feeMinor, totalMinor: sum.totalMinor + row.payment.amountMinor,
    grossFeeMinor: sum.grossFeeMinor + row.payment.grossFeeMinor }),
  { principalMinor: 0, feeMinor: 0, totalMinor: 0, grossFeeMinor: 0 });

export function replacementPaidBasis(order) {
  const prior = paidReplacementTotals(order);
  const move = shopMoveTotals(order);
  return {
    principalMinor: (order.supplierSubtotalMinor || 0) + prior.principalMinor + move.priceAdjustmentMinor + move.clientTopUpMinor,
    feeMinor: (order.serviceFeeMinor || 0) + prior.feeMinor,
    grossFeeMinor: (order.grossServiceFeeMinor ?? order.serviceFeeMinor ?? 0) + prior.grossFeeMinor,
    totalMinor: order.totalMinor + prior.totalMinor + move.clientTopUpMinor - move.clientRefundMinor,
    coverMinor: move.gridgoCoverMinor,
  };
}

const LOCKED = new Set(['production', 'supplier_self_qc', 'ready_for_dispatch', 'rider_assigned',
  'picked_up', 'out_for_delivery', 'awaiting_collection', 'delivered', 'issue_window_open', 'completed', 'payout_released']);

export function replacementLocked(order) {
  return LOCKED.has(order.state) || (order.timeline || []).some(event => LOCKED.has(event.state));
}

export function expressScopedArtworkActive(settings, order) {
  return order.orderType === 'express' && (settings.expressFileReplacementScopedReadsEnabled === true
    || settings.expressFileReplacementEnabled === true || replacementCount(order) > 0);
}

export function expressScopedArtworkReads(order) {
  if (!order?.expressOrder || order.groupOrder || order.basketId || order.removedAt || order.state === 'cancelled'
    || order.expressOrder.fileReplacementRefund) return [];
  const prints = expressProductionPrints(order, { includePending: true });
  const fileIds = [...new Set(prints.map(print => print.fileId).filter(Boolean))];
  return fileIds.map(fileId => {
    const path = `/orders/${encodeURIComponent(order.id)}/express/artwork/${encodeURIComponent(fileId)}`;
    return { fileId, downloadPath: `${path}/download`, previewPath: `${path}/preview` };
  });
}

export const replacementError = Object.freeze({
  declined: 'express_file_replacement_declined_keep_original',
  timed_out: 'express_file_replacement_expired_keep_original',
});

export function replacementSummary(row) {
  return {
    id: row.id, lineItemId: row.lineItemId, at: row.sentAt ?? row.at, product: row.product,
    oldUnitCount: row.oldUnitCount, newUnitCount: row.newUnitCount,
    differencePaidMinor: row.payment?.confirmedAt ? row.payment.amountMinor : 0,
    shopAnswer: row.shopAnswer, answeredAt: row.answeredAt ?? null, answerBy: row.answerBy ?? null,
    ...(row.refundRequired ? { refundRequired: true }
      : replacementError[row.shopAnswer] ? { error: replacementError[row.shopAnswer] } : {}),
  };
}

export function replacementPaymentView(row) {
  if (!row?.payment) return null;
  const { changeId, status, amountMinor, payBy, version, confirmedAt, paymentOptions } = row.payment;
  return { id: row.id, changeId, status, amountMinor, payBy, version, confirmedAt: confirmedAt ?? null, paymentOptions,
    ...(row.payment.simulated ? { simulated: true, confirmationSource: row.payment.confirmationSource ?? null } : {}) };
}

function visibleReplacements(order, includePending) {
  return replacementHistory(order).filter(row => row.shopAnswer === 'accepted' || (includePending && row.shopAnswer === 'pending'))
    .reduce((latest, row) => latest.set(row.lineItemId, row), new Map());
}

export function expressProductionLines(order, lines, { includePending = false } = {}) {
  const replacements = visibleReplacements(order, includePending);
  if (!replacements.size) return lines;
  return lines.map(line => {
    const row = replacements.get(line.id);
    if (!row) return line;
    const { print, production } = row;
    return { ...line, ...production, artworkFileId: print.fileId, documentPages: print.pages,
      // The design links stay beside the replacement file (docs/EXPRESS_API.md#design-links).
      artworkAttachments: [{ kind: 'file', fileId: print.fileId }, ...(line.artworkLinks || []).map(link => ({ kind: 'link', ...link }))],
      artworkLinks: structuredClone(line.artworkLinks || []),
      expressOriginalFileId: print.sourceFileId ?? null };
  });
}

export function expressProductionPrints(order, { includePending = false } = {}) {
  const prints = [...(order.expressOrder?.printSettings ?? [])];
  for (const row of visibleReplacements(order, includePending).values()) prints[row.index] = row.print;
  return prints;
}

export function replacementArtworkAllowed(order, fileId) {
  const history = replacementHistory(order);
  if (!history.length) return null;
  const candidates = new Set(history.flatMap(row => row.print ? [row.print.fileId, row.print.sourceFileId] : []));
  const effective = expressProductionPrints(order, { includePending: true });
  if (effective.some(print => print.fileId === fileId)) return true;
  if (candidates.has(fileId) || (order.expressOrder.printSettings || [])
    .some(print => print.fileId === fileId || print.sourceFileId === fileId)) return false;
  return null;
}
