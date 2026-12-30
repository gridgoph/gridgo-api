import { keepStopBeforeShopChange } from './service-stops.js';
import { parseExpressPricing } from './express-print.js';
import { missingShopName } from './supplier-onboarding.js';
import { routeProductTemplates } from './product-templates.js';
import { routeAddProducts } from './add-products.js';
import { routeAddProductsGoLive } from './add-products-golive.js';
import { assertGridUnchanged, gridFingerprint, isAddProductsItem, refuseGridWrite, withoutEchoedGrid } from './add-products-save.js';
import { expandProductionTimeBody, clearProductionTimeReview, productionTimeFields, productionTimeAudit, PRODUCTION_TIME_FIELDS } from './production-time.js';
import { isQuoteListing } from "./quote-listings.js";
import { previewProductionTime } from './production-time-preview.js';
import { reviewCatalogView, includeReviewData, shopMapCatalogView } from './review-data.js';
import { parseColourListing } from './colour-pricing.js';
import { parseSampleListing } from './sample-first.js';
import { routeShopHours } from './shop-hours.js';
import { productionDuration, productionProjection, shopProductionDayMinutes } from "./production-days.js";
import { legacySignupCapability, rememberShopBasePrice } from "./signup-document-prices.js";
import { listingSnapshot, sensitiveSnapshot, startListingReview, retainApprovedPhotos } from "./catalog-review-state.js";
import { parsePrintLayouts, PRINT_LAYOUTS } from "./print-layout.js";
import { documentExpressNeedsLayout } from "./express.js";
import { routeCatalogReview, catalogReviewNotice } from "./catalog-review-routes.js";
import {
  MEASURE_UNITS,
  PRICING_UNITS,
  isMeasureUnit,
  isPricingUnit,
  measurementKindFor,
} from "./pricing.js";
import { identityHasMembership } from "./authorization-context.js";
import { hasRole, queueInvalidate } from "./notifications.js";
import {
  FORMAT_QUERY_MAX,
  publicAcceptedFormats,
  resolveFormatQuery,
} from "./file-formats.js";
import { philippineMobileNumber } from "./phone.js";
import { supplierReadinessDetails, readinessRequestInput } from "./supplier-readiness.js";
import { resolveCategoryCode } from "./taxonomy.js";
import {
  CatalogError,
  assertExpectedVersion,
  bumpVersion,
  catalogGroupsForItem,
  catalogItemBlockers,
  copyStarterIntoItem,
  listingStartersFor,
  listOwnCatalogItemsFromGraph,
  listStaffCatalogItemsFromGraph,
  prepStepsForItem,
  privateCatalogItem,
  staffCatalogListing,
  staffPublishedCatalogItem,
  publicCatalogItem,
  publicCatalogMediaFile,
  publicSupplierShop,
  publicSupplierShops,
  TARPAULIN_OUTDOOR_BANNERS,
  validateSpecBinding,
} from "./supplier-catalog.js";

function fail(status, code, message, details = {}) {
  throw new CatalogError(status, code, message, details);
}

function assertExpressPrintLayouts(express, subcategoryCode, printLayouts) {
  if (express && documentExpressNeedsLayout({ subcategoryCode, printLayouts })) {
    fail(400, "express_requires_print_layout", "Choose at least one print layout to take Express document orders.", {
      field: "printLayouts", allowed: [...PRINT_LAYOUTS],
    });
  }
}

function integer(value, field, { min = Number.MIN_SAFE_INTEGER, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    fail(400, "invalid_catalog_item", `${field} must be an integer from ${min} through ${max}.`, { field });
  }
  return value;
}

function moneyMinor(value, field, { min = 0 } = {}) {
  return integer(value, field, { min, max: Number.MAX_SAFE_INTEGER });
}

function booleanValue(value, field) {
  if (typeof value !== "boolean") fail(400, "invalid_catalog_item", `${field} must be a boolean.`, { field });
  return value;
}

function optionalText(value, field, maxLength) {
  if (value != null && typeof value !== "string") fail(400, "invalid_catalog_item", `${field} must be a string.`, { field });
  const text = String(value ?? "");
  if (text.length > maxLength) fail(400, "invalid_catalog_item", `${field} is too long.`, { field, maxLength });
  return text;
}

function requiredText(value, field, maxLength = 200) {
  const text = optionalText(value, field, maxLength).trim();
  if (!text) fail(400, "invalid_catalog_item", `${field} is required.`, { field });
  return text;
}

function catalogRecord(value, { code = "invalid_catalog_item", field = "body", message } = {}) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    fail(400, code, message || `${field} must be a JSON object.`, { field });
  }
  return value;
}

function requireSupplier(user) {
  if (!user || !identityHasMembership(user, "supplier")) fail(403, "forbidden", "A supplier membership is required.");
}

function notifyListingStanding(store, item, reason, createId, at) {
  if (!item?.supplierId) return;
  if (!Array.isArray(store.notifications)) store.notifications = [];
  store.notifications.push({
    id: createId("ntf"),
    userId: item.supplierId,
    appRole: "supplier",
    type: reason ? "listing_suspended" : "listing_restored",
    title: reason ? "A listing was taken down" : "You can put your listing back on the board",
    body: reason || "GRIDGO lifted the take-down. Your listing is still hidden; you can turn it on when you are ready.",
    catalogItemId: item.id,
    read: false,
    at,
    occurrenceKey: `${reason ? "listing_suspended" : "listing_restored"}:${item.id}:${item.version ?? 0}`,
  });
  queueInvalidate(store, {
    resource: "notifications",
    userIds: [item.supplierId],
  });
  queueInvalidate(store, {
    resource: "catalog",
    id: item.id,
    supplierId: item.supplierId,
    userIds: [item.supplierId],
  });
}

function requireStaff(user) {
  if (!user) {
    fail(401, "unauthorized", "Sign in to GRIDGO, then retry this request with the new access token.");
  }
  if (!(identityHasMembership(user, "ops_admin") || identityHasMembership(user, "super_admin"))) {
    fail(403, "forbidden", "Only Operations and Super Admin can read shop listings.");
  }
}

function optionalQueryText(url, field, max) {
  if (!url.searchParams.has(field)) return null;
  let value = String(url.searchParams.get(field) ?? "");
  if (value.includes("\0")) fail(400, "invalid_catalog_query", `${field} cannot contain a NUL character.`, { field });
  value = value.trim();
  if (!value) return null;
  if (value.length > max) fail(400, "invalid_catalog_query", `${field} must be ${max} characters or fewer.`, { field });
  return value;
}

function optionalMinorQuery(url, field) {
  if (!url.searchParams.has(field)) return null;
  const raw = String(url.searchParams.get(field) ?? "").trim();
  if (!raw) return null;
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) {
    fail(400, "invalid_catalog_query", `${field} must be a non-negative integer number of centavos.`, { field });
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    fail(400, "invalid_catalog_query", `${field} must be a non-negative integer number of centavos.`, { field });
  }
  return value;
}

function parseStaffCatalogCursor(value) {
  if (value == null || value === "") return null;
  try {
    const decoded = Buffer.from(String(value), "base64url").toString("utf8");
    const parsed = JSON.parse(decoded);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.id == null || !Object.hasOwn(parsed, "at")) {
      fail(400, "invalid_cursor", "The catalog cursor is invalid. Start again without it.");
    }
    return { at: parsed.at == null ? "" : String(parsed.at), id: String(parsed.id) };
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    fail(400, "invalid_cursor", "The catalog cursor is invalid. Start again without it.");
  }
}

export function parseStaffCatalogQuery(url) {
  let q = url.searchParams.has("q") ? String(url.searchParams.get("q") ?? "") : "";
  if (q.includes("\0")) fail(400, "invalid_catalog_query", "q cannot contain a NUL character.", { field: "q" });
  q = q.trim();
  if (q.length > 80) fail(400, "invalid_catalog_query", "q must be 80 characters or fewer.", { field: "q" });
  if (!q) q = null;

  let limit = 50;
  if (url.searchParams.has("limit")) {
    const raw = String(url.searchParams.get("limit") ?? "");
    if (!/^[1-9][0-9]*$/.test(raw)) {
      fail(400, "invalid_catalog_query", "limit must be an integer from 1 through 50.", { field: "limit" });
    }
    limit = Number(raw);
    if (limit > 50) fail(400, "invalid_catalog_query", "limit must be an integer from 1 through 50.", { field: "limit" });
  }

  const minPriceMinor = optionalMinorQuery(url, "minPriceMinor");
  const maxPriceMinor = optionalMinorQuery(url, "maxPriceMinor");
  if (minPriceMinor != null && maxPriceMinor != null && minPriceMinor > maxPriceMinor) {
    fail(400, "invalid_catalog_query", "minPriceMinor must be less than or equal to maxPriceMinor.", { field: "minPriceMinor" });
  }

  return {
    q,
    productionTimeReview: (() => {
      const value = url.searchParams.get('productionTimeReview');
      if (value != null && value !== 'required') fail(400, 'invalid_catalog_query', 'Use productionTimeReview=required.');
      return value;
    })(),
    limit,
    cursor: parseStaffCatalogCursor(url.searchParams.get("cursor")),
    subcategoryCode: optionalQueryText(url, "subcategoryCode", 120),
    supplierId: optionalQueryText(url, "supplierId", 80),
    minPriceMinor,
    maxPriceMinor,
  };
}

async function staffCatalogList(store, params) {
  if (typeof store.listStaffCatalogItems === "function") {
    return store.listStaffCatalogItems(params);
  }
  return listStaffCatalogItemsFromGraph(store, params);
}

function ownService(store, user, serviceId) {
  requireSupplier(user);
  const service = (store.supplierServices || []).find((candidate) => candidate.id === serviceId);
  if (!service) fail(404, "service_not_found", "That supplier service no longer exists.");
  if (service.supplierId !== user.id) fail(403, "forbidden", "That service belongs to another supplier.");
  return service;
}

function ownItem(store, user, itemId) {
  requireSupplier(user);
  const item = (store.catalogItems || []).find((candidate) => candidate.id === itemId);
  // A quote listing is GRIDGO's record of a shop's reply, never the shop's to edit.
  if (!item || isQuoteListing(item)) fail(404, "catalog_item_not_found", "That catalog item no longer exists.");
  if (item.supplierId !== user.id) fail(403, "forbidden", "That catalog item belongs to another supplier.");
  return item;
}

function ownGroup(store, user, groupId) {
  const group = (store.catalogOptionGroups || []).find((candidate) => candidate.id === groupId);
  if (!group) fail(404, "catalog_group_not_found", "That catalog option group no longer exists.");
  ownItem(store, user, group.catalogItemId);
  return group;
}

function activeFormatCodes(store, codes) {
  if (!Array.isArray(codes)) fail(400, "invalid_catalog_item", "formatCodes must be an array.", { field: "formatCodes" });
  const active = new Set((store.acceptedFileFormats || []).filter((format) => format.active !== false).map((format) => format.code));
  const unique = [...new Set(codes.map((code) => String(code)))];
  for (const code of unique) {
    if (!active.has(code)) fail(400, "invalid_file_format", "Choose an active governed file format.", { formatCode: code });
  }
  return unique;
}

