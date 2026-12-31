import { documentPagesFor } from './document-pages.js';
import { directOrderDecision } from './big-orders.js';
import { PAPER_PREVIEW } from './paper-eligibility.js';
import { assertPaperAcceptance } from './paper-express.js';
import { askPriceShops, notifyAskPriceMissed } from './express-ask-price.js';
import { assertPaymentProofUnused } from './payment-proof-use.js';
import { nearestTopShopOrder } from './shop-leaderboard-months.js';
import { expressPrinterOrder } from './express-printers.js';
import { EXPRESS_DELIVERY_MINIMUM } from './express-display-settings.js';
import { EXPRESS_ACCEPTED_ORIGINAL } from './express-shop-pricing.js';
import { expressFail as fail, startExpressAcceptance, onAcceptFirstRefusal, publicExpress, declineExpress, expressEvent } from './express-orders.js';
import { PICKUP_PIN_VERSION, assertVoucherCashAllowed } from './pickup-pin.js';
import { createExpressDraft, createAskPriceOrder, checkoutBasket, checkedArtworkRequest, quotedExpressPrinters, withClientCatalog } from './order-match-routes.js';
import { notifyOrderParties, notifyOpsPaymentSubmitted } from './client-order-notifications.js';
import { privilegedAdminMemberships, queueOrderInvalidate } from './notifications.js';
import { manilaTimeLabel } from './shop-money-settings.js';
import { releaseVoucherReservations, returnUnpaidVoucher, voucherCanMove, storeWithMovedVoucher, confirmVoucher } from './vouchers.js';
import { releaseMemberPerk } from './member-perks.js';
import { chooseOnlinePayment, clearUnpaidCashChoice, clientPaymentSnapshot, staleCashRelease } from './shop-payment-method.js';
import { approvalPolicy } from './approval-proof.js';
import { distanceMetersBetween, paymentSettled } from './operational-model.js';
import { agreeToPrice, assertDiscussionOpen, discussionActive, priceDiscussion, PRICE_CHOICE_MS, recordPriceDestination, resolvePriceDiscussion, startExpressPayment } from './express-price-discussion.js';
import { supplierCanWork } from './supplier-verification.js';
import { supplierMatchBlockersFor } from './supplier-eligibility.js';
import { assertRefundWorkAllowed } from './refund-policy.js';
import { homeProfile, homePrinterStatus } from './home-printers.js';
import { assertReviewMoneyAllowed, isReviewData, sameReviewData } from './review-data.js';
import { activeOrderSql } from './order-removal.js';
import { acknowledgeReplacementRule, EXPRESS_REPLACEMENT_WINDOW_MS, expressProductionPrints, replacementCount, replacementWorkHold,
  heldReroute, replacementRefundPaid, refundedReplacementWaiting } from './express-replacement-policy.js';
import { sweepExpressReplacement } from './express-file-replacement.js';
import { EXPRESS_PAY_WINDOW_MS, EXPRESS_CLIENT_DECISION_MS, expressRoutingRules,
  expressPaymentOptions, expressQrTiming, expressCheckoutSettings, expressAnswerTime, isAcceptFirst, voucherPaysShop } from './express-checkout-rules.js';
import { knockAnswerNotice, knockShopName } from './express-knock-copy.js';

/*
 * Accept-first Express (expressOrder.acceptFlow 2). The client sends, the shop has
 * the configured window, and the client pays only after it accepts. Each attempt
 * is its own order because order lines and prices are immutable once committed; attempts
 * share expressOrder.requestId and link previousOrderId / reroute.nextOrderId.
 * A refused attempt is cancelled without charge and the next shop is asked in the
 * client's own sort order: same or lower price moves automatically, anything
 * higher waits for the client. The request snapshots how many shops are asked per round.
 */
const ZONES = ['A', 'B', 'C'];
const RETRY_EVERY_MS = 30_000;
const iso = ms => new Date(ms).toISOString();

export function beginAcceptFirst(store, order, { at, createId, agreement = null }) {
  const e = order.expressOrder;
  e.requestId ||= order.id;
  e.attempt ||= 1;
  const rules = expressCheckoutSettings(store.settings);
  e.routing.shopsPerRound ??= rules.shopsPerRound;
  e.routing.keepTryingNearbyMinutes ??= rules.keepTryingNearbyMinutes;
  e.answerTime = expressAnswerTime(store, order.supplierId, at);
  e.routing.triedSupplierIds = [...new Set([...(e.routing.triedSupplierIds || []), order.supplierId])];
  // Uploads are checked automatically at upload and checkout; nobody reviews Express files by hand.
  order.fileCheck = { status: 'passed', requestedAt: at, reviewedAt: at, reviewedBy: null, reason: null, checklist: null, automatic: true };
  order.state = 'supplier_assigned';
  startExpressAcceptance(order, agreement?.fixed ? agreement.createdAt : at, store.settings);
  // Files are cleared automatically, so the job is ready for the shop the moment it accepts.
  for (const job of store.orderJobs || []) if (job.orderId === order.id) { job.state = 'approved_for_production'; job.updatedAt = at; }
  // Category deals arrive already accepted. The acceptance event below
  // checkout sends the update, without inviting a second shop decision.
  if (agreement) {
    e.agreementSource = agreement.bigOrder ? 'admin_big_order' : 'order_flow';
    return;
  }
  if (e.askPrice) {
    e.priceDiscussion = { status: 'awaiting_prices', source: 'ask_price', supplierId: order.supplierId,
      startedAt: at, deadlineAt: order.shopAcceptance.deadlineAt, listedPrintingMinor: 0, product: e.product };
    audit(store, order, 'ask_price_sent', { at, id: createId, actorId: order.clientId, detail: { productCode: e.product.code } });
  }
  order.timeline.push({ at, state: 'supplier_assigned', by: 'system', note: `Sent to the shop. It has ${order.shopAcceptance.windowSeconds} seconds to accept; the client pays after it accepts.` });
  notifyOrderParties(store, order, { createId, at });
  queueOrderInvalidate(store, order, ['orders', 'jobs', 'notifications']);
}

/** Refuse a send that could never be paid for, before any shop is asked. */
export function assertAcceptFirstPayable(store, order, client, at) {
  if (order.payments?.initial && paymentSettled(order.payments.initial)) return;
  const options = expressPaymentOptions(store, order, client, at);
  if (!options.methods.some(row => row.available)) {
    const qrOpensAt = options.methods.some(m => m.method === 'qr_ph' && m.reason === 'manual_review_closed')
      ? expressQrTiming(store.settings, options.amountMinor, at).qrOpensAt : null;
    fail(409, 'express_payment_unavailable', undefined, qrOpensAt ? { qrOpensAt } : undefined);
  }
}

const clientOf = (store, order) => {
  const user = (store.users || []).find(row => row.id === order.clientId);
  // Every successor snapshots its client at checkout. A review request may only create review attempts.
  if (!user) return null;
  if (!isReviewData(user)) {
    const requestId = order.expressOrder?.requestId;
    const origin = requestId && requestId !== order.id ? store.orders.find(attempt => attempt.id === requestId) : order;
    if (isReviewData(order) || isReviewData(origin)) return null;
  }
  return { ...user, role: 'client' };
};
const agreed = order => ({
  printingFeeMinor: order.expressOrder.fileReplacementRefund?.printingFeeMinor
    ?? order.supplierSubtotalMinor + (order.grossServiceFeeMinor ?? order.serviceFeeMinor),
  deliveryFeeMinor: order.deliveryFeeMinor || 0,
});
function notifyClient(store, order, type, title, body, { at, id }) {
  for (const recipient of [{ userId: order.clientId, role: 'client' }, ...privilegedAdminMemberships(store)]) {
    (store.notifications ||= []).push({ id: id('ntf'), at, userId: recipient.userId, appRole: recipient.role, type, orderId: order.id, title, body, read: false });
  }
  queueOrderInvalidate(store, order, ['orders', 'notifications']);
}
function audit(store, order, action, { at, id, actorId = null, detail = {} }) {
  (store.auditLog ||= []).push({ id: id('aud'), at, actorId, actorRole: actorId ? 'client' : 'system', action: `express.${action}`,
    entityType: 'order', entityId: order.id, orderId: order.id, detail: { requestId: order.expressOrder.requestId, ...detail } });
}

