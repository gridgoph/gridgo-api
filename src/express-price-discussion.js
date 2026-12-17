import { appendAudit } from './audit.js';
import { maskOrderChat } from './chat-contact-masking.js';
import { applyExpressPrice, assertExpressPriceUnpaid, extraPrice } from './express-chat-extras.js';
import { EXPRESS_PAY_WINDOW_MS, expressPaymentOptions, homePrinterLimitMinor, isAcceptFirst } from './express-checkout-rules.js';
import { privilegedAdminMemberships, queueInvalidate, queueOrderInvalidate } from './notifications.js';
import { chatSender } from './shop-chat.js';
import { expressProductForOrder } from './express.js';
import { manilaTimeLabel } from './shop-money-settings.js';
import { actorUserId } from './shop-team.js';

// Defined with the other accept-first timers, which the ready-time allowance sums.
export { PRICE_DISCUSSION_MS } from './express-checkout-rules.js';
import { PRICE_DISCUSSION_MS } from './express-checkout-rules.js';
export const PRICE_CHOICE_MS = 60_000;
const REASONS = new Set(['heavy_ink_or_photos', 'special_paper', 'file_needs_fixing', 'other']);
const fail = (status, code, message = code, details) => {
  throw Object.assign(new Error(message), { status, code, details });
};

export const priceDiscussion = order => order.expressOrder?.priceDiscussion;
export const discussionActive = order => ['discussing', 'price_sent'].includes(priceDiscussion(order)?.status);
const historicalStatus = new Set(['disagreed', 'timed_out', 'declined', 'pending_review', 'cancelled']);

export function priceDiscussionHistory(order, user) {
  const discussion = priceDiscussion(order);
  return user?.role === 'supplier' && user.id === order.supplierId
    && discussion?.supplierId === user.id && historicalStatus.has(discussion.status);
}

export function publicPriceDiscussion(order, { workOnly = false } = {}) {
  const detail = priceDiscussion(order);
  if (!detail) return null;
  const { status, source, startedAt, deadlineAt, listedPrintingMinor, product, offer, resolvedAt, choiceDeadlineAt } = detail;
  const reroute = order.expressOrder.reroute?.status;
  const destination = reroute === 'moved' ? 'another_shop' : reroute === 'discussion_map' ? 'map' : null;
  return { status, ...(source ? { source } : {}), startedAt, deadlineAt, listedPrintingMinor: source === 'ask_price' ? null : listedPrintingMinor, product, offer: offer ?? null,
    resolvedAt: resolvedAt ?? null, choiceDeadlineAt: choiceDeadlineAt ?? null, destination, ...(workOnly ? {} : { priceChanges: publicPriceChanges(order) }) };
}

/** The printing price the order charges now: the listed price until a price change applies. */
export const currentPrintingMinor = order => order.expressOrder?.shopExtras?.printingMinor ?? order.supplierSubtotalMinor;

/** Every applied printing-price change, oldest first. Only staff see account IDs. */
export function publicPriceChanges(order, { staff = false } = {}) {
  return (order.expressOrder?.priceChanges || []).map(({ changedBy, approvedBy, ...change }) => ({ ...change,
    changedBy: { role: 'supplier', firstName: changedBy?.firstName ?? null, shop: changedBy?.shop ?? null, ...(staff ? { userId: changedBy?.userId ?? null } : {}) },
    approvedBy: approvedBy ? { role: approvedBy.role, ...(staff ? { userId: approvedBy.userId } : {}) } : null }));
}

/**
 * Payment has started once the client has chosen a method or sent anything: a QR receipt
 * (instant or in manual review), cash at pickup (the installment stays not_submitted but the
 * release is recorded and the order leaves awaiting_initial_payment), any other installment,
 * or any payout stage activity. Baskets, group orders and rider cash never reach a price change.
 */
