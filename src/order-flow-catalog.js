import { PAPER_PREVIEW, paperTrial } from './paper-eligibility.js';
// Category ordering uses the approved Add products table, including its stable
// box keys. Never accept a listing ID, price, page count or file type from a job.
import { sizedServices, previewControls, previewOptionIds, previewFacts, previewDimensions } from './one-order-preview.js';
import { applicableVolumeTier, baseRateMinor } from './pricing.js';
import { READY_TIME_CHIPS } from './product-template-data.js';
import { ensureExpressPreview } from './express-print.js';
import { derivedOptions, liveCategoryCode } from './add-products.js';
import { minimumOrderPieces } from './add-products-projection.js';
import { catalogGroupsForItem, publicCatalogItem, clientMoneyMinor, selectedCatalogPrice } from './supplier-catalog.js';
import { supplierMatchBlockersFor } from './supplier-eligibility.js';
import { supplierVerified } from './supplier-verification.js';
import { shopHoursStatus } from './shop-hours.js';
import { shopVisibleTo } from './shop-map-visibility.js';
import { publicShopRating } from './shop-rating.js';
import { documentPagesFor } from './document-pages.js';
import { artworkCodeForContentType, publicAcceptedFormats } from './file-formats.js';
import { EXPRESS_LINK_FORMATS, validateArtworkLinks } from './artwork-links.js';
import { assertArtworkAttachmentLimit, writeArtworkAttachments } from './artwork-attachments.js';
import { evaluateBigOrder } from './big-orders.js';
import { distanceMetersBetween } from './operational-model.js';
import { gridgoOfficePoint } from './gridgo-office.js';
import { projectListingGroup } from './order-match.js';
import { fitsDeadline } from './availability.js';
import { listingPrintLayouts } from './print-layout.js';
import { homePrinterStatus } from './home-printers.js';
import { expressLinePrice, expressPoint } from './express-orders.js';
import { expressPaymentMethods } from './express-shop-facts.js';
import { expressCheckoutFeeSchedule, expressPaymentOptions, publicExpressFeeRule } from './express-checkout-rules.js';
import { serviceFeeMoney } from './service-fee.js';
import { sumMinor } from './refund-policy.js';
import { availableVouchers } from './vouchers.js';
import { quoteRequestFulfillment, createExpressDraft, expressDraftLines, lockCartFeeSchedules, clientCartQuote, cartLineSubtotal, cartVoucherPlan } from './order-match-routes.js';

export function fail(code, status = 409, details) {
  throw Object.assign(new Error(code), { code, status, details });
}
export const positive = n => Number.isSafeInteger(n) && n > 0;
const unique = values => [...new Set(values)];
const pack = item => item.pricingUnit === 'per_package' ? item.packageQty : 1;
const gcd = (a, b) => b ? gcd(b, a % b) : a;
const control = (key, label, values) => ({ key, label, options: values.map(id => ({ id, label: id.replaceAll('_', ' ') })) });

