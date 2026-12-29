import { supportsPlanLayout } from './paper-catalog.js';
import { canPrintPaperOrder } from './paper-express.js';
import { shouldRefundShopFailure, requestShopFailureRefund } from './shop-failure-refund.js';
import { recordVerificationRecovery, hasSupplierTransferExposure } from "./supplier-verification.js";
import { startExpressAcceptance, declineExpress } from './express-orders.js';
import { documentRequestSupported } from './document-capabilities.js';
import { tightDeclineExemption } from './scheduling-policy.js';
import { sameReviewData } from './review-data.js';
import { changePaymentPending } from './order-change-policy.js';
import { snapshotShopClock, shopSlaClock } from './shop-hours.js';
import { approvedCatalogView } from "./catalog-review-state.js";

import { rescheduleHold } from './order-reschedule-policy.js';
import { addOpeningMilliseconds, defaultShopSchedule } from './availability.js';
import { matchShop, MatchError, projectShopFinish } from './order-match.js';
import { catalogGroupsForItem, publicCatalogItem, selectedCatalogPrice, priceCatalogSelection, listingFitsPrinterCap } from './supplier-catalog.js';
import { privilegedAdminMemberships, queueOrderInvalidate } from './notifications.js';
import { writeDraft } from './client-order-notifications.js';
import { assessProductionLapses } from './production-penalties.js';
import { refundHold, refundSettlementFor } from './refund-policy.js';
import { priceShopMove, recoveryFault, SHOP_FAULT_KINDS } from './shop-move-pricing.js';

export const CANCELLABLE_SHOP_STATES = new Set(['supplier_assigned', 'awaiting_checkout', 'awaiting_initial_payment',
  'payment_authorized', 'production', 'supplier_self_qc', 'ready_for_dispatch', 'rider_assigned']);
export const recoveryHeld = (order) => Boolean(order.shopRecovery && order.shopRecovery.status !== 'accepted');
export const paidShopShare = hasSupplierTransferExposure;
const fail = (code) => { throw Object.assign(new Error(code), { status: 409, code }); };
const normalized = (value) => String(value || '').trim().toLowerCase();

export function startShopAcceptance(store, order, at) {
  if(order.orderType === "express") return startExpressAcceptance(order,at,store.settings);
  snapshotShopClock(store, order);
  const schedule = structuredClone(shopSlaClock(order)?.schedule || store.supplierProfiles?.find((row) => row.userId === order.supplierId)?.schedule || defaultShopSchedule());
  order.shopAcceptance = { supplierId: order.supplierId, assignedAt: at, deadlineAt: addOpeningMilliseconds(schedule, at, 3600000),
    workingMinutes: 60, schedule, status: 'pending' };
}

/**
 * Match every immutable line and selected spec, never a subcategory price floor.
 * A client-caused move keeps the legacy same-or-cheaper line rule; a shop- or
 * GRIDGO-caused move accepts any price and the price rule settles the difference.
 */
function compatibleLines(store, order, supplierId, fault = 'shop') {
  const lines = (store.orderLineItems || []).filter((line) => line.orderId === order.id);
  if (!lines.length) return null;
  const selections = [];
  for (const line of lines) {
    const source = store.catalogItems.find((item) => item.id === line.sourceCatalogItemId);
    if (!source) return null;
    const options = (store.orderLineItemOptions || []).filter((option) => option.orderLineItemId === line.id);
    let selected = null;
    for (const item of store.catalogItems.filter((item) => item.supplierId === supplierId && item.subcategoryCode === source.subcategoryCode)) {
      if (normalized(item.name) !== normalized(line.itemNameSnapshot)
          || (item.pricingUnit || 'per_unit') !== line.pricingUnitSnapshot
          || (item.packageQty ?? null) !== (line.packageQtySnapshot ?? null)
          || (item.measureUnit || null) !== (line.structuredSpecSnapshot?.measureUnit || null)) continue;
      if (order.catalogPaper?.some(print => print.sourceLineId === line.id && !supportsPlanLayout(item, print))) continue;
      const listing = publicCatalogItem(store, item);
      if (!listing || (line.acceptedFormatCodesSnapshot || []).some((code) => !(listing.acceptedFormats || []).some((format) => (format.code || format) === code)) || !listingFitsPrinterCap(listing, { line, measurement: line.measurement, structuredSpec: line.structuredSpecSnapshot }, store)) continue;
      const groups = catalogGroupsForItem(store, item.id, { includeInactiveOptions: false });
      const ids = options.map((option) => groups.find((group) => normalized(group.name) === normalized(option.groupNameSnapshot)
        && (group.kind || 'spec') === (option.groupKindSnapshot || 'spec'))?.options.find((row) => normalized(row.label) === normalized(option.optionLabelSnapshot))?.id);
      if (ids.some((id) => !id)) continue;
      if(!documentRequestSupported(store,item,{optionIds:ids,structuredSpec:line.structuredSpecSnapshot,expressPrint:line.expressPrint}))continue;
      // Free-form specs must be represented by the matched option labels; otherwise require Operations review.
      if (Object.entries(line.structuredSpecSnapshot || {}).some(([key, value]) => ['size', 'material', 'finish'].includes(key)
        && value && !options.some((option) => normalized(option.optionLabelSnapshot) === normalized(value)))) continue;
      try {
        const { selectedOptions } = selectedCatalogPrice(store, item, ids);
        const price = priceCatalogSelection(store, item, { selectedOptions, quantity: line.quantity, measurement: line.measurement || null });
        if (fault === 'client' && price.lineSubtotalMinor > line.lineSubtotalMinor) continue;
        selected = { lineId: line.id, catalogItemId: item.id, optionIds: ids, version: item.version, lineSubtotalMinor: price.lineSubtotalMinor,
          turnaroundHours: listing.turnaroundHours || line.turnaroundHoursSnapshot || 24 };
        break;
      } catch (error) {
        if (!error.status) throw error;
      }
    }
    if (!selected) return null;
    selections.push(selected);
  }
  return selections;
}

