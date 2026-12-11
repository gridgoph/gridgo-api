import { releaseSwitch } from './release-switches.js';
import { approvedCatalogView } from './catalog-review-state.js';
import { sameReviewData, reportOrderAllowed } from './review-data.js';
import { shopVisibleTo } from './shop-map-visibility.js';
import { supplierAccountIsActive, supplierMatchBlockersFor } from './supplier-eligibility.js';
import { supplierVerified } from './supplier-verification.js';
import {
  catalogItemBlockers,
  clientMoneyMinor,
  effectiveAcceptedFormats,
  minimumCatalogPrice,
} from './supplier-catalog.js';
import { expressFlag, isTableExpressItem, tableListingTakesPartInExpress } from './add-products-express.js';
import { isQuoteListing } from './quote-listings.js';
import { resolveCategoryCode } from './taxonomy.js';
import { distanceMetersBetween } from './operational-model.js';
import { homePrinterStatus } from './home-printers.js';
import { shopHoursStatus } from './shop-hours.js';
import { expressAvailability, manilaDay, nightWindow, shopPaused } from './shop-availability.js';
import { shopMoneyPaused } from './shop-money-policy.js';
import { AvailabilityError, defaultShopSchedule, isOpenAt, openStretchEnd, weeklyWindows } from './availability.js';
import {
  minimumReviewsForRating,
  reviewPrivateLabels,
  reviewTags,
  reviewerName,
  visibleReviewComment,
} from './shop-rating.js';
import { reviewSubject } from './shop-reviews.js';
import { hasCurrentPhotoVariants, photoVariantKey } from './photo-variants.js';

/**
 * Public shop profile read for the map panel and profile tabs (gridgo-client#560).
 *
 * Gated by the `shopProfile` release switch (OFF by default). Returns only
 * public, client-safe fields: client-facing prices (never supplier base prices),
 * the shop's own listing photos plus its cover photo as "Shop front" (never
 * GRIDGO stock/sample pictures), recent reviews with Decision #3's <5-review
 * star hiding, and hours including weekly hours when closed or when next
 * opening is unknown (Decision #4). Home printers stay redacted to barangay,
 * approximate 500 m distance and no shop media.
 */

export const SHOP_PROFILE_PATH = /^\/shops\/([^/]+)\/profile$/;
export const MAX_PROFILE_PHOTOS = 60;
export const MAX_PROFILE_REVIEWS = 25;
const MAX_SAMPLE_PHOTOS = 3;
const WEEKDAYS_DISPLAY_ORDER = Object.freeze([1, 2, 3, 4, 5, 6, 0]);

const SUBCATEGORY_FALLBACK_SYMBOLS = Object.freeze({
  document_printing: 'document',
  id_photos: 'id_photo',
  flyers: 'flyer',
  brochures: 'brochure',
  stickers_packaging_labels: 'sticker',
  business_cards: 'business_card',
  blueprint_cad_plotting: 'plans',
  tarpaulins_outdoor_banners: 'banner',
  binding_hardbound: 'book',
  custom_apparel: 'shirt',
});

export const isShopProfileRoute = (pathname) => SHOP_PROFILE_PATH.test(pathname);
export const shopProfileEnabled = (settings) => releaseSwitch(settings, 'shopProfile').enabled === true;

function readyFile(store, fileId) {
  if (!fileId) return null;
  const file = (store.files || []).find((row) => row.fileId === fileId);
  return file?.state === 'ready' && !file.deleteRequestedAt && !file.deletedAt && file.objectKey ? file : null;
}

function initialsFor(name) {
  const words = String(name || '').trim().split(/\s+/u).filter(Boolean);
  if (!words.length) return 'S';
  const letters = (w) => [...w].filter((ch) => /[\p{L}\p{N}]/u.test(ch));
  if (words.length >= 2) {
    const a = letters(words[0])[0];
    const b = letters(words[1])[0];
    if (a && b) return `${a}${b}`.toUpperCase();
  }
  const first = letters(words[0]);
  return (first.slice(0, 2).join('') || 'S').toUpperCase();
}

