// A symbol cannot arrive in HTTP JSON. A persisted trial flag is minted only on
// server-built Express lines, then copied into the order's immutable terms.
export const PAPER_PREVIEW = Symbol('paperPreview');
export const paperTrial = (store, body) => (body?.[PAPER_PREVIEW] ?? store[PAPER_PREVIEW]) === true;
export const documentPapers = ['a4', 'short', 'long', 'a3'];
export const planWidthsMm = { a2: 420, '20x30': 508, a1: 594, '24x36': 610, '30x40': 762, a0: 841, '36x42': 914 };
export const paperSizes = { documents: documentPapers, plans: Object.keys(planWidthsMm) };
export const scannerWidthsMm = { a4: 210, a3: 297, ...planWidthsMm, other: null };
export const paperProduct = (item) =>
  item.subcategoryCode === 'document_printing'
    ? 'documents'
    : item.subcategoryCode === 'blueprint_cad_plotting'
      ? 'plans'
      : null;

// No guessed width or service default can narrow an existing listing.
// The ordinary listing, review, service-line and equipment gates still apply.
export function paperRestriction(store, supplierId, print, { allowUnknownSize = false } = {}) {
  const prefs = store.paperPreferences?.[supplierId];
  const type = print.productType || 'documents';
  if (prefs?.services?.[type] === false) return 'service_off';
  if (!(allowUnknownSize && print.paper == null) &&
      (!paperSizes[type]?.includes(print.paper) || prefs?.sizes?.[type]?.[print.paper] === false)) return 'size_off';
  if (print.sides === 'two' && (type === 'plans' || prefs?.twoSided === false)) return 'two_sided';
  if (type === 'plans') {
    if (prefs?.printerWidthInches && planWidthsMm[print.paper] > Math.round(prefs.printerWidthInches * 25.4))
      return 'printer_width';
    if (
      (print.trueScale || ['actual_size_centered', 'actual_size_original_position'].includes(print.layout)) &&
      prefs?.trueScale === false
    )
      return 'true_scale';
  }
  return null;
}

// Reserved for market pricing. Legacy visibility alone is never an opt-in
// to fill an empty price. The caller must still verify equipment and approval.
export function paperMarketOptIn(store, supplierId, print) {
  const prefs = store.paperPreferences?.[supplierId];
  const type = print.productType || 'documents';
  return (
    prefs?.services?.[type] === true &&
    prefs.sizes?.[type]?.[print.paper] === true &&
    (type !== 'plans' || Boolean(prefs.printerWidthInches)) &&
    !paperRestriction(store, supplierId, print)
  );
}

const positive = (value) => Number.isSafeInteger(value) && value > 0;

// Released Plans files omit the type. The trial prices them as whiteprint.
export function paperPlanRate(prices, print) {
  const type = print.planType || 'whiteprint';
  const ink = type === 'whiteprint' ? print.colour : 'blue';
  return prices?.plans?.[type]?.[print.paper]?.[ink];
}

// Pass a public approved listing, never a private revision. Only a successful
// legacy option quote can supply a rate where no Express matrix ever existed.
// A future market resolver must run AFTER both equipment gates and never fill
// an explicitly disabled size or overwrite a rate.
export function paperEligibility(
  store,
  item,
  print,
  { scanner, originalSize, customWidthMm, minimumScanFeeMinor = 0, legacyRateMinor, legacyBwRateMinor } = {},
) {
  const supplierId = item.supplierId;
  const reason = paperRestriction(store, supplierId, print);
  if (reason) return reason;
  if (originalSize) {
    if (
      store.paperPreferences?.[supplierId]?.services?.scanCopy === false ||
      !scanner?.enabled ||
      scanner.supplierId !== supplierId ||
      scanner.supplierServiceId !== item.supplierServiceId
    )
      return 'service_off';
    const width = originalSize === 'other' ? customWidthMm : scannerWidthsMm[originalSize];
    if (!positive(width) || !(scanner.maxScanWidthMm >= width)) return 'scanner_width';
    const fee = scanner.scanFeesMinor?.[originalSize];
    if (!Number.isSafeInteger(fee) || fee < 0 || fee < minimumScanFeeMinor) return 'scan_fee_missing';
  }
  if (paperProduct(item) !== (print.productType || 'documents')) return 'price_missing';
  const prices = item.expressPricing;
  const tiers = print.pagePricing?.pages?.map((page) => page.tier);
  if (print.productType !== 'plans' && tiers?.length) {
    // The file-level colour only describes the highest tier. A mixed job
    // still needs B&W equipment, even if a sibling listing supplies its rate.
    const service = store.supplierServices?.find(row => row.id === item.supplierServiceId);
    const capabilities = service?.documentCapabilities;
    if (capabilities && tiers.some(tier => !capabilities.colours.includes(tier === 'bw' ? 'bw' : 'colour'))) {
      return 'price_missing';
    }
  }
  if (
    print.productType !== 'plans' &&
    !prices &&
    !item.templateData?.addProductsExpress &&
    positive(legacyRateMinor)
  ) {
    // A successful colour selection alone cannot qualify a mixed legacy file.
    return tiers?.includes('bw') && tiers.some((tier) => tier !== 'bw') && !positive(legacyBwRateMinor)
      ? 'price_missing'
      : null;
  }
  if (print.productType === 'plans') return positive(paperPlanRate(prices, print)) ? null : 'price_missing';
  const needed = tiers?.length ? tiers : [print.colour === 'bw' || print.colourMode === 'all_bw' ? 'bw' : 'full'];
  return needed.every((tier) => positive(prices?.[print.paper]?.[tier])) ? null : 'price_missing';
}

export function paperHidden(reasons) {
  const counts = new Map();
  for (const reason of reasons.values()) counts.set(reason, (counts.get(reason) || 0) + 1);
  return Array.from(counts, ([reason, count]) => ({ reason, count }));
}

export function paperUnavailable() {
  throw Object.assign(new Error('paper_unavailable'), { status: 409, code: 'paper_unavailable' });
}