export function catalogue(store, client, at, category, serviceId, one = false) {
  const blockers = supplierMatchBlockersFor(store, at);
  const profiles = new Map(store.supplierProfiles.map(p => [p.userId, p]));
  const result = [];
  for (const service of store.addProductsServices) {
    const categoryCode = liveCategoryCode(store.taxonomy, service.subcategoryCode);
    if (!categoryCode || service.active === false || (serviceId && service.id !== serviceId)
        || (category && categoryCode !== category)) continue;
    const express = service.express ?? null;
    const schedule = express ? expressCheckoutFeeSchedule(store.settings) : null;
    const listings = [], rates = new Map(), codes = new Set(), offered = new Set(), minimums = new Map();
    const open = service.status === 'open' && categoryCode !== 'recognition_awards_signage';
    for (const item of open ? store.catalogItems : []) {
      if (item.templateData?.addProductsServiceId !== service.id || (item.templateData.addProductsExpress ?? null) !== express) continue;
      const profile = profiles.get(item.supplierId);
      if (!profile || !shopVisibleTo(profile, client) || blockers(item.supplierId, profile).length
          || (!express && (profile.homePrinter || profile.supplierType === 'home'))) continue;
      const optionsForRead = { at, express: !!express };
      const listing = publicCatalogItem(store, item, optionsForRead);
      if (!listing || (express && (!listing.express || profile.expressEnabled === false))) continue;
      const options = new Map();
      for (const group of catalogGroupsForItem(store, item.id, { includeInactiveOptions: false })) {
        for (const option of group.options) {
          const key = item.templateData.optionKeys?.[option.id];
          if (!key) continue;
          const price = item.basePriceMinor + option.priceModifierMinor;
          const amount = express ? price + serviceFeeMoney(price, schedule).grossServiceFeeMinor
            : clientMoneyMinor(store, price);
          if (!positive(amount)) continue;
          const unit = 'per ' + item.unitName + (pack(item) > 1 ? ' of ' + pack(item) : '');
          const best = rates.get(unit);
          if (!best || amount < best.amount || (amount === best.amount && price < best.price)) rates.set(unit, { amount, price });
          offered.add(key);
          options.set(key, option.id);
        }
      }
      if (!options.size) continue;
      // Express quantity is copies. A page minimum cannot be converted
      // before the files are known. For packs the user enters pieces.
      if (!express && item.supplierId !== client.id && shopHoursStatus(profile, store.settings, at).isOpenNow) {
        const minimum = minimumOrderPieces(item) ?? (pack(item) > 1 ? pack(item) : null);
        for (const key of options.keys()) {
          // A shop without a minimum can take a single unit.
          const current = minimums.get(key);
          if (current === undefined || minimum == null || (current != null && minimum < current)) minimums.set(key, minimum);
        }
      }
      const acceptedCodes = listing.acceptedFormats.map(f => f.code);
      if (express) acceptedCodes.push(...EXPRESS_LINK_FORMATS.map(f => f.code));
      for (const code of acceptedCodes) codes.add(code);
      listings.push({ item, listing, profile, options, acceptedCodes: unique(acceptedCodes) });
    }
    const options = derivedOptions(service.table).filter(o => offered.has(o.key)).map(o => ({
      id: o.key, label: o.label,
      ...(minimums.get(o.key) != null ? { minimumOrderPieces: minimums.get(o.key) } : {}),
    }));
    const controls = [{ key: 'box', label: 'Print options', options }];
    if (express === 'documents') controls.push({ key: 'sides', label: 'Sides', options: [
      { id: 'one', label: 'One side' }, { id: 'two', label: 'Two sides' },
    ] });
    const layouts = unique(listings.flatMap(({ item }) => listingPrintLayouts(item)));
    if (layouts.length) controls.push(control('layout', 'Print layout', layouts));
    const times = listings.map(({ item }) => item.templateData.readyTime);
    const fastest = Math.min(...times.filter(positive));
    const chip = READY_TIME_CHIPS.find(c => times.includes(c.code));
    const print = {
      serviceId: service.id, name: service.name, symbol: service.symbol, description: service.subtitle || '',
      status: options.length ? 'open' : 'soon', express,
      readyLine: Number.isFinite(fastest) ? 'From ' + fastest + ' minutes' : chip?.label ?? 'Coming soon',
      rates: [...rates].map(([unit, { amount, price }]) => ({
        unit, clientBasePriceMinor: amount,
        // Detail jobs are shared with the shop. Only the client category
        // catalogue gets the public Express page rate and fee terms.
        ...(category && express === 'documents' ? { perPageMinor: price, gridgoFeeRule: publicExpressFeeRule(schedule) } : {}),
      })),
      formats: publicAcceptedFormats(store).filter(f => codes.has(f.code)), controls,
      quantityStep: listings.map(({ item }) => pack(item)).reduce(gcd, 0) || 1,
      quantityUnit: express ? 'copies' : 'pcs', perPage: !!express,
    };
    result.push({ print, listings, categoryCode, sort: service.sortOrder });
  }
  if (one) {
    result.push(...sizedServices(store, client, at, category, serviceId, profiles, blockers));
    for (const entry of result) previewControls(store, entry);
  }
  return result.sort((a, b) => a.sort - b.sort);
}