function displayUnitForListing(item) {
  const pricingUnit = item.pricingUnit || 'per_unit';
  const packageQty = pricingUnit === 'per_package' && Number.isSafeInteger(item.packageQty) ? item.packageQty : null;
  const measureUnit = item.measureUnit ?? null;
  let unit;
  if (typeof item.unitName === 'string' && item.unitName.trim()) {
    unit = item.unitName.trim();
  } else {
    switch (pricingUnit) {
      case 'per_page': unit = 'page'; break;
      case 'per_package': unit = 'pack'; break;
      case 'per_area': unit = measureUnit ? `sq ${measureUnit}` : 'sq ft'; break;
      case 'per_length': unit = measureUnit || 'ft'; break;
      case 'whole_job': unit = 'job'; break;
      default: unit = 'pc'; break;
    }
  }
  return { pricingUnit, unit, packageQty, measureUnit };
}

function photoMetadataFromFile(file) {
  const variants = hasCurrentPhotoVariants(file) ? file.photoVariants : null;
  return {
    fileId: file.fileId,
    url: `/catalog/media/${file.fileId}`,
    hasSmallCopy: Boolean(variants),
    thumbWidth: variants?.thumb?.width ?? null,
    thumbHeight: variants?.thumb?.height ?? null,
    mediumWidth: variants?.medium?.width ?? null,
    mediumHeight: variants?.medium?.height ?? null,
  };
}

function shopHoursProjection(store, profile, supplierId, home, at) {
  const hoursStatus = shopHoursStatus(profile, store.settings, at);
  const moneyPaused = shopMoneyPaused(store, supplierId, at);
  const hasOwnSchedule = Boolean(profile.schedule);
  const usingDefaultHours = !home && !hasOwnSchedule;

  if (home && !hasOwnSchedule) {
    const isOpenNow = !moneyPaused && Boolean(
      expressAvailability(profile, store.settings, at, 'pickup')
      || expressAvailability(profile, store.settings, at, 'delivery'),
    );
    return {
      timeZone: 'Asia/Manila',
      isOpenNow,
      temporarilyClosed: Boolean(profile.isClosed),
      closedToday: !isOpenNow && Boolean(profile.isClosed),
      usingDefaultHours: false,
      closesAt: null,
      nextOpeningAt: null,
      todayWindows: [],
      weekly: [],
    };
  }

  const effectiveSchedule = profile.schedule || defaultShopSchedule();
  const baseSchedule = hoursStatus.schedule;
  const day = manilaDay(at);
  const todayWeekday = new Date(`${day}T00:00:00Z`).getUTCDay();
  const closedByDate = Boolean(effectiveSchedule.closures?.some((c) => c.startDay <= day && c.endDay >= day));

  let todayWindows = [];
  if (hoursStatus.calendarAvailable && !closedByDate) {
    todayWindows = weeklyWindows(effectiveSchedule, todayWeekday)
      .map(({ opensMinute, closesMinute }) => ({ opensMinute, closesMinute }));
    if (todayWindows.length && effectiveSchedule.extension?.day === day) {
      const ext = effectiveSchedule.extension;
      const last = todayWindows.at(-1);
      if (ext.opensMinute <= last.closesMinute) last.closesMinute = Math.max(last.closesMinute, ext.closesMinute);
      else todayWindows.push({ opensMinute: ext.opensMinute, closesMinute: ext.closesMinute });
    }
  }

  const night = home ? null : nightWindow(profile, at);
  const homeStatus = home ? homePrinterStatus(store, profile, at) : null;
  const isOpenNow = home
    ? !moneyPaused && Boolean(
      expressAvailability(profile, store.settings, at, 'pickup')
      || expressAvailability(profile, store.settings, at, 'delivery'),
    )
    : !moneyPaused && (hoursStatus.isOpenNow || Boolean(night));

  let closesAt = null;
  if (isOpenNow) {
    if (night) closesAt = night.endsAt;
    else if (hoursStatus.calendarAvailable && isOpenAt(effectiveSchedule, at)) {
      try { closesAt = openStretchEnd(effectiveSchedule, at); }
      catch (error) { if (!(error instanceof AvailabilityError)) throw error; }
    }
  }

  let nextOpeningAt = null;
  if (!isOpenNow && !moneyPaused && !profile.isClosed) {
    if (home) {
      // A home printer that is offline or paused has no known opening time;
      // only one that is online and merely outside its own schedule does.
      const onlyClosedByHours = Boolean(homeStatus?.online && !homeStatus.newOrdersPaused);
      nextOpeningAt = onlyClosedByHours ? hoursStatus.nextOpeningAt : null;
    } else if (!shopPaused(profile, at) || profile.availability?.pausedUntil) {
      nextOpeningAt = hoursStatus.nextOpeningAt;
    }
  }

  const weekly = hoursStatus.calendarAvailable
    ? WEEKDAYS_DISPLAY_ORDER.map((weekday) => {
      const windows = weeklyWindows(baseSchedule, weekday)
        .map(({ opensMinute, closesMinute }) => ({ opensMinute, closesMinute }));
      return {
        weekday,
        closed: windows.length === 0,
        opensMinute: windows[0]?.opensMinute ?? null,
        closesMinute: windows.at(-1)?.closesMinute ?? null,
        windows,
      };
    })
    : [];

  return {
    timeZone: hoursStatus.timeZone,
    isOpenNow,
    temporarilyClosed: Boolean(profile.isClosed),
    closedToday: !isOpenNow && (Boolean(profile.isClosed) || todayWindows.length === 0),
    usingDefaultHours,
    closesAt,
    nextOpeningAt,
    todayWindows,
    weekly,
  };
}

