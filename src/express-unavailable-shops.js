import { approvedCatalogView } from './catalog-review-state.js';
import { expressProductListing } from './express-orders.js';
import { expressShopLogo } from './express-shop-facts.js';
import { homePrinterStatus } from './home-printers.js';
import { distanceMetersBetween } from './operational-model.js';
import { isQuoteListing } from './quote-listings.js';
import { sameReviewData } from './review-data.js';
import { expressAvailability } from './shop-availability.js';
import { shopVisibleTo } from './shop-map-visibility.js';
import { catalogItemBlockers } from './supplier-catalog.js';
import { supplierMatchBlockersFor } from './supplier-eligibility.js';
import { supplierVerified } from './supplier-verification.js';

export function outsideNearbyDelivery(options, shop) {
  return options.sort === 'nearby' && options.fulfillmentMode === 'delivery' && shop.zone?.code === null;
}

function unavailableReason(store, profile, listings, options, at, candidate, blockers) {
  if (profile.expressEnabled === false) return 'express_off';
  const offered = listings.filter(item => expressProductListing(item, options.productType));
  if (!offered.length) return 'product_not_offered';
  if (!offered.some(item => item.express === true)) return 'express_off';
  const home = profile.homePrinter ? homePrinterStatus(store, profile, at) : null;
  if (home && options.fulfillmentMode !== 'delivery' && !home.allowHomePickup) return 'product_not_offered';
  if (home?.newOrdersPaused || candidate?.selectable === false || !expressAvailability(profile, store.settings, at, options.fulfillmentMode)
    || blockers(profile.userId, profile).some(code => ['shop_missed_jobs', 'shop_payment_overdue'].includes(code))) {
    return 'closed_now';
  }
  return candidate && outsideNearbyDelivery(options, candidate) ? 'too_far_for_delivery' : 'product_not_offered';
}

/** These pins advertise the ordinary catalogue. They carry no Express quote or listing IDs. */
export function appendUnavailableExpressShops(source, user, options, at, read, candidates, quoted) {
  const store = approvedCatalogView(source);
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
    const listings = (store.catalogItems || []).filter(item => item.supplierId === supplierId && !isQuoteListing(item)
      && !catalogItemBlockers(store, item, { publicOnly: true, at }).length);
    if (!listings.length) continue;

    const reason = unavailableReason(store, profile, listings, options, at, candidateById.get(supplierId), blockers);
    const distance = distanceMetersBetween(options.location, profile.shop);
    const barangay = home ? profile.barangay || profile.homePrinter?.barangay || 'Barangay unavailable' : null;
    unavailable.push({ supplierId, verified, verificationLevel: verified ? 'verified' : 'starter',
      printerType: home ? 'home' : 'shop', barangay, catalogItemIds: [],
      name: home ? barangay : profile.shopName || 'Shop', address: home ? barangay : profile.shop.label || '',
      location: home ? null : structuredClone(profile.shop),
      distanceMeters: home ? Math.max(500, Math.ceil(distance / 500) * 500) : distance, distanceApproximate: home,
      logo: expressShopLogo(store, supplierId, home),
      expressAvailable: false, selectable: false, unavailableReason: reason,
    });
  }
  unavailable.sort((a, b) => a.distanceMeters - b.distanceMeters || a.supplierId.localeCompare(b.supplierId));
  return { ...read, shops: [...available, ...unavailable] };
}