export function expressPaymentStarted(order) {
  const e = order.expressOrder || {}, initial = order.payments?.initial;
  return !initial || initial.status !== 'not_submitted' || Boolean(initial.submittedAt) || Boolean(e.paymentRelease) || Boolean(e.paymentReview)
    || Boolean(e.paymentStart)
    || ['payment_authorized', 'initial_payment_review'].includes(order.state)
    || Object.entries(order.payments || {}).some(([code, payment]) => code !== 'initial' && payment.amountMinor !== 0)
    || (order.payoutMilestones || []).some(stage => stage.status !== 'pending_pof');
}

/** The client started paying and nothing has been received or reviewed yet. */
export const expressPaymentInProgress = order => Boolean(order?.expressOrder?.paymentStart) && !order.expressOrder.paymentRelease
  && !order.expressOrder.paymentReview && order.payments?.initial?.status === 'not_submitted';
export const PAYMENT_IN_PROGRESS_MESSAGE = 'The client has started paying for this order. Wait for the payment, or ask GRIDGO for help.';

/** Where a lower price can apply: inside an open discussion, or in the unpaid Pay window. */
export function lowerPriceStage(order, at) {
  const e = order.expressOrder;
  if (!isAcceptFirst(order) || e.askPrice || order.basketId || order.groupOrder || order.cash) fail(409, 'express_price_lower_unavailable');
  if (expressPaymentStarted(order)) fail(409, 'express_price_payment_started');
  if (discussionActive(order)) {
    assertDiscussionOpen(order, at);
    return 'discussion';
  }
  if (order.state === 'awaiting_initial_payment' && order.shopAcceptance?.status === 'accepted') {
    if (!e.payBy || Date.parse(at) >= Date.parse(e.payBy)) fail(409, 'express_payment_expired');
    return 'payment';
  }
  fail(409, 'express_price_discussion_closed');
}

/** With the rollout switch off, every price-offer request takes today's card path. */
export const isLowerPrice = (store, order, body) => store.settings?.expressPriceLoweringEnabled === true
  && order.orderType === 'express' && !order.expressOrder?.askPrice
  && Number.isSafeInteger(body?.printingMinor) && body.printingMinor < currentPrintingMinor(order);

/** Split a printing amount over the original print lines in proportion, largest remainder first. */
export function shareMinor(total, weights) {
  if (!weights.length) return [];
  const denominator = weights.reduce((sum, weight) => sum + BigInt(weight), 0n);
  const basis = denominator ? weights.map(BigInt) : weights.map(() => 1n);
  const whole = denominator || BigInt(weights.length);
  const shares = basis.map(weight => BigInt(total) * weight / whole);
  const ranked = basis.map((weight, index) => ({ index, remainder: BigInt(total) * weight % whole }))
    .sort((a, b) => a.remainder === b.remainder ? a.index - b.index : a.remainder > b.remainder ? -1 : 1);
  let left = BigInt(total) - shares.reduce((sum, share) => sum + share, 0n);
  for (let i = 0; left > 0n; i++, left--) shares[ranked[i].index] += 1n;
  return shares.map(Number);
}

/**
 * After a lower price, each untouched print line keeps its share of the reduction: the latest
 * lowered printing price split over the original line amounts. Null when no lower price applies.
 */
export function loweredLineBasis(order, lines) {
  const last = order.expressOrder?.priceChanges?.at(-1);
  if (last?.direction !== 'lowered' || !lines.length) return null;
  const shares = shareMinor(last.newPrintingMinor, lines.map(line => line.lineSubtotalMinor || 0));
  return new Map(lines.map((line, index) => [line.id, shares[index]]));
}

/**
 * A raise agreed on an earlier build has no history row. Recover it from the accepted card, so
 * the listed baseline stays the real listed price and the history shows the raise.
 */
function recoveredRaise(order) {
  const e = order.expressOrder, discussion = priceDiscussion(order), offer = discussion?.offer;
  if (e.priceChanges?.length || discussion?.status !== 'agreed' || offer?.source !== 'discussion') return null;
  const { proposedBy } = discussion;
  return { id: offer.id, at: discussion.resolvedAt ?? offer.sentAt, direction: 'raised', oldPrintingMinor: offer.oldPrice.printingMinor,
    newPrintingMinor: offer.newPrice.printingMinor, perUnitMinor: offer.newPrice.perUnitMinor, gridgoFeeMinor: offer.newPrice.gridgoFeeMinor,
    extrasMinor: offer.extrasMinor ?? 0, oldTotalMinor: null, newTotalMinor: offer.totalMinor, reason: offer.reason ?? null, note: offer.note ?? null,
    changedBy: { userId: proposedBy?.userId ?? null, firstName: proposedBy?.firstName ?? null, shop: proposedBy?.shop ?? null },
    approvedBy: { userId: order.clientId, role: 'client' }, recovered: true };
}