function serviceDefinitionFor(store, categoryCode, subcategoryCode, items) {
  const addProducts = store.addProductsServices || [];
  const byId = items
    .map((item) => item.templateData?.addProductsServiceId)
    .filter(Boolean)
    .map((serviceId) => addProducts.find((row) => row.id === serviceId))
    .find(Boolean);
  const bySub = byId
    || addProducts.find((row) => row.subcategoryCode === subcategoryCode && row.active !== false)
    || addProducts.find((row) => row.subcategoryCode === subcategoryCode);
  const sub = (store.taxonomy?.subcategories || []).find((row) => row.code === subcategoryCode);
  const cat = (store.taxonomy?.categories || []).find((row) => row.code === categoryCode);
  const name = bySub?.name || sub?.name || items[0]?.name || subcategoryCode;
  const symbol = bySub?.symbol
    || SUBCATEGORY_FALLBACK_SYMBOLS[subcategoryCode]
    || cat?.addProducts?.symbol
    || 'print';
  const sortOrder = Number.isFinite(bySub?.sortOrder) ? bySub.sortOrder
    : Number.isFinite(cat?.addProducts?.sortOrder) ? 1000 + cat.addProducts.sortOrder
      : Number.isFinite(cat?.sortOrder) ? 2000 + cat.sortOrder : 9999;
  return { name, symbol, sortOrder };
}

function orderedItemLabel(store, review) {
  const subject = reviewSubject(store, review);
  const fromLine = subject.itemName || subject.subcategoryName || subject.categoryName;
  if (fromLine) return fromLine;
  const order = (store.orders || []).find((row) => row.id === review.orderId);
  if (order?.productName) return order.productName;
  if (order?.orderType === 'express') {
    return order.expressOrder?.productType === 'plans' ? 'Plans' : 'Document printing';
  }
  return null;
}