export function draftBody(order) {
  const e = order.expressOrder, r = e.routing ?? {};
  return {
    acceptFirst: true, fulfillmentMode: order.fulfillmentMode, location: { lat: e.location.lat, lng: e.location.lng },
    [PAPER_PREVIEW]: e.paperPreview === true,
    [EXPRESS_DELIVERY_MINIMUM]: e.deliveryMinimumMinor ?? 0,
    ...(order.fulfillmentMode === 'delivery' ? { dropoff: { lat: order.dropoff.lat, lng: order.dropoff.lng, label: order.dropoff.label } } : {}),
    productType: r.productType ?? e.product?.type ?? e.printSettings[0]?.productType, sort: r.sort, shopsOnly: r.shopsOnly === true, verifiedOnly: r.verifiedOnly === true,
    files: expressProductionPrints(order).map(print => ({ fileId: print.sourceFileId || print.fileId, copies: print.copies, colour: print.colour, paper: print.paper, sides: print.sides,
      ...(e.paperPreview && print.paperStock ? { paperStock: print.paperStock } : {}),
      // The shop receives a prepared PDF; re-price from its private original so
      // selected pages and layout are applied exactly once at every attempt.
      ...(print.printVersion === 2 ? { printVersion:2, previewKey:print.analysisKey, [EXPRESS_ACCEPTED_ORIGINAL]:print.renderStatus==='fallback', colourMode:print.colourMode, colourPages:print.colourPages,
        orientation:print.orientation, planType:print.planType } : {}),
      layout: print.layout, note: print.note || undefined, acceptedWarnings: print.acceptedWarnings || [], pageRange: print.pages?.range ?? null })),
  };
}

const sorters = {
  readyAt: (a, b) => Date.parse(a.readyAt || '9999-01-01') - Date.parse(b.readyAt || '9999-01-01'),
  rating: (a, b) => (b.rating?.average || 0) - (a.rating?.average || 0),
  jobs: (a, b) => (a.jobsAhead ?? 0) - (b.jobsAhead ?? 0),
  total: (a, b) => Number(a.cheapestEligible===false)-Number(b.cheapestEligible===false) || clientTotal(a) - clientTotal(b),
};
const SORT_BY = { fastest: 'readyAt', ready_soonest: 'readyAt', top_rated: 'rating', fewest_jobs: 'jobs', lowest_price: 'total', cheapest: 'total' };
const clientTotal = row => row.quote.printingMinor + row.quote.gridgoFeeMinor + (row.quote.deliveryFeeMinor || 0);

/** Each print's design links, in print order (docs/EXPRESS_API.md#design-links). */
function orderDesignLinks(store, order) {
  return (store.orderLineItems || []).filter(line => line.orderId === order.id)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0)).map(line => line.artworkLinks || []);
}
/** Printers able to take this exact request now, in the client's own list order. */
function rerouteDraft(order) {
  const draft = draftBody(order);
  const e = order.expressOrder;
  const refused = e.fileReplacementRefund?.replacementId ?? e.fileReplacementChoiceId;
  const row = e.fileReplacements?.find(row => row.id === refused);
  if (row?.requestFile) {
    // Older priced preview replacements kept stock only on the print.
    const stock = row.requestFile.paperStock ?? row.print?.paperStock;
    draft.files[row.index] = e.paperPreview && stock ? { ...row.requestFile, paperStock: stock } : row.requestFile;
  }
  return draft;
}
const waitingForReroute = order => (order.state === 'supplier_assigned' && heldReroute(order)) || refundedReplacementWaiting(order);

function quotedCandidates(store, order, at, { forMap = false, hidden } = {}) {
  const client = clientOf(store, order);
  if (!client || (order.expressOrder.paperPreview && !sameReviewData(order, client))) return [];
  const draft = rerouteDraft(order);
  // Quoted with the voucher that moves with the order, so the offered price is the one the move charges.
  const quotes = withClientCatalog(store, client, () => quotedExpressPrinters(storeWithMovedVoucher(store, order, at),
    client, { ...draft, sort: 'all_davao' }, at, { forMap, decision: order.bigOrderDecision }));
  if (hidden && quotes.paperHidden) hidden.push(...quotes.paperHidden);
  const rows = quotes.shops
    .filter(row => row.selectable && row.quote?.status === 'priced' && Number.isSafeInteger(row.quote.printingMinor));
  const { sort, nearestByDistance } = order.expressOrder.routing;
  if (sort === 'nearest' && nearestByDistance) return rows.sort(expressPrinterOrder(store, draft.dropoff ?? draft.location, sort));
  const by = sorters[SORT_BY[sort]];
  return rows.sort((a, b) => nearestTopShopOrder(sort,a,b) || (by ? by(a, b) : 0) || (a.distanceMeters ?? Infinity) - (b.distanceMeters ?? Infinity) || a.supplierId.localeCompare(b.supplierId));
}
function candidateView(row, order) {
  return { ...(row.priceSource ? {priceSource:row.priceSource, cheapestEligible:row.cheapestEligible, canDiscussPrice:row.canDiscussPrice} : {}),
    supplierId: row.supplierId, name: row.name, printerType: row.printerType, verified: row.verified === true,
    distanceMeters: row.distanceMeters, zone: row.zone?.code ?? null, readyAt: row.readyAt ?? null,
    printingMinor: row.quote.printingMinor, gridgoFeeMinor: row.quote.gridgoFeeMinor, deliveryFeeMinor: row.quote.deliveryFeeMinor || 0,
    totalMinor: row.quote.totalMinor, previousTotalMinor: order.totalMinor };
}
function inScope(row, routing) {
  const nearby = ZONES.indexOf(routing.nearbyZone || 'A');
  const zone = ZONES.indexOf(row.zone?.code);
  return routing.scope === 'away' ? zone > nearby : zone >= 0 && zone <= nearby;
}
function withinAgreedPrice(row, order) {
  const was = agreed(order), allowance = Math.max(was.deliveryFeeMinor, order.expressOrder.routing.deliveryAllowanceMinor || 0);
  return row.quote.printingMinor + row.quote.gridgoFeeMinor <= was.printingFeeMinor && (row.quote.deliveryFeeMinor || 0) <= allowance;
}

function hold(store, order, status, ctx, extra = {}) {
  const e = order.expressOrder;
  e.reroute = { status, at: ctx.at, expiresAt: iso(Date.parse(ctx.at) + EXPRESS_CLIENT_DECISION_MS), ...extra };
  order.updatedAt = ctx.at;
  audit(store, order, `reroute_${status}`, { ...ctx, detail: { candidate: extra.candidate?.supplierId ?? null } });
  const copy = status === 'price_check'
    ? ['express_reroute_price_check', 'A shop is ready for your print at a different price', 'Choose whether to send it there. Nothing was charged.']
    : status === 'retrying' ? null
      : status === 'discussion_map' ? null
        : ['express_reroute_exhausted', 'No shop took your print yet', 'Choose what to do next. Nothing was charged.'];
  if (copy) notifyClient(store, order, ...copy, ctx);
  else queueOrderInvalidate(store, order, ['orders']);
}

/** Close this attempt and its jobs while retaining confirmed payment history. */
export function closeAttempt(store, order, { at, id }, { reason, by = null, reroute }) {
  const e = order.expressOrder;
  // The voucher returns to the client without forfeit; the member perk returns on save.
  releaseVoucherReservations(store, { id, at }, row => row.data?.orderIds?.includes(order.id));
  order.state = 'cancelled'; order.cancelledAt = at; order.cancelledBy = by; order.cancellationReason = reason;
  if (reroute) e.reroute = reroute;
  e.refundRequired = !replacementRefundPaid(order) && Object.values(order.payments || {}).some(p => p.status === 'confirmed');
  for (const job of store.orderJobs || []) if (job.orderId === order.id) { job.state = 'cancelled'; job.updatedAt = at; }
  order.timeline.push({ at, state: 'cancelled', by: by || 'system', note: reason });
  order.updatedAt = at;
  queueOrderInvalidate(store, order, ['orders', 'jobs']);
}

