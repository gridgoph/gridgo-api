import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { approvedCatalogView, listingSnapshot, startListingReview } from './catalog-review-state.js';
import { catalogReviewNotice } from './catalog-review-routes.js';
import { bumpVersion, catalogGroupsForItem, catalogItemBlockers } from './supplier-catalog.js';
import { expressCatalogOptions, expressRates } from './express-orders.js';
import { queueInvalidate } from './notifications.js';
import { expressBoxes, expressPricingFromTable, isTableExpressItem } from './add-products-express.js';
import { saveAddProductsTable, tableOptions } from './add-products-save.js';
import { minimumScanFeeMinorOf, MAX_SCAN_FEE_MINOR } from './scan-copy-settings.js';
import { designPreview } from './design-preview.js';
import { selectedShop, assertActiveShop } from './shop-team.js';
import { sameReviewData } from './review-data.js';
import { paperProduct, paperSizes, scannerWidthsMm } from './paper-eligibility.js';

const fail = (status = 400, code = 'invalid_paper_prices') => {
  throw Object.assign(new Error(code), { status, code });
};
const readOnly = () => fail(409, 'paper_listing_read_only');
const object = (value) => value && typeof value === 'object' && !Array.isArray(value);
function keys(value, allowed) {
  if (!object(value) || !Object.keys(value).length || Object.keys(value).some((key) => !allowed.includes(key)))
    fail();
  return Object.entries(value);
}
function switches(value, allowed) {
  for (const [, flag] of keys(value, allowed)) if (typeof flag !== 'boolean') fail();
  return value;
}
const sortId = (a, b) => a.id.localeCompare(b.id);
const linesFor = (store, shopId) => store.supplierServices.filter((row) => row.supplierId === shopId).sort(sortId);
const itemsFor = (store, shopId) =>
  store.catalogItems
    .filter(
      (item) =>
        item.supplierId === shopId && paperProduct(item) && !item.quoteRequestId && !item.templateData?.mergedInto,
    )
    .sort(sortId);
const scannerFor = (store, shopId, id) =>
  store.supplierScanCopyServices?.find((row) => row.supplierId === shopId && row.supplierServiceId === id);
const definition = (store, item) =>
  store.addProductsServices?.find((row) => row.id === item.templateData?.addProductsServiceId);

// A first matrix retires option fallback for the whole listing. Quote the
// listing's own active options, including paused papers, before applying edits.
// A single matrix cell cannot preserve different stock or duplex prices, or
// fractional pesos (supplier_catalog_express_prices stores whole pesos).
function legacyDocumentPrices(store, item) {
  const groups = catalogGroupsForItem(store, item.id, { includeInactiveOptions: false });
  const otherAxes = groups.filter(
    (group) =>
      group.kind !== 'addon' &&
      /paper|material|stock|sides/i.test(group.name) &&
      !/size|colou?r/i.test(group.name) &&
      !group.options.some((o) => o.specBinding?.fieldCode === 'size'),
  );
  if (otherAxes.some((group) => new Set(group.options.map((o) => o.priceModifierMinor)).size > 1)) return null;
  // selectedCatalogPrice normally reads the approved snapshot. Seed a pending
  // revision from its own options, never from a different approved version.
  const view = {
    settings: store.settings,
    supplierProfiles: store.supplierProfiles,
    supplierServices: store.supplierServices,
    catalogItems: [{ ...item, approvedSnapshot: null }],
    catalogOptionGroups: groups,
    catalogOptions: groups.flatMap((group) => group.options),
  };
  const scanner = scannerFor(store, item.supplierId, item.supplierServiceId);
  const prices = {};
  for (const paper of paperSizes.documents) {
    for (const colour of ['bw', 'colour']) {
      let rate;
      for (const sides of ['one', 'two']) {
        const print = { productType: 'documents', paper, colour, sides };
        try {
          const { rateMinor } = expressCatalogOptions(view, item, print, { ownPrice: true });
          // A new matrix takes precedence on released checkouts too. All
          // three pricing paths must agree before seeding untouched cells.
          if (expressCatalogOptions(view, item, print).rateMinor !== rateMinor ||
              (scanner?.enabled && item.basePriceMinor !== rateMinor)) return null;
          if (rateMinor % 100 || (rate != null && rate !== rateMinor)) return null;
          rate = rateMinor;
        } catch (error) {
          if (['invalid_money', 'invalid_catalog_options'].includes(error.code)) return null;
          if (!['document_capability_unavailable', 'express_listing_configuration_required'].includes(error.code))
            throw error;
        }
      }
      if (rate == null) continue;
      const row = (prices[paper] ||= {});
      if (colour === 'bw') row.bw = rate;
      else row.light = row.full = rate;
    }
  }
  // A legacy colour-only listing can borrow B&W pages from a sibling.
  // Converting it to an explicit matrix would break those mixed files.
  if (
    Object.values(prices).some((rates) => rates.full && !rates.bw) &&
    store.catalogItems.some(
      (row) =>
        row.id !== item.id &&
        row.supplierServiceId === item.supplierServiceId &&
        paperProduct(row) === 'documents' &&
        !isTableExpressItem(row) &&
        row.express,
    )
  )
    return null;
  return Object.keys(prices).length ? prices : null;
}

