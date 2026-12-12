import { approvedCatalogView } from './catalog-review-state.js';
import { expressFlag } from './add-products-express.js';
import { AvailabilityError, defaultShopSchedule, isOpenAt, validateShopSchedule, weeklyWindows } from './availability.js';
import { closedCardKnock, knockEligibility, knockRefusal, nextOpeningFrom } from './express-knocks.js';
import { expressProductListing } from './express-orders.js';
import { expressShopLogo } from './express-shop-facts.js';
import { homePrinterStatus } from './home-printers.js';
import { distanceMetersBetween } from './operational-model.js';
import { isQuoteListing } from './quote-listings.js';
import { releaseSwitch } from './release-switches.js';
import { sameReviewData } from './review-data.js';
import { expressAvailability, nightWindow, shopPaused } from './shop-availability.js';
import { shopHoursStatus } from './shop-hours.js';
import { shopVisibleTo } from './shop-map-visibility.js';
import { catalogItemBlockers } from './supplier-catalog.js';
import { supplierMatchBlockersFor } from './supplier-eligibility.js';
import { supplierVerified } from './supplier-verification.js';

export const closedShopPriceEnabled = settings => releaseSwitch(settings, 'closedShopPrice').enabled === true;

/** The pre-upload directory may also pass through the shared home redactor,
 * which adds presentation fields for full shop cards. Keep this wire allowlist. */
export function publicExpressLocation(shop) {
  const home = shop.printerType === 'home';
  return { supplierId: shop.supplierId, name: home ? shop.barangay : shop.name, printerType: shop.printerType,
    barangay: shop.barangay ?? null, location: home ? null : shop.location,
    availability: shop.unavailableReason ?? shop.availability ?? (shop.askPrice ? 'product_not_offered' : 'open') };
}

export function outsideNearbyDelivery(options, shop) {
  return options.sort === 'nearby' && options.fulfillmentMode === 'delivery' && shop.zone?.code === null;
}

/**
 * Closed only because of the shop's own weekly hours or a closed day (api#597,
 * Knock decision Q3). Never true for manual close, pauses, missed-job pauses,
 * or a home printer closed by GRIDGO's delivery hours rather than its own.
 */
export function closedByHours(profile, at) {
  if (!profile || profile.isClosed === true || shopPaused(profile, at) || profile.expressEnabled === false) return false;
  if (profile.homePrinter) {
    return Boolean(profile.homePrinter.online && profile.homePrinter.onboardingLiveAt && profile.schedule && !isOpenAt(profile.schedule, at));
  }
  return !nightWindow(profile, at) && !isOpenAt(profile.schedule || defaultShopSchedule(), at);
}

/**
 * The shop's weekly hours for the closed card's "Hours" line, grouped: one row
 * per distinct window with its weekdays (0 = Sunday), minutes after Manila
 * midnight, so "Mon–Sat, 8:00 AM–5:00 PM" is one row. Days in no row are
 * closed. Null for a home printer (its hours stay private, as on the priced
 * closed card) or invalid hours.
 */
export function weeklyHoursSummary(profile) {
  if (profile.homePrinter) return null;
  const schedule = profile.schedule || defaultShopSchedule();
  try { validateShopSchedule(schedule); }
  catch (error) { if (error instanceof AvailabilityError) return null; throw error; }
  const rows = new Map();
  for (const weekday of [0, 1, 2, 3, 4, 5, 6]) {
    for (const { opensMinute, closesMinute } of weeklyWindows(schedule, weekday)) {
      const key = `${opensMinute}-${closesMinute}`;
      if (!rows.has(key)) rows.set(key, { days: [], opensMinute, closesMinute });
      rows.get(key).days.push(weekday);
    }
  }
  return [...rows.values()];
}

/**
 * Knock's closed card facts (api#583 piece S7), only for a client's read with
 * the `knock` switch on (`knocks` is then readerKnockState). The opening time
 * is the weekly hours' and never shown for a hold the map folds into closed
 * (manual close, pauses, missed jobs, fees): those read `null`.
 */
function knockCardFacts(store, user, profile, options, at, blockers, knocks) {
  const verdict = knockEligibility(store, { client: user, supplierId: profile.userId, productType: options.productType || 'documents',
    fulfillmentMode: options.fulfillmentMode, at, blockers });
  const knock = closedCardKnock(knocks, verdict, profile.userId, at);
  const folded = !verdict.eligible && ['shop_not_knockable', 'shop_open'].includes(knockRefusal(verdict.reason).code);
  return { nextOpeningAt: !folded && closedByHours(profile, at) ? nextOpeningFrom(profile, at) : null,
    weeklyHours: weeklyHoursSummary(profile), knock };
}