function buildReviewsSection(store, supplierId) {
  const valid = (store.shopReviews || [])
    .filter((row) => row.supplierId === supplierId
      && reportOrderAllowed(store, row.orderId)
      && Number.isInteger(row.qualityStars)
      && row.qualityStars >= 1
      && row.qualityStars <= 5)
    .sort((left, right) => String(right.createdAt).localeCompare(String(left.createdAt)) || right.id.localeCompare(left.id));

  const minReviews = minimumReviewsForRating(store.settings);
  const starsVisible = valid.length >= minReviews;
  const privateLabels = reviewPrivateLabels(store, supplierId);

  let summary = null;
  if (starsVisible) {
    const average = Number((valid.reduce((sum, row) => sum + row.qualityStars, 0) / valid.length).toFixed(1));
    const starBars = [5, 4, 3, 2, 1].map((stars) => ({
      stars,
      count: valid.filter((row) => row.qualityStars === stars).length,
    }));
    const tagCounts = new Map();
    for (const review of valid) {
      for (const tag of reviewTags(review)) tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
    }
    const topTags = [...tagCounts]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag))
      .slice(0, 3);
    summary = { average, count: valid.length, starBars, topTags };
  }

  const items = valid.slice(0, MAX_PROFILE_REVIEWS).map((review) => ({
    id: review.id,
    reviewer: reviewerName(store, review.clientId),
    ...(starsVisible ? { qualityStars: review.qualityStars } : {}),
    tags: reviewTags(review),
    comment: visibleReviewComment(review.comment, privateLabels),
    orderedItem: orderedItemLabel(store, review),
    createdAt: review.createdAt,
  }));

  const featuredReview = items.find((row) => row.comment) || items[0] || null;
  return {
    starsVisible,
    minimumReviewsForStars: minReviews,
    summary,
    featuredReview,
    items,
  };
}

/**
 * Pure projection for `GET /shops/:supplierId/profile`.
 * Returns `null` when the shop does not exist, is suspended, hidden from clients,
 * belongs to a different review-data tier, or has no live public listings.
 */
