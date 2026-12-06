import { appendAudit } from './audit.js';
import { catalogReviewNotice } from './catalog-review-routes.js';
import { approvedCatalogView, listingSnapshot, startListingReview } from './catalog-review-state.js';
import { declaredDocumentRequestSupported } from './document-capabilities.js';
import { expressPriceProducts, expressPriceSettings, listingExpress } from './express.js';
import { EXPRESS_PLAN_SIZES } from './express-print.js';
import { expressCatalogOptions } from './express-orders.js';
import { expressShopLogo } from './express-shop-facts.js';
import { expressV2Selection, isExpressPrintV2 } from './express-shop-pricing.js';
import { privilegedAdminMemberships, queueInvalidate } from './notifications.js';
import { deliveryFeeForDistance, distanceMetersBetween, distanceZoneForDistance } from './operational-model.js';
import { listingPrintLayouts } from './print-layout.js';
import { isQuoteListing } from './quote-listings.js';
import { isReviewData, sameReviewData } from './review-data.js';
import { expressAvailability } from './shop-availability.js';
import { shopVisibleTo } from './shop-map-visibility.js';
import { bumpVersion, catalogItemBlockers, effectiveAcceptedFormats } from './supplier-catalog.js';
import { shopStopped } from './service-stops.js';
import { supplierMatchBlockersFor } from './supplier-eligibility.js';
import { supplierVerified } from './supplier-verification.js';
import { resolveCategoryCode } from './taxonomy.js';

const fail = (status, code) => { throw Object.assign(new Error(code), { status, code }); };
const object = v => v && typeof v === 'object' && !Array.isArray(v);
const positive = n => Number.isSafeInteger(n) && n > 0;
const sizeLabel = paper => paper.toUpperCase();
const colourLabels = { bw: 'B&W', colour: 'Colour', blue: 'Blue' };

export function expressPriceProduct(type, paper) {
  const config = expressPriceSettings(type, paper);
  if (!config) fail(400, 'invalid_express_product_type');
  return { type, code: config.code, name: config.name, unit: config.unit };
}

function productForFiles(type, files, paper) {
  return files?.length ? expressPriceSettings(type, files.find(file => expressPriceSettings(type, file?.paper)?.requiresManualSelection)?.paper)
    : expressPriceSettings(type, paper);
}

function printFacts(print) {
  return { ...print, ink: print.planType && print.colour };
}

function pricePath(config, print) {
  if (!config.pricePath) return [config.code === config.type ? print.paper : config.papers[0]];
  return [config.type, ...config.pricePath.map(key => print[key])];
}

const atPath = (record, path) => path.reduce((node, key) => node?.[key], record);

function configListing(config, item) {
  return !isQuoteListing(item) && item.subcategoryCode === config.subcategoryCode && config.pricingUnits.includes(item.pricingUnit);
}

// Whether this listing quotes the print the way the client's quote does.
function quotesPrint(store, item, config, print, clientId, at) {
  if (print.layout != null && !listingPrintLayouts(item).includes(print.layout)) return false;
  try {
    if (isExpressPrintV2(print)) {
      const file = (store.files || []).find(row => row.fileId === print.fileId && row.ownerId === clientId && row.state === 'ready');
      return Boolean(file && expressV2Selection(store, item, print, config.type, file, at));
    }
    return positive(expressCatalogOptions(store, item, { ...print, productType: config.type }, { ownPrice: true }).rateMinor);
  } catch (error) {
    if (error.status) return false;
    throw error;
  }
}

function hasLivePrice(store, supplierId, config, files, at, clientId) {
  const listings = store.catalogItems.filter(item => item.supplierId === supplierId && listingExpress(item)
    && configListing(config, item) && !catalogItemBlockers(store, item, { publicOnly: true, at, express: true }).length);
  if (!files?.length && config.pricePath) {
    return listings.some(item => Object.keys(item.expressPricing?.[config.type] || {}).length > 0);
  }
  const priced = (item, print) => quotesPrint(store, item, config, print, clientId, at);
  if (files?.length) return files.every(print => listings.some(item => priced(item, print)));
  return config.papers.some(paper => config.priceFields.some(({ colour }) =>
    listings.some(item => priced(item, { paper, colour, sides: 'one' }))));
}