const readyTimeKey = (item) => JSON.stringify(PRODUCTION_TIME_FIELDS.map((key) => item[key] ?? null));
const sendsReadyTime = (body) => ["productionTime", ...PRODUCTION_TIME_FIELDS].some((key) => Object.hasOwn(body, key));

function pathIdentifier(value) {
  try {
    return decodeURIComponent(value);
  } catch {
    fail(400, "invalid_catalog_path", "The catalog identifier encoding is invalid.");
  }
}

function selectedOptionIds(url) {
  const values = url.searchParams.getAll("optionIds").flatMap((value) => String(value).split(",")).filter(Boolean);
  return values.length ? values : undefined;
}

function opaqueCursor(value) {
  return Buffer.from(String(value), "utf8").toString("base64url");
}

function parseCursor(value) {
  if (value == null || value === "") return null;
  try {
    const decoded = Buffer.from(String(value), "base64url").toString("utf8");
    if (!decoded) fail(400, "invalid_cursor", "The catalog cursor is invalid. Start again without it.");
    return decoded;
  } catch {
    fail(400, "invalid_cursor", "The catalog cursor is invalid. Start again without it.");
  }
}

const CATALOG_LIST_SORTS = new Set(["board", "name", "price_low", "price_high", "fastest"]);

function parseHuntCursor(value) {
  if (value == null || value === "") return null;
  try {
    const decoded = Buffer.from(String(value), "base64url").toString("utf8");
    const parsed = JSON.parse(decoded);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed) || parsed.id == null || !Object.hasOwn(parsed, "k")) {
      fail(400, "invalid_cursor", "The catalog cursor is invalid. Start again without it.");
    }
    return { k: parsed.k, id: String(parsed.id) };
  } catch (error) {
    if (error instanceof CatalogError) throw error;
    fail(400, "invalid_cursor", "The catalog cursor is invalid. Start again without it.");
  }
}

export function parseCatalogListQuery(url) {
  let q = url.searchParams.has("q") ? String(url.searchParams.get("q") ?? "") : "";
  if (q.includes("\0")) fail(400, "invalid_catalog_query", "q cannot contain a NUL character.", { field: "q" });
  q = q.trim();
  if (q.length > 80) fail(400, "invalid_catalog_query", "q must be 80 characters or fewer.", { field: "q" });
  if (!q) q = null;

  const sort = String(url.searchParams.get("sort") || "board");
  if (!CATALOG_LIST_SORTS.has(sort)) {
    fail(400, "invalid_catalog_query", "sort must be board, name, price_low, price_high, or fastest.", { field: "sort" });
  }

  let limit = 20;
  if (url.searchParams.has("limit")) {
    const raw = String(url.searchParams.get("limit") ?? "");
    if (!/^[1-9][0-9]*$/.test(raw)) {
      fail(400, "invalid_catalog_query", "limit must be an integer from 1 through 50.", { field: "limit" });
    }
    limit = Number(raw);
    if (limit > 50) fail(400, "invalid_catalog_query", "limit must be an integer from 1 through 50.", { field: "limit" });
  }

  let subcategoryCode = url.searchParams.has("subcategoryCode")
    ? String(url.searchParams.get("subcategoryCode") || "").trim()
    : "";
  if (!subcategoryCode) subcategoryCode = null;

  let active = null;
  if (url.searchParams.has("active")) {
    const value = url.searchParams.get("active");
    if (!["true", "false"].includes(value)) fail(400, "invalid_catalog_item", "active must be true or false.");
    active = value === "true";
  }

  return {
    q,
    sort,
    limit,
    cursor: parseHuntCursor(url.searchParams.get("cursor")),
    subcategoryCode,
    active,
  };
}

async function ownCatalogList(store, params) {
  if (typeof store.listOwnCatalogItems === "function") {
    return store.listOwnCatalogItems(params);
  }
  return listOwnCatalogItemsFromGraph(store, params);
}

function auditChange(audit, store, user, action, entityType, entityId, detail) {
  if (typeof audit === "function") audit(store, { actor: user, action, entityType, entityId, detail });
}

function subcategoryForService(store, service, subcategoryCode) {
  const code = requiredText(subcategoryCode, "subcategoryCode", 120);
  const subcategory = (store.taxonomy?.subcategories || []).find((candidate) => candidate.code === code && candidate.active !== false);
  if (!subcategory) fail(400, "invalid_subcategory_code", "Choose an active taxonomy subcategory.", { field: "subcategoryCode" });
  const category = resolveCategoryCode(store.taxonomy, service.categoryCode);
  if (!category || subcategory.categoryCode !== category.code) {
    fail(400, "invalid_subcategory_code", "That subcategory does not belong to this service category.", {
      field: "subcategoryCode",
    });
  }
  return code;
}

function pricingFields(body, current = {}, minutes = 600) {
  const pricingUnit = body.pricingUnit == null ? (current.pricingUnit || "per_unit") : requiredText(body.pricingUnit, "pricingUnit", 20);
  if (!isPricingUnit(pricingUnit)) {
    fail(400, "invalid_catalog_item", `pricingUnit must be one of ${PRICING_UNITS.join(", ")}.`, { field: "pricingUnit" });
  }
  let packageQty = current.packageQty ?? null;
  if (Object.hasOwn(body, "packageQty")) packageQty = body.packageQty == null ? null : integer(body.packageQty, "packageQty", { min: 2 });
  if (pricingUnit !== "per_package") packageQty = null;
  else if (!Number.isSafeInteger(packageQty) || packageQty < 2) {
    fail(400, "invalid_catalog_item", "packageQty must be at least 2 for per_package pricing.", { field: "packageQty" });
  }

  // A measured unit cannot be priced without knowing what it is measured in,
  // and an unmeasured one has nothing to measure.
  const measured = measurementKindFor(pricingUnit);
  let measureUnit = current.measureUnit ?? null;
  if (Object.hasOwn(body, "measureUnit")) {
    measureUnit = body.measureUnit == null ? null : requiredText(body.measureUnit, "measureUnit", 4);
  }
  if (measured === "area" || measured === "length") {
    if (!isMeasureUnit(measureUnit)) {
      fail(400, "invalid_catalog_item", `measureUnit must be one of ${MEASURE_UNITS.join(", ")} for this pricing unit.`, {
        field: "measureUnit",
      });
    }
  } else {
    measureUnit = null;
  }

  // The smallest size the shop bills for, and the least it will run. Both
  // optional; a listing that needs neither never sees them.
  const milli = (field) => {
    if (!Object.hasOwn(body, field)) return current[field] ?? null;
    return body[field] == null ? null : integer(body[field], field, { min: 1 });
  };
  let minimumWidthMilli = measured === "area" ? milli("minimumWidthMilli") : null;
  let minimumHeightMilli = measured === "area" ? milli("minimumHeightMilli") : null;
  const minimumLengthMilli = measured === "length" ? milli("minimumLengthMilli") : null;
  if ((minimumWidthMilli == null) !== (minimumHeightMilli == null)) {
    fail(400, "invalid_catalog_item", "A smallest billable size needs both a width and a height.", {
      field: "minimumWidthMilli",
    });
  }
  let minimumOrderQuantity = current.minimumOrderQuantity ?? null;
  if (Object.hasOwn(body, "minimumOrderQuantity")) {
    minimumOrderQuantity = body.minimumOrderQuantity == null
      ? null
      : integer(body.minimumOrderQuantity, "minimumOrderQuantity", { min: 1 });
  }
  if (pricingUnit === "whole_job") minimumOrderQuantity = null;
  const turnaroundMode = body.turnaroundMode == null
    ? (current.turnaroundMode || "inherit")
    : requiredText(body.turnaroundMode, "turnaroundMode", 20);
  if (!["inherit", "override"].includes(turnaroundMode)) {
    fail(400, "invalid_catalog_item", "turnaroundMode must be inherit or override.", { field: "turnaroundMode" });
  }
  // A validated choice may represent long legacy exact hours. Do not run its
  // canonical minutes back through the legacy sub-day minute-picker validator.
  const duration = Object.hasOwn(body, "productionTime") ? productionTimeFields(body.productionTime, minutes) : {
    ...productionDuration(body, current, "turnaround", minutes),
    ...productionDuration(body, current, "minimumTurnaround", minutes),
  };
  if (turnaroundMode === "inherit") {
    duration.turnaroundDays = duration.turnaroundMinutes = duration.turnaroundHours = null;
    duration.minimumTurnaroundDays = duration.minimumTurnaroundMinutes = duration.minimumTurnaroundHours = null;
  } else if (duration.turnaroundMinutes == null) {
    fail(400, "invalid_catalog_item", "A production duration is required when overriding production time.", { field: "turnaroundDays" });
  } else if (duration.minimumTurnaroundMinutes != null && duration.minimumTurnaroundMinutes > duration.turnaroundMinutes) {
    fail(400, "invalid_catalog_item", "Minimum production time cannot exceed the maximum.", { field: "minimumTurnaroundDays" });
  }
  return {
    pricingUnit, packageQty, measureUnit,
    minimumWidthMilli, minimumHeightMilli, minimumLengthMilli, minimumOrderQuantity,
    turnaroundMode, ...duration,
  };
}

/**
 * Printer roll width, in whole feet. Only Tarpaulin & Outdoor Banners.
 *
 * Not `minimumWidthMilli` -- that is the smallest size the shop will bill for.
 * This is the machine's maximum. Missing, null, non-integer, or outside 1–20
 * on a tarpaulin listing is `printer_cap_required`. A value on any other
 * family is `printer_cap_not_applicable`.
 */
function printerCapFields(body, current = {}, subcategoryCode) {
  const sent = Object.hasOwn(body, "printerMaxWidthFeet");
  if (subcategoryCode !== TARPAULIN_OUTDOOR_BANNERS) {
    if (sent && body.printerMaxWidthFeet != null) {
      fail(400, "printer_cap_not_applicable", "printerMaxWidthFeet is only for Tarpaulin & Outdoor Banners listings.", {
        field: "printerMaxWidthFeet",
      });
    }
    return { printerMaxWidthFeet: null };
  }
  const raw = sent ? body.printerMaxWidthFeet : current.printerMaxWidthFeet;
  if (raw == null || typeof raw !== "number" || !Number.isSafeInteger(raw) || raw < 1 || raw > 20) {
    fail(400, "printer_cap_required", "Set the shop printer's maximum width in feet (1 through 20).", {
      field: "printerMaxWidthFeet",
    });
  }
  return { printerMaxWidthFeet: raw };
}

function shopPoint(value) {
  if (!value || typeof value !== "object") fail(400, "invalid_catalog_item", "shop must include lat, lng, and label.", { field: "shop" });
  const lat = value.lat;
  const lng = value.lng;
  const label = requiredText(value.label, "shop.label", 240);
  if (typeof lat !== "number" || typeof lng !== "number" || lat < -90 || lat > 90 || lng < -180 || lng > 180) {
    fail(400, "invalid_catalog_item", "shop coordinates must be valid latitude and longitude.", { field: "shop" });
  }
  return { lat, lng, label };
}

