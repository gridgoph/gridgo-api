import { approvedCatalogView, cloneApprovedCatalogView } from './catalog-review-state.js';
import { expressFlag, expressTableListing, expressBoxes } from './add-products-express.js';
import { derivedOptions } from './add-products.js';
import { documentRequestSupported } from './document-capabilities.js';
import { expressCatalogOptions } from './express-orders.js';
import { catalogItemBlockers, selectedCatalogPrice } from './supplier-catalog.js';
import { documentPapers, paperMarketOptIn, paperRestriction } from './paper-eligibility.js';
import { applyOptions, priceLine } from './pricing.js';
import { legacySignupCapability, savedShopBasePrice } from './signup-document-prices.js';
import { policyForShop, sourceOf } from './market-policy.js';

const positive = (n) => Number.isSafeInteger(n) && n > 0;
export const tiers = ['bw', 'light', 'full'];
const choice = (print, tier) => ({ ...print, colour: tier === 'bw' ? 'bw' : 'colour' });

const boxesByTable = new WeakMap();
export function marketBoxes(store, item) {
  const service = store.addProductsServices?.find((s) => s.id === item.templateData?.addProductsServiceId);
  if (!service || service.active === false || service.status !== 'open' || service.express !== 'documents')
    return {};
  if (item.templateData.addProductsServiceVersion !== service.version) return {};
  if (!boxesByTable.has(service.table)) {
    const options = derivedOptions(service.table).map(({ key, axes }) => ({ optionKey: key, axes }));
    boxesByTable.set(service.table, expressBoxes(service, options));
  }
  return boxesByTable.get(service.table);
}

// Probe the actual print controls independently of today's rates. A supported
// market box may be empty and therefore have no persisted catalogue option.
export function marketOptions(store, item, print, tier) {
  const selection = choice(print, tier);
  if (expressTableListing(store.settings, item)) {
    if (print.paperStock || !documentRequestSupported(store, item, { expressPrint: selection })) return null;
    const supported = Object.values(marketBoxes(store, item)).some(
      (box) => box.papers.includes(print.paper) && box.tiers.includes(tier),
    );
    if (supported) return { optionIds: [], paperStock: null };
    // An approved saved box may still be active after a service revision.
  }
  try {
    const options = expressCatalogOptions(store, item, selection, {
      tiers: [tier],
      unpriced: true,
      marketProbe: true,
    });
    return print.paperStock && !options.paperStock ? null : options;
  } catch (error) {
    if (!error.status) throw error;
    return null;
  }
}

// Only an opted-in signup variant needs the distinction between a generated
// base and a shop price. Use the configured page rate for selected specs:
// the catalogue's additive display price alone omits approved multipliers.
export function marketOptionRate(store, item, print, { selectedOptions, effectiveUnitPriceMinor }) {
  if (item.expressPricing || item.pricedByColour || !marketEnabled(store, item.supplierId, print))
    return effectiveUnitPriceMinor;
  const capability = legacySignupCapability(store, item);
  if (!capability) return effectiveUnitPriceMinor;
  const base = BigInt(item.basePriceMinor);
  if (!savedShopBasePrice(store, item, capability) &&
      !selectedOptions.some(option => applyOptions(base, [option]) !== base)) {
    return 0;
  }
  return priceLine({
    unit: 'per_page', measurement: { pages: 1 }, basePriceMinor: item.basePriceMinor, options: selectedOptions,
  }).unitRateMinor;
}

function optionRate(store, item, print, tier, options = marketOptions(store, item, print, tier), frozen = false) {
  if (!options) return null;
  if (expressTableListing(store.settings, item)) return item.expressPricing?.[print.paper]?.[tier] ?? 0;
  try {
    if (item.expressPricing) return item.expressPricing[print.paper]?.[tier] ?? 0;
    if (item.pricedByColour) return null;
    if (options.missingA3Option) return 0;
    const priced = selectedCatalogPrice(store, item, options.optionIds);
    return frozen ? priced.effectiveUnitPriceMinor : marketOptionRate(store, item, print, priced);
  } catch (error) {
    if (!error.status) throw error;
    return null;
  }
}

export function marketListing(store, item) {
  return (
    item.subcategoryCode === 'document_printing' &&
    item.pricingUnit === 'per_page' &&
    expressFlag(store.settings, item) &&
    item.printLayouts?.length &&
    !item.quoteRequestId &&
    !item.templateData?.mergedInto
  );
}