/**
 * The client starts paying: the payable amount is fixed from here, so a transfer already made in
 * a bank or wallet can never meet a different price. Idempotent inside the existing Pay window.
 */
export function startExpressPayment(store, order, user, ctx) {
  const e = order.expressOrder;
  if (!isAcceptFirst(order) || order.state !== 'awaiting_initial_payment' || order.shopAcceptance?.status !== 'accepted'
    || order.payments?.initial?.status !== 'not_submitted' || order.payments.initial.submittedAt || e.paymentRelease || e.paymentReview) {
    fail(409, 'express_payment_not_due');
  }
  if (!e.payBy || Date.parse(ctx.at) >= Date.parse(e.payBy)) fail(409, 'express_payment_expired');
  if (!e.paymentStart) {
    e.paymentStart = { at: ctx.at, amountMinor: order.payments.initial.amountMinor, expiresAt: e.payBy };
    appendAudit(store, { actor: user, action: 'express.payment_started', entityType: 'order', entityId: order.id, orderId: order.id,
      detail: { amountMinor: e.paymentStart.amountMinor, expiresAt: e.payBy } }, ctx);
    order.updatedAt = ctx.at;
    queueOrderInvalidate(store, order, ['orders', 'jobs']);
  }
  return { ...e.paymentStart };
}

/**
 * A lower printing price applies at once, with no client answer, through the same Express
 * repricing as an agreed card. In an open discussion it is the shop's acceptance at that price
 * (any pending higher card is superseded); in the Pay window it only lowers the amount due.
 * It never uses the one higher card.
 */
