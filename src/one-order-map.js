import { paperHidden, paperRestriction } from './paper-eligibility.js';
import { approvalSnapshotSha256 as hash } from './approval-proof.js';
import { flowChoices, listingChoicesForDate, calendarFacts, closedReason, dayStart } from './one-order-calendar.js';
import { fail } from './order-flow-catalog.js';
import { expressPoint } from './express-orders.js';
import { publicPreference } from './order-match-routes.js';
import { capabilityScore } from './order-match.js';
import { recentLapseQualityPenalty } from './production-penalties.js';
import { performanceTopPick } from './supplier-performance-policy.js';
import { supplierVerified } from './supplier-verification.js';
import { schedulingDay } from './operating-hours.js';
import { shopHoursStatus } from './shop-hours.js';
import { distanceMetersBetween } from './operational-model.js';
import { gridgoOfficePoint } from './gridgo-office.js';
import { publicShopRating } from './shop-rating.js';

const reasons = { speed: 'Ready sooner', distance: 'Closer to you', quality: 'Higher quality score', cost: 'Lower printing total' };
const defaults = ['speed', 'distance', 'quality', 'cost'];

// Superlatives compare all selectable cards, including those subject to a
// Top Pick restriction. A quality score is not necessarily a public rating.
function pickReasons([winner, ...others], ranking, mode) {
  const { card } = winner;
  const facts = { speed: mode === 'now' ? 'Can print today' : 'Can meet your date' };
  if (others.length) {
    if (!card.distanceApproximate && others.every(c => !c.card.distanceApproximate && c.distance > winner.distance)) {
      facts.distance = 'Nearest';
    }
    if (card.rating && others.every(c => c.card.rating && c.card.rating.average < card.rating.average)) {
      facts.quality = 'Top rated';
    }
    if (card.cheapestEligible !== false && others.every(c => c.cost > winner.cost)) facts.cost = 'Lowest printing total';
  }
  return ranking.map(key => facts[key]).filter(Boolean).slice(0, 3);
}

function unavailable(store, job, row, origin, verified, reason) {
  const { item: { supplierId }, profile: p } = row;
  const home = !!p.homePrinter || p.supplierType === 'home';
  const distance = distanceMetersBetween(origin, p.shop);
  const isOpenNow = shopHoursStatus(p, store.settings, job.at).isOpenNow;
  return { supplierId, verified, printerType: home ? 'home' : 'shop',
    name: home ? p.barangay || p.homePrinter?.barangay || 'Barangay unavailable' : p.shopName,
    location: home ? null : { lat: p.shop.lat, lng: p.shop.lng }, address: home ? '' : p.shop.label,
    distanceMeters: home ? Math.max(500, Math.ceil(distance / 500) * 500) : distance, distanceApproximate: home,
    rating: publicShopRating(store, supplierId), isOpenNow, selectable: false,
    unavailabilityReason: isOpenNow ? reason : 'shop_closed' };
}

