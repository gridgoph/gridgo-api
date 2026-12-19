import { addProductsListingFields } from "./add-products-projection.js";
import { homePrinterResponse } from './home-printers.js';
import { standardSignupDocument } from './supplier-onboarding.js';
import { supplierVerified, verificationSummary } from "./supplier-verification.js";
import { supplierMatchBlockersFor } from "./supplier-eligibility.js";
import { effectiveProductionTime, productionTimeReview } from './production-time.js';
import { supplierAccountIsActive } from "./supplier-eligibility.js";
import { publicColourListing, publicColourQuote } from './colour-projection.js';
import { colourQuoteFor } from './colour-analysis.js';
import { canonicalColourPricing } from './colour-pricing.js';
import { shopHoursStatus } from './shop-hours.js';
import { feeSchedule, serviceFeeMoney } from './service-fee.js';
import { productionProjection, displayProductionDayMinutes } from "./production-days.js";
import { approvedCatalogView, isReadOnlyApprovedCatalogView } from "./catalog-review-state.js";
import { isReadOnlyStore } from "./read-only-stores.js";
import { clientBaseShiftMinor, savedBoxKey } from "./add-products-orphans.js";
import { listingPrintLayouts } from "./print-layout.js";
import { documentExpressNeedsLayout, listingExpress } from "./express.js";
import { expressFlag } from "./add-products-express.js";
import { coverSpineApplies } from "./hardbound-cover.js";
import { publicShopRating } from "./shop-rating.js";
import { resolveCategoryCode } from "./taxonomy.js";
import { measurementKindFor, priceLine } from "./pricing.js";
import { isQuoteListing, quoteListingVisible } from "./quote-listings.js";

/** Volume breaks and speeds a listing sells, ordered as the client reads them. */
function priceTiersFor(store, itemId) {
  return (store.catalogPriceTiers || [])
    .filter((row) => row.catalogItemId === itemId)
    .sort((left, right) => left.minQuantity - right.minQuantity)
    .map((row) => ({ minQuantity: row.minQuantity, unitPriceMinor: row.unitPriceMinor }));
}

function speedTiersFor(store, itemId) {
  return (store.catalogSpeedTiers || [])
    .filter((row) => row.catalogItemId === itemId)
    .sort((left, right) => left.turnaroundHours - right.turnaroundHours)
    .map((row) => ({
      id: row.id,
      label: row.label,
      turnaroundHours: row.turnaroundHours,
      ...productionProjection(row, displayProductionDayMinutes(store, (store.catalogItems || []).find(item => item.id === itemId)?.supplierId), ["turnaround"]),
      priceMinor: row.priceMinor ?? null,
      surchargeMinor: row.surchargeMinor ?? null,
    }));
}

export function clientSpeedTiersFor(store, itemId) {
  return speedTiersFor(store, itemId).map(tier => ({ ...tier,
    clientPriceMinor: clientMoneyMinor(store, tier.priceMinor),
    clientSurchargeMinor: clientMoneyMinor(store, tier.surchargeMinor),
  }));
}

const MAX_SAFE_MINOR = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE_MINOR = -MAX_SAFE_MINOR;
const GOVERNED_BINDING_FIELDS = new Set([
  "material", "finish", "size", "paper_size", "item_size", "dimensions", "color_mode",
]);

/** Tarpaulin & Outdoor Banners. The only family that carries a printer width cap. */
export const TARPAULIN_OUTDOOR_BANNERS = "tarpaulins_outdoor_banners";
const PRINTER_CAP_MIN_FEET = 1;
const PRINTER_CAP_MAX_FEET = 20;
const SIZE_WXH = /^(\d+(?:\.\d+)?)\s*[x×]\s*(\d+(?:\.\d+)?)/i;
const FEET_TEXT = /^(\d+(?:\.\d+)?)\s*(?:ft|feet|')?$/i;
const SIZE_BINDING_FIELDS = new Set(["size", "item_size", "dimensions"]);

function milliToFeet(milli, unit) {
  if (!Number.isFinite(milli) || milli <= 0) return null;
  const value = milli / 1000;
  switch (unit) {
    case "ft": return value;
    case "in": return value / 12;
    case "m": return value / 0.3048;
    case "cm": return value / 30.48;
    case "mm": return value / 304.8;
    default: return null;
  }
}

/**
 * A width in feet from a size string, a number, or a `{ width }` / `{ widthFeet }` bag.
 *
 * `2x3` and `4x8` are the shop-board size labels; the first number is the
 * width. A bare `5` or `5ft` is already feet. Does not interpret milli-unit
 * measurements -- those go through `milliToFeet`.
 */
export function parseWidthFeet(value) {
  if (value == null) return null;
  if (typeof value === "number") {
    return Number.isFinite(value) && value > 0 ? value : null;
  }
  if (typeof value === "object" && !Array.isArray(value)) {
    return parseWidthFeet(value.widthFeet) ?? parseWidthFeet(value.width) ?? parseWidthFeet(value.size);
  }
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text) return null;
  const size = text.match(SIZE_WXH);
  if (size) {
    const width = Number(size[1]);
    return Number.isFinite(width) && width > 0 ? width : null;
  }
  const feet = text.match(FEET_TEXT);
  if (!feet) return null;
  const width = Number(feet[1]);
  return Number.isFinite(width) && width > 0 ? width : null;
}

function widthFromMeasurement(measurement, measureUnit) {
  if (!measurement || measurement.width == null) return null;
  return milliToFeet(Number(measurement.width), measurement.unit || measurement.measureUnit || measureUnit);
}

function widthFromStructuredSpec(spec, measureUnit) {
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) return null;
  return parseWidthFeet(spec.widthFeet)
    ?? parseWidthFeet(spec.size)
    ?? parseWidthFeet(spec.dimensions)
    ?? widthFromMeasurement(spec, measureUnit)
    ?? parseWidthFeet(spec.width);
}

function widthFromSelectedOptions(request, listing, store) {
  const optionIds = request?.optionIds || request?.line?.optionIds;
  if (!Array.isArray(optionIds) || optionIds.length === 0) return null;
  const idSet = new Set(optionIds.map(String));
  const options = [];
  if (Array.isArray(listing?.optionGroups)) {
    for (const group of listing.optionGroups) {
      for (const option of (group.options || [])) {
        if (idSet.has(String(option.id))) options.push(option);
      }
    }
  } else if (store) {
    for (const option of (store.catalogOptions || [])) {
      if (idSet.has(String(option.id))) options.push(option);
    }
  }
  for (const option of options) {
    const binding = option.specBinding;
    if (binding && SIZE_BINDING_FIELDS.has(binding.fieldCode)) {
      const width = parseWidthFeet(binding.value ?? binding.valueCode);
      if (width != null) return width;
    }
    const fromLabel = parseWidthFeet(option.label);
    if (fromLabel != null) return fromLabel;
  }
  return null;
}

/**
 * The client's requested width in feet, or null when none was stated.
 *
 * Sources, first match wins: an explicit `widthFeet`, a measurement (thousandths
 * of the listing's `measureUnit`), structured spec, a selected size option, or
 * a `size` / `widthFeet` field already on a cart line. No width means "do not
 * newly fail" -- matching and the basket stay open until the client states one.
 */
export function requestedWidthFeet(request = {}, listing = null, store = null) {
  const measureUnit = listing?.measureUnit ?? request?.measureUnit ?? null;
  const line = request.line;
  const sources = [
    parseWidthFeet(request.widthFeet),
    widthFromMeasurement(request.measurement, measureUnit),
    widthFromStructuredSpec(request.structuredSpec, measureUnit),
    widthFromSelectedOptions(request, listing, store),
    line ? parseWidthFeet(line.widthFeet) : null,
    line ? parseWidthFeet(line.size) : null,
    line ? widthFromMeasurement(line.measurement, measureUnit) : null,
    line ? widthFromStructuredSpec(line.structuredSpec, measureUnit) : null,
  ];
  if (Array.isArray(request.cartLines)) {
    for (const cartLine of request.cartLines) {
      sources.push(requestedWidthFeet({ line: cartLine }, listing, store));
    }
  }
  for (const width of sources) {
    if (width != null) return width;
  }
  return null;
}

export function isValidPrinterMaxWidthFeet(value) {
  return Number.isSafeInteger(value) && value >= PRINTER_CAP_MIN_FEET && value <= PRINTER_CAP_MAX_FEET;
}

/** Null on every family except tarpaulin, even if a stale value is still on the row. */
export function projectedPrinterMaxWidthFeet(item) {
  if (item?.subcategoryCode !== TARPAULIN_OUTDOOR_BANNERS) return null;
  return isValidPrinterMaxWidthFeet(item.printerMaxWidthFeet) ? item.printerMaxWidthFeet : null;
}

