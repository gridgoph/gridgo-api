import { paperTrial, paperHidden, scannerWidthsMm } from './paper-eligibility.js';
import { shopVisibleTo } from './shop-map-visibility.js';
import { isActualSizeLayout, isPrintLayout } from './print-layout.js';
import { canPrintPaperOrder, scanPaperQuote } from './paper-express.js';
import { requestShopFailureRefund } from './shop-failure-refund.js';
/**
 * Scan and Copy (paper-original print orders, tracker item 66.0).
 *
 * A client with only a physical paper original books and pays online in GRIDGO,
 * drops the paper original at an eligible partner shop using a 4-digit drop-off
 * code, the shop scans and prints it to scale, and the original is tracked
 * through drop-off, optional counter correction with client approval, ready,
 * mandatory Original Returned handover (or same-package delivery), 3-day
 * no-drop-off auto-cancel with full refund, 30-day unclaimed original reminders,
 * and scan deletion when the order closes.
 *
 * Rules:
 * - Gated behind `settings.scanAndCopy.enabled` (default off).
 * - Never Express (uses GRIDGO's usual fee schedule, never v3 Express fee, never
 *   the 60-second Express acceptance timer).
 * - Online payment upfront required (never cash on delivery/pickup).
 * - Money is integer PHP centavos checked within JavaScript safe-integer range.
 * - Not in this version: condition photo, saving the scan to My files.
 */
import crypto from 'node:crypto';
import { appendAudit } from './audit.js';
import { approvedCatalogView } from './catalog-review-state.js';
import { expressPricingOf } from './add-products-express.js';
import { completeHandover } from './hub-handover.js';
import { notifyAdmins } from './domain-events.js';
import { copyCustodyOwnerIds, hasRole, privilegedAdminMemberships, queueInvalidate, queueOrderInvalidate } from './notifications.js';
import {
  distanceMetersBetween,
  distanceZoneForDistance,
  deliveryFeeForDistance,
  snapshotPayoutPlan,
} from './operational-model.js';
import { operatingClockSnapshot } from './operating-hours.js';
import { assertPaymentProofUnused } from './payment-proof-use.js';
import { CURRENT_PAYOUT_PLAN_VERSION } from './payout-plan.js';
import { officerSnapshot } from './client-applications.js';
import { approvedOrganization } from './organization-money.js';
import {
  ACTIVE_REFUND_STATUSES,
  assertRefundWorkAllowed,
  collectedRefundComponents,
  collectionOnOrder,
  noCashVoucherRemedy,
  productionStarted,
  refundSettlementFor,
  sumMinor,
} from './refund-policy.js';
import { changeDestination } from './refunds.js';
import { notifyRefund } from './refund-notifications.js';
import { isReviewData, markReviewPayment, sameReviewData } from './review-data.js';
import {
  adminAllowsSubcategory,
  copyCustodyWarning,
  MAX_SCAN_FEE_MINOR,
  minimumScanFeeMinorOf,
  publicScanCopyFor,
  scanCopyEnabled,
  scanCopySettings,
} from './scan-copy-settings.js';
import { feeSchedule, serviceFeeMoney } from './service-fee.js';
import { applyStagePriceAdjustment } from './shop-move-pricing.js';
import { publicShopRating, shopJobsAhead } from './shop-rating.js';
import { actorUserId, isShopStaff } from './shop-team.js';
import { staffPageBody } from './staff-list-pages.js';
import { assertExpectedVersion, catalogItemBlockers } from './supplier-catalog.js';
import { supplierMatchBlockersFor } from './supplier-eligibility.js';
import { supplierCanWork, supplierVerified } from './supplier-verification.js';
import { liveCategoryCode } from './add-products.js';

export const ORIGINAL_SIZES = Object.freeze({
  a4: Object.freeze({ code: 'a4', label: 'A4', widthMm: 210, productType: 'documents', defaultPaper: 'a4', subcategoryCode: 'document_printing' }),
  a3: Object.freeze({ code: 'a3', label: 'A3', widthMm: 297, productType: 'documents', defaultPaper: 'a3', subcategoryCode: 'document_printing' }),
  a1: Object.freeze({ code: 'a1', label: 'A1', widthMm: 594, productType: 'plans', defaultPaper: 'a1', subcategoryCode: 'blueprint_cad_plotting' }),
  '20x30': Object.freeze({ code: '20x30', label: '20 × 30 in', widthMm: 508, productType: 'plans', defaultPaper: '20x30', subcategoryCode: 'blueprint_cad_plotting' }),
  '24x36': Object.freeze({ code: '24x36', label: '24 × 36 in', widthMm: 610, productType: 'plans', defaultPaper: '24x36', subcategoryCode: 'blueprint_cad_plotting' }),
  other: Object.freeze({ code: 'other', label: 'Other', widthMm: null, productType: 'documents', defaultPaper: 'a4', subcategoryCode: 'document_printing' }),
});

const trialSizes = { ...ORIGINAL_SIZES };
for (const code of ['a2','a0','30x40','36x42']) {
  trialSizes[code] = { code, label: code.startsWith('a') ? code.toUpperCase() : code.replace('x',' × ') + ' in',
    widthMm: scannerWidthsMm[code], productType: 'plans', defaultPaper: code, subcategoryCode: 'blueprint_cad_plotting' };
}
export const ORIGINAL_SIZE_CODES = Object.freeze(Object.keys(ORIGINAL_SIZES));
export const MIN_SCAN_WIDTH_MM = 100;
export const MAX_SCAN_WIDTH_MM = 2000;
export const MAX_SHEETS = 5000;
export const MAX_COPIES = 5000;
export const DROP_OFF_EXPIRY_DAYS = 3;
export const UNCLAIMED_KEEP_DAYS = 30;
const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;
const CODE_MAX_ATTEMPTS = 5;
const CODE_LOCK_MS = 15 * MINUTE_MS;

const WIDTH_PRESETS = Object.freeze({
  a4: 210,
  a3: 297,
  '20in': 508,
  '20x30': 508,
  a1: 594,
  '24in': 610,
  '24x36': 610,
  '36in': 914,
  a0: 841,
  '44in': 1118,
});

const ALLOWED_DOCUMENT_PAPERS = new Set(['a4', 'short', 'long', 'a3']);
const ALLOWED_PLAN_PAPERS = new Set(['20x30', '24x36', '30x40', 'a2', 'a1', 'a0', '36x42']);
const ALLOWED_PLAN_TYPES = new Set(['whiteprint', 'blue_ink', 'blue_paper']);

function fail(status, code, message = code, details = undefined) {
  throw Object.assign(new Error(message), { status, code, ...(details ? { details } : {}) });
}

const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
const isOps = (user) => ['ops_admin', 'super_admin'].includes(user?.role);

function safeInt(value, min, max, code, message = code) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(400, code, message);
  return value;
}

function safeBigIntToMinor(value, code = 'invalid_money') {
  if (value < 0n || value > BigInt(Number.MAX_SAFE_INTEGER)) fail(400, code, 'Amount exceeds safe integer range.');
  return Number(value);
}

function parseText(value, max, code, { required = true } = {}) {
  if (value == null || value === '') {
    if (required) fail(400, code);
    return '';
  }
  if (typeof value !== 'string' || value.trim().length > max) fail(400, code);
  const trimmed = value.trim();
  if (required && !trimmed) fail(400, code);
  return trimmed;
}

function parsePoint(point, code = 'invalid_location', { required = true, requireLabel = false } = {}) {
  if (point == null) {
    if (required) fail(400, code);
    return null;
  }
  if (!isObject(point) || !Number.isFinite(point.lat) || !Number.isFinite(point.lng)
    || Math.abs(point.lat) > 90 || Math.abs(point.lng) > 180) {
    fail(400, code);
  }
  const label = typeof point.label === 'string' ? point.label.trim().slice(0, 500) : '';
  if (requireLabel && !label) fail(400, code, 'Location label is required.');
  return { lat: point.lat, lng: point.lng, ...(label ? { label } : {}) };
}

function parseScheduledDate(value, at) {
  if (value == null || value === '') return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail(400, 'invalid_scheduled_date');
  const iso = `${value}T00:00:00.000Z`;
  if (!Number.isFinite(Date.parse(iso)) || new Date(iso).toISOString() !== iso) fail(400, 'invalid_scheduled_date');
  const todayManila = new Date(Date.parse(at) + 8 * 3600_000).toISOString().slice(0, 10);
  if (value < todayManila) fail(400, 'invalid_scheduled_date', 'Choose today or a future date.');
  return value;
}

export function normalizeMaxScanWidthMm(body) {
  if (body.maxScanWidthMm != null) {
    return safeInt(body.maxScanWidthMm, MIN_SCAN_WIDTH_MM, MAX_SCAN_WIDTH_MM, 'invalid_max_scan_width',
      `maxScanWidthMm must be an integer from ${MIN_SCAN_WIDTH_MM} to ${MAX_SCAN_WIDTH_MM}.`);
  }
  if (typeof body.maxScanWidth === 'string' && Object.hasOwn(WIDTH_PRESETS, body.maxScanWidth.toLowerCase())) {
    return WIDTH_PRESETS[body.maxScanWidth.toLowerCase()];
  }
  if (typeof body.maxScanWidthInches === 'number' && Number.isFinite(body.maxScanWidthInches) && body.maxScanWidthInches > 0) {
    const mm = Math.round(body.maxScanWidthInches * 25.4);
    return safeInt(mm, MIN_SCAN_WIDTH_MM, MAX_SCAN_WIDTH_MM, 'invalid_max_scan_width');
  }
  fail(400, 'invalid_max_scan_width', 'Provide maxScanWidthMm between 100 and 2000.');
}

export function requiredWidthMm(originalSize, customWidthMm = null, trial = false) {
  const spec = (trial ? trialSizes : ORIGINAL_SIZES)[originalSize];
  if (!spec) fail(400, 'invalid_original_size', `Choose one of: ${ORIGINAL_SIZE_CODES.join(', ')}.`);
  if (originalSize === 'other') {
    if (customWidthMm == null) return null;
    return safeInt(customWidthMm, 1, MAX_SCAN_WIDTH_MM, 'invalid_custom_width');
  }
  return spec.widthMm;
}

export function widthFitsScanner(maxScanWidthMm, originalSize, customWidthMm = null, trial = false) {
  if (!Number.isSafeInteger(maxScanWidthMm) || maxScanWidthMm < MIN_SCAN_WIDTH_MM) return false;
  const needed = requiredWidthMm(originalSize, customWidthMm, trial);
  return needed == null || maxScanWidthMm >= needed;
}

/**
 * Pure price calculation for Scan and Copy.
 * Formula: scanFeePerSheet * sheets + printUnitPrice * (sheets * copies) + GRIDGO's usual fee (+ delivery if delivery).
 * Never uses Express v3 fee schedule.
 */
export function calculateScanCopyPrice({
  scanFeePerSheetMinor,
  printUnitPriceMinor,
  sheets,
  copies,
  settings,
  at,
  feeScheduleOverride = null,
  deliveryFeeMinor = 0,
  organizationDiscountRateBps = 0,
}) {
  safeInt(scanFeePerSheetMinor, 0, MAX_SCAN_FEE_MINOR, 'invalid_scan_fee');
  safeInt(printUnitPriceMinor, 1, MAX_SCAN_FEE_MINOR, 'invalid_print_price');
  safeInt(sheets, 1, MAX_SHEETS, 'invalid_sheets');
  safeInt(copies, 1, MAX_COPIES, 'invalid_copies');
  safeInt(deliveryFeeMinor, 0, MAX_SCAN_FEE_MINOR, 'invalid_delivery_fee');

  const totalPrints = safeBigIntToMinor(BigInt(sheets) * BigInt(copies), 'invalid_quantity');
  const scanTotalMinor = safeBigIntToMinor(BigInt(scanFeePerSheetMinor) * BigInt(sheets));
  const printTotalMinor = safeBigIntToMinor(BigInt(printUnitPriceMinor) * BigInt(totalPrints));
  const supplierSubtotalMinor = safeBigIntToMinor(BigInt(scanTotalMinor) + BigInt(printTotalMinor));

  const schedule = feeScheduleOverride ? structuredClone(feeScheduleOverride) : feeSchedule(settings, at);
  if (schedule.version === 3) {
    fail(409, 'scan_copy_express_fee_forbidden', 'Scan and copy orders must use GRIDGO usual fee schedule, never Express.');
  }
  const grossFee = serviceFeeMoney(supplierSubtotalMinor, schedule);
  const organizationDiscountMinor = organizationDiscountRateBps > 0
    ? Math.min(grossFee.grossServiceFeeMinor, Number((BigInt(supplierSubtotalMinor) * BigInt(organizationDiscountRateBps) + 5000n) / 10000n))
    : 0;
  const serviceFeeMinor = grossFee.grossServiceFeeMinor - organizationDiscountMinor;
  const clientItemSubtotalMinor = safeBigIntToMinor(BigInt(supplierSubtotalMinor) + BigInt(serviceFeeMinor));
  const totalMinor = safeBigIntToMinor(BigInt(clientItemSubtotalMinor) + BigInt(deliveryFeeMinor));

  return {
    sheets,
    copies,
    totalPrints,
    scanFeePerSheetMinor,
    scanTotalMinor,
    printUnitPriceMinor,
    printTotalMinor,
    supplierSubtotalMinor,
    grossServiceFeeMinor: grossFee.grossServiceFeeMinor,
    organizationDiscountRateBps,
    organizationDiscountMinor,
    serviceFeeMinor,
    serviceFeeSchedule: grossFee.serviceFeeSchedule,
    serviceFeeWorking: grossFee.serviceFeeWorking,
    serviceFeeRateBps: schedule.version === 1 ? schedule.rateBps : null,
    deliveryFeeMinor,
    clientItemSubtotalMinor,
    totalMinor,
  };
}

function formatMinute12h(minute) {
  const clamped = Math.max(0, Math.min(1440, minute));
  const totalHours = Math.floor(clamped / 60) % 24;
  const mins = clamped % 60;
  const period = totalHours >= 12 ? 'PM' : 'AM';
  const hour12 = totalHours % 12 === 0 ? 12 : totalHours % 12;
  return `${hour12}:${String(mins).padStart(2, '0')} ${period}`;
}