// Express attempts contain one product family. A changed unpaid job uses
// the limit in the original send, even if the policy or enrollment changed.
export function replacementDecision(store, order, index, file, at) {
  const saved = order.bigOrderDecision;
  if (!saved || saved.isBigOrder) return saved;
  const [product] = saved.products;
  if (!product) return saved;
  const source = store.files.find(f => f.fileId === file.fileId && f.ownerId === order.clientId);
  if (source?.state !== 'ready' || source.purpose !== 'artwork' || !source.objectKey || source.savedFileDeletionRequestedAt)
    fail(409, 'file_not_ready');
  const pages = documentPagesFor(store, { pricingUnit: 'per_page' }, { artworkFileId: source.fileId }, file.pageRange, { required: true });
  if (!Number.isSafeInteger(file.copies) || file.copies < 1 || !Number.isSafeInteger(pages.printed * file.copies))
    fail(400, 'invalid_quantity');
  const newUnits = pages.printed * file.copies;
  const prints = expressProductionPrints(order);
  if (newUnits === prints[index].pages.printed * prints[index].copies) return saved;
  const service = { id: product.serviceId, name: product.serviceName, version: product.version,
    subcategoryCode: product.subcategoryCode, express: product.express,
    bigOrderLimit: { quantity: product.limitQuantity, unit: product.limitUnit } };
  return directOrderDecision({ services: [service] }, prints.map((print, i) => ({
    serviceId: service.id, quantity: i === index ? newUnits : print.pages.printed * print.copies,
  })), at);
}

/** Cancel-and-replace on a probe first, so a failed move never loses the shop's refusal. */
function moveTo(store, order, supplierId, ctx, options) {
  let probe = null;
  try { probe = structuredClone(store); } catch { probe = null; }
  if (probe) performMove(probe, probe.orders.find(row => row.id === order.id), supplierId, ctx, options);
  else if (options.maximumTotalMinor != null) fail(409, 'express_shop_unavailable');
  return performMove(store, order, supplierId, ctx, options);
}
function performMove(store, order, supplierId, ctx, { consent, newRound, approval, expectedTotalMinor, deliveryAllowanceMinor, maximumTotalMinor, askPrice, replacement }) {
  const { at, id } = ctx, e = order.expressOrder, client = clientOf(store, order);
  if (!client || (e.paperPreview && !sameReviewData(order, client))) fail(409, 'express_client_unavailable');
  const changedFile = replacement || (e.fileReplacementChoiceId && !replacementRefundPaid(order)
    && e.fileReplacements.find(row => row.id === e.fileReplacementChoiceId));
  const decision = changedFile ? replacementDecision(store, order, changedFile.index, changedFile.file ?? changedFile.requestFile, at)
    : order.bigOrderDecision;
  // Only an order placed under a saved big decision keeps its queue entry.
  // Every other order is checked again against the live limits at checkout.
  const bigOrder = order.bigOrderDecision?.isBigOrder && decision?.isBigOrder ? order.bigOrder : null;
  const oldCart = (store.carts || []).find(cart => cart.checkedOutOrderId === order.id);
  // The next order reserves the voucher again, so only that order holds it.
  returnUnpaidVoucher(store, order, { id, at, clientCaused: false, reason: 'Sent to another printer. Nothing was charged.' });
  if (order.memberPerk) releaseMemberPerk(store, { memberPerk: structuredClone(order.memberPerk) }, 'express_moved', { id, at });
  const input = rerouteDraft(order);
  if (replacement) input.files[replacement.index] = replacement.file;
  // Design links checked at the client's send go with the files to the next shop.
  const links = orderDesignLinks(store, order);
  input.files = input.files.map((file, index) => links[index]?.length ? { ...file, artworkLinks: structuredClone(links[index]) } : file);
  const next = withClientCatalog(store, client, () => {
    if (askPrice) {
      const request = createAskPriceOrder(store, client, { ...input, supplierId, looksRight: true, approval,
        ...(e.handoverVersion === PICKUP_PIN_VERSION ? { expressPickupPin: 'on_my_way' } : {}) }, id, at, { method: 'POST', headers: {} }, { decision, bigOrder });
      return store.orders.find(row => row.id === request.body.order.id);
    }
    const draft = createExpressDraft(store, client, { ...input, supplierId }, id, at, null, null, { designLinks: 'draft' }).body;
    const cart = store.carts.find(row => row.id === draft.cartId);
    const choice = oldCart && (store.voucherCartChoices || []).find(row => row.id === oldCart.id);
    if (choice) store.voucherCartChoices.push({ ...structuredClone(choice), id: cart.id });
    // Keep the client's hand-over choice: an "I'm on my way" PIN order stays one (src/pickup-pin.js).
    const pin = e.handoverVersion === PICKUP_PIN_VERSION ? { expressPickupPin: 'on_my_way' } : {};
    const result = checkoutBasket(store, client, cart, { looksRight: true, expressConfirmation: draft.confirmation, ...pin, ...(approval ? { approval } : {}) }, id, at,
      checkedArtworkRequest((store.cartLines || []).filter(row => row.cartId === cart.id)), { approvalByEditCount: true, decision, bigOrder });
    return store.orders.find(row => row.id === result.order.id);
  });
  const paidReplacement = replacementRefundPaid(order);
  const afterDiscussion = ['disagreed', 'timed_out'].includes(priceDiscussion(order)?.status) || e.askPrice || e.fileReplacementResend
    || paidReplacement || e.fileReplacementChoiceId;
  if (afterDiscussion && next.payments.initial.status !== 'not_submitted') fail(409, 'express_payment_not_due');
  if ((expectedTotalMinor != null && next.totalMinor !== expectedTotalMinor)
    || (maximumTotalMinor != null && next.totalMinor > maximumTotalMinor)) {
    fail(409, 'express_price_changed');
  }
  const n = next.expressOrder;
  n.requestId = e.requestId || order.id; n.attempt = (e.attempt || 1) + 1; n.previousOrderId = order.id;
  n.routing = { ...structuredClone(e.routing), triedSupplierIds: [...new Set([...(e.routing.triedSupplierIds || []), supplierId])],
    roundAsked: newRound ? 1 : (e.routing.roundAsked ?? 1) + 1, round: (e.routing.round || 1) + (newRound ? 1 : 0),
    ...(deliveryAllowanceMinor != null ? { deliveryAllowanceMinor } : {}) };
  if (replacement) {
    const deadlineAt = iso(Date.parse(at) + EXPRESS_REPLACEMENT_WINDOW_MS);
    Object.assign(next.shopAcceptance, { deadlineAt, windowSeconds: EXPRESS_REPLACEMENT_WINDOW_MS / 1000 });
    if (n.priceDiscussion?.status === 'awaiting_prices') n.priceDiscussion.deadlineAt = deadlineAt;
    n.routing.roundAsked = e.routing.roundAsked ?? 1;
    n.previousReplacementCount = replacementCount(order) + 1;
    n.fileReplacementResend = true;
    if (e.fileReplacementAcknowledgedAt) n.fileReplacementAcknowledgedAt = e.fileReplacementAcknowledgedAt;
    if (discussionActive(order) || priceDiscussion(order)?.status === 'awaiting_prices') {
      resolvePriceDiscussion(store, order, 'cancelled', ctx);
    }
    order.shopAcceptance.status = 'withdrawn';
    closeAttempt(store, order, ctx, { reason: 'The client sent a replacement file.',
      reroute: { status: 'moved', at, nextOrderId: next.id, consent } });
    return next;
  }
  if (replacementCount(order)) n.previousReplacementCount = replacementCount(order);
  if (paidReplacement && e.fileReplacementAcknowledgedAt) n.fileReplacementAcknowledgedAt = e.fileReplacementAcknowledgedAt;
  closeAttempt(store, order, ctx, { reason: paidReplacement ? 'Sent the replacement file to another printer after refund.' : 'Sent to another printer. Nothing was charged.',
    reroute: { status: 'moved', at, nextOrderId: next.id, consent } });
  audit(store, order, 'rerouted', { ...ctx, detail: { from: order.supplierId, to: supplierId, nextOrderId: next.id, consent } });
  notifyClient(store, next, 'express_rerouted', 'Asking another shop',
    `Shop ${n.routing.roundAsked} of ${expressRoutingRules(next).shopsPerRound} is checking your print.`, ctx);
  if (afterDiscussion && !paidReplacement && priceDiscussion(order)) recordPriceDestination(store, order, ctx, 'another_shop');
  return next;
}