// Internal choices contain cart and supplier facts. Only the explicit body
// crosses the route boundary. Send repeats this calculation under the lock.
export function printerMap(store, job, body, id, excluded = new Set(), { allowPendingOutput = true } = {}) {
  const { mode, verifiedOnly = false } = body;
  if (!['now', 'dated'].includes(mode) || typeof verifiedOnly !== 'boolean') fail('invalid_request', 400);
  const today = schedulingDay(job.at);
  const date = mode === 'now' ? today : body.date;
  dayStart(date);
  if (date < today || (mode === 'dated' && closedReason(store, date, job.at))) fail('invalid_request_date', 400);
  const origin = body.origin == null ? gridgoOfficePoint() : expressPoint(body.origin);
  const saved = publicPreference(store, job.client.id);
  const ranking = saved.version ? saved.ranking : defaults;
  const visible = job.listings.filter(({ item: { supplierId } }) => supplierId !== job.client.id
    && !excluded.has(supplierId) && (!verifiedOnly || supplierVerified(store, supplierId)));
  const filteredJob = { ...job, listings: visible };
  const dated = flowChoices(store, filteredJob, id, origin, true, { allowPendingOutput });
  const choices = mode === 'now' && job.print.express ? flowChoices(store, filteredJob, id, origin, false, { allowPendingOutput }) : dated;
  const candidates = new Map(), disabled = new Map(), hidden = new Map();
  function difference(a, b) {
    return ranking.find(key => a[key] !== b[key]);
  }
  function compare(a, b) {
    const factor = difference(a, b);
    return Number(a.hidden) - Number(b.hidden) || (factor ? a[factor] - b[factor] : 0)
      || a.card.supplierId.localeCompare(b.card.supplierId)
      || a.choice.selection.itemId.localeCompare(b.choice.selection.itemId)
      || String(a.choice.selection.speedTierId).localeCompare(String(b.choice.selection.speedTierId));
  }
  for (const row of visible) {
    const { item, listing } = row;
    const { supplierId } = item;
    const verified = supplierVerified(store, supplierId);
    const options = choices.filter(c => c.selection.itemId === item.id);
    if (job.paperPreview && !options.length) {
      const specs = job.job.specs;
      const box = item.templateData.expressBoxes?.[specs.box];
      const paper = (box?.sizes || box?.papers)?.[0];
      const reason = paper && paperRestriction(store,supplierId,{...specs,paper,productType:job.print.express});
      hidden.set(supplierId,reason || 'price_missing');
      continue;
    }
    const meets = listingChoicesForDate(options, date);
    const canPrintNow = mode !== 'now' || job.print.express;
    if (!canPrintNow || !meets.length) {
      const reason = !canPrintNow ? 'express_unavailable' : options.length ? 'deadline_not_met' : 'specs_unavailable';
      disabled.set(supplierId, unavailable(store, job, row, origin, verified, reason));
      continue;
    }
    for (const choice of meets) {
      const { priced, readyBy, rush, priceMinor, selection } = choice;
      const { speedTierId } = selection;
      const selectionToken = hash([job.client.id, job.print.serviceId, job.job.specs, job.job.quantity,
        job.job.files.map(f => f.file.fileId), job.job.links, job.job.measurement, job.job.sizeOverrideFileIds,
        job.job.sizeCounts, job.job.specialInstructions, mode, date, supplierId, item.id, item.version,
        speedTierId, priceMinor, ...(priced.card.priceSource ? [priced.card.priceSource] : [])]);
      const card = { ...priced.card, readyAt: readyBy, verified, rush, speedTierId, selectionToken,
        price: { totalMinor: priceMinor }, unavailabilityReason: null };
      const candidate = { choice, card, hidden: performanceTopPick(store, supplierId, job.at).hidden,
        speed: Date.parse(readyBy), distance: card.distanceMeters, cost: priceMinor,
        quality: -Math.max(0, capabilityScore(store, supplierId, [listing]) - recentLapseQualityPenalty(store, supplierId, job.at)) };
      if (!candidates.has(supplierId) || compare(candidate, candidates.get(supplierId)) < 0) candidates.set(supplierId, candidate);
    }
  }
  const sorted = [...candidates.values()].sort(compare);
  const [winner, next] = sorted;
  const deciding = next && next.hidden === winner.hidden ? difference(winner, next) ?? null : null;
  const factor = deciding === 'cost' && winner.card.cheapestEligible === false ? null : deciding;
  const pick = winner ? { supplierId: winner.card.supplierId, factor, reason: reasons[factor] ?? 'Can meet your date',
    reasons: pickReasons(sorted, ranking, mode) } : null;
  const shops = sorted.map(c => c.card).concat([...disabled.values()].filter(c => !candidates.has(c.supplierId)));
  const { earliestDay, earliestSecuredDay } = calendarFacts(store, job, dated);
  for (const shop of shops) hidden.delete(shop.supplierId);
  return { candidates, date, body: { shops, pick, ranking, earliestDay, earliestSecuredDay,
    ...(job.paperPreview ? {paperHidden:paperHidden(hidden)} : {}) } };
}