export function marketEnabled(store, shopId, print, { newRecipient = false } = {}) {
  const policy = policyForShop(store, shopId);
  return (
    print.productType !== 'plans' &&
    policy?.enabled &&
    (policy.frozen ? !newRecipient : store.paperPreferences?.[shopId]?.marketEnabled !== false) &&
    paperMarketOptIn(store, shopId, print)
  );
}

// Resolve stock on the primary listing first, even before a draft has saved
// paperStock. An unspecified stock cannot stand in for a specific one.
function siblingOptions(store, item, other, selection, tier) {
  if (
    other.id === item.id ||
    other.supplierId !== item.supplierId ||
    other.supplierServiceId !== item.supplierServiceId ||
    !marketListing(store, other) ||
    (selection.layout && !other.printLayouts.includes(selection.layout))
  ) return null;
  const options = marketOptions(store, other, selection, tier);
  return options && options.paperStock === selection.paperStock ? options : null;
}

function siblingRate(store, item, print, tier, paperStock, candidates, frozen = false) {
  const selection = { ...print, paperStock };
  let supported = false;
  for (const other of candidates) {
    const options = siblingOptions(store, item, other, selection, tier);
    if (!options) continue;
    const rate = optionRate(store, other, selection, tier, options, frozen);
    if (positive(rate)) return rate;
    if (rate === 0) supported = true;
  }
  return supported ? 0 : null;
}

// A shop can replace either fixed variant after signup. A later colour
// listing may use this fallback only with the original B&W variant.
function signupBwRate(store, item, print, candidates, frozen = false) {
  if (expressTableListing(store.settings, item)) return null;
  const siblings = legacySignupCapability(store, item) ? candidates : candidates.filter(other =>
    other.supplierServiceId === item.supplierServiceId && legacySignupCapability(store, other));
  if (!siblings.length) return null;
  const colour = marketOptions(store, item, print, 'full');
  return colour ? siblingRate(store, item, print, 'bw', colour.paperStock, siblings, frozen) : null;
}

// An unpriced control (zero) can still support a saved tier. Only the
// assigned shop can rely on this check without also proving live prices.
export function frozenTierSupported(store, item, print, tier, candidates) {
  const options = marketOptions(store, item, print, tier);
  const borrowed = print.marketResolved?.borrowedTiers?.includes(tier);
  const ordinary = print.priceSource === 'shop' && !print.marketResolved;
  if (!options) {
    if (tier !== 'bw' || print.colour !== 'colour') return false;
    // Before market resolution, a legacy colour option could borrow B&W
    // from a non-table sibling on this service, even outside signup.
    if (ordinary) {
      if (item.expressPricing || expressTableListing(store.settings, item)) return false;
      const colour = marketOptions(store, item, print, 'full');
      if (!colour || colour.missingA3Option) return false;
      const selection = { ...print, paperStock: colour.paperStock };
      return candidates.some(other => {
        if (expressTableListing(store.settings, other)) return false;
        const bw = siblingOptions(store, item, other, selection, tier);
        return bw && !bw.missingA3Option;
      });
    }
    return signupBwRate(store, item, print, candidates, true) != null;
  }
  if (ordinary && options.missingA3Option) return false;
  if (!borrowed) return true;
  return siblingRate(store, item, print, tier, options.paperStock, candidates, true) != null ||
    positive(optionRate(store, item, print, tier, options, true));
}