export function buildShopProfile(source, supplierId, { viewer, location = null, at = new Date().toISOString() } = {}) {
  const owner = (source.users || []).find((row) => row.id === supplierId);
  if (!owner || !supplierAccountIsActive(owner.accountStatus)) return null;
  if (!sameReviewData(viewer, owner)) return null;
  const hasSupplierMembership = (source.userRoleMemberships || [])
    .some((row) => row.userId === supplierId && row.role === 'supplier');
  if (!hasSupplierMembership) return null;
  const profile = (source.supplierProfiles || []).find((row) => row.userId === supplierId);
  if (!profile || !shopVisibleTo(profile, viewer)) return null;

  const approval = (source.approvalCases || [])
    .find((row) => row.userId === supplierId && row.kind === 'supplier');
  if (approval?.status === 'suspended' || approval?.status === 'rejected') return null;
  if (approval?.status !== 'approved' && supplierMatchBlockersFor(source, at)(supplierId, profile).length > 0) {
    return null;
  }

  const published = approvedCatalogView(source);
  const serviceById = new Map((published.supplierServices || []).map((row) => [row.id, row]));
  const visibleItems = (published.catalogItems || [])
    .filter((item) => item.supplierId === supplierId
      && !isQuoteListing(item)
      && !(isTableExpressItem(item) && !tableListingTakesPartInExpress(published.settings, item))
      && catalogItemBlockers(published, item, { publicOnly: true, at, express: true }).length === 0)
    .sort((left, right) => (left.sortOrder ?? 0) - (right.sortOrder ?? 0) || String(left.id).localeCompare(String(right.id)));

  if (!visibleItems.length) return null;

  const home = Boolean(profile.homePrinter) || profile.supplierType === 'home';
  const barangay = home ? (profile.barangay || profile.homePrinter?.barangay || 'Barangay unavailable') : null;
  const name = home ? barangay : (profile.shopName || 'Shop');
  const verified = supplierVerified(published, supplierId);

  let distanceMeters = null;
  if (location && Number.isFinite(location.lat) && Number.isFinite(location.lng)
    && Number.isFinite(profile.shop?.lat) && Number.isFinite(profile.shop?.lng)) {
    const raw = distanceMetersBetween(location, profile.shop);
    if (Number.isFinite(raw)) {
      distanceMeters = home ? Math.max(500, Math.ceil(raw / 500) * 500) : raw;
    }
  }

  const logoMedia = !home && (published.supplierShopMedia || [])
    .find((row) => row.supplierId === supplierId && row.slot === 'logo');
  const logoFile = logoMedia ? readyFile(published, logoMedia.fileId) : null;
  const logo = logoFile ? photoMetadataFromFile(logoFile) : null;

  const fulfillment = {
    pickup: home ? homePrinterStatus(published, profile, at).allowHomePickup : Boolean(profile.pickupAvailable),
    delivery: true,
  };

  // Accepted files & links union across visible listings.
  const fileFormatMap = new Map();
  const linkFormatMap = new Map();
  for (const item of visibleItems) {
    for (const fmt of effectiveAcceptedFormats(published, item)) {
      if (fmt.inputKind === 'url') {
        if (!linkFormatMap.has(fmt.code)) linkFormatMap.set(fmt.code, { code: fmt.code, displayName: fmt.displayName });
      } else if (!fileFormatMap.has(fmt.code)) {
        fileFormatMap.set(fmt.code, {
          code: fmt.code,
          displayName: fmt.displayName,
          extensions: [...(fmt.extensions || [])],
        });
      }
    }
  }
  const acceptedFormats = {
    files: [...fileFormatMap.values()].sort((a, b) => a.code.localeCompare(b.code)),
    links: [...linkFormatMap.values()].sort((a, b) => a.code.localeCompare(b.code)),
  };

  // Group listings by service (subcategoryCode).
  const bySubcategory = new Map();
  for (const item of visibleItems) {
    const service = serviceById.get(item.supplierServiceId);
    const categoryCode = resolveCategoryCode(published.taxonomy, service?.categoryCode) || service?.categoryCode || null;
    const key = item.subcategoryCode || categoryCode || item.id;
    let bucket = bySubcategory.get(key);
    if (!bucket) {
      bucket = { serviceKey: key, categoryCode, subcategoryCode: item.subcategoryCode ?? null, items: [] };
      bySubcategory.set(key, bucket);
    }
    bucket.items.push(item);
  }

  const serviceBuckets = [...bySubcategory.values()].map((bucket) => {
    const def = serviceDefinitionFor(published, bucket.categoryCode, bucket.subcategoryCode, bucket.items);
    let cheapest = null;
    let minClientPrice = null;
    for (const item of bucket.items) {
      const rawFrom = minimumCatalogPrice(published, item);
      const clientFrom = clientMoneyMinor(published, rawFrom);
      if (Number.isSafeInteger(clientFrom) && (minClientPrice === null || clientFrom < minClientPrice)) {
        minClientPrice = clientFrom;
        cheapest = item;
      }
    }
    const unitInfo = displayUnitForListing(cheapest || bucket.items[0]);
    const express = bucket.items.some((item) => expressFlag(published.settings, item));
    return {
      ...bucket,
      name: def.name,
      symbol: def.symbol,
      sortOrder: def.sortOrder,
      express,
      fromPriceMinor: minClientPrice,
      ...unitInfo,
      listingCount: bucket.items.length,
    };
  }).sort((a, b) => a.sortOrder - b.sortOrder || a.name.localeCompare(b.name) || a.serviceKey.localeCompare(b.serviceKey));

  const services = serviceBuckets.map(({ items: _items, sortOrder: _sortOrder, ...service }) => service);

  // "Their work": shop's own listing photos + cover photo as "Shop front".
  // Never include GRIDGO template stockPhotos (Decision #2).
  const seenFileIds = new Set();
  const listingPhotos = [];
  const chipCounts = new Map();

  for (const bucket of serviceBuckets) {
    for (const item of bucket.items) {
      const ownPhotos = (published.catalogItemPhotos || [])
        .filter((photo) => photo.catalogItemId === item.id)
        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || String(a.fileId).localeCompare(String(b.fileId)));
      for (const photo of ownPhotos) {
        if (seenFileIds.has(photo.fileId)) continue;
        const file = readyFile(published, photo.fileId);
        if (!file) continue;
        seenFileIds.add(photo.fileId);
        listingPhotos.push({
          ...photoMetadataFromFile(file),
          kind: 'listing_photo',
          serviceKey: bucket.serviceKey,
          serviceName: bucket.name,
          listingId: item.id,
          listingName: item.name,
          altText: photo.altText ?? null,
        });
        chipCounts.set(bucket.serviceKey, (chipCounts.get(bucket.serviceKey) || 0) + 1);
      }
    }
  }

  let shopFrontPhoto = null;
  if (!home) {
    const coverMedia = (published.supplierShopMedia || [])
      .find((row) => row.supplierId === supplierId && row.slot === 'cover');
    const coverFile = coverMedia && !seenFileIds.has(coverMedia.fileId) ? readyFile(published, coverMedia.fileId) : null;
    if (coverFile) {
      seenFileIds.add(coverFile.fileId);
      shopFrontPhoto = {
        ...photoMetadataFromFile(coverFile),
        kind: 'shop_front',
        serviceKey: 'shop_front',
        serviceName: 'Shop front',
        listingId: null,
        listingName: null,
        altText: 'Shop front',
      };
    }
  }

  const allPhotos = shopFrontPhoto ? [...listingPhotos, shopFrontPhoto] : listingPhotos;
  const maxListingPhotos = shopFrontPhoto ? MAX_PROFILE_PHOTOS - 1 : MAX_PROFILE_PHOTOS;
  const photos = shopFrontPhoto
    ? [...listingPhotos.slice(0, maxListingPhotos), shopFrontPhoto]
    : listingPhotos.slice(0, MAX_PROFILE_PHOTOS);

  const returnedChipCounts = new Map();
  for (const photo of photos) {
    returnedChipCounts.set(photo.serviceKey, (returnedChipCounts.get(photo.serviceKey) || 0) + 1);
  }
  const chips = [];
  for (const bucket of serviceBuckets) {
    const count = returnedChipCounts.get(bucket.serviceKey) || 0;
    if (count > 0) chips.push({ key: bucket.serviceKey, label: bucket.name, count });
  }
  if (shopFrontPhoto) {
    chips.push({ key: 'shop_front', label: 'Shop front', count: 1 });
  }

  const samplePhotos = photos.slice(0, MAX_SAMPLE_PHOTOS).map((photo) => ({ ...photo }));

  const hours = shopHoursProjection(published, profile, supplierId, home, at);
  const reviews = buildReviewsSection(published, supplierId);

  return {
    profile: {
      supplierId,
      printerType: home ? 'home' : 'shop',
      name,
      initials: initialsFor(name),
      verified,
      verificationLevel: verified ? 'verified' : 'starter',
      barangay,
      distanceMeters,
      distanceApproximate: home,
      logo,
      fulfillment,
      hours,
      acceptedFormats,
      services,
      work: {
        photoCount: allPhotos.length,
        samplePhotos,
        chips,
        photos,
      },
      reviews,
    },
  };
}