export const MAX_RECOVERY_OPTIONS = 4;

/** Ranked compatible substitutes; each carries its own snapshotted price rule. */
export function rankedReplacements(store, order, at, { reserve = true, limit = MAX_RECOVERY_OPTIONS, fault = 'shop', onlySupplierId = null } = {}) {
  const pricingStore = store;
  store = approvedCatalogView(store);
  const expiresAt = new Date(Date.parse(at) + 15 * 60000).toISOString();
  const projectionAt = reserve ? expiresAt : at;
  const lines = (store.orderLineItems || []).filter((line) => line.orderId === order.id);
  const source = store.catalogItems?.find((item) => item.id === lines[0]?.sourceCatalogItemId);
  if (!source?.subcategoryCode) return [];
  const excluded = [...new Set([order.supplierId, ...(order.declinedBy || []), ...(store.users || []).filter(u => !sameReviewData(order, u)).map(u => u.id)].filter(Boolean))];
  const ranking = store.clientPreferences?.find((row) => row.userId === order.clientId)?.ranking || ['quality', 'speed', 'cost', 'distance'];
  const options = [];
  for (let attempt = 0; attempt < (store.supplierProfiles || []).length && options.length < limit; attempt++) {
    let match;
    try {
      match = matchShop(store, { subcategoryCode: source.subcategoryCode, ranking, dropoff: order.requestFulfillment?.dropoff ?? order.dropoff ?? null,
        excludedSupplierIds: excluded, units: lines.reduce((sum, line) => sum + line.quantity, 0), now: at });
    } catch (error) { if (error instanceof MatchError) break; throw error; }
    const supplierId = match.shop.supplierId;
    excluded.push(supplierId);
    if (onlySupplierId && supplierId !== onlySupplierId) continue;
    if (!canPrintPaperOrder(store,order,supplierId,at)) continue;
    const selections = compatibleLines(store, order, supplierId, fault);
    if (!selections) continue;
    const { projection } = projectShopFinish(store, { supplierId, now: projectionAt,
      turnaroundHours: Math.max(...selections.map((row) => row.turnaroundHours)), units: lines.reduce((sum, line) => sum + line.quantity, 0) });
    const substitutePriceMinor = selections.reduce((sum, row) => sum + row.lineSubtotalMinor, 0);
    options.push({ optionId: `option_${options.length + 1}`, supplierId, pickup: structuredClone(store.supplierProfiles.find((row) => row.userId === supplierId).shop),
      readyBy: projection.readyBy, promiseBy: projection.promiseBy, expiresAt, selections,
      pricing: priceShopMove(pricingStore, order, substitutePriceMinor, fault) });
    if (onlySupplierId) break;
  }
  return options;
}

/** The primary offer plus up to three alternatives the client may pick instead. */
export function findReplacementShop(store, order, at, reserve = true, fault = recoveryFault(order.shopRecovery?.kind)) {
  const [primary, ...alternatives] = rankedReplacements(store, order, at, { reserve, fault });
  return primary ? { ...primary, alternatives } : null;
}

function recoveryMessage(order, kind) {
  const recovery = order.shopRecovery;
  if (kind === 'accepted') return 'The client accepted a replacement match.';
  if (kind === 'awaiting_payment') return 'The client chose to pay the price difference for the replacement shop. Work starts once Operations confirms the transfer.';
  if (kind === 'refund_requested') return 'The client chose a full refund. Operations will arrange the transfer.';
  if (recovery.status === 'ops_review') return 'The shop cannot fulfil this order. Operations is reviewing the next step.';
  const lead = recovery.fault === 'gridgo' ? 'Your order needs to move to another shop.' : 'The original shop could not fulfil your order.';
  if (!recovery.proposal) return `${lead} No replacement is available. You can choose a full refund.`;
  if (recovery.proposal.pricing?.rule === 'above_cap') return `${lead} A vetted replacement costs more than GRIDGO can cover. Pay the difference, pick another shop, or choose a full refund.`;
  return `${lead} A vetted replacement is available. Accept the revised date or choose a full refund.`;
}