// Called only on the approved candidates already filtered by the shop gates.
// Preserve a valid legacy rate even when another listing has a market gap.
export function effectiveDocument(store, item, print, candidates = [item], { newRecipient = false } = {}) {
  if (!marketListing(store, item) || print.productType === 'plans' || paperRestriction(store, item.supplierId, print))
    return null;
  const paper = print.paper;
  // Consent gates only the fallback. Approved shop tiers can complement
  // each other even when no market policy was loaded for this shop.
  const policy = marketEnabled(store, item.supplierId, print, { newRecipient }) ? policyForShop(store, item.supplierId) : null;
  const defaults = policy?.rates[paper];
  // Fresh quotes already tried a single listing. A replacement shop can
  // cover a previously borrowed tier entirely from its own approved rates.
  if (!newRecipient && !defaults && candidates.length < 2) return null;
  const rates = {},
    sources = {},
    borrowedTiers = [];
  for (const tier of tiers) {
    const options = marketOptions(store, item, print, tier);
    let price = optionRate(store, item, print, tier, options);
    if (!options && tier === 'bw' && policy) price = signupBwRate(store, item, print, candidates);
    if (price == null) continue;
    if (policy?.frozen && positive(defaults?.[tier])) {
      rates[tier] = defaults[tier];
      sources[tier] = 'market';
      continue;
    }
    if (!options || !positive(price)) {
      if (options) price = siblingRate(store, item, print, tier, options.paperStock, candidates);
      if (positive(price)) borrowedTiers.push(tier);
    }
    if (!positive(price) && !positive(defaults?.[tier])) continue;
    sources[tier] = positive(price) ? 'shop' : 'market';
    rates[tier] = positive(price) ? price : defaults[tier];
  }
  if (!newRecipient && !defaults && !borrowedTiers.length) return null;
  return { ...item, expressPricing: { [paper]: rates }, marketSources: sources, borrowedTiers };
}

export function tagPrint(print, item) {
  const pages = print.pagePricing?.pages;
  const source = (tier) => item.marketSources?.[tier] ?? 'shop';
  if (pages) for (const page of pages) page.priceSource = source(page.tier);
  print.priceSource = pages ? sourceOf(pages) : source(print.colour === 'bw' ? 'bw' : 'full');
  const borrowedTiers = item.borrowedTiers?.filter((tier) => pages
    ? pages.some((page) => page.tier === tier)
    : tier === (print.colour === 'bw' ? 'bw' : 'full'));
  if (borrowedTiers?.length) print.marketResolved = { borrowedTiers };
  else if (item.marketSources && print.priceSource === 'shop') print.marketResolved = true;
}

// A market-only table box has no catalogue option ID. Keep the actual
// structured print and never snapshot a different size just to fill a group.
export function printCatalog(store, item, line) {
  if (
    !line.expressPrint?.paperPreview ||
    !line.expressPrint.priceSource ||
    line.optionIds?.length ||
    !expressTableListing(store.settings, item)
  )
    return store;
  return cloneApprovedCatalogView(store, {
    catalogOptionGroups: store.catalogOptionGroups.map((group) =>
      group.id === item.templateData.groupId ? { ...group, required: false } : group,
    ),
  });
}

export function marketSummary(source, shopId, at) {
  const store = approvedCatalogView(source);
  const prefs = store.paperPreferences?.[shopId];
  const policy = policyForShop(store, shopId);
  const rows = {};
  const result = {
    enabled: prefs?.marketEnabled !== false,
    systemEnabled: policy?.enabled === true,
    needsChoice: store.marketExisting?.has(shopId) === true && prefs?.marketEnabled == null,
    marketCount: 0,
    rows,
  };
  if (store.supplierProfiles.find((p) => p.userId === shopId)?.expressEnabled === false) return result;
  const items = store.catalogItems
    .filter(
      (item) =>
        item.supplierId === shopId &&
        marketListing(store, item) &&
        !catalogItemBlockers(store, item, { publicOnly: true, at, express: true }).length,
    )
    .sort(
      (a, b) => Number(expressTableListing(store.settings, b)) - Number(expressTableListing(store.settings, a)),
    );
  for (const paper of documentPapers) {
    const print = { productType: 'documents', paper, sides: 'one' };
    if (paperRestriction(store, shopId, print)) continue;
    for (const item of items) {
      const effective = effectiveDocument(store, item, print, items);
      for (const tier of tiers) {
        const own = optionRate(store, item, print, tier);
        const priceMinor = positive(own) ? own : effective?.expressPricing[paper]?.[tier];
        if (!positive(priceMinor)) continue;
        const priceSource = effective?.marketSources[tier] ?? 'shop';
        const previous = rows[paper]?.[tier];
        if (previous && (previous.priceSource === 'shop' || priceSource === 'market')) continue;
        (rows[paper] ||= {})[tier] = { priceMinor, priceSource };
      }
    }
    result.marketCount += Object.values(rows[paper] ?? {}).filter(row => row.priceSource === 'market').length;
  }
  return result;
}
