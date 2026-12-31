import { expressFeeSchedule } from './service-fee.js';
import { isReviewData } from './review-data.js';
import { cashSettings } from './cash-policy.js';
import { shopMoneyPolicy } from './shop-money-policy.js';
import { shopMoneySettings } from './shop-money-settings.js';
import { operatingHours } from './operating-hours.js';

/** Super Admin rules for accept-first Express. Defaults need no seed or migration. */
export const EXPRESS_CHECKOUT_DEFAULTS = Object.freeze({
  feeMinimumMinor: 500, feeRateBps: 2000, roundTotalUpTo50Centavos: true,
  shopsPerRound: 3, keepTryingNearbyMinutes: 5,
  paymentConfirmation: 'manual',
  manualQrInstantMaxMinor: 30000, manualQrReviewMinutes: 3,
  manualQrReviewOpens: '08:00', manualQrReviewCloses: '17:00',
});
/** Shop price lowering (issue 570) writes stay off until the shop, client and dashboard builds read it. */
export const expressPriceLoweringDefaults = Object.freeze({ expressPriceLoweringEnabled: false });
export const expressAskPriceDefaults = Object.freeze({
  expressAskPriceVisible: false,
  expressAskPriceAutoLive: false,
});

/** Legacy request defaults and fixed client decision/payment timings. */
export const EXPRESS_ACCEPT_FIRST_MS = 60_000;
export const EXPRESS_PAY_WINDOW_MS = 5 * 60_000;
export const EXPRESS_SHOPS_PER_ROUND = 3;
export const EXPRESS_KEEP_TRYING_MS = 5 * 60_000;
export const EXPRESS_CLIENT_DECISION_MS = 10 * 60_000;
/** How long a shop's price discussion (or an Ask price offer) stays open. */
export const PRICE_DISCUSSION_MS = 5 * 60_000;

/**
 * The accept-and-pay allowance of an accept-first Express send: elapsed time
 * from the send before production may start. It is not a file review: the
 * files pass the automatic check at send, so nothing waits for GRIDGO's review
 * calendar. Production may start only once the shop has accepted and the
 * payment is released, so the allowance is the larger of:
 * - the review duration today's projection already allowed
 *   (`sameDayReviewMinutes`, or `artworkReviewMinutes` for multi-day work),
 *   reused so that no new setting exists; and
 * - every bounded step at its configured limit: the shop's accept window (the
 *   longer of `shopMoney.acceptanceSeconds` and the Ask price window), a price
 *   discussion, the client's pay window and GRIDGO's receipt check above the
 *   instant QR limit (`manualQrReviewMinutes`).
 * It is counted as elapsed time from the send, not on GRIDGO's Mon-Sat
 * 08:00-17:00 calendar. A receipt check running past its target or a
 * rejected receipt is not covered, as before.
 */
export function acceptFirstAcceptAndPayAllowanceMs(settings, { sameDay = false } = {}) {
  const hours = operatingHours(settings);
  const reviewMs = (sameDay ? hours.sameDayReviewMinutes : hours.artworkReviewMinutes) * 60_000;
  const acceptMs = Math.max(shopMoneySettings(settings).acceptanceSeconds * 1000, EXPRESS_ACCEPT_FIRST_MS);
  const stepsMs = acceptMs + PRICE_DISCUSSION_MS + EXPRESS_PAY_WINDOW_MS + expressCheckoutSettings(settings).manualQrReviewMinutes * 60_000;
  return Math.max(reviewMs, stepsMs);
}

const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };
const KEYS = Object.keys(EXPRESS_CHECKOUT_DEFAULTS);
const clock = value => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const minutesOf = value => Number(value.slice(0, 2)) * 60 + Number(value.slice(3));

export const expressCheckoutSettings = settings => ({ ...EXPRESS_CHECKOUT_DEFAULTS, ...(settings?.expressCheckout || {}) });

/** Partial patches keep omitted values. The gateway position needs a connected
 * payment gateway; none exists yet, so the switch stays on manual until it does. */
export function nextExpressCheckoutSettings(settings, patch, { gatewayConnected = false } = {}) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch) || Object.keys(patch).some(key => !KEYS.includes(key))) fail(400, 'invalid_express_checkout_settings');
  const next = { ...expressCheckoutSettings(settings), ...patch };
  const money = value => Number.isSafeInteger(value) && value >= 0;
  if (!money(next.feeMinimumMinor) || !Number.isInteger(next.feeRateBps) || next.feeRateBps < 0 || next.feeRateBps > 10000
    || typeof next.roundTotalUpTo50Centavos !== 'boolean'
    || !Number.isInteger(next.shopsPerRound) || next.shopsPerRound < 1 || next.shopsPerRound > 20
    || !Number.isInteger(next.keepTryingNearbyMinutes) || next.keepTryingNearbyMinutes < 1 || next.keepTryingNearbyMinutes > 60
    || !['manual', 'gateway'].includes(next.paymentConfirmation) || !money(next.manualQrInstantMaxMinor)
    || !Number.isInteger(next.manualQrReviewMinutes) || next.manualQrReviewMinutes < 1 || next.manualQrReviewMinutes > 60
    || !clock(next.manualQrReviewOpens) || !clock(next.manualQrReviewCloses)
    || minutesOf(next.manualQrReviewOpens) >= minutesOf(next.manualQrReviewCloses)) fail(400, 'invalid_express_checkout_settings');
  if (next.paymentConfirmation === 'gateway' && !gatewayConnected) fail(409, 'payment_gateway_not_configured');
  return next;
}