/**
 * An add-on that multiplies the price rather than adding to it.
 *
 * Basis points, so a shop's "x2 the price" is 20000 and no float reaches the
 * money. A listing's back-to-back doubles whatever the base is now, which a
 * flat amount cannot do -- it has to be re-entered by hand every time the
 * price moves, and in practice is not.
 *
 * An option multiplies or it adds, never both, and the database enforces the
 * same rule. Refusing here is what turns a contradiction into a sentence the
 * shop can act on rather than a constraint violation.
 */
function multiplierInput(option) {
  if (option.priceMultiplierBps == null) return null;
  const bps = integer(option.priceMultiplierBps, "priceMultiplierBps", { min: 1, max: 1_000_000 });
  if (option.priceModifierMinor) {
    fail(400, "invalid_catalog_options", "An extra either multiplies the price or adds to it, not both. Clear one of them.", {
      field: "priceMultiplierBps",
    });
  }
  return bps;
}

function optionInput(value, service, store) {
  const option = catalogRecord(value, { code: "invalid_catalog_options", field: "option" });
  const label = requiredText(option.label, "label", 100);
  const priceModifierMinor = option.priceModifierMinor == null ? 0 : integer(option.priceModifierMinor, "priceModifierMinor");
  const priceMultiplierBps = multiplierInput(option);
  const sortOrder = integer(option.sortOrder ?? 0, "sortOrder", { min: 0, max: 19 });
  const active = option.active == null ? true : booleanValue(option.active, "active");
  const specBinding = option.specBinding === undefined ? undefined : validateSpecBinding(store, service, option.specBinding);
  return { label, priceModifierMinor, priceMultiplierBps, sortOrder, active, specBinding };
}

/**
 * Volume breaks, replaced as a set.
 *
 * Quantities must be distinct: two rules starting at the same number is not a
 * price, it is a coin toss, and the shop cannot see which one won.
 */
export function replacePriceTiers(store, item, value, now) {
  if (!Array.isArray(value)) fail(400, "invalid_catalog_item", "priceTiers must be a list.", { field: "priceTiers" });
  if (value.length > 8) fail(400, "invalid_catalog_item", "A listing can have at most eight bulk breaks.", { field: "priceTiers" });
  const at = now();
  const seen = new Set();
  const next = value.map((row, index) => {
    const tier = catalogRecord(row, { code: "invalid_catalog_item", field: `priceTiers[${index}]` });
    const minQuantity = integer(tier.minQuantity, `priceTiers[${index}].minQuantity`, { min: 1 });
    if (seen.has(minQuantity)) {
      fail(400, "invalid_catalog_item", "Two bulk breaks cannot start at the same quantity.", {
        field: `priceTiers[${index}].minQuantity`,
      });
    }
    seen.add(minQuantity);
    return {
      id: `${item.id}_tier_${minQuantity}`,
      catalogItemId: item.id,
      minQuantity,
      unitPriceMinor: moneyMinor(tier.unitPriceMinor, `priceTiers[${index}].unitPriceMinor`),
      createdAt: at,
      updatedAt: at,
    };
  });
  store.catalogPriceTiers = (store.catalogPriceTiers || []).filter((row) => row.catalogItemId !== item.id);
  store.catalogPriceTiers.push(...next);
}

/**
 * Speeds, replaced as a set.
 *
 * A speed either states its own price -- hardbound is PHP 250 at five days and
 * PHP 700 at two hours, two prices for the same book -- or adds a flat fee,
 * which is how a rush charge works. Both at once means nothing, so it is
 * refused rather than guessed at.
 */
export function replaceSpeedTiers(store, item, value, now) {
  if (!Array.isArray(value)) fail(400, "invalid_catalog_item", "speedTiers must be a list.", { field: "speedTiers" });
  if (value.length > 6) fail(400, "invalid_catalog_item", "A listing can offer at most six speeds.", { field: "speedTiers" });
  const at = now();
  const next = value.map((row, index) => {
    const tier = catalogRecord(row, { code: "invalid_catalog_item", field: `speedTiers[${index}]` });
    const duration = productionDuration(tier, {}, "turnaround", shopProductionDayMinutes(store, item.supplierId));
    if (duration.turnaroundMinutes == null) fail(400, "invalid_catalog_item", "A speed needs production time.");
    const priceMinor = tier.priceMinor == null ? null : moneyMinor(tier.priceMinor, `speedTiers[${index}].priceMinor`);
    const surchargeMinor = tier.surchargeMinor == null ? null : moneyMinor(tier.surchargeMinor, `speedTiers[${index}].surchargeMinor`);
    if ((priceMinor == null) === (surchargeMinor == null)) {
      fail(400, "invalid_catalog_item", "A speed either has its own price or adds a fee, not both and not neither.", {
        field: `speedTiers[${index}].priceMinor`,
      });
    }
    return {
      id: (store.catalogSpeedTiers || []).some(existing => existing.id === tier.id && existing.catalogItemId === item.id)
        ? tier.id : `${item.id}_speed_${duration.turnaroundDays}_${index}`,
      catalogItemId: item.id,
      label: requiredText(tier.label, `speedTiers[${index}].label`, 80),
      ...duration,
      priceMinor,
      surchargeMinor,
      sortOrder: index,
      createdAt: at,
      updatedAt: at,
    };
  });
  store.catalogSpeedTiers = (store.catalogSpeedTiers || []).filter((row) => row.catalogItemId !== item.id);
  store.catalogSpeedTiers.push(...next);
}

function ensureGroupBounds(store, itemId, extra = 0) {
  const count = (store.catalogOptionGroups || []).filter((group) => group.catalogItemId === itemId).length + extra;
  if (count > 6) fail(400, "invalid_catalog_options", "A listing can have at most six option groups.");
}

function ensureOptionBounds(store, groupId, extra = 0) {
  const count = (store.catalogOptions || []).filter((option) => option.optionGroupId === groupId).length + extra;
  if (count > 20) fail(400, "invalid_catalog_options", "An option group can have at most twenty options.");
}

function itemReferenced(store, itemId) {
  return (store.orderLineItems || []).some((line) => line.sourceCatalogItemId === itemId);
}

// Phone and email live on the account, not the shop record, but the app shows
// them on one details screen, so both reads answer with the joined view.
function privateSupplierProfile(store, profile, owner) {
  const { availability, weekFromDefault, ...visibleProfile } = profile;
  return {
    ...visibleProfile,
    phone: owner?.phone ?? null,
    email: owner?.email ?? null,
    media: (store.supplierShopMedia || []).filter((media) => media.supplierId === profile.userId),
  };
}

function privateService(store, service) {
  return {
    id: service.id,
    supplierId: service.supplierId,
    categoryCode: service.categoryCode,
    state: service.state,
    pricingBasis: service.pricingBasis ?? null,
    referenceRateMinor: service.referenceRateMinor,
    ...productionProjection(service, shopProductionDayMinutes(store, service.supplierId), ["turnaround", "standardTurnaround", "rushTurnaround"]),
    turnaroundHours: service.turnaroundHours,
    standardTurnaroundHours: service.standardTurnaroundHours ?? service.turnaroundHours,
    rushEnabled: Boolean(service.rushEnabled),
    rushTurnaroundHours: service.rushTurnaroundHours ?? null,
    rushPriceMinor: service.rushPriceMinor ?? null,
    version: service.version || 1,
    acceptedFormats: (store.supplierServiceFileFormats || [])
      .filter((record) => record.supplierServiceId === service.id)
      .map((record) => record.formatCode)
      .sort(),
    priceTiers: (store.supplierServicePriceTiers || [])
      .filter((tier) => tier.supplierServiceId === service.id)
      .sort((left, right) => left.sortOrder - right.sortOrder),
    createdAt: service.createdAt,
    updatedAt: service.updatedAt,
  };
}

export function isPublicSupplierCatalogRoute(method, pathname) {
  return method === "GET" && (
    pathname === "/accepted-file-formats"
    || pathname === "/catalog/shops"
    || /^\/catalog\/shops\/[^/]+$/.test(pathname)
    || /^\/catalog\/items\/[^/]+$/.test(pathname)
    || /^\/catalog\/media\/[^/]+$/.test(pathname)
  );
}

function parseFormatFinderQuery(url) {
  if (!url.searchParams.has("q")) return null;
  const raw = String(url.searchParams.get("q") ?? "");
  if (raw.includes("\0")) fail(400, "invalid_file_format", "q cannot contain a NUL character.", { field: "q" });
  const query = raw.trim();
  if (!query) return null;
  if (query.length > FORMAT_QUERY_MAX) {
    fail(400, "invalid_file_format", `q must be ${FORMAT_QUERY_MAX} characters or fewer.`, { field: "q" });
  }
  return query;
}

