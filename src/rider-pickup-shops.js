import { approvedCatalogView } from './catalog-review-state.js';
import { canReceiveDeliveryInquiry } from './express-ask-price.js';
import { expressProductListing } from './express-orders.js';
import { expressPriceProducts, listingExpress } from './express.js';
import { expressAvailability } from './shop-availability.js';
import { catalogItemBlockers } from './supplier-catalog.js';
import { supplierMatchBlockersFor } from './supplier-eligibility.js';

// The catalog route already scoped this graph to the rider's visibility and review pool.
export function riderPickupShops(source, rider, at) {
  const store = approvedCatalogView(source);
  const blockers = supplierMatchBlockersFor(store, at);
  const products = expressPriceProducts();
  const shops = [];
  for (const profile of store.supplierProfiles) {
    const { userId: supplierId, shopName, shop } = profile;
    if (profile.homePrinter || profile.supplierType === 'home' || !shop
      || !Number.isFinite(shop.lat) || !Number.isFinite(shop.lng) || blockers(supplierId, profile).length) continue;
    const delivery = expressAvailability(profile, store.settings, at, 'delivery');
    const listed = store.catalogItems.some(item => {
      if (item.supplierId !== supplierId) return false;
      const express = Boolean(delivery) && listingExpress(item)
        && products.some(product => expressProductListing(item, product.type) && (!delivery.nightWindow || product.nightAllowed));
      return !catalogItemBlockers(store, item, { publicOnly: true, at, express }).length;
    });
    if (listed || canReceiveDeliveryInquiry(store, profile, rider, at, blockers)) {
      shops.push({ supplierId, shopName: shopName?.trim() || 'Shop', shop: { lat: shop.lat, lng: shop.lng, label: shop.label } });
    }
  }
  return shops.sort((a, b) => a.supplierId.localeCompare(b.supplierId));
}
