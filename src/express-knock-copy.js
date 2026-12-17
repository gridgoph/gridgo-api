/**
 * Approved copy for Knock notifications (api#583, CEO decisions 7–8 Dec 2026).
 *
 * Leaf module so both `express-knocks.js` and `express-accept-first.js` share
 * the exact same wording without a circular import. Nothing here ever accepts
 * or returns client identity, file names, locations or money.
 */
import { planSizeLabel } from './express-print.js';

const PLAN_TYPES = { whiteprint: 'Whiteprint', blue_ink: 'Blue ink', blue_paper: 'Blue paper' };
const DOCUMENT_PAPERS = { a4: 'A4', a3: 'A3', short: 'Short', long: 'Long' };
const count = (n, one, many) => `${n} ${n === 1 ? one : many}`;

function distanceWords(meters) {
  if (meters < 1000) return `${meters} m`;
  return `${String(Math.round(meters / 100) / 10).replace(/\.0$/, '')} km`;
}

/** Live display name a client may see for a shop (home printers show barangay only). */
export function knockShopName(profile) {
  if (profile?.homePrinter) return profile.homePrinter.barangay || 'Barangay unavailable';
  return profile?.shopName || 'Shop';
}

function itemSummary(productType, item) {
  if (productType === 'plans') {
    const type = PLAN_TYPES[item.planType] || 'Whiteprint';
    return `${count(item.quantity, 'sheet', 'sheets')} ${planSizeLabel(item.paper)} ${type}`;
  }
  const paper = DOCUMENT_PAPERS[item.paper] || String(item.paper || '').toUpperCase();
  const colour = item.colour === 'bw' ? 'B&W' : 'colour';
  return `${count(item.quantity, 'page', 'pages')} ${paper} ${colour}`;
}

/** Concise job facts for a single knock lock-screen push: product, size, colour, quantity. */
export function knockJobSummary(facts) {
  const productType = facts?.productType === 'plans' ? 'plans' : 'documents';
  const items = Array.isArray(facts?.items) ? facts.items : [];
  if (!items.length) return productType === 'plans' ? 'Plans' : 'Documents';
  const named = items.slice(0, 3).map(item => itemSummary(productType, item));
  const more = items.length - named.length;
  return more > 0 ? `${named.join(', ')} and ${more} more` : named.join(', ');
}

/**
 * Screen 3 of the report (api#583), with CEO Q7 ("now" for every Express job).
 * One knock gives the single-job push; two or more unanswered knocks replace
 * it with one counted grouped notice under the same collapse key.
 */
export function expressKnockCopy(waiting) {
  if (waiting.length === 1) {
    const [knock] = waiting;
    const facts = knock.facts || knock.job;
    const distance = knock.distanceMeters ?? knock.distance_meters ?? 0;
    const fulfillment = facts?.fulfillmentMode === 'delivery' ? 'delivery' : 'pick up';
    return {
      title: 'A client is knocking: can you take this job?',
      body: `${knockJobSummary(facts)} · ${fulfillment} now · ${distanceWords(distance)} away. You're closed, so only you got this.`,
    };
  }
  const hasPlans = waiting.some(k => (k.facts || k.job)?.productType === 'plans');
  const hasDocs = waiting.some(k => (k.facts || k.job)?.productType !== 'plans');
  const products = hasPlans && hasDocs ? 'Plans and documents' : hasPlans ? 'Plans' : 'Documents';
  const hasPickup = waiting.some(k => (k.facts || k.job)?.fulfillmentMode !== 'delivery');
  const hasDelivery = waiting.some(k => (k.facts || k.job)?.fulfillmentMode === 'delivery');
  const fulfillment = hasPickup && hasDelivery ? 'pick up and delivery' : hasDelivery ? 'all delivery' : 'all pick up';
  return {
    title: `${waiting.length} clients are knocking`,
    body: `${products}, ${fulfillment}. Open GRIDGO to see each job.`,
  };
}

/**
 * The inbox/push notice the client gets when the shop answers or does not
 * answer in time (approved copy: CEO Q8 and Q11). Push data stays the
 * allowlist (`notificationId`, `type`, `at`; `orderId` once an order exists).
 */
export function knockAnswerNotice({ status, shopName }) {
  if (status === 'accepted') return { type: 'express_knock_answer', title: `${shopName} can take it`, body: '' };
  if (status === 'declined') return { type: 'express_knock_answer', title: `${shopName} can't take it today`, body: '' };
  if (status === 'expired' || status === 'missed') {
    return {
      type: 'express_knock_answer',
      title: `${shopName} didn't answer in time`,
      body: 'Try another shop or order the regular way. Nothing was charged.',
    };
  }
  return null;
}