export async function lowerPrice(database, store, order, user, body, ctx, { beforeAccept, accept }) {
  // Lowering is a pricing action: only the roles that set prices today (the Owner).
  if (user?.role !== 'supplier' || ['staff', 'manager'].includes(user.shopRole)) fail(403, 'shop_owner_required');
  const stage = lowerPriceStage(order, ctx.at);
  if (!Number.isSafeInteger(body.printingMinor) || body.printingMinor < 1 || (body.reason != null && !REASONS.has(body.reason))
    || (body.note !== undefined && (typeof body.note !== 'string' || [...body.note].length > 100))) fail(400, 'invalid_express_price_offer');
  const e = order.expressOrder;
  const oldPrintingMinor = currentPrintingMinor(order);
  if (body.printingMinor >= oldPrintingMinor) fail(400, 'express_price_must_increase');
  if (order.fulfillmentMode === 'delivery' && body.printingMinor < (e.deliveryMinimumMinor ?? 0)) {
    fail(409, 'express_delivery_minimum_not_met', 'The printing price is below the delivery minimum.');
  }
  let money;
  try {
    money = extraPrice(order, e.shopExtras?.items ?? [], body.printingMinor);
  } catch (error) {
    // A total at or below zero would be a payment the client cannot make.
    if (error.code === 'invalid_money') fail(409, 'express_price_below_minimum');
    // Voucher re-allocation is not supported yet; the reserved fee credit stays as checked out.
    if (error.code === 'express_extra_discount_requote_required') {
      fail(409, 'express_price_lower_voucher', 'This order uses a voucher, so its price cannot be lowered.');
    }
    throw error;
  }
  if (money.totalMinor <= 0) fail(409, 'express_price_below_minimum');
  assertPricePayable(store, order, money, ctx.at);
  if (stage === 'discussion') beforeAccept();
  const product = priceDiscussion(order)?.product ?? expressProductForOrder(order);
  const oldTotalMinor = order.totalMinor;
  const recovered = recoveredRaise(order);
  if (recovered) e.priceChanges = [recovered];
  const listedPrintingMinor = e.priceChanges?.[0]?.oldPrintingMinor ?? oldPrintingMinor;
  const message = await postMessage(database, store, order, user, ctx, 'price_lowered', 'The shop lowered the price.');
  applyExpressPrice(store, order, money, ctx.at, { source: 'shop_lowered', offerId: message.id, product,
    oldPrintingMinor: listedPrintingMinor, newPrintingMinor: money.printingMinor, increaseMinor: money.printingMinor - listedPrintingMinor });
  const note = body.note?.trim();
  // In the Pay window the client gets the full window again to pay the new amount. Payment has not
  // started (checked above), so no paymentStart lock carries the old deadline.
  const previousPayBy = stage === 'payment' ? e.payBy : null;
  if (stage === 'payment') e.payBy = new Date(Date.parse(ctx.at) + EXPRESS_PAY_WINDOW_MS).toISOString();
  (e.priceChanges ||= []).push({ id: message.id, at: ctx.at, direction: 'lowered', oldPrintingMinor, newPrintingMinor: money.printingMinor,
    perUnitMinor: perUnit(money.printingMinor, product.unitCount), gridgoFeeMinor: money.grossServiceFeeMinor, extrasMinor: money.extrasMinor,
    oldTotalMinor, newTotalMinor: money.totalMinor, reason: body.reason ?? null, note: note ? maskOrderChat(note, order).text : null,
    changedBy: { userId: actorUserId(user), firstName: message.sender.firstName ?? null, shop: message.sender.shop ?? null }, approvedBy: null,
    ...(previousPayBy ? { previousPayBy, payBy: e.payBy } : {}) });
  order.timeline.push({ at: ctx.at, state: order.state, by: actorUserId(user),
    note: `Shop lowered the printing price from PHP ${(oldPrintingMinor / 100).toFixed(2)} to PHP ${(money.printingMinor / 100).toFixed(2)}.` });
  if (previousPayBy) {
    order.timeline.push({ at: ctx.at, state: order.state, by: 'system',
      note: `Pay window restarted for the lower price: the client now has until ${manilaTimeLabel(e.payBy)} to pay.` });
  }
  if (stage === 'discussion') {
    const discussion = priceDiscussion(order);
    discussion.status = 'lowered';
    discussion.resolvedAt = ctx.at;
    accept();
  } else {
    const client = store.users.find(row => row.id === order.clientId);
    e.paymentOptions = expressPaymentOptions(store, order, client, ctx.at);
  }
  appendAudit(store, { actor: user, action: 'express.price_lowered', entityType: 'order', entityId: order.id, orderId: order.id,
    detail: { supplierId: order.supplierId, requestId: e.requestId ?? order.id, changeId: message.id, stage,
      oldPrintingMinor, newPrintingMinor: money.printingMinor, oldTotalMinor, newTotalMinor: money.totalMinor,
      gridgoFeeMinor: money.grossServiceFeeMinor, productCode: product.code, ...(previousPayBy ? { previousPayBy, payBy: e.payBy } : {}) } }, ctx);
  const total = `PHP ${(money.totalMinor / 100).toFixed(2)}`;
  for (const { userId, role } of [{ userId: order.clientId, role: 'client' }, ...privilegedAdminMemberships(store)]) {
    (store.notifications ||= []).push({ id: ctx.id('ntf'), userId, appRole: role, at: ctx.at, orderId: order.id, type: 'express_price_lowered',
      title: 'Shop lowered the price', body: `Your new total is ${total}. No need to agree.${previousPayBy ? ` Pay by ${manilaTimeLabel(e.payBy)}.` : ''}`, read: false });
  }
  order.updatedAt = ctx.at;
  queueOrderInvalidate(store, order, ['orders', 'jobs', 'chat', 'notifications']);
  const team = (store.shopMemberships || []).filter(member => member.shopId === order.supplierId && member.status === 'active');
  if (team.length) queueInvalidate(store, { resource: 'jobs', id: order.id, userIds: team.map(member => member.userId) });
}