/**
 * Whether this listing can print the requested width.
 *
 * A listing with no cap, or a request with no width, is left alone. Only a
 * stated width larger than `printerMaxWidthFeet` makes the listing ineligible.
 */
export function listingFitsPrinterCap(listing, request = {}, store = null) {
  const cap = listing?.printerMaxWidthFeet;
  if (!isValidPrinterMaxWidthFeet(cap)) return true;
  const width = requestedWidthFeet(request, listing, store);
  if (width == null) return true;
  return width <= cap;
}

export class CatalogError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = "CatalogError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function compareSortOrder(left, right) {
  return (left.sortOrder ?? 0) - (right.sortOrder ?? 0) || String(left.id || "").localeCompare(String(right.id || ""));
}

function checkedMinor(value, field) {
  if (!Number.isSafeInteger(value)) {
    throw new CatalogError(400, "invalid_money", `${field} must be a JavaScript safe integer in minor units.`, { field });
  }
  return BigInt(value);
}

function checkedNumber(value, field) {
  if (value < MIN_SAFE_MINOR || value > MAX_SAFE_MINOR) {
    throw new CatalogError(400, "invalid_money", `${field} exceeds the supported minor-unit range.`, { field });
  }
  return Number(value);
}

function formatCode(record) {
  return typeof record === "string" ? record : record.formatCode;
}