// Both editors draw a fixed grid. Custom Add products tables can bind one
// price to several colours or a different set of sizes, even for empty cells.
// Compare the grouping, not the amount: two separate rates may be equal.
function matchesPaperGrid(service) {
  const { rows, columns } = service.table;
  const documents = service.express === 'documents';
  const tiers = rows.map(({ express }) =>
    express?.tiers?.length === 1 ? [express.planType ?? null, express.tiers[0]] : []);
  const sizes = columns.map(({ express }) => documents ? express?.papers : express?.sizes);
  const sameGroups = (groups, expected) => groups.length === expected.length &&
    expected.every((group) => groups.some((actual) =>
      Array.isArray(actual) && isDeepStrictEqual([...actual].sort(), [...group].sort())));
  const expectedTiers = documents ? [[null, 'bw'], [null, 'light'], [null, 'full']]
    : [['whiteprint', 'bw'], ['whiteprint', 'colour'], ['blue_ink', 'blue'], ['blue_paper', 'blue']];
  const expectedSizes = documents ? paperSizes.documents.map((size) => [size])
    : [['a2', '20x30'], ['a1', '24x36'], ['30x40'], ['a0', '36x42']];
  return sameGroups(tiers, expectedTiers) && sameGroups(sizes, expectedSizes);
}

function editablePrices(store, item) {
  if (item.suspendedAt || item.suspendReason || item.templateData?.shopConfirmed === false) return null;
  if (!item.templateData?.addProductsServiceId) {
    if (item.templateData?.managed) return null;
    if (!item.expressPricing && paperProduct(item) === 'documents') return legacyDocumentPrices(store, item);
    return item.expressPricing || {};
  }
  const service = definition(store, item);
  const editable =
    isTableExpressItem(item) &&
    store.settings.addProducts?.enabled &&
    service?.active !== false &&
    service?.status === 'open' &&
    service.express === paperProduct(item) &&
    item.templateData.addProductsServiceVersion === service.version &&
    matchesPaperGrid(service);
  return editable ? item.expressPricing : null;
}

export function paperPrices(store, shopId, canEdit) {
  const prefs = store.paperPreferences?.[shopId] || {};
  const lines = linesFor(store, shopId);
  const items = itemsFor(store, shopId);
  const scanners = lines.map(({ id }) => scannerFor(store, shopId, id));
  const minimumScanFeeMinor = minimumScanFeeMinorOf(store.settings);
  // A catalog or scan edit through another endpoint also invalidates this form.
  const version = createHash('sha256')
    .update(
      JSON.stringify([
        shopId,
        prefs.version || 0,
        minimumScanFeeMinor,
        expressRates(store.settings).bwMinor,
        expressRates(store.settings).colourMinor,
        lines.map((row) => [row.id, row.version]),
        scanners.map((row) => row?.version),
        items.map((item) => [
          item.id,
          item.version,
          item.reviewStatus || 'approved',
          definition(store, item)?.version,
        ]),
      ]),
    )
    .digest('hex');
  // Setup covers regular catalogue work too. Use the public revision for
  // regular listings, so a draft cannot turn a live service off or on.
  const view = approvedCatalogView(store);
  const offers = itemsFor(view, shopId);
  const on = type => offers.some(item => paperProduct(item) === type && item.active !== false &&
    (item.express || !catalogItemBlockers(view, item, { publicOnly: true }).length));
  const services = {
    documents: on('documents'),
    plans: on('plans'),
    scanCopy: scanners.some((row) => row?.enabled),
    ...prefs.services,
  };
  const result = { shopId, version, canEdit, services };
  if (!canEdit) return result;
  const approved = new Map(view.catalogItems.map((item) => [item.id, item]));
  const declared = lines.filter((line) => line.documentCapabilities);
  return {
    ...result,
    twoSided: prefs.twoSided ?? (!declared.length || declared.some((line) => line.documentCapabilities.duplex)),
    trueScale: prefs.trueScale ?? true,
    printerWidthInches: prefs.printerWidthInches ?? null,
    needsPrinterWidth: services.plans && !prefs.printerWidthInches,
    sizes: Object.fromEntries(
      Object.entries(paperSizes).map(([type, sizes]) => [
        type,
        Object.fromEntries(sizes.map((size) => [size, prefs.sizes?.[type]?.[size] !== false])),
      ]),
    ),
    listings: items.map((item) => {
      const live = approved.get(item.id);
      return {
        itemId: item.id,
        supplierServiceId: item.supplierServiceId,
        name: item.name,
        productType: paperProduct(item),
        reviewStatus: item.reviewStatus || 'approved',
        editable: Boolean(editablePrices(store, item)),
        table: isTableExpressItem(item),
        expressPricing: structuredClone(item.expressPricing ?? null),
        approvedExpressPricing: structuredClone(
          (live?.reviewStatus || 'approved') === 'approved' ? (live?.expressPricing ?? null) : null,
        ),
      };
    }),
    minimumScanFeeMinor,
    scanners: lines.map(({ id }, index) => ({
      supplierServiceId: id,
      enabled: scanners[index]?.enabled ?? false,
      maxScanWidthMm: scanners[index]?.maxScanWidthMm ?? null,
      scanFeesMinor: structuredClone(scanners[index]?.scanFeesMinor ?? {}),
    })),
  };
}