export function shopHoursSummary(profile, at) {
  const schedule = profile?.schedule;
  if (!schedule || !Array.isArray(schedule.week) || !schedule.week.length) {
    return { hoursLabel: null, openUntil: null };
  }
  const offset = Number.isInteger(schedule.utcOffsetMinutes) ? schedule.utcOffsetMinutes : 480;
  const localMs = Date.parse(at) + offset * MINUTE_MS;
  const localDate = new Date(localMs);
  const dayKey = localDate.toISOString().slice(0, 10);
  if ((schedule.closures || []).some((closure) => dayKey >= closure.startDay && dayKey <= closure.endDay)) {
    return { hoursLabel: 'Closed today', openUntil: null };
  }
  const weekday = localDate.getUTCDay();
  const windows = schedule.week.filter((row) => row.weekday === weekday);
  if (!windows.length) return { hoursLabel: 'Closed today', openUntil: null };
  const latestClose = Math.max(...windows.map((row) => row.closesMinute));
  const openUntil = formatMinute12h(latestClose);
  return { hoursLabel: `Open until ${openUntil}`, openUntil };
}

export { adminAllowsSubcategory } from './scan-copy-settings.js';

/** Resolve print unit price (centavos per print) from a live approved listing. */
function resolvePrintUnitPriceMinor(store, item, { printPaper, colour, planType }) {
  const pricing = expressPricingOf(store.settings, item);
  if (item.subcategoryCode === 'blueprint_cad_plotting') {
    const type = planType || 'whiteprint';
    const ink = type === 'whiteprint' ? (colour === 'colour' ? 'colour' : 'bw') : 'blue';
    const fromTable = pricing?.plans?.[type]?.[printPaper]?.[ink];
    if (Number.isSafeInteger(fromTable) && fromTable > 0) return fromTable;
    if (Number.isSafeInteger(item.basePriceMinor) && item.basePriceMinor > 0) return item.basePriceMinor;
    return null;
  }
  const paperRow = pricing?.[printPaper];
  if (paperRow) {
    const key = colour === 'colour' ? 'full' : 'bw';
    const rate = paperRow[key];
    if (Number.isSafeInteger(rate) && rate > 0) return rate;
  }
  if (Number.isSafeInteger(item.basePriceMinor) && item.basePriceMinor > 0) return item.basePriceMinor;
  return null;
}

function parsePrintRequest(body, at, trial) {
  const sizes = trial ? trialSizes : ORIGINAL_SIZES;
  if (!isObject(body)) fail(400, 'invalid_scan_copy_request');
  const originalSize = typeof body.originalSize === 'string' ? body.originalSize.trim().toLowerCase() : '';
  if (!Object.hasOwn(sizes, originalSize)) {
    fail(400, 'invalid_original_size', `Choose one of: ${ORIGINAL_SIZE_CODES.join(', ')}.`);
  }
  if (trial && originalSize === 'other' && body.customWidthMm == null) fail(400,'invalid_custom_width');
  const customWidthMm = body.customWidthMm == null ? null : requiredWidthMm(originalSize, body.customWidthMm, trial);
  const sheets = safeInt(body.sheets, 1, MAX_SHEETS, 'invalid_sheets', `Sheets must be 1 to ${MAX_SHEETS}.`);
  const copies = body.copies == null ? 1 : safeInt(body.copies, 1, MAX_COPIES, 'invalid_copies', `Copies must be 1 to ${MAX_COPIES}.`);
  const sizeSpec = sizes[originalSize];
  const printPaper = typeof body.printPaper === 'string' && body.printPaper.trim()
    ? body.printPaper.trim().toLowerCase()
    : sizeSpec.defaultPaper;
  const isPlanPaper = ALLOWED_PLAN_PAPERS.has(printPaper);
  const isDocPaper = ALLOWED_DOCUMENT_PAPERS.has(printPaper);
  if (!isPlanPaper && !isDocPaper) fail(400, 'invalid_print_paper');
  const colour = body.colour == null ? 'bw' : String(body.colour).trim().toLowerCase();
  if (!['bw', 'colour'].includes(colour)) fail(400, 'invalid_colour');
  const sides = body.sides == null ? 'one' : String(body.sides).trim().toLowerCase();
  if (!['one', 'two'].includes(sides)) fail(400, 'invalid_sides');
  const planType = isPlanPaper ? (body.planType ? String(body.planType).trim().toLowerCase() : 'whiteprint') : null;
  if (planType && !ALLOWED_PLAN_TYPES.has(planType)) fail(400, 'invalid_plan_type');
  const fulfillmentMode = body.fulfillmentMode == null ? 'pickup' : String(body.fulfillmentMode).trim().toLowerCase();
  if (!['pickup', 'delivery'].includes(fulfillmentMode)) fail(400, 'invalid_fulfillment_mode');
  const location = parsePoint(body.location, 'invalid_location', { required: true });
  const dropoff = fulfillmentMode === 'delivery'
    ? parsePoint(body.dropoff, 'invalid_dropoff', { required: true, requireLabel: true })
    : null;
  const scheduledDate = parseScheduledDate(body.scheduledDate, at);
  const timingMode = scheduledDate ? 'scheduled' : (body.timingMode === 'scheduled' ? fail(400, 'invalid_scheduled_date') : 'asap');
  const subcategoryCode = isPlanPaper ? 'blueprint_cad_plotting' : 'document_printing';
  const note = parseText(body.note, 300, 'invalid_note', { required: false });
  if (trial && ((body.trueScale != null && typeof body.trueScale !== 'boolean')
    || (body.trueScale === false && isActualSizeLayout(body.layout))
    || (isPlanPaper && body.layout != null && (!isPrintLayout(body.layout) ||
      (body.trueScale === true && body.layout === 'fit_to_paper'))))) fail(400,'invalid_scan_copy_request');
  return {
    ...(trial && isPlanPaper && body.layout ? {layout:body.layout} : {}),
    ...(trial ? {trueScale: isPlanPaper && (body.trueScale ?? body.layout !== 'fit_to_paper')} : {}),
    originalSize,
    originalSizeLabel: sizeSpec.label,
    customWidthMm,
    sheets,
    copies,
    printPaper,
    colour,
    sides,
    planType,
    fulfillmentMode,
    location,
    dropoff,
    scheduledDate,
    timingMode,
    subcategoryCode,
    note,
  };
}

function shopScanCopyCandidates(source, user, request, at, hidden = new Map()) {
  const trial = paperTrial(source);
  const store = approvedCatalogView(source);
  const minFee = minimumScanFeeMinorOf(store.settings);
  if (!adminAllowsSubcategory(store, request.subcategoryCode)) return [];

  const blockers = supplierMatchBlockersFor(store, at);
  const usersById = new Map((store.users || []).map((u) => [u.id, u]));
  const servicesById = new Map((store.supplierServices || []).map((s) => [s.id, s]));
  const scanServicesBySupplier = new Map();
  for (const row of store.supplierScanCopyServices || []) {
    if (row.enabled !== true) continue;
    let list = scanServicesBySupplier.get(row.supplierId);
    if (!list) scanServicesBySupplier.set(row.supplierId, (list = []));
    list.push(row);
  }

  const orgDiscountBps = approvedOrganization(store, user.id)
    ? (store.settings?.organizationDiscountRateBps ?? 500)
    : 0;

  const candidates = [];
  for (const profile of store.supplierProfiles || []) {
    // Paper originals are dropped off at partner shops, never residential home printers.
    if (profile.homePrinter || profile.supplierType === 'home') continue;
    const supplierId = profile.userId;
    const supplier = usersById.get(supplierId);
    if (!supplier || !sameReviewData(user, supplier) || (trial && !shopVisibleTo(profile,user))) continue;
    // Scheduled dates may book a shop currently outside today's opening hours, but never suspended/blocked shops.
    const shopBlockers = blockers(supplierId, profile).filter((code) => !(request.timingMode === 'scheduled' && code === 'shop_closed'));
    if (shopBlockers.length) continue;

    const scanConfigs = scanServicesBySupplier.get(supplierId) || [];
    if (!scanConfigs.length) continue;

    let bestMatch = null;
    for (const scanConfig of scanConfigs) {
      const supplierService = servicesById.get(scanConfig.supplierServiceId);
      if (!supplierService || supplierService.state !== 'live') continue;
      if (trial && store.paperPreferences?.[supplierId]?.services?.scanCopy === false) {
        hidden.set(supplierId,'service_off');
        continue;
      }
      if (!widthFitsScanner(scanConfig.maxScanWidthMm, request.originalSize, request.customWidthMm, trial)) {
        if (trial) hidden.set(supplierId,'scanner_width');
        continue;
      }
      const scanFeePerSheetMinor = scanConfig.scanFeesMinor?.[request.originalSize];
      if (!Number.isSafeInteger(scanFeePerSheetMinor) || scanFeePerSheetMinor < minFee) {
        if (trial) hidden.set(supplierId,'scan_fee_missing');
        continue;
      }

      const listings = (store.catalogItems || []).filter((item) =>
        item.supplierId === supplierId
        && item.supplierServiceId === supplierService.id
        && item.subcategoryCode === request.subcategoryCode
        && !catalogItemBlockers(store, item, { publicOnly: true, at, express: true }).length);

      for (const item of listings) {
        const { reason, rateMinor: printUnitPriceMinor } = trial
          ? scanPaperQuote(store, item, request, scanConfig)
          : { rateMinor: resolvePrintUnitPriceMinor(store, item, request) };
        if (reason) {
          hidden.set(supplierId,reason);
          continue;
        }
        if (printUnitPriceMinor == null) continue;
        const point = request.fulfillmentMode === 'delivery' ? request.dropoff : request.location;
        const distanceMeters = distanceMetersBetween(point, profile.shop);
        const distanceZone = distanceZoneForDistance(distanceMeters, store.settings);
        const deliveryFeeMinor = request.fulfillmentMode === 'delivery'
          ? deliveryFeeForDistance(distanceMeters, store.settings)
          : 0;
        const priced = calculateScanCopyPrice({
          scanFeePerSheetMinor,
          printUnitPriceMinor,
          sheets: request.sheets,
          copies: request.copies,
          settings: store.settings,
          at,
          deliveryFeeMinor,
          organizationDiscountRateBps: orgDiscountBps,
        });
        if (!bestMatch || priced.totalMinor < bestMatch.priced.totalMinor) {
          bestMatch = {
            profile,
            supplier,
            scanConfig,
            supplierService,
            item,
            distanceMeters,
            distanceZone,
            priced,
          };
        }
      }
    }

    if (!bestMatch) continue;
    hidden.delete(supplierId);
    const { distanceMeters, distanceZone, priced, scanConfig, supplierService, item } = bestMatch;
    const verified = supplierVerified(store, supplierId);
    const jobsAhead = shopJobsAhead(store, supplierId, supplier);
    const hours = shopHoursSummary(profile, at);
    candidates.push({
      supplierId,
      supplierServiceId: supplierService.id,
      catalogItemId: item.id,
      verified,
      verificationLevel: verified ? 'verified' : 'starter',
      printerType: 'shop',
      name: profile.shopName || supplier.name || 'Print shop',
      address: profile.shop?.label || '',
      location: profile.shop ? { lat: profile.shop.lat, lng: profile.shop.lng, label: profile.shop.label || '' } : null,
      hoursLabel: hours.hoursLabel,
      openUntil: hours.openUntil,
      distanceMeters,
      distanceZone,
      zone: { ...distanceZone, code: ({ nearby: 'A', away: 'B', long_distance: 'C' })[distanceZone.key] || null },
      deliveryFeeMinor: request.fulfillmentMode === 'delivery' ? priced.deliveryFeeMinor : null,
      walkingTimeMinutes: request.fulfillmentMode === 'pickup' ? Math.ceil(distanceMeters / 80) : null,
      maxScanWidthMm: scanConfig.maxScanWidthMm,
      isOpenNow: !blockers(supplierId, profile).includes('shop_closed'),
      selectable: true,
      rating: publicShopRating(store, supplierId),
      jobsAhead,
      readyNote: request.timingMode === 'scheduled'
        ? `Ready on ${request.scheduledDate} after drop-off`
        : 'Same-day ready time set after drop-off',
      quote: {
        status: 'priced',
        sheets: priced.sheets,
        copies: priced.copies,
        totalPrints: priced.totalPrints,
        clientItemSubtotalMinor: priced.clientItemSubtotalMinor,
        deliveryFeeMinor: priced.deliveryFeeMinor,
        totalMinor: priced.totalMinor,
      },
      price: {
        printingMinor: priced.clientItemSubtotalMinor,
        deliveryFeeMinor: priced.deliveryFeeMinor,
        totalMinor: priced.totalMinor,
      },
      _internal: bestMatch,
    });
  }

  return candidates;
}

function generateDropOffCode(store, supplierId) {
  const active = new Set((store.orders || [])
    .filter((o) => o.orderType === 'scan_copy' && o.supplierId === supplierId
      && !['cancelled', 'completed', 'payout_released'].includes(o.state)
      && o.scanCopy?.dropOffCode && !o.scanCopy?.originalReceivedAt)
    .map((o) => o.scanCopy.dropOffCode));
  if (active.size >= 10000) fail(503, 'scan_copy_codes_exhausted');
  for (let attempt = 0; attempt < 64; attempt += 1) {
    const candidate = String(crypto.randomInt(0, 10000)).padStart(4, '0');
    if (!active.has(candidate)) return candidate;
  }
  for (let code = 0; code < 10000; code += 1) {
    const candidate = String(code).padStart(4, '0');
    if (!active.has(candidate)) return candidate;
  }
  fail(503, 'scan_copy_codes_exhausted');
}