export function prepareJob(store, client, input, at, one = false) {
  const { serviceId, quantity, specs, fileIds, artworkLinks = [] } = input;
  if (typeof serviceId !== 'string' || !serviceId || !positive(quantity) || quantity > 2147483647 || !specs || typeof specs !== 'object' || Array.isArray(specs)
      || !Array.isArray(fileIds) || !fileIds.length || unique(fileIds).length !== fileIds.length) fail('invalid_order_job', 400);
  const entry = catalogue(store, client, at, null, serviceId, one)[0];
  if (!entry || entry.print.status !== 'open') fail('service_unavailable');
  const { print } = entry;
  if (quantity % print.quantityStep || Object.keys(specs).some(k => !print.controls.some(c => c.key === k)) ||
      print.controls.some(c => (!c.optional || Object.hasOwn(specs, c.key)) && !c.options.some(o => o.id === specs[c.key]))) fail('invalid_order_specs', 400);
  const links = validateArtworkLinks(artworkLinks, print.formats);
  assertArtworkAttachmentLimit([...fileIds, ...links]);
  let pages = 0;
  const files = fileIds.map(fileId => {
    const f = store.files.find(row => row.fileId === fileId && row.ownerId === client.id && row.purpose === 'artwork');
    if (!f) fail('file_not_found', 404);
    if (f.state !== 'ready' || f.deletedAt || f.deleteRequestedAt || f.savedFileDeletionRequestedAt || f.artworkCheck?.status !== 'passed') fail('artwork_file_check_failed');
    const formatCode = artworkCodeForContentType(f.detectedContentType);
    if (!print.formats.some(format => format.code === formatCode)) fail('artwork_file_format_not_accepted');
    const { originalFilename, detectedContentType, size, state } = f;
    const pageCount = print.perPage ? documentPagesFor(store, { pricingUnit: 'per_page' }, { artworkFileId: fileId }, null, { required: true }).printed : f.detected?.pageCount;
    if (print.perPage) pages += pageCount;
    return { formatCode, file: { fileId, originalFilename, detectedContentType, size, state, detected: { pageCount, ...(one ? previewDimensions(f.detected) : {}) } } };
  });
  const units = print.perPage ? pages * quantity : quantity;
  if (!positive(units)) fail('invalid_quantity', 400);
  // Preview groups custom listings under display IDs. Use the selected
  // product's subcategory for the same piece limit as basket checkout.
  const custom = entry.listings.find(r => r.custom && r.options.has(specs.box));
  const limit = evaluateBigOrder(store, [custom ? { item: custom.item, quantity: units } : { serviceId, quantity: units }]);
  return { ...entry, paperPreview: Boolean(print.express && paperTrial(store)), limit, units, client, at, job: { service: print, files, links, specs, quantity, ...(one ? previewFacts(print, input, files) : {}) } };
}

function expressFiles(job, box) {
  const { files, links, quantity, specs } = job;
  const ink = box.tiers[0];
  return files.map(({ file }, index) => ({ fileId: file.fileId, copies: quantity,
    colour: box.planType ? ink : ink === 'bw' ? 'bw' : 'colour',
    ...(ink === 'light' ? { colourMode: 'auto' } : {}),
    paper: (box.sizes || box.papers)[0], planType: box.planType, ink,
    sides: specs.sides || 'one', layout: specs.layout, acceptedWarnings: [], artworkLinks: index ? [] : links }));
}

// Plans and measured colour use the existing upload analysis worker. A pending
// preview never falls back to a guessed rate or a different table box.
export function prepareFlowPreview(store, ctx, { acknowledgeFallback = true } = {}) {
  if (!ctx.print.express) return null;
  const box = ctx.listings.find(r => r.options.has(ctx.job.specs.box))?.item.templateData.expressBoxes?.[ctx.job.specs.box];
  if (!box || (!box.planType && !box.tiers.includes('light'))) return null;
  let pending = false, mutated = false;
  for (const input of expressFiles(ctx.job, box)) {
    const file = store.files.find(f => f.fileId === input.fileId);
    const preview = ensureExpressPreview(store, file, input, ctx.print.express, ctx.at);
    if (acknowledgeFallback && preview.analysis?.status === 'failed' && preview.analysis.stage2FailureUnseen) {
      delete preview.analysis.stage2FailureUnseen;
      mutated = true;
    }
    mutated ||= preview.queued;
    pending ||= preview.analysis?.status === 'pending';
  }
  return { pending, mutated };
}

function regularCart(client, { fulfillmentMode, dropoff }, id, at) {
  return { id: id('cart'), clientId: client.id, state: 'draft', version: 1, serviceLevel: 'standard', scheduledFor: null,
    fulfillmentMode, defaultDropoff: fulfillmentMode === 'delivery' ? dropoff : null, requestFulfillment: { fulfillmentMode, dropoff },
    createdAt: at, updatedAt: at };
}