function changes(pricing, productType) {
  const edits = [];
  const sizes = (rows, type) => {
    for (const [size, rates] of keys(rows, paperSizes[productType])) {
      const allowed = !type ? ['bw', 'light', 'full'] : type === 'whiteprint' ? ['bw', 'colour'] : ['blue'];
      for (const [tier, value] of keys(rates, allowed)) {
        if (value !== null && (!Number.isSafeInteger(value) || value <= 0 || value % 100)) fail();
        edits.push({ type, size, tier, value });
      }
    }
  };
  if (productType === 'plans') {
    keys(pricing, ['plans']);
    for (const [type, rows] of keys(pricing.plans, ['whiteprint', 'blue_ink', 'blue_paper'])) sizes(rows, type);
  } else sizes(pricing, null);
  return edits;
}

function saveTable(store, item, edits, args) {
  const service = definition(store, item),
    t = item.templateData;
  const options = tableOptions(service.table).map(({ key, axes }) => ({ optionKey: key, axes }));
  const boxes = Object.entries(expressBoxes(service, options));
  const prices = new Map();
  for (const option of store.catalogOptions.filter((row) => row.optionGroupId === t.groupId)) {
    const key = t.optionKeys?.[option.id];
    if (!key || option.active === false || prices.has(key)) readOnly();
    // A changed definition must never silently drop or reinterpret an old box.
    if (!boxes.some(([k, box]) => key === k && isDeepStrictEqual(box, t.expressBoxes?.[key]))) readOnly();
    prices.set(key, item.basePriceMinor + option.priceModifierMinor);
  }
  const prior = options
    .filter((row) => prices.has(row.optionKey))
    .map((row) => ({ ...row, priceMinor: prices.get(row.optionKey) }));
  if (!isDeepStrictEqual(expressPricingFromTable(service, prior), item.expressPricing)) readOnly();
  const changed = new Map();
  for (const { type, size, tier, value } of edits) {
    const matched = boxes.filter(
      ([, box]) =>
        (box.planType ?? null) === type && (box.sizes || box.papers).includes(size) && box.tiers.includes(tier),
    );
    if (matched.length !== 1) fail();
    const key = matched[0][0];
    if (changed.has(key) && changed.get(key) !== value) fail();
    changed.set(key, value);
  }
  if ([...changed].every(([key, value]) => (prices.get(key) ?? null) === value)) return;
  for (const [key, value] of changed) value === null ? prices.delete(key) : prices.set(key, value);
  const { express, printLayouts } = item;
  saveAddProductsTable(
    store,
    item.supplierId,
    {
      addProductsServiceId: service.id,
      rowNames: t.rowNames,
      unit: t.addProductsUnit,
      readyTime: t.readyTime,
      minimumOrder: item.minimumOrderQuantity
        ? { pieces: item.minimumOrderQuantity * (item.packageQty || 1) }
        : null,
      prices: Array.from(prices, ([optionKey, priceMinor]) => ({ optionKey, priceMinor })),
    },
    args,
    item,
  );
  item.express = express;
  item.printLayouts = printLayouts;
}

