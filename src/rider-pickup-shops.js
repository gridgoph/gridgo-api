import { approvedCatalogView } from './catalog-review-state.js';
import { supplierVerified } from './supplier-verification.js';
import { expressProductListing } from './express-orders.js';
import { expressPriceProducts, listingExpress } from './express.js';
import { expressAvailability } from './shop-availability.js';
import { catalogItemBlockers } from './supplier-catalog.js';
import { supplierMatchBlockersFor } from './supplier-eligibility.js';

// The catalog route already scoped this graph to the rider's visibility and review pool.
export function riderPickupShops(source, at) {
  const store = approvedCatalogView(source);
  const blockers = supplierMatchBlockersFor(store, at);
  const products = expressPriceProducts();
  const itemsBySupplier = new Map();
  for (const item of store.catalogItems) {
    if (!itemsBySupplier.has(item.supplierId)) itemsBySupplier.set(item.supplierId, []);
    itemsBySupplier.get(item.supplierId).push(item);
  }
  const shops = [];
  for (const profile of store.supplierProfiles) {
    const { userId: supplierId, shopName, shop } = profile;
    if (profile.homePrinter || profile.supplierType === 'home' || !supplierVerified(store, supplierId) || !shop
      || !Number.isFinite(shop.lat) || !Number.isFinite(shop.lng) || blockers(supplierId, profile).length) continue;
    const delivery = expressAvailability(profile, store.settings, at, 'delivery');
    const listed = itemsBySupplier.get(supplierId)?.some(item => {
      const express = Boolean(delivery) && listingExpress(item)
        && products.some(product => expressProductListing(item, product.type) && (!delivery.nightWindow || product.nightAllowed));
      return !catalogItemBlockers(store, item, { publicOnly: true, at, express }).length;
    });
    if (listed) {
      shops.push({ supplierId, shopName: shopName?.trim() || 'Shop', shop: { lat: shop.lat, lng: shop.lng, label: shop.label } });
    }
  }
  return shops;
}