export async function routeSupplierCatalog(args) {
  const goLive = await routeAddProductsGoLive(args);
  if (goLive) return goLive;
  const addProducts = await routeAddProducts(args);
  if (addProducts) return addProducts;
  const templates = await routeProductTemplates(args);
  if (templates) return templates;
  const hours = await routeShopHours(args);
  if (hours) return hours;
  const review = await routeCatalogReview(args);
  if (review) return review;
  const { req, url, store } = args;
  if (req.method === 'GET' && url.pathname === '/catalog/shops' && url.searchParams.get('view') === 'rider-map') {
    if (!args.user) fail(401, 'unauthorized', 'Sign in to read the rider map.');
    if (args.user.role !== 'rider' || !hasRole(store, args.user.id, 'rider')) fail(403, 'forbidden', 'Select a rider membership.');
    const cursor = parseCursor(url.searchParams.get('cursor'));
    if (cursor && !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(cursor)) fail(400, 'invalid_cursor', 'Invalid shop cursor.');
    const page = await args.readRiderPickupPage(args.user, cursor, args.now());
    return { status: 200, body: { view: 'rider-map', shops: page.shops, nextCursor: page.nextCursor && opaqueCursor(page.nextCursor) } };
  }
  const parts = url.pathname.split("/");
  const listingWrite = req.method !== "GET" && parts[1] === "me" && ["catalog-items", "catalog-option-groups"].includes(parts[2]);
  // Decode exactly as the handlers do, so an encoded ID resolves to the same listing.
  const pathId = listingWrite && parts[3] != null ? pathIdentifier(parts[3]) : parts[3];
  const itemId = parts[2] === "catalog-option-groups"
    ? (store.catalogOptionGroups || []).find(group => group.id === pathId)?.catalogItemId : pathId;
  const before = listingWrite && (store.catalogItems || []).find(item => item.id === itemId);
  const snapshot = before ? listingSnapshot(store, before) : null;
  const priorStatus = before?.reviewStatus || "approved";
  // A listing saved from an Add products table keeps its grid in that save
  // only: refuse grid writes on the shop's own listing before any other check,
  // and compare the grid after the write as the backstop.
  const groupWrite = parts[2] === "catalog-option-groups" || parts[4] === "option-groups";
  const allowFinishing = groupWrite && store.settings?.oneOrderFlow?.enabled === true
    && before && !before.templateData?.addProductsExpress;
  const gridBefore = before && isAddProductsItem(before) ? gridFingerprint(store, before, { allowFinishing }) : null;
  if (gridBefore && before.supplierId === args.user?.id) {
    if (groupWrite) {
      if (!allowFinishing) refuseGridWrite();
      const groupId = parts[2] === "catalog-option-groups" ? pathId : parts[5] && pathIdentifier(parts[5]);
      const group = store.catalogOptionGroups.find(g => g.id === groupId && g.catalogItemId === before.id);
      const body = await args.readBody(req);
      if (groupId ? group?.kind !== 'addon' || groupId === before.templateData.groupId : body?.kind !== 'addon') refuseGridWrite();
      if (parts[2] === "catalog-items" && body?.kind != null && body.kind !== 'addon') refuseGridWrite();
      args = { ...args, readBody: async () => body };
    }
    if (req.method === "PATCH" && parts.length === 4) {
      const body = await args.readBody(req);
      const rest = withoutEchoedGrid(store, before, privateCatalogItem(store, before), body);
      args = { ...args, readBody: async () => rest };
    }
  }
  const catalogRead = req.method === 'GET' && (isPublicSupplierCatalogRoute(req.method, url.pathname) || url.pathname.startsWith('/ops/catalog/') || url.pathname === '/me/catalog-preview');
  const reviewed = catalogRead ? reviewCatalogView(store, args.user, includeReviewData(args.user, url.searchParams)) : store;
  const visible = req.method === 'GET' && url.pathname === '/catalog/shops' ? shopMapCatalogView(reviewed, args.user) : reviewed;
  const response = await routeSupplierCatalogExisting(visible === store ? args : {...args, store: visible});
  const item = snapshot && (store.catalogItems || []).find(row => row.id === itemId);
  if (response?.mutated) assertGridUnchanged(store, item, gridBefore, { allowFinishing });
  // A group version changes even on a cosmetic save. Preserve evidence
  // from the untouched variant before losing it, including on a first draft.
  if (response?.mutated && groupWrite && item) rememberShopBasePrice(store, item, snapshot);
  const pricingChanged = response?.mutated && item && sensitiveSnapshot(snapshot) !== sensitiveSnapshot(listingSnapshot(store, item));
  if (pricingChanged) {
    if (item.templateData?.managed) item.templateData.priceOnly = false;
    startListingReview(store, item, snapshot);
    if (priorStatus !== "pending") catalogReviewNotice(store, item, args, "catalog_review_pending");
    if (response.body?.item) response.body.item = privateCatalogItem(store, item);
    response.body.reviewStatus = item.reviewStatus;
    response.body.reviewReason = item.reviewReason;
  }
  if (response?.mutated && item?.templateData?.mergedInto && item.active !== false) fail(409, "product_merged", "Edit the surviving product instead of its merged history.", { catalogItemId: item.templateData.mergedInto });
  if (response?.mutated && item?.templateData?.managed && (pricingChanged || item.active !== false) && catalogItemBlockers(store, item).includes("template_price_required")) fail(400, "template_price_required", "Every product option must have a positive price.");
  if (response?.mutated && item?.templateData && item.basePriceMinor <= 0 && (item.active !== false || snapshot?.item.basePriceMinor !== item.basePriceMinor)) fail(400, "template_price_required", "Price this product before making it live.");
  if (response?.mutated && item?.templateData?.shopConfirmed === false && item.active !== false) fail(409, "shop_confirmation_required", "Confirm the prepared product first.");
  if (response?.mutated && item) retainApprovedPhotos(store, item);
  return response;
}

