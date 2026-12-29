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
import { paperEligibility, paperProduct, paperRestriction, paperSizes, paperUnavailable } from './paper-eligibility.js';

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

function currentOptions(store, item, print) {
  try {
    const tiers = print.pagePricing?.pages?.map((page) => page.tier);
    return expressCatalogOptions(store, item, print, { ownPrice: true, tiers, paperPreview: true });
  } catch (error) {
    if (!error.status) throw error;
    return null;
  }
}

export function currentPrintSupported(store, item, print, { at } = {}) {
  if (!item?.printLayouts?.includes(print.layout)) return false;
  const options = currentOptions(store, item, print);
  if (!options || (print.paperStock && !options.paperStock)) return false;
  const mixed = !item.expressPricing && print.colour === 'colour' &&
    print.pagePricing?.pages.some((page) => page.tier === 'bw');
  return !paperEligibility(store, item, print, {
    legacyRateMinor: options.rateMinor,
    legacyBwRateMinor: mixed ? legacyBwRate(store, item, print, options.paperStock, at) : null,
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
  const items = store.catalogItems.filter(
    (item) =>
      item.supplierId === supplierId &&
      listingExpress(item, store.settings) &&
      !catalogItemBlockers(store, item, { publicOnly: true, express: true, at }).length,
  );
  return prints.every((print) => items.some((item) => currentPrintSupported(store, item, print, { at })));
}

export function assertPaperAcceptance(store, order, at, options) {
  if (!canPrintPaperOrder(store, order, order.supplierId, at, options)) paperUnavailable();
}