function recordEvent(store, order, status, { at, id, actor = null }, { title, body, client = false, shop = false }) {
  const discussion = priceDiscussion(order);
  const { offer } = discussion;
  const type = `express_price_${status}`;
  appendAudit(store, { actor, action: `express.price_${status}`, entityType: 'order', entityId: order.id, orderId: order.id,
    detail: { supplierId: order.supplierId, requestId: order.expressOrder.requestId, offerId: offer?.id ?? null,
      listedPrintingMinor: discussion.listedPrintingMinor, newPrintingMinor: offer?.newPrice.printingMinor ?? null,
      productCode: discussion.product.code, reason: offer?.reason ?? null } }, { at, id });
  const recipients = privilegedAdminMemberships(store);
  if (client) recipients.push({ userId: order.clientId, role: 'client' });
  if (shop) {
    const shopUsers = new Set([order.supplierId, ...(store.shopMemberships || [])
      .filter(member => member.shopId === order.supplierId && member.status === 'active').map(member => member.userId)]);
    for (const userId of shopUsers) recipients.push({ userId, role: 'supplier' });
  }
  for (const { userId, role } of recipients) {
    (store.notifications ||= []).push({ id: id('ntf'), userId, appRole: role, at, orderId: order.id, type, title, body, read: false,
      ...(role === 'supplier' ? { shopId: order.supplierId } : {}) });
  }
  order.updatedAt = at;
  queueOrderInvalidate(store, order, ['orders', 'jobs', 'chat']);
  if (discussionActive(order)) {
    const team = (store.shopMemberships || []).filter(member => member.shopId === order.supplierId && member.status === 'active');
    queueInvalidate(store, { resource: 'jobs', id: order.id, userIds: team.map(member => member.userId) });
  }
}

async function postMessage(database, store, order, user, { at }, event, text) {
  const sender = chatSender(store, user);
  await database.query(`INSERT INTO client_shop_chat_threads(order_id,created_at,updated_at) VALUES($1,$2,$2)
    ON CONFLICT(order_id) DO UPDATE SET updated_at=$2`, [order.id, at]);
  const { rows: [row] } = await database.query(`INSERT INTO client_shop_chat_messages(order_id,supplier_id,sender_user_id,sender_role,
    original_body,masked_body,created_at,sender_first_name,sender_shop,sender_worker_key,sender_photo_file_id,system_event)
    VALUES($1,$2,$3,'supplier',$4,$4,$5,$6,$7,$8,$9,$10) RETURNING id`,
  [order.id, order.supplierId, actorUserId(user), text, at, sender.firstName, sender.shop, sender.workerKey, sender.photoFileId, event]);
  return { id: row.id, sender };
}

export async function startPriceDiscussion(database, store, order, user, ctx) {
  if (order.expressOrder?.priceMode === 'fixed') fail(409, 'express_fixed_price');
  if (order.expressOrder?.askPrice || priceDiscussion(order)) fail(409, 'express_price_discussion_used');
  if (!isAcceptFirst(order) || order.state !== 'supplier_assigned' || order.shopAcceptance?.status !== 'pending'
    || order.shopAcceptance.supplierId !== order.supplierId || order.basketId || order.groupOrder || order.cash) {
    fail(409, 'express_price_discussion_unavailable');
  }
  if (Date.parse(ctx.at) >= Date.parse(order.shopAcceptance.deadlineAt)) fail(409, 'shop_acceptance_expired');
  assertExpressPriceUnpaid(order, 'express_price_payment_started');
  const message = await postMessage(database, store, order, user, ctx, 'price_discussion_started', 'The shop wants to discuss the price.');
  order.expressOrder.priceDiscussion = { status: 'discussing', supplierId: order.supplierId, startedAt: ctx.at,
    deadlineAt: new Date(Date.parse(ctx.at) + PRICE_DISCUSSION_MS).toISOString(), messageId: message.id,
    listedPrintingMinor: order.supplierSubtotalMinor, product: expressProductForOrder(order) };
  order.shopAcceptance.status = 'discussing';
  recordEvent(store, order, 'discussion_started', { ...ctx, actor: user }, { title: 'The shop wants to discuss the price',
    body: 'Open the Express chat to talk about your print.', client: true });
}