// An Ask price answer never writes to a listing that is live or was ever
// approved: those prices change only through the shop's Catalogue and staff
// review. An answer may create a listing or update one never approved.
const everApproved = item => Boolean(item.approvedSnapshot) || (item.reviewStatus ?? 'approved') === 'approved';

function askPriceListingFor(store, supplierId, config, key) {
  return store.catalogItems.find(row => row.supplierId === supplierId && row.templateData?.expressAskPrice === key && configListing(config, row));
}

// On the approved view: an ever-approved Ask price listing must already quote
// every print of its group, so the answer leaves it alone and the live price
// stands. A group it cannot quote can never be answered.
function groupAnswerable(view, item, config, prints, clientId, at) {
  if (!item || !everApproved(item)) return true;
  return listingExpress(item) && !catalogItemBlockers(view, item, { publicOnly: true, at, express: true }).length
    && prints.every(print => quotesPrint(view, item, config, print, clientId, at));
}

function askPriceAnswerable(view, supplierId, config, files, productType, clientId, at) {
  if (!files?.length) {
    const item = !config.pricePath && askPriceListingFor(view, supplierId, config, config.code);
    return !item || !everApproved(item);
  }
  return [...askPriceSelections(files, productType)].every(([key, { config: group, prints }]) =>
    groupAnswerable(view, askPriceListingFor(view, supplierId, group, key), group, prints, clientId, at));
}

// The directory has no artwork. Check the shop's public options and prices
// for the selected paper without manufacturing a file or a preparation.
export function listingOffersPaper(store, item, config, paper) {
  const supported = config.type === 'plans' ? EXPRESS_PLAN_SIZES : [...config.papers, ...Object.keys(config.paperVariants || {})];
  const sizes = paper ? supported.filter(size => size === paper) : supported;
  return sizes.some(size => {
    const choices = config.type === 'plans'
      ? Object.entries(item.expressPricing?.plans || {}).flatMap(([planType, rates]) =>
        Object.entries(rates[size] || {}).filter(([, rate]) => positive(rate)).map(([colour]) => ({ planType, colour })))
      : [{ colour: 'bw' }, { colour: 'colour' }];
    return choices.some(choice => {
      try {
        const print = { ...choice, productType: config.type, printVersion: 2, sides: 'one', paper: size };
        const options = expressCatalogOptions(store, item, print, { ownPrice: true, unpriced: config.type === 'plans' });
        if (config.type === 'plans') return true;
        const tiers = item.expressPricing?.[size];
        return positive(tiers ? tiers[choice.colour === 'bw' ? 'bw' : 'full'] : options.rateMinor);
      } catch (error) {
        if (error.status) return false;
        throw error;
      }
    });
  });
}

export function directoryOffersPaper(store, supplierId, config, paper, at) {
  return store.catalogItems.some(item => item.supplierId === supplierId
    && directoryListingOffersPaper(store, item, config, paper, at));
}

export function directoryListingOffersPaper(store, item, config, paper, at) {
  return listingExpress(item) && configListing(config, item)
    && !catalogItemBlockers(store, item, { publicOnly: true, at, express: true }).length
    && listingOffersPaper(store, item, config, paper);
}

function productListings(store, supplierId, at) {
  const view = approvedCatalogView(store);
  return expressPriceProducts().map(config => ({
    product: expressPriceProduct(config.type, config.code),
    noPricesYet: !hasLivePrice(view, supplierId, config, null, at),
  }));
}

export function askPriceStatus(store, supplierId, at) {
  const products = productListings(store, supplierId, at);
  return { noPricesYet: products.some(row => row.noPricesYet && expressPriceSettings(row.product.type).papers?.length
    && row.product.code === row.product.type), products };
}

// Ask price creates a shop's first live line for a product, so it must never
// do that for a shop staff stopped. The stop is shop-level (src/service-stops.js):
// while the shop holds a stop staff have not cleared, or any of its lines is
// suspended, it gets no pin, send or answer, whatever the product. A draft,
// pending or withdrawn line is the shop's own and never a stop; a shop with no
// lines and no stop stays askable.