function verifyDropOffCodeAttempt(order, providedCode, at) {
  const sc = order.scanCopy;
  if (!sc?.dropOffCode) fail(409, 'scan_copy_not_paid', 'Payment must be confirmed before receiving the original.');
  if (sc.dropOffCodeRetryAfter && Date.parse(sc.dropOffCodeRetryAfter) > Date.parse(at)) {
    return {
      status: 429,
      body: { error: 'scan_copy_dropoff_code_locked', retryAfter: sc.dropOffCodeRetryAfter },
      mutated: false,
    };
  }
  if (sc.dropOffCodeRetryAfter) {
    delete sc.dropOffCodeRetryAfter;
    sc.dropOffCodeFailedAttempts = 0;
  }
  const actual = typeof providedCode === 'string' ? providedCode.trim() : '';
  const valid = /^\d{4}$/.test(actual)
    && crypto.timingSafeEqual(Buffer.from(actual), Buffer.from(sc.dropOffCode));
  if (!valid) {
    sc.dropOffCodeFailedAttempts = (sc.dropOffCodeFailedAttempts || 0) + 1;
    if (sc.dropOffCodeFailedAttempts >= CODE_MAX_ATTEMPTS) {
      sc.dropOffCodeRetryAfter = new Date(Date.parse(at) + CODE_LOCK_MS).toISOString();
    }
    return {
      status: 409,
      body: {
        error: 'scan_copy_dropoff_code_mismatch',
        message: 'The 4-digit drop-off code does not match.',
        ...(sc.dropOffCodeRetryAfter ? { retryAfter: sc.dropOffCodeRetryAfter } : {}),
      },
      mutated: true,
    };
  }
  sc.dropOffCodeFailedAttempts = 0;
  delete sc.dropOffCodeRetryAfter;
  return null;
}

function notifyScanCopy(store, order, { clientType, clientTitle, clientBody, shopType, shopTitle, shopBody, opsType, opsTitle }, { at, id }) {
  store.notifications ||= [];
  if (clientType) {
    store.notifications.push({
      id: id('ntf'), userId: order.clientId, appRole: 'client', orderId: order.id,
      type: clientType, title: clientTitle, body: clientBody, read: false, at,
    });
  }
  if (shopType && order.supplierId) {
    const recipients = shopType === copyCustodyWarning.type ? copyCustodyOwnerIds(store, order) : [order.supplierId];
    for (const userId of recipients) store.notifications.push({
      id: id('ntf'), userId, appRole: 'supplier', shopId: order.supplierId, orderId: order.id,
      type: shopType, title: shopTitle, body: shopBody, read: false, at,
    });
  }
  if (opsType) {
    for (const admin of privilegedAdminMemberships(store)) {
      store.notifications.push({
        id: id('ntf'), userId: admin.userId, appRole: admin.role, orderId: order.id,
        type: opsType, title: opsTitle, body: clientBody || shopBody || opsTitle, read: false, at,
      });
    }
  }
  queueOrderInvalidate(store, order, ['orders', 'jobs', 'notifications']);
}

// Always use the server's stored facts at a handoff, even after withdrawal
// from the trial. A correction changes only the proposed original.
function canStartCopy(store, order, at, correction) {
  if (!order.scanCopy.paperPreview) return true;
  const terms = correction ? { ...order, scanCopy: { ...order.scanCopy,
    originalSize: correction.toSize, customWidthMm: correction.toCustomWidthMm,
  } } : order;
  return canPrintPaperOrder(store, terms, order.supplierId, at, { bookedCopy: true });
}

const paperHoldMessage = 'The shop can no longer make this copy. Operations will review the order.';

// A verified receipt must survive a capability change. Use the established
// hold and refund records, never a second charge or a missed-drop-off fee.
function holdUnavailableCopy(store, order, { at, id, actor, audit, trigger }) {
  const sc = order.scanCopy;
  const started = productionStarted(order);
  sc.status = 'ops_review';
  sc.dropOffCode = null;
  sc.dropOffDeadlineAt = null;
  sc.noDropOff = null;
  order.updatedAt = at;
  const event = { id: id('shop_event'), supplierId: order.supplierId, kind: 'gridgo', fault: 'gridgo',
    stage: order.state, reason: paperHoldMessage, reasonCode: 'paper_unavailable', at,
    actorId: actor ? actorUserId(actor) : null };
  (order.shopFailureEvents ||= []).push(event);
  order.shopRecovery = { id: event.id, kind: event.kind, fault: event.fault, stage: order.state,
    originalSupplierId: order.supplierId, createdAt: at, status: 'ops_review',
    holdReason: event.reasonCode, proposal: null };
  (order.timeline ||= []).push({ at, state: order.state, by: 'system', note: paperHoldMessage });
  if (!started) {
    for (const job of store.orderJobs || []) {
      if (job.orderId === order.id) Object.assign(job, { state: 'needs_qa', updatedAt: at });
    }
    requestShopFailureRefund(store, order, { at, id, actor, kind: event.reasonCode });
    if (order.state === 'cancelled') sc.status = 'cancelled';
  }
  audit?.(store, { actor, action: 'scan_copy.paper_unavailable', entityType: 'order', entityId: order.id,
    orderId: order.id, detail: { trigger, recoveryId: event.id, originalSize: sc.originalSize,
      printPaper: sc.printPaper, refundRequestId: order.shopRecovery.refundRequestId ?? null } });
  // Simulated cancellation already has a final notice from the refund path.
  if (order.state !== 'cancelled') notifyScanCopy(store, order, {
    clientType: 'scan_copy_paper_unavailable', clientTitle: 'Paper copy on hold', clientBody: paperHoldMessage,
    opsType: 'ops_scan_copy_paper_unavailable', opsTitle: 'Review unavailable paper copy',
    ...(started && sc.originalReceivedAt && !sc.originalReturnedAt ? {
      shopType: copyCustodyWarning.type, shopTitle: copyCustodyWarning.title, shopBody: copyCustodyWarning.body,
    } : {}),
  }, { at, id });
  return { status: 409, body: { error: 'paper_unavailable', message: paperHoldMessage }, mutated: true };
}

/** Called when initial payment is confirmed on a scan_copy order. */
export function onScanCopyPaymentConfirmed(store, order, { at, id, audit, actor }) {
  if (order?.orderType !== 'scan_copy' || !order.scanCopy) return false;
  const sc = order.scanCopy;
  if (sc.paidAt) return false;
  sc.paidAt = at;
  if (!canStartCopy(store, order, at)) {
    order.state = 'payment_authorized';
    holdUnavailableCopy(store, order, { at, id, actor, audit, trigger: 'initial_payment' });
    return true;
  }
  sc.dropOffCode = generateDropOffCode(store, order.supplierId);
  const deadlineAt = new Date(Date.parse(at) + DROP_OFF_EXPIRY_DAYS * DAY_MS).toISOString();
  sc.dropOffDeadlineAt = deadlineAt;
  sc.noDropOff = { deadlineAt, reminder1SentAt: null, reminder2SentAt: null, autoCancelledAt: null, refundRequestId: null };
  sc.status = 'awaiting_dropoff';

  // Physical paper original has no digital file upload for Operations QA.
  order.fileCheck = {
    status: 'passed',
    requestedAt: at,
    reviewedAt: at,
    reviewedBy: null,
    reason: null,
    checklist: null,
    automatic: true,
    paperOriginal: true,
  };
  order.state = 'payment_authorized';
  for (const job of store.orderJobs || []) {
    if (job.orderId === order.id) {
      job.state = 'approved_for_production';
      job.updatedAt = at;
    }
  }
  order.timeline ||= [];
  order.timeline.push({
    at,
    state: 'payment_authorized',
    by: actor ? actorUserId(actor) : 'system',
    note: 'Payment confirmed. Waiting for client to drop off the paper original at the shop.',
  });
  notifyScanCopy(store, order, {
    clientType: 'scan_copy_paid_dropoff',
    clientTitle: 'Paid — bring your original',
    clientBody: `Show drop-off code ${sc.dropOffCode} at ${sc.shopName || 'the shop'} within 3 days.`,
    shopType: 'scan_copy_awaiting_dropoff',
    shopTitle: 'New PAPER ORIGINAL order',
    shopBody: `Client paid for ${sc.sheets} ${sc.originalSizeLabel} ${sc.sheets === 1 ? 'sheet' : 'sheets'}. Awaiting drop-off at the counter.`,
    opsType: 'ops_scan_copy_awaiting_dropoff',
    opsTitle: 'Paper original awaiting drop-off',
  }, { at, id });
  if (audit) {
    audit(store, {
      actor: actor ?? null,
      action: 'scan_copy.paid_dropoff_issued',
      entityType: 'order',
      entityId: order.id,
      orderId: order.id,
      detail: { dropOffDeadlineAt: deadlineAt, originalSize: sc.originalSize, sheets: sc.sheets },
    });
  }
  return true;
}

/** True when a counter size/sheet correction is awaiting client approval or top-up payment. */
export function scanCopyPendingCorrection(order) {
  const status = order?.scanCopy?.pendingCorrection?.status;
  return status === 'pending_client' || status === 'awaiting_payment';
}

/** True when the order has a mandatory no-drop-off auto-cancel full refund request. */
export function isScanCopyNoDropOffRefund(order, request) {
  return Boolean(order?.orderType === 'scan_copy' && request && order.scanCopy?.noDropOff?.refundRequestId === request.id);
}

/** Mark the shop's scan deleted whenever a scan_copy order closes (completed, payout_released, or cancelled). */
export function markScanCopyScanDeleted(store, order, { at, id, actor = null, audit = null } = {}) {
  if (order?.orderType !== 'scan_copy' || !order.scanCopy) return false;
  const sc = order.scanCopy;
  if (sc.status === 'ops_review' && order.state === 'cancelled') sc.status = 'cancelled';
  if (sc.scanDeletedAt) return false;
  sc.scanDeletedAt = at;
  sc.scanDeletionRequired = true;
  sc.scanDeletionStatus = 'deleted';

  // Queue any server-stored scan files belonging to this order for deletion (respecting open holds).
  const deletedFileIds = [];
  for (const file of store.files || []) {
    if (file.purpose === 'scan_copy_scan' && file.state === 'ready' && !file.deleteRequestedAt && !file.deletedAt
      && (file.references || []).some((ref) => ref.type === 'order' && ref.id === order.id)) {
      file.deleteRequestedAt = at;
      file.state = 'delete_pending';
      deletedFileIds.push(file.fileId);
    }
  }
  if (deletedFileIds.length) sc.deletedScanFileIds = deletedFileIds;

  notifyScanCopy(store, order, {
    shopType: 'scan_copy_delete_scan',
    shopTitle: 'Order closed — delete your scan',
    shopBody: 'This paper-original order is closed. Delete any local scan of the client’s original.',
    opsType: 'ops_scan_copy_scan_deleted',
    opsTitle: 'Paper-original scan deletion recorded',
  }, { at, id });
  if (audit) {
    audit(store, {
      actor,
      action: 'scan_copy.scan_deleted_on_close',
      entityType: 'order',
      entityId: order.id,
      orderId: order.id,
      detail: { orderState: order.state, deletedFileIds },
    });
  } else {
    appendAudit(store, {
      actor,
      action: 'scan_copy.scan_deleted_on_close',
      entityType: 'order',
      entityId: order.id,
      orderId: order.id,
      detail: { orderState: order.state, deletedFileIds },
    }, { at, id });
  }
  return true;
}

function computeReadyTimeAfterDropOff(store, order, body, at) {
  const sc = order.scanCopy;
  if (body?.readyAt != null) {
    if (typeof body.readyAt !== 'string' || !Number.isFinite(Date.parse(body.readyAt)) || Date.parse(body.readyAt) <= Date.parse(at)) {
      fail(400, 'invalid_ready_time', 'readyAt must be a future ISO timestamp.');
    }
    const iso = new Date(body.readyAt).toISOString();
    return { readyBy: iso, promiseBy: iso };
  }
  if (body?.readyInMinutes != null) {
    const mins = safeInt(body.readyInMinutes, 15, 720, 'invalid_ready_time', 'readyInMinutes must be 15 to 720.');
    const iso = new Date(Date.parse(at) + mins * MINUTE_MS).toISOString();
    return { readyBy: iso, promiseBy: iso };
  }
  if (sc.timingMode === 'scheduled' && sc.scheduledDate) {
    // Scheduled from "Plan it for later": the chosen day stays (5:00 PM Manila time on that day, or at + 2h if later).
    const scheduledEndMs = Date.parse(`${sc.scheduledDate}T17:00:00+08:00`);
    const targetMs = Math.max(scheduledEndMs, Date.parse(at) + 120 * MINUTE_MS);
    const iso = new Date(targetMs).toISOString();
    return { readyBy: iso, promiseBy: iso };
  }
  // Default same-day turnaround starting from drop-off (`at`): listing turnaround or 2 hours.
  const item = (store.catalogItems || []).find((row) => row.id === sc.catalogItemId);
  const service = (store.supplierServices || []).find((row) => row.id === sc.supplierServiceId);
  const turnaroundMinutes = item?.turnaroundMinutes || service?.turnaroundMinutes || 120;
  const clamped = Math.max(30, Math.min(turnaroundMinutes, 480));
  const iso = new Date(Date.parse(at) + clamped * MINUTE_MS).toISOString();
  return { readyBy: iso, promiseBy: iso };
}

function beginScanningAndPrinting(store, order, { at, actor, readyBy, promiseBy, note }) {
  const sc = order.scanCopy;
  if (sc.paperPreview && !sc.originalReceivedAt) sc.originalReceivedShopId = order.supplierId;
  sc.originalReceivedAt ||= at;
  sc.originalReceivedBy ||= actor ? actorUserId(actor) : 'system';
  sc.status = 'scanning_and_printing';
  sc.readyBy = readyBy;
  order.readyBy = readyBy;
  order.promiseBy = promiseBy;
  order.state = 'production';
  order.updatedAt = at;
  for (const job of store.orderJobs || []) {
    if (job.orderId === order.id) {
      job.state = 'production';
      job.updatedAt = at;
    }
  }
  order.timeline ||= [];
  order.timeline.push({
    at,
    state: 'production',
    by: actor ? actorUserId(actor) : 'system',
    note: note || 'Paper original received at counter. Scanning and printing started.',
  });
}