function saveListing(store, shopId, patch, args) {
  keys(patch, ['itemId', 'expressPricing']);
  const item = itemsFor(store, shopId).find((row) => row.id === patch.itemId);
  const prior = item && editablePrices(store, item);
  if (!prior) readOnly();
  const edits = changes(patch.expressPricing, paperProduct(item));
  if (isTableExpressItem(item)) return saveTable(store, item, edits, args);
  const prices = structuredClone(prior);
  for (const { type, size, tier, value } of edits) {
    if (!type && !item.expressPricing && value !== null && !prior[size]?.[tier]) fail();
    const rows = type ? ((prices.plans ||= {})[type] ||= {}) : prices;
    const rates = (rows[size] ||= {});
    if (value === null) delete rates[tier];
    else rates[tier] = value;
    if (!Object.keys(rates).length) delete rows[size];
    if (type && !Object.keys(rows).length) delete prices.plans[type];
    if (type && !Object.keys(prices.plans).length) delete prices.plans;
  }
  if (isDeepStrictEqual(prices, prior)) return;
  // Removing the entire matrix on a legacy listing would revive base-price fallback.
  if (!Object.keys(prices).length) fail();
  const before = listingSnapshot(store, item),
    pending = item.reviewStatus === 'pending';
  item.expressPricing = prices;
  bumpVersion(item, args.now());
  startListingReview(store, item, before);
  if (!pending) catalogReviewNotice(store, item, args, 'catalog_review_pending');
}

function saveScanner(store, shopId, patch, args) {
  keys(patch, ['supplierServiceId', 'enabled', 'maxScanWidthMm', 'scanFeesMinor']);
  const supplierServiceId = patch.supplierServiceId;
  if (!linesFor(store, shopId).some((line) => line.id === supplierServiceId) || Object.keys(patch).length < 2)
    fail();
  const previous = scannerFor(store, shopId, supplierServiceId);
  if ('enabled' in patch && typeof patch.enabled !== 'boolean') fail();
  if ('maxScanWidthMm' in patch && ![297, 610, 914].includes(patch.maxScanWidthMm)) fail();
  const maxScanWidthMm = patch.maxScanWidthMm ?? previous?.maxScanWidthMm;
  if (!maxScanWidthMm) fail();
  const scanFeesMinor = { ...previous?.scanFeesMinor };
  if ('scanFeesMinor' in patch) {
    for (const [size, amount] of keys(patch.scanFeesMinor, Object.keys(scannerWidthsMm))) {
      if (amount === null) delete scanFeesMinor[size];
      else {
        if (
          !Number.isSafeInteger(amount) ||
          amount < 0 ||
          amount > MAX_SCAN_FEE_MINOR ||
          amount < minimumScanFeeMinorOf(store.settings) ||
          scannerWidthsMm[size] > maxScanWidthMm
        )
          fail();
        scanFeesMinor[size] = amount;
      }
    }
  }
  const at = args.now();
  const row = previous ?? { id: args.id('scs'), supplierId: shopId, supplierServiceId, createdAt: at };
  Object.assign(row, {
    enabled: patch.enabled ?? row.enabled ?? false,
    maxScanWidthMm,
    scanFeesMinor,
    updatedAt: at,
    version: (row.version || 0) + 1,
  });
  if (!previous) (store.supplierScanCopyServices ||= []).push(row);
}

function eachPatch(rows, id, save) {
  if (!Array.isArray(rows) || !rows.length || new Set(rows.map((row) => row?.[id])).size !== rows.length) fail();
  rows.forEach(save);
}