// One gate for the pin list, the client's send and the shop's answer.
function eligibleProfile(store, profile, client, config, files, mode, at, blockers) {
  if (!profile || profile.homePrinter || profile.supplierType === 'home' || profile.expressEnabled === false
    || !Number.isFinite(profile.shop?.lat) || !Number.isFinite(profile.shop?.lng)
    || !store.approvalCases.some(row => row.userId === profile.userId && row.kind === 'supplier' && row.status === 'approved')
    || blockers(profile.userId, profile).length || !shopVisibleTo(profile, client)
    || shopStopped(store, profile.userId)) return false;
  const owner = store.users.find(user => user.id === profile.userId);
  if (!owner || !sameReviewData(owner, client)) return false;
  if (!store.taxonomy.subcategories.some(row => row.code === config.subcategoryCode && row.active !== false)) return false;
  const availability = expressAvailability(profile, store.settings, at, mode);
  if (!availability || availability.nightWindow && !config.nightAllowed) return false;
  if (config.subcategoryCode === 'document_printing' && files?.some(file =>
    !declaredDocumentRequestSupported(store, profile.userId, {
      expressPrint: { ...file, colour: file.colour ?? (file.colourMode === 'all_bw' ? 'bw' : 'colour') },
    }))) return false;
  return true;
}

export function askPriceShops(source, client, options, at) {
  if (options.acceptFirst !== true || !(source.settings.expressAskPriceVisible === true || isReviewData(client))) return [];
  const { location, fulfillmentMode: mode = 'pickup', productType = 'documents', files, paper, verifiedOnly, sort } = options;
  const config = productForFiles(productType, files, paper);
  if (!config) return [];
  const store = approvedCatalogView(source);
  const blockers = supplierMatchBlockersFor(store, at);
  return store.supplierProfiles.flatMap(profile => {
    const supplierId = profile.userId;
    if (!eligibleProfile(store, profile, client, config, files, mode, at, blockers)
      || hasLivePrice(store, supplierId, config, files, at, client.id)
      || !askPriceAnswerable(store, supplierId, config, files, productType, client.id, at)) return [];
    const verified = supplierVerified(store, supplierId);
    if (verifiedOnly && !verified) return [];
    const distanceMeters = distanceMetersBetween(location, profile.shop);
    const distanceZone = distanceZoneForDistance(distanceMeters, store.settings);
    const zone = { ...distanceZone, code: ({ nearby: 'A', away: 'B', long_distance: 'C' })[distanceZone.key] ?? null };
    if (sort === 'nearby' && mode === 'delivery' && !zone.code) return [];
    return [{ supplierId, name: profile.shopName || 'Shop', address: profile.shop.label || '', location: structuredClone(profile.shop),
      printerType: 'shop', verified, verificationLevel: verified ? 'verified' : 'starter', logo: expressShopLogo(store, supplierId, false),
      distanceMeters, distanceZone, zone, isOpenNow: true, openStatus: 'open', catalogItemIds: [],
      ...(mode === 'delivery' ? { deliveryFareMinor: deliveryFeeForDistance(distanceMeters, store.settings) } : {}),
      expressAvailable: false, selectable: false, askPrice: true, product: expressPriceProduct(config.type, config.code) }];
  }).sort((a, b) => a.distanceMeters - b.distanceMeters || a.supplierId.localeCompare(b.supplierId));
}

export function addAskPriceShops(read, askShops) {
  // A shop whose price waits for a pending preview is already on the map.
  const quoted = new Set(read.shops.filter(shop => shop.quote?.status === 'priced' || shop.pricePending === true).map(shop => shop.supplierId));
  const pins = askShops.filter(shop => !quoted.has(shop.supplierId));
  const excluded = new Set(pins.map(shop => shop.supplierId));
  return { ...read, shops: [...read.shops.filter(shop => !excluded.has(shop.supplierId)), ...pins] };
}

function categoryServices(store, supplierId, config) {
  const category = store.taxonomy.subcategories.find(row => row.code === config.subcategoryCode)?.categoryCode;
  return (store.supplierServices || []).filter(service => service.supplierId === supplierId
    && resolveCategoryCode(store.taxonomy, service.categoryCode)?.code === category);
}