function unavailableReason(store, profile, listings, options, at, candidate, blockers, splitClosed) {
  if (profile.expressEnabled === false || !listings.some(item => expressFlag(store.settings, item))) return 'express_off';
  const home = profile.homePrinter ? homePrinterStatus(store, profile, at) : null;
  if (home && options.fulfillmentMode !== 'delivery' && !home.allowHomePickup) return 'product_not_offered';
  if (!splitClosed) {
    if (home?.newOrdersPaused || candidate?.selectable === false || !expressAvailability(profile, store.settings, at, options.fulfillmentMode)
      || blockers(profile.userId, profile).some(code => ['shop_missed_jobs', 'shop_payment_overdue'].includes(code))) {
      return 'closed_now';
    }
    return candidate && outsideNearbyDelivery(options, candidate) ? 'too_far_for_delivery' : 'product_not_offered';
  }
  // Never reveal which hold keeps a shop off Express: manual close, pause,
  // missed jobs, overdue fees and every other standing blocker read as on_hold.
  const codes = blockers(profile.userId, profile);
  if (home?.newOrdersPaused || profile.isClosed === true || shopPaused(profile, at) || codes.length > 0) {
    return 'on_hold';
  }
  if (candidate && outsideNearbyDelivery(options, candidate)) return 'too_far_for_delivery';
  if (closedByHours(profile, at)) return 'closed_hours';
  if (candidate?.selectable === false || !expressAvailability(profile, store.settings, at, options.fulfillmentMode)) {
    return 'on_hold';
  }
  return 'product_not_offered';
}

/** These pins advertise public listings in the requested product family. */
export function appendUnavailableExpressShops(source, user, options, at, read, candidates, quoted, { priceClosedShop = null, knocks = null, capacityBlocked = null } = {}) {
  const store = approvedCatalogView(source);
  const splitClosed = closedShopPriceEnabled(store.settings);
  const available = read.shops.map(shop => ({ ...shop, expressAvailable: true }));
  // A nearby/type filter may have omitted a shop that successfully quoted an
  // order. Keep that filter effective instead of converting the shop to a pin.
  const priced = new Set(quoted.map(shop => shop.supplierId));
  const candidateById = new Map(candidates.map(row => [row.supplierId, row]));
  const owners = new Map((store.users || []).map(row => [row.id, row]));
  const approved = new Set((store.approvalCases || []).filter(row => row.kind === 'supplier' && row.status === 'approved').map(row => row.userId));
  const blockers = supplierMatchBlockersFor(store, at);
  const unavailable = [];

  for (const profile of store.supplierProfiles || []) {
    const supplierId = profile.userId;
    const owner = owners.get(supplierId);
    if (priced.has(supplierId) || !approved.has(supplierId) || !owner || !sameReviewData(user, owner)
      || !shopVisibleTo(profile, user) || !Number.isFinite(profile.shop?.lat) || !Number.isFinite(profile.shop?.lng)) continue;
    const home = Boolean(profile.homePrinter) || profile.supplierType === 'home';
    const verified = supplierVerified(store, supplierId);
    if ((options.shopsOnly && home) || (options.verifiedOnly && !verified)) continue;
    const listings = (store.catalogItems || []).filter(item => item.supplierId === supplierId
      && expressProductListing(item, options.productType) && !isQuoteListing(item)
      && !catalogItemBlockers(store, item, { publicOnly: true, at, express: true }).length);
    if (!listings.length) continue;

    const candidate = candidateById.get(supplierId);
    const distance = distanceMetersBetween(options.location, profile.shop);
    const barangay = home ? profile.barangay || profile.homePrinter?.barangay || 'Barangay unavailable' : null;
    const roundedDistance = home ? Math.max(500, Math.ceil(distance / 500) * 500) : distance;
    let reason = unavailableReason(store, profile, listings, options, at, candidate, blockers, splitClosed);
    // Only a real capacity refusal can replace the generic listing fallback.
    if (reason === 'product_not_offered' && capacityBlocked?.has(supplierId)) reason = 'express_night_capacity';
    // With the switch off (knocks null) the cards stay byte for byte as before.
    const knockFacts = knocks && ['closed_now', 'closed_hours'].includes(reason)
      ? knockCardFacts(store, user, profile, options, at, blockers, knocks) : null;

    if (splitClosed && reason === 'closed_hours' && priceClosedShop) {
      const pricedClosed = candidate ? priceClosedShop(candidate) : null;
      if (pricedClosed) {
        const hours = shopHoursStatus(profile, store.settings, at);
        unavailable.push({
          ...pricedClosed,
          expressAvailable: false,
          selectable: false,
          isOpenNow: false,
          openStatus: 'closed',
          readyAt: null,
          closedPrice: true,
          unavailableReason: 'closed_hours',
          nextOpeningAt: hours.nextOpeningAt,
          ...(knockFacts ? { weeklyHours: knockFacts.weeklyHours, knock: knockFacts.knock } : {}),
          ...(home ? {
            printerType: 'home',
            barangay,
            name: barangay,
            address: barangay,
            location: null,
            logo: null,
            distanceMeters: roundedDistance,
            distanceApproximate: true,
          } : { hours }),
        });
        continue;
      }
      reason = 'product_not_offered';
    }
    const closedCard = knockFacts && reason !== 'product_not_offered' ? knockFacts : null;

    unavailable.push({ supplierId, verified, verificationLevel: verified ? 'verified' : 'starter',
      printerType: home ? 'home' : 'shop', barangay, catalogItemIds: [],
      name: home ? barangay : profile.shopName || 'Shop', address: home ? barangay : profile.shop.label || '',
      location: home ? null : structuredClone(profile.shop),
      distanceMeters: roundedDistance, distanceApproximate: home,
      logo: expressShopLogo(store, supplierId, home),
      expressAvailable: false, selectable: false, unavailableReason: reason,
      ...(closedCard || {}),
    });
  }
  unavailable.sort((a, b) => a.distanceMeters - b.distanceMeters || a.supplierId.localeCompare(b.supplierId));
  return { ...read, shops: [...available, ...unavailable] };
}