export function notifyRecovery(store, order, kind, at, createId) {
  const recovery = order.shopRecovery;
  const recipients = [{ userId: order.clientId, role: 'client' },
    { userId: recovery.originalSupplierId, role: 'supplier' }, ...privilegedAdminMemberships(store)];
  if (kind === 'accepted') recipients.push({ userId: order.supplierId, role: 'supplier' });
  for (const recipient of recipients) writeDraft(store, { userId: recipient.userId, appRole: recipient.role,
    type: 'shop_recovery', occurrenceKey: `${recovery.id}:${kind}`, orderId: order.id, title: 'Order fulfilment update',
    body: recoveryMessage(order, kind), read: false }, { id: createId('ntf'), at });
  queueOrderInvalidate(store, order, ['orders', 'jobs', 'dispatch', 'payouts']);
}

/**
 * Open a recovery for a shop failure, lateness, GRIDGO or a client-caused move.
 * Never moves the order: the client chooses, and any released shop payout or an
 * earlier priced move sends the case to Operations.
 */
export function recordShopFailure(store, order, { kind, reason, at, createId, actorId = null, actorRole = null, reasonCode = null }) {
  if (rescheduleHold(order)) fail('reschedule_fulfillment_stopped');
  if (recoveryHeld(order)) fail('shop_recovery_pending');
  if (!CANCELLABLE_SHOP_STATES.has(order.state)) fail('shop_cancel_not_available');
  if (refundHold(store, order) || refundSettlementFor(store, order)) fail('refund_fulfillment_stopped');
  if(order.orderType === "express" && ["declined","timed_out"].includes(kind)) return declineExpress(store,order,{at,id:createId,kind,actorId,reason});
  assessProductionLapses(store, { at, createId, orderId: order.id });
  const fault = recoveryFault(kind);
  const event = { id: createId('shop_event'), supplierId: order.supplierId, kind, fault, stage: order.state, reason, reasonCode, at, actorId,
    exemption: SHOP_FAULT_KINDS.includes(kind) ? tightDeclineExemption(order, kind, reason) : null };
  (order.shopFailureEvents ||= []).push(event);
  if (fault === "shop") recordVerificationRecovery(store,order,{at,actor:{id:actorId,role:actorRole||"system"},id:createId,failureId:event.id});
  order.declinedBy = [...new Set([...(order.declinedBy || []), order.supplierId])];
  if (order.shopAcceptance) order.shopAcceptance.status = kind;
  const jobs = (store.orderJobs || []).filter((job) => job.orderId === order.id);
  // A second move after a priced one would re-price an already adjusted order.
  const pricedBefore = (order.shopMoves || []).some((move) => move.pricing?.differenceMinor);
  const autoRefund = shouldRefundShopFailure(store, order, kind, actorRole);
  const requiresOps = autoRefund || paidShopShare(store, order) || jobs.some((job) => job.supplierId !== order.supplierId) || pricedBefore;
  order.shopRecovery = { id: event.id, kind, fault, status: requiresOps ? 'ops_review' : 'awaiting_client', originalSupplierId: order.supplierId,
    stage: order.state, createdAt: at, originalSnapshot: { pickup: structuredClone(order.pickup || null), readyBy: order.readyBy || null, promiseBy: order.promiseBy || null },
    proposal: requiresOps ? null : findReplacementShop(store, order, at, true, fault) };
  order.updatedAt = at;
  store.auditLog.push({ id: createId('aud'), at, actorId, actorRole: actorRole || (actorId ? 'supplier' : 'system'),
    action: `order.shop_${kind}`, entityType: 'order', entityId: order.id, orderId: order.id,
    detail: { ...event, proposal: order.shopRecovery.proposal ? { supplierId: order.shopRecovery.proposal.supplierId, pricing: order.shopRecovery.proposal.pricing,
      alternatives: order.shopRecovery.proposal.alternatives.map((row) => ({ supplierId: row.supplierId, pricing: row.pricing })) } : null }, reason });
  if (autoRefund) requestShopFailureRefund(store, order, { id: createId, at, kind,
    actor: actorId ? { id: actorId, role: actorRole || 'supplier' } : null });
  else notifyRecovery(store, order, 'offered', at, createId);
  return event;
}

export function expireShopAcceptances(store, { at, createId }) {
  let changed = false;
  for (const order of store.orders || []) {
    if (changePaymentPending(store, order) || !order.supplierId || order.state !== 'supplier_assigned' || recoveryHeld(order) || refundHold(store, order) || refundSettlementFor(store, order)) continue;
    // Existing assignments receive a full window on rollout, never a retroactive penalty.
    if (!order.shopAcceptance || order.shopAcceptance.supplierId !== order.supplierId) { startShopAcceptance(store, order, at); changed = true; }
    if (order.shopAcceptance.status === 'pending' && Date.parse(at) >= Date.parse(order.shopAcceptance.deadlineAt)) {
      recordShopFailure(store, order, { kind: 'timed_out', reason: 'No response within one opening hour.', at, createId }); changed = true;
    }
  }
  return changed;
}
