import { appendAudit } from './audit.js';
import { maskOrderChat } from './chat-contact-masking.js';
import { applyExpressPrice, assertExpressPriceUnpaid, extraPrice } from './express-chat-extras.js';
import { expressPaymentOptions, homePrinterLimitMinor, isAcceptFirst } from './express-checkout-rules.js';
import { privilegedAdminMemberships, queueInvalidate, queueOrderInvalidate } from './notifications.js';
import { chatSender } from './shop-chat.js';
import { expressProductForOrder } from './express.js';
import { actorUserId } from './shop-team.js';

export const PRICE_DISCUSSION_MS = 5 * 60_000;
export const PRICE_CHOICE_MS = 60_000;
const REASONS = new Set(['heavy_ink_or_photos', 'special_paper', 'file_needs_fixing', 'other']);
const fail = (status, code, message = code, details) => {
  throw Object.assign(new Error(message), { status, code, details });
};

export const priceDiscussion = order => order.expressOrder?.priceDiscussion;
export const discussionActive = order => ['discussing', 'price_sent'].includes(priceDiscussion(order)?.status);
const historicalStatus = new Set(['disagreed', 'timed_out', 'declined', 'cancelled']);

export function priceDiscussionHistory(order, user) {
  const discussion = priceDiscussion(order);
  return user?.role === 'supplier' && user.id === order.supplierId
    && discussion?.supplierId === user.id && historicalStatus.has(discussion.status);
}

export function publicPriceDiscussion(order) {
  const detail = priceDiscussion(order);
  if (!detail) return null;
  const { status, source, startedAt, deadlineAt, listedPrintingMinor, product, offer, resolvedAt, choiceDeadlineAt } = detail;
  const reroute = order.expressOrder.reroute?.status;
  const destination = reroute === 'moved' ? 'another_shop' : reroute === 'discussion_map' ? 'map' : null;
  return { status, ...(source ? { source } : {}), startedAt, deadlineAt, listedPrintingMinor: source === 'ask_price' ? null : listedPrintingMinor, product, offer: offer ?? null,
    resolvedAt: resolvedAt ?? null, choiceDeadlineAt: choiceDeadlineAt ?? null, destination };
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
    const title = ctx.pricesInReview === true ? 'The shop’s prices are awaiting review'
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