/**
 * Attach short-lived signed URLs (`thumbUrl`, `mediumUrl`, `downloadUrl`,
 * `downloadUrlExpiresAt`) to every photo and logo in a shop profile response.
 * Falls back to the signed original URL when small copies have not been
 * backfilled yet. Presigns each distinct file once in parallel.
 */
export async function signShopProfilePhotos(store, body, { findFile, presignGet }) {
  const profile = body?.profile;
  if (!profile) return body;

  const targets = [];
  if (profile.logo?.fileId) targets.push(profile.logo);
  for (const photo of profile.work?.photos || []) if (photo?.fileId) targets.push(photo);
  for (const photo of profile.work?.samplePhotos || []) if (photo?.fileId) targets.push(photo);
  if (!targets.length) return body;

  const distinctFileIds = [...new Set(targets.map((item) => item.fileId))];
  const signedByFileId = new Map();

  await Promise.all(distinctFileIds.map(async (fileId) => {
    const file = findFile(store, fileId);
    if (!file?.objectKey) return;
    const hasVariants = hasCurrentPhotoVariants(file);
    try {
      const [original, thumb, medium] = await Promise.all([
        presignGet(file.objectKey),
        hasVariants ? presignGet(photoVariantKey(file.objectKey, 'thumb')) : Promise.resolve(null),
        hasVariants ? presignGet(photoVariantKey(file.objectKey, 'medium')) : Promise.resolve(null),
      ]);
      signedByFileId.set(fileId, {
        downloadUrl: original.url,
        thumbUrl: thumb?.url ?? original.url,
        mediumUrl: medium?.url ?? original.url,
        downloadUrlExpiresAt: original.expiresAt,
      });
    } catch {
      // Keep fileId as identity if storage signing is temporarily unavailable.
    }
  }));

  for (const target of targets) {
    const signed = signedByFileId.get(target.fileId);
    if (signed) Object.assign(target, signed);
  }
  return body;
}