export function resendExpressReplacement(store, order, replacement, ctx) {
  return moveTo(store, order, order.supplierId, ctx, { consent: 'client', replacement, approval: replacement.approval,
    askPrice: order.expressOrder.askPrice === true });
}

function setNearbyZone(order, rows) {
  const { routing, printerZone } = order.expressOrder;
  routing.nearbyZone ||= rows.find(row => row.supplierId === order.supplierId)?.zone?.code
    || ({ nearby: 'A', away: 'B', long_distance: 'C' })[printerZone?.key] || 'A';
}

/** Ask the next shop, hold for the client, or offer the end-of-round options. */
function advance(store, order, ctx) {
  const e = order.expressOrder, r = e.routing;
  if (Object.values(order.payments || {}).some(p => p.status === 'confirmed')) {
    // A voucher-covered attempt already settled: keep the legacy outcome (refund, choose again).
    e.repickRequired = true;
    closeAttempt(store, order, ctx, { reason: 'No Express shop accepted the order.' });
    return null;
  }
  const rows = quotedCandidates(store, order, ctx.at);
  setNearbyZone(order, rows);
  const fresh = rows.filter(row => !(r.triedSupplierIds || []).includes(row.supplierId));
  const awayPreview = () => {
    const away = fresh.filter(item => inScope(item, { ...r, scope: 'away' })), row = away[0];
    return { deliveryFeeMinor: row ? row.quote.deliveryFeeMinor || 0 : null, available: away.length > 0, shopCount: away.length };
  };
  if ((r.roundAsked ?? 1) >= expressRoutingRules(order).shopsPerRound) { hold(store, order, 'exhausted', ctx, { searchAway: awayPreview() }); return null; }
  for (const row of fresh.filter(item => inScope(item, r))) {
    // Without its voucher the next order would cost the client more, so they choose first.
    if (!withinAgreedPrice(row, order) || approvalPolicy(store.settings).required || (order.voucher && !voucherCanMove(store, order, ctx.at))) {
      hold(store, order, 'price_check', ctx, { candidate: candidateView(row, order), approvalRequired: approvalPolicy(store.settings).required });
      return null;
    }
    try { return moveTo(store, order, row.supplierId, ctx, { consent: 'automatic' }); }
    catch (error) { if (!error.status) throw error; r.triedSupplierIds = [...(r.triedSupplierIds || []), row.supplierId]; }
  }
  if (e.reroute?.status === 'retrying') return null;
  hold(store, order, 'exhausted', ctx, { searchAway: awayPreview() });
  return null;
}

function priceMap(store, order, ctx) {
  hold(store, order, 'discussion_map', ctx);
  if (!replacementRefundPaid(order) && priceDiscussion(order)) recordPriceDestination(store, order, ctx, 'map');
  else notifyClient(store, order, 'express_price_find_shop', 'Choose another printer',
    replacementRefundPaid(order) ? 'The refund is recorded. Open the Express map to choose another printer.' : 'Open the Express map. Nothing was charged.', ctx);
  return order;
}

function endPriceDiscussion(store, order, status, ctx) {
  resolvePriceDiscussion(store, order, status, ctx);
  order.shopAcceptance.status = 'withdrawn';
  const discussion = priceDiscussion(order);
  return openDisagreeChoices(store, order, ctx, discussion.product.requiresManualSelection,
    status === 'timed_out' ? discussion.deadlineAt : ctx.at, discussion);
}

function openDisagreeChoices(store, order, ctx, manualSelection, endsAt, discussion = null) {
  const e = order.expressOrder;
  if (manualSelection || (e.routing.roundAsked ?? 1) >= expressRoutingRules(order).shopsPerRound) return priceMap(store, order, ctx);
  const expiresAt = iso(Date.parse(endsAt) + PRICE_CHOICE_MS);
  if (discussion) discussion.choiceDeadlineAt = expiresAt;
  e.reroute = { status: 'discussion_choice', at: ctx.at, expiresAt };
  if (!discussion) notifyClient(store, order, 'express_reroute_price_check', 'The shop could not take the new file',
    replacementRefundPaid(order) ? 'The refund is recorded. Choose whether to try another printer at the same price.'
      : 'Choose whether to try another printer at the same price. Nothing was charged.', ctx);
  return order;
}

export function openRefundedReplacementChoices(store, order, ctx) {
  const refund = order.expressOrder.fileReplacementRefund;
  const row = order.expressOrder.fileReplacements.find(row => row.id === refund.replacementId);
  refund.status = 'paid';
  refund.paidAt = ctx.at;
  order.expressOrder.refundRequired = false;
  return openDisagreeChoices(store, order, ctx, row.product.requiresManualSelection || order.expressOrder.product?.requiresManualSelection, ctx.at);
}

export function openUnpricedReplacementChoices(store, order, row, ctx) {
  if (discussionActive(order)) resolvePriceDiscussion(store, order, 'cancelled', ctx);
  order.shopAcceptance.status = 'withdrawn';
  if (order.state === 'awaiting_initial_payment') {
    order.state = 'supplier_assigned';
    delete order.expressOrder.payBy;
    delete order.expressOrder.paymentOptions;
    order.timeline.push({ at: ctx.at, state: order.state, by: ctx.actor.id,
      note: 'Payment window closed because the shop has no price for the replacement file.' });
  }
  order.expressOrder.fileReplacementChoiceId = row.id;
  return openDisagreeChoices(store, order, ctx, row.product.requiresManualSelection || order.expressOrder.product?.requiresManualSelection, ctx.at);
}

export function refuseAskPrice(store, order, status, ctx) {
  if (status !== 'pending_review' && !ctx.pricesUnpublished) notifyAskPriceMissed(store, order, ctx);
  return endPriceDiscussion(store, order, status, ctx);
}

function advancePriceDiscussion(store, order, ctx, consent) {
  if (order.expressOrder.askPrice) return priceMap(store, order, ctx);
  const routing = order.expressOrder.routing;
  if ((routing.roundAsked ?? 1) >= expressRoutingRules(order).shopsPerRound || approvalPolicy(store.settings).required) {
    return priceMap(store, order, ctx);
  }

  const attempted = new Set(routing.triedSupplierIds || [order.supplierId]);
  const location = order.fulfillmentMode === 'delivery' ? order.dropoff : order.expressOrder.location;
  const distances = new Map((store.supplierProfiles || []).map(profile =>
    [profile.userId, profile.shop ? distanceMetersBetween(location, profile.shop) : Infinity]));
  const candidates = quotedCandidates(store, order, ctx.at);
  setNearbyZone(order, candidates);
  const rows = candidates.filter(row => !attempted.has(row.supplierId) && inScope(row, routing) && withinAgreedPrice(row, order))
    .sort((a, b) => distances.get(a.supplierId) - distances.get(b.supplierId) || a.supplierId.localeCompare(b.supplierId));
  for (const row of rows) {
    try {
      return moveTo(store, order, row.supplierId, ctx, { consent, maximumTotalMinor: order.expressOrder.fileReplacementRefund?.comparisonTotalMinor ?? order.totalMinor });
    } catch (error) {
      if (!error.status) throw error;
    }
  }
  return priceMap(store, order, ctx);
}