export function assertDiscussionOpen(order, at) {
  if (order.expressOrder?.priceMode === 'fixed') fail(409, 'express_fixed_price');
  if (!discussionActive(order) || order.state !== 'supplier_assigned' || order.shopAcceptance?.status !== 'discussing') {
    fail(409, 'express_price_discussion_closed');
  }
  if (Date.parse(at) >= Date.parse(priceDiscussion(order).deadlineAt)) fail(409, 'express_price_discussion_expired');
}

function assertPricePayable(store, order, money, at) {
  const client = store.users.find(row => row.id === order.clientId);
  const updated = { ...order, totalMinor: money.totalMinor, payments: { initial: { amountMinor: money.totalMinor } } };
  const { methods } = expressPaymentOptions(store, updated, client, at);
  if (methods.some(method => method.available)) return;
  const maximum = order.homePrinter?.supplierId === order.supplierId ? homePrinterLimitMinor(store.settings) : null;
  fail(409, 'express_price_unpayable',
    maximum == null ? 'The client cannot pay this total with the payment methods available now. Try a lower printing price.'
      : `The client total exceeds the home-printer payment limit of PHP ${(maximum / 100).toFixed(2)}.`,
    { paymentReasons: methods.map(method => method.reason), ...(maximum == null ? {} : { maximumPayableTotalMinor: maximum }) });
}

function perUnit(printingMinor, unitCount) {
  if (!unitCount) return null;
  const count = BigInt(unitCount);
  return Number((2n * BigInt(printingMinor) + count) / (2n * count));
}

export function assertAskPriceOpen(order, at) {
  if (!order.expressOrder?.askPrice || order.state !== 'supplier_assigned' || order.shopAcceptance?.status !== 'pending'
    || priceDiscussion(order)?.status !== 'awaiting_prices') fail(409, 'express_ask_price_closed');
  if (Date.parse(at) >= Date.parse(order.shopAcceptance.deadlineAt)) fail(409, 'shop_acceptance_expired');
  assertExpressPriceUnpaid(order, 'express_price_payment_started');
}

export async function sendPriceOffer(database, store, order, user, body, ctx, source = 'discussion') {
  const isAsk = source === 'ask_price';
  if (isAsk) assertAskPriceOpen(order, ctx.at);
  else {
    assertDiscussionOpen(order, ctx.at);
    if (order.expressOrder?.askPrice) fail(409, 'express_price_offer_used');
  }
  const discussion = priceDiscussion(order);
  if (discussion.offer) fail(409, 'express_price_offer_used');
  if (!Number.isSafeInteger(body.printingMinor) || (!isAsk && !REASONS.has(body.reason))
    || (body.note !== undefined && (typeof body.note !== 'string' || [...body.note].length > 100))) fail(400, 'invalid_express_price_offer');
  if (body.printingMinor <= discussion.listedPrintingMinor) fail(400, 'express_price_must_increase');
  assertExpressPriceUnpaid(order, 'express_price_payment_started');
  const items = order.expressOrder.shopExtras?.items ?? [];
  const oldMoney = isAsk ? null : extraPrice(order, items);
  const newMoney = extraPrice(order, items, body.printingMinor);
  if (isAsk && order.fulfillmentMode === 'delivery' && body.printingMinor < order.expressOrder.deliveryMinimumMinor) {
    fail(409, 'express_delivery_minimum_not_met', 'The printing price is below the delivery minimum.');
  }
  assertPricePayable(store, order, newMoney, ctx.at);
  const note = body.note?.trim();
  const { product } = discussion;
  const side = money => ({ printingMinor: money.printingMinor,
    perUnitMinor: perUnit(money.printingMinor, product.unitCount), gridgoFeeMinor: money.grossServiceFeeMinor });
  const message = await postMessage(database, store, order, user, ctx, 'price_offer', 'The shop sent an agreed price for you to review.');
  if (isAsk) {
    discussion.deadlineAt = new Date(Date.parse(ctx.at) + PRICE_DISCUSSION_MS).toISOString();
    order.shopAcceptance.status = 'discussing';
  }
  discussion.status = 'price_sent';
  discussion.proposedBy = { userId: actorUserId(user), ...message.sender };
  discussion.offer = { id: message.id, source, product, sentAt: ctx.at, reason: body.reason ?? null,
    note: note ? maskOrderChat(note, order).text : null, oldPrice: isAsk ? null : side(oldMoney), newPrice: side(newMoney),
    deliveryFeeMinor: order.deliveryFeeMinor, extrasMinor: newMoney.extrasMinor, totalMinor: newMoney.totalMinor };
  recordEvent(store, order, 'offer_sent', { ...ctx, actor: user }, { title: 'The shop sent a new price',
    body: 'Open the Express chat to agree or disagree.', client: true });
}

