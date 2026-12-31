import { sameReviewData } from './review-data.js';
import { effectiveDocument, marketEnabled, marketListing, frozenTierSupported } from './market-prices.js';
import { adminAllowsSubcategory, scanCopyEnabled, minimumScanFeeMinorOf } from './scan-copy-settings.js';
import { tableListingTakesPartInExpress } from './add-products-express.js';
import { approvedCatalogView } from './catalog-review-state.js';
import { listingExpress, expressPriceSettings } from './express.js';
import { catalogItemBlockers } from './supplier-catalog.js';
import { directoryListingOffersPaper } from './express-ask-price.js';
import { legacyBwRate } from './express-shop-pricing.js';
import { expressCatalogOptions } from './express-orders.js';
import { isQuoteListing } from './quote-listings.js';
import { documentRequestSupported } from './document-capabilities.js';
import { supportsCatalogPaper, supportsPlanLayout, supportsPlanLine } from './paper-catalog.js';
import { expressProductionPrints } from './express-replacement-policy.js';
import { paperEligibility, paperMarketOptIn, paperProduct, paperRestriction, paperSizes, paperUnavailable } from './paper-eligibility.js';

// Called on eligible, audience-filtered candidates only. Directory reads have
// no pages, so one supported tier suffices. Exact files use expressDraftLines.
export function directoryRestriction(store, supplierId, type, paper, at) {
  let reason;
  for (const size of paper ? [paper] : paperSizes[type]) {
    const restriction = paperRestriction(store, supplierId, { productType: type, paper: size });
    if (restriction) {
      reason ||= restriction;
      continue;
    }
    const config = expressPriceSettings(type, size);
    if (
      store.catalogItems.some(
        (item) =>
          item.supplierId === supplierId &&
          (!item.expressPricing || type === 'plans' || item.expressPricing[size]) &&
          directoryListingOffersPaper(store, item, config, size, at, { paperPreview: true }),
      )
    )
      return null;
    if (type === 'documents' && store.catalogItems.some(item => {
      if (item.supplierId !== supplierId || !marketListing(store,item)
          || catalogItemBlockers(store,item,{publicOnly:true,express:true,at}).length) return false;
      const offer = effectiveDocument(store,item,{productType:type,paper:size,sides:'one'});
      return offer && Object.keys(offer.marketSources).length > 0;
    })) return null;
    reason = 'price_missing';
  }
  return reason;
}

// A scanner and a matching output must be available on the same service line.
export function scanPaperQuote(store, item, request, scanner) {
  const print = {
    productType: request.planType ? 'plans' : 'documents',
    paper: request.printPaper,
    sides: request.sides,
    colour: request.colour,
    planType: request.planType,
    trueScale: request.trueScale,
    layout: request.layout,
  };
  if (!tableListingTakesPartInExpress(store.settings, item)) return { reason: 'price_missing' };
  if (!supportsPlanLayout(item, print)) return { reason: 'true_scale' };
  const legacyRateMinor = currentOptions(store, item, {
    ...print,
    printVersion: 2,
    colour: request.planType && request.planType !== 'whiteprint' ? 'blue' : print.colour,
  })?.rateMinor;
  if (!legacyRateMinor) return { reason: 'price_missing' };
  const reason = paperEligibility(store, item, print, {
    scanner,
    originalSize: request.originalSize,
    customWidthMm: request.customWidthMm,
    minimumScanFeeMinor: minimumScanFeeMinorOf(store.settings),
    legacyRateMinor,
  });
  return reason ? { reason } : { rateMinor: legacyRateMinor };
}

function currentOptions(store, item, print, marketLookup = false) {
  try {
    const tiers = print.pagePricing?.pages?.map((page) => page.tier);
    return expressCatalogOptions(store, item, print, { ownPrice: true, tiers, paperPreview: true, marketLookup });
  } catch (error) {
    if (!error.status) throw error;
    return null;
  }
}

function previewRequired() {
  throw Object.assign(new Error('express_preview_required'), { status: 409, code: 'express_preview_required' });
}