function refusal(store, order, { at, id, kind, actorId }) {
  if (order.expressOrder.askPrice) return refuseAskPrice(store, order, kind, { at, id,
    actor: actorId ? { id: actorId, role: 'supplier' } : null });
  // The timeout transition already applied the missed-offer availability policy.
  audit(store, order, kind, { at, id, actorId, detail: { supplierId: order.supplierId } });
  // CEO Q2 A / Q8 / Q11: a knock order is for this shop only (no reroute). A refusal or
  // miss closes the request without charge and tells the client using the approved words.
  if (order.expressOrder.knock) {
    const profile = (store.supplierProfiles || []).find(p => p.userId === order.supplierId);
    const shopName = knockShopName(profile);
    const knockStatus = kind === 'timed_out' ? 'missed' : 'declined';
    const notice = knockAnswerNotice({ status: knockStatus, shopName });
    order.expressOrder.repickRequired = true;
    closeAttempt(store, order, { at, id }, {
      reason: notice.body || notice.title,
      reroute: { status: 'closed', at, reason: kind === 'timed_out' ? 'knock_missed' : 'knock_declined' },
    });
    // Reopen the client's original Express draft so "Try another shop" works immediately.
    const sourceCart = order.expressOrder.knock.sourceCartId
      && (store.carts || []).find(cart => cart.id === order.expressOrder.knock.sourceCartId
        && cart.clientId === order.clientId && cart.orderType === 'express');
    if (sourceCart && sourceCart.state === 'discarded'
      && (store.cartLines || []).some(line => line.cartId === sourceCart.id)) {
      sourceCart.state = 'draft';
      sourceCart.updatedAt = at;
      sourceCart.version = (sourceCart.version || 1) + 1;
    }
    for (const recipient of [{ userId: order.clientId, role: 'client' }, ...privilegedAdminMemberships(store)]) {
      (store.notifications ||= []).push({
        id: id('ntf'), at, userId: recipient.userId, appRole: recipient.role,
        type: recipient.role === 'client' ? notice.type : 'ops_express_knock_closed',
        orderId: order.id, knockId: order.expressOrder.knock.id, knockStatus,
        title: recipient.role === 'client' ? notice.title : (kind === 'timed_out' ? 'Knock order missed' : 'Knock order declined'),
        body: recipient.role === 'client' ? notice.body : 'The closed shop did not accept the knock order. Nothing was charged.',
        occurrenceKey: `express-knock-order-${knockStatus}:${order.id}:${recipient.userId}:${recipient.role}`,
        read: false,
      });
    }
    queueOrderInvalidate(store, order, ['orders', 'notifications']);
    return null;
  }
  if (order.expressOrder.fileReplacementResend) {
    return openDisagreeChoices(store, order, { at, id }, order.expressOrder.product.requiresManualSelection,
      kind === 'timed_out' ? order.shopAcceptance.deadlineAt : at);
  }
  order.expressOrder.reroute = { status: 'searching', at };
  advance(store, order, { at, id });
}
onAcceptFirstRefusal(refusal);

const heldOrder = (store, user, orderId, action) => {
  const order = (store.orders || []).find(row => row.id === orderId);
  if (!order || !(isAcceptFirst(order) || (order.expressOrder?.fileReplacementRefund
    && ['reroute', 'reroute/shops', 'cancel'].includes(action)))) fail(404, 'order_not_found');
  if (user?.role !== 'client' || order.clientId !== user.id) fail(403, 'forbidden');
  return order;
};

/** Client answers: accept a pricier shop, pick one, widen, keep trying or cancel. */
function rerouteAction(store, user, order, body, ctx) {
  const e = order.expressOrder, r = e.routing, status = e.reroute?.status;
  if (e.fileReplacementRefund?.status === 'owed') fail(409, 'express_file_replacement_refund_pending');
  if (!waitingForReroute(order)) fail(409, 'express_reroute_not_waiting');
  const action = body.action;
  if (status === 'discussion_choice') {
    if (Date.parse(ctx.at) >= Date.parse(e.reroute.expiresAt)) fail(409, 'express_price_choice_expired');
    const decision = { ...ctx, actor: user };
    if (action === 'find_shop') return priceMap(store, order, decision);
    if (action === 'same_price') return advancePriceDiscussion(store, order, decision, 'client');
    fail(400, 'invalid_express_reroute');
  }
  if (status === 'discussion_map' && (Date.parse(ctx.at) >= Date.parse(e.reroute.expiresAt) || action !== 'pick')) {
    fail(409, 'express_reroute_not_waiting');
  }
  if (action === 'accept') {
    if (status !== 'price_check') fail(409, 'express_reroute_not_waiting');
    if (!Number.isSafeInteger(body.expectedTotalMinor)) fail(400, 'express_expected_total_required');
    const supplierId = e.reroute.candidate.supplierId;
    return moveTo(store, order, supplierId, ctx, { consent: 'client', approval: body.approval, expectedTotalMinor: body.expectedTotalMinor,
      deliveryAllowanceMinor: Math.max(r.deliveryAllowanceMinor || 0, e.reroute.candidate.deliveryFeeMinor) });
  }
  if (action === 'pick') {
    if (typeof body.supplierId !== 'string') fail(400, 'invalid_express_reroute');
    if ((r.triedSupplierIds || []).includes(body.supplierId)) fail(409, 'express_shop_already_asked');
    if (body.askPrice === true && status === 'discussion_map' && body.expectedTotalMinor == null) {
      return moveTo(store, order, body.supplierId, { ...ctx, actor: user }, { consent: 'client', newRound: true, approval: body.approval, askPrice: true });
    }
    if (!Number.isSafeInteger(body.expectedTotalMinor) || body.askPrice != null) fail(400, 'invalid_express_reroute');
    const row = quotedCandidates(store, order, ctx.at, { forMap: status === 'discussion_map' })
      .find(item => item.supplierId === body.supplierId);
    if (!row) fail(409, 'express_shop_unavailable');
    return moveTo(store, order, body.supplierId, { ...ctx, actor: user }, { consent: 'client', newRound: true, approval: body.approval, expectedTotalMinor: body.expectedTotalMinor,
      deliveryAllowanceMinor: row.quote.deliveryFeeMinor || 0 });
  }
  if (action === 'search_away' || action === 'keep_trying') {
    if (status !== 'exhausted') fail(409, 'express_reroute_not_waiting');
    if (action === 'search_away') {
      if (!e.reroute.searchAway?.available) fail(409, 'express_shop_unavailable');
      // The client tapped the button that showed the away delivery fee.
      Object.assign(r, { scope: 'away', roundAsked: 0, round: (r.round || 1) + 1, deliveryAllowanceMinor: e.reroute.searchAway.deliveryFeeMinor });
    } else {
      Object.assign(r, { scope: 'nearby', roundAsked: 0, round: (r.round || 1) + 1 });
      e.reroute = { status: 'retrying', at: ctx.at, retryUntil: iso(Date.parse(ctx.at) + expressRoutingRules(order).keepTryingNearbyMinutes * 60000), nextTryAt: iso(Date.parse(ctx.at) + RETRY_EVERY_MS) };
    }
    audit(store, order, `reroute_${action}`, { ...ctx, actorId: user.id });
    return advance(store, order, ctx) || order;
  }
  fail(400, 'invalid_express_reroute');
}

function cancelRequest(store, user, order, ctx) {
  if (order.expressOrder.fileReplacementRefund?.status === 'owed') fail(409, 'express_file_replacement_refund_pending');
  if (refundedReplacementWaiting(order)) {
    order.expressOrder.reroute.status = 'cancelled';
    order.updatedAt = ctx.at;
    queueOrderInvalidate(store, order, ['orders']);
    return order;
  }
  const unpaid = order.state === 'supplier_assigned'
    || (order.state === 'awaiting_initial_payment' && order.payments?.initial?.status === 'not_submitted');
  if (!unpaid || Object.values(order.payments || {}).some(p => p.status === 'confirmed')) fail(409, 'express_cancel_unavailable');
  closeAttempt(store, order, ctx, { reason: 'The client cancelled the request. Nothing was charged.', by: user.id,
    reroute: heldReroute(order) ? { ...order.expressOrder.reroute, status: 'cancelled' } : order.expressOrder.reroute });
  audit(store, order, 'client_cancelled', { ...ctx, actorId: user.id });
  if (discussionActive(order) || priceDiscussion(order)?.status === 'awaiting_prices') resolvePriceDiscussion(store, order, 'cancelled', { ...ctx, actor: user });
  if (['pending', 'discussing'].includes(order.shopAcceptance?.status)) order.shopAcceptance.status = 'withdrawn';
  if (order.shopAcceptance?.status === 'accepted') {
    (store.notifications ||= []).push({ id: ctx.id('ntf'), at: ctx.at, userId: order.supplierId, appRole: 'supplier', type: 'express_order', orderId: order.id,
      title: 'Express request cancelled', body: 'The client cancelled before paying. Do not print it.', read: false });
  }
  return order;
}