function draft(store, ctx, row, destination, id, dated, { allowPendingOutput = false, allowUnseenStage2Failure = false } = {}) {
  const { client, job, print, at } = ctx;
  const { item, options } = row;
  const { fulfillmentMode, dropoff } = destination;
  const { specs, files, links, quantity } = job;
  const optionId = options.get(specs.box);
  const layouts = listingPrintLayouts(item);
  if (!options.has(specs.box) || quantity % pack(item) || ctx.units < (minimumOrderPieces(item) ?? 1)
      || [...files, ...links].some(f => !row.acceptedCodes.includes(f.formatCode))
      || (layouts.length && !layouts.includes(specs.layout))) fail('shop_ineligible');
  if (print.express) {
    const box = item.templateData.expressBoxes?.[specs.box];
    if (!box) fail('express_listing_unavailable');
    const body = { [PAPER_PREVIEW]: ctx.paperPreview === true, acceptFirst: true, supplierId: item.supplierId, productType: print.express,
      location: destination.origin, fulfillmentMode, dropoff,
      files: expressFiles(job, box).map(input => ({ ...input, catalogItemId: item.id })),
    };
    const scratch = { ...store, carts: [], cartLines: [], foundingTesters: [] };
    // Dated files use the same measured page prices. No Express routing,
    // allowance, fee schedule, automatic review or counter settlement.
    if (dated) {
      if (row.profile.homePrinter || row.profile.supplierType === 'home') fail('shop_ineligible');
      const cart = regularCart(client, destination, id, at);
      const lines = expressDraftLines(store, client, { supplierId: item.supplierId, catalogItemIds: [item.id] },
        body, { cartId: cart.id, id, at, productType: print.express, acceptFirst: true, designLinks: 'draft', allowPendingOutput, allowUnseenStage2Failure });
      for (const line of lines) line.expressPrint.dated = true;
      lockCartFeeSchedules({ ...store, cartLines: lines }, cart, at);
      return { cart, lines };
    }
    const result = createExpressDraft(scratch, client, body, id, at, null, null, { designLinks: 'draft', allowPendingOutput, allowUnseenStage2Failure });
    // A measured document's line uses its dearest printed tier. The Express
    // engine has checked every measured tier on this exact approved listing.
    if (scratch.cartLines.some(line => line.catalogItemId !== item.id ||
        (!line.expressPrint.pagePricing && !line.optionIds.includes(optionId)))) fail('express_listing_unavailable');
    return { cart: scratch.carts[0], lines: scratch.cartLines, shop: result.body.shop };
  }
  const cart = regularCart(client, destination, id, at);
  const line = { id: id('cline'), cartId: cart.id, supplierId: item.supplierId, catalogItemId: item.id,
    optionIds: row.extras ? previewOptionIds(row, specs, job.measurement, store) : [optionId],
    quantity: quantity / pack(item), sortOrder: 0, structuredSpec: { ...specs,
      ...(job.sizeCounts ? { sizeCounts: job.sizeCounts } : {}),
      ...(job.sizeOverrideFileIds?.length ? { sizeOverrideFileIds: job.sizeOverrideFileIds } : {}) },
    ...(job.measurement ? { measurement: job.measurement } : {}),
    printLayout: layouts.length ? specs.layout : null, createdAt: at, updatedAt: at };
  writeArtworkAttachments(line, { artworkAttachments: [
    ...files.map(({ file }) => ({ kind: 'file', fileId: file.fileId })), ...links.map(link => ({ ...link, kind: 'link' })),
  ] }, print.formats);
  lockCartFeeSchedules({ ...store, cartLines: [line] }, cart, at);
  return { cart, lines: [line] };
}

// A negotiated unit rate replaces the base actually used by pricing.
// A listing's flat rush surcharge stays on the line exactly once.
function listingBase(store, item, selection, quantity) {
  if (!selection.dated) return item.basePriceMinor;
  const speedTier = store.catalogSpeedTiers.find(t => t.catalogItemId === item.id && t.id === selection.speedTierId);
  const volumeTiers = store.catalogPriceTiers.filter(t => t.catalogItemId === item.id);
  return Number(baseRateMinor({ basePriceMinor: item.basePriceMinor, volumeTiers, speedTier, quantity }));
}