/** A request keeps its original routing rules across every shop attempt. */
export function expressRoutingRules(order) {
  return { shopsPerRound: order?.expressOrder?.routing?.shopsPerRound ?? EXPRESS_SHOPS_PER_ROUND,
    keepTryingNearbyMinutes: order?.expressOrder?.routing?.keepTryingNearbyMinutes ?? EXPRESS_KEEP_TRYING_MS / 60000 };
}

export function expressCheckoutFeeSchedule(settings) {
  const rules = expressCheckoutSettings(settings);
  return expressFeeSchedule({ minimumMinor: rules.feeMinimumMinor, rateBps: rules.feeRateBps, roundTotalUpToMinor: rules.roundTotalUpTo50Centavos ? 50 : 1 });
}

export function publicExpressFeeRule(schedule) {
  return { minimumMinor: schedule.minimumMinor, rateBasisPoints: schedule.rateBps, roundTotalUpToMinor: schedule.roundTotalUpToMinor };
}

// Manual QR review has its own daily Manila window, independent of
// shop and artwork-review calendars. Manila is UTC+8 year round.
function nextManualReview(rules, at) {
  const offset = 8 * 3600000;
  const local = new Date(Date.parse(at) + offset);
  const minute = local.getUTCHours() * 60 + local.getUTCMinutes();
  const opens = minutesOf(rules.manualQrReviewOpens);
  const closes = minutesOf(rules.manualQrReviewCloses);
  if (minute >= opens && minute < closes) return null;
  if (minute >= closes) local.setUTCDate(local.getUTCDate() + 1);
  local.setUTCHours(0, opens, 0, 0);
  return new Date(local.getTime() - offset).toISOString();
}

export function manualReviewOpen(settings, at) {
  return nextManualReview(expressCheckoutSettings(settings), at) === null;
}

export function expressQrTiming(settings, amountMinor, at, home = false) {
  const rules = expressCheckoutSettings(settings);
  const instant = rules.paymentConfirmation === 'gateway' || amountMinor <= rules.manualQrInstantMaxMinor;
  // A home printer cannot take an above-limit job even during review hours.
  return { instant, qrOpensAt: instant || home ? null : nextManualReview(rules, at) };
}

export const isAcceptFirst = order => order?.orderType === 'express' && order.expressOrder?.acceptFlow === 2;
export const isHomePrinterOrder = order => Boolean(order?.homePrinter && order.homePrinter.supplierId === order.supplierId);

/** Home printers are capped while QR is confirmed by hand; checked on the client's total. */
export function homePrinterLimitMinor(settings) {
  const rules = expressCheckoutSettings(settings);
  return rules.paymentConfirmation === 'manual' ? rules.manualQrInstantMaxMinor : null;
}

/** The voucher pays part of the shop's own share. Counter cash would hand the shop too little, and
 * GRIDGO has no way to pay it the rest, so this order is paid by QR only. */
export const voucherPaysShop = order => (order?.voucherSupplierMinor || 0) > 0;

// Use the order's own facts for both newly computed and previously saved payment windows.
export function restrictPaymentOptions(order, options) {
  const reason = isReviewData(order) ? 'review_data_money_forbidden' : order?.bigOrderDecision?.isBigOrder ? 'big_order_online_only'
    : voucherPaysShop(order) ? 'voucher_qr_only' : null;
  if (!reason || !options) return options;
  // A shop or platform rule that already closed cash keeps its own reason; review orders always show theirs.
  const methods = options.methods.map(option => option.method === 'cash_at_pickup' && (option.available || isReviewData(order))
    ? { ...option, available: false, reason } : option);
  return { ...options, methods, defaultMethod: methods.find(option => option.available)?.method ?? null };
}

/**
 * The payment choices shown after the shop accepts. Cash at pickup is the default
 * only where cash payments are switched on (platform cash switch and the shop's
 * counter-cash policy) and never for a home printer. QR above the instant limit
 * needs a person, so it is offered only during review hours.
 */