/** The client's own ready receipt, not used on another order, attached to this one. */
function receiptProof(store, user, order, body) {
  const reference = typeof body.reference === 'string' ? body.reference.trim() : '';
  if (!reference || reference.length > 100) fail(400, 'payment_reference_required');
  const proof = (store.files || []).find(file => file.fileId === body.proofFileId && file.ownerId === user.id);
  if (!proof) fail(404, 'file_not_found');
  if (proof.purpose !== 'payment_proof') fail(400, 'payment_proof_invalid');
  if (proof.state !== 'ready') fail(409, 'file_not_ready');
  assertPaymentProofUnused(store, { orderIds: [order.id], reference, proof });
  const field = 'payment:initial:proof';
  if (!(proof.references || []).some(ref => ref.type === 'order' && ref.id === order.id && ref.field === field)) {
    proof.references = [...(proof.references || []), { type: 'order', id: order.id, field }];
  }
  return { reference, proof };
}

/**
 * A client who started paying may finish the transfer after the attempt stopped being payable
 * (Pay window expired, the client cancelled, or a new attempt replaced it). The receipt is kept
 * with the locked amount for Operations to reconcile by hand; nothing settles and nothing prints.
 */
function lateReceipt(store, user, order, body, ctx) {
  const e = order.expressOrder;
  // Only a QR receipt is reconciled: cash at pickup has nothing to reconcile, even on a replay.
  if (body.method !== 'qr_ph') fail(409, 'express_payment_not_due');
  if (e.lateReceipt) {
    // The same receipt again returns what was kept; another one waits until Operations reconciles the first.
    const reference = typeof body.reference === 'string' ? body.reference.trim().toLowerCase() : '';
    if (reference === e.lateReceipt.reference.trim().toLowerCase() && body.proofFileId === e.lateReceipt.proofFileId) return order;
    fail(409, 'express_late_receipt_pending');
  }
  if (body.expectedAmountMinor !== undefined && (!Number.isSafeInteger(body.expectedAmountMinor) || body.expectedAmountMinor < 0)) {
    fail(400, 'invalid_express_payment_amount');
  }
  const { reference, proof } = receiptProof(store, user, order, body);
  // The expiry sweep cancels the attempt, so its payment_expired event decides the reason.
  const expired = order.state !== 'cancelled' || (e.events || []).some(event => event.state === 'payment_expired');
  const reason = order.state !== 'cancelled' && e.paymentRelease?.receiptRejected ? 'order_closed'
    : expired ? 'expired' : e.reroute?.nextOrderId || e.request?.nextOrderId ? 'replaced' : 'cancelled';
  // A released receipt may have had no payment start (older clients): its installment holds the amount.
  const lockedAmountMinor = e.paymentStart?.amountMinor ?? order.payments.initial.amountMinor;
  e.lateReceipt = { at: ctx.at, reference, proofFileId: proof.fileId, lockedAmountMinor,
    expectedAmountMinor: body.expectedAmountMinor ?? null, reason, status: 'ops_review' };
  order.updatedAt = ctx.at;
  audit(store, order, 'late_payment_receipt', { ...ctx, actorId: user.id, detail: { reason, lockedAmountMinor,
    expectedAmountMinor: body.expectedAmountMinor ?? null } });
  for (const { userId, role } of privilegedAdminMemberships(store)) {
    (store.notifications ||= []).push({ id: ctx.id('ntf'), at: ctx.at, userId, appRole: role, type: 'express_late_payment_receipt', orderId: order.id,
      title: 'Check a payment receipt', body: `A client sent a receipt for PHP ${(lockedAmountMinor / 100).toFixed(2)} after the order closed. Reconcile it by hand.`, read: false });
  }
  queueOrderInvalidate(store, order, ['orders', 'notifications']);
  return order;
}

/** Released work not yet handed over: a rejected receipt may be replaced through Pay here. */
const RESUBMIT_STATES = ['payment_authorized', 'production', 'supplier_self_qc', 'ready_for_dispatch', 'awaiting_collection'];

/** After acceptance: cash at the counter, or the GRIDGO QR with a receipt. */
function pay(store, user, order, body, ctx) {
  const { at, id } = ctx, e = order.expressOrder, installment = order.payments?.initial;
  // Operations' rejection empties the installment (`not_submitted`, as for every order) and marks the release.
  const rejected = Boolean(e.paymentRelease?.receiptRejected?.at) && installment?.status === 'not_submitted'
    && installment.rejectedAt === e.paymentRelease.receiptRejected.at;
  // A new receipt is a normal installment only while the released work is still open for handover.
  const resubmit = rejected && RESUBMIT_STATES.includes(order.state) && order.shopAcceptance?.status === 'accepted';
  if (rejected && !resubmit) return lateReceipt(store, user, order, body, ctx);
  // An order moved to this shop before the move cleared it: an earlier shop's cash choice releases nothing here.
  if (order.state === 'awaiting_initial_payment') clearUnpaidCashChoice(order);
  // A started payment is never thrown away: a receipt after the attempt stopped being payable is reviewed.
  if (!resubmit && e.paymentStart && !e.paymentRelease && !e.paymentReview
    && (order.state !== 'awaiting_initial_payment' || (e.payBy && Date.parse(at) >= Date.parse(e.payBy)))) return lateReceipt(store, user, order, body, ctx);
  if (!resubmit && (order.state !== 'awaiting_initial_payment' || order.shopAcceptance?.status !== 'accepted' || installment?.status !== 'not_submitted')) fail(409, 'express_payment_not_due');
  if (!resubmit && e.payBy && Date.parse(at) >= Date.parse(e.payBy)) fail(409, 'express_payment_expired');
  // A client that read the amount before paying sends it back; older clients send nothing.
  if (body.expectedAmountMinor !== undefined && (!Number.isSafeInteger(body.expectedAmountMinor) || body.expectedAmountMinor < 0)) {
    fail(400, 'invalid_express_payment_amount');
  }
  const mismatch = body.expectedAmountMinor !== undefined && body.expectedAmountMinor !== installment.amountMinor;
  // A client too old to send the amount may still show the price from before the shop lowered it.
  const unconfirmedLowered = body.expectedAmountMinor === undefined
    && (e.priceChanges || []).some(change => change.direction === 'lowered');
  acknowledgeReplacementRule(store.settings, order, body.fileReplacementAcknowledged, at);
  const option = method => (e.paymentOptions?.methods || []).find(row => row.method === method);
  if (body.method === 'cash_at_pickup') {
    assertReviewMoneyAllowed(order);
    // A replacement for a rejected receipt is another receipt: never cash that would release the shop.
    if (order.bigOrderDecision?.isBigOrder || resubmit || e.receiptReviewRequired || voucherPaysShop(order) || option('cash_at_pickup')?.available !== true) fail(409, 'express_cash_unavailable');
    // Nothing has been handed over yet, so a stale amount is simply refused.
    if (mismatch) fail(409, 'express_price_changed');
    order.paymentMethod = 'counter_cash';
    Object.assign(installment, { method: 'cash', status: 'not_submitted', submittedAt: at });
    order.clientPayment = clientPaymentSnapshot(order);
    order.paymentStatus = 'cash_due';
    e.paymentRelease = { method: 'cash_at_pickup', kind: 'cash_at_pickup', at };
    // Choosing cash commits the order, so a reserved voucher is used now.
    confirmVoucher(store, [order], { id, at, actorId: user.id });
  } else if (body.method === 'qr_ph') {
    if (!resubmit && option('qr_ph')?.available !== true) fail(409, 'express_qr_unavailable');
    const { reference, proof } = receiptProof(store, user, order, body);
    Object.assign(installment, { method: 'qr_manual', status: 'pending_confirmation', reference, proofFileId: proof.fileId, submittedAt: at,
      confirmedAt: null, confirmedBy: null, confirmationSource: null, rejectedAt: null, rejectedBy: null, rejectionReason: null });
    // The expected amount belongs to this attempt only, never to a rejected one.
    if (mismatch) installment.expectedAmountMinor = body.expectedAmountMinor;
    else delete installment.expectedAmountMinor;
    chooseOnlinePayment(order);
    order.paymentStatus = 'initial_payment_pending';
    const rules = expressCheckoutSettings(store.settings);
    // A replacement receipt keeps handover blocked until Operations confirms it.
    if (resubmit) e.paymentRelease.receiptRejected.resubmittedAt = at;
    else if (mismatch) {
      // The transfer may already be made for another amount: never settle it silently and never
      // release the print. Operations reviews both amounts by hand.
      e.receiptReviewRequired ||= { at };
      e.paymentReview = { requestedAt: at, dueAt: iso(Date.parse(at) + rules.manualQrReviewMinutes * 60_000), reason: 'amount_mismatch',
        expectedAmountMinor: body.expectedAmountMinor, payableAmountMinor: installment.amountMinor };
      order.state = 'initial_payment_review';
    } else if (unconfirmedLowered) {
      // The receipt says nothing about which price the client saw: it may be the old, higher one.
      // Operations checks the transfer by hand, whatever the instant limit is.
      e.receiptReviewRequired ||= { at };
      e.paymentReview = { requestedAt: at, dueAt: iso(Date.parse(at) + rules.manualQrReviewMinutes * 60_000), reason: 'lowered_price_unconfirmed',
        expectedAmountMinor: null, payableAmountMinor: installment.amountMinor };
      order.state = 'initial_payment_review';
    } else if (!e.receiptReviewRequired && (rules.paymentConfirmation === 'gateway' || installment.amountMinor <= rules.manualQrInstantMaxMinor)) {
      e.paymentRelease = { method: 'qr_ph', kind: 'receipt_under_limit', at };
    } else {
      // GRIDGO checks receipts above the limit by hand; the shop's slot is held meanwhile.
      // Once checked, every replacement is checked too, whatever the limit is when it is sent.
      e.receiptReviewRequired ||= { at };
      e.paymentReview = { requestedAt: at, dueAt: iso(Date.parse(at) + rules.manualQrReviewMinutes * 60_000) };
      order.state = 'initial_payment_review';
    }
    notifyOpsPaymentSubmitted(store, order, { createId: id, at });
  } else fail(400, 'invalid_express_payment_method');
  if (e.paymentRelease && !resubmit) order.state = 'payment_authorized';
  order.updatedAt = at;
  order.timeline.push({ at, state: order.state, by: user.id, note: body.method === 'cash_at_pickup' ? 'Client will pay cash at pickup.' : 'Client sent a QR payment receipt.' });
  audit(store, order, 'payment_chosen', { ...ctx, actorId: user.id, detail: { method: body.method } });
  (store.notifications ||= []).push({ id: id('ntf'), at, userId: order.supplierId, appRole: 'supplier', type: 'express_order', orderId: order.id,
    ...(resubmit ? { title: 'New payment receipt', body: 'GRIDGO is checking the client\'s new receipt. Keep the order until it is confirmed; handover waits.' }
      : { title: e.paymentRelease ? 'Start printing' : 'GRIDGO is checking the payment', body: e.paymentRelease?.method === 'cash_at_pickup'
        ? 'The client pays cash at pickup.' : e.paymentRelease ? 'The client sent the payment.' : 'Hold the slot; GRIDGO confirms within minutes.' }), read: false });
  queueOrderInvalidate(store, order, ['orders', 'jobs', 'notifications']);
  return order;
}