function prefill(store, supplierId, config, print, fields) {
  const path = pricePath(config, print);
  const listings = store.catalogItems.filter(item => item.supplierId === supplierId && configListing(config, item));
  const capability = categoryServices(store, supplierId, config).flatMap(service => [service.documentCapabilities?.pricesMinor,
    service.documentCapabilities?.a3PricesMinor ? { a3: { bw: service.documentCapabilities.a3PricesMinor.bw, full: service.documentCapabilities.a3PricesMinor.colour } } : null]);
  const signup = (store.supplierSignups || []).find(row => row.supplierId === supplierId);
  const onboarding = signup?.steps?.prints?.[config.type];
  const stored = [...listings.map(item => item.expressPricing), ...capability, onboarding?.pricesMinor];
  return Object.fromEntries(fields.map(field => {
    const fieldPath = field.tiers ? [...path, field.tiers.at(-1)] : path;
    const values = [...new Set(stored.map(prices => atPath(prices, fieldPath)).filter(positive))];
    if (!values.length && field.colour) {
      for (const item of listings) {
        if (item.pricedByColour || !positive(item.basePriceMinor)) continue;
        try {
          const { rateMinor } = expressCatalogOptions(store, item, { ...print, productType: config.type, colour: field.colour }, { ownPrice: true });
          if (positive(rateMinor) && rateMinor % 100 === 0 && !values.includes(rateMinor)) values.push(rateMinor);
        } catch (error) { if (!error.status) throw error; }
      }
    }
    return [field.key, values.length === 1 && values[0] % 100 === 0 ? values[0] : null];
  }));
}

export function askPriceSelections(prints, productType) {
  const result = new Map();
  for (const original of prints) {
    const print = printFacts(original);
    const config = expressPriceSettings(print.productType ?? productType, print.paper);
    const key = config.pricePath ? config.pricePath.map(field => print[field]).join(':') : config.code;
    if (!result.has(key)) result.set(key, { config, print, prints: [] });
    result.get(key).prints.push(print);
  }
  return result;
}

function unitCounts(config, prints) {
  const counts = Object.fromEntries(config.priceFields.map(field => [field.key, 0n]));
  for (const print of prints) {
    for (const field of config.priceFields) {
      const units = !field.tiers ? print.pages.printed
        : print.pagePricing ? print.pagePricing.pages.filter(page => field.tiers.includes(page.tier)).length
          : print.colour === field.colour ? print.pages.printed : 0;
      counts[field.key] += BigInt(units) * BigInt(print.copies);
    }
  }
  return Object.fromEntries(Object.entries(counts).map(([key, units]) => {
    if (units > BigInt(Number.MAX_SAFE_INTEGER)) fail(400, 'invalid_money');
    return [key, Number(units)];
  }));
}

export function askPriceFields(store, order) {
  const supplierId = order.supplierId;
  return [...askPriceSelections(order.expressOrder.printSettings, order.expressOrder.product.type)].map(([key, { config, print, prints }]) => {
    const product = expressPriceProduct(config.type, config.code);
    return { key, product, paper: config.pricePath ? print.paper : null, planType: print.planType ?? null, ink: print.ink ?? null,
      fields: config.priceFields.map(({ key, label }) => ({ key, label, unit: config.unit })),
      unitCounts: unitCounts(config, prints), valuesMinor: prefill(store, supplierId, config, print, config.priceFields) };
  });
}

// A new listing takes the answer for every paper, as the shop's first price.
// A listing that was never approved gains the asked papers (Documents) or the
// asked path (Plans); its other draft rows stay as they are.
function setRate(item, config, print, prints, prices, created) {
  let rates = [[pricePath(config, print), prices[config.priceFields[0].key]]];
  if (!config.pricePath) {
    const papers = created ? config.papers : [...new Set(prints.map(row => row.paper))].filter(paper => config.papers.includes(paper));
    rates = papers.flatMap(paper => config.priceFields.flatMap(field => field.tiers.map(tier => [[paper, tier], prices[field.key]])));
  }
  for (const [path, value] of rates) {
    const container = path.slice(0, -1).reduce((node, key) => node[key] ||= {}, item.expressPricing ||= {});
    container[path.at(-1)] = value;
  }
}