export function expressPaymentOptions(store, order, client, at) {
  const rules = expressCheckoutSettings(store.settings);
  const amountMinor = order.payments?.initial?.amountMinor ?? order.totalMinor;
  const home = isHomePrinterOrder(order);
  const cash = cashSettings(store.settings);
  const cashReason = home ? 'home_printer_qr_only'
    : order.fulfillmentMode !== 'pickup' ? 'cash_pickup_only'
      : cash.enabled !== true ? 'cash_disabled'
        : !shopMoneyPolicy(store, order.supplierId).counterCashEnabled ? 'shop_cash_disabled'
          : client?.accountType !== 'individual' ? 'cash_individual_only'
            : !(amountMinor < cash.limitMinor) ? 'cash_limit_exceeded'
              : amountMinor <= 0 ? 'cash_payment_not_required' : null;
  const { instant, qrOpensAt } = expressQrTiming(store.settings, amountMinor, at, home);
  const qrReason = amountMinor <= 0 ? 'payment_not_required'
    : home && !instant ? 'home_printer_order_limit'
      : qrOpensAt ? 'manual_review_closed' : null;
  const methods = [
    { method: 'cash_at_pickup', available: cashReason === null, reason: cashReason },
    { method: 'qr_ph', available: qrReason === null, reason: qrReason, confirmation: rules.paymentConfirmation,
      shopStartsOnReceipt: instant, reviewMinutes: instant ? null : rules.manualQrReviewMinutes,
      instantMaxMinor: rules.paymentConfirmation === 'manual' ? rules.manualQrInstantMaxMinor : null,
      reviewHours: { opens: rules.manualQrReviewOpens, closes: rules.manualQrReviewCloses, timeZone: 'Asia/Manila' } },
  ];
  const preferred = methods.find(row => row.available)?.method ?? null;
  return restrictPaymentOptions(order, { amountMinor, payBy: order.expressOrder?.payBy ?? null, defaultMethod: preferred, methods });
}

/** Canonical resolved accept-first offers shared by rankings and performance.
 * Periods use assignment time; outcomes must already have happened at the cutoff.
 * An unswept offer expiry is a miss, never an open offer forever. */
export function expressOfferOutcomes(store, supplierId, at, { since = Date.parse(at) - 30 * 86400000, until = Date.parse(at) + 1 } = {}) {
  const cutoff = Date.parse(at);
  const rows = [];
  for (const order of store.orders || []) {
    const offer = order.shopAcceptance;
    if (!isAcceptFirst(order) || order.reviewData === true || order.removedAt || offer?.supplierId !== supplierId) continue;
    // A pre-agreed checkout sent no order offer. Counting only requests
    // that reached checkout would add successes without the refusals.
    if (order.expressOrder.agreementSource || ['agreed', 'lowered'].includes(order.expressOrder.priceDiscussion?.status)) continue;
    const assigned = Date.parse(offer.assignedAt);
    if (!(assigned >= since && assigned < until && assigned <= cutoff)) continue;
    let status = offer.status;
    let answerAt = status === 'accepted' ? offer.acceptedAt
      : order.expressOrder.events?.find(event => event.state === status && event.supplierId === supplierId && Date.parse(event.at) >= assigned)?.at;
    if (status === 'pending' && order.state === 'supplier_assigned' && Date.parse(offer.deadlineAt) <= cutoff) status = 'timed_out';
    if (status === 'timed_out') answerAt = offer.deadlineAt;
    if (!['accepted', 'declined', 'timed_out'].includes(status)) continue;
    // CEO Q11: an unanswered knock to a closed shop never counts as a missed job or triggers the missed-job pause.
    if (order.expressOrder?.knock && status === 'timed_out') continue;
    // Historical legacy rows sometimes have no answer timestamp. They still
    // count in acceptance; missing timing evidence earns no speed credit.
    if (answerAt && Date.parse(answerAt) > cutoff) continue;
    const elapsed = Date.parse(answerAt) - assigned;
    rows.push({ order, status, answerSeconds: elapsed >= 0 ? Math.min(60, elapsed / 1000) : null });
  }
  return rows;
}

/** Same 30-day accept rate for shop summaries, performance and missed-job policy.
 * An explicit period lets the leaderboard consume the identical offer rules. */
export function expressAcceptRate(store, supplierId, at, period) {
  const row = { ...(period ? {} : { windowDays: 30 }), offered: 0, accepted: 0, declined: 0, timedOut: 0, rate: null };
  for (const offer of expressOfferOutcomes(store, supplierId, at, period)) {
    row.offered++;
    row[{ accepted: 'accepted', declined: 'declined', timed_out: 'timedOut' }[offer.status]]++;
  }
  if (row.offered) row.rate = Number((row.accepted / row.offered).toFixed(4));
  return row;
}

/** Actual answers in the last 30 days; a timeout is not an answer. */
export function expressAnswerTime(store, supplierId, at) {
  const samples = expressOfferOutcomes(store, supplierId, at)
    .filter(offer => offer.status !== 'timed_out' && Number.isFinite(offer.answerSeconds));
  return { averageAnswerSeconds: samples.length ? Math.round(samples.reduce((sum, offer) => sum + offer.answerSeconds, 0) / samples.length) : null,
    answerTimeSampleCount: samples.length, answerTimeWindowDays: 30 };
}