async function routeSupplierCatalogExisting({ req, url, store, user, readBody, id, now, audit }) {
  let { pathname } = url;
  const staffRead = req.method === "GET" && /^\/ops\/catalog\/(shops(?:\/[^/]+)?|items\/[^/]+)$/.test(pathname);
  const ownPreview = req.method === "GET" && pathname === "/me/catalog-preview";
  if (staffRead || ownPreview) {
    if (!user) fail(401, "unauthorized", "Sign in to read this catalogue.");
    if (staffRead) {
      if (!identityHasMembership(user, "ops_admin") && !identityHasMembership(user, "super_admin")) {
        fail(403, "forbidden", "An Operations membership is required.");
      }
      pathname = pathname.slice(4);
    } else {
      requireSupplier(user);
      pathname = `/catalog/shops/${encodeURIComponent(user.id)}`;
    }
  }

  if (req.method === "GET" && pathname === "/accepted-file-formats") {
    const formats = publicAcceptedFormats(store);
    const query = parseFormatFinderQuery(url);
    const body = { formats };
    if (query) body.resolution = resolveFormatQuery(query, formats);
    return { status: 200, body };
  }

  if (req.method === "GET" && pathname === "/catalog/shops") {
    const rawCategory = url.searchParams.has("categoryCode") ? String(url.searchParams.get("categoryCode") || "").trim() : null;
    const result = publicSupplierShops(store, {
      categoryCode: rawCategory || undefined,
      includeBoards: url.searchParams.get("includeBoards") === "true",
      cursor: parseCursor(url.searchParams.get("cursor")),
    });
    return {
      status: 200,
      body: {
        shops: result.shops,
        nextCursor: result.nextCursor ? opaqueCursor(result.nextCursor) : null,
      },
    };
  }

  if (req.method === "GET" && /^\/catalog\/shops\/[^/]+$/.test(pathname)) {
    const shop = publicSupplierShop(store, pathIdentifier(pathname.split("/")[3]));
    return shop
      ? { status: 200, body: { shop } }
      : { status: 404, body: { error: "catalog_shop_not_found" } };
  }

  if (req.method === "GET" && /^\/catalog\/items\/[^/]+$/.test(pathname)) {
    const item = (store.catalogItems || []).find((candidate) => candidate.id === pathIdentifier(pathname.split("/")[3]));
    const project = staffRead ? staffPublishedCatalogItem : publicCatalogItem;
    const projected = item ? project(store, item, { selectedOptionIds: selectedOptionIds(url) }) : null;
    return projected
      ? { status: 200, body: { item: projected } }
      : { status: 404, body: { error: "catalog_item_not_found" } };
  }

  if (req.method === "GET" && /^\/catalog\/media\/[^/]+$/.test(pathname)) {
    const file = publicCatalogMediaFile(store, pathIdentifier(pathname.split("/")[3]));
    if (!file) return { status: 404, body: { error: "catalog_media_not_found" } };
    return { status: 200, body: { fileId: file.fileId, purpose: file.purpose, contentType: file.detectedContentType } };
  }

  if (req.method === "GET" && pathname === "/listing-starters") {
    requireSupplier(user);
    const subcategoryCode = url.searchParams.get("subcategoryCode");
    if (!subcategoryCode) fail(400, "invalid_subcategory_code", "Send subcategoryCode to load GRIDGO starters.", { field: "subcategoryCode" });
    const subcategory = (store.taxonomy?.subcategories || []).find(
      (candidate) => candidate.code === subcategoryCode && candidate.active !== false,
    );
    if (!subcategory) fail(400, "invalid_subcategory_code", "Choose an active taxonomy subcategory.", { field: "subcategoryCode" });
    return { status: 200, body: { starters: listingStartersFor(store, subcategoryCode) } };
  }

  if (req.method === "GET" && pathname === "/me/supplier-readiness") {
    requireSupplier(user);
    return { status: 200, body: supplierReadinessDetails(store, user.id, readinessRequestInput(url), now()) };
  }

  if (["GET", "PATCH"].includes(req.method) && pathname === "/me/supplier-profile") {
    requireSupplier(user);
    const profile = (store.supplierProfiles || []).find((candidate) => candidate.userId === user.id);
    if (!profile) fail(404, "supplier_profile_not_found", "Complete supplier enrollment first.");
    const owner = (store.users || []).find((candidate) => candidate.id === user.id);
    if (req.method === "GET") {
      return { status: 200, body: { profile: privateSupplierProfile(store, profile, owner) } };
    }
    const body = catalogRecord(await readBody(req));
    if(profile.homePrinter && ["shop","pickupAvailable"].some(k=>Object.hasOwn(body,k)))fail(409,"home_pin_route_required","Use the home printer pin and pickup controls.");
    assertExpectedVersion(req, body, "supplier_profile_stale", profile.version || 1);
    if (Object.hasOwn(body, "email")) {
      fail(400, "email_not_editable", "Your email comes from your GRIDGO sign-in. Change it there and it will update here.", { field: "email" });
    }
    // Read the number before anything moves so a mistyped phone cannot leave a
    // half-applied edit behind.
    const phone = Object.hasOwn(body, "phone") ? philippineMobileNumber(body.phone) : null;
    if (body.shopName != null) {
      if(missingShopName(body.shopName))fail(400,'invalid_shop_name','Enter your shop name.',{field:'shopName'});
      profile.shopName = requiredText(body.shopName, "shopName", 120);
      if (owner) owner.supplierName = profile.shopName;
    }
    if (body.contactName != null) profile.contactName = requiredText(body.contactName, "contactName", 120);
    if (body.shop != null) profile.shop = shopPoint(body.shop);
    if (body.pickupAvailable != null) profile.pickupAvailable = booleanValue(body.pickupAvailable, "pickupAvailable");
    const at = now();
    bumpVersion(profile, at);
    if (owner) owner.shop = profile.shop;
    if (owner && phone) owner.phone = phone;
    auditChange(audit, store, user, "supplier_profile.update", "supplier_profile", user.id);
    return { status: 200, body: { profile: privateSupplierProfile(store, profile, owner) }, mutated: true };
  }

  if (["GET", "PATCH"].includes(req.method) && pathname === "/me/supplier-payment-terms") {
    requireSupplier(user);
    let terms = (store.supplierPaymentTerms || []).find((candidate) => candidate.supplierId === user.id);
    if (!terms) {
      terms = {
        supplierId: user.id, deliveryDownpaymentRateBps: 0, pickupFullOnlineEnabled: true,
        pickupDownpaymentStoreEnabled: false, pickupDownpaymentRateBps: null, version: 1, updatedAt: now(),
      };
      if (!Array.isArray(store.supplierPaymentTerms)) store.supplierPaymentTerms = [];
      store.supplierPaymentTerms.push(terms);
    }
    if (req.method === "GET") return { status: 200, body: { terms } };
    const body = catalogRecord(await readBody(req));
    assertExpectedVersion(req, body, "supplier_payment_terms_stale", terms.version || 1);
    if (body.deliveryDownpaymentRateBps != null) {
      const rate = integer(body.deliveryDownpaymentRateBps, "deliveryDownpaymentRateBps");
      if (![0, 2500, 5000].includes(rate)) fail(400, "invalid_catalog_item", "Delivery downpayment must be 0, 2500, or 5000 bps.", { field: "deliveryDownpaymentRateBps" });
      terms.deliveryDownpaymentRateBps = rate;
    }
    if (body.pickupFullOnlineEnabled != null) terms.pickupFullOnlineEnabled = booleanValue(body.pickupFullOnlineEnabled, "pickupFullOnlineEnabled");
    if (body.pickupDownpaymentStoreEnabled != null) {
      terms.pickupDownpaymentStoreEnabled = booleanValue(body.pickupDownpaymentStoreEnabled, "pickupDownpaymentStoreEnabled");
    }
    if (Object.hasOwn(body, "pickupDownpaymentRateBps")) {
      terms.pickupDownpaymentRateBps = body.pickupDownpaymentRateBps == null
        ? null
        : integer(body.pickupDownpaymentRateBps, "pickupDownpaymentRateBps");
      if (terms.pickupDownpaymentRateBps != null && ![2500, 5000].includes(terms.pickupDownpaymentRateBps)) {
        fail(400, "invalid_catalog_item", "Pickup store downpayment must be 2500 or 5000 bps.", { field: "pickupDownpaymentRateBps" });
      }
    }
    if (terms.pickupDownpaymentStoreEnabled !== Boolean(terms.pickupDownpaymentRateBps)) {
      fail(400, "invalid_catalog_item", "Pickup store downpayment requires a 25% or 50% rate.");
    }
    bumpVersion(terms, now());
    auditChange(audit, store, user, "supplier_payment_terms.update", "supplier_payment_terms", user.id);
    return { status: 200, body: { terms }, mutated: true };
  }

  if (req.method === "GET" && pathname === "/me/supplier-services") {
    requireSupplier(user);
    return {
      status: 200,
      body: { services: (store.supplierServices || []).filter((service) => service.supplierId === user.id).map((service) => privateService(store, service)) },
    };
  }

  if (req.method === "POST" && pathname === "/me/supplier-services") {
    requireSupplier(user);
    const body = catalogRecord(await readBody(req));
    const category = resolveCategoryCode(store.taxonomy, requiredText(body.categoryCode, "categoryCode", 120));
    if (!category || category.active === false) fail(400, "invalid_category_code", "Choose an active governed category.");
    const at = now();
    const service = {
      id: id("svc"),
      supplierId: user.id,
      categoryCode: String(body.categoryCode).trim(),
      state: "draft",
      pricingBasis: body.pricingBasis ? requiredText(body.pricingBasis, "pricingBasis", 40) : "per_unit",
      referenceRateMinor: body.referenceRateMinor == null ? 0 : moneyMinor(body.referenceRateMinor, "referenceRateMinor"),
      ...productionDuration(body, { turnaroundHours: 24 }, "turnaround", shopProductionDayMinutes(store, user.id)),
      rushEnabled: false,
      version: 1,
      createdAt: at,
      updatedAt: at,
    };
    if (!Array.isArray(store.supplierServices)) store.supplierServices = [];
    if (service.turnaroundMinutes == null) fail(400, "invalid_catalog_item", "A service needs production time.");
    service.standardTurnaroundDays = service.turnaroundDays;
    service.standardTurnaroundMinutes = service.turnaroundMinutes;
    service.standardTurnaroundHours = service.turnaroundHours;
    store.supplierServices.push(service);
    auditChange(audit, store, user, "supplier_service.create", "supplier_service", service.id);
    return { status: 201, body: { service: privateService(store, service) }, mutated: true };
  }

  if (/^\/me\/supplier-services\/[^/]+$/.test(pathname)) {
    const service = ownService(store, user, pathIdentifier(pathname.split("/")[3]));
    if (req.method === "GET") return { status: 200, body: { service: privateService(store, service) } };
    const body = catalogRecord(await readBody(req));
    assertExpectedVersion(req, body, "supplier_service_stale", service.version || 1);
    if (req.method === "DELETE") {
      if ((store.catalogItems || []).some((item) => item.supplierServiceId === service.id)) {
        fail(409, "supplier_service_in_use", "Archive or move listings before deleting this service line.");
      }
      keepStopBeforeShopChange(store, service, now());
      store.supplierServices = store.supplierServices.filter((candidate) => candidate.id !== service.id);
      store.supplierServiceFileFormats = (store.supplierServiceFileFormats || []).filter((record) => record.supplierServiceId !== service.id);
      store.supplierServicePriceTiers = (store.supplierServicePriceTiers || []).filter((tier) => tier.supplierServiceId !== service.id);
      auditChange(audit, store, user, "supplier_service.delete", "supplier_service", service.id);
      return { status: 200, body: { ok: true }, mutated: true };
    }
    if (req.method !== "PATCH") return null;
    if (body.pricingBasis != null) service.pricingBasis = requiredText(body.pricingBasis, "pricingBasis", 40);
    if (body.referenceRateMinor != null) service.referenceRateMinor = moneyMinor(body.referenceRateMinor, "referenceRateMinor");
    if (body.turnaroundMinutes != null || body.turnaroundDays != null || body.turnaroundHours != null) {
      Object.assign(service, productionDuration(body, service, "turnaround", shopProductionDayMinutes(store, user.id)));
      service.standardTurnaroundDays = service.turnaroundDays;
      service.standardTurnaroundMinutes = service.turnaroundMinutes;
      service.standardTurnaroundHours = service.turnaroundHours;
    }
    if (body.rushEnabled != null) {
      service.rushEnabled = booleanValue(body.rushEnabled, "rushEnabled");
      if (!service.rushEnabled) {
        service.rushTurnaroundHours = null;
        service.rushTurnaroundDays = null;
        service.rushTurnaroundMinutes = null;
        service.rushPriceMinor = null;
      }
    }
    if (service.rushEnabled) {
      if (body.rushTurnaroundMinutes != null || body.rushTurnaroundDays != null || body.rushTurnaroundHours != null) Object.assign(service, productionDuration(body, service, "rushTurnaround", shopProductionDayMinutes(store, user.id)));
      if (body.rushPriceMinor != null) service.rushPriceMinor = moneyMinor(body.rushPriceMinor, "rushPriceMinor");
      if (!service.rushTurnaroundHours || service.rushPriceMinor == null) {
        fail(400, "invalid_catalog_item", "Rush turnaround and price are required when rush is enabled.");
      }
    }
    bumpVersion(service, now());
    auditChange(audit, store, user, "supplier_service.update", "supplier_service", service.id);
    return { status: 200, body: { service: privateService(store, service) }, mutated: true };
  }

  if (/^\/me\/supplier-services\/[^/]+\/file-formats$/.test(pathname)) {
    const service = ownService(store, user, pathIdentifier(pathname.split("/")[3]));
    const body = catalogRecord(await readBody(req));
    assertExpectedVersion(req, body, "supplier_service_stale", service.version || 1);
    const codes = activeFormatCodes(store, body.formatCodes);
    store.supplierServiceFileFormats = (store.supplierServiceFileFormats || []).filter((record) => record.supplierServiceId !== service.id);
    store.supplierServiceFileFormats.push(...codes.map((formatCode) => ({ supplierServiceId: service.id, formatCode })));
    bumpVersion(service, now());
    auditChange(audit, store, user, "supplier_service.formats_update", "supplier_service", service.id, { formatCodes: codes });
    return { status: 200, body: { service: privateService(store, service) }, mutated: true };
  }

  if (/^\/me\/supplier-services\/[^/]+\/pricing$/.test(pathname)) {
    const service = ownService(store, user, pathIdentifier(pathname.split("/")[3]));
    if (req.method === "GET") return { status: 200, body: { service: privateService(store, service) } };
    const body = catalogRecord(await readBody(req));
    assertExpectedVersion(req, body, "supplier_service_stale", service.version || 1);
    const tiers = Array.isArray(body.priceTiers) ? body.priceTiers : [];
    store.supplierServicePriceTiers = (store.supplierServicePriceTiers || []).filter((tier) => tier.supplierServiceId !== service.id);
    store.supplierServicePriceTiers.push(...tiers.map((candidate, index) => {
      const tier = catalogRecord(candidate, { field: "priceTiers" });
      return {
        id: id("spt"),
        supplierServiceId: service.id,
        tierCode: requiredText(tier.tierCode, "tierCode", 40),
        colorTier: tier.colorTier ?? null,
        minQuantity: integer(tier.minQuantity ?? 1, "minQuantity", { min: 1 }),
        maxQuantity: tier.maxQuantity == null ? null : integer(tier.maxQuantity, "maxQuantity", { min: 1 }),
        unitPriceMinor: moneyMinor(tier.unitPriceMinor, "unitPriceMinor"),
        sortOrder: integer(tier.sortOrder ?? index, "sortOrder", { min: 0 }),
      };
    }));
    bumpVersion(service, now());
    return { status: 200, body: { service: privateService(store, service) }, mutated: true };
  }

  if (pathname === "/ops/catalog-items" || /^\/ops\/catalog-items\/[^/]+$/.test(pathname)) {
    requireStaff(user);
    if (req.method !== "GET") {
      return {
        status: 405,
        body: { error: "method_not_allowed", message: "This route only reads shop listings." },
      };
    }
    if (pathname === "/ops/catalog-items") {
      const query = parseStaffCatalogQuery(url);
      const listed = await staffCatalogList(store, query);
      const body = {
        items: listed.items.map((item) => staffCatalogListing(store, item)),
        shops: listed.shops,
        total: listed.total,
      };
      if (listed.nextCursor) body.nextCursor = listed.nextCursor;
      return { status: 200, body };
    }
    const item = (store.catalogItems || []).find(
      (candidate) => candidate.id === pathIdentifier(pathname.split("/")[3]),
    );
    if (!item) return { status: 404, body: { error: "catalog_item_not_found" } };
    return { status: 200, body: staffCatalogListing(store, item) };
  }

  if (pathname === '/me/catalog-items/production-time' && req.method === 'POST') {
    requireSupplier(user);
    const body = expandProductionTimeBody(catalogRecord(await readBody(req)), shopProductionDayMinutes(store, user.id));
    const fields = productionTimeFields(body.productionTime, shopProductionDayMinutes(store, user.id));
    const items = (store.catalogItems || []).filter(item => item.supplierId === user.id && !isQuoteListing(item));
    const versions = body.expectedVersions;
    if (!versions || typeof versions !== 'object' || Array.isArray(versions)
      || Object.keys(versions).length !== items.length
      || items.some(item => !Object.hasOwn(versions, item.id) || versions[item.id] !== item.version)) {
      fail(409, 'catalog_items_stale', 'Refresh all your listings before applying production time.');
    }
    const at = now();
    for (const item of items) {
      const previous = productionTimeAudit(item);
      Object.assign(item, fields, { express: false, productionTimeReviewReasons: [] });
      item.readyByClose = null;
      bumpVersion(item, at);
      auditChange(audit, store, user, 'catalog_item.update', 'supplier_catalog_item', item.id,
        { bulk: true, productionTimeConfirmed: true, previous, current: productionTimeAudit(item) });
    }
    return { status: 200, body: { items: items.map(item => privateCatalogItem(store, item)), total: items.length }, mutated: true };
  }

  if (/^\/me\/catalog-items\/[^/]+\/production-time-preview$/.test(pathname) && req.method === 'GET') {
    const item = ownItem(store, user, pathIdentifier(pathname.split('/')[3]));
    const parameters = url.searchParams;
    if ([...parameters.keys()].some(key => !['mode', 'hours', 'minDays', 'maxDays', 'days'].includes(key) || parameters.getAll(key).length !== 1)) {
      fail(400, 'invalid_production_time', 'Send a production-time choice and optional calendar horizon.');
    }
    const choice = Object.fromEntries([...parameters].filter(([key]) => key !== 'days').map(([key, value]) => [key, key === 'mode' ? value : Number(value)]));
    const days = parameters.has('days') ? Number(parameters.get('days')) : 14;
    if (!Number.isSafeInteger(days) || days < 1 || days > 120) fail(400, 'invalid_production_time', 'days must be 1 through 120.');
    return { status: 200, body: previewProductionTime(store, item, choice, { now: now(), days, previewExpress: true }) };
  }

  if (req.method === "GET" && pathname === "/me/catalog-items") {
    requireSupplier(user);
    const listed = await ownCatalogList(store, { supplierId: user.id, ...parseCatalogListQuery(url) });
    const body = {
      items: listed.items.map((item) => privateCatalogItem(store, item)),
      total: listed.total,
    };
    if (listed.nextCursor) body.nextCursor = listed.nextCursor;
    return { status: 200, body };
  }

  if (req.method === "POST" && pathname === "/me/catalog-items") {
    requireSupplier(user);
    const body = expandProductionTimeBody(catalogRecord(await readBody(req)), shopProductionDayMinutes(store, user.id));
    const service = ownService(store, user, requiredText(body.supplierServiceId, "supplierServiceId", 80));
    const starter = body.starterId
      ? (store.listingStarters || []).find((candidate) => candidate.id === body.starterId)
      : null;
    if (body.starterId && !starter) fail(404, "listing_starter_not_found", "That GRIDGO starter no longer exists.");
    const subcategoryCode = subcategoryForService(
      store,
      service,
      body.subcategoryCode || starter?.subcategoryCode,
    );
    if (starter && starter.subcategoryCode !== subcategoryCode) {
      fail(400, "invalid_subcategory_code", "That starter belongs to a different subcategory.");
    }
    const pricing = pricingFields({
      ...body,
      pricingUnit: body.pricingUnit ?? starter?.defaultPricingUnit,
      packageQty: Object.hasOwn(body, "packageQty") ? body.packageQty : starter?.defaultPackageQty,
      turnaroundMode: body.turnaroundMode ?? (starter?.defaultTurnaroundMinutes || starter?.defaultTurnaroundDays || starter?.defaultTurnaroundHours ? "override" : "inherit"),
      turnaroundHours: Object.hasOwn(body, "turnaroundHours") ? body.turnaroundHours : starter?.defaultTurnaroundMinutes != null ? starter.defaultTurnaroundMinutes / 60 : starter?.defaultTurnaroundHours,
      ...(!Object.hasOwn(body, "turnaroundMinutes") && !Object.hasOwn(body, "turnaroundDays") && !Object.hasOwn(body, "turnaroundHours") && starter?.defaultTurnaroundDays != null ? { turnaroundDays: starter.defaultTurnaroundDays } : {}),
    }, {}, shopProductionDayMinutes(store, user.id));
    const at = now();
    const existing = (store.catalogItems || []).filter((item) => item.supplierId === user.id);
    const item = {
      id: id("sci"),
      reviewStatus: "pending",
      reviewReason: null,
      supplierId: user.id,
      supplierServiceId: service.id,
      subcategoryCode,
      name: requiredText(body.name, "name", 120),
      description: optionalText(body.description, "description", 4000),
      basePriceMinor: moneyMinor(body.basePriceMinor ?? 0, "basePriceMinor"),
      ...pricing,
      ...printerCapFields(body, {}, subcategoryCode),
      printLayouts: Object.hasOwn(body, "printLayouts") ? parsePrintLayouts(body.printLayouts, fail) : [],
      express: body.express == null ? false : booleanValue(body.express, "express"),
      fileFormatMode: "inherit",
      active: body.active == null ? true : booleanValue(body.active, "active"),
      sortOrder: integer(body.sortOrder ?? existing.length, "sortOrder", { min: 0 }),
      version: 1,
      createdAt: at,
      updatedAt: at,
    };
    assertExpressPrintLayouts(item.express, item.subcategoryCode, item.printLayouts);
    Object.assign(item, parseColourListing(body, item));
    if (Object.hasOwn(body,'expressPricing')) item.expressPricing=parseExpressPricing(body.expressPricing);
    Object.assign(item, parseSampleListing(body, item, fail));
    if (!Array.isArray(store.catalogItems)) store.catalogItems = [];
    if (!Array.isArray(store.catalogOptionGroups)) store.catalogOptionGroups = [];
    if (!Array.isArray(store.catalogOptions)) store.catalogOptions = [];
    if (!Array.isArray(store.catalogItemFileFormats)) store.catalogItemFileFormats = [];
    if (item.basePriceMinor > 0 && legacySignupCapability(store, item)) item.shopBasePriceSet = true;
    store.catalogItems.push(item);
    catalogReviewNotice(store, item, { id, now }, "catalog_review_pending");
    if (starter) copyStarterIntoItem(store, starter, item, id, at);
    auditChange(audit, store, user, "catalog_item.create", "supplier_catalog_item", item.id, { serviceId: service.id,
      ...(item.sampleAvailable ? { sample: { sampleAvailable: true, samplePriceMinor: item.samplePriceMinor } } : {}) });
    return { status: 201, body: { item: privateCatalogItem(store, item) }, mutated: true };
  }

  if (/^\/me\/catalog-items\/[^/]+$/.test(pathname)) {
    const item = ownItem(store, user, pathIdentifier(pathname.split("/")[3]));
    if (req.method === "GET") {
      const projected = privateCatalogItem(store, item);
      if (!projected?.id) fail(500, "catalog_item_projection_failed", "That listing could not be loaded. Refresh and try again.");
      return { status: 200, body: { item: projected } };
    }
    const parsed = await readBody(req);
    const body = req.method === "DELETE"
      ? (parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {})
      : expandProductionTimeBody(catalogRecord(parsed), shopProductionDayMinutes(store, item.supplierId));
    assertExpectedVersion(req, body, "catalog_item_stale", item.version, url);
    if (req.method === "DELETE") {
      if (itemReferenced(store, item.id)) {
        item.active = false;
        bumpVersion(item, now());
        auditChange(audit, store, user, "catalog_item.delete", "supplier_catalog_item", item.id, { archived: true });
        return { status: 200, body: { item: privateCatalogItem(store, item) }, mutated: true };
      }
      store.catalogItems = store.catalogItems.filter((candidate) => candidate.id !== item.id);
      store.catalogItemPhotos = (store.catalogItemPhotos || []).filter((photo) => photo.catalogItemId !== item.id);
      const groupIds = new Set((store.catalogOptionGroups || []).filter((group) => group.catalogItemId === item.id).map((group) => group.id));
      store.catalogOptionGroups = (store.catalogOptionGroups || []).filter((group) => group.catalogItemId !== item.id);
      store.catalogOptions = (store.catalogOptions || []).filter((option) => !groupIds.has(option.optionGroupId));
      store.catalogItemFileFormats = (store.catalogItemFileFormats || []).filter((format) => format.catalogItemId !== item.id);
      store.catalogPrepSteps = (store.catalogPrepSteps || []).filter((step) => step.catalogItemId !== item.id);
      auditChange(audit, store, user, "catalog_item.delete", "supplier_catalog_item", item.id, { archived: false });
      return { status: 200, body: { ok: true }, mutated: true };
    }
    if (req.method !== "PATCH") return null;
    const productionBefore = productionTimeAudit(item);
    const service = ownService(store, user, item.supplierServiceId);
    const subcategoryCode = body.subcategoryCode == null ? item.subcategoryCode : subcategoryForService(store, service, body.subcategoryCode);
    const writesLayouts = Object.hasOwn(body, "printLayouts");
    const printLayouts = writesLayouts ? parsePrintLayouts(body.printLayouts, fail) : item.printLayouts;
    const expressBefore = item.express === true;
    const express = body.express == null ? expressBefore : booleanValue(body.express, "express");
    if (body.express === true || writesLayouts || subcategoryCode !== item.subcategoryCode) {
      assertExpressPrintLayouts(express, subcategoryCode, printLayouts);
    }
    if (body.name != null) item.name = requiredText(body.name, "name", 120);
    if (body.description != null) item.description = optionalText(body.description, "description", 4000);
    if (body.basePriceMinor != null) {
      const price = moneyMinor(body.basePriceMinor, "basePriceMinor");
      // Editors can echo an untouched signup price with cosmetic changes.
      if (price !== item.basePriceMinor && legacySignupCapability(store, item)) item.shopBasePriceSet = price > 0;
      item.basePriceMinor = price;
    }
    if (body.subcategoryCode != null) item.subcategoryCode = subcategoryCode;
    const turnaround = readyTimeKey(item);
    Object.assign(item, pricingFields(body, item, shopProductionDayMinutes(store, item.supplierId)));
    // A ready time chosen in the ordinary editor ends Same day (until close) on
    // an Add products table, even "2 hours", which stores the same minutes. The
    // shop app sends productionTime only when the shop touches the ready time.
    if (readyTimeKey(item) !== turnaround || sendsReadyTime(body)) item.readyByClose = null;
    Object.assign(item, printerCapFields(body, item, item.subcategoryCode));
    // Which layouts the shop prints, replaced as a set like the tiers below.
    if (writesLayouts) item.printLayouts = printLayouts;
    Object.assign(item, parseColourListing(body, item));
    if (Object.hasOwn(body,'expressPricing')) {
      // A deliberate full catalogue replacement supersedes the grid's
      // carry-forward rates, including a conversion returned for revision.
      item.expressPricing=parseExpressPricing(body.expressPricing, { allowPartialPlanRates: Boolean(item.templateData?.expressAskPrice) });
      if (item.approvedSnapshot) delete item.approvedSnapshot.paperConversions;
    }
    // Tiers are small ordered sets a shop edits as a whole -- add a break,
    // change a price, drop a speed -- so they are replaced wholesale rather
    // than through six more routes each with its own version check.
    if (Object.hasOwn(body, "priceTiers")) replacePriceTiers(store, item, body.priceTiers, now);
    if (Object.hasOwn(body, "speedTiers")) replaceSpeedTiers(store, item, body.speedTiers, now);
    if (body.active != null) {
      const nextActive = booleanValue(body.active, "active");
      if (nextActive && item.suspendReason) {
        fail(409, "listing_suspended", "GRIDGO took this listing down. It stays off the board until a Super Admin restores it.", {
          reason: item.suspendReason,
        });
      }
      item.active = nextActive;
    }
    if (body.sortOrder != null) item.sortOrder = integer(body.sortOrder, "sortOrder", { min: 0 });
    // Express applies at once, like turnaround: it is the shop's own promise
    // about time, not what the client buys or pays (docs/EXPRESS_API.md).
    if (body.express != null) item.express = express;
    // A sample offer applies at once, like Express; it never reopens review and
    // never changes a batch price already held for a client (docs/SAMPLE_FIRST_API.md).
    const sampleBefore = { sampleAvailable: item.sampleAvailable === true, samplePriceMinor: item.samplePriceMinor ?? null };
    Object.assign(item, parseSampleListing(body, item, fail));
    const sampleAfter = { sampleAvailable: item.sampleAvailable === true, samplePriceMinor: item.samplePriceMinor ?? null };
    const productionTimeConfirmed = clearProductionTimeReview(store, item, body);
    bumpVersion(item, now());
    auditChange(audit, store, user, "catalog_item.update", "supplier_catalog_item", item.id,
      { ...(productionTimeConfirmed ? { productionTimeConfirmed: true } : {}),
        ...((item.express === true) !== expressBefore ? { express: item.express === true } : {}),
        ...(JSON.stringify(sampleBefore) !== JSON.stringify(sampleAfter) ? { sample: { previous: sampleBefore, current: sampleAfter } } : {}),
        ...(JSON.stringify(productionBefore) !== JSON.stringify(productionTimeAudit(item))
          ? { previous: productionBefore, current: productionTimeAudit(item) } : {}) });
    return { status: 200, body: { item: privateCatalogItem(store, item) }, mutated: true };
  }

  if (/^\/me\/catalog-items\/[^/]+\/file-formats$/.test(pathname)) {
    const item = ownItem(store, user, pathIdentifier(pathname.split("/")[3]));
    const body = catalogRecord(await readBody(req));
    assertExpectedVersion(req, body, "catalog_item_stale", item.version, url);
    const mode = requiredText(body.mode || body.fileFormatMode, "mode", 20);
    if (!["inherit", "override"].includes(mode)) fail(400, "invalid_catalog_item", "mode must be inherit or override.", { field: "mode" });
    const codes = mode === "override" ? activeFormatCodes(store, body.formatCodes) : [];
    if (mode === "override" && codes.length === 0) fail(400, "invalid_file_format", "Override mode requires at least one active format.");
    item.fileFormatMode = mode;
    store.catalogItemFileFormats = (store.catalogItemFileFormats || []).filter((format) => format.catalogItemId !== item.id);
    store.catalogItemFileFormats.push(...codes.map((formatCode) => ({ catalogItemId: item.id, formatCode })));
    bumpVersion(item, now());
    auditChange(audit, store, user, "catalog_item.formats_update", "supplier_catalog_item", item.id, { mode, formatCodes: codes });
    return { status: 200, body: { item: privateCatalogItem(store, item) }, mutated: true };
  }

  if (/^\/me\/catalog-items\/[^/]+\/photos\/reorder$/.test(pathname)) {
    const item = ownItem(store, user, pathIdentifier(pathname.split("/")[3]));
    const body = catalogRecord(await readBody(req));
    assertExpectedVersion(req, body, "catalog_item_stale", item.version, url);
    const fileIds = Array.isArray(body.fileIds) ? body.fileIds.map(String) : null;
    if (!fileIds) fail(400, "invalid_catalog_item", "fileIds must list the samples that stay on this listing.", { field: "fileIds" });
    const current = (store.catalogItemPhotos || []).filter((photo) => photo.catalogItemId === item.id);
    if (new Set(fileIds).size !== fileIds.length || fileIds.some((fileId) => !current.some((photo) => photo.fileId === fileId))) {
      fail(409, "catalog_item_stale", "The photo set changed. Refresh it before reordering.");
    }
    const dropped = current.filter((photo) => !fileIds.includes(photo.fileId));
    for (const photo of dropped) {
      const file = (store.files || []).find((candidate) => candidate.fileId === photo.fileId);
      if (file) {
        file.references = (file.references || []).filter(
          (reference) => !(reference.type === "supplier_catalog_item" && reference.id === item.id),
        );
      }
    }
    store.catalogItemPhotos = (store.catalogItemPhotos || []).filter(
      (photo) => photo.catalogItemId !== item.id || fileIds.includes(photo.fileId),
    );
    for (const [sortOrder, fileId] of fileIds.entries()) {
      const photo = current.find((candidate) => candidate.fileId === fileId);
      photo.sortOrder = sortOrder;
    }
    bumpVersion(item, now());
    auditChange(audit, store, user, "catalog_item.photos_reorder", "supplier_catalog_item", item.id);
    return { status: 200, body: { item: privateCatalogItem(store, item) }, mutated: true };
  }

  if (/^\/me\/catalog-items\/[^/]+\/prep-steps\/reorder$/.test(pathname)) {
    const item = ownItem(store, user, pathIdentifier(pathname.split("/")[3]));
    const body = catalogRecord(await readBody(req));
    assertExpectedVersion(req, body, "catalog_item_stale", item.version, url);
    const stepIds = Array.isArray(body.stepIds) ? body.stepIds.map(String) : null;
    if (!stepIds) fail(400, "invalid_catalog_item", "stepIds must list every current prep step.", { field: "stepIds" });
    const current = (store.catalogPrepSteps || []).filter((step) => step.catalogItemId === item.id);
    if (stepIds.length !== current.length || new Set(stepIds).size !== stepIds.length
        || current.some((step) => !stepIds.includes(step.id))) {
      fail(409, "catalog_item_stale", "The prep-step set changed. Refresh it before reordering.");
    }
    for (const [sortOrder, stepId] of stepIds.entries()) {
      current.find((step) => step.id === stepId).sortOrder = sortOrder;
    }
    bumpVersion(item, now());
    auditChange(audit, store, user, "catalog_item.prep_steps_reorder", "supplier_catalog_item", item.id);
    return { status: 200, body: { item: privateCatalogItem(store, item) }, mutated: true };
  }

  if (/^\/me\/catalog-items\/[^/]+\/prep-steps(?:\/[^/]+)?$/.test(pathname)) {
    const parts = pathname.split("/");
    const item = ownItem(store, user, pathIdentifier(parts[3]));
    const stepId = parts[5] ? pathIdentifier(parts[5]) : null;
    if (req.method === "GET" && !stepId) {
      return { status: 200, body: { prepSteps: prepStepsForItem(store, item.id), itemVersion: item.version } };
    }
    const parsedStep = await readBody(req);
    const body = req.method === "DELETE"
      ? (parsedStep && typeof parsedStep === "object" && !Array.isArray(parsedStep) ? parsedStep : {})
      : catalogRecord(parsedStep);
    assertExpectedVersion(req, body, "catalog_item_stale", item.version, url);
    if (!Array.isArray(store.catalogPrepSteps)) store.catalogPrepSteps = [];
    if (req.method === "POST" && !stepId) {
      const existing = store.catalogPrepSteps.filter((step) => step.catalogItemId === item.id);
      if (existing.length >= 8) fail(400, "invalid_catalog_item", "A listing can have at most eight prep steps.");
      const at = now();
      const step = {
        id: id("cps"),
        catalogItemId: item.id,
        title: requiredText(body.title, "title", 80),
        body: optionalText(body.body, "body", 1000),
        sortOrder: integer(body.sortOrder ?? existing.length, "sortOrder", { min: 0, max: 7 }),
        createdAt: at,
        updatedAt: at,
      };
      if (existing.some((candidate) => candidate.sortOrder === step.sortOrder)) {
        fail(409, "catalog_prep_step_exists", "That prep-step sort position is already used.");
      }
      store.catalogPrepSteps.push(step);
      bumpVersion(item, at);
      auditChange(audit, store, user, "catalog_prep_step.create", "supplier_catalog_prep_step", step.id);
      return { status: 201, body: { prepStep: prepStepsForItem(store, item.id).find((candidate) => candidate.id === step.id), itemVersion: item.version }, mutated: true };
    }
    const step = store.catalogPrepSteps.find((candidate) => candidate.id === stepId && candidate.catalogItemId === item.id);
    if (!step) fail(404, "catalog_prep_step_not_found", "That prep step no longer exists.");
    if (req.method === "DELETE") {
      store.catalogPrepSteps = store.catalogPrepSteps.filter((candidate) => candidate.id !== step.id);
      bumpVersion(item, now());
      auditChange(audit, store, user, "catalog_prep_step.delete", "supplier_catalog_prep_step", step.id);
      return { status: 200, body: { itemVersion: item.version }, mutated: true };
    }
    if (req.method !== "PATCH") return null;
    if (body.title != null) step.title = requiredText(body.title, "title", 80);
    if (body.body != null) step.body = optionalText(body.body, "body", 1000);
    if (body.sortOrder != null) {
      const sortOrder = integer(body.sortOrder, "sortOrder", { min: 0, max: 7 });
      if (store.catalogPrepSteps.some((candidate) => candidate.catalogItemId === item.id && candidate.id !== step.id && candidate.sortOrder === sortOrder)) {
        fail(409, "catalog_prep_step_exists", "That prep-step sort position is already used.");
      }
      step.sortOrder = sortOrder;
    }
    step.updatedAt = now();
    bumpVersion(item, step.updatedAt);
    auditChange(audit, store, user, "catalog_prep_step.update", "supplier_catalog_prep_step", step.id);
    return { status: 200, body: { prepStep: prepStepsForItem(store, item.id).find((candidate) => candidate.id === step.id), itemVersion: item.version }, mutated: true };
  }

  if (/^\/me\/catalog-items\/[^/]+\/option-groups(?:\/[^/]+)?$/.test(pathname)) {
    const parts = pathname.split("/");
    const item = ownItem(store, user, pathIdentifier(parts[3]));
    const groupId = parts[5] ? pathIdentifier(parts[5]) : null;
    const service = ownService(store, user, item.supplierServiceId);
    if (req.method === "POST" && !groupId) {
      const body = catalogRecord(await readBody(req));
      assertExpectedVersion(req, body, "catalog_item_stale", item.version, url);
      ensureGroupBounds(store, item.id, 1);
      const name = requiredText(body.name, "name", 80);
      const kind = body.kind == null ? "spec" : requiredText(body.kind, "kind", 10);
      if (!["spec", "addon"].includes(kind)) fail(400, "invalid_catalog_options", "kind must be spec or addon.", { field: "kind" });
      const required = kind === "addon" ? false : (body.required == null ? true : booleanValue(body.required, "required"));
      if (kind === "addon" && required) fail(400, "invalid_catalog_options", "Add-on groups are optional.");
      const sortOrder = integer(body.sortOrder ?? (store.catalogOptionGroups || []).filter((group) => group.catalogItemId === item.id).length, "sortOrder", { min: 0, max: 5 });
      if ((store.catalogOptionGroups || []).some((group) => group.catalogItemId === item.id && group.sortOrder === sortOrder)) {
        fail(409, "catalog_group_exists", "That option-group sort position is already used.");
      }
      if ((store.catalogOptionGroups || []).some((group) => group.catalogItemId === item.id && group.name.toLowerCase() === name.toLowerCase())) {
        fail(409, "catalog_group_exists", "That option-group name is already used.");
      }
      const optionValues = Array.isArray(body.options) ? body.options : [];
      if (optionValues.length > 20) fail(400, "invalid_catalog_options", "An option group can have at most twenty options.");
      const at = now();
      const group = {
        id: id("cog"), catalogItemId: item.id, name, kind,
        helpText: body.helpText == null ? null : optionalText(body.helpText, "helpText", 240) || null,
        required, selectionMode: "single", sortOrder, version: 1, createdAt: at, updatedAt: at,
      };
      const labels = new Set();
      const positions = new Set();
      const options = optionValues.map((value) => {
        const option = optionInput(value, service, store);
        if (labels.has(option.label.toLowerCase()) || positions.has(option.sortOrder)) {
          fail(400, "invalid_catalog_options", "Option labels and sort orders must be unique within a group.");
        }
        labels.add(option.label.toLowerCase());
        positions.add(option.sortOrder);
        return { id: id("cop"), optionGroupId: group.id, ...option, specBinding: option.specBinding ?? null, createdAt: at, updatedAt: at };
      });
      store.catalogOptionGroups.push(group);
      store.catalogOptions.push(...options);
      bumpVersion(item, at);
      auditChange(audit, store, user, "catalog_group.create", "supplier_catalog_option_group", group.id);
      return { status: 201, body: { group: catalogGroupsForItem(store, item.id).find((candidate) => candidate.id === group.id), itemVersion: item.version }, mutated: true };
    }
    const group = (store.catalogOptionGroups || []).find((candidate) => candidate.id === groupId && candidate.catalogItemId === item.id);
    if (!group) fail(404, "catalog_group_not_found", "That option group no longer exists.");
    const parsedGroup = await readBody(req);
    const body = req.method === "DELETE"
      ? (parsedGroup && typeof parsedGroup === "object" && !Array.isArray(parsedGroup) ? parsedGroup : {})
      : catalogRecord(parsedGroup);
    assertExpectedVersion(req, body, "catalog_group_stale", group.version, url);
    if (req.method === "DELETE") {
      store.catalogOptionGroups = store.catalogOptionGroups.filter((candidate) => candidate.id !== group.id);
      store.catalogOptions = (store.catalogOptions || []).filter((option) => option.optionGroupId !== group.id);
      bumpVersion(item, now());
      auditChange(audit, store, user, "catalog_group.delete", "supplier_catalog_option_group", group.id);
      return { status: 200, body: { itemVersion: item.version }, mutated: true };
    }
    if (req.method !== "PATCH") return null;
    if (body.name != null) {
      const name = requiredText(body.name, "name", 80);
      if ((store.catalogOptionGroups || []).some((candidate) => candidate.catalogItemId === item.id && candidate.id !== group.id && candidate.name.toLowerCase() === name.toLowerCase())) {
        fail(409, "catalog_group_exists", "That option-group name is already used.");
      }
      group.name = name;
    }
    if (body.kind != null) {
      const kind = requiredText(body.kind, "kind", 10);
      if (!["spec", "addon"].includes(kind)) fail(400, "invalid_catalog_options", "kind must be spec or addon.", { field: "kind" });
      group.kind = kind;
      if (kind === "addon") group.required = false;
    }
    if (body.required != null) {
      group.required = booleanValue(body.required, "required");
      if (group.kind === "addon" && group.required) fail(400, "invalid_catalog_options", "Add-on groups are optional.");
    }
    if (body.helpText !== undefined) group.helpText = body.helpText == null ? null : optionalText(body.helpText, "helpText", 240) || null;
    if (body.sortOrder != null) {
      const sortOrder = integer(body.sortOrder, "sortOrder", { min: 0, max: 5 });
      if ((store.catalogOptionGroups || []).some((candidate) => candidate.catalogItemId === item.id && candidate.id !== group.id && candidate.sortOrder === sortOrder)) {
        fail(409, "catalog_group_exists", "That option-group sort position is already used.");
      }
      group.sortOrder = sortOrder;
    }
    const at = now();
    bumpVersion(group, at);
    bumpVersion(item, at);
    auditChange(audit, store, user, "catalog_group.update", "supplier_catalog_option_group", group.id);
    return { status: 200, body: { group: catalogGroupsForItem(store, item.id).find((candidate) => candidate.id === group.id), itemVersion: item.version }, mutated: true };
  }

  if (/^\/me\/catalog-option-groups\/[^/]+\/options(?:\/[^/]+)?$/.test(pathname)) {
    const parts = pathname.split("/");
    const group = ownGroup(store, user, pathIdentifier(parts[3]));
    const item = ownItem(store, user, group.catalogItemId);
    const service = ownService(store, user, item.supplierServiceId);
    const optionId = parts[5] ? pathIdentifier(parts[5]) : null;
    const parsedOption = await readBody(req);
    const body = req.method === "DELETE"
      ? (parsedOption && typeof parsedOption === "object" && !Array.isArray(parsedOption) ? parsedOption : {})
      : catalogRecord(parsedOption);
    assertExpectedVersion(req, body, "catalog_group_stale", group.version, url);
    if (req.method === "POST" && !optionId) {
      ensureOptionBounds(store, group.id, 1);
      const option = optionInput(body, service, store);
      if ((store.catalogOptions || []).some((candidate) => candidate.optionGroupId === group.id && candidate.sortOrder === option.sortOrder)) {
        fail(409, "catalog_option_exists", "That option sort position is already used.");
      }
      if ((store.catalogOptions || []).some((candidate) => candidate.optionGroupId === group.id && candidate.label.toLowerCase() === option.label.toLowerCase())) {
        fail(409, "catalog_option_exists", "That option label is already used.");
      }
      const at = now();
      const record = { id: id("cop"), optionGroupId: group.id, ...option, specBinding: option.specBinding ?? null, createdAt: at, updatedAt: at };
      store.catalogOptions.push(record);
      bumpVersion(group, at);
      bumpVersion(item, at);
      auditChange(audit, store, user, "catalog_option.create", "supplier_catalog_option", record.id);
      return { status: 201, body: { option: record, itemVersion: item.version, groupVersion: group.version }, mutated: true };
    }
    const option = (store.catalogOptions || []).find((candidate) => candidate.id === optionId && candidate.optionGroupId === group.id);
    if (!option) fail(404, "catalog_option_not_found", "That catalog option no longer exists.");
    if (req.method === "DELETE") {
      store.catalogOptions = store.catalogOptions.filter((candidate) => candidate.id !== option.id);
    } else if (req.method === "PATCH") {
      if (body.label != null) {
        const label = requiredText(body.label, "label", 100);
        if ((store.catalogOptions || []).some((candidate) => candidate.optionGroupId === group.id && candidate.id !== option.id && candidate.label.toLowerCase() === label.toLowerCase())) {
          fail(409, "catalog_option_exists", "That option label is already used.");
        }
        option.label = label;
      }
      if (body.priceModifierMinor != null) option.priceModifierMinor = integer(body.priceModifierMinor, "priceModifierMinor");
      if (body.priceMultiplierBps !== undefined) {
        // Judged against what the option will hold after this request, not
        // what it held before: a shop switching an add-on from a flat amount
        // to a multiplier sends both fields in one save.
        option.priceMultiplierBps = multiplierInput({
          priceMultiplierBps: body.priceMultiplierBps,
          priceModifierMinor: option.priceModifierMinor,
        });
        if (option.priceMultiplierBps != null) option.priceModifierMinor = 0;
      }
      if (body.specBinding !== undefined) option.specBinding = validateSpecBinding(store, service, body.specBinding);
      if (body.active != null) option.active = booleanValue(body.active, "active");
      if (body.sortOrder != null) {
        const sortOrder = integer(body.sortOrder, "sortOrder", { min: 0, max: 19 });
        if ((store.catalogOptions || []).some((candidate) => candidate.optionGroupId === group.id && candidate.id !== option.id && candidate.sortOrder === sortOrder)) {
          fail(409, "catalog_option_exists", "That option sort position is already used.");
        }
        option.sortOrder = sortOrder;
      }
      option.updatedAt = now();
    } else {
      return null;
    }
    const at = now();
    bumpVersion(group, at);
    bumpVersion(item, at);
    auditChange(audit, store, user, `catalog_option.${req.method === "DELETE" ? "delete" : "update"}`, "supplier_catalog_option", option.id);
    return { status: 200, body: { itemVersion: item.version, groupVersion: group.version, ...(req.method === "PATCH" ? { option } : {}) }, mutated: true };
  }

  // One listing, not the whole service line. Only a Super Admin may take it
  // down or clear the take-down. `suspendReason` is the staff take-down; the shop's
  // own `active` switch is turned off with it so clients lose the listing,
  // and the shop cannot turn that switch back on while the reason is set.
  if (req.method === "POST" && /^\/catalog-items\/[^/]+\/(suspend|restore)$/.test(pathname)) {
    if (!user) {
      return {
        status: 401,
        body: {
          error: "unauthorized",
          message: "Sign in to GRIDGO, then retry this request with the new access token.",
        },
      };
    }
    if (!identityHasMembership(user, "super_admin")) {
      fail(403, "forbidden", "Only a Super Admin can take a listing down or restore it.");
    }
    const action = pathname.split("/").pop();
    const item = (store.catalogItems || []).find((candidate) => candidate.id === pathIdentifier(pathname.split("/")[2]));
    if (!item) fail(404, "catalog_item_not_found", "That catalog item no longer exists.");
    if (action === "suspend") {
      if (item.suspendReason) fail(409, "listing_suspended", "That listing is already taken down.");
      const body = catalogRecord(await readBody(req));
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      if (!reason) {
        fail(400, "reason_required", "Enter a reason. The shop sees it, and GRIDGO stores it on the listing.");
      }
      if (reason.length > 2000) fail(400, "reason_too_long", "The reason must be at most 2,000 characters.");
      item.active = false;
      item.suspendReason = reason;
      item.suspendedAt = now();
      item.suspendedBy = user.id;
      bumpVersion(item, now());
      notifyListingStanding(store, item, reason, id, now());
      auditChange(audit, store, user, "catalog_item.suspend", "supplier_catalog_item", item.id, { reason });
      return { status: 200, body: { item: privateCatalogItem(store, item) }, mutated: true };
    }
    if (!item.suspendReason) {
      fail(409, "listing_not_suspended", "That listing is not suspended.");
    }
    item.active = false;
    delete item.suspendReason;
    delete item.suspendedAt;
    delete item.suspendedBy;
    bumpVersion(item, now());
    notifyListingStanding(store, item, null, id, now());
    auditChange(audit, store, user, "catalog_item.restore", "supplier_catalog_item", item.id);
    return { status: 200, body: { item: privateCatalogItem(store, item) }, mutated: true };
  }

  return null;
}