function owningService(store, supplierId, config, id, at) {
  const category = store.taxonomy.subcategories.find(row => row.code === config.subcategoryCode && row.active !== false);
  if (!category) fail(409, 'express_listing_unavailable');
  const services = categoryServices(store, supplierId, config);
  const canHostListing = row => row.state === 'live' && (store.supplierServiceFileFormats || [])
    .some(format => format.supplierServiceId === row.id && format.formatCode === 'pdf');
  const declared = services.filter(row => row.documentCapabilities);
  // A single declared service can own the listing directly. Separate declarations
  // still constrain every print through the shared document capability gate.
  const service = declared.length === 1 && canHostListing(declared[0]) ? declared[0]
    : services.find(row => !row.documentCapabilities && canHostListing(row));
  if (service) return service;
  const created = { id: id('svc'), supplierId, categoryCode: category.categoryCode, expressAskPriceOnly: true, state: 'live',
    pricingBasis: config.pricingUnits[0], referenceRateMinor: 0, turnaroundHours: 1, turnaroundMinutes: 60,
    version: 1, createdAt: at, updatedAt: at };
  (store.supplierServices ||= []).push(created);
  (store.supplierServiceFileFormats ||= []).push({ supplierServiceId: created.id, formatCode: 'pdf' });
  return created;
}

function addOptions(store, item, name, values, id, at) {
  const group = { id: id('cog'), catalogItemId: item.id, name, kind: 'spec', required: true, sortOrder: (store.catalogOptionGroups || []).filter(row => row.catalogItemId === item.id).length,
    version: 1, createdAt: at, updatedAt: at };
  (store.catalogOptionGroups ||= []).push(group);
  (store.catalogOptions ||= []).push(...values.map((label, sortOrder) => ({ id: id('cop'), optionGroupId: group.id,
    label, priceModifierMinor: 0, active: true, sortOrder, version: 1, createdAt: at, updatedAt: at })));
}

export function askPriceListing(store, supplierId, config, key, print, { id, at }, temporary = false) {
  const service = owningService(store, supplierId, config, id, at);
  const item = { id: id('sci'), supplierId, supplierServiceId: service.id, subcategoryCode: config.subcategoryCode,
    name: config.name, description: '', basePriceMinor: 0, pricingUnit: config.pricingUnits[0], turnaroundMode: 'inherit',
    fileFormatMode: 'inherit', active: true, express: true, reviewStatus: temporary ? 'approved' : 'pending',
    printLayouts: ['fit_to_paper', 'actual_size_centered', 'actual_size_original_position'],
    templateData: { expressAskPrice: key }, sortOrder: store.catalogItems.filter(row => row.supplierId === supplierId).length,
    version: 1, createdAt: at, updatedAt: at };
  store.catalogItems.push(item);
  addOptions(store, item, 'Paper size', (config.papers ?? [print.paper]).map(sizeLabel), id, at);
  if (config.pricePath) {
    addOptions(store, item, 'Plan type', [print.planType], id, at);
    addOptions(store, item, 'Colour', [colourLabels[print.ink]], id, at);
  }
  if (!effectiveAcceptedFormats(store, item).length) fail(409, 'express_listing_unavailable');
  return item;
}