export function commitExpressAcceptance(store, order, { at, id, actorId, actorRole = 'supplier', acceptedAt = at }) {
  assertPaperAcceptance(store,order,at);
  order.shopAcceptance.status = 'accepted';
  order.shopAcceptance.acceptedAt = acceptedAt;
  order.shopAcceptance.acceptedBy = actorId;
  const awaitsPayment = order.expressOrder.paymentTiming === 'after_acceptance' && !paymentSettled(order.payments?.initial);
  if (awaitsPayment && !isAcceptFirst(order)) order.expressOrder.payBy = iso(Date.parse(at) + EXPRESS_PAY_WINDOW_MS);
  order.state = awaitsPayment ? 'awaiting_initial_payment' : 'payment_authorized';
  order.timeline.push({ at, state: order.state, by: actorId,
    note: actorRole === 'client' ? 'Client agreed to the Express price.' : 'Shop accepted Express order.' });
  acceptFirstAccepted(store, order, at);
  expressEvent(store, order, 'accepted', { at, id, actorId, actorRole });
}

/** Called by the shop's accept: open the five-minute payment window with its choices. */
export function acceptFirstAccepted(store, order, at) {
  if (!isAcceptFirst(order) || paymentSettled(order.payments?.initial)) return;
  clearUnpaidCashChoice(order);
  order.expressOrder.payBy = iso(Date.parse(at) + EXPRESS_PAY_WINDOW_MS);
  order.expressOrder.paymentOptions = expressPaymentOptions(store, order, clientOf(store, order), at);
  if (order.expressOrder.reroute) order.expressOrder.reroute = { ...order.expressOrder.reroute, status: 'accepted', at };
}

/**
 * Operations rejected an accept-first receipt that never released the shop (checked by hand):
 * the order is back to awaiting payment, so the client gets a fresh Pay window to send a new one,
 * and the shop holding the slot is told until when. Returns the new deadline, or null.
 */
export function reopenExpressPayWindow(store, order, { at, id }) {
  const e = order.expressOrder;
  if (!isAcceptFirst(order) || e.paymentTiming !== 'after_acceptance' || !e.payBy || e.paymentRelease) return null;
  e.payBy = iso(Date.parse(at) + EXPRESS_PAY_WINDOW_MS);
  // The rejected receipt was checked by hand, so its replacement is too, even for a review stored
  // before receiptReviewRequired existed: keep that requirement before the review is cleared.
  e.receiptReviewRequired ||= { at: e.paymentReview?.requestedAt ?? at };
  delete e.paymentReview;
  if (e.paymentOptions) {
    // The retry is QR only and checked by hand: advertise exactly what Pay takes, with the new deadline.
    const rules = expressCheckoutSettings(store.settings);
    const methods = (e.paymentOptions.methods || []).map(row => row.method === 'cash_at_pickup'
      ? { ...row, available: false, reason: 'receipt_review_required' }
      : row.method === 'qr_ph' ? { ...row, shopStartsOnReceipt: false, reviewMinutes: row.reviewMinutes ?? rules.manualQrReviewMinutes } : row);
    e.paymentOptions = { ...e.paymentOptions, payBy: e.payBy, methods, defaultMethod: methods.find(row => row.available)?.method ?? null };
  }
  // A started payment keeps its amount lock; its deadline follows the reopened window.
  if (e.paymentStart) e.paymentStart = { ...e.paymentStart, expiresAt: e.payBy };
  (store.notifications ||= []).push({ id: id('ntf'), at, userId: order.supplierId, appRole: 'supplier', type: 'express_order', orderId: order.id,
    title: 'Waiting for a new payment receipt', body: `GRIDGO could not confirm the payment. Hold the slot until ${manilaTimeLabel(e.payBy)}; the client may send a new receipt.`, read: false });
  return e.payBy;
}

/** Cash at pickup: the shop's PIN entry confirms the cash and records GRIDGO's share. */
export function acceptFirstPickupPayment(order, body) {
  const release = order.expressOrder?.paymentRelease;
  if (!isAcceptFirst(order) || !release) return null;
  // After a rejected receipt, only a confirmed payment hands the print over.
  if (release.receiptRejected || staleCashRelease(order)) return paymentSettled(order.payments?.initial) ? 'released' : null;
  if (release.method === 'cash_at_pickup' && !paymentSettled(order.payments?.initial)) {
    assertReviewMoneyAllowed(order);
    assertVoucherCashAllowed(order);
    if (body.cashReceived !== true) fail(409, 'express_cash_confirmation_required');
    return 'cash';
  }
  return 'released';
}