function applyCorrectionValues(store, order, correction, { at, actor, id, audit, readyBody = null }) {
  const sc = order.scanCopy;
  sc.originalSize = correction.toSize;
  if (sc.paperPreview) sc.customWidthMm = correction.toCustomWidthMm;
  sc.originalSizeLabel = correction.toSizeLabel;
  sc.sheets = correction.toSheets;
  sc.totalPrints = correction.toTotalPrints;
  sc.scanFeePerSheetMinor = correction.toScanFeePerSheetMinor;
  sc.scanTotalMinor = correction.toScanTotalMinor;
  sc.printTotalMinor = correction.toPrintTotalMinor;
  sc.effectiveSupplierSubtotalMinor = correction.toSupplierSubtotalMinor;
  sc.effectiveServiceFeeMinor = correction.toServiceFeeMinor;
  sc.effectiveTotalMinor = correction.newTotalMinor;

  correction.status = 'applied';
  correction.appliedAt = at;
  correction.version += 1;
  sc.corrections ||= [];
  sc.corrections.push(structuredClone(correction));
  sc.pendingCorrection = null;

  // The separate change-payment ledger has already recorded the exact
  // verified difference. Never throw it away or release incompatible work.
  if (!canStartCopy(store, order, at)) {
    holdUnavailableCopy(store, order, { at, id, actor, audit, trigger: 'correction_payment' });
    return;
  }

  // Update the snapshot line item description/quantity metadata without rewriting immutable committed order totals.
  const line = (store.orderLineItems || []).find((row) => row.orderId === order.id);
  if (line) {
    line.structuredSpecSnapshot = {
      ...(line.structuredSpecSnapshot || {}),
      originalSize: sc.originalSize,
      sheets: sc.sheets,
      copies: sc.copies,
      totalPrints: sc.totalPrints,
    };
  }

  // Start scanning/printing now that the client approved (and paid any increase).
  if (sc.originalVerifiedAt || sc.originalReceivedAt) {
    const timing = computeReadyTimeAfterDropOff(store, order, readyBody, at);
    beginScanningAndPrinting(store, order, {
      at,
      actor,
      ...timing,
      note: `Counter correction approved (${correction.toSheets} ${correction.toSizeLabel}). Scanning and printing started.`,
    });
  } else {
    sc.status = 'awaiting_dropoff';
  }
  order.updatedAt = at;
  notifyScanCopy(store, order, {
    clientType: 'scan_copy_correction_applied',
    clientTitle: 'Paper original updated',
    clientBody: `Updated to ${sc.sheets} ${sc.originalSizeLabel} ${sc.sheets === 1 ? 'sheet' : 'sheets'}. Scanning and printing can begin.`,
    shopType: 'scan_copy_correction_applied',
    shopTitle: 'Client approved correction — start scanning',
    shopBody: `Client approved ${sc.sheets} ${sc.originalSizeLabel} ${sc.sheets === 1 ? 'sheet' : 'sheets'}. Proceed with scanning and printing.`,
    opsType: 'ops_scan_copy_correction_applied',
    opsTitle: 'Scan and copy counter correction applied',
  }, { at, id });
  if (audit) {
    audit(store, {
      actor,
      action: 'scan_copy.correction_applied',
      entityType: 'order',
      entityId: order.id,
      orderId: order.id,
      detail: { correctionId: correction.id, toSize: sc.originalSize, toSheets: sc.sheets, differenceMinor: correction.differenceMinor },
    });
  }
}

/** Hook invoked by `src/order-changes.js` when a counter-correction top-up payment is confirmed by Operations. */
export function applyScanCopyCorrectionTopUp(store, order, changeRow, { at, id, audit, actor }) {
  const sc = order?.scanCopy;
  const correction = sc?.pendingCorrection;
  if (!correction || correction.changeRequestId !== changeRow.id) return false;
  applyCorrectionValues(store, order, correction, { at, actor, id, audit });
  return true;
}

/** Mark ready for pickup/delivery and open the 30-day unclaimed original window. */
export function onScanCopyReady(store, order, { at, id, actor = null, audit = null } = {}) {
  if (order?.orderType !== 'scan_copy' || !order.scanCopy) return false;
  const sc = order.scanCopy;
  sc.readyAt ||= at;
  sc.status = order.fulfillmentMode === 'delivery' ? 'ready_for_delivery' : 'ready_for_pickup';
  if (order.fulfillmentMode === 'pickup' && !sc.unclaimed) {
    const keepUntilAt = new Date(Date.parse(at) + UNCLAIMED_KEEP_DAYS * DAY_MS).toISOString();
    sc.unclaimed = {
      readyAt: at,
      keepUntilAt,
      reminder7SentAt: null,
      reminder21SentAt: null,
      retentionEndedNotifiedAt: null,
    };
  }
  notifyScanCopy(store, order, {
    clientType: 'scan_copy_ready',
    clientTitle: order.fulfillmentMode === 'delivery' ? 'Prints and original ready for delivery' : 'Ready for pickup',
    clientBody: order.fulfillmentMode === 'delivery'
      ? 'Your prints and paper original are packed together for delivery.'
      : `Your prints and paper original are ready for pickup at ${sc.shopName || 'the shop'}. Unclaimed originals are kept for 30 days.`,
    opsType: 'ops_scan_copy_ready',
    opsTitle: 'Paper-original order ready',
  }, { at, id });
  if (audit) {
    audit(store, {
      actor,
      action: 'scan_copy.ready',
      entityType: 'order',
      entityId: order.id,
      orderId: order.id,
      detail: { fulfillmentMode: order.fulfillmentMode, keepUntilAt: sc.unclaimed?.keepUntilAt ?? null },
    });
  }
  return true;
}

/** Indexed read-only probe for the lifecycle worker. */
export async function scanCopySweepDue(db, at) {
  const ms = Date.parse(at);
  const d1 = new Date(ms - 1 * DAY_MS).toISOString();
  const d2 = new Date(ms - 2 * DAY_MS).toISOString();
  const d3 = new Date(ms - DROP_OFF_EXPIRY_DAYS * DAY_MS).toISOString();
  const d7 = new Date(ms - 7 * DAY_MS).toISOString();
  const d21 = new Date(ms - 21 * DAY_MS).toISOString();
  const d30 = new Date(ms - UNCLAIMED_KEEP_DAYS * DAY_MS).toISOString();
  const result = await db.query(`
    SELECT 1 FROM orders
    WHERE data->>'orderType' = 'scan_copy'
      AND state NOT IN ('cancelled', 'completed', 'payout_released')
      AND (
        (data->'scanCopy'->>'status' = 'awaiting_dropoff'
          AND data->'scanCopy'->>'originalReceivedAt' IS NULL
          AND data->'scanCopy'->>'originalVerifiedAt' IS NULL
          AND data->'scanCopy'->>'paidAt' IS NOT NULL
          AND (
            ((data->'scanCopy'->>'paidAt')::timestamptz <= $3 AND data->'scanCopy'->'noDropOff'->>'autoCancelledAt' IS NULL)
            OR ((data->'scanCopy'->>'paidAt')::timestamptz <= $2 AND data->'scanCopy'->'noDropOff'->>'reminder2SentAt' IS NULL)
            OR ((data->'scanCopy'->>'paidAt')::timestamptz <= $1 AND data->'scanCopy'->'noDropOff'->>'reminder1SentAt' IS NULL)
          ))
        OR (fulfillment_mode = 'pickup'
          AND state = 'ready_for_dispatch'
          AND data->'scanCopy'->>'originalReturnedAt' IS NULL
          AND data->'scanCopy'->'unclaimed'->>'readyAt' IS NOT NULL
          AND (
            ((data->'scanCopy'->'unclaimed'->>'readyAt')::timestamptz <= $6 AND data->'scanCopy'->'unclaimed'->>'retentionEndedNotifiedAt' IS NULL)
            OR ((data->'scanCopy'->'unclaimed'->>'readyAt')::timestamptz <= $5 AND data->'scanCopy'->'unclaimed'->>'reminder21SentAt' IS NULL)
            OR ((data->'scanCopy'->'unclaimed'->>'readyAt')::timestamptz <= $4 AND data->'scanCopy'->'unclaimed'->>'reminder7SentAt' IS NULL)
          ))
      )
    LIMIT 1
  `, [d1, d2, d3, d7, d21, d30]);
  return result.rowCount > 0;
}

/**
 * Lifecycle sweep for Scan & Copy:
 * 1. Paid orders with no drop-off: day 1 reminder, day 2 reminder, day 3 auto-cancel with full refund.
 * 2. Ready pickup orders with unclaimed original: day 7 reminder, day 21 reminder, day 30 Ops escalation.
 */
export function sweepScanCopyLifecycle(store, { at, id, audit }) {
  let mutated = false;
  const nowMs = Date.parse(at);

  for (const order of store.orders || []) {
    if (order.orderType !== 'scan_copy' || !order.scanCopy) continue;
    if (['cancelled', 'completed', 'payout_released'].includes(order.state)) continue;
    const sc = order.scanCopy;

    // --- 1. 3-day no-drop-off reminders & auto-cancel ---
    if (sc.status === 'awaiting_dropoff' && !sc.originalReceivedAt && !sc.originalVerifiedAt && sc.paidAt) {
      const paidMs = Date.parse(sc.paidAt);
      const elapsed = nowMs - paidMs;
      sc.noDropOff ||= {
        deadlineAt: sc.dropOffDeadlineAt || new Date(paidMs + DROP_OFF_EXPIRY_DAYS * DAY_MS).toISOString(),
        reminder1SentAt: null,
        reminder2SentAt: null,
        autoCancelledAt: null,
        refundRequestId: null,
      };
      if (elapsed >= DROP_OFF_EXPIRY_DAYS * DAY_MS && !sc.noDropOff.autoCancelledAt) {
        sc.noDropOff.autoCancelledAt = at;
        sc.status = 'cancelled';
        const reason = 'Paper original was not dropped off within 3 days. Order cancelled with full refund.';
        order.state = 'cancelled';
        order.cancelledAt = at;
        order.cancelledBy = null;
        order.cancellationReason = reason;
        order.updatedAt = at;
        for (const job of store.orderJobs || []) {
          if (job.orderId === order.id) {
            job.state = 'cancelled';
            job.updatedAt = at;
          }
        }
        order.timeline ||= [];
        order.timeline.push({ at, state: 'cancelled', by: 'system', note: reason });

        if (isReviewData(order)) {
          sc.noDropOff.refundSimulated = true;
        } else if (collectionOnOrder(store, order) || noCashVoucherRemedy(order, store)) {
          store.refundRequests ||= [];
          store.refundEvents ||= [];
          const hasActive = store.refundRequests.some((r) => r.orderId === order.id && ACTIVE_REFUND_STATUSES.includes(r.status));
          if (!hasActive && !refundSettlementFor(store, order)) {
            const refundReason = 'Paper original was not dropped off within 3 days. Return the full verified collection.';
            const request = {
              id: id('refund'),
              orderId: order.id,
              clientId: order.clientId,
              policyVersion: 'available_funds_v1',
              status: 'requested',
              version: 1,
              kind: 'cancellation',
              reason: refundReason,
              beforeProduction: true,
              late: false,
              filingDeadlineAt: null,
              orderStateAtFiling: 'payment_authorized',
              evidenceFileIds: [],
              destination: null,
              createdAt: at,
              updatedAt: at,
            };
            sc.noDropOff.refundRequestId = request.id;
            store.refundRequests.push(request);
            store.refundEvents.push({
              id: id('revent'),
              requestId: request.id,
              requestVersion: 1,
              actorId: null,
              kind: 'requested',
              reason: refundReason,
              createdAt: at,
              data: { scanCopyNoDropOff: true },
            });
            notifyRefund(store, request, order, 'requested', id, at);
          }
        }
        markScanCopyScanDeleted(store, order, { at, id, audit });
        notifyScanCopy(store, order, {
          clientType: 'scan_copy_dropoff_expired',
          clientTitle: 'Order cancelled — full refund started',
          clientBody: 'Your paper original was not dropped off within 3 days. Your order was cancelled and a full refund was started.',
          shopType: 'scan_copy_dropoff_expired',
          shopTitle: 'PAPER ORIGINAL order cancelled',
          shopBody: 'The client did not drop off the original within 3 days. This order is cancelled.',
          opsType: 'ops_scan_copy_dropoff_expired',
          opsTitle: 'Paper-original order auto-cancelled after 3 days',
        }, { at, id });
        audit(store, {
          actor: null,
          action: 'scan_copy.auto_cancelled_no_dropoff',
          entityType: 'order',
          entityId: order.id,
          orderId: order.id,
          detail: { paidAt: sc.paidAt, refundRequestId: sc.noDropOff.refundRequestId ?? null, simulated: Boolean(sc.noDropOff.refundSimulated) },
        });
        mutated = true;
        continue;
      }
      if (elapsed >= 2 * DAY_MS && !sc.noDropOff.reminder2SentAt) {
        sc.noDropOff.reminder2SentAt = at;
        notifyScanCopy(store, order, {
          clientType: 'scan_copy_dropoff_reminder',
          clientTitle: 'Final reminder: drop off your original tomorrow',
          clientBody: `Bring your paper original with code ${sc.dropOffCode} to ${sc.shopName || 'the shop'} within 24 hours, or this order cancels with a full refund.`,
          opsType: 'ops_scan_copy_dropoff_reminder',
          opsTitle: 'Day 2 paper drop-off reminder sent',
        }, { at, id });
        audit(store, {
          actor: null,
          action: 'scan_copy.dropoff_reminder_sent',
          entityType: 'order',
          entityId: order.id,
          orderId: order.id,
          detail: { day: 2 },
        });
        mutated = true;
      } else if (elapsed >= 1 * DAY_MS && !sc.noDropOff.reminder1SentAt) {
        sc.noDropOff.reminder1SentAt = at;
        notifyScanCopy(store, order, {
          clientType: 'scan_copy_dropoff_reminder',
          clientTitle: 'Reminder: bring your paper original to the shop',
          clientBody: `Show drop-off code ${sc.dropOffCode} at ${sc.shopName || 'the shop'}. You have 2 days left before automatic cancellation.`,
          opsType: 'ops_scan_copy_dropoff_reminder',
          opsTitle: 'Day 1 paper drop-off reminder sent',
        }, { at, id });
        audit(store, {
          actor: null,
          action: 'scan_copy.dropoff_reminder_sent',
          entityType: 'order',
          entityId: order.id,
          orderId: order.id,
          detail: { day: 1 },
        });
        mutated = true;
      }
    }

    // --- 2. 30-day unclaimed original reminders (day 7, day 21, day 30) ---
    if (order.fulfillmentMode === 'pickup' && order.state === 'ready_for_dispatch' && !sc.originalReturnedAt && sc.unclaimed?.readyAt) {
      const readyMs = Date.parse(sc.unclaimed.readyAt);
      const elapsed = nowMs - readyMs;
      if (elapsed >= UNCLAIMED_KEEP_DAYS * DAY_MS && !sc.unclaimed.retentionEndedNotifiedAt) {
        sc.unclaimed.retentionEndedNotifiedAt = at;
        notifyScanCopy(store, order, {
          clientType: 'scan_copy_unclaimed_30_days',
          clientTitle: '30-day storage period reached for your paper original',
          clientBody: `Your paper original has waited 30 days at ${sc.shopName || 'the shop'}. Contact GRIDGO Operations to arrange pickup.`,
          shopType: 'scan_copy_unclaimed_30_days',
          shopTitle: 'Unclaimed original reached 30 days',
          shopBody: 'This unclaimed paper original reached its 30-day storage window. Operations has been notified.',
          opsType: 'ops_scan_copy_unclaimed_30_days',
          opsTitle: 'Unclaimed paper original reached 30 days',
        }, { at, id });
        audit(store, {
          actor: null,
          action: 'scan_copy.unclaimed_30_days_reached',
          entityType: 'order',
          entityId: order.id,
          orderId: order.id,
          detail: { readyAt: sc.unclaimed.readyAt, keepUntilAt: sc.unclaimed.keepUntilAt },
        });
        mutated = true;
      } else if (elapsed >= 21 * DAY_MS && !sc.unclaimed.reminder21SentAt) {
        sc.unclaimed.reminder21SentAt = at;
        notifyScanCopy(store, order, {
          clientType: 'scan_copy_unclaimed_reminder',
          clientTitle: 'Reminder: collect your paper original within 9 days',
          clientBody: `Your prints and paper original are still at ${sc.shopName || 'the shop'}. Unclaimed originals are kept for 30 days.`,
          opsType: 'ops_scan_copy_unclaimed_reminder',
          opsTitle: 'Day 21 unclaimed original reminder sent',
        }, { at, id });
        audit(store, {
          actor: null,
          action: 'scan_copy.unclaimed_reminder_sent',
          entityType: 'order',
          entityId: order.id,
          orderId: order.id,
          detail: { day: 21 },
        });
        mutated = true;
      } else if (elapsed >= 7 * DAY_MS && !sc.unclaimed.reminder7SentAt) {
        sc.unclaimed.reminder7SentAt = at;
        notifyScanCopy(store, order, {
          clientType: 'scan_copy_unclaimed_reminder',
          clientTitle: 'Your prints and paper original are waiting at the shop',
          clientBody: `Please pick up your prints and paper original at ${sc.shopName || 'the shop'}. Unclaimed originals are kept for 30 days.`,
          opsType: 'ops_scan_copy_unclaimed_reminder',
          opsTitle: 'Day 7 unclaimed original reminder sent',
        }, { at, id });
        audit(store, {
          actor: null,
          action: 'scan_copy.unclaimed_reminder_sent',
          entityType: 'order',
          entityId: order.id,
          orderId: order.id,
          detail: { day: 7 },
        });
        mutated = true;
      }
    }
  }
  return mutated;
}