export function priceJob(store, ctx, selection, id, { allowPendingOutput = false, allowUnseenStage2Failure = false } = {}) {
  const { client, print, at, units } = ctx;
  const { supplierId, addressId, unitMinor, readyAt } = selection;
  // Pay must price the agreed voucher (including an explicit absence) on
  // every draft. Keep the normal expiry, campaign and reservation checks.
  if (Object.hasOwn(selection, 'voucherId')) {
    store = { ...store, vouchers: store.vouchers.filter(v => v.id === selection.voucherId) };
  }
  const row = ctx.listings.find(r => r.item.supplierId === supplierId && (!selection.itemId || selection.itemId === r.item.id)
    && (!r.custom || r.options.has(ctx.job.specs.box)));
  if (!row || supplierId === client.id) fail('shop_ineligible');
  const { item, profile } = row;
  const origin = selection.origin ? expressPoint(selection.origin) : gridgoOfficePoint();
  const express = print.express && !selection.dated;
  const deliveryOnly = selection.deferFulfillment && express && profile.homePrinter && !homePrinterStatus(store, profile, at).allowHomePickup;
  const destination = deliveryOnly ? { fulfillmentMode: 'delivery', dropoff: { ...origin, label: 'Map location' } }
    : selection.deferFulfillment || (addressId === null && express) ? { fulfillmentMode: 'pickup', dropoff: null }
    : quoteRequestFulfillment(store, client, addressId === null ? { fulfillmentMode: 'pickup' }
      : addressId ? { addressId } : { dropoff: { ...origin, label: 'Map location' } });
  const { cart, lines, shop } = draft(store, ctx, row, { ...destination, origin }, id, selection.dated, { allowPendingOutput, allowUnseenStage2Failure });
  if (ctx.job.specialInstructions) lines[0].specialInstructions = ctx.job.specialInstructions;
  if (selection.deferFulfillment) {
    // Check delivery-only printers against Express using the map location.
    // Quote printing alone until Pay supplies the actual client address.
    delete cart.requestFulfillment;
    cart.fulfillmentMode = 'pickup';
    cart.defaultDropoff = null;
  }
  if (selection.speedTierId) for (const line of lines) line.speedTierId = selection.speedTierId;
  if (selection.schedule) {
    for (const line of lines) {
      if (!line.serviceFeeSnapshot) fail('shop_ineligible');
      line.serviceFeeSnapshot.schedule = selection.schedule;
    }
  }
  const listed = print.express ? lines[0].expressPrint.rateMinor : selectedCatalogPrice(store, item, lines[0].optionIds).effectiveUnitPriceMinor;
  const privateRates = {};
  if (unitMinor != null) {
    if (!positive(unitMinor)) fail('invalid_shop_price', 400);
    if (print.express) {
      for (const { expressPrint: print, quantity } of lines) {
        print.rateMinor = unitMinor;
        if (print.pagePricing) {
          const subtotal = BigInt(unitMinor) * BigInt(quantity) * BigInt(print.pagePricing.pages.length);
          if (subtotal > BigInt(Number.MAX_SAFE_INTEGER)) fail('invalid_money', 400);
          print.pagePricing = { ...print.pagePricing, subtotalMinor: Number(subtotal),
            pages: print.pagePricing.pages.map(page => ({ ...page, priceMinor: unitMinor })) };
        }
      }
    } else if (row.custom) {
      // Override only the base actually used for this job. Finishes and
      // flat speed surcharges still apply through ordinary checkout pricing.
      const speed = store.catalogSpeedTiers.find(t => t.catalogItemId === item.id && t.id === selection.speedTierId);
      const bulk = applicableVolumeTier(store.catalogPriceTiers.filter(t => t.catalogItemId === item.id), lines[0].quantity);
      if (speed?.priceMinor != null) {
        privateRates.catalogSpeedTiers = store.catalogSpeedTiers.map(t => t === speed ? { ...t, priceMinor: unitMinor } : t);
      } else if (bulk) {
        privateRates.catalogPriceTiers = store.catalogPriceTiers.map(t => t === bulk ? { ...t, unitPriceMinor: unitMinor } : t);
      } else {
        privateRates.catalogItems = store.catalogItems.map(i => i.id === item.id ? { ...i, basePriceMinor: unitMinor } : i);
      }
    } else {
      // Private price for this order only. Use the same listing engine for
      // minimums, package conversion, snapshots and the group fee.
      const optionId = lines[0].optionIds[0];
      privateRates.catalogOptions = store.catalogOptions.map(o => o.id === optionId ? { ...o, priceModifierMinor: unitMinor - listingBase(store, item, selection, lines[0].quantity) } : o);
    }
  }
  if (readyAt) cart.deadline = readyAt;
  const timing = { now: at, deadline: readyAt ?? null, datedAgreement: selection.dated && !!readyAt, datedRequest: ctx.datedRequest };
  const pricingStore = Object.keys(privateRates).length ? { ...store, ...privateRates } : store;
  const { projection, projectAt } = projectListingGroup(pricingStore, lines, timing);
  if (ctx.datedRequest && projection.scheduling?.reason === 'before_shortest_time') {
    const { shop, createdAt, acceptBy } = ctx.datedRequest;
    let earliestReadyAt = projection.scheduling.earliestReadyBy;
    // The saved map time can still be earlier than a fresh estimate.
    if (at < acceptBy && shop.readyAt <= earliestReadyAt
        && projectAt(createdAt).projection.scheduling.securedReadyBy <= shop.readyAt) {
      earliestReadyAt = shop.readyAt;
    } else {
      // Give the printer time to resubmit a moving queue estimate.
      const step = 5 * 60000;
      earliestReadyAt = new Date(Math.ceil((Date.parse(earliestReadyAt) + step) / step) * step).toISOString();
    }
    fail('deadline_not_met', 409, { earliestReadyAt });
  }
  if (projection.scheduling?.reason) fail('shop_ineligible');
  if (readyAt && !fitsDeadline(projection, readyAt)) fail('deadline_not_met');
  const quote = clientCartQuote(pricingStore, cart, lines, at);
  if (!positive(quote.totalMinor) || quote.status !== 'priced') fail('shop_ineligible');
  const { totalMinor, clientItemSubtotalMinor, deliveryFeeMinor } = quote;
  const home = !!profile.homePrinter || profile.supplierType === 'home';
  const distance = distanceMetersBetween(origin, profile.shop);
  const pickup = express ? (destination.fulfillmentMode === 'pickup' ? 'shop' : null) : store.settings.hubPickupEnabled ? 'office' : null;
  const hours = shop ?? shopHoursStatus(profile, store.settings, at);
  const open = hours.isOpenNow;
  // Only dated requests can queue for a future opening. The shop's manual
  // pause, listing eligibility and deadline checks still apply.
  const acceptStartsAt = open ? at : selection.dated ? hours.nextOpeningAt : null;
  const card = {
    serviceId: print.serviceId, supplierId, name: home ? (profile.barangay || profile.homePrinter?.barangay || 'Barangay unavailable') : profile.shopName, printerType: home ? 'home' : 'shop',
    address: home ? '' : profile.shop.label || '', location: home ? null : { lat: profile.shop.lat, lng: profile.shop.lng },
    distanceMeters: home ? Math.max(500, Math.ceil(distance / 500) * 500) : distance, distanceApproximate: home,
    catalogItemIds: [], rating: publicShopRating(store, supplierId), jobsAhead: shop?.jobsAhead ?? 0, busy: !!shop?.busy,
    isNew: !!shop?.isNew, selectable: !!acceptStartsAt, isOpenNow: open, openStatus: open ? 'open' : 'closed', readyAt: projection.promiseBy,
    ...(selection.dated ? { acceptStartsAt } : {}),
    minimumOrderPieces: minimumOrderPieces(item) ?? pack(item), acceptedCodes: row.acceptedCodes, pickup,
    deliveryAvailable: !express || (shop.deliveryAvailable &&
      lines.reduce((sum, line) => sum + BigInt(expressLinePrice(line).lineSubtotalMinor), 0n) >= BigInt(lines[0].expressPrint.deliveryMinimumMinor ?? 0)),
    price: { totalMinor, printedPages: print.perPage ? units : 0, perPageMinor: 0, perPageMixed: false },
  };
  const { fulfillmentMode, dropoff } = destination;
  // The client quote hides how much of the shop's share a voucher pays; counter cash depends on it.
  const voucherSupplierMinor = express && quote.voucher
    ? cartVoucherPlan(pricingStore, cart, lines, at)?.groups[0].voucherSupplierMinor || 0 : 0;
  const methods = express ? expressPaymentOptions(store, { supplierId, fulfillmentMode, totalMinor, voucherSupplierMinor,
    reviewData: client.reviewData, homePrinter: home ? { supplierId } : null }, client, at).methods
    .filter(m => m.available).map(m => m.method === 'qr_ph' ? 'qr' : 'cash')
    : expressPaymentMethods(store, client, { home, verified: supplierVerified(store, supplierId), fulfillmentMode,
      printAndFeeMinor: selection.dated ? clientItemSubtotalMinor - quote.organizationDiscountMinor : totalMinor - deliveryFeeMinor }).map(m => m === 'qr_ph' ? 'qr' : m);
  const items = [{ label: print.name, amountMinor: clientItemSubtotalMinor }];
  const reduction = clientItemSubtotalMinor - (totalMinor - deliveryFeeMinor);
  if (reduction) items.push({ label: 'Discount', amountMinor: -reduction });
  if (deliveryFeeMinor) items.push({ label: fulfillmentMode === 'pickup' ? 'Pickup' : 'Delivery', amountMinor: deliveryFeeMinor });
  const payment = { items, clientItemSubtotalMinor, totalMinor, dueMinor: express ? totalMinor : quote.downpaymentMinor,
    methods, held: false, deliveryAddress: fulfillmentMode === 'delivery' ? dropoff.label : null,
    pickup: fulfillmentMode === 'pickup' ? pickup : null };
  const shopPayMinor = sumMinor(lines.map(line => cartLineSubtotal(pricingStore, line)));
  return { cart, lines, privateRates, projection, projectAt, quote, card, payment, shopPayMinor, listed, destination, itemVersion: item.version, itemId: item.id, shopPoint: profile.shop };
}