export function currentPrintSupported(store, item, print, {
  at, candidates, knock, frozen = false, newRecipient = false, agreedUnitMinor,
} = {}) {
  if (!item?.printLayouts?.includes(print.layout)) return false;
  const marketPriced = ['market', 'mixed'].includes(print.priceSource);
  // A saved Express job can include ordinary shop-only files alongside
  // market files. All document lines have agreed prices at this shop.
  const assigned = (frozen || knock) && !newRecipient;
  const shopDocument = print.priceSource === 'shop' && print.productType !== 'plans';
  // A replacement may split the original shop's single matrix across
  // compatible listings. Legacy options without a matrix use legacyBwRate.
  const recipientMatrix = newRecipient && shopDocument && !print.marketResolved && item.expressPricing;
  if ((assigned && shopDocument) || recipientMatrix || marketPriced || (print.priceSource && print.marketResolved)) {
    if (!marketListing(store,item) || paperRestriction(store,item.supplierId,print)) return false;
    if (marketPriced && !paperMarketOptIn(store,item.supplierId,print)) return false;
    // A price can travel with the order. The previous shop's consent cannot.
    if (newRecipient && marketPriced && !marketEnabled(store, item.supplierId, print, { newRecipient })) return false;
    const pages = print.pagePricing?.pages ?? [{tier:print.colour === 'bw' ? 'bw' : 'full',
      priceMinor:print.rateMinor, priceSource:print.priceSource}];
    const eligible = candidates ?? [];
    // Check the saved print controls before combining prices. A replacement
    // matrix cannot supply a missing size option, and still needs live rates.
    if (assigned || recipientMatrix) {
      const needed = new Set(pages.map((page) => page.tier));
      const supported = needed.size > 0 && [...needed].every(tier => frozenTierSupported(store, item, print, tier, eligible));
      if (assigned || !supported) return supported;
    }
    const live = effectiveDocument(store, item, print, eligible, { newRecipient });
    if (!live || !currentOptions(store, live, print)) return false;
    // A recipient needs a live price for every applied tier. Market fallback
    // cannot make up for a missing shop price on an existing order.
    if (newRecipient) return pages.length > 0 && pages.every(({ tier, priceSource }) =>
      live.marketSources[tier] && (priceSource === 'market' || live.marketSources[tier] === 'shop'));
    if ((agreedUnitMinor != null && print.rateMinor !== agreedUnitMinor) ||
      pages.some(({ tier, priceSource, priceMinor }) =>
        priceSource !== live.marketSources[tier] ||
        priceMinor !== (agreedUnitMinor ?? live.expressPricing[print.paper][tier]))) previewRequired();
    return true;
  }
  const options = currentOptions(store, item, print, shopDocument);
  if (!options || (print.paperStock && !options.paperStock)) return false;
  const mixed = !item.expressPricing && print.colour === 'colour' &&
    print.pagePricing?.pages.some((page) => page.tier === 'bw');
  const bw = mixed ? legacyBwRate(store, item, print, options.paperStock, at, shopDocument) : null;
  if (paperEligibility(store, item, print, { legacyRateMinor: options.rateMinor, legacyBwRateMinor: bw })) return false;

  // Check each applied tier. A change to Light can leave the representative
  // Full rate unchanged. A negotiated unit price applies to every page.
  if (shopDocument && !newRecipient) {
    const rates = item.expressPricing?.[print.paper];
    const legacyRate = tier => mixed && tier === 'bw' ? bw : options.rateMinor;
    if (print.rateMinor !== (agreedUnitMinor ?? options.rateMinor) ||
        print.pagePricing?.pages.some(({ tier, priceMinor }) =>
          priceMinor !== (agreedUnitMinor ?? rates?.[tier] ?? legacyRate(tier)))) previewRequired();
  }
  return true;
}

// Rebuild one Knock file from its own saved rates. Two files on the same
// paper can have different shop options. Check the original, approved items
// before projecting prices, so a saved rate cannot create a printable tier.
export function knockDocumentListings(store, candidates, input, snap, at) {
  const pages = snap.pagePricing?.pages ?? [{
    tier: snap.colour === 'bw' ? 'bw' : 'full', priceMinor: snap.rateMinor, priceSource: snap.priceSource,
  }];
  const rates = Object.fromEntries(pages.map(page => [page.tier, page.priceMinor]));
  const sources = Object.fromEntries(pages.map(page => [page.tier, page.priceSource]));
  const print = { ...input, priceSource: snap.priceSource, pagePricing: snap.pagePricing,
    rateMinor: snap.rateMinor, marketResolved: snap.marketResolved };
  return candidates.flatMap(item => {
    if (!currentPrintSupported(store, item, print, { at, candidates, frozen: true })) return [];
    return [{ ...item, expressPricing: { [snap.paper]: rates }, marketSources: sources,
      borrowedTiers: snap.marketResolved?.borrowedTiers }];
  });
}

// A recovery can offer several shops. Bind each regular line to the
// selection made for the recipient, including an alternative offer.
function assignedSelections(order, supplierId) {
  if (order.supplierId !== supplierId) return null;
  const deadline = order.rescheduleRequest;
  const offer = order.shopRecovery?.proposal;
  const selected = deadline?.resolution === 'rematched' && deadline.offer?.supplierId === supplierId
    ? deadline.offer
    : offer && [offer, ...(offer.alternatives || [])].find(row => row.supplierId === supplierId);
  return selected?.selections;
}