function validateShopScanFees(scanFeesMinor, { minFee, maxScanWidthMm, enabled }) {
  if (!isObject(scanFeesMinor)) fail(400, 'invalid_scan_fees', 'scanFeesMinor must be an object keyed by original size.');
  const clean = {};
  for (const [rawKey, value] of Object.entries(scanFeesMinor)) {
    const key = rawKey.trim().toLowerCase();
    if (!Object.hasOwn(ORIGINAL_SIZES, key)) fail(400, 'invalid_original_size', `Unknown original size: ${rawKey}`);
    if (value == null) continue;
    if (!Number.isSafeInteger(value) || value < 0 || value > MAX_SCAN_FEE_MINOR) {
      fail(400, 'invalid_scan_fee', `Invalid scan fee for ${key}.`);
    }
    if (value < minFee) {
      fail(400, 'scan_fee_below_minimum', `Scan fee for ${key} must be at least ${minFee} centavos.`, {
        minimumScanFeeMinor: minFee,
        size: key,
        feeMinor: value,
      });
    }
    const spec = ORIGINAL_SIZES[key];
    if (spec.widthMm != null && spec.widthMm > maxScanWidthMm) {
      fail(400, 'scan_fee_exceeds_max_width', `Size ${spec.label} (${spec.widthMm} mm) exceeds maxScanWidthMm (${maxScanWidthMm} mm).`, {
        size: key,
        widthMm: spec.widthMm,
        maxScanWidthMm,
      });
    }
    clean[key] = value;
  }
  if (enabled && Object.keys(clean).length === 0) {
    fail(400, 'scan_fees_required', 'Set at least one per-sheet scan fee before turning Scan and copy on.');
  }
  return clean;
}

function shopServiceView(store, supplierService, scanRow) {
  return {
    supplierServiceId: supplierService.id,
    categoryCode: supplierService.categoryCode,
    state: supplierService.state,
    scanCopy: scanRow ? {
      id: scanRow.id,
      enabled: scanRow.enabled === true,
      maxScanWidthMm: scanRow.maxScanWidthMm,
      scanFeesMinor: Object.fromEntries(Object.entries(scanRow.scanFeesMinor || {})
        .filter(([size]) => Object.hasOwn(ORIGINAL_SIZES,size))),
      version: scanRow.version || 1,
      updatedAt: scanRow.updatedAt,
    } : {
      id: null,
      enabled: false,
      maxScanWidthMm: null,
      scanFeesMinor: {},
      version: 0,
      updatedAt: null,
    },
  };
}

function adminServiceRow(store, service) {
  return {
    serviceId: service.id,
    subcategoryCode: service.subcategoryCode,
    categoryCode: liveCategoryCode(store.taxonomy, service.subcategoryCode),
    name: service.name,
    active: service.active !== false,
    scanAndCopyEnabled: service.scanAndCopyEnabled === true,
    version: service.version,
  };
}

/**
 * Main HTTP route dispatcher for Scan and Copy.
 * Returns `{ status, body, mutated? }` or `null` if unmatched.
 */