export function agreeToPrice(store, order, offerId, ctx) {
  assertDiscussionOpen(order, ctx.at);
  const discussion = priceDiscussion(order);
  const offer = discussion.offer;
  if (!offer || offer.id !== offerId) fail(409, 'express_price_offer_not_current');
  assertExpressPriceUnpaid(order, 'express_price_payment_started');
  const printingMinor = offer.newPrice.printingMinor;
  const money = extraPrice(order, order.expressOrder.shopExtras?.items ?? [], printingMinor);
  assertPricePayable(store, order, money, ctx.at);
  if (offer.source === 'discussion') {
    const { proposedBy } = discussion;
    (order.expressOrder.priceChanges ||= []).push({ id: offerId, at: ctx.at, direction: 'raised', oldPrintingMinor: offer.oldPrice.printingMinor,
      newPrintingMinor: printingMinor, perUnitMinor: offer.newPrice.perUnitMinor, gridgoFeeMinor: money.grossServiceFeeMinor,
      extrasMinor: money.extrasMinor, oldTotalMinor: order.totalMinor, newTotalMinor: money.totalMinor, reason: offer.reason, note: offer.note,
      changedBy: { userId: proposedBy?.userId ?? null, firstName: proposedBy?.firstName ?? null, shop: proposedBy?.shop ?? null },
      approvedBy: { userId: order.clientId, role: 'client' } });
  }
  applyExpressPrice(store, order, money, ctx.at, { source: offer.source, offerId, product: offer.product,
    oldPrintingMinor: discussion.listedPrintingMinor, newPrintingMinor: printingMinor,
    increaseMinor: printingMinor - discussion.listedPrintingMinor });
  resolvePriceDiscussion(store, order, 'agreed', ctx);
}

export function resolvePriceDiscussion(store, order, status, ctx) {
  const discussion = priceDiscussion(order);
  discussion.status = status;
  discussion.resolvedAt = ctx.at;
  const copy = {
    agreed: { title: 'Client agreed', body: "It's on To do.", shop: true },
    disagreed: { title: 'No deal', body: 'The client declined the price offer.', shop: true },
    timed_out: { title: 'Price discussion timed out', body: 'The client can choose another shop.', client: true, shop: true },
    declined: { title: 'The shop declined', body: 'Your Express request can move to another shop.', client: true },
    cancelled: { title: 'Price discussion closed', body: 'The client cancelled without paying.', shop: true },
  };
  if (discussion.source === 'ask_price' && !discussion.offer && status !== 'cancelled') {
    const title = status === 'pending_review' ? 'The shop’s prices are awaiting review'
      : ctx.pricesUnpublished === true ? 'The shop can’t send a price yet' : 'The shop did not send a price';
    recordEvent(store, order, status, ctx, { title,
      body: 'You can choose another shop. Nothing was charged.', client: true });
  } else recordEvent(store, order, status, ctx, copy[status]);
}

/** Publish the chosen destination after the shared reroute has committed to a shop or the map. */
export function recordPriceDestination(store, order, ctx, destination) {
  if (destination === 'another_shop') {
    recordEvent(store, order, 'rerouted', ctx, { title: 'No deal', body: 'It went to another shop.', shop: true });
  } else {
    recordEvent(store, order, 'find_shop', ctx, { title: 'Choose another printer',
      body: 'Open the Express map. Nothing was charged.', client: true });
  }
}