function assignedPlanListing(lines, supplierId, print) {
  if (supplierId === print.sourceSupplierId) return print.sourceCatalogItemId;
  if (!lines) return null;
  if (!print.sourceLineId) return lines.length === 1 ? lines[0].catalogItemId : null;
  // With a frozen line ID a missing selection must not fall back to a sibling.
  return lines.find(row => row.lineId === print.sourceLineId)?.catalogItemId ?? false;
}

// Check capabilities again without recalculating the agreed charge. An
// existing approval or price is never copied into an in-flight order.
export function canPrintPaperOrder(source, order, supplierId, at, options) {
  if (order.scanCopy?.paperPreview) {
    const store = approvedCatalogView(source),
      sc = order.scanCopy;
    if (
      !scanCopyEnabled(store.settings) ||
      !adminAllowsSubcategory(store, sc.planType ? 'blueprint_cad_plotting' : 'document_printing')
    )
      return false;
    return store.catalogItems.some((item) => {
      if (
        item.supplierId !== supplierId ||
        (options?.bookedCopy && (item.supplierServiceId !== sc.supplierServiceId || item.id !== sc.catalogItemId)) ||
        catalogItemBlockers(store, item, { publicOnly: true, express: true, at }).length
      )
        return false;
      const scanner = store.supplierScanCopyServices?.find(
        (row) => row.supplierId === supplierId && row.supplierServiceId === item.supplierServiceId,
      );
      return !scanPaperQuote(store, item, sc, scanner).reason;
    });
  }
  if (!order.catalogPaper && !order.expressOrder?.paperPreview) return true;
  const store = approvedCatalogView(source);
  if (order.catalogPaper) {
    const selections = assignedSelections(order, supplierId);
    // Earlier and dated preview facts have no source line ID. Validate
    // the immutable line's placement on each selected rematch listing.
    if (selections && order.catalogPaper.some(print => print.productType === 'plans' && !print.sourceLineId)) {
      for (const { lineId, catalogItemId } of selections) {
        const line = store.orderLineItems?.find(row => row.orderId === order.id && row.id === lineId);
        if (!line) continue;
        const item = store.catalogItems.find(row => row.id === catalogItemId && row.supplierId === supplierId);
        if (!item || !supportsPlanLine(order, line, item)) return false;
      }
    }
    for (const print of order.catalogPaper) {
      if (!supportsCatalogPaper(store, supplierId, print)) return false;
      // Dated files use the approved Express options below. A regular
      // Plans placement is also a requirement at acceptance, even after
      // the new recipient has already become the assigned supplier.
      const placement = print.productType === 'plans' && (print.layout || print.trueScale != null);
      if (print.dated || (!placement && supplierId === order.supplierId && !options?.reassignment)) continue;
      const selected = placement ? assignedPlanListing(selections, supplierId, print) : null;
      if (selected === false) return false;
      if (!store.catalogItems.some(item =>
        item.supplierId === supplierId && paperProduct(item) === print.productType &&
        (selected ? item.id === selected : !isQuoteListing(item)) &&
        !catalogItemBlockers(store, item, { publicOnly: true, at }).length &&
        supportsPlanLayout(item, print) && documentRequestSupported(store, item, { structuredSpec: print }))) return false;
    }
  }
  const prints = order.catalogPaper ? order.catalogPaper.filter(print => print.dated) : expressProductionPrints(order, options);
  // expressProductionPrints returns a fresh array with prior accepted files.
  // Substitute the proposed line without mutating or repricing the order.
  if (options?.replacement) prints[options.replacement.index] = options.replacement.print;
  if (!prints.length) return Boolean(order.catalogPaper);
  const newRecipient = supplierId !== order.supplierId;
  if (newRecipient) {
    const shop = store.users.find((user) => user.id === supplierId);
    const profile = store.supplierProfiles.find((row) => row.userId === supplierId);
    if (!shop || !sameReviewData(order, shop) || !profile || profile.expressEnabled === false) return false;
  }
  const items = store.catalogItems.filter(
    (item) =>
      item.supplierId === supplierId &&
      (listingExpress(item, store.settings) || marketListing(store,item)) &&
      !catalogItemBlockers(store, item, { publicOnly: true, express: true, at }).length,
  );
  return (
    prints.every((print) =>
      items.some((item) => currentPrintSupported(store, item, print, { at, frozen: true, newRecipient, candidates: items })),
    )
  );
}

export function assertPaperAcceptance(store, order, at, options) {
  if (!canPrintPaperOrder(store, order, order.supplierId, at, options)) paperUnavailable();
}