export async function routeScanCopy({ req, url, store, user, readBody, now, id, audit, publicOrder }) {
  const { pathname } = url;
  const method = req.method;

  const isOpsServices = pathname === '/ops/scan-copy/services';
  const opsServiceOne = pathname.match(/^\/ops\/scan-copy\/services\/([^/]+)$/);
  const isOpsOrders = pathname === '/ops/scan-copy/orders';
  const opsShopServices = pathname.match(/^\/ops\/shops\/([^/]+)\/scan-copy-services$/);
  const isMyScanServices = pathname === '/me/scan-copy-services';
  const myScanServiceOne = pathname.match(/^\/me\/scan-copy-services\/([^/]+)$/);
  const isClientShops = pathname === '/scan-copy/shops';
  const isClientOrders = pathname === '/scan-copy/orders';
  const orderAction = pathname.match(/^\/orders\/([^/]+)\/scan-copy\/(original-received|correction|correction\/respond|ready|handover|confirm-scan-deleted)$/);

  if (!isOpsServices && !opsServiceOne && !isOpsOrders && !opsShopServices
    && !isMyScanServices && !myScanServiceOne && !isClientShops && !isClientOrders && !orderAction) {
    return null;
  }

  if (!user) fail(401, 'unauthorized');
  // Older clients may omit the role header. The inferred role still needs
  // current membership, including for configuration while booking is off.
  if (!hasRole(store, user.id, user.role)) fail(403, 'forbidden');
  const at = now();
  const cfg = scanCopySettings(store.settings);

  // --- 1. Admin configuration & paper-original order index ---
  if (isOpsServices && method === 'GET') {
    if (!isOps(user)) fail(403, 'forbidden');
    const services = [...(store.addProductsServices || [])]
      .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || a.id.localeCompare(b.id))
      .map((s) => adminServiceRow(store, s));
    return { status: 200, body: { enabled: cfg.enabled, minimumScanFeeMinor: cfg.minimumScanFeeMinor, originalSizes: ORIGINAL_SIZES, services } };
  }

  if (opsServiceOne && method === 'PATCH') {
    if (!isOps(user)) fail(403, 'forbidden');
    const serviceId = decodeURIComponent(opsServiceOne[1]);
    const service = (store.addProductsServices || []).find((s) => s.id === serviceId);
    if (!service) fail(404, 'add_products_service_not_found');
    const body = await readBody(req);
    if (!isObject(body)) fail(400, 'invalid_scan_copy_service');
    assertExpectedVersion(req, body, 'add_products_service_stale', service.version);
    const reason = parseText(body.reason, 500, 'reason_required');
    if (typeof body.scanAndCopyEnabled !== 'boolean') fail(400, 'invalid_scan_copy_service', 'scanAndCopyEnabled must be a boolean.');
    const previous = service.scanAndCopyEnabled === true;
    service.scanAndCopyEnabled = body.scanAndCopyEnabled;
    service.version = (service.version || 0) + 1;
    delete service.seededVersion;
    audit(store, {
      actor: user,
      action: 'add_products_service.scan_copy_updated',
      entityType: 'add_products_service',
      entityId: service.id,
      reason,
      detail: { previous, current: service.scanAndCopyEnabled, version: service.version },
    });
    notifyAdmins(store, 'ops_scan_copy_service_updated', 'Scan and copy service switch updated', null, `${service.id}:${service.version}`, { createId: id, at });
    queueInvalidate(store, { resource: 'catalog' });
    return { status: 200, body: { service: adminServiceRow(store, service) }, mutated: true };
  }

  if (isOpsOrders && method === 'GET') {
    if (!isOps(user)) fail(403, 'forbidden');
    const statusFilter = url.searchParams.get('status');
    const includeReview = url.searchParams.get('includeReviewData') === 'true';
    const matching = (store.orders || [])
      .filter((order) => order.orderType === 'scan_copy'
        && (includeReview || !isReviewData(order))
        && (!statusFilter || order.scanCopy?.status === statusFilter))
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)) || b.id.localeCompare(a.id));
    const orders = [];
    for (const order of matching) orders.push(await publicOrder(order, user, store));
    return { status: 200, body: staffPageBody(store, url, { orders }) };
  }

  if (opsShopServices && method === 'GET') {
    if (!isOps(user)) fail(403, 'forbidden');
    const supplierId = decodeURIComponent(opsShopServices[1]);
    const services = (store.supplierServices || []).filter((s) => s.supplierId === supplierId);
    const byService = new Map((store.supplierScanCopyServices || []).filter((r) => r.supplierId === supplierId).map((r) => [r.supplierServiceId, r]));
    return {
      status: 200,
      body: {
        supplierId,
        minimumScanFeeMinor: cfg.minimumScanFeeMinor,
        services: services.map((s) => shopServiceView(store, s, byService.get(s.id) || null)),
      },
    };
  }

  // --- 2. Shop Scan & Copy settings per shop service ---
  if (isMyScanServices && method === 'GET') {
    if (user.role !== 'supplier') fail(403, 'forbidden');
    if (user.shopRole === 'staff') fail(403, 'shop_owner_required');
    const services = (store.supplierServices || []).filter((s) => s.supplierId === user.id);
    const byService = new Map((store.supplierScanCopyServices || []).filter((r) => r.supplierId === user.id).map((r) => [r.supplierServiceId, r]));
    return {
      status: 200,
      body: {
        enabled: cfg.enabled,
        minimumScanFeeMinor: cfg.minimumScanFeeMinor,
        originalSizes: ORIGINAL_SIZES,
        services: services.map((s) => shopServiceView(store, s, byService.get(s.id) || null)),
      },
    };
  }

  if (myScanServiceOne && method === 'PUT') {
    if (user.role !== 'supplier') fail(403, 'forbidden');
    if (user.shopRole === 'staff') fail(403, 'shop_owner_required');
    const supplierServiceId = decodeURIComponent(myScanServiceOne[1]);
    const supplierService = (store.supplierServices || []).find((s) => s.id === supplierServiceId && s.supplierId === user.id);
    if (!supplierService) fail(404, 'supplier_service_not_found');
    const body = await readBody(req);
    if (!isObject(body)) fail(400, 'invalid_scan_copy_service');
    if (typeof body.enabled !== 'boolean') fail(400, 'invalid_scan_copy_service', 'enabled must be a boolean.');
    const maxScanWidthMm = normalizeMaxScanWidthMm(body);
    const scanFeesMinor = validateShopScanFees(body.scanFeesMinor ?? {}, {
      minFee: cfg.minimumScanFeeMinor,
      maxScanWidthMm,
      enabled: body.enabled,
    });
    store.supplierScanCopyServices ||= [];
    const existing = store.supplierScanCopyServices.find((r) => r.supplierId === user.id && r.supplierServiceId === supplierServiceId);
    if (existing) {
      if (body.expectedVersion != null && body.expectedVersion !== existing.version) {
        fail(409, 'scan_copy_service_stale', 'Reload your Scan and copy settings before saving.');
      }
      const before = structuredClone(existing);
      existing.enabled = body.enabled;
      existing.maxScanWidthMm = maxScanWidthMm;
      // Older editors know only the original sizes. Keep the extra trial fees.
      existing.scanFeesMinor = { ...Object.fromEntries(Object.entries(existing.scanFeesMinor || {})
        .filter(([size]) => !Object.hasOwn(ORIGINAL_SIZES,size))), ...scanFeesMinor };
      existing.version += 1;
      existing.updatedAt = at;
      audit(store, {
        actor: user,
        action: 'shop.scan_copy_service_updated',
        entityType: 'supplier_scan_copy_service',
        entityId: existing.id,
        before,
        after: structuredClone(existing),
      });
    } else {
      const created = {
        id: id('scsvc'),
        supplierId: user.id,
        supplierServiceId,
        enabled: body.enabled,
        maxScanWidthMm,
        scanFeesMinor,
        version: 1,
        createdAt: at,
        updatedAt: at,
      };
      store.supplierScanCopyServices.push(created);
      audit(store, {
        actor: user,
        action: 'shop.scan_copy_service_updated',
        entityType: 'supplier_scan_copy_service',
        entityId: created.id,
        before: null,
        after: structuredClone(created),
      });
    }
    const saved = store.supplierScanCopyServices.find((r) => r.supplierId === user.id && r.supplierServiceId === supplierServiceId);
    notifyAdmins(store, 'ops_shop_scan_copy_updated', 'Shop Scan and copy settings updated', null, `${user.id}:${supplierServiceId}:${saved.version}`, { createId: id, at });
    queueInvalidate(store, { resource: 'catalog', userIds: [user.id] });
    return { status: 200, body: { service: shopServiceView(store, supplierService, saved) }, mutated: true };
  }

  // --- 3. Client-facing Scan & Copy discovery & booking (STRICTLY gated by switch) ---
  if (isClientShops && method === 'POST') {
    if (!scanCopyEnabled(store.settings)) fail(404, 'not_found');
    if (user.role !== 'client') fail(403, 'forbidden');
    const body = await readBody(req);
    const request = parsePrintRequest(body, at, paperTrial(store));
    const sort = body.sort ?? 'nearest';
    if (!['nearest', 'top_rated', 'cheapest', 'fewest_jobs'].includes(sort)) fail(400, 'invalid_sort');
    const hidden = new Map();
    const candidates = shopScanCopyCandidates(store, user, request, at, hidden);
    candidates.sort((a, b) => (
      sort === 'top_rated' ? (b.rating?.average || 0) - (a.rating?.average || 0)
        : sort === 'cheapest' ? a.quote.totalMinor - b.quote.totalMinor
          : sort === 'fewest_jobs' ? a.jobsAhead - b.jobsAhead
            : 0
    ) || a.distanceMeters - b.distanceMeters || a.supplierId.localeCompare(b.supplierId));
    const shops = candidates.map(({ _internal, ...publicShop }) => publicShop);
    return {
      status: 200,
      body: {
        shops,
        ...(paperTrial(store) ? {paperHidden:paperHidden(hidden)} : {}),
        sort,
        originalSize: request.originalSize,
        originalSizeLabel: request.originalSizeLabel,
        sheets: request.sheets,
        copies: request.copies,
        totalPrints: request.sheets * request.copies,
        timingMode: request.timingMode,
        scheduledDate: request.scheduledDate,
        badge: 'DROP-OFF',
      },
    };
  }

  if (isClientOrders && method === 'POST') {
    if (!scanCopyEnabled(store.settings)) fail(404, 'not_found');
    if (user.role !== 'client') fail(403, 'forbidden');
    const body = await readBody(req);
    if (!isObject(body)) fail(400, 'invalid_scan_copy_request');
    if (body.payment?.method === 'cash') {
      fail(409, 'scan_copy_online_payment_required', 'Scan and copy orders must be paid online before drop-off.');
    }

    // Optional Idempotency-Key replay protection
    const idemKey = typeof req.headers?.['idempotency-key'] === 'string' && req.headers['idempotency-key'].trim()
      ? req.headers['idempotency-key'].trim().slice(0, 120)
      : null;
    const bodyHash = idemKey ? crypto.createHash('sha256').update(paperTrial(store) ? 'paper-preview:' : '').update(JSON.stringify(body)).digest('hex') : null;
    if (idemKey) {
      store.refundCommands ||= [];
      const replay = store.refundCommands.find((r) => r.actorId === user.id && r.requestKey === idemKey);
      if (replay) {
        if (replay.route !== `${method} ${pathname}` || replay.bodyHash !== bodyHash) {
          fail(409, 'scan_copy_idempotency_conflict');
        }
        return structuredClone(replay.response);
      }
    }

    const request = parsePrintRequest(body, at, paperTrial(store));
    const supplierId = parseText(body.supplierId, 120, 'supplier_required');
    const candidate = shopScanCopyCandidates(store, user, request, at)
      .find((row) => row.supplierId === supplierId
        && (!body.supplierServiceId || row.supplierServiceId === body.supplierServiceId)
        && (!body.catalogItemId || row.catalogItemId === body.catalogItemId));
    if (!candidate) {
      fail(409, 'scan_copy_shop_unavailable', 'This shop is not available for that paper size and print setup.');
    }

    const { profile, scanConfig, supplierService, item, distanceMeters, distanceZone, priced } = candidate._internal;
    if (body.expectedTotalMinor != null && body.expectedTotalMinor !== priced.totalMinor) {
      fail(409, 'scan_copy_price_changed', 'The price changed. Refresh the shop quote before paying.', {
        currentTotalMinor: priced.totalMinor,
      });
    }

    // Validate optional payment proof submitted at checkout
    let proofFile = null;
    let paymentReference = null;
    let walletProvider = null;
    if (body.payment != null) {
      if (!isObject(body.payment)) fail(400, 'invalid_payment');
      if (body.payment.method !== 'qr_manual') {
        fail(400, 'payment_method_not_allowed', 'Scan and copy checkout accepts QR Ph manual payment only.');
      }
      paymentReference = parseText(body.payment.reference, 100, 'payment_reference_required');
      const proofFileId = parseText(body.payment.proofFileId, 120, 'payment_proof_required');
      proofFile = (store.files || []).find((f) => f.fileId === proofFileId && f.ownerId === user.id
        && f.purpose === 'payment_proof' && f.state === 'ready' && f.objectKey && !f.deleteRequestedAt && !f.deletedAt);
      if (!proofFile) fail(400, 'payment_proof_invalid', 'Upload a ready payment proof image first.');
      assertPaymentProofUnused(store, { orderIds: [], reference: paymentReference, proof: proofFile });
      walletProvider = parseText(body.payment.walletProvider, 40, 'invalid_wallet_provider', { required: false }) || null;
    }

    const orderId = id('ord');
    const jobId = id('job');
    const lineItemId = id('oli');
    const invNum = `GG-${at.slice(0, 10).replace(/-/g, '')}-${orderId.slice(-6).toUpperCase()}`;
    const pickup = { lat: profile.shop.lat, lng: profile.shop.lng, label: profile.shop.label || profile.shopName || 'Partner shop' };
    const hours = shopHoursSummary(profile, at);
    const defaultReadyBy = request.timingMode === 'scheduled' && request.scheduledDate
      ? new Date(`${request.scheduledDate}T17:00:00+08:00`).toISOString()
      : null;

    const order = {
      ...(store.settings?.heldPayments?.enabled === true ? { heldPaymentVersion: 1 } : {}),
      reviewData: isReviewData(user),
      id: orderId,
      orderType: 'scan_copy',
      clientId: user.id,
      supplierId,
      riderId: null,
      productId: null,
      state: proofFile ? 'initial_payment_review' : 'awaiting_initial_payment',
      zone: (store.zones || []).find((z) => z.active !== false)?.code ?? null,
      fulfillmentMode: request.fulfillmentMode,
      pickup,
      dropoff: request.dropoff ? { ...request.dropoff } : null,
      address: request.dropoff?.label || pickup.label,
      distanceMeters,
      distanceZone,
      shopClockVersion: 1,
      operatingClock: operatingClockSnapshot(store.settings, store.version),
      organizationOfficer: officerSnapshot(store, user.id),
      specialInstructions: request.note || '',
      moneyModelVersion: 3,
      paymentPlan: 'order_match_qr_75_25',
      quoteVersion: 1,
      commercialCommittedAt: at,
      downpaymentPercent: 100,
      supplierDownpaymentRateBps: 10000,
      supplierSubtotalMinor: priced.supplierSubtotalMinor,
      subtotalMinor: priced.supplierSubtotalMinor,
      grossServiceFeeMinor: priced.grossServiceFeeMinor,
      organizationDiscountRateBps: priced.organizationDiscountRateBps,
      organizationDiscountMinor: priced.organizationDiscountMinor,
      serviceFeeRateBps: priced.serviceFeeRateBps,
      serviceFeeMinor: priced.serviceFeeMinor,
      serviceFeeSchedule: priced.serviceFeeSchedule,
      serviceFeeWorking: priced.serviceFeeWorking,
      deliveryFeeMinor: priced.deliveryFeeMinor,
      riderCommissionBps: store.settings?.riderCommissionBps ?? 8000,
      totalMinor: priced.totalMinor,
      onlineDueMinor: priced.totalMinor,
      directStoreDueMinor: 0,
      supplierPlatformPayoutMinor: priced.supplierSubtotalMinor,
      payoutHold: false,
      readyBy: defaultReadyBy,
      promiseBy: defaultReadyBy,
      invoiceNumber: invNum,
      paymentStatus: proofFile ? 'initial_payment_pending' : 'unpaid',
      payments: {
        initial: {
          code: 'initial',
          method: 'qr_manual',
          amountMinor: priced.totalMinor,
          status: proofFile ? 'pending_confirmation' : 'not_submitted',
          reference: paymentReference,
          proofFileId: proofFile?.fileId ?? null,
          submittedAt: proofFile ? at : null,
          submittedBy: proofFile ? user.id : null,
          confirmedAt: null,
          confirmedBy: null,
          confirmationSource: null,
        },
        final_online: {
          code: 'final_online',
          method: 'qr_manual',
          amountMinor: 0,
          status: 'not_required',
        },
      },
      paymentAllocations: [
        { paymentCode: 'initial', component: 'supplier_principal', amountMinor: priced.supplierSubtotalMinor },
        ...(priced.serviceFeeMinor > 0 ? [{ paymentCode: 'initial', component: 'service_fee', amountMinor: priced.serviceFeeMinor }] : []),
        ...(priced.deliveryFeeMinor > 0 ? [{ paymentCode: 'initial', component: 'delivery_pass_through', amountMinor: priced.deliveryFeeMinor }] : []),
      ],
      ...(request.fulfillmentMode === 'delivery' ? { shopHandoverVersion: 2 } : {}),
      scanCopy: {
        ...(request.layout ? { layout: request.layout } : {}),
        ...(paperTrial(store) ? {paperPreview:true,trueScale:request.trueScale,minimumScanFeeMinor:minimumScanFeeMinorOf(store.settings)} : {}),
        status: 'awaiting_payment',
        supplierServiceId: supplierService.id,
        catalogItemId: item.id,
        shopName: profile.shopName || 'Print shop',
        shopAddress: pickup.label,
        shopHoursLabel: hours.hoursLabel,
        shopOpenUntil: hours.openUntil,
        maxScanWidthMm: scanConfig.maxScanWidthMm,
        frozenScanFeesMinor: structuredClone(scanConfig.scanFeesMinor || {}),
        originalSize: request.originalSize,
        originalSizeLabel: request.originalSizeLabel,
        customWidthMm: request.customWidthMm,
        sheets: priced.sheets,
        copies: priced.copies,
        totalPrints: priced.totalPrints,
        printPaper: request.printPaper,
        colour: request.colour,
        sides: request.sides,
        planType: request.planType,
        timingMode: request.timingMode,
        scheduledDate: request.scheduledDate,
        walletProvider,
        scanFeePerSheetMinor: priced.scanFeePerSheetMinor,
        scanTotalMinor: priced.scanTotalMinor,
        printUnitPriceMinor: priced.printUnitPriceMinor,
        printTotalMinor: priced.printTotalMinor,
        supplierSubtotalMinor: priced.supplierSubtotalMinor,
        effectiveSupplierSubtotalMinor: priced.supplierSubtotalMinor,
        effectiveServiceFeeMinor: priced.serviceFeeMinor,
        effectiveTotalMinor: priced.totalMinor,
        dropOffCode: null,
        paidAt: null,
        dropOffDeadlineAt: null,
        originalVerifiedAt: null,
        originalReceivedAt: null,
        originalReceivedBy: null,
        readyAt: null,
        readyBy: defaultReadyBy,
        originalReturnedAt: null,
        originalReturnedBy: null,
        originalReturnMethod: null,
        scanDeletedAt: null,
        shopConfirmedScanDeletedAt: null,
        pendingCorrection: null,
        corrections: [],
        noDropOff: null,
        unclaimed: null,
      },
      timeline: [{
        at,
        state: proofFile ? 'initial_payment_review' : 'awaiting_initial_payment',
        by: user.id,
        note: proofFile
          ? `Paper original order placed (${priced.sheets} ${request.originalSizeLabel} ${priced.sheets === 1 ? 'sheet' : 'sheets'}); payment proof submitted for confirmation.`
          : `Paper original order placed (${priced.sheets} ${request.originalSizeLabel} ${priced.sheets === 1 ? 'sheet' : 'sheets'}); awaiting QR payment.`,
      }],
      createdAt: at,
      updatedAt: at,
    };

    for (const payment of Object.values(order.payments)) markReviewPayment(order, payment);
    snapshotPayoutPlan(order, { supplierPlatformPayoutMinor: priced.supplierSubtotalMinor, version: CURRENT_PAYOUT_PLAN_VERSION });

    store.orders ||= [];
    store.orderJobs ||= [];
    store.orderLineItems ||= [];
    store.orderInvoices ||= [];
    store.orders.push(order);
    store.orderJobs.push({
      id: jobId,
      orderId,
      supplierId,
      riderId: null,
      state: 'needs_qa',
      fulfillmentMode: request.fulfillmentMode,
      supplierSubtotalMinor: priced.supplierSubtotalMinor,
      deliveryDistanceMeters: request.fulfillmentMode === 'delivery' ? distanceMeters : 0,
      riderCommissionBps: store.settings?.riderCommissionBps ?? 8000,
      deliveryFeeMinor: priced.deliveryFeeMinor,
      estimatedHours: Math.max(1, Math.ceil((item.turnaroundMinutes || supplierService.turnaroundMinutes || 120) / 60)),
      estimatedProductionMinutes: item.turnaroundMinutes || supplierService.turnaroundMinutes || 120,
      pickup,
      dropoff: request.dropoff ? { ...request.dropoff } : null,
      createdAt: at,
      updatedAt: at,
    });
    store.orderLineItems.push({
      id: lineItemId,
      orderId,
      jobId,
      sourceCatalogItemId: item.id,
      sourceSupplierServiceId: supplierService.id,
      itemNameSnapshot: `Scan & copy (${request.originalSizeLabel} paper original)`,
      descriptionSnapshot: `${priced.sheets} ${request.originalSizeLabel} ${priced.sheets === 1 ? 'sheet' : 'sheets'} × ${priced.copies} ${priced.copies === 1 ? 'copy' : 'copies'}`,
      pricingBasisSnapshot: supplierService.pricingBasis || 'per_unit',
      pricingUnitSnapshot: 'whole_job',
      turnaroundHoursSnapshot: Math.max(1, Math.ceil((item.turnaroundMinutes || supplierService.turnaroundMinutes || 120) / 60)),
      turnaroundMinutesSnapshot: item.turnaroundMinutes || supplierService.turnaroundMinutes || 120,
      quantity: 1,
      baseUnitPriceMinor: priced.supplierSubtotalMinor,
      effectiveUnitPriceMinor: priced.supplierSubtotalMinor,
      lineSubtotalMinor: priced.supplierSubtotalMinor,
      acceptedFormatCodesSnapshot: ['pdf'],
      ...(request.layout ? { printLayout: { version: 1, code: request.layout } } : {}),
      structuredSpecSnapshot: {
        paperOriginal: true,
        ...(order.scanCopy.paperPreview && request.planType ? {
          trueScale: request.trueScale,
          ...(request.layout ? { layout: request.layout } : {}),
        } : {}),
        originalSize: request.originalSize,
        sheets: priced.sheets,
        copies: priced.copies,
        totalPrints: priced.totalPrints,
        printPaper: request.printPaper,
        colour: request.colour,
        sides: request.sides,
        planType: request.planType,
      },
      specialInstructions: request.note || '',
      artworkFileId: null,
      artworkLinks: [],
      sortOrder: 0,
      snapshotFinalized: true,
      createdAt: at,
    });
    store.orderInvoices.push({
      orderId,
      invoiceNumber: invNum,
      issuedAt: at,
      snapshot: {
        invoiceNumber: invNum,
        orderId,
        orderType: 'scan_copy',
        issuedAt: at,
        currency: 'PHP',
        organizationOfficer: structuredClone(order.organizationOfficer),
        lines: [{
          id: lineItemId,
          jobId,
          itemName: `Scan & copy (${request.originalSizeLabel}, ${priced.sheets} ${priced.sheets === 1 ? 'sheet' : 'sheets'} × ${priced.copies})`,
          quantity: priced.totalPrints,
          unitPriceMinor: priced.printUnitPriceMinor,
          amountMinor: priced.supplierSubtotalMinor,
          scanFeePerSheetMinor: priced.scanFeePerSheetMinor,
          scanTotalMinor: priced.scanTotalMinor,
          printTotalMinor: priced.printTotalMinor,
        }],
        itemSubtotalMinor: priced.supplierSubtotalMinor,
        grossServiceFeeMinor: priced.grossServiceFeeMinor,
        organizationDiscountMinor: priced.organizationDiscountMinor,
        serviceFeeSchedule: priced.serviceFeeSchedule,
        serviceFeeWorking: priced.serviceFeeWorking,
        serviceFeeRateBps: priced.serviceFeeRateBps,
        serviceFeeMinor: priced.serviceFeeMinor,
        deliveryLines: priced.deliveryFeeMinor > 0 ? [{ jobId, shopName: profile.shopName || 'Shop', amountMinor: priced.deliveryFeeMinor }] : [],
        deliveryFeeMinor: priced.deliveryFeeMinor,
        totalMinor: priced.totalMinor,
        paymentPlan: { method: 'qr_manual', downpaymentPercent: 100, downpaymentMinor: priced.totalMinor, balanceMinor: 0 },
      },
    });
    if (proofFile) {
      proofFile.references ||= [];
      proofFile.references.push({ type: 'order', id: orderId, field: 'payment:initial:proof' });
    }

    audit(store, {
      actor: user,
      action: 'scan_copy.order_created',
      entityType: 'order',
      entityId: orderId,
      orderId,
      detail: {
        supplierId,
        originalSize: request.originalSize,
        sheets: priced.sheets,
        copies: priced.copies,
        totalPrints: priced.totalPrints,
        totalMinor: priced.totalMinor,
        timingMode: request.timingMode,
        scheduledDate: request.scheduledDate,
      },
    });
    notifyAdmins(store, 'ops_scan_copy_order_created', 'New Scan and copy order', order, `scan-copy-created:${orderId}`, { createId: id, at });
    queueOrderInvalidate(store, order, ['orders', 'notifications']);

    const response = { status: 201, body: { order: await publicOrder(order, user, store) } };
    if (idemKey) {
      store.refundCommands.push({
        id: id('rcmd'),
        actorId: user.id,
        requestKey: idemKey,
        route: `${method} ${pathname}`,
        bodyHash,
        response: structuredClone(response),
        createdAt: at,
      });
    }
    return { ...response, mutated: true };
  }

  // --- 4. Order lifecycle actions (original-received, correction, respond, ready, handover, confirm-scan-deleted) ---
  if (orderAction && method === 'POST') {
    const orderId = decodeURIComponent(orderAction[1]);
    const action = orderAction[2];
    const order = (store.orders || []).find((row) => row.id === orderId);
    if (!order || order.orderType !== 'scan_copy' || !order.scanCopy) fail(404, 'order_not_found');
    const sc = order.scanCopy;
    const body = await readBody(req);
    if (!isObject(body)) fail(400, 'invalid_request');

    const supplier = user.role === 'supplier' && user.id === order.supplierId;
    const client = user.role === 'client' && user.id === order.clientId;
    const ops = isOps(user);

    // 4a. Shop enters 4-digit drop-off code and taps Original received (starts ready time)
    if (action === 'original-received') {
      if (!supplier && !ops) fail(403, 'forbidden');
      if (supplier && !supplierCanWork(store, user.id)) fail(403, 'supplier_not_approved');
      assertRefundWorkAllowed(store, order);
      if (scanCopyPendingCorrection(order)) fail(409, 'scan_copy_correction_pending', 'Wait for the client to approve the counter correction before starting.');
      if (sc.originalReceivedAt) {
        return { status: 200, body: { order: await publicOrder(order, user, store) }, mutated: false };
      }
      if (order.state !== 'payment_authorized' || sc.status !== 'awaiting_dropoff') {
        fail(409, 'scan_copy_not_awaiting_dropoff');
      }
      if (sc.dropOffDeadlineAt && Date.parse(at) >= Date.parse(sc.dropOffDeadlineAt)) {
        fail(409, 'scan_copy_dropoff_expired', 'The 3-day drop-off window has expired.');
      }
      if (!ops) {
        const denied = verifyDropOffCodeAttempt(order, body.dropOffCode, at);
        if (denied) return denied;
      } else if (body.dropOffCode != null) {
        const denied = verifyDropOffCodeAttempt(order, body.dropOffCode, at);
        if (denied) return denied;
      }
      if (!canStartCopy(store, order, at)) {
        return holdUnavailableCopy(store, order, { at, id, actor: user, audit, trigger: 'original_received' });
      }
      const timing = computeReadyTimeAfterDropOff(store, order, body, at);
      sc.originalVerifiedAt ||= at;
      beginScanningAndPrinting(store, order, { at, actor: user, ...timing });
      audit(store, {
        actor: user,
        action: 'scan_copy.original_received',
        entityType: 'order',
        entityId: order.id,
        orderId: order.id,
        detail: { readyBy: timing.readyBy, promiseBy: timing.promiseBy },
      });
      notifyScanCopy(store, order, {
        clientType: 'scan_copy_original_received',
        clientTitle: 'Original received — scanning and printing',
        clientBody: `${sc.shopName || 'The shop'} received your paper original and started scanning and printing.`,
        opsType: 'ops_scan_copy_original_received',
        opsTitle: 'Paper original received at shop',
      }, { at, id });
      return { status: 200, body: { order: await publicOrder(order, user, store) }, mutated: true };
    }

    // 4b. Shop proposes size/sheet correction at the counter (before scanning)
    if (action === 'correction') {
      if (!supplier && !ops) fail(403, 'forbidden');
      if (supplier && !supplierCanWork(store, user.id)) fail(403, 'supplier_not_approved');
      assertRefundWorkAllowed(store, order);
      if (scanCopyPendingCorrection(order)) fail(409, 'scan_copy_correction_already_open');
      if (!['awaiting_dropoff', 'scanning_and_printing'].includes(sc.status) || !['payment_authorized', 'production'].includes(order.state)) {
        fail(409, 'scan_copy_correction_unavailable');
      }
      if (sc.status === 'awaiting_dropoff' && !sc.originalVerifiedAt && (!ops || (sc.paperPreview && body.dropOffCode != null))) {
        const denied = verifyDropOffCodeAttempt(order, body.dropOffCode, at);
        if (denied) return denied;
        sc.originalVerifiedAt = at;
      }
      const toSize = body.originalSize != null ? String(body.originalSize).trim().toLowerCase() : sc.originalSize;
      if (!Object.hasOwn(sc.paperPreview ? trialSizes : ORIGINAL_SIZES, toSize)) fail(400, 'invalid_original_size');
      const toSheets = body.sheets != null ? safeInt(body.sheets, 1, MAX_SHEETS, 'invalid_sheets') : sc.sheets;
      if (toSize === sc.originalSize && toSheets === sc.sheets) {
        fail(400, 'scan_copy_correction_no_change', 'Provide a different size or sheet count.');
      }
      const reason = parseText(body.reason, 1000, 'reason_required');

      const scanConfig = (store.supplierScanCopyServices || [])
        .find((r) => r.supplierId === order.supplierId && r.supplierServiceId === sc.supplierServiceId);
      const maxWidth = sc.paperPreview ? sc.maxScanWidthMm : scanConfig?.maxScanWidthMm ?? sc.maxScanWidthMm;
      const width = body.customWidthMm ?? (sc.paperPreview && sc.originalSize === toSize ? sc.customWidthMm : null);
      if (sc.paperPreview && toSize === 'other' && width == null) fail(400,'invalid_custom_width');
      const rejectProposal = (code, message) => {
        // A bad alternative alone cannot cancel the original booking.
        if (canStartCopy(store, order, at)) fail(409, code, message);
        return holdUnavailableCopy(store, order, { at, id, actor: user, audit, trigger: 'correction_proposal' });
      };
      if (!widthFitsScanner(maxWidth, toSize, width, sc.paperPreview)) {
        return rejectProposal('scan_copy_width_exceeded', 'This shop’s scanner cannot fit the corrected paper size.');
      }
      const minFee = sc.paperPreview ? sc.minimumScanFeeMinor : minimumScanFeeMinorOf(store.settings);
      const toScanFeePerSheetMinor = sc.frozenScanFeesMinor?.[toSize] ?? (sc.paperPreview ? null : scanConfig?.scanFeesMinor?.[toSize]);
      if (!Number.isSafeInteger(toScanFeePerSheetMinor) || toScanFeePerSheetMinor < minFee) {
        return rejectProposal('scan_copy_size_not_priced', 'No valid scan fee is configured for the corrected paper size.');
      }

      const repriced = calculateScanCopyPrice({
        scanFeePerSheetMinor: toScanFeePerSheetMinor,
        printUnitPriceMinor: sc.printUnitPriceMinor,
        sheets: toSheets,
        copies: sc.copies,
        settings: store.settings,
        at,
        feeScheduleOverride: order.serviceFeeSchedule,
        deliveryFeeMinor: order.deliveryFeeMinor || 0,
        organizationDiscountRateBps: order.organizationDiscountRateBps || 0,
      });

      const oldTotalMinor = sc.effectiveTotalMinor ?? order.totalMinor;
      const oldSupplierSubtotalMinor = sc.effectiveSupplierSubtotalMinor ?? sc.supplierSubtotalMinor;
      const oldServiceFeeMinor = sc.effectiveServiceFeeMinor ?? order.serviceFeeMinor;
      const differenceMinor = repriced.totalMinor - oldTotalMinor;

      const correction = {
        id: id('sccorr'),
        status: 'pending_client',
        version: 1,
        reason,
        proposedBy: actorUserId(user),
        proposedAt: at,
        previousStatus: sc.status,
        fromSize: sc.originalSize,
        fromSizeLabel: sc.originalSizeLabel,
        fromSheets: sc.sheets,
        toSize,
        toSizeLabel: trialSizes[toSize].label,
        ...(sc.paperPreview ? {toCustomWidthMm:toSize === 'other' ? width : null} : {}),
        toSheets,
        toTotalPrints: repriced.totalPrints,
        fromScanFeePerSheetMinor: sc.scanFeePerSheetMinor,
        toScanFeePerSheetMinor,
        toScanTotalMinor: repriced.scanTotalMinor,
        toPrintTotalMinor: repriced.printTotalMinor,
        fromSupplierSubtotalMinor: oldSupplierSubtotalMinor,
        toSupplierSubtotalMinor: repriced.supplierSubtotalMinor,
        fromServiceFeeMinor: oldServiceFeeMinor,
        toServiceFeeMinor: repriced.serviceFeeMinor,
        oldTotalMinor,
        newTotalMinor: repriced.totalMinor,
        differenceMinor,
        direction: differenceMinor > 0 ? 'up' : differenceMinor < 0 ? 'down' : 'none',
        changeRequestId: null,
        refundRequestId: null,
        refundStatus: null,
      };
      if (!canStartCopy(store, order, at, correction)) return rejectProposal('paper_unavailable');
      sc.pendingCorrection = correction;
      sc.status = 'correction_pending';
      order.updatedAt = at;
      order.timeline ||= [];
      order.timeline.push({
        at,
        state: order.state,
        by: actorUserId(user),
        note: `Shop proposed counter correction (${correction.fromSheets} ${correction.fromSizeLabel} -> ${correction.toSheets} ${correction.toSizeLabel}). Awaiting client approval before scanning.`,
      });
      audit(store, {
        actor: user,
        action: 'scan_copy.correction_proposed',
        entityType: 'order',
        entityId: order.id,
        orderId: order.id,
        reason,
        detail: {
          correctionId: correction.id,
          fromSize: correction.fromSize,
          fromSheets: correction.fromSheets,
          toSize: correction.toSize,
          toSheets: correction.toSheets,
          differenceMinor,
        },
      });
      notifyScanCopy(store, order, {
        clientType: 'scan_copy_correction_proposed',
        clientTitle: 'Approve updated paper original price',
        clientBody: `${sc.shopName || 'The shop'} counted ${toSheets} ${correction.toSizeLabel} ${toSheets === 1 ? 'sheet' : 'sheets'}. Review and approve the new price before scanning starts.`,
        opsType: 'ops_scan_copy_correction_proposed',
        opsTitle: 'Scan and copy counter correction proposed',
      }, { at, id });
      return { status: 201, body: { correction: publicScanCopyFor(order, user, store).pendingCorrection, order: await publicOrder(order, user, store) }, mutated: true };
    }

    // 4c. Client approves or declines counter correction
    if (action === 'correction/respond') {
      if (!client) fail(403, 'forbidden');
      assertRefundWorkAllowed(store, order);
      const correction = sc.pendingCorrection;
      if (!correction || correction.status !== 'pending_client') fail(409, 'scan_copy_correction_not_pending');
      if (body.correctionId != null && body.correctionId !== correction.id) fail(404, 'scan_copy_correction_not_found');
      if (body.expectedVersion != null && body.expectedVersion !== correction.version) fail(409, 'scan_copy_correction_stale');
      if (!['approve', 'decline'].includes(body.decision)) fail(400, 'invalid_decision', 'Choose approve or decline.');

      if (body.decision === 'approve' && !canStartCopy(store, order, at, correction)) {
        // A proposed original alone cannot cancel an otherwise viable order.
        if (canStartCopy(store, order, at)) fail(409, 'paper_unavailable');
        correction.status = 'unavailable';
        correction.version += 1;
        (sc.corrections ||= []).push(structuredClone(correction));
        sc.pendingCorrection = null;
        return holdUnavailableCopy(store, order, { at, id, actor: user, audit, trigger: 'correction_approval' });
      }
      correction.answeredAt = at;
      correction.answeredBy = user.id;

      if (body.decision === 'decline') {
        correction.status = 'declined';
        correction.version += 1;
        sc.corrections ||= [];
        sc.corrections.push(structuredClone(correction));
        sc.pendingCorrection = null;
        order.updatedAt = at;
        order.timeline ||= [];
        order.timeline.push({ at, state: order.state, by: user.id, note: 'Client declined the counter size/sheet correction.' });
        audit(store, {
          actor: user,
          action: 'scan_copy.correction_declined',
          entityType: 'order',
          entityId: order.id,
          orderId: order.id,
          detail: { correctionId: correction.id },
        });
        if (!canStartCopy(store, order, at)) {
          return holdUnavailableCopy(store, order, { at, id, actor: user, audit, trigger: 'correction_decline' });
        }
        sc.status = correction.previousStatus || (sc.originalReceivedAt ? 'scanning_and_printing' : 'awaiting_dropoff');
        notifyScanCopy(store, order, {
          shopType: 'scan_copy_correction_declined',
          shopTitle: 'Client declined counter correction',
          shopBody: 'The client declined the updated size/sheet count. Do not scan until resolved.',
          opsType: 'ops_scan_copy_correction_declined',
          opsTitle: 'Scan and copy counter correction declined',
        }, { at, id });
        return { status: 200, body: { order: await publicOrder(order, user, store) }, mutated: true };
      }

      // Approved! Three cases: same price, price up (client pays difference), price down (client gets difference back).
      if (correction.differenceMinor === 0) {
        applyCorrectionValues(store, order, correction, { at, actor: user, id, audit });
        return { status: 200, body: { order: await publicOrder(order, user, store) }, mutated: true };
      }

      if (correction.differenceMinor > 0) {
        const extraPrincipalMinor = correction.toSupplierSubtotalMinor - correction.fromSupplierSubtotalMinor;
        const feeMinor = correction.toServiceFeeMinor - correction.fromServiceFeeMinor;
        const changeId = id('change');
        const changeRow = {
          id: changeId,
          orderId: order.id,
          supplierId: order.supplierId,
          lineItemId: (store.orderLineItems || []).find((l) => l.orderId === order.id)?.id || null,
          status: 'pending_payment',
          version: 1,
          extraPrincipalMinor,
          feeMinor,
          totalMinor: correction.differenceMinor,
          createdAt: at,
          data: {
            scanCopyCorrection: { correctionId: correction.id },
            reason: `Paper original counter correction (${correction.fromSheets} ${correction.fromSizeLabel} -> ${correction.toSheets} ${correction.toSizeLabel}).`,
            proposedSpec: `${correction.toSheets} ${correction.toSizeLabel}`,
            proposedReadyBy: null,
            proposedPromiseBy: null,
            feeSchedule: structuredClone(order.serviceFeeSchedule),
            originalPrincipalMinor: correction.fromSupplierSubtotalMinor,
            originalReadyBy: order.readyBy,
            originalPromiseBy: order.promiseBy,
            originalInstructions: order.specialInstructions || '',
          },
        };
        store.orderChanges ||= [];
        store.orderChanges.push(changeRow);
        correction.status = 'awaiting_payment';
        correction.version += 1;
        correction.changeRequestId = changeId;
        order.updatedAt = at;
        audit(store, {
          actor: user,
          action: 'scan_copy.correction_approved_top_up',
          entityType: 'order',
          entityId: order.id,
          orderId: order.id,
          detail: { correctionId: correction.id, changeRequestId: changeId, differenceMinor: correction.differenceMinor },
        });
        notifyScanCopy(store, order, {
          shopType: 'scan_copy_correction_awaiting_payment',
          shopTitle: 'Client approved — waiting for difference payment',
          shopBody: 'The client approved the new price. Wait for payment confirmation before scanning.',
          opsType: 'ops_scan_copy_correction_awaiting_payment',
          opsTitle: 'Scan and copy top-up awaiting payment',
        }, { at, id });
        return {
          status: 200,
          body: {
            changeRequestId: changeId,
            differenceMinor: correction.differenceMinor,
            order: await publicOrder(order, user, store),
          },
          mutated: true,
        };
      }

      // Price went DOWN (differenceMinor < 0): apply now, reduce unpaid shop stages, reserve non-stopping refund credit!
      const refundTotal = -correction.differenceMinor;
      const principalDrop = correction.fromSupplierSubtotalMinor - correction.toSupplierSubtotalMinor;
      const feeDrop = correction.fromServiceFeeMinor - correction.toServiceFeeMinor;
      if (principalDrop > 0) {
        applyStagePriceAdjustment(order, -principalDrop);
      }

      if (isReviewData(order)) {
        correction.refundStatus = 'simulated';
      } else {
        let availableTotal = 0;
        try {
          const collected = collectedRefundComponents(order, store);
          const prior = (store.refundSettlements || []).filter((r) => r.orderId === order.id);
          const availPrincipal = collected.principalMinor - sumMinor(prior.map((r) => r.principalMinor));
          const availFee = collected.feeMinor - sumMinor(prior.map((r) => r.feeMinor));
          availableTotal = availPrincipal + availFee;
        } catch (error) {
          if (!error.status) throw error;
        }
        const activeRefund = (store.refundRequests || []).some((r) => r.orderId === order.id && ACTIVE_REFUND_STATUSES.includes(r.status));
        if (availableTotal < refundTotal || activeRefund) {
          correction.refundStatus = 'reconciliation_required';
          audit(store, {
            actor: user,
            action: 'scan_copy.correction_refund_reconciliation_required',
            entityType: 'order',
            entityId: order.id,
            orderId: order.id,
            detail: { correctionId: correction.id, refundMinor: refundTotal, availableTotal },
          });
        } else {
          store.refundRequests ||= [];
          store.refundSettlements ||= [];
          store.refundEvents ||= [];
          const refundReason = `Paper original counter correction lowered the price (${correction.fromSheets} ${correction.fromSizeLabel} -> ${correction.toSheets} ${correction.toSizeLabel}).`;
          const refundReq = {
            id: id('refund'),
            orderId: order.id,
            clientId: order.clientId,
            policyVersion: 'available_funds_v1',
            status: 'destination_review',
            version: 1,
            kind: 'scan_copy_correction',
            reason: refundReason,
            beforeProduction: !productionStarted(order),
            late: false,
            filingDeadlineAt: null,
            orderStateAtFiling: order.state,
            evidenceFileIds: [],
            destination: null,
            createdAt: at,
            updatedAt: at,
          };
          if (body.destination) changeDestination(store, refundReq, user, body.destination);
          store.refundRequests.push(refundReq);
          store.refundSettlements.push({
            id: id('rsettle'),
            requestId: refundReq.id,
            orderId: order.id,
            sequence: store.refundSettlements.filter((r) => r.orderId === order.id).length + 1,
            createdBy: user.id,
            createdAt: at,
            reason: refundReason,
            shopAgreement: 'Shop payout adjusted to corrected paper original count/size.',
            deliveryEvidence: 'No delivery change.',
            disposition: 'price_adjustment',
            shopEntitlementMinor: correction.toSupplierSubtotalMinor,
            riderEntitlementMinor: 0,
            principalMinor: Math.max(0, principalDrop),
            feeMinor: Math.max(0, feeDrop),
            deliveryMinor: 0,
            platformDeliveryMinor: 0,
            totalMinor: refundTotal,
            snapshot: {
              correctionId: correction.id,
              oldTotalMinor: correction.oldTotalMinor,
              newTotalMinor: correction.newTotalMinor,
            },
          });
          store.refundEvents.push({
            id: id('revent'),
            requestId: refundReq.id,
            requestVersion: 1,
            actorId: user.id,
            kind: 'scan_copy_credit_reserved',
            reason: refundReason,
            createdAt: at,
            data: { correctionId: correction.id },
          });
          correction.refundRequestId = refundReq.id;
          correction.refundStatus = 'reserved';
          audit(store, {
            actor: user,
            action: 'refund.scan_copy_credit_reserved',
            entityType: 'refund_request',
            entityId: refundReq.id,
            orderId: order.id,
            detail: { correctionId: correction.id, amountMinor: refundTotal },
          });
          notifyRefund(store, refundReq, order, 'requested', id, at);
        }
      }
      applyCorrectionValues(store, order, correction, { at, actor: user, id, audit });
      return {
        status: 200,
        body: {
          refundRequestId: correction.refundRequestId,
          refundMinor: refundTotal,
          order: await publicOrder(order, user, store),
        },
        mutated: true,
      };
    }

    // 4d. Shop marks scanning & printing finished and ready for pickup/delivery
    if (action === 'ready') {
      if (!supplier && !ops) fail(403, 'forbidden');
      if (supplier && !supplierCanWork(store, user.id)) fail(403, 'supplier_not_approved');
      assertRefundWorkAllowed(store, order);
      if (scanCopyPendingCorrection(order)) fail(409, 'scan_copy_correction_pending');
      if (!sc.originalReceivedAt) fail(409, 'scan_copy_original_not_received', 'Receive the paper original first.');
      if (order.state !== 'production') fail(409, 'transition_not_allowed');
      order.state = 'ready_for_dispatch';
      order.readyAt = at;
      order.updatedAt = at;
      for (const job of store.orderJobs || []) {
        if (job.orderId === order.id) {
          job.state = 'ready_for_dispatch';
          job.updatedAt = at;
        }
      }
      order.timeline ||= [];
      order.timeline.push({
        at,
        state: 'ready_for_dispatch',
        by: actorUserId(user),
        note: order.fulfillmentMode === 'delivery'
          ? 'Scanning and printing complete. Prints and original packed together for delivery.'
          : 'Scanning and printing complete. Prints and paper original ready for pickup.',
      });
      onScanCopyReady(store, order, { at, id, actor: user, audit });
      return { status: 200, body: { order: await publicOrder(order, user, store) }, mutated: true };
    }

    // 4e. Pickup handover: requires Original returned ticked before order can close
    if (action === 'handover') {
      if (!supplier && !ops) fail(403, 'forbidden');
      if (supplier && !supplierCanWork(store, user.id)) fail(403, 'supplier_not_approved');
      assertRefundWorkAllowed(store, order);
      if (order.fulfillmentMode !== 'pickup') {
        fail(409, 'scan_copy_delivery_handover_required', 'Delivery orders return the original in the same delivery package via the delivery route.');
      }
      if (order.state !== 'ready_for_dispatch') fail(409, 'scan_copy_not_ready');
      if (body.originalReturned !== true) {
        fail(409, 'scan_copy_original_return_required', 'Tick Original returned before handing over and closing this order.');
      }
      sc.originalReturnedAt = at;
      sc.originalReturnedBy = actorUserId(user);
      sc.originalReturnMethod = 'counter';
      sc.status = 'original_returned';
      const note = parseText(body.note, 500, 'invalid_note', { required: false }) || 'Prints handed over and paper original returned at the shop counter.';
      completeHandover(store, order, { actor: user, at, id, note });
      audit(store, {
        actor: user,
        action: 'scan_copy.handover_completed',
        entityType: 'order',
        entityId: order.id,
        orderId: order.id,
        detail: { originalReturnMethod: 'counter', originalReturnedAt: at },
      });
      return { status: 200, body: { order: await publicOrder(order, user, store) }, mutated: true };
    }

    // 4f. Shop explicitly confirms local scanner/computer scan file was deleted
    if (action === 'confirm-scan-deleted') {
      if (!supplier && !ops) fail(403, 'forbidden');
      if (!['completed', 'payout_released', 'cancelled'].includes(order.state)) {
        fail(409, 'scan_copy_order_not_closed', 'Confirm scan deletion after the order closes.');
      }
      markScanCopyScanDeleted(store, order, { at, id, actor: user, audit });
      sc.shopConfirmedScanDeletedAt = at;
      sc.shopConfirmedScanDeletedBy = actorUserId(user);
      order.updatedAt = at;
      audit(store, {
        actor: user,
        action: 'scan_copy.shop_confirmed_scan_deleted',
        entityType: 'order',
        entityId: order.id,
        orderId: order.id,
      });
      queueOrderInvalidate(store, order, ['orders', 'jobs']);
      return { status: 200, body: { order: await publicOrder(order, user, store) }, mutated: true };
    }
  }

  return null;
}