// A regular category request has one option and one line. Search whole
// centavos per unit against checkout's group total, including delivery and
// client discounts. Only the private option copy changes between probes.
export function counterPrice(store, job, selection, ceiling, id) {
  const { cart, lines, itemId } = priceJob(store, job, selection, id, { allowUnseenStage2Failure: true });
  const { item, custom } = job.listings.find(r => r.item.id === itemId);
  const option = { ...store.catalogOptions.find(o => o.id === lines[0].optionIds[0]) };
  const scratch = { ...store, catalogOptions: store.catalogOptions.map(o => o.id === option.id ? option : o) };
  // Only a voucher covering the full order can discount shop principal.
  const funding = availableVouchers(store, cart.clientId, job.at, cart.id)
    .reduce((max, v) => v.data?.coversOrderTotal ? Math.max(max, v.valueMinor) : max, 0);
  let low = 1n, high = BigInt(ceiling) + BigInt(funding), best = null;
  if (high > BigInt(Number.MAX_SAFE_INTEGER)) high = BigInt(Number.MAX_SAFE_INTEGER);
  const base = listingBase(store, item, selection, lines[0].quantity);
  while (low <= high) {
    const mid = (low + high) / 2n;
    option.priceModifierMinor = Number(mid) - base;
    let total;
    try {
      total = custom || (job.print.express && selection.dated)
        ? priceJob(store, job, { ...selection, unitMinor: Number(mid) }, id, { allowUnseenStage2Failure: true }).payment.totalMinor
        : cartVoucherPlan(scratch, cart, lines, job.at)?.groups[0].totalMinor;
    } catch (error) {
      // An oversized probe can overflow the group charge before discount.
      if (!['invalid_money', 'invalid_refund_amount'].includes(error.code)) throw error;
    }
    if (total != null && total <= ceiling) {
      if (total > 0) best = Number(mid);
      low = mid + 1n;
    } else high = mid - 1n;
  }
  if (best == null) return null;
  const priced = priceJob(store, job, { ...selection, unitMinor: best }, id, { allowUnseenStage2Failure: true });
  if (priced.payment.totalMinor > ceiling || !priced.payment.methods.length) return null;
  return { unitMinor: best, priced };
}

export function shopQuotes(store, ctx, origin, id) {
  if (origin != null) expressPoint(origin);
  if (ctx.limit.isBigOrder) return [];
  return ctx.listings.flatMap(({ item, profile }) => {
    const canCollect = ctx.print.express
      ? !profile.homePrinter || homePrinterStatus(store, profile, ctx.at).allowHomePickup
      : store.settings.hubPickupEnabled;
    const addressId = canCollect ? null : undefined;
    try {
      return [priceJob(store, ctx, { supplierId: item.supplierId, origin, addressId }, id, { allowPendingOutput: true }).card];
    } catch (error) {
      if (error.status === 409 || error.status === 400) return [];
      throw error;
    }
  }).sort((a, b) => a.distanceMeters - b.distanceMeters);
}