function appendIndexed(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

function activeCategory(store, code) {
  const category = resolveCategoryCode(store.taxonomy, code);
  return category?.active !== false ? category : null;
}

function readyFile(store, fileId) {
  const file = (store.files || []).find((candidate) => candidate.fileId === fileId);
  return file?.state === "ready" && file.objectKey ? file : null;
}

function headerVersion(req) {
  const header = req?.headers?.["if-match"] ?? req?.headers?.["If-Match"];
  if (typeof header !== "string") return header;
  return header.replace(/^W\//, "").replaceAll('"', "").trim();
}

export function assertExpectedVersion(req, body, code, currentVersion, url) {
  const raw = body?.expectedVersion
    ?? headerVersion(req)
    ?? url?.searchParams?.get("expectedVersion");
  if (raw == null || raw === "") {
    throw new CatalogError(400, "expected_version_required", "Send expectedVersion so GRIDGO can reject a stale edit.");
  }
  const expected = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isSafeInteger(expected) || expected < 1) {
    throw new CatalogError(400, "invalid_catalog_item", "expectedVersion must be a positive integer.", { field: "expectedVersion" });
  }
  if (expected !== currentVersion) {
    throw new CatalogError(409, code, "This record changed. Refresh it and try again.", {
      expectedVersion: expected,
      currentVersion,
    });
  }
  return expected;
}

export function bumpVersion(record, at) {
  record.version = (record.version || 1) + 1;
  if (at) record.updatedAt = at;
  return record.version;
}

export function effectiveAcceptedFormats(store, item) {
  const registry = new Map((store.acceptedFileFormats || [])
    .filter((format) => format.active !== false)
    .map((format) => [format.code, format]));
  const selected = item.fileFormatMode === "override"
    ? (store.catalogItemFileFormats || [])
      .filter((record) => record.catalogItemId === item.id)
      .map(formatCode)
    : (store.supplierServiceFileFormats || [])
      .filter((record) => record.supplierServiceId === item.supplierServiceId)
      .map(formatCode);
  return [...new Set(selected)]
    .filter((code) => registry.has(code))
    .sort()
    .map((code) => ({ ...registry.get(code) }));
}

export function prepStepsForItem(store, itemId) {
  return (store.catalogPrepSteps || [])
    .filter((step) => step.catalogItemId === itemId)
    .sort(compareSortOrder)
    .map((step) => ({
      id: step.id,
      sortOrder: step.sortOrder,
      title: step.title,
      body: step.body || "",
    }));
}

const groupsCache = new WeakMap();
function cachedItemGroups(store) {
  const groupsRef = store.catalogOptionGroups;
  const optionsRef = store.catalogOptions;
  let entry = groupsRef ? groupsCache.get(groupsRef) : null;
  if (entry && entry.optionsRef === optionsRef) return entry;
  const optionsByGroup = new Map();
  for (const option of optionsRef || []) {
    let list = optionsByGroup.get(option.optionGroupId);
    if (!list) optionsByGroup.set(option.optionGroupId, (list = []));
    list.push(option);
  }
  for (const list of optionsByGroup.values()) list.sort(compareSortOrder);
  const groupsByItem = new Map();
  for (const group of groupsRef || []) {
    let list = groupsByItem.get(group.catalogItemId);
    if (!list) groupsByItem.set(group.catalogItemId, (list = []));
    list.push(group);
  }
  for (const list of groupsByItem.values()) list.sort(compareSortOrder);
  entry = { optionsRef, groupsByItem, optionsByGroup };
  if (groupsRef) groupsCache.set(groupsRef, entry);
  return entry;
}

export function catalogGroupsForItem(store, itemId, { includeInactiveOptions = true } = {}) {
  if (!isReadOnlyStore(store) && !isReadOnlyApprovedCatalogView(store)) {
    return (store.catalogOptionGroups || [])
      .filter((group) => group.catalogItemId === itemId)
      .sort(compareSortOrder)
      .map((group) => ({
        ...group,
        kind: group.kind || "spec",
        options: (store.catalogOptions || [])
          .filter((option) => option.optionGroupId === group.id)
          .filter((option) => includeInactiveOptions || option.active !== false)
          .sort(compareSortOrder),
      }));
  }
  const { groupsByItem, optionsByGroup } = cachedItemGroups(store);
  return (groupsByItem.get(itemId) || []).map((group) => {
    const all = optionsByGroup.get(group.id) || [];
    return {
      ...group,
      kind: group.kind || "spec",
      options: includeInactiveOptions ? [...all] : all.filter((option) => option.active !== false),
    };
  });
}

export function validateSpecBinding(store, service, specBinding) {
  if (specBinding == null) return null;
  if (!specBinding || typeof specBinding !== "object" || Array.isArray(specBinding)) {
    throw new CatalogError(400, "invalid_spec_binding", "specBinding must be an object or omitted.", { field: "specBinding" });
  }
  const fieldCode = String(specBinding.fieldCode || "").trim();
  if (!GOVERNED_BINDING_FIELDS.has(fieldCode)) {
    throw new CatalogError(400, "invalid_spec_binding", "Bind only to a governed field, or leave the option as a custom label.", {
      field: "specBinding",
      allowedFields: [...GOVERNED_BINDING_FIELDS],
    });
  }
  const valueCode = specBinding.valueCode == null ? null : String(specBinding.valueCode).trim();
  const category = activeCategory(store, service.categoryCode);
  const categoryCode = category?.code || null;
  if (fieldCode === "material" && valueCode) {
    const material = (store.taxonomy?.materials || []).find((candidate) => candidate.code === valueCode && candidate.active !== false);
    if (!material || (categoryCode && !(material.categoryCodes || []).includes(categoryCode))) {
      throw new CatalogError(400, "invalid_spec_binding", "That material is not governed for this service category.", {
        field: "specBinding",
      });
    }
  }
  if (fieldCode === "finish" && valueCode) {
    const finish = (store.taxonomy?.finishes || []).find((candidate) => candidate.code === valueCode && candidate.active !== false);
    if (!finish || (categoryCode && !(finish.categoryCodes || []).includes(categoryCode))) {
      throw new CatalogError(400, "invalid_spec_binding", "That finish is not governed for this service category.", {
        field: "specBinding",
      });
    }
  }
  return {
    fieldCode,
    ...(valueCode ? { valueCode } : {}),
    ...(specBinding.value != null ? { value: specBinding.value } : {}),
  };
}

export function catalogItemBlockers(store, item, { publicOnly = false, at, express = false } = {}) {
  const blockers = [];
  const service = (store.supplierServices || []).find((candidate) => candidate.id === item?.supplierServiceId);
  if (!item || !service || service.supplierId !== item.supplierId) return ["owning_service"];
  if (!String(item.name || "").trim()) blockers.push("name");
  if (!Number.isSafeInteger(item.basePriceMinor) || item.basePriceMinor < 0) blockers.push("base_price");
  if (!item.subcategoryCode) blockers.push("subcategory");
  if (item.templateData?.managed) {
    const groups = catalogGroupsForItem(store, item.id);
    if (item.basePriceMinor <= 0 || minimumCatalogPrice(store, item) <= 0 || groups.some(group => group.options.some(option => option.active !== false && (item.basePriceMinor + option.priceModifierMinor <= 0 || group.kind === "addon" && option.priceModifierMinor < 0)))
        || (store.catalogPriceTiers || []).some(tier => tier.catalogItemId === item.id && tier.unitPriceMinor <= 0)
        || (store.catalogSpeedTiers || []).some(tier => tier.catalogItemId === item.id && tier.priceMinor != null && tier.priceMinor <= 0)) blockers.push("template_price_required");
    if (publicOnly && item.templateData.shopConfirmed === false) blockers.push("shop_confirmation_required");
  }
  if (item.subcategoryCode === TARPAULIN_OUTDOOR_BANNERS && !isValidPrinterMaxWidthFeet(item.printerMaxWidthFeet)) {
    blockers.push("printer_max_width_feet");
  }
  if (effectiveAcceptedFormats(store, item).length === 0) blockers.push("accepted_file_formats");
  const photos = (store.catalogItemPhotos || [])
    .filter((photo) => photo.catalogItemId === item.id)
    .filter((photo) => readyFile(store, photo.fileId));
  // A quote listing is the shop's price for one client's brief; it has no sample photo.
  // An Add products listing has no photo step (gridgo-supplier#347), like an Ask price answer.
  if (photos.length === 0 && !item.templateData?.stockPhotos?.length && !isQuoteListing(item) && !standardSignupDocument(store,item) && !item.templateData?.expressAskPrice && !item.templateData?.addProductsServiceId) blockers.push("photo");
  for (const group of catalogGroupsForItem(store, item.id)) {
    if (group.options.filter((option) => option.active !== false).length === 0) {
      blockers.push(`option_group:${group.id}`);
    }
  }
  if (publicOnly) {
    // An Add products Documents or Plans table is Express-only (CEO Q7): never a regular order.
    if (!express && (item.templateData?.expressAskPrice || addProductsExpressOnly(item) || service.expressAskPriceOnly)) blockers.push("express_only");
    // A switched-off Add products table reads as an earlier table (no Express flag), so a home printer shows no pin for it.
    if(store.supplierProfiles?.some(p=>p.userId===item.supplierId&&p.homePrinter) && (item.subcategoryCode!=='document_printing'||item.pricingUnit!=='per_page'||!expressFlag(store.settings,item)))blockers.push('home_documents_only');
    if (!quoteListingVisible(store, item)) blockers.push("quote_only");
    const owner = (store.users || []).find(row => row.id === item.supplierId);
    if (!supplierAccountIsActive(owner?.accountStatus)) blockers.push("account_inactive");
    if (item.reviewStatus && item.reviewStatus !== "approved") blockers.push("listing_not_approved");
    if (item.active === false || item.suspendReason || item.suspendedAt) blockers.push("item_inactive");
    if (service.state !== "live") blockers.push("service_not_live");
    const membership = (store.userRoleMemberships || []).some(
      (row) => row.userId === item.supplierId && row.role === "supplier",
    );
    if (!membership) blockers.push("supplier_membership");
    if (!supplierVerified(store,item.supplierId) && verificationSummary(store,item.supplierId,at).recoveryDueMinor>0) blockers.push("verification_recovery");
    const approval = (store.approvalCases || []).find(
      (candidate) => candidate.userId === item.supplierId && candidate.kind === "supplier",
    );
    if (approval?.status !== "approved") blockers.push(...supplierMatchBlockersFor(store, {at})(item.supplierId, (store.supplierProfiles||[]).find(p=>p.userId===item.supplierId)));
  }
  return blockers;
}

export function selectedCatalogPrice(store, item, selectedOptionIds = []) {
  store = approvedCatalogView(store);
  item = (store.catalogItems || []).find(row => row.id === item.id) || item;
  const selectedIds = [...new Set(selectedOptionIds.map(String))];
  if (selectedIds.length !== selectedOptionIds.length) {
    throw new CatalogError(400, "invalid_catalog_options", "Choose each catalog option at most once.");
  }
  const groups = catalogGroupsForItem(store, item.id, { includeInactiveOptions: false });
  const groupByOption = new Map();
  for (const group of groups) for (const option of group.options) groupByOption.set(option.id, group);
  const fieldErrors = Object.create(null);
  for (const optionId of selectedIds) {
    if (!groupByOption.has(optionId)) fieldErrors[optionId] = "option_not_available";
  }
  for (const group of groups) {
    const selected = selectedIds.filter((optionId) => groupByOption.get(optionId)?.id === group.id);
    if (group.required && selected.length !== 1) fieldErrors[group.id] = "choose_exactly_one";
    if (!group.required && selected.length > 1) fieldErrors[group.id] = "choose_at_most_one";
  }
  if (Object.keys(fieldErrors).length) {
    throw new CatalogError(400, "invalid_catalog_options", "Choose one option for every required single-select group.", {
      fields: fieldErrors,
    });
  }
  let total = checkedMinor(item.basePriceMinor, "basePriceMinor");
  const selectedOptions = selectedIds.map((optionId) =>
    (store.catalogOptions || []).find((candidate) => candidate.id === optionId));
  for (const option of selectedOptions) {
    total += checkedMinor(option.priceModifierMinor, "priceModifierMinor");
  }
  if (total < 0n) total = 0n;
  return { effectiveUnitPriceMinor: item.pricedByColour ? null : checkedNumber(total, "effectiveUnitPriceMinor"), selectedOptions };
}

export function minimumCatalogPrice(store, item) {
  if (item.pricedByColour) {
    const prices = (item.colourPricing?.sizes || []).flatMap(size => Object.values(size.prices));
    return prices.length ? Math.min(...prices) : null;
  }
  const groups = catalogGroupsForItem(store, item.id, { includeInactiveOptions: false });
  let total = checkedMinor(item.basePriceMinor, "basePriceMinor");
  for (const group of groups) {
    if ((group.kind || "spec") === "addon" || group.required === false) continue;
    const modifiers = group.options.map((option) => checkedMinor(option.priceModifierMinor, "priceModifierMinor"));
    if (modifiers.length === 0) return null;
    total += modifiers.reduce((lowest, value) => (value < lowest ? value : lowest));
  }
  if (total < 0n) total = 0n;
  return checkedNumber(total, "fromPriceMinor");
}

function publicPhotos(store, itemId) {
  const stock = (store.catalogItems || []).find(row => row.id === itemId)?.templateData?.stockPhotos || [];
  const own = (store.catalogItemPhotos || [])
    .filter((photo) => photo.catalogItemId === itemId && readyFile(store, photo.fileId))
    .sort(compareSortOrder)
    .map((photo) => ({
      fileId: photo.fileId,
      sortOrder: photo.sortOrder,
      altText: photo.altText ?? null,
      url: `/catalog/media/${photo.fileId}`,
      ...((store.catalogItems || []).find(row => row.id === itemId)?.templateData ? { realPhoto: true } : {}),
    }));
  return own.length ? own : stock.map((photo, sortOrder) => ({ ...photo, downloadUrl: photo.url, sortOrder, realPhoto: false }));
}

function publicShopMedia(store, supplierId) {
  return (store.supplierShopMedia || [])
    .filter((media) => media.supplierId === supplierId && readyFile(store, media.fileId))
    .map((media) => ({
      slot: media.slot,
      fileId: media.fileId,
      url: `/catalog/media/${media.fileId}`,
    }));
}

export function itemTurnaroundHours(item, service) {
  if (item.turnaroundMode === "override") return item.turnaroundHours;
  return Object.hasOwn(service, "standardTurnaroundHours")
    ? service.standardTurnaroundHours
    : service.turnaroundHours;
}

/**
 * GRIDGO's client-facing figure for a shop amount.
 *
 * Shop / ops / supplier keep `fromPriceMinor` and friends. The client reads
 * `clientFromPriceMinor` — the same shop number plus the live service fee.
 * A missing or unset rate is treated as zero so a catalogue without settings
 * still projects, and never invents a second formula.
 */
export function clientMoneyMinor(store, supplierMinor) {
  if (!Number.isSafeInteger(supplierMinor)) return null;
  return supplierMinor == null ? null : supplierMinor + serviceFeeMoney(supplierMinor, feeSchedule(store.settings)).grossServiceFeeMinor;
}

/**
 * A listing's sample offer as clients read it (docs/SAMPLE_FIRST_API.md).
 * Colour-priced and quote listings never offer one; null prices when there is no offer.
 */
export function publicSampleOffer(store, item) {
  const available = item.sampleAvailable === true && item.samplePriceMinor != null && item.pricedByColour !== true
    && !item.quoteRequestId;
  return {
    sampleAvailable: available,
    samplePriceMinor: available ? item.samplePriceMinor : null,
    clientSamplePriceMinor: available ? clientMoneyMinor(store, item.samplePriceMinor) : null,
  };
}

// Option discounts round the magnitude, then restore the sign, like the client UI.
function clientModifierMinor(store, amount) {
  if (!Number.isSafeInteger(amount)) return null;
  return amount < 0 ? -clientMoneyMinor(store, -amount) : clientMoneyMinor(store, amount);
}

export function publicCatalogItem(store, item, { selectedOptionIds, at, express = false } = {}) {
  store = approvedCatalogView(store);
  item = (store.catalogItems || []).find(row => row.id === item.id) || item;
  if (catalogItemBlockers(store, item, { publicOnly: true, at, express }).length) return null;
  const service = store.supplierServices.find((candidate) => candidate.id === item.supplierServiceId);
  // An Add products listing whose cheapest box is no longer on the table shows
  // its cheapest kept box as the base; each box's own price is unchanged.
  const baseShift = clientBaseShiftMinor(item);
  const shownModifier = (option) => baseShift && savedBoxKey(item, option) != null
    ? option.priceModifierMinor - baseShift : option.priceModifierMinor;
  const groups = catalogGroupsForItem(store, item.id, { includeInactiveOptions: false }).map((group) => ({
    id: group.id,
    name: group.name,
    kind: group.kind || "spec",
    helpText: group.helpText ?? null,
    required: group.required,
    selectionMode: "single",
    sortOrder: group.sortOrder,
    version: group.version,
    options: group.options.map((option) => ({
      id: option.id,
      label: option.label,
      priceModifierMinor: shownModifier(option),
      clientPriceModifierMinor: clientModifierMinor(store, shownModifier(option)),
      priceMultiplierBps: option.priceMultiplierBps ?? null,
      specBinding: option.specBinding ?? null,
      sortOrder: option.sortOrder,
    })),
  }));
  let effectivePriceMinor = null;
  if (selectedOptionIds !== undefined || !groups.some((group) => group.required)) {
    effectivePriceMinor = selectedCatalogPrice(store, item, selectedOptionIds ?? []).effectiveUnitPriceMinor;
  }
  const fromPriceMinor = minimumCatalogPrice(store, item);
  const rating = publicShopRating(store, item.supplierId);
  return {
    verified: supplierVerified(store,item.supplierId),
    shopHours: shopHoursStatus((store.supplierProfiles || []).find(row => row.userId === item.supplierId), store.settings, at),
    distanceZone: null,
    ...(rating ? { rating } : {}),
    id: item.id,
    supplierId: item.supplierId,
    supplierServiceId: item.supplierServiceId,
    categoryCode: activeCategory(store, service.categoryCode)?.code || service.categoryCode,
    subcategoryCode: item.subcategoryCode,
    name: item.name,
    description: item.description,
    basePriceMinor: item.pricedByColour ? null : item.basePriceMinor + baseShift,
    clientBasePriceMinor: item.pricedByColour ? null : clientMoneyMinor(store, item.basePriceMinor + baseShift),
    fromPriceMinor: item.pricedByColour ? clientMoneyMinor(store,fromPriceMinor) : fromPriceMinor,
    effectivePriceMinor,
    clientFromPriceMinor: clientMoneyMinor(store, fromPriceMinor),
    clientEffectivePriceMinor: clientMoneyMinor(store, effectivePriceMinor),
    pricingUnit: item.pricingUnit || "per_unit",
    packageQty: item.packageQty ?? null,
    // What the client has to be asked before this listing can be priced.
    measurementKind: measurementKindFor(item.pricingUnit || "per_unit"),
    measureUnit: item.measureUnit ?? null,
    minimumWidthMilli: item.minimumWidthMilli ?? null,
    minimumHeightMilli: item.minimumHeightMilli ?? null,
    minimumLengthMilli: item.minimumLengthMilli ?? null,
    minimumOrderQuantity: item.minimumOrderQuantity ?? null,
    // Add products listings only: unitName, minimumOrderPieces, table.
    ...addProductsListingFields(item),
    printerMaxWidthFeet: projectedPrinterMaxWidthFeet(item),
    // Layouts the client must choose from; empty means the product asks nothing.
    printLayouts: listingPrintLayouts(item),
    pricedByColour: item.pricedByColour === true,
    oneColour: item.oneColour === true,
    colourPricing: publicColourListing(item.colourPricing),
    ...(item.pricingUnit === "per_page" ? { prepareFile: { recommendedDpi: { min: 300, max: 600 }, resolutionAffectsPrice: false } } : {}),
    // Express opt-in with the approved layout requirement (docs/EXPRESS_API.md).
    express: listingExpress(item, store.settings),
    // "Order a sample first" (docs/SAMPLE_FIRST_API.md).
    ...publicSampleOffer(store, item),
    // Hardbound and binding products ask for a cover choice and the spine text.
    coverSpineForm: coverSpineApplies(item),
    priceTiers: priceTiersFor(store, item.id).map((tier) => ({
      ...tier, clientUnitPriceMinor: clientMoneyMinor(store, tier.unitPriceMinor),
    })),
    speedTiers: clientSpeedTiersFor(store, item.id),
    pricingBasis: service.pricingBasis,
    turnaroundMode: item.turnaroundMode || "inherit",
    ...productionProjection({ ...item, turnaroundDays: item.turnaroundMode === "override" ? item.turnaroundDays : (service.standardTurnaroundHours != null ? service.standardTurnaroundDays : service.turnaroundDays), turnaroundMinutes: item.turnaroundMode === "override" ? item.turnaroundMinutes : (service.standardTurnaroundHours != null ? service.standardTurnaroundMinutes : service.turnaroundMinutes), turnaroundHours: itemTurnaroundHours(item, service) }, displayProductionDayMinutes(store, item.supplierId)),
    turnaroundHours: itemTurnaroundHours(item, service),
    minimumTurnaroundHours: item.minimumTurnaroundHours ?? null,
    rush: service.rushEnabled ? {
      ...productionProjection({ turnaroundDays: service.rushTurnaroundDays, turnaroundMinutes: service.rushTurnaroundMinutes, turnaroundHours: service.rushTurnaroundHours }, displayProductionDayMinutes(store, service.supplierId), ["turnaround"]),
      turnaroundHours: service.rushTurnaroundHours,
      priceMinor: service.rushPriceMinor,
      clientPriceMinor: clientMoneyMinor(store, service.rushPriceMinor),
    } : null,
    acceptedFormats: effectiveAcceptedFormats(store, item),
    photos: publicPhotos(store, item.id),
    ...(item.templateData ? { clientTips: item.templateData.clientTips || [], templateUnit: item.templateData.unit } : {}),
    prepSteps: prepStepsForItem(store, item.id),
    optionGroups: groups,
    version: item.version,
    serviceVersion: service.version || 1,
  };
}

export function staffPublishedCatalogItem(store, item, options) {
  const published = approvedCatalogView(store);
  const live = published.catalogItems.find(row => row.id === item.id);
  // Ask price answers are Express-only, even while staff review a new rate.
  const listing = live && publicCatalogItem(published, live, { ...options, express: live.expressPricing != null });
  return listing ? { ...listing, expressPricing: structuredClone(live.expressPricing ?? null) } : null;
}

export function publicSupplierShop(store,supplierId) {
  return homePrinterResponse(store,publicSupplierShopInternal(store,supplierId),null);
}
function publicSupplierShopInternal(store, supplierId, summaryOnly = false) {
  const owner = (store.users || []).find(row => row.id === supplierId);
  if (!supplierAccountIsActive(owner?.accountStatus)) return null;
  const membership = (store.userRoleMemberships || []).some(
    (row) => row.userId === supplierId && row.role === "supplier",
  );
  const approval = (store.approvalCases || []).find(
    (candidate) => candidate.userId === supplierId && candidate.kind === "supplier",
  );
  if (!membership) return null;
  const profile = (store.supplierProfiles || []).find((candidate) => candidate.userId === supplierId);
  if (!profile) return null;
  if(approval?.status!=='approved'&&supplierMatchBlockersFor(store)(supplierId,profile).length)return null;
  const published = approvedCatalogView(store);
  const revisions = summaryOnly && published !== store ? new Map(published.catalogItems.map(item => [item.id, item])) : null;
  const services = (store.supplierServices || [])
    .filter((service) => service.supplierId === supplierId && service.state === "live")
    .sort(compareSortOrder)
    .map((service) => {
      const own = (store.catalogItems || []).filter(item => item.supplierServiceId === service.id);
      const categoryCode = activeCategory(store, service.categoryCode)?.code || service.categoryCode;
      if (summaryOnly) {
        const count = own.filter(item => !catalogItemBlockers(published, revisions?.get(item.id) || item, { publicOnly: true }).length).length;
        return count ? { categoryCode, count } : null;
      }
      const items = own.sort(compareSortOrder).map(item => publicCatalogItem(published, item)).filter(Boolean);
      return items.length ? {
        id: service.id,
        version: service.version || 1,
        categoryCode,
        pricingBasis: service.pricingBasis,
        ...productionProjection(service, displayProductionDayMinutes(store, service.supplierId), ["turnaround", "standardTurnaround"]),
        turnaroundHours: Object.hasOwn(service, "standardTurnaroundHours")
          ? service.standardTurnaroundHours
          : service.turnaroundHours,
        acceptedFormats: (store.supplierServiceFileFormats || [])
          .filter((record) => record.supplierServiceId === service.id)
          .map(formatCode)
          .filter((code) => (store.acceptedFileFormats || []).some((format) => format.code === code && format.active !== false))
          .sort(),
        items,
      } : null;
    })
    .filter(Boolean);
  if (services.length === 0) return null;
  return {
    supplierId,
    verified:supplierVerified(store,supplierId),
    shopName: profile.shopName,
    hours: shopHoursStatus(profile, store.settings),
    shop: profile.shop,
    media: profile.homePrinter ? [] : publicShopMedia(store, supplierId),
    categories: [...new Set(services.map((service) => service.categoryCode))],
    ...(summaryOnly ? { itemCount: services.reduce((n, service) => n + service.count, 0) } : { services }),
  };
}

export function publicSupplierShops(store, { categoryCode, cursor, includeBoards = false, limit = includeBoards ? 4 : 20 } = {}) {
  const resolved = categoryCode ? activeCategory(store, categoryCode)?.code : null;
  if (categoryCode && !resolved) {
    throw new CatalogError(400, "invalid_category_code", "Choose an active governed category.", { categoryCode });
  }
  const profiles = (store.supplierProfiles || [])
    .filter((profile) => !cursor || profile.userId.localeCompare(cursor) > 0)
    .sort((left, right) => left.userId.localeCompare(right.userId));
  const shops = [];
  for (const profile of profiles) {
    // Only the existence of the next visible shop is needed for the cursor.
    const summaryOnly = !includeBoards || shops.length === limit;
    const shop = homePrinterResponse(store, publicSupplierShopInternal(store, profile.userId, summaryOnly), null);
    if (!shop) continue;
    if (resolved && !shop.categories.includes(resolved)) continue;
    shops.push({
      supplierId: shop.supplierId,
      verified:shop.verified,
      shopName: shop.shopName,
      hours: shop.hours,
      shop: shop.shop,
      media: shop.media,
      categories: shop.categories,
      itemCount: shop.itemCount ?? shop.services.reduce((count, service) => count + service.items.length, 0),
      ...(includeBoards ? { services: shop.services } : {}),
    });
    if (shops.length > limit) break;
  }
  const hasMore = shops.length > limit;
  const page = shops.slice(0, limit);
  return { shops: page, nextCursor: hasMore ? page.at(-1).supplierId : null };
}

export function listingStartersFor(store, subcategoryCode) {
  return (store.listingStarters || [])
    .filter((starter) => !subcategoryCode || starter.subcategoryCode === subcategoryCode)
    .map((starter) => ({
      id: starter.id,
      subcategoryCode: starter.subcategoryCode,
      name: starter.name,
      defaultPricingUnit: starter.defaultPricingUnit,
      defaultPackageQty: starter.defaultPackageQty ?? null,
      ...productionProjection(starter, 600, ["defaultTurnaround"]),
      defaultFormatCodes: [...(starter.defaultFormatCodes || [])],
      groups: (store.listingStarterGroups || [])
        .filter((group) => group.starterId === starter.id)
        .sort(compareSortOrder)
        .map((group) => ({
          id: group.id,
          name: group.name,
          kind: group.kind,
          helpText: group.helpText ?? null,
          required: group.required,
          sortOrder: group.sortOrder,
          options: (store.listingStarterOptions || [])
            .filter((option) => option.starterGroupId === group.id)
            .sort(compareSortOrder)
            .map((option) => ({
              id: option.id,
              label: option.label,
              priceModifierMinor: option.priceModifierMinor,
              priceMultiplierBps: option.priceMultiplierBps ?? null,
              specBinding: option.specBinding ?? null,
              sortOrder: option.sortOrder,
            })),
        })),
    }));
}

export function copyStarterIntoItem(store, starter, item, createId, at) {
  for (const group of (store.listingStarterGroups || []).filter((candidate) => candidate.starterId === starter.id).sort(compareSortOrder)) {
    const groupId = createId("cog");
    store.catalogOptionGroups.push({
      id: groupId,
      catalogItemId: item.id,
      name: group.name,
      kind: group.kind,
      helpText: group.helpText ?? null,
      required: group.required,
      selectionMode: "single",
      sortOrder: group.sortOrder,
      version: 1,
      createdAt: at,
      updatedAt: at,
    });
    for (const option of (store.listingStarterOptions || []).filter((candidate) => candidate.starterGroupId === group.id).sort(compareSortOrder)) {
      store.catalogOptions.push({
        id: createId("cop"),
        optionGroupId: groupId,
        label: option.label,
        priceModifierMinor: option.priceModifierMinor,
        priceMultiplierBps: option.priceMultiplierBps ?? null,
        specBinding: option.specBinding ?? null,
        active: true,
        sortOrder: option.sortOrder,
        createdAt: at,
        updatedAt: at,
      });
    }
  }
  if (starter.defaultFormatCodes?.length) {
    item.fileFormatMode = "override";
    store.catalogItemFileFormats = (store.catalogItemFileFormats || [])
      .filter((record) => record.catalogItemId !== item.id);
    store.catalogItemFileFormats.push(
      ...starter.defaultFormatCodes.map((code) => ({ catalogItemId: item.id, formatCode: code })),
    );
  }
}

export function supplierCatalogReadiness(store, supplierId) {
  const missing = [];
  const profile = (store.supplierProfiles || []).find((candidate) => candidate.userId === supplierId);
  if (!profile || !String(profile.shopName || "").trim() || !String(profile.contactName || "").trim()
      || !profile.shop || !String(profile.shop.label || "").trim()) {
    missing.push("supplier_profile");
  }
  const terms = (store.supplierPaymentTerms || []).find((candidate) => candidate.supplierId === supplierId);
  if (profile?.pickupAvailable && terms && !terms.pickupFullOnlineEnabled && !terms.pickupDownpaymentStoreEnabled) {
    missing.push("pickup_payment_terms");
  }
  const services = (store.supplierServices || []).filter((service) => service.supplierId === supplierId);
  const reviewReady = services.filter((service) =>
    ["pending_verification", "live"].includes(service.state)
    && String(service.pricingBasis || "").trim()
    && Number.isFinite(service.turnaroundHours || service.standardTurnaroundHours)
    && (service.turnaroundHours || service.standardTurnaroundHours) > 0
    && (store.supplierServiceFileFormats || []).some((record) => record.supplierServiceId === service.id));
  if (reviewReady.length === 0) missing.push("review_ready_service_line");
  const completeItems = (store.catalogItems || []).filter((item) =>
    item.supplierId === supplierId && !isQuoteListing(item)
    && item.active !== false
    && catalogItemBlockers(store, item).length === 0);
  if (completeItems.length === 0) missing.push("complete_catalog_item");
  const shopMedia = (store.supplierShopMedia || []).some((media) => media.supplierId === supplierId && readyFile(store, media.fileId));
  if (!shopMedia) missing.push("shop_identity_image");
  return {
    readyForApproval: missing.length === 0,
    missing,
    publishableServiceIds: reviewReady
      .filter((service) => completeItems.some((item) => item.supplierServiceId === service.id))
      .map((service) => service.id),
  };
}

function publicCatalogMediaEligible(store, file) {
  if (!file || file.state !== "ready" || !file.objectKey) return false;
  if (file.purpose === "catalog_item_photo") {
    const photo = (store.catalogItemPhotos || []).find((candidate) => candidate.fileId === file.fileId);
    const item = photo && (store.catalogItems || []).find((candidate) => candidate.id === photo.catalogItemId);
    return Boolean(item && !catalogItemBlockers(store, item, { publicOnly: true }).length);
  }
  if (file.purpose === "supplier_shop_image") {
    const media = (store.supplierShopMedia || []).find((candidate) => candidate.fileId === file.fileId);
    return Boolean(media && !store.supplierProfiles?.some(p=>p.userId===media.supplierId&&p.homePrinter) && publicSupplierShopInternal(store, media.supplierId, true));
  }
  return false;
}

export function publicCatalogMediaFile(store, fileId) {
  store = approvedCatalogView(store);
  const file = (store.files || []).find((candidate) => candidate.fileId === fileId);
  return publicCatalogMediaEligible(store, file) ? file : null;
}

function normalizedSnapshotSelection(selection) {
  if (!selection || typeof selection !== "object" || Array.isArray(selection)) {
    throw new CatalogError(400, "invalid_catalog_item", "selection must be a JSON object.", { field: "selection" });
  }
  if (!Array.isArray(selection.optionIds)) {
    throw new CatalogError(400, "invalid_catalog_options", "optionIds must be an array.", { field: "optionIds" });
  }
  const normalized = { ...selection };
  for (const field of ["orderId", "catalogItemId"]) {
    if (typeof selection[field] !== "string" || !selection[field].trim()) {
      throw new CatalogError(400, "invalid_catalog_item", `${field} must be a nonblank identifier.`, { field });
    }
    normalized[field] = selection[field].trim();
  }
  normalized.optionIds = selection.optionIds.map((optionId, index) => {
    if (typeof optionId !== "string" || !optionId.trim()) {
      throw new CatalogError(400, "invalid_catalog_options", "Each optionId must be a nonblank identifier.", {
        fields: { [index]: "invalid_option_id" },
      });
    }
    return optionId.trim();
  });
  return normalized;
}

export function createOrderLineSnapshot(store, selection, createId) {
  store = approvedCatalogView(store);
  selection = normalizedSnapshotSelection(selection);
  if (selection.expectedVersion == null) {
    throw new CatalogError(400, "expected_version_required", "expectedVersion is required before checkout.");
  }
  if (!Number.isSafeInteger(selection.expectedVersion) || selection.expectedVersion < 1) {
    throw new CatalogError(400, "invalid_catalog_item", "expectedVersion must be a positive integer.", {
      field: "expectedVersion",
    });
  }
  if (selection.expectedServiceVersion == null) {
    throw new CatalogError(400, "expected_service_version_required", "expectedServiceVersion is required before checkout.");
  }
  if (!Number.isSafeInteger(selection.expectedServiceVersion) || selection.expectedServiceVersion < 1) {
    throw new CatalogError(400, "invalid_catalog_item", "expectedServiceVersion must be a positive integer.", {
      field: "expectedServiceVersion",
    });
  }
  const item = (store.catalogItems || []).find((candidate) => candidate.id === selection.catalogItemId);
  if (!item || catalogItemBlockers(store, item, { publicOnly: true, express: selection.express === true }).length) {
    throw new CatalogError(409, "catalog_item_stale", "The catalog item changed or is no longer available.");
  }
  if (selection.expectedVersion !== item.version) {
    throw new CatalogError(409, "catalog_item_stale", "The catalog item changed. Refresh it before checkout.", {
      expectedVersion: selection.expectedVersion,
      currentVersion: item.version,
    });
  }
  const service = store.supplierServices.find((candidate) => candidate.id === item.supplierServiceId);
  if (selection.expectedServiceVersion !== (service.version || 1)) {
    throw new CatalogError(409, "supplier_service_stale", "The supplier service changed. Refresh it before checkout.", {
      expectedVersion: selection.expectedServiceVersion,
      currentVersion: service.version || 1,
    });
  }
  const order = (store.orders || []).find((candidate) => candidate.id === selection.orderId);
  if (!order) {
    throw new CatalogError(404, "order_not_found", "That order no longer exists. Refresh orders and try again.");
  }
  if (order.supplierId && order.supplierId !== item.supplierId) {
    throw new CatalogError(409, "catalog_item_stale", "The catalog item does not belong to the order's assigned supplier.");
  }
  const { effectiveUnitPriceMinor, selectedOptions } = selectedCatalogPrice(store, item, selection.optionIds || []);
  const quantity = selection.quantity;
  if (typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity <= 0) {
    throw new CatalogError(400, "invalid_catalog_item", "quantity must be a positive integer.", { field: "quantity" });
  }
  const formats = effectiveAcceptedFormats(store, item).map((format) => format.code);
  if (selection.acceptedFormatCode && !formats.includes(selection.acceptedFormatCode)) {
    throw new CatalogError(400, "invalid_file_format", "Choose one accepted format for this catalog item.", {
      allowed: formats,
    });
  }
  const structuredSpec = selection.structuredSpec && typeof selection.structuredSpec === "object" && !Array.isArray(selection.structuredSpec)
    ? structuredClone(selection.structuredSpec)
    : {};
  const groups = new Map(catalogGroupsForItem(store, item.id).map((group) => [group.id, group]));
  /*
   The line's own price, through the pricing engine rather than a multiplication.

   A unit price times a quantity is only correct for the two shapes the
   catalogue used to have. An area line has to multiply by measured size and
   respect a minimum billable one, a volume break replaces the rate outright at
   a quantity, and a speed tier replaces it at a date -- none of which a single
   effectiveUnitPriceMinor can carry.
  */
  // A sample (its own flat price) or a batch at a held price arrives priced by
  // the Sample First policy; every other line goes through the listing's engine.
  const priced = selection.pricedLine ?? priceCatalogSelection(store, item, {
    selectedOptions,
    quantity,
    measurement: selection.measurement ?? null,
    speedTier: selection.speedTier ?? null,
    artworkSelection: selection,
  });
  const subtotal = priced.lineSubtotalMinor;
  const lineItemId = selection.lineItemId || createId?.("oli");
  const createdAt = selection.createdAt || new Date().toISOString();
  const sortOrder = Number.isSafeInteger(selection.sortOrder) ? selection.sortOrder : 0;
  const options = selectedOptions
    .sort((left, right) => compareSortOrder(groups.get(left.optionGroupId), groups.get(right.optionGroupId)))
    .map((option, optionOrder) => {
      const group = groups.get(option.optionGroupId);
      return {
        id: createId?.("olo") || `${lineItemId}_option_${optionOrder}`,
        orderLineItemId: lineItemId,
        sourceOptionGroupId: Object.hasOwn(group, "sourceOptionGroupId") ? group.sourceOptionGroupId : group.id,
        sourceOptionId: Object.hasOwn(option, "sourceOptionId") ? option.sourceOptionId : option.id,
        groupNameSnapshot: group.name,
        groupKindSnapshot: group.kind || "spec",
        optionLabelSnapshot: option.label,
        priceModifierMinor: option.priceModifierMinor,
        priceMultiplierBps: option.priceMultiplierBps ?? null,
        sortOrder: optionOrder,
      };
    });
  return {
    lineItem: {
      id: lineItemId,
      orderId: selection.orderId,
      sourceCatalogItemId: item.id,
      sourceSupplierServiceId: service.id,
      itemNameSnapshot: item.name,
      descriptionSnapshot: item.description || "",
      pricingBasisSnapshot: service.pricingBasis || item.pricingUnit || "per_unit",
      pricingUnitSnapshot: item.pricingUnit || "per_unit",
      packageQtySnapshot: item.packageQty ?? null,
      ...((selection.speedTier ? null : item.turnaroundMode === 'override' ? item.turnaroundDays : (service.standardTurnaroundHours != null ? service.standardTurnaroundDays : service.turnaroundDays)) == null ? {} : {
        turnaroundDaysSnapshot: item.turnaroundMode === 'override' ? item.turnaroundDays : (service.standardTurnaroundHours != null ? service.standardTurnaroundDays : service.turnaroundDays),
        productionDayMinutesSnapshot: displayProductionDayMinutes(store, item.supplierId),
      }),
      turnaroundHoursSnapshot: selection.speedTier?.turnaroundHours ?? itemTurnaroundHours(item, service),
      turnaroundMinutesSnapshot: Math.round((selection.speedTier?.turnaroundHours ?? itemTurnaroundHours(item, service)) * 60),
      ...(selection.speedTier ? { speedTierSnapshot: structuredClone(selection.speedTier) } : {}),
      baseUnitPriceMinor: item.basePriceMinor,
      // A speed or a volume (bulk) tier replaces the rate, so the billed rate is
      // the engine's; the stored line math (rate x quantity) must agree with it.
      effectiveUnitPriceMinor: item.pricedByColour ? 0 : (selection.speedTier || priced.volumeTierApplied) ? priced.unitRateMinor : effectiveUnitPriceMinor,
      quantity,
      ...(priced.colourPricing ? { colourPricing: structuredClone(priced.colourPricing), quantityMode: selection.quantityMode } : {}),
      // The size the client agreed to, kept with the price it produced. An
      // order that cannot say what was measured cannot be re-priced, disputed,
      // or reprinted to the same size a year later.
      measurement: selection.measurement ?? null,
      lineSubtotalMinor: subtotal,
      acceptedFormatCodesSnapshot: formats,
      structuredSpecSnapshot: { ...structuredSpec, ...(item.measureUnit ? { measureUnit: item.measureUnit } : {}) },
      sortOrder,
      snapshotFinalized: true,
      createdAt,
    },
    options,
  };
}

/**
 * What one line of a basket costs, through the pricing engine.
 *
 * Exported because the basket and the order must never disagree. The basket
 * used to multiply a unit price by a quantity, which is correct only for the
 * two shapes the catalogue started with: an area line has to multiply by
 * measured size and respect a minimum billable one, a volume break replaces
 * the rate outright at a quantity, and a speed tier replaces it at a date.
 * None of that fits in a single effective unit price, so a client adding a
 * 3x5 tarpaulin saw one number in the basket and paid another at checkout.
 */
export function priceCatalogSelection(store, item, { selectedOptions, quantity, measurement = null, speedTier = null, artworkSelection = null }) {
  store = approvedCatalogView(store);
  item = (store.catalogItems || []).find(row => row.id === item.id) || item;
  if (item.pricedByColour) {
    if (item.minimumOrderQuantity != null && quantity < item.minimumOrderQuantity) throw new CatalogError(409, 'below_minimum_quantity', 'This shop does not run an order that small.');
    const colourPricing = artworkSelection && colourQuoteFor(store,item,{...artworkSelection,quantity});
    if (colourPricing?.status !== 'priced') throw new CatalogError(409, colourPricing?.status === 'needs_price_check' ? 'colour_price_check_required' : 'colour_analysis_required', 'Finish the artwork colour and price check before checkout.', {colourPricing:publicColourQuote(colourPricing,'client')});
    return {unit:'per_page',quantity,unitRateMinor:0,billableMilliUnits:checkedNumber(BigInt(colourPricing.totalSheets)*1000n, 'billableMilliUnits'),lineSubtotalMinor:colourPricing.lineSubtotalMinor,colourPricing};
  }
  return priceLine({
    basePriceMinor: item.basePriceMinor,
    unit: item.pricingUnit || "per_unit",
    packageQty: item.packageQty ?? null,
    options: selectedOptions.map((option) => ({
      priceModifierMinor: option.priceModifierMinor,
      priceMultiplierBps: option.priceMultiplierBps ?? null,
    })),
    volumeTiers: priceTiersFor(store, item.id),
    minimumOrderQuantity: item.minimumOrderQuantity ?? null,
    minimumMeasurement: {
      width: item.minimumWidthMilli ?? null,
      height: item.minimumHeightMilli ?? null,
      length: item.minimumLengthMilli ?? null,
    },
    speedTier,
    quantity,
    measurement,
  });
}

export function appendOrderLineSnapshot(store, selection, createId) {
  selection = normalizedSnapshotSelection(selection);
  const lineItems = Array.isArray(store.orderLineItems) ? store.orderLineItems : [];
  const lineOptions = Array.isArray(store.orderLineItemOptions) ? store.orderLineItemOptions : [];
  const orderLines = lineItems.filter((line) => line.orderId === selection.orderId);
  const sortOrder = selection.sortOrder == null
    ? orderLines.reduce((maximum, line) => Math.max(maximum, line.sortOrder), -1) + 1
    : selection.sortOrder;
  if (orderLines.some((line) => line.sortOrder === sortOrder)) {
    throw new CatalogError(409, "order_line_position_conflict", "That order line position is no longer available.", {
      sortOrder,
    });
  }
  const snapshot = createOrderLineSnapshot(store, { ...selection, sortOrder }, createId);
  if (!Array.isArray(store.orderLineItems)) store.orderLineItems = lineItems;
  if (!Array.isArray(store.orderLineItemOptions)) store.orderLineItemOptions = lineOptions;
  lineItems.push(snapshot.lineItem);
  lineOptions.push(...snapshot.options);
  return snapshot;
}

const CATALOG_LIST_SORTS = new Set(["board", "name", "price_low", "price_high", "fastest"]);
const FASTEST_HOURS_SENTINEL = 2147483647;

export function encodeCatalogListCursor(payload) {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function catalogItemSearchText(store, item) {
  const subcategory = (store.taxonomy?.subcategories || []).find((candidate) => candidate.code === item.subcategoryCode);
  const groupIds = new Set(
    (store.catalogOptionGroups || []).filter((group) => group.catalogItemId === item.id).map((group) => group.id),
  );
  const labels = (store.catalogOptions || [])
    .filter((option) => groupIds.has(option.optionGroupId))
    .map((option) => option.label);
  const titles = (store.catalogPrepSteps || [])
    .filter((step) => step.catalogItemId === item.id)
    .map((step) => step.title);
  return [item.name, item.description, subcategory?.name, ...labels, ...titles]
    .map((part) => String(part || "").trim())
    .filter(Boolean)
    .join(" ");
}

function simpleTokens(text) {
  return String(text || "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
}

function queryTerms(q) {
  return String(q).trim().split(/\s+/).filter(Boolean);
}

function ftsMatch(searchText, q) {
  const tokens = new Set(simpleTokens(searchText));
  return queryTerms(q).every((term) => tokens.has(term.toLowerCase()));
}

function trigramMatch(searchText, q) {
  return searchText.toLowerCase().includes(String(q).trim().toLowerCase());
}

function effectiveTurnaroundHours(store, item) {
  if (item.turnaroundHours != null) return item.turnaroundHours;
  const service = (store.supplierServices || []).find((candidate) => candidate.id === item.supplierServiceId);
  return service?.standardTurnaroundHours ?? service?.turnaroundHours ?? null;
}

function secondarySortKey(store, item, sort) {
  switch (sort) {
    case "name":
      return String(item.name || "").toLowerCase();
    case "price_low":
    case "price_high":
      return item.basePriceMinor;
    case "fastest":
      return effectiveTurnaroundHours(store, item) ?? FASTEST_HOURS_SENTINEL;
    default:
      return item.sortOrder ?? 0;
  }
}

function compareSecondary(left, right, sort) {
  if (sort === "name") {
    const comparison = String(left.secondary).localeCompare(String(right.secondary));
    if (comparison) return comparison;
  } else if (sort === "price_high") {
    const comparison = right.secondary - left.secondary;
    if (comparison) return comparison;
  } else {
    const comparison = left.secondary - right.secondary;
    if (comparison) return comparison;
  }
  return String(left.id).localeCompare(String(right.id));
}

function afterCatalogCursor(row, cursor, sort, hasQuery) {
  if (!cursor) return true;
  if (hasQuery) {
    const rank = Array.isArray(cursor.k) ? cursor.k[0] : cursor.k;
    if (row.rank < rank) return true;
    if (row.rank > rank) return false;
  }
  const key = hasQuery && Array.isArray(cursor.k) ? cursor.k[1] : cursor.k;
  return compareSecondary(row, { id: cursor.id, secondary: key }, sort) > 0;
}

export function listOwnCatalogItemsFromGraph(store, params) {
  const {
    supplierId,
    q = null,
    sort = "board",
    limit = 20,
    cursor = null,
    subcategoryCode = null,
    active = null,
  } = params;
  if (!CATALOG_LIST_SORTS.has(sort)) {
    throw new CatalogError(400, "invalid_catalog_query", "sort must be board, name, price_low, price_high, or fastest.", {
      field: "sort",
    });
  }

  let items = (store.catalogItems || []).filter((item) => item.supplierId === supplierId && !isQuoteListing(item));
  if (subcategoryCode) items = items.filter((item) => item.subcategoryCode === subcategoryCode);
  if (active === true) items = items.filter((item) => item.active !== false);
  if (active === false) items = items.filter((item) => item.active === false);

  const hasQuery = Boolean(q);
  let ranked;
  if (hasQuery) {
    const withText = items.map((item) => {
      const searchText = catalogItemSearchText(store, item);
      return { item, fts: ftsMatch(searchText, q), trgm: trigramMatch(searchText, q) };
    });
    const used = withText.filter((entry) => entry.fts || entry.trgm);
    ranked = used.map((entry) => ({
      ...entry.item,
      rank: entry.fts ? 1 : 0.1,
      secondary: secondarySortKey(store, entry.item, sort),
    }));
  } else {
    ranked = items.map((item) => ({
      ...item,
      rank: 0,
      secondary: secondarySortKey(store, item, sort),
    }));
  }

  ranked.sort((left, right) => {
    if (hasQuery) {
      const rankDiff = right.rank - left.rank;
      if (rankDiff) return rankDiff;
    }
    return compareSecondary(left, right, sort);
  });

  const total = ranked.length;
  const remaining = ranked.filter((row) => afterCatalogCursor(row, cursor, sort, hasQuery));
  const page = remaining.slice(0, limit);
  const last = remaining.length > limit ? page[page.length - 1] : null;
  return {
    items: page.map((row) => {
      const { rank: _rank, secondary: _secondary, ...item } = row;
      return item;
    }),
    nextCursor: last
      ? encodeCatalogListCursor({
          k: hasQuery ? [last.rank, last.secondary] : last.secondary,
          id: last.id,
        })
      : null,
    total,
  };
}

/**
 * Every shop's listings, for Operations and Super Admin.
 *
 * Includes the shop's own `active` flag and the Super Admin take-down reason
 * and timestamp. Listing approval (gridgo-supplier#97) is not stored here.
 */
export function listStaffCatalogItemsFromGraph(store, params) {
  const {
    q = null,
    limit = 20,
    cursor = null,
    subcategoryCode = null,
    supplierId = null,
    minPriceMinor = null,
    maxPriceMinor = null,
  } = params;

  let items = (store.catalogItems || []).filter(item => !isQuoteListing(item));
  if (params.productionTimeReview === 'required') items = items.filter(item => productionTimeReview(store, item).required);
  if (supplierId) items = items.filter((item) => item.supplierId === supplierId);
  if (subcategoryCode) items = items.filter((item) => item.subcategoryCode === subcategoryCode);
  if (minPriceMinor != null) items = items.filter((item) => item.basePriceMinor >= minPriceMinor);
  if (maxPriceMinor != null) items = items.filter((item) => item.basePriceMinor <= maxPriceMinor);
  if (q) {
    items = items.filter((item) => {
      const searchText = staffCatalogSearchText(store, item);
      return ftsMatch(searchText, q) || trigramMatch(searchText, q);
    });
  }

  items.sort((left, right) => {
    const byTime = String(right.updatedAt || "").localeCompare(String(left.updatedAt || ""));
    if (byTime) return byTime;
    return String(left.id).localeCompare(String(right.id));
  });

  const total = items.length;
  const remaining = items.filter((item) => staffCatalogAfterCursor(item, cursor));
  const page = remaining.slice(0, limit);
  const last = remaining.length > limit ? page[page.length - 1] : null;
  return {
    items: page,
    shops: staffCatalogShops(store),
    nextCursor: last
      ? encodeCatalogListCursor({ at: last.updatedAt ?? null, id: last.id })
      : null,
    total,
  };
}

function staffCatalogSearchText(store, item) {
  const profile = (store.supplierProfiles || []).find((candidate) => candidate.userId === item.supplierId);
  return [catalogItemSearchText(store, item), profile?.shopName]
    .map((part) => String(part || "").trim())
    .filter(Boolean)
    .join(" ");
}

function staffCatalogAfterCursor(item, cursor) {
  if (!cursor) return true;
  const at = String(item.updatedAt || "");
  const cursorAt = String(cursor.at || "");
  if (at < cursorAt) return true;
  if (at > cursorAt) return false;
  return String(item.id).localeCompare(String(cursor.id)) > 0;
}

function staffCatalogShops(store) {
  const ids = [...new Set((store.catalogItems || []).filter(item => !isQuoteListing(item)).map((item) => item.supplierId).filter(Boolean))];
  return ids
    .map((supplierId) => {
      const profile = (store.supplierProfiles || []).find((candidate) => candidate.userId === supplierId);
      const shopName = typeof profile?.shopName === "string" && profile.shopName.trim()
        ? profile.shopName.trim()
        : null;
      return { supplierId, shopName };
    })
    .sort((left, right) => {
      const name = String(left.shopName || left.supplierId).localeCompare(String(right.shopName || right.supplierId));
      if (name) return name;
      return left.supplierId.localeCompare(right.supplierId);
    });
}

export function staffCatalogListing(store, item) {
  const profile = (store.supplierProfiles || []).find((candidate) => candidate.userId === item.supplierId);
  const shopName = typeof profile?.shopName === "string" && profile.shopName.trim()
    ? profile.shopName.trim()
    : null;
  return {
    shop: { supplierId: item.supplierId, shopName },
    item: privateCatalogItem(store, item, { staff: true }),
  };
}

export function privateCatalogItem(store, item, { staff = false } = {}) {
  const groups = catalogGroupsForItem(store, item.id);
  const expressMissingLayout = item.express === true && documentExpressNeedsLayout(item.approvedSnapshot?.item ?? item);
  return {
    id: item.id,
    ...(item.templateData ? { template: structuredClone(item.templateData) } : {}),
    productionTime: effectiveProductionTime(store, item).choice,
    productionTimeReview: productionTimeReview(store, item),
    reviewStatus: item.reviewStatus || "approved",
    reviewReason: item.reviewReason ?? null,
    reviewedAt: item.reviewedAt ?? null,
    hasApprovedVersion: Boolean(item.approvedSnapshot) || (item.reviewStatus || "approved") === "approved",
    supplierId: item.supplierId,
    supplierServiceId: item.supplierServiceId,
    subcategoryCode: item.subcategoryCode,
    name: item.name,
    description: item.description,
    basePriceMinor: item.basePriceMinor,
    pricingUnit: item.pricingUnit || "per_unit",
    packageQty: item.packageQty ?? null,
    measureUnit: item.measureUnit ?? null,
    minimumWidthMilli: item.minimumWidthMilli ?? null,
    minimumHeightMilli: item.minimumHeightMilli ?? null,
    minimumLengthMilli: item.minimumLengthMilli ?? null,
    minimumOrderQuantity: item.minimumOrderQuantity ?? null,
    // Add products listings only: unitName, minimumOrderPieces, table.
    ...addProductsListingFields(item),
    printerMaxWidthFeet: projectedPrinterMaxWidthFeet(item),
    printLayouts: listingPrintLayouts(item),
    pricedByColour: item.pricedByColour === true,
    oneColour: item.oneColour === true,
    colourPricing: canonicalColourPricing(item.colourPricing),
    ...(item.expressPricing == null ? {} : {expressPricing:structuredClone(item.expressPricing)}),
    ...(item.pricingUnit === "per_page" ? { prepareFile: { recommendedDpi: { min: 300, max: 600 }, resolutionAffectsPrice: false } } : {}),
    express: item.express === true && !(staff && expressMissingLayout),
    ...(expressMissingLayout ? { expressUnavailableReason: "express_requires_print_layout" } : {}),
    sampleAvailable: item.sampleAvailable === true,
    samplePriceMinor: item.samplePriceMinor ?? null,
    coverSpineForm: coverSpineApplies(item),
    priceTiers: priceTiersFor(store, item.id),
    speedTiers: speedTiersFor(store, item.id),
    turnaroundMode: item.turnaroundMode || "inherit",
    turnaroundHours: item.turnaroundHours ?? null,
    minimumTurnaroundHours: item.minimumTurnaroundHours ?? null,
    ...productionProjection(item, displayProductionDayMinutes(store, item.supplierId)),
    fileFormatMode: item.fileFormatMode || "inherit",
    acceptedFormats: effectiveAcceptedFormats(store, item),
    active: item.active !== false,
    suspendReason: item.suspendReason ?? null,
    suspendedAt: item.suspendedAt ?? null,
    sortOrder: item.sortOrder,
    version: item.version,
    photos: item.templateData?.stockPhotos?.length && !(store.catalogItemPhotos || []).some(p => p.catalogItemId === item.id)
      ? publicPhotos(store, item.id) : (store.catalogItemPhotos || [])
      .filter((photo) => photo.catalogItemId === item.id)
      .sort(compareSortOrder)
      .map((photo) => ({
        fileId: photo.fileId,
        sortOrder: photo.sortOrder,
        altText: photo.altText ?? null,
        ...(item.templateData ? { realPhoto: true } : {}),
      })),
    prepSteps: prepStepsForItem(store, item.id),
    optionGroups: groups.map((group) => ({
      id: group.id,
      name: group.name,
      kind: group.kind || "spec",
      helpText: group.helpText ?? null,
      required: group.required,
      selectionMode: "single",
      sortOrder: group.sortOrder,
      version: group.version,
      options: group.options.map((option) => ({
        id: option.id,
        label: option.label,
        priceModifierMinor: option.priceModifierMinor,
        priceMultiplierBps: option.priceMultiplierBps ?? null,
        specBinding: option.specBinding ?? null,
        active: option.active !== false,
        sortOrder: option.sortOrder,
      })),
    })),
    complete: catalogItemBlockers(store, item).length === 0,
    blockers: catalogItemBlockers(store, item),
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  };
}

/**
 * A table saved from an Express service (Documents, Plans) is Express-only
 * (CEO Q7). Decided only by the classification stored when the shop saved it,
 * so every route answers alike and a later staff edit of the service never
 * changes a listing's sellability; no stored classification means regular.
 */
function addProductsExpressOnly(item) {
  return Boolean(item.templateData?.addProductsServiceId && item.templateData.addProductsExpress);
}