export function saveAskPrices(store, order, user, pricesMinor, { at, id }) {
  const fields = askPriceFields(store, order);
  if (!object(pricesMinor) || Object.keys(pricesMinor).length !== fields.length || fields.some(group => {
    const values = Object.hasOwn(pricesMinor, group.key) && pricesMinor[group.key];
    return !object(values) || Object.keys(values).length !== group.fields.length || group.fields.some(field => !positive(values[field.key]) || values[field.key] % 100 !== 0);
  })) fail(400, 'invalid_express_ask_prices');
  const client = store.users.find(row => row.id === order.clientId);
  const shop = store.supplierProfiles.find(row => row.userId === order.supplierId);
  const prints = order.expressOrder.printSettings;
  if (!client || !sameReviewData(order, client) || !eligibleProfile(store, shop, client, productForFiles(order.expressOrder.product.type, prints),
    prints, order.fulfillmentMode, at, supplierMatchBlockersFor(store, at))) fail(409, 'express_shop_unavailable');
  const autoLive = store.settings.expressAskPriceAutoLive === true && (isReviewData(order) || store.settings.expressAskPriceVisible === true);
  const view = approvedCatalogView(store);
  const groups = [...askPriceSelections(prints, order.expressOrder.product.type)].map(([key, group]) =>
    ({ key, ...group, item: askPriceListingFor(store, order.supplierId, group.config, key) }));
  // A listing approved since the ask may not quote it: write nothing at all,
  // send no card, and leave the price to the shop's Catalogue and review.
  const answerable = groups.every(({ key, config, prints: asked }) =>
    groupAnswerable(view, askPriceListingFor(view, order.supplierId, config, key), config, asked, order.clientId, at));
  const listings = [];
  let queued = false;
  for (const { key, config, print, prints: asked, item: existing } of groups) {
    let item = existing;
    if (!answerable || (item && everApproved(item))) {
      // The live listing already quotes this group, or the answer cannot be
      // published at all: the approved listing stays exactly as it is.
      if (item) listings.push({ id: item.id, version: item.version, reviewStatus: item.reviewStatus ?? 'approved' });
      continue;
    }
    if (item && (item.active === false || item.suspendedAt || item.suspendReason
      || !store.supplierServices.some(service => service.id === item.supplierServiceId && service.state === 'live'))) fail(409, 'express_listing_unavailable');
    const created = !item;
    const prior = item && listingSnapshot(store, item);
    if (created) item = askPriceListing(store, order.supplierId, config, key, print, { id, at });
    else bumpVersion(item, at);
    const prices = pricesMinor[key];
    setRate(item, config, print, asked, prices, created);
    item.basePriceMinor ||= Math.min(...Object.values(prices));
    item.express = true;
    // Only the shop's first price can publish itself; an earlier unapproved
    // answer, pending or sent back, stays with staff review.
    const publish = autoLive && created;
    if (publish) {
      item.reviewStatus = 'approved';
      item.reviewReason = null;
      item.reviewedAt = at;
      item.reviewedBy = null;
      item.approvedSnapshot = null;
    } else {
      startListingReview(store, item, prior);
      queued = true;
    }
    catalogReviewNotice(store, item, { id, now: () => at }, publish ? 'catalog_review_decided' : 'catalog_review_pending');
    appendAudit(store, { actor: user, action: 'catalog_item.express_ask_price_saved', entityType: 'supplier_catalog_item',
      entityId: item.id, orderId: order.id, detail: { productCode: config.code, reviewStatus: item.reviewStatus } }, { at, id });
    listings.push({ id: item.id, version: item.version, reviewStatus: item.reviewStatus });
  }
  const subtotal = fields.reduce((sum, group) => sum + group.fields.reduce((amount, field) =>
    amount + BigInt(group.unitCounts[field.key]) * BigInt(pricesMinor[group.key][field.key]), 0n), 0n);
  if (subtotal > BigInt(Number.MAX_SAFE_INTEGER)) fail(400, 'invalid_money');
  // The rollout gate decides whether this answer can become a price card; a
  // review queued by this answer always holds the card back.
  const listingStatus = queued ? 'pending_review' : autoLive && answerable ? 'live' : 'unchanged';
  return { listingStatus, listings, printingMinor: Number(subtotal) };
}

export function notifyAskPriceMissed(store, order, { at, id }) {
  const owners = (store.shopMemberships || []).filter(row => row.shopId === order.supplierId && row.status === 'active' && row.role === 'owner');
  const suppliers = owners.length ? owners.map(row => ({ userId: row.userId, role: 'supplier' })) : [{ userId: order.supplierId, role: 'supplier' }];
  for (const { userId, role } of [...suppliers, ...privilegedAdminMemberships(store)]) {
    (store.notifications ||= []).push({ id: id('ntf'), userId, appRole: role, orderId: order.id, at, read: false,
      type: 'express_ask_price_missed', shopId: order.supplierId,
      ...(role === 'supplier' ? { title: 'You missed a job', body: 'Set your prices so students can order from you.' }
        : { title: 'Shop missed an Ask price job', body: 'The client can choose another shop.' }) });
  }
  queueInvalidate(store, { resource: 'notifications', userIds: suppliers.map(row => row.userId) });
}