export function updatePaperPrices(store, shopId, canEdit, body, args) {
  const ops = args.user.role !== 'supplier';
  const fields = ['expectedVersion', 'services'];
  if (canEdit) fields.push('sizes', 'printerWidthInches', 'twoSided', 'trueScale', 'listings', 'scanners');
  if (ops) fields.push('reason');
  if (!canEdit && object(body) && Object.keys(body).some((key) => !fields.includes(key)))
    fail(403, 'shop_owner_required');
  keys(body, fields);
  if (typeof body.expectedVersion !== 'string' || Object.keys(body).length < (ops ? 3 : 2)) fail();
  if (ops && (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.length > 500)) fail();
  const before = paperPrices(store, shopId, canEdit);
  if (before.version !== body.expectedVersion) fail(409, 'paper_prices_stale');
  const prefs = structuredClone(store.paperPreferences?.[shopId] || {});
  if ('services' in body)
    prefs.services = { ...prefs.services, ...switches(body.services, ['documents', 'plans', 'scanCopy']) };
  if ('sizes' in body)
    for (const [type, values] of keys(body.sizes, Object.keys(paperSizes))) {
      prefs.sizes ||= {};
      prefs.sizes[type] = { ...prefs.sizes[type], ...switches(values, paperSizes[type]) };
    }
  if ('printerWidthInches' in body) {
    if (![24, 36, 42].includes(body.printerWidthInches)) fail();
    prefs.printerWidthInches = body.printerWidthInches;
  }
  for (const key of ['twoSided', 'trueScale'])
    if (key in body) {
      if (typeof body[key] !== 'boolean') fail();
      prefs[key] = body[key];
    }
  if ('scanners' in body)
    eachPatch(body.scanners, 'supplierServiceId', (patch) => saveScanner(store, shopId, patch, args));
  // A scanner enabled in the same atomic edit must also be protected.
  if ('listings' in body) eachPatch(body.listings, 'itemId', (patch) => {
    if (before.listings.some(row => row.itemId === patch?.itemId && !row.editable)) readOnly();
    saveListing(store, shopId, patch, args);
  });
  prefs.version = (prefs.version || 0) + 1;
  (store.paperPreferences ||= {})[shopId] = prefs;
  const after = paperPrices(store, shopId, canEdit);
  // Audit strips keys named "documents" to prevent disclosure of identity files.
  const evidence = ({ services, sizes, listings, scanners, ...rest }) => ({
    ...rest,
    ...services,
    documentPrinting: services.documents,
    ...(sizes ? { paperSizes: sizes.documents, planSizes: sizes.plans } : {}),
    listings: listings?.filter((row) => body.listings?.some((edit) => edit.itemId === row.itemId)),
    scanners: scanners?.filter((row) =>
      body.scanners?.some((edit) => edit.supplierServiceId === row.supplierServiceId),
    ),
  });
  args.audit(store, {
    actor: args.user,
    action: 'shop.paper_prices_updated',
    entityType: 'supplier_profile',
    entityId: shopId,
    reason: body.reason?.trim(),
    before: evidence(before),
    after: evidence(after),
  });
  queueInvalidate(store, { resource: 'catalog', shopId });
  return after;
}

export async function routePaperPrices({ req, url, store, user, identity, database, readBody, ...args }) {
  const ops = /^\/ops\/shops\/([^/]+)\/paper-prices$/.exec(url.pathname);
  if (!ops && url.pathname !== '/me/paper-prices') return null;
  if (!user) fail(401, 'unauthorized');
  if (
    user.actorPinStaffId ||
    req.headers['x-gridgo-worker-token'] ||
    !(await designPreview(database, identity, user.role))
  )
    fail(404, 'not_found');
  const selected = req.headers['x-gridgo-shop-id'];
  let shopId,
    canEdit = true;
  if (ops) {
    if (selected || !['ops_admin', 'super_admin'].includes(user.role)) fail(403, 'forbidden');
    try {
      shopId = decodeURIComponent(ops[1]);
    } catch {
      fail(404, 'shop_not_found');
    }
  } else {
    if (user.role !== 'supplier') fail(403, 'forbidden');
    const member = selectedShop(store, identity, selected);
    assertActiveShop(member);
    if (member.shopId !== user.id) fail(403, 'forbidden');
    shopId = member.shopId;
    canEdit = ['owner', 'manager'].includes(user.shopRole ?? member.role);
  }
  // The supplier actor can represent the shop. Check the person who signed in.
  const shop = store.users.find((row) => row.id === shopId);
  if (!shop || !sameReviewData(identity, shop) || !store.supplierProfiles.some((row) => row.userId === shopId))
    fail(404, 'shop_not_found');
  if (!['GET', 'PATCH'].includes(req.method)) fail(405, 'method_not_allowed');
  const mutated = req.method === 'PATCH';
  const data = mutated
    ? updatePaperPrices(store, shopId, canEdit, await readBody(req), { ...args, user })
    : paperPrices(store, shopId, canEdit);
  if (mutated) {
    // Refresh open maps without sharing shop IDs, pricing or the preview roster.
    const { rows } = await database.query(
      `SELECT a.user_id FROM design_preview_accounts a
      JOIN users u ON u.id=a.user_id AND u.account_status='active'
      JOIN user_role_memberships m ON m.user_id=a.user_id AND m.role='client'
      WHERE a.enabled AND u.review_data=$1`,
      [identity.reviewData === true],
    );
    queueInvalidate(store, { resource: 'availability', userIds: rows.map((row) => row.user_id) });
  }
  return { status: 200, body: { paperPrices: data }, mutated };
}