export async function routeAcceptFirst({ req, url, store, user, readBody, id, now }) {
  const match = /^\/orders\/([^/]+)\/express\/(reroute|cancel|pay|pay\/start|price-offer\/respond|reroute\/shops)$/.exec(url.pathname);
  if (!match || req.method !== (match[2] === 'reroute/shops' ? 'GET' : 'POST')) return null;
  const order = heldOrder(store, user, decodeURIComponent(match[1]), match[2]);
  if (match[2] === 'reroute/shops') {
    const reroute = order.expressOrder.reroute;
    const at = now();
    if (order.expressOrder.fileReplacementRefund?.status === 'owed') fail(409, 'express_file_replacement_refund_pending');
    if (!waitingForReroute(order) || reroute?.status !== 'discussion_map' || Date.parse(at) >= Date.parse(reroute.expiresAt)) {
      fail(409, 'express_reroute_not_waiting');
    }
    const excluded = new Set(order.expressOrder.routing.triedSupplierIds || [order.supplierId]);
    const hidden = [];
    const priced = quotedCandidates(store, order, at, { forMap: true, hidden });
    const draft = rerouteDraft(order);
    const client = clientOf(store, order);
    const ask = client && !order.expressOrder.paperPreview && (order.expressOrder.askPrice || url.searchParams.get('acceptFirst') === 'true')
      ? askPriceShops(store, client, { ...draft, location: draft.dropoff ?? draft.location }, at) : [];
    const pricedIds = new Set(priced.map(shop => shop.supplierId));
    const shops = [...priced, ...ask.filter(shop => !pricedIds.has(shop.supplierId))].filter(shop => !excluded.has(shop.supplierId));
    return { status: 200, body: { orderId: order.id, shops, ...(order.expressOrder.paperPreview ? {paperHidden:hidden} : {}) } };
  }
  const body = await readBody(req);
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail(400, 'invalid_request');
  const ctx = { at: now(), id };
  if (match[2] === 'pay/start') {
    if (Object.keys(body).length) fail(400, 'invalid_request');
    const paymentStart = startExpressPayment(store, order, user, ctx);
    return { status: 200, mutated: true, body: { orderId: order.id, state: order.state, paymentStart, expressOrder: publicExpress(order, user) } };
  }
  if (match[2] === 'price-offer/respond') {
    assertRefundWorkAllowed(store, order);
    assertDiscussionOpen(order, ctx.at);
    if (!['agree', 'disagree'].includes(body.decision) || typeof body.offerId !== 'string'
      || Object.keys(body).some(key => !['offerId', 'decision'].includes(key))) fail(400, 'invalid_express_price_response');
    if (priceDiscussion(order).offer?.id !== body.offerId) fail(409, 'express_price_offer_not_current');
    if (body.decision === 'agree') {
      if (!supplierCanWork(store, order.supplierId)) fail(409, 'express_shop_unavailable');
      const profile = store.supplierProfiles.find(row => row.userId === order.supplierId);
      if (supplierMatchBlockersFor(store, ctx.at)(order.supplierId, profile)
        .some(code => ['shop_payment_overdue', 'shop_missed_jobs'].includes(code))) fail(409, 'shop_new_jobs_paused');
      const home = homeProfile(store, order.supplierId);
      const homeReason = home && homePrinterStatus(store, home, ctx.at).reason;
      if (homeReason) fail(409, homeReason);
      agreeToPrice(store, order, body.offerId, { ...ctx, actor: user });
      commitExpressAcceptance(store, order, { ...ctx, actorId: user.id, actorRole: 'client' });
    } else {
      endPriceDiscussion(store, order, 'disagreed', { ...ctx, actor: user });
    }
    return { status: 200, mutated: true, body: { orderId: order.id, state: order.state, expressOrder: publicExpress(order, user) } };
  }
  const result = match[2] === 'reroute' ? rerouteAction(store, user, order, body, ctx)
    : match[2] === 'cancel' ? cancelRequest(store, user, order, ctx) : pay(store, user, order, body, ctx);
  const current = result || order;
  return { status: 200, mutated: true, body: { orderId: current.id, state: current.state, expressOrder: publicExpress(current, user),
    ...(current.id !== order.id ? { previousOrderId: order.id } : {}) } };
}

/** SQL precheck for the one-second sweep; idle ticks read one indexed row. */
export async function acceptFirstWorkDue(database, at) {
  const due = await database.query(`SELECT 1 FROM orders WHERE ${activeOrderSql('orders.id')}
      AND data#>>'{expressOrder,fileReplacementAnswerBy}' <= $2
      UNION ALL
    SELECT 1 FROM orders WHERE ${activeOrderSql('orders.id')} AND (
      data#>>'{expressOrder,acceptFlow}'='2' OR data#>>'{expressOrder,fileReplacementRefund,status}'='paid'
    ) AND (
      (state='supplier_assigned' AND data#>>'{shopAcceptance,status}'='pending' AND (data#>>'{shopAcceptance,deadlineAt}')::timestamptz <= $1)
      OR (state='supplier_assigned' AND data#>>'{shopAcceptance,status}'='discussing' AND (data#>>'{expressOrder,priceDiscussion,deadlineAt}')::timestamptz <= $1)
      OR ((state='supplier_assigned' OR (state='cancelled' AND data#>>'{expressOrder,fileReplacementRefund,status}'='paid'))
        AND data#>>'{expressOrder,reroute,status}' IN ('price_check','exhausted','discussion_choice','discussion_map') AND (data#>>'{expressOrder,reroute,expiresAt}')::timestamptz <= $1)
      OR (state='supplier_assigned' AND data#>>'{expressOrder,reroute,status}'='retrying' AND (data#>>'{expressOrder,reroute,nextTryAt}')::timestamptz <= $1)
      OR (state='initial_payment_review' AND data#>'{expressOrder,paymentReview,overdueAt}' IS NULL AND (data#>>'{expressOrder,paymentReview,dueAt}')::timestamptz <= $1)
    ) LIMIT 1`, [at, new Date(at).toISOString()]);
  return due.rowCount > 0;
}

/** Timeouts move the request on; unanswered client choices close without charge. */
export function sweepAcceptFirst(store, { at, id }) {
  let changed = false;
  for (const order of [...(store.orders || [])]) {
    if (order.removedAt) continue;
    if (replacementWorkHold(order)) changed = sweepExpressReplacement(store, order, { at, id }) || changed;
    if (!isAcceptFirst(order) && !order.expressOrder?.fileReplacementRefund) continue;
    const e = order.expressOrder, ctx = { at, id };
    if (order.state === 'supplier_assigned' && order.shopAcceptance?.status === 'discussing'
      && discussionActive(order) && Date.parse(at) >= Date.parse(priceDiscussion(order).deadlineAt)) {
      endPriceDiscussion(store, order, 'timed_out', ctx);
      changed = true;
    }
    if (waitingForReroute(order) && e.reroute?.status === 'discussion_choice' && Date.parse(at) >= Date.parse(e.reroute.expiresAt)) {
      advancePriceDiscussion(store, order, ctx, 'automatic'); changed = true;
    } else if (order.state === 'supplier_assigned' && order.shopAcceptance?.status === 'pending' && Date.parse(at) >= Date.parse(order.shopAcceptance.deadlineAt)) {
      declineExpress(store, order, { at, id, kind: 'timed_out' }); changed = true;
    } else if (waitingForReroute(order) && ['price_check', 'exhausted', 'discussion_map'].includes(e.reroute?.status) && Date.parse(at) >= Date.parse(e.reroute.expiresAt)) {
      const message = replacementRefundPaid(order) ? 'No printer was chosen before the map closed.' : 'No printer was chosen in time. Nothing was charged.';
      closeAttempt(store, order, ctx, { reason: message, reroute: { ...e.reroute, status: 'expired' } });
      notifyClient(store, order, 'express_request_closed', 'Express request closed', message, ctx);
      changed = true;
    } else if (order.state === 'supplier_assigned' && e.reroute?.status === 'retrying' && Date.parse(at) >= Date.parse(e.reroute.nextTryAt)) {
      const moved = advance(store, order, ctx);
      if (!moved && e.reroute.status === 'retrying') {
        if (Date.parse(at) >= Date.parse(e.reroute.retryUntil)) hold(store, order, 'exhausted', ctx, { searchAway: null, afterRetry: true });
        else e.reroute.nextTryAt = iso(Date.parse(at) + RETRY_EVERY_MS);
      }
      changed = true;
    } else if (order.state === 'initial_payment_review' && e.paymentReview && !e.paymentReview.overdueAt && Date.parse(at) >= Date.parse(e.paymentReview.dueAt)) {
      e.paymentReview.overdueAt = at;
      for (const admin of privilegedAdminMemberships(store)) {
        (store.notifications ||= []).push({ id: id('ntf'), at, userId: admin.userId, appRole: admin.role, type: 'express_payment_review_overdue', orderId: order.id,
          title: 'Express payment check overdue', body: 'A shop is holding its slot for this QR receipt.', read: false });
      }
      queueOrderInvalidate(store, order, ['orders', 'notifications']);
      changed = true;
    }
  }
  return changed;
}
