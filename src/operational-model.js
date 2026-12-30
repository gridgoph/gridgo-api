import { heldPayment, onlinePaymentClock, paymentDispute } from './held-payments.js';
import { appendAudit } from './audit.js';
import { availableDispatch } from './dispatch-policy.js';
import { expressProductionLines, expressProductionPrints, expressReplacementDefaults, paidReplacementTotals, replacementAwaitingPayment, replacementHistory } from './express-replacement-policy.js';
import { homePrinterResponse, validateHomeSettings } from './home-printers.js';
import { shopVisibleTo } from './shop-map-visibility.js';
import { expressAskPriceDefaults, expressPriceLoweringDefaults } from './express-checkout-rules.js';
import { expressDeliveryMinimumMinor, paymentGatewayDisplayName, validateExpressDisplaySettings } from './express-display-settings.js';
import { riderCommissionFreeEnabled } from './rider-commission-policy.js';
import { supplierOnboardingSettings, validateSupplierOnboardingSettings } from './supplier-onboarding.js';
import { addProductsSettings, validateAddProductsSettings } from './add-products-settings.js';
import { bigOrdersSettings, validateBigOrdersSettings, publicBigOrderFor } from './big-orders-settings.js';
import { scanCopySettings, validateScanCopySettings, publicScanCopyFor } from './scan-copy-settings.js';
import { releaseSwitches, validateReleaseSwitches } from './release-switches.js';
import { validInviteLinkBaseUrl } from './invite-link.js';
import { assertSupplierPayoutAllowed, supplierPayoutStatus } from './supplier-payout-policy.js';
import { verificationSettings, validateVerificationSettings, prepareVerificationPayout, completeVerificationPayout } from "./supplier-verification.js";
import { assertShopNotPaidInCash, shopPaidInCash } from './shop-payment-method.js';
import {shopMoneySettings,validateShopMoneySettings} from './shop-money-settings.js';
import { publicShopFileAccesses } from './shop-file-access.js';
import { expressRates, validateExpressRates, publicExpress, expressClientProjection } from './express-orders.js';
import { orderTracker } from './order-tracker.js';
import { validateCashSettings, cashAmounts } from './cash-policy.js';
import { staffOrderProjection } from './shop-staff-order.js';
import { orderRemovalBlock } from './order-removal.js';
import { riderPacksMinimumBuilds, validateRiderPacksMinimumBuilds } from './app-builds.js';
import { identityHasMembership } from './authorization-context.js';
import { collectedVoucherFundingMinor } from './voucher-funding.js';
import { DEFAULT_SAVED_FILES_LIMIT_BYTES } from './file-retention-policy.js';
import { deliveryPackagePhotoId } from './delivery-package-photos.js';
import { clientVoucher } from './voucher-projection.js';
import { clientPerk } from './member-perk-projection.js';
import { isReviewData, assertReviewMoneyAllowed } from './review-data.js';
import { performanceEnabled } from './supplier-performance-policy.js';
import { approvalProofSummary, canReadApprovalProof } from './approval-proof.js';
import { orderColourClientAmount, publicColourChange } from './colour-projection.js';
import { colourSettings, validateColourSettings } from './colour-pricing.js';
import { publicColourQuote } from './colour-analysis.js';
import { artworkAttachmentsFor, artworkFileIdsFor, artworkPreviewFileId } from './artwork-attachments.js';
import { changesFor, publicChange, supplementTotals, changePayoutsFor } from './order-change-policy.js';
import { instructionLines } from './special-instructions.js';
import { publicDeliveryPin } from './delivery-pin.js';
import { adjustedDeliverySplit, effectiveDeliveryFeeMinor, deliveryPinCollectedMinor } from './delivery-pin-policy.js';
import { feeSchedule, validateFeeSchedule, groupLevelFee } from './service-fee.js';
import { riderPackingFlow, FORCED_STEP_REASONS } from './shop-handover.js';
import { publicArtworkPreview } from './artwork-preview.js';
import { expressShopLogo } from './express-shop-facts.js';
import { PACKAGING_STATES, productionTransitionReadiness, receiptScanFiles, supplierJobDetails } from './job-readiness.js';
import { displayFilename } from './display-filename.js';
import { deliveryMilestones } from './rider-tracking.js';
export { clientRiderLocationPing } from './rider-tracking.js';
import { defaultOperatingHours, validateOperatingHours, orderReviewTiming } from './operating-hours.js';
import { publicDropoffConfirmation, deliveryDestination } from "./dropoff-confirmation.js";
import { pickupChatProjection } from "./pickup-chat.js";
import { clientShopChatProjection } from './client-shop-chat.js';
import { deliveryChatProjection } from "./delivery-chat.js";
import { organizationFeeMoney, validateOrganizationFee } from "./organization-money.js";
import { publicReschedule, rescheduleHold } from './order-reschedule-policy.js';
import { supplierArtworkReleased, fileCheckProjection } from "./artwork-gates.js";
import { maskChatContacts } from "./chat-contact-masking.js";
import { hubPickupSettings, validateHubPickup } from "./hub-pickup.js";
import { publicOrderCoverSpine } from "./hardbound-cover.js";
import { defaultArtworkGuidance, publicArtworkGuidance } from "./artwork-guidance.js";
import { artworkColorsFor, colorTargetsFor } from "./color-targets.js";
import { publicRecovery } from './shop-recovery-projection.js';
import { DEFAULT_SHOP_MOVE_COVER_BPS, validateShopMoveCoverBps, publicShopMoves, shopMoveTotals } from './shop-move-pricing.js';
import { canReadOrderArtwork } from "./order-file-access.js";
import { defaultProductionPenalty, supplierPenaltyAllowed, validateProductionPenalty, orderPenaltyMinor, productionPenaltySettings, productionLatenessTier, productionTiming } from './production-penalties.js';
import { packingProgressFor } from "./packing-progress.js";
import { productionProgressFor, publicProgressTimeline, supplierProgressTimeline } from "./production-progress.js";
import { refundHold, refundSettlementFor, supplierRefundPayouts } from "./refund-policy.js";
import crypto from "node:crypto";

import { gridgoOfficePoint } from "./gridgo-office.js";
import { opsPayoutAccountProjection } from "./payout-account.js";
import { addStageProof, distinctProofIds } from "./payout-proofs.js";
import {
  CURRENT_PAYOUT_PLAN_VERSION,
  LEGACY_PAYOUT_PLAN_VERSION,
  PAYOUT_PLANS,
  payoutPlanVersionOf,
  payoutStageFor,
  payoutStageLabel,
} from "./payout-plan.js";

const BPS_DENOMINATOR = 10_000n;
const BPS_HALF = 5_000n;

export const PICKUP_CHECK_CODES = Object.freeze([
  "quantity_match",
  "specification_match",
  "visible_defects",
  "packaging_integrity",
  "documentation",
  "supplier_sign_off",
]);

export const PICKUP_SIGN_OFF_PROMPT = "GRIDGO partner! Quality check, done! Salamat po!";

/**
 * What a handoff signature attests, as one stable hash.
 *
 * The supplier signs on the rider's phone against six answers and the counts. Recording
 * the digest of exactly those answers beside the signature lets anyone
 * reading the order later confirm the checklist shown on screen is the one
 * that was signed for, without trusting either app's rendering of it. The
 * checks are put in the canonical order first, so two clients that send the
 * same answers in different orders sign for the same thing.
 */
export function checklistDigest(orderId, checks, counts) {
  const byCode = new Map((checks || []).map((check) => [check?.code, Boolean(check?.passed)]));
  const canonical = PICKUP_CHECK_CODES.map((code) => ({ code, passed: byCode.get(code) === true }));
  // Omitted counts retain the digest of signatures recorded before counter counts.
  const attestation = { orderId: String(orderId), checks: canonical };
  if (counts) attestation.counts = counts.map(({ lineItemId, expectedQuantity, countedQuantity }) =>
    ({ lineItemId, expectedQuantity, countedQuantity }))
    .sort((a, b) => String(a.lineItemId).localeCompare(String(b.lineItemId)));
  return crypto
    .createHash("sha256")
    .update(JSON.stringify(attestation))
    .digest("hex");
}

function previewLineRecord(line) {
  const spec = line?.structuredSpecSnapshot;
  const isPreview = line?.pricingUnitSnapshot === "whole_job"
    && typeof spec?.quoteRequestId === "string" && spec.quoteRequestId.startsWith("qreq_")
    && Object.hasOwn(spec, "productSelection");
  return isPreview ? { isPreview: true, selection: publicProductSelection(spec.productSelection) } : { isPreview: false, selection: null };
}

/** Counter pieces use committed quantities, never today's listing or rider input.
 * Pages/area/length describe one copy; only packages (and preview pack mode) multiply piece quantity.
 * Null means the old snapshot cannot establish a safe expected count.
 */
export function pickupCountItemsFor(store, order) {
  const lines = (store?.orderLineItems || []).filter((line) => line.orderId === order.id)
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || String(a.id).localeCompare(String(b.id)));
  const effective = expressProductionLines(order, lines);
  const items = effective.length ? effective.map((line) => {
    const { isPreview, selection } = previewLineRecord(line);
    let expectedQuantity;
    if (isPreview) {
      const quantity = selection?.quantity;
      const multiplier = selection?.mode === "pack" ? selection.packQty : 1;
      expectedQuantity = selection && Number.isSafeInteger(quantity) && Number.isSafeInteger(multiplier)
        && quantity > 0 && multiplier > 0 ? quantity * multiplier : null;
    } else {
      const multiplier = line.pricingUnitSnapshot === "per_package" ? line.packageQtySnapshot : 1;
      expectedQuantity = Number.isSafeInteger(line.quantity) && Number.isSafeInteger(multiplier)
        && line.quantity > 0 && multiplier > 0 ? line.quantity * multiplier : null;
    }
    return { lineItemId: line.id, itemName: line.itemNameSnapshot || "", expectedQuantity };
  }) : [{ lineItemId: null, itemName: order.title || "", expectedQuantity: order.quantity }];
  return items.every((item) => Number.isSafeInteger(item.expectedQuantity) && item.expectedQuantity > 0) ? items : null;
}

/** Rider dispatch cargo summary using committed line descriptions and checkout quantities.
 * Preview product lines use validated productSelection.quantity (pack count in pack mode, not expanded);
 * malformed preview lines return quantity: null and totalQuantity: null instead of falling back to whole_job 1.
 */
export function cargoSummaryFor(store, order) {
  const lines = (store?.orderLineItems || []).filter((line) => line.orderId === order.id)
    .map((line) => {
      const { isPreview, selection } = previewLineRecord(line);
      if (isPreview) {
        const packValid = selection?.mode !== "pack"
          || (Number.isSafeInteger(selection.packQty) && selection.packQty >= 2
            && Number.isSafeInteger(selection.quantity * selection.packQty));
        const quantity = selection && packValid ? selection.quantity : null;
        const name = line.itemNameSnapshot || selection?.name || "";
        const description = selection?.mode === "pack" && packValid
          ? `${name} (packs of ${selection.packQty})`.trim()
          : name;
        return { lineItemId: line.id, description, quantity };
      }
      return { lineItemId: line.id, description: line.itemNameSnapshot, quantity: line.quantity };
    });
  if (!lines.length && order.quantity) {
    lines.push({ lineItemId: order.id, description: order.title || null, quantity: order.quantity });
  }
  const validTotals = lines.every((line) => Number.isSafeInteger(line.quantity) && line.quantity > 0);
  const totalQuantity = validTotals ? lines.reduce((sum, line) => sum + line.quantity, 0) : null;
  return {
    lines,
    totalQuantity: totalQuantity != null && Number.isSafeInteger(totalQuantity) ? totalQuantity : null,
  };
}

/**
 * The name of the shop and the person at its counter, for the two roles that
 * meet there. The rider's phone prefills the signer's name from it; the
 * supplier app and Operations can show who was expected to sign.
 */
export function supplierContactFor(store, supplierId) {
  if (!store || !supplierId) return null;
  const profile = (store.supplierProfiles || []).find((candidate) => candidate.userId === supplierId);
  if (!profile) return null;
  return {
    shopName: String(profile.shopName || "").trim() || null,
    contactName: String(profile.contactName || "").trim() || null,
  };
}

/**
 * The client's name, for Operations and Super Admin only. It comes from the
 * user record the platform already stores. A blank name is null, so a queue
 * can say the name is unavailable instead of looking like there is no client.
 * Shops, riders, and the client do not receive this lookup.
 */
export function clientNameFor(store, clientId) {
  if (!store || !clientId) return null;
  const user = (store.users || []).find((row) => row.id === clientId);
  const name = typeof user?.name === "string" ? user.name.trim() : "";
  return name || null;
}

/*
 The two shapes the word "pickup" has carried.

 The older one meant the job never travelled: the client walked to the shop
 counter that printed it. That route was never finished, and the payment plans
 written for it are the only place it survives.

 The one the platform runs on now means the client collects at GRIDGO Office,
 so the job still travels -- a rider carries it from the shop to that counter.
 It ends on our own shelf rather than in anybody's hands, which is why it needs
 an ending of its own.
*/
const CONTAINED_PICKUP_PLANS = Object.freeze(["pickup_full_online", "pickup_downpayment_store"]);

export function isContainedPickup(order) {
  return order?.fulfillmentMode === "pickup" && CONTAINED_PICKUP_PLANS.includes(order?.paymentPlan);
}

/** A collected order: it travels to the office, and waits there to be claimed. */
export function carriedToOffice(order) {
  return order?.fulfillmentMode === "pickup" && order?.orderType !== "express" && order?.orderType !== "scan_copy" && !isContainedPickup(order);
}

/**
 * The client collects at the shop that printed it: an Express pickup (one
 * client, a group host, or a home printer), or the older contained pickup.
 * No rider is called and nothing goes to GRIDGO Office.
 */
export function collectedAtShop(order) {
  return order?.fulfillmentMode === "pickup" && !carriedToOffice(order);
}

/*
 The client's history, worded for where the job goes next.

 The plain projection names each step in GRIDGO's fixed words. Two steps depend
 on the route: on the newer handover a rider checks and packs a ready job, and an
 Express pickup is never given to a rider at all, so its client walks to the
 shop's counter (QA dev-voucherhistory-20261218). The words are chosen at read
 time, so every stored order, old or new, reads the same way.
*/
const SHOP_PICKUP_NOTES = Object.freeze({ ready_for_dispatch: "Ready for pickup at the shop" });
const RIDER_PACKING_NOTES = Object.freeze({
  supplier_self_qc: "Checking your finished order",
  ready_for_dispatch: "Ready for rider pickup",
});

export function clientProgressTimeline(order) {
  const timeline = publicProgressTimeline(order?.timeline);
  const packing = riderPackingFlow(order) ? RIDER_PACKING_NOTES : {};
  const notes = collectedAtShop(order) ? { ...packing, ...SHOP_PICKUP_NOTES } : packing;
  for (const entry of timeline) if (notes[entry.state]) entry.note = notes[entry.state];
  return timeline;
}

/*
 How much of an order-match checkout the client pays up front.

 The captain moved new orders to 100 percent on 2026-09-25 (gridgo-api#66):
 one QR transfer, one confirmation, and no balance to chase at the door or the
 counter. 75 stays selectable so the business can go back to 75/25 without a
 release. Each order snapshots the value at checkout, so changing the setting
 never touches an order already placed. Orders placed before the snapshot
 existed were all 75/25.
*/
export const DOWNPAYMENT_PERCENTS = Object.freeze([75, 100]);
export const DEFAULT_DOWNPAYMENT_PERCENT = 100;
const LEGACY_ORDER_MATCH_DOWNPAYMENT_PERCENT = 75;

/** The live setting; a settings row written before the field existed reads as 100. */
export function downpaymentPercentSetting(settings) {
  return settings?.downpaymentPercent ?? DEFAULT_DOWNPAYMENT_PERCENT;
}

/** The split this order was placed under, or null for an order with no checkout split. */
export function orderDownpaymentPercent(order) {
  if (Number.isInteger(order?.downpaymentPercent)) return order.downpaymentPercent;
  return order?.paymentPlan === "order_match_qr_75_25" ? LEGACY_ORDER_MATCH_DOWNPAYMENT_PERCENT : null;
}

/*
 An installment nobody owes anything on any more.

 `not_required` is the balance of a 100 percent order: there is nothing left to
 pay, so every gate that waits on the balance lets it through. It carries no
 payment allocations, so it never adds collected principal of its own.
*/
const SETTLED_PAYMENT_STATUSES = new Set(["confirmed", "not_required"]);

export function paymentSettled(payment) {
  return SETTLED_PAYMENT_STATUSES.has(payment?.status);
}

export class OperationalError extends Error {
  constructor(status, code, message, details = {}) {
    super(message);
    this.name = "OperationalError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

function fail(status, code, message, details) {
  throw new OperationalError(status, code, message, details);
}

function clone(value) {
  return value == null ? value : structuredClone(value);
}

function finiteMinor(value, field) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number < 0) {
    fail(400, "invalid_money", `${field} must be a non-negative integer in PHP minor units.`, { field });
  }
  return number;
}

function finiteBps(value, field, allowed = null) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < 0 || number > 10_000 || (allowed && !allowed.includes(number))) {
    fail(400, "invalid_basis_points", `${field} must be a supported whole-number basis-point rate.`, { field });
  }
  return number;
}

export function roundBps(valueMinor, rateBps) {
  const value = finiteMinor(valueMinor, "valueMinor");
  const rate = finiteBps(rateBps, "rateBps");
  const rounded = (BigInt(value) * BigInt(rate) + BPS_HALF) / BPS_DENOMINATOR;
  const result = Number(rounded);
  if (!Number.isSafeInteger(result)) {
    fail(400, "invalid_money", "The calculated money amount exceeds the safe API range.");
  }
  return result;
}

/** The rider rounds half-up; GRIDGO owns exactly the remaining centavos. */
export function deliverySplit(deliveryFeeMinor, riderCommissionBps) {
  const fee = finiteMinor(deliveryFeeMinor, "deliveryFeeMinor");
  const rate = finiteBps(riderCommissionBps, "riderCommissionBps");
  const riderPayoutMinor = roundBps(fee, rate);
  return { riderCommissionBps: rate, riderPayoutMinor, platformDeliveryShareMinor: fee - riderPayoutMinor };
}

/** How long a shop may stay silent on a watched production job, and how often GRIDGO says so. */
export function defaultProductionNudge() {
  return {
    enabled: true,
    afterValue: 4,
    afterUnit: "hours",
    repeatValue: 4,
    repeatUnit: "hours",
    maxCount: 3,
  };
}

export function defaultOperationalSettings() {
  return {
    supplierVerification: verificationSettings(),
    supplierOnboarding: supplierOnboardingSettings(),
    addProducts: addProductsSettings(),
    bigOrders: bigOrdersSettings(),
    scanAndCopy: scanCopySettings(),
    /** Knock, Clients waiting and shop profile release switches (api#583), all off. */
    ...releaseSwitches(),
    areaPriceGuides: [],
    riderPacksMinimumBuilds: riderPacksMinimumBuilds(),
    foundingTesterLaunchAt: null,
    testerMonthlyBudgetMinor: null,
    testerSignupFormUrlTemplate: null,
    inviteLinkBaseUrl: null,
    operatingHours: defaultOperatingHours(),
    expressRates: expressRates(),
    expressDeliveryMinimumMinor: expressDeliveryMinimumMinor(),
    ...expressAskPriceDefaults,
    ...expressPriceLoweringDefaults,
    ...expressReplacementDefaults,
    paymentGatewayDisplayName: paymentGatewayDisplayName(),
    expressLightColourMaxBps: 2500,
    orderChatCloseAfterPickupHours: 24,
    groupPaymentTimeoutMinutes: 10,
    serviceFeeRateBps: 1_000,
    organizationDiscountRateBps: 500,
    riderCommissionBps: 8_000,
    riderCommissionFreeEnabled: riderCommissionFreeEnabled(),
    shopMoney: {...shopMoneySettings(),launchedAt:new Date().toISOString()},
    riderOfferTimeoutSeconds: 30,
    shopTeamJoinQrRefreshSeconds: 60,
    cash: { enabled: false, limitMinor: 150000, noShowWaitSeconds: 600 },
    clientRiderLocationRevealDistanceMeters: 1_000, // Deprecated; no longer controls visibility.
    riderLocationRefreshIntervalSeconds: 20,
    riderLocationStaleAfterSeconds: 120,
    downpaymentPercent: DEFAULT_DOWNPAYMENT_PERCENT,
    /** GRIDGO's cover for a dearer substitute shop, in bps of the original service fee. */
    shopMoveCoverBps: DEFAULT_SHOP_MOVE_COVER_BPS,
    /** Days a sampled batch keeps the shop's old price list after the sample reaches the client. */
    sampleBatchHoldDays: 14,
    hubPickup: hubPickupSettings(),
    hubPickupEnabled: false,
    handoverOtpEnabled: false,
    /** Names the fee on client checkout. The pesos stay inside Printing either way. */
    serviceFeeVisibleToClient: true,
    /**
     * Whether a client may file a new printed-invoice request.
     * Off until Super Admin turns it on. A request already on file stays.
     */
    physicalInvoiceRequestsEnabled: false,
    /**
     * Whether checkout refuses a hardbound or binding line without its cover
     * choice and spine. Off until the client release that sends it reaches
     * coverage; released builds cannot send it.
     */
    coverSpineRequired: false,
    /**
     * Finance: whether a shop must attach its scanned invoice/receipt
     * (`supplier_invoice`) before the order becomes Ready for rider pickup.
     * Off until Super Admin turns it on. Never an official GRIDGO receipt.
     */
    shopReceiptScanRequired: false,
    /**
     * Express delivery: whether the rider's pickup checks wait until the shop
     * has entered the rider's 6-digit PIN. Off until the rider and supplier
     * releases that show the PIN step reach coverage.
     */
    expressRiderPinRequired: false,
    /** Enable only after every API/mail consumer supports per-app early access. */
    shopEarlyAccessEnabled: false,
    /** Days a published quote's options stay acceptable (docs/QUOTE_REQUESTS_API.md). */
    quoteValidityDays: 7,
    clientShopChatContactThreshold: 3,
    savedFilesLimitBytes: DEFAULT_SAVED_FILES_LIMIT_BYTES,
    approvalProofRequired: false,
    issueWindowHours: 24,
    productionNudge: defaultProductionNudge(),
    productionPenalty: defaultProductionPenalty(),
    seasonWindowPush: { enabled: false, version: 1 },
    /** Recommended resolution and colour per product type. Warnings only; Super Admin edits it. */
    artworkGuidance: defaultArtworkGuidance(),
    colourDetection: colourSettings(),
    deliveryFeeBands: [
      { zone: "nearby", label: "Nearby", maxDistanceMeters: 5_000, feeMinor: 8_900 },
      { zone: "away", label: "Away", maxDistanceMeters: 10_000, feeMinor: 14_900 },
      { zone: "long_distance", label: "Long Distance", maxDistanceMeters: 15_000, feeMinor: 22_900 },
      { zone: "out_of_zone", label: "Out of Zone", maxDistanceMeters: null, baseFeeMinor: 4_000, perKmMinor: 1_500 },
    ],
  };
}

export function validateOperationalSettings(settings) {
  validateExpressDisplaySettings(settings, fail);
  for (const key of Object.keys(expressAskPriceDefaults)) {
    if (Object.hasOwn(settings, key) && typeof settings[key] !== 'boolean') fail(400, 'invalid_express_ask_price_settings');
  }
  for (const key of Object.keys(expressPriceLoweringDefaults)) {
    if (Object.hasOwn(settings, key) && typeof settings[key] !== 'boolean') fail(400, 'invalid_express_price_lowering_settings');
  }
  for (const key of Object.keys(expressReplacementDefaults)) {
    if (Object.hasOwn(settings, key) && typeof settings[key] !== 'boolean') fail(400, 'invalid_express_file_replacement_settings');
  }
  validateSupplierOnboardingSettings(settings);
  validateAddProductsSettings(settings);
  validateBigOrdersSettings(settings);
  validateScanCopySettings(settings);
  validateReleaseSwitches(settings);
  validateShopMoneySettings(settings);
  validateVerificationSettings(settings);
  validateHomeSettings(settings);
  if (settings?.orderChatCloseAfterPickupHours !== undefined && (!Number.isInteger(settings.orderChatCloseAfterPickupHours) || settings.orderChatCloseAfterPickupHours < 1 || settings.orderChatCloseAfterPickupHours > 168)) fail(400, 'invalid_order_chat_lifetime', 'Choose 1 to 168 hours.');
  validateExpressRates(Object.hasOwn(settings || {}, 'expressRates') ? settings.expressRates : expressRates());
  validateCashSettings(settings);
  if (settings.shopTeamJoinQrRefreshSeconds !== undefined && (!Number.isInteger(settings.shopTeamJoinQrRefreshSeconds)
      || settings.shopTeamJoinQrRefreshSeconds < 15 || settings.shopTeamJoinQrRefreshSeconds > 300)) {
    fail(400, 'invalid_shop_join_qr_refresh', 'Choose an integer from 15 to 300 seconds.');
  }
  if (settings.riderOfferTimeoutSeconds !== undefined && (!Number.isInteger(settings.riderOfferTimeoutSeconds)
      || settings.riderOfferTimeoutSeconds < 10 || settings.riderOfferTimeoutSeconds > 120)) {
    fail(400, 'invalid_rider_offer_timeout', 'Set the rider offer countdown to an integer from 10 to 120 seconds.');
  }
  if (settings?.riderPacksMinimumBuilds !== undefined) validateRiderPacksMinimumBuilds(settings.riderPacksMinimumBuilds, fail);
  if (settings?.clientShopChatContactThreshold !== undefined && (!Number.isSafeInteger(settings.clientShopChatContactThreshold) || settings.clientShopChatContactThreshold < 1 || settings.clientShopChatContactThreshold > 20)) {
    fail(400, 'invalid_chat_contact_threshold', 'Choose an integer between 1 and 20.');
  }
  if (settings?.expressLightColourMaxBps !== undefined && (!Number.isSafeInteger(settings.expressLightColourMaxBps) || settings.expressLightColourMaxBps<0 || settings.expressLightColourMaxBps>10000)) fail(400,'invalid_express_light_colour_threshold','Choose a Light colour threshold from 0 to 10000 basis points.');
  if (settings?.colourDetection !== undefined) validateColourSettings(settings.colourDetection);
  if (settings.serviceFeeSchedule) validateFeeSchedule(settings.serviceFeeSchedule);
  if (settings.scheduledServiceFee) {
    validateFeeSchedule(settings.scheduledServiceFee);
    if (!Number.isFinite(Date.parse(settings.scheduledServiceFee.effectiveFrom))) fail(400, 'invalid_service_fee_effective_from', 'Use an ISO timestamp.');
  }
  for (const [field, min, max] of [
    ['riderLocationRefreshIntervalSeconds', 15, 30],
    ['riderLocationStaleAfterSeconds', 30, 600],
  ]) {
    if (settings?.[field] !== undefined && (!Number.isSafeInteger(settings[field]) || settings[field] < min || settings[field] > max)) {
      fail(400, 'invalid_rider_tracking_setting', `${field} must be a whole number from ${min} to ${max} seconds.`, { field });
    }
  }
  if (settings?.operatingHours !== undefined) validateOperatingHours(settings.operatingHours);
  if (settings?.clientRiderLocationRevealDistanceMeters !== undefined &&
      (!Number.isSafeInteger(settings.clientRiderLocationRevealDistanceMeters) || settings.clientRiderLocationRevealDistanceMeters <= 0)) {
    fail(400, "invalid_rider_location_reveal_distance", "Set the client rider location reveal distance to a positive whole number of meters.", { field: "clientRiderLocationRevealDistanceMeters" });
  }
  if (settings?.hubPickupEnabled !== undefined && typeof settings.hubPickupEnabled !== "boolean") {
    fail(400, "invalid_hub_pickup_enabled", "hubPickupEnabled must be a boolean.");
  }
  if (settings?.handoverOtpEnabled !== undefined && typeof settings.handoverOtpEnabled !== 'boolean') {
    fail(400, 'invalid_handover_otp_setting', 'handoverOtpEnabled must be a boolean.');
  }
  if (settings?.hubPickup !== undefined) validateHubPickup(settings.hubPickup, fail);
  if (settings?.productionPenalty !== undefined) validateProductionPenalty(settings.productionPenalty);
  validateShopMoveCoverBps(settings?.shopMoveCoverBps, fail);
  if (settings?.sampleBatchHoldDays !== undefined
      && (!Number.isInteger(settings.sampleBatchHoldDays) || settings.sampleBatchHoldDays < 1 || settings.sampleBatchHoldDays > 90)) {
    fail(400, "invalid_sample_batch_hold_days", "Hold a sampled batch price for a whole number of days from 1 to 90.", { field: "sampleBatchHoldDays" });
  }
  const serviceFeeRateBps = settings?.serviceFeeRateBps;
  if (!Number.isInteger(serviceFeeRateBps) || serviceFeeRateBps < 0 || serviceFeeRateBps > 10_000) {
    fail(
      400,
      "invalid_service_fee_rate",
      "Set the client service-fee rate to a whole number from 0 to 10,000 basis points.",
      { field: "serviceFeeRateBps" },
    );
  }
  validateOrganizationFee(settings);
  if (
    settings?.serviceFeeVisibleToClient !== undefined &&
    typeof settings.serviceFeeVisibleToClient !== "boolean"
  ) {
    fail(
      400,
      "invalid_service_fee_visibility",
      "serviceFeeVisibleToClient must be a JSON boolean.",
      { field: "serviceFeeVisibleToClient" },
    );
  }
  if (
    settings?.physicalInvoiceRequestsEnabled !== undefined &&
    typeof settings.physicalInvoiceRequestsEnabled !== "boolean"
  ) {
    fail(
      400,
      "invalid_physical_invoice_requests",
      "physicalInvoiceRequestsEnabled must be a JSON boolean.",
      { field: "physicalInvoiceRequestsEnabled" },
    );
  }
  if (settings?.approvalProofRequired !== undefined && typeof settings.approvalProofRequired !== "boolean") {
    fail(400, "invalid_approval_proof_required", "approvalProofRequired must be a JSON boolean.");
  }
  if (settings?.coverSpineRequired !== undefined && typeof settings.coverSpineRequired !== "boolean") {
    fail(400, "invalid_cover_spine_required", "coverSpineRequired must be a JSON boolean.", { field: "coverSpineRequired" });
  }
  if (settings?.expressRiderPinRequired !== undefined && typeof settings.expressRiderPinRequired !== "boolean") {
    fail(400, "invalid_express_rider_pin_required", "expressRiderPinRequired must be a JSON boolean.", { field: "expressRiderPinRequired" });
  }
  if (settings?.shopReceiptScanRequired !== undefined && typeof settings.shopReceiptScanRequired !== "boolean") {
    fail(400, "invalid_shop_receipt_scan_required", "shopReceiptScanRequired must be a JSON boolean.", { field: "shopReceiptScanRequired" });
  }
  if (settings?.shopEarlyAccessEnabled !== undefined && typeof settings.shopEarlyAccessEnabled !== 'boolean') {
    fail(400, 'invalid_shop_early_access_enabled', 'shopEarlyAccessEnabled must be a JSON boolean.', { field: 'shopEarlyAccessEnabled' });
  }
  const quoteValidity = settings?.quoteValidityDays;
  if (quoteValidity !== undefined && (!Number.isSafeInteger(quoteValidity) || quoteValidity < 1 || quoteValidity > 90)) {
    fail(400, "invalid_quote_validity_days", "quoteValidityDays must be a whole number of days from 1 to 90.", { field: "quoteValidityDays" });
  }
  const riderCommissionBps = settings?.riderCommissionBps;
  if (settings?.riderCommissionFreeEnabled !== undefined && typeof settings.riderCommissionFreeEnabled !== 'boolean') {
    fail(400, 'invalid_rider_commission_free_enabled', 'riderCommissionFreeEnabled must be a JSON boolean.', { field: 'riderCommissionFreeEnabled' });
  }
  if (riderCommissionBps !== undefined && (!Number.isInteger(riderCommissionBps)
      || riderCommissionBps < 0 || riderCommissionBps > 10_000)) {
    fail(400, "invalid_rider_commission_rate",
      "Set the rider share to a whole number from 0 to 10,000 basis points.",
      { field: "riderCommissionBps" });
  }
  if (settings?.foundingTesterLaunchAt != null && (typeof settings.foundingTesterLaunchAt !== 'string'
    || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(settings.foundingTesterLaunchAt)
    || !Number.isFinite(Date.parse(settings.foundingTesterLaunchAt))
    || new Date(settings.foundingTesterLaunchAt).toISOString() !== settings.foundingTesterLaunchAt.replace(/(?<=:\d{2})Z$/, '.000Z'))) {
    fail(400, 'invalid_founding_tester_launch_at', 'Use a UTC ISO timestamp or null.');
  }
  if (settings?.testerMonthlyBudgetMinor != null && (!Number.isSafeInteger(settings.testerMonthlyBudgetMinor) || settings.testerMonthlyBudgetMinor < 0)) {
    fail(400, 'invalid_tester_monthly_budget', 'Use nonnegative integer centavos or null.');
  }
  if (settings?.testerSignupFormUrlTemplate != null) {
    const template = settings.testerSignupFormUrlTemplate;
    let valid = typeof template === 'string' && template.length <= 2048 && template.split('{code}').length === 2;
    try {
      const parsed = new URL(valid ? template : '');
      valid = valid && parsed.protocol === 'https:' && !parsed.username && !parsed.password
        && parsed.search.includes('{code}');
    } catch { valid = false; }
    if (!valid) fail(400, 'invalid_tester_signup_form_url', 'Use an HTTPS form URL with one {code} query placeholder, or null.');
  }
  if (settings?.inviteLinkBaseUrl != null && !validInviteLinkBaseUrl(settings.inviteLinkBaseUrl)) {
    fail(400, 'invalid_invite_link_base_url', 'Use an HTTPS address without a code, credentials or #fragment, or null.');
  }
  const downpaymentPercent = settings?.downpaymentPercent;
  if (settings?.savedFilesLimitBytes !== undefined
      && (!Number.isSafeInteger(settings.savedFilesLimitBytes) || settings.savedFilesLimitBytes < 0)) {
    fail(400, 'invalid_saved_files_limit', 'Set My files storage to a nonnegative whole number of bytes.', { field: 'savedFilesLimitBytes' });
  }
  if (downpaymentPercent !== undefined && !DOWNPAYMENT_PERCENTS.includes(downpaymentPercent)) {
    fail(400, "invalid_downpayment_percent",
      "Set the checkout downpayment to 75 or 100 percent.",
      { field: "downpaymentPercent", allowed: [...DOWNPAYMENT_PERCENTS] });
  }
  if (settings?.pricingFixedCostsMinor != null && (!Number.isSafeInteger(settings.pricingFixedCostsMinor) || settings.pricingFixedCostsMinor < 0)) {
    fail(400, "invalid_pricing_fixed_costs", "Set monthly fixed costs to a whole number of centavos, or leave them unset.", { field: "pricingFixedCostsMinor" });
  }
  if (settings?.pricingPaymentFeeBps != null && (!Number.isInteger(settings.pricingPaymentFeeBps) || settings.pricingPaymentFeeBps < 0 || settings.pricingPaymentFeeBps > 10_000)) {
    fail(400, "invalid_pricing_payment_fee", "Set the payment-fee percentage to a whole number from 0 to 10,000 basis points, or leave it unset.", { field: "pricingPaymentFeeBps" });
  }
  const issueWindowHours = settings?.issueWindowHours;
  if (!Number.isInteger(issueWindowHours) || issueWindowHours < 1 || issueWindowHours > 720) {
    fail(
      400,
      "invalid_issue_window",
      "Set the issue window to a whole number from 1 to 720 hours, then try again.",
      { field: "issueWindowHours" },
    );
  }
  const bands = settings?.deliveryFeeBands;
  const canonical = defaultOperationalSettings().deliveryFeeBands;
  if (!Array.isArray(bands) || bands.length !== canonical.length) {
    fail(400, "invalid_delivery_fee_bands", "Set all four delivery zones in order, ending with Out of Zone.");
  }
  for (let index = 0; index < bands.length; index += 1) {
    const band = bands[index];
    const expected = canonical[index];
    if (band?.zone !== expected.zone || band?.label !== expected.label
        || (band.zone === "out_of_zone" && band.maxDistanceMeters !== null)) {
      fail(400, "invalid_delivery_fee_bands", "Keep the four fixed zone keys and labels in order, with a null Out of Zone maximum.");
    }
    if (band.zone !== "out_of_zone") {
      const field = `deliveryFeeBands[${index}].maxDistanceMeters`;
      if (!Number.isInteger(band.maxDistanceMeters) || band.maxDistanceMeters <= 0 || band.maxDistanceMeters > 100_000) {
        fail(400, "invalid_delivery_zone_limit", "Set each zone limit to a whole number of metres from 1 to 100,000 (100 km).", { field });
      }
      if (index > 0 && band.maxDistanceMeters <= bands[index - 1].maxDistanceMeters) {
        fail(400, "delivery_zone_limits_not_increasing", "Nearby, Away, and Long Distance limits must be strictly increasing.", { field });
      }
    }
    const fields = band.zone === "out_of_zone" ? ["baseFeeMinor", "perKmMinor"] : ["feeMinor"];
    for (const field of fields) {
      if (!Number.isSafeInteger(band[field]) || band[field] < 0) {
        fail(400, "invalid_money",
          `deliveryFeeBands[${index}].${field} must be a non-negative safe integer in PHP minor units.`,
          { field: `deliveryFeeBands[${index}].${field}` });
      }
    }
  }
  if (settings?.productionNudge !== undefined) validateProductionNudge(settings.productionNudge);
  return true;
}

function validateProductionNudge(nudge) {
  if (!nudge || typeof nudge !== "object" || Array.isArray(nudge)) {
    fail(
      400,
      "invalid_production_nudge",
      "productionNudge must be an object with enabled, a wait, a repeat, and a stop count.",
      { field: "productionNudge" },
    );
  }
  if (typeof nudge.enabled !== "boolean") {
    fail(
      400,
      "invalid_production_nudge",
      "productionNudge.enabled must be a JSON boolean.",
      { field: "productionNudge.enabled" },
    );
  }
  validateNudgeUnit(nudge.afterUnit, "productionNudge.afterUnit");
  validateNudgeUnit(nudge.repeatUnit, "productionNudge.repeatUnit");
  validateNudgeSpan(nudge.afterValue, nudge.afterUnit, "productionNudge.afterValue");
  validateNudgeSpan(nudge.repeatValue, nudge.repeatUnit, "productionNudge.repeatValue");
  if (!Number.isInteger(nudge.maxCount) || nudge.maxCount < 1 || nudge.maxCount > 10) {
    fail(
      400,
      "invalid_production_nudge",
      "productionNudge.maxCount must be a whole number from 1 to 10, including the first reminder.",
      { field: "productionNudge.maxCount" },
    );
  }
}

const NUDGE_SPAN = {
  seconds: { max: 3600, label: "seconds" },
  minutes: { max: 1440, label: "minutes" },
  hours: { max: 720, label: "hours" },
  days: { max: 30, label: "days" },
};

function validateNudgeUnit(unit, field) {
  if (!Object.hasOwn(NUDGE_SPAN, unit)) {
    fail(
      400,
      "invalid_production_nudge",
      `${field} must be "seconds", "minutes", "hours", or "days".`,
      { field },
    );
  }
}

function validateNudgeSpan(value, unit, field) {
  const span = NUDGE_SPAN[unit];
  if (!span || !Number.isInteger(value) || value < 1 || value > span.max) {
    const max = span?.max ?? 720;
    const unitLabel = span?.label ?? "hours";
    fail(
      400,
      "invalid_production_nudge",
      `${field} must be a whole number from 1 to ${max} ${unitLabel}.`,
      { field },
    );
  }
}

function radians(degrees) {
  return (degrees * Math.PI) / 180;
}

export function distanceMetersBetween(pickup, dropoff) {
  for (const [field, point] of [["pickup", pickup], ["dropoff", dropoff]]) {
    if (!point || !Number.isFinite(Number(point.lat)) || !Number.isFinite(Number(point.lng))) {
      fail(
        409,
        "location_required",
        `Add valid ${field} coordinates before GRIDGO calculates the delivery fee.`,
        { field },
      );
    }
  }
  const earthRadiusMeters = 6_371_000;
  const lat1 = radians(Number(pickup.lat));
  const lat2 = radians(Number(dropoff.lat));
  const deltaLat = lat2 - lat1;
  const deltaLng = radians(Number(dropoff.lng) - Number(pickup.lng));
  const a = Math.sin(deltaLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(deltaLng / 2) ** 2;
  return Math.round(earthRadiusMeters * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a)));
}

function deliveryBandForDistance(distanceMeters, settings) {
  validateOperationalSettings(settings);
  const distance = Number(distanceMeters);
  if (!Number.isFinite(distance) || distance < 0) {
    fail(400, "invalid_delivery_distance", "Delivery distance must be a non-negative number of metres.");
  }
  const band = settings.deliveryFeeBands.find(
    (candidate) => candidate.maxDistanceMeters === null || distance <= candidate.maxDistanceMeters,
  );
  return band;
}

/** Labels and pricing resolve through exactly the same inclusive band lookup. */
export function distanceZoneForDistance(distanceMeters, settings) {
  const band = deliveryBandForDistance(distanceMeters, settings);
  return { key: band.zone, label: band.label };
}

export function deliveryFeeForDistance(distanceMeters, settings) {
  const band = deliveryBandForDistance(distanceMeters, settings);
  if (band.zone !== "out_of_zone") return band.feeMinor;
  const kilometres = Math.ceil(Number(distanceMeters) / 1_000);
  if (!Number.isSafeInteger(kilometres)) {
    fail(400, "invalid_delivery_distance", "Delivery distance exceeds the supported range.");
  }
  const fee = BigInt(band.baseFeeMinor) + BigInt(band.perKmMinor) * BigInt(kilometres);
  if (fee > BigInt(Number.MAX_SAFE_INTEGER)) {
    fail(400, "invalid_money", "Delivery fee exceeds the supported safe-integer range.", { field: "deliveryFeeMinor" });
  }
  return Number(fee);
}

export function calculateOrderMoney({
  organizationEligible = false,
  memberPerkMinor = 0,
  supplierSubtotalMinor,
  fulfillmentMode,
  paymentPlan,
  supplierDownpaymentRateBps,
  pickup,
  dropoff,
  distanceMeters,
  settings,
}) {
  validateOperationalSettings(settings);
  const supplierSubtotal = finiteMinor(supplierSubtotalMinor, "supplierSubtotalMinor");
  const schedule = feeSchedule(settings);
  const serviceFeeRateBps = schedule.version === 1 ? schedule.rateBps : null;
  const fee = organizationFeeMoney(supplierSubtotal, settings, organizationEligible && !memberPerkMinor);
  // The member perk is GRIDGO's own money: it can only lower the service fee.
  if (finiteMinor(memberPerkMinor, "memberPerkMinor") > fee.serviceFeeMinor) fail(400, "invalid_money", "A member perk cannot exceed the service fee.", { field: "memberPerkMinor" });
  if (memberPerkMinor) Object.assign(fee, { memberPerkMinor, serviceFeeMinor: fee.serviceFeeMinor - memberPerkMinor });
  const { serviceFeeMinor } = fee;
  const allowedPlans = new Set(["delivery_online", "pickup_full_online", "pickup_downpayment_store"]);
  if (!allowedPlans.has(paymentPlan)) {
    fail(400, "invalid_payment_plan", "Choose one of the payment plans offered for this quote.");
  }
  if (!new Set(["delivery", "pickup"]).has(fulfillmentMode)) {
    fail(400, "invalid_fulfillment_mode", "Choose delivery or pickup for this quote.");
  }

  let rate;
  let resolvedDistance = 0;
  let deliveryFeeMinor = 0;
  if (paymentPlan === "delivery_online") {
    if (fulfillmentMode !== "delivery") fail(400, "invalid_payment_plan", "Delivery requires the delivery online plan.");
    rate = finiteBps(supplierDownpaymentRateBps, "supplierDownpaymentRateBps", [0, 2_500, 5_000]);
    resolvedDistance = distanceMeters == null ? distanceMetersBetween(pickup, dropoff) : Math.round(Number(distanceMeters));
    deliveryFeeMinor = deliveryFeeForDistance(resolvedDistance, settings);
  } else if (paymentPlan === "pickup_full_online") {
    if (fulfillmentMode !== "pickup") fail(400, "invalid_payment_plan", "Pickup full-online requires pickup fulfillment.");
    rate = 10_000;
  } else {
    if (fulfillmentMode !== "pickup") fail(400, "invalid_payment_plan", "Pickup at-store payment requires pickup fulfillment.");
    rate = finiteBps(supplierDownpaymentRateBps, "supplierDownpaymentRateBps", [2_500, 5_000]);
  }

  const initialSupplierPrincipalMinor = roundBps(supplierSubtotal, rate);
  const supplierRemainderMinor = supplierSubtotal - initialSupplierPrincipalMinor;
  const initialOnlineMinor = initialSupplierPrincipalMinor + serviceFeeMinor;
  const finalOnlineMinor = paymentPlan === "delivery_online" ? supplierRemainderMinor + deliveryFeeMinor : 0;
  const directStoreDueMinor = paymentPlan === "pickup_downpayment_store" ? supplierRemainderMinor : 0;
  const totalMinor = supplierSubtotal + serviceFeeMinor + deliveryFeeMinor;
  const onlineDueMinor = initialOnlineMinor + finalOnlineMinor;
  const supplierPlatformPayoutMinor = supplierSubtotal - directStoreDueMinor;

  for (const [field, amount] of Object.entries({
    serviceFeeMinor,
    deliveryFeeMinor,
    totalMinor,
    initialOnlineMinor,
    finalOnlineMinor,
    directStoreDueMinor,
    onlineDueMinor,
    supplierPlatformPayoutMinor,
  })) finiteMinor(amount, field);

  return {
    supplierSubtotalMinor: supplierSubtotal,
    ...fee,
    subtotalMinor: supplierSubtotal,
    serviceFeeRateBps,
    serviceFeeMinor,
    ...deliverySplit(deliveryFeeMinor, settings.riderCommissionBps ?? 8_000),
    deliveryDistanceMeters: resolvedDistance,
    deliveryFeeMinor,
    totalMinor,
    fulfillmentMode,
    paymentPlan,
    supplierDownpaymentRateBps: rate,
    initialSupplierPrincipalMinor,
    supplierRemainderMinor,
    initialOnlineMinor,
    finalOnlineMinor,
    onlineDueMinor,
    directStoreDueMinor,
    supplierPlatformPayoutMinor,
    supplierEarningsMinor: supplierSubtotal,
  };
}

function componentLine(component, amountMinor) {
  const labels = {
    supplier_principal: "Supplier principal",
    service_fee: "GRIDGO service fee",
    delivery_pass_through: "Delivery fee",
  };
  return { component, label: labels[component], amountMinor };
}

export function createPaymentSchedule(money) {
  const initialLines = [
    componentLine("supplier_principal", money.initialSupplierPrincipalMinor),
    componentLine("service_fee", money.serviceFeeMinor),
  ];
  const payments = {
    initial: {
      amountMinor: money.initialOnlineMinor,
      method: "qr_manual",
      status: "not_submitted",
      label: "Initial online payment",
      supplierPrincipalRateBps: money.supplierDownpaymentRateBps,
      percent: money.supplierDownpaymentRateBps / 100,
      componentLines: clone(initialLines),
      reference: null,
      submittedAt: null,
      confirmedAt: null,
      confirmedBy: null,
      confirmationSource: null,
      rejectedAt: null,
      rejectedBy: null,
      rejectionReason: null,
    },
  };
  const paymentAllocations = initialLines.map(({ component, amountMinor }) => ({ paymentCode: "initial", component, amountMinor }));
  if (money.paymentPlan === "delivery_online") {
    const finalLines = [
      componentLine("supplier_principal", money.supplierRemainderMinor),
      componentLine("delivery_pass_through", money.deliveryFeeMinor),
    ];
    payments.final_online = {
      amountMinor: money.finalOnlineMinor,
      method: "qr_manual",
      status: "not_submitted",
      label: "Final online payment",
      supplierPrincipalRateBps: 10_000 - money.supplierDownpaymentRateBps,
      percent: (10_000 - money.supplierDownpaymentRateBps) / 100,
      componentLines: clone(finalLines),
      reference: null,
      submittedAt: null,
      confirmedAt: null,
      confirmedBy: null,
      confirmationSource: null,
      rejectedAt: null,
      rejectedBy: null,
      rejectionReason: null,
    };
    paymentAllocations.push(...finalLines.map(({ component, amountMinor }) => ({ paymentCode: "final_online", component, amountMinor })));
  }
  return { payments, paymentAllocations };
}

export function estimatePriceRange({ supplierSubtotalCandidatesMinor }) {
  const candidates = (supplierSubtotalCandidatesMinor || [])
    .map((value) => Number(value))
    .filter((value) => Number.isSafeInteger(value) && value > 0);
  if (!candidates.length) candidates.push(10_000);
  const supplierMin = Math.min(...candidates);
  const supplierMax = Math.max(...candidates);
  return {
    supplierSubtotalMinMinor: supplierMin,
    supplierSubtotalMaxMinor: supplierMax,
    serviceFeeStatus: "calculated_at_quote_acceptance",
    deliveryFeeStatus: "pending_supplier_assignment",
  };
}

/*
 The stages a shop is paid across.

 Not one payment at the end: a shop that has started the run has committed its
 material, and waiting for a rider to finish before any of it arrives is what
 makes a small press fund GRIDGO's float. The shares are the captain's, against
 the shop's own price, and live in `src/payout-plan.js`.

 The last stage takes the rounding remainder so the stages always sum to
 exactly what the shop is owed. It is the last to move, so a stray centavo
 there can never overpay an earlier release.
*/
export const PAYOUT_STAGES = PAYOUT_PLANS[CURRENT_PAYOUT_PLAN_VERSION].stages;

export function createPayoutMilestones(money, { version = CURRENT_PAYOUT_PLAN_VERSION } = {}) {
  const plan = PAYOUT_PLANS[version];
  if (!plan) throw new TypeError(`unknown payout plan version ${version}`);
  const payoutBase = finiteMinor(money?.supplierPlatformPayoutMinor, "supplierPlatformPayoutMinor");
  let allocated = 0;
  return plan.stages.map((stage, index) => {
    const last = index === plan.stages.length - 1;
    const amountMinor = last ? payoutBase - allocated : roundBps(payoutBase, stage.shareBps);
    allocated += amountMinor;
    return {
      code: stage.code,
      sharePercent: stage.shareBps / 100,
      amountMinor,
      status: "pending_pof",
      pofFileIds: [],
      releasedAt: null,
      releasedBy: null,
    };
  });
}

/**
 * Snapshot the current payout plan onto an order being committed.
 *
 * The version and the stages move together: the database refuses stages that
 * do not match the version stored beside them.
 */
export function snapshotPayoutPlan(order, money = order) {
  order.payoutPlanVersion = order.orderType === "express" ? 4 : CURRENT_PAYOUT_PLAN_VERSION;
  order.shopHandoverVersion = 2;
  order.payoutMilestones = createPayoutMilestones(money, { version: order.payoutPlanVersion });
  return order.payoutMilestones;
}

/*
 The rider's delivery evidence is the escrow plan's delivery proof.

 Recording delivery already demands a ready photo or signature the rider
 attached; asking the rider to file the same picture a second time as a Proof
 of Fulfilment only leaves the delivered share waiting on a step nobody takes.
 Legacy four-stage orders keep their own rule: the rider files the delivered
 proof and retention inherits it.

 The rider app also files the same capture as the delivered proof before this
 runs, so the delivery photo is listed only when it is a different picture.
*/
export function recordDeliveryProof(order, fileId, files = []) {
  if (payoutPlanVersionOf(order) === LEGACY_PAYOUT_PLAN_VERSION || !fileId) return;
  const delivered = (order.payoutMilestones || []).find((item) => item.code === "delivered");
  if (!delivered) return;
  addStageProof(delivered, fileId, files);
  if (delivered.status === "pending_pof") delivered.status = "pof_attached";
}

export function collectedSupplierPrincipalMinor(order) {
  if (isReviewData(order)) return 0;
  const confirmedPayments = new Set(
    Object.entries(order?.payments || {})
      .filter(([, payment]) => payment?.status === "confirmed")
      .map(([code]) => code),
  );
  return (order?.paymentAllocations || [])
    .filter(
      (allocation) => allocation.component === "supplier_principal" && confirmedPayments.has(allocation.paymentCode),
    )
    .reduce((sum, allocation) => sum + finiteMinor(allocation.amountMinor, "allocation.amountMinor"), 0) + collectedVoucherFundingMinor(order, "supplier_principal");
}

/** Shared collected delivery attribution for reporting and refund revenue. */
export function collectedDeliveryForOrder(order) {
  const originalSplit = deliverySplit(order.deliveryFeeMinor ?? 0, order.riderCommissionBps ?? 10_000);
  const cashMinor = (order.paymentAllocations || [])
    .filter(row => row.component === 'delivery_pass_through' && order.payments?.[row.paymentCode]?.status === 'confirmed')
    .reduce((sum, row) => sum + finiteMinor(row.amountMinor, 'allocation.amountMinor'), 0);
  const extraMinor = deliveryPinCollectedMinor(order);
  const baseSplit = deliverySplit(cashMinor, originalSplit.riderCommissionBps);
  const fundedDeliveryMinor = collectedVoucherFundingMinor(order, 'delivery_pass_through');
  const fundedRiderMinor = order.coversOrderTotal ? Math.min(order.gridgoRiderTopupMinor || 0, fundedDeliveryMinor) : 0;
  if (order.coversOrderTotal) {
    const baseFunds = cashMinor + fundedRiderMinor;
    baseSplit.riderPayoutMinor = Math.min(originalSplit.riderPayoutMinor, baseFunds);
    baseSplit.platformDeliveryShareMinor = baseFunds - baseSplit.riderPayoutMinor;
  }
  const extraSplit = deliverySplit(extraMinor, originalSplit.riderCommissionBps);
  if (order.coversOrderTotal && extraMinor > 0) {
    // The difference of two rounded entitlements may differ from rounding the fee delta.
    extraSplit.riderPayoutMinor = order.deliveryPin.change.riderDifferenceMinor ?? extraSplit.riderPayoutMinor;
    extraSplit.platformDeliveryShareMinor = extraMinor - extraSplit.riderPayoutMinor;
  }
  return { collectedMinor: cashMinor + extraMinor, fundedRiderMinor,
    riderCollectedMinor: baseSplit.riderPayoutMinor + extraSplit.riderPayoutMinor,
    platformCollectedMinor: baseSplit.platformDeliveryShareMinor + extraSplit.platformDeliveryShareMinor };
}

export function moneyReportingForOrder(order, store = null) {
  const settlement = refundSettlementFor(store, order);
  const deductionsMinor = orderPenaltyMinor(order);
  const replacement = paidReplacementTotals(order);
  // A substitute shop is paid on its own price; GRIDGO's cover comes out of its service fee.
  const shopMove = shopMoveTotals(order);
  const entitlementMinor = settlement?.shopEntitlementMinor ?? Math.max(0, (order.supplierSubtotalMinor || 0) + supplementTotals(store, order).principalMinor - deductionsMinor + shopMove.priceAdjustmentMinor);
  const refundedPrincipalMinor = (store?.refundSettlements || []).filter((row) => row.orderId === order.id)
    .reduce((sum, row) => sum + row.principalMinor, 0);
  const releasedThroughPlatformMinor = [...(order.payoutMilestones || []), ...supplierRefundPayouts(store, order), ...changePayoutsFor(store, order).map(row => ({ ...row, status: "released" }))]
    .filter((milestone) => milestone.status === "released")
    .reduce((sum, milestone) => sum + finiteMinor(milestone.amountMinor, "milestone.amountMinor"), 0);
  const collectedComponent = (component) => (order.paymentAllocations || [])
    .filter((allocation) => allocation.component === component
      && order.payments?.[allocation.paymentCode]?.status === "confirmed")
    .reduce((sum, allocation) => sum + finiteMinor(allocation.amountMinor, "allocation.amountMinor"), 0);
  const serviceFeeCollectedMinor = collectedComponent("service_fee") + supplementTotals(store, order).feeMinor;
  const originalSplit = deliverySplit(order.deliveryFeeMinor ?? 0, order.riderCommissionBps ?? 10_000);
  const split = adjustedDeliverySplit(order, originalSplit);
  const deliveryCollection = collectedDeliveryForOrder(order);
  const { fundedRiderMinor } = deliveryCollection;
  const platformCollectedMinor = serviceFeeCollectedMinor + deliveryCollection.platformCollectedMinor
    - collectedVoucherFundingMinor(order, 'supplier_principal') - fundedRiderMinor;
  const adjustedMinor = (order.revenueAdjustments || [])
    .filter((adjustment) => adjustment.kind === "adjustment")
    .reduce((sum, adjustment) => sum + Number(adjustment.amountMinor || 0), 0);
  const refundedMinor = (order.revenueAdjustments || [])
    .filter((adjustment) => adjustment.kind === "refund")
    .reduce((sum, adjustment) => sum + Number(adjustment.amountMinor || 0), 0);
  const handedOver = ["delivered", "issue_window_open", "completed", "payout_released"].includes(order.state);
  const receivedAtStoreMinor = 0;
  const collectedPrincipalMinor = collectedSupplierPrincipalMinor(order) + supplementTotals(store, order).principalMinor;
  const protectedPaymentMinor = Math.max(
    0,
    Math.min(settlement?.shopEntitlementMinor ?? Math.max(0, (order.supplierPlatformPayoutMinor || 0) + supplementTotals(store, order).principalMinor - deductionsMinor + shopMove.priceAdjustmentMinor),
      collectedPrincipalMinor - refundedPrincipalMinor + shopMove.gridgoCoverMinor) - releasedThroughPlatformMinor,
  );
  const reporting = {
    supplierSettlement: {
      orderPriceMinor: order.supplierSubtotalMinor,
      ...(supplementTotals(store, order).principalMinor ? { supplementalPrincipalMinor: supplementTotals(store, order).principalMinor } : {}),
      dueAtStoreMinor: order.directStoreDueMinor || 0,
      receivedAtStoreMinor,
      collectedSupplierPrincipalMinor: collectedPrincipalMinor,
      protectedPaymentMinor,
      gridgoDeductionsMinor: deductionsMinor,
      ...(order.shopMoves?.length ? { shopMovePriceAdjustmentMinor: shopMove.priceAdjustmentMinor } : {}),
      totalSupplierEarningsMinor: entitlementMinor,
      supplierReleasedMinor: releasedThroughPlatformMinor,
      supplierOutstandingMinor: Math.max(
        0,
        entitlementMinor - receivedAtStoreMinor - releasedThroughPlatformMinor,
      ),
    },
    deliverySettlement: {
      deliveryFeeMinor: effectiveDeliveryFeeMinor(order),
      ...split,
      collectedMinor: deliveryCollection.collectedMinor,
      ...(order.coversOrderTotal ? { gridgoRiderTopupMinor: order.gridgoRiderTopupMinor, fundedRiderMinor } : {}),
      riderCollectedMinor: deliveryCollection.riderCollectedMinor,
      platformCollectedMinor: deliveryCollection.platformCollectedMinor,
    },
    ...(order.voucher ? { voucherFunding: { ...order.voucher, amountMinor: order.voucherDiscountMinor,
      serviceFeeMinor: order.voucherServiceFeeMinor, deliveryMinor: order.voucherDeliveryMinor,
      ...(order.coversOrderTotal ? { supplierMinor: order.voucherSupplierMinor, gridgoSupplierTopupMinor: order.gridgoSupplierTopupMinor, gridgoRiderTopupMinor: order.gridgoRiderTopupMinor } : {}) } } : {}),
    platformRevenue: {
      ...(order.voucher ? { voucherDiscountMinor: order.voucherDiscountMinor } : {}),
      grossServiceFeeMinor: (order.grossServiceFeeMinor ?? order.serviceFeeMinor ?? 0) + replacement.grossFeeMinor,
      organizationDiscountMinor: (order.organizationDiscountMinor ?? 0) + replacement.grossFeeMinor - replacement.feeMinor,
      ...(order.memberPerkMinor ? { memberPerkMinor: order.memberPerkMinor } : {}),
      netServiceFeeMinor: (order.serviceFeeMinor ?? 0) - (order.voucherServiceFeeMinor || 0) + supplementTotals(store, order).feeMinor - shopMove.gridgoCoverMinor,
      ...(order.shopMoves?.length ? { shopMoveCoverMinor: shopMove.gridgoCoverMinor, shopMoveClientRefundMinor: shopMove.clientRefundMinor, shopMoveClientTopUpMinor: shopMove.clientTopUpMinor } : {}),
      billedMinor: order.commercialCommittedAt ? (order.serviceFeeMinor || 0) + supplementTotals(store, order).feeMinor + split.platformDeliveryShareMinor - (order.voucherDiscountMinor || 0) : 0,
      collectedMinor: platformCollectedMinor,
      recognizedMinor: handedOver ? Math.max(0, platformCollectedMinor + adjustedMinor + refundedMinor - shopMove.gridgoCoverMinor) : 0,
      adjustedMinor,
      refundedMinor,
    },
  };
  // Review prices remain on the order for the app flow, but are never earnings,
  // receivables, collections or revenue, including on staff detail projections.
  if (isReviewData(order)) {
    for (const section of Object.values(reporting)) {
      for (const key of Object.keys(section)) if (key.endsWith('Minor')) section[key] = 0;
    }
  }
  return reporting;
}

export function activePayoutHold(store, order) {
  return Boolean(
    paymentDispute(store, order) || refundHold(store, order) || rescheduleHold(order) || (order.shopRecovery && order.shopRecovery.status !== "accepted") || order.payoutHold ||
      (store?.claims || []).some(
        (claim) => claim.orderId === order.id && ["open", "payout_held"].includes(claim.status),
      ),
  );
}

/*
 One policy for every stage, and a person behind every release.

 Nothing here fires on a state change. A shop is paid when somebody at GRIDGO
 has looked at what it produced, which is the only reading of "proof of
 fulfilment" that means anything -- a photograph nobody opens is a file, not a
 check.

 The order of the refusals is the order of the questions worth asking: is this
 job even ours to pay on, is a claim holding it, is there anything to look at,
 has the work this stage names actually happened, and has the client's money
 arrived to cover it.

 Which stages exist, which of them wait on a proof, and where each may be
 released all come from the plan the order was committed under
 (`src/payout-plan.js`), so a legacy four-stage order keeps its own rules.
*/
export function releaseMilestone(order, code, actor, at, store = null) {
  if (!actor || !["ops_admin", "super_admin", "system"].includes(actor.role)) {
    fail(403, "forbidden", "Only Operations or Super Admin can release a supplier payout milestone.");
  }
  assertReviewMoneyAllowed(order);
  const milestone = (order?.payoutMilestones || []).find((item) => item.code === code);
  if (!milestone) {
    fail(404, "milestone_not_found", "That payout milestone does not exist. Refresh the order and try again.");
  }
  if (milestone.status === "released") return milestone;
  assertShopNotPaidInCash(order);
  assertSupplierPayoutAllowed(store,order.supplierId,at);
  if (refundSettlementFor(store, order)) {
    fail(409, "refund_settlement_payout_hold", "The refund settlement replaces the remaining payout entitlement. Operations must reconcile the settlement before a shop payment.");
  }

  if (rescheduleHold(order)) fail(409, 'payout_held', 'Resolve the deadline request before releasing a payout.');
  const lapse = store?.productionLapses?.find((row) => row.orderId === order.id && row.supplierId === order.supplierId);
  if (!performanceEnabled(store, at) && !order.productionTimeCorrection?.penaltyExempt && supplierPenaltyAllowed(store, order.supplierId) && productionPenaltySettings(store?.settings).deductionsEnabled && !lapse?.appliedAt && !lapse?.closedAt
      && (!lapse || lapse.policy.deductionsEnabled)
      && productionLatenessTier(order, at)) {
    fail(409, "production_penalty_pending", "The late-production warning and assessment must finish before this payout is released.");
  }

  // The older meaning of "pickup", where the job never left the shop and its
  // handover was never finished. A collected job travels to the office and is
  // released at the counter, so its fulfilment is recorded like any other.
  if (isContainedPickup(order)) {
    fail(
      409,
      "pickup_payout_not_available",
      "Pickup payout release remains unavailable until the pickup handover lifecycle records fulfilment.",
      { milestoneCode: code },
    );
  }
  if (activePayoutHold(store, order)) {
    fail(
      409,
      "payout_held",
      "A claim is holding this payout. Resolve or release the claim before releasing the milestone.",
      { milestoneCode: code },
    );
  }
  const stage = payoutStageFor(order, code);
  if (!stage) {
    fail(409, "unknown_milestone", "That payout stage is not one this platform releases.", { milestoneCode: code });
  }
  if (stage.requiresProof && (!Array.isArray(milestone.pofFileIds) || milestone.pofFileIds.length === 0)) {
    fail(
      409,
      "pof_required",
      "Attach a Proof of Fulfilment to this milestone before releasing the supplier payout.",
      { milestoneCode: code },
    );
  }
  if (!stage.states.includes(order.state)) {
    fail(409, stage.refusal.code, stage.refusal.message, { milestoneCode: code, state: order.state });
  }

  /*
   GRIDGO never pays out money it has not collected.

   The shop's price arrives in two instalments, so releasing every stage the
   moment the work is done would have GRIDGO funding the gap out of its own
   pocket. This is the one rule the older four-stage code never carried, and
   the reason it could quietly overpay.
  */
  const releasedPrincipalMinor = (order.payoutMilestones || [])
    .filter((item) => item.status === "released")
    .reduce((sum, item) => sum + finiteMinor(item.amountMinor, "milestone.amountMinor"), 0);
  const collectedPrincipalMinor = collectedSupplierPrincipalMinor(order);
  if (releasedPrincipalMinor + finiteMinor(milestone.amountMinor, "milestone.amountMinor") > collectedPrincipalMinor) {
    fail(
      409,
      "supplier_principal_not_collected",
      "Confirmed client payments do not yet cover this supplier payout.",
      { milestoneCode: code, collectedPrincipalMinor, releasedPrincipalMinor },
    );
  }

  if(actor.role==='system' && store) {
    const prepared=prepareVerificationPayout(store,order,{key:`stage:${order.id}:${code}`,amountMinor:milestone.amountMinor,at,actor,recording:true});
    if(prepared.status==='held')return milestone;
    completeVerificationPayout(store,order,prepared,{at,actor});
  }
  milestone.status = "released";
  milestone.releasedAt = at;
  milestone.releasedBy = actor.id || "system";
  return milestone;
}

function catalogUnitFromLine(line) {
  if (line?.pricingUnitSnapshot === "per_package" && Number(line.packageQtySnapshot) === 100) {
    return "pack100";
  }
  if (line?.pricingUnitSnapshot === "per_unit") return "piece";
  return "";
}

function emptySpec(value) {
  return value == null || value === "";
}

const PRODUCT_SELECTION_MODES = new Set(["each", "table", "pack", "area", "length", "unit", "job", "ask"]);
const PRODUCT_MEASUREMENT_UNITS = { foot: "ft", metre: "m" };

function publicProductSelection(selection) {
  if (!selection || typeof selection !== "object" || Array.isArray(selection)) return null;
  if (typeof selection.name !== "string" || !selection.name.trim()
    || !PRODUCT_SELECTION_MODES.has(selection.mode)
    || !Number.isSafeInteger(selection.quantity) || selection.quantity < 1
    || !Array.isArray(selection.choices)) return null;
  if (typeof selection.productId !== "string" || !selection.productId.startsWith("prod_")
    || !Number.isSafeInteger(selection.version) || selection.version < 1) return null;
  const choices = selection.choices
    .filter((choice) => choice && typeof choice === "object" && !Array.isArray(choice)
      && typeof choice.group === "string" && choice.group.trim()
      && typeof choice.name === "string" && choice.name.trim())
    .map((choice) => ({
      ...(typeof choice.id === "string" && choice.id.trim() ? { id: choice.id.trim() } : {}),
      group: choice.group.trim(),
      name: choice.name.trim(),
    }));
  return {
    productId: selection.productId.trim(),
    version: selection.version,
    name: selection.name.trim(),
    ...(typeof selection.description === "string" ? { description: selection.description } : {}),
    mode: selection.mode,
    quantity: selection.quantity,
    choices,
    ...(selection.rush === true ? { rush: true } : {}),
    ...(typeof selection.cellId === "string" && selection.cellId.trim() ? { cellId: selection.cellId.trim() } : {}),
    ...(typeof selection.size === "string" && selection.size.trim() ? { size: selection.size.trim() } : {}),
    ...(typeof selection.material === "string" && selection.material.trim() ? { material: selection.material.trim() } : {}),
    ...(Number.isSafeInteger(selection.widthMilli) && selection.widthMilli >= 1 ? { widthMilli: selection.widthMilli } : {}),
    ...(Number.isSafeInteger(selection.heightMilli) && selection.heightMilli >= 1 ? { heightMilli: selection.heightMilli } : {}),
    ...(Number.isSafeInteger(selection.lengthMilli) && selection.lengthMilli >= 1 ? { lengthMilli: selection.lengthMilli } : {}),
    ...(Number.isSafeInteger(selection.packQty) && selection.packQty >= 2 ? { packQty: selection.packQty } : {}),
    ...(typeof selection.unit === "string" && selection.unit.trim() ? { unit: selection.unit.trim() } : {}),
  };
}

function lineProductSelection(line) {
  const spec = line?.structuredSpecSnapshot;
  if (line?.pricingUnitSnapshot !== "whole_job"
    || typeof spec?.quoteRequestId !== "string" || !spec.quoteRequestId.startsWith("qreq_")) return null;
  return publicProductSelection(spec.productSelection);
}

const VULGAR_FRACTIONS = new Map([
  ["1\u20444", "¼"], ["1\u20442", "½"], ["3\u20444", "¾"],
  ["1\u20447", "⅐"], ["1\u20449", "⅑"], ["1\u204410", "⅒"],
  ["1\u20443", "⅓"], ["2\u20443", "⅔"],
  ["1\u20445", "⅕"], ["2\u20445", "⅖"], ["3\u20445", "⅗"], ["4\u20445", "⅘"],
  ["1\u20446", "⅙"], ["5\u20446", "⅚"],
  ["1\u20448", "⅛"], ["3\u20448", "⅜"], ["5\u20448", "⅝"], ["7\u20448", "⅞"],
  ["0\u20443", "↉"],
]);
const VULGAR_FRACTION_NFKC = /1\u204410|[0-7]\u2044[2-9]/g;

function maskPreviewText(value, maskContacts) {
  if (!maskContacts || typeof value !== "string" || !value) return value;
  const masked = maskChatContacts(value);
  if (!masked.contactAttempt) return value;
  return /[¼½¾⅐-⅞↉]/.test(value)
    ? masked.text.replace(VULGAR_FRACTION_NFKC, (match) => VULGAR_FRACTIONS.get(match) ?? match)
    : masked.text;
}

function lineAgreedTerms(spec, { maskContacts = false } = {}) {
  const terms = {};
  for (const key of ["use", "placement", "recommendedOptions"]) {
    if (typeof spec?.[key] === "string" && spec[key].trim()) {
      terms[key] = maskPreviewText(spec[key].trim(), maskContacts);
    }
  }
  return Object.keys(terms).length ? terms : null;
}

export function jobDetailLinesFor(store, order) {
  return (store?.orderLineItems || [])
    .filter((line) => line.orderId === order.id)
    .map((line) => {
      const spec = line.structuredSpecSnapshot || {};
      const productSelection = lineProductSelection(line);
      const lineOptions = (store.orderLineItemOptions || [])
        .filter((option) => option.orderLineItemId === line.id)
        .map((option) => ({ groupName: option.groupNameSnapshot, label: option.optionLabelSnapshot }));
      return {
        structuredSpec: {
          ...spec,
          ...(productSelection?.material && typeof spec.material !== "string" ? { material: productSelection.material } : {}),
        },
        options: lineOptions.length ? lineOptions
          : (productSelection?.choices || []).map((choice) => ({ groupName: choice.group, label: choice.name })),
      };
    });
}

/**
 * Checkout writes quantity, size, material, finish and artwork onto
 * `orderLineItems`, not the order row. The client specification card still
 * reads the older order-level fields. Fill those from the line snapshot when
 * they are missing so a placed job does not render "undefined items".
 */
function fillOrderSpecFromLineItems(store, order, user = null) {
  const lines = (store?.orderLineItems || [])
    .filter((line) => line.orderId === order.id)
    .sort((left, right) => (left.sortOrder ?? 0) - (right.sortOrder ?? 0) || String(left.id).localeCompare(String(right.id)));
  if (lines.length === 0) return;

  const first = lines[0];
  const spec = first.structuredSpecSnapshot && typeof first.structuredSpecSnapshot === "object"
    ? first.structuredSpecSnapshot
    : {};
  const productSelection = lineProductSelection(first);
  const maskPreview = Boolean(productSelection && ["supplier", "rider"].includes(user?.role));
  const artworkIds = [...new Set(lines.flatMap(artworkFileIdsFor))];
  const mockupIds = lines.map((line) => line.mockupFileId).filter(Boolean);
  const lastArtworkId = artworkIds[artworkIds.length - 1] || null;
  const artworkFile = lastArtworkId
    ? (store.files || []).find((file) => file.fileId === lastArtworkId)
    : null;

  if (emptySpec(order.title)) order.title = first.itemNameSnapshot || order.title;
  if (!Number.isFinite(Number(order.quantity))) {
    order.quantity = lines.reduce((sum, line) => sum + Number(line.quantity || 0), 0);
  }
  if (emptySpec(order.unit)) order.unit = catalogUnitFromLine(first);
  if (emptySpec(order.size)) order.size = maskPreviewText(spec.size, maskPreview) || productSelection?.size || "";
  if (emptySpec(order.material)) order.material = spec.material || productSelection?.material || "";
  if (order.finish == null || order.finish === "") order.finish = spec.finish || null;
  if (emptySpec(order.address)) {
    order.address = order.dropoff?.label || first.dropoff?.label || "";
  }
  if (artworkIds.length) order.artworkFileIds = [...new Set([...(order.artworkFileIds || []), ...artworkIds])];
  if (!Array.isArray(order.mockupFileIds) || order.mockupFileIds.length === 0) {
    if (mockupIds.length) order.mockupFileIds = mockupIds;
  }
  if (emptySpec(order.artworkName) && artworkFile?.originalFilename) {
    order.artworkName = artworkFile.originalFilename;
  }
}

function productionItemsFor(store, order, user) {
  const jobs = (store?.orderJobs || []).filter((job) => job.orderId === order.id);
  const allLines = ["ops_admin", "super_admin"].includes(user?.role)
    || (user?.role === "client" && order.clientId === user.id)
    || (jobs.length === 0 && ((user?.role === "supplier" && order.supplierId === user.id)
      || (user?.role === "rider" && order.riderId === user.id)));
  const jobIds = new Set(jobs.filter((job) => (
    (user?.role === "supplier" && job.supplierId === user.id)
    || (user?.role === "rider" && job.riderId === user.id)
  )).map((job) => job.id));
  const items = (store?.orderLineItems || []).filter(line => line.orderId === order.id);
  return expressProductionLines(order, items, { includePending: user?.role === 'supplier' })
    .filter((line) => (allLines || jobIds.has(line.jobId))
      && (!order.groupOrder||user?.role!=='client'||line.expressPrint?.groupMemberId===user.id))
    .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0) || String(a.id).localeCompare(String(b.id)))
    .map((line) => {
      const spec = line.structuredSpecSnapshot || {};
      const productSelection = lineProductSelection(line);
      const maskPreview = Boolean(productSelection && ["supplier", "rider"].includes(user?.role));
      const agreedTerms = productSelection ? lineAgreedTerms(spec, { maskContacts: maskPreview }) : null;
      const measurement = line.measurement ? {
        ...(line.measurement.pages == null ? {} : { pages: line.measurement.pages }),
        ...(line.measurement.width == null ? {} : { widthMilli: line.measurement.width }),
        ...(line.measurement.height == null ? {} : { heightMilli: line.measurement.height }),
        ...(line.measurement.length == null ? {} : { lengthMilli: line.measurement.length }),
        // Old snapshots did not keep the unit. Never substitute today's listing unit.
        unit: ["mm", "cm", "m", "in", "ft"].includes(spec.measureUnit) ? spec.measureUnit : null,
      } : productSelection && (productSelection.widthMilli != null || productSelection.heightMilli != null || productSelection.lengthMilli != null) ? {
        ...(productSelection.widthMilli == null ? {} : { widthMilli: productSelection.widthMilli }),
        ...(productSelection.heightMilli == null ? {} : { heightMilli: productSelection.heightMilli }),
        ...(productSelection.lengthMilli == null ? {} : { lengthMilli: productSelection.lengthMilli }),
        unit: PRODUCT_MEASUREMENT_UNITS[productSelection.unit] ?? null,
      } : null;
      const production = ["client", "supplier", "ops_admin", "super_admin"].includes(user?.role);
      // Early preview orders stored placement only on the ticket. Project
      // those frozen instructions without rewriting finalized lines.
      const scanPlan = order.scanCopy?.paperPreview && order.scanCopy.planType ? order.scanCopy : null;
      const layout = scanPlan ? (production ? scanPlan.layout : null) : line.printLayout?.code;
      const lineOptions = line.replacementOptions ?? (store.orderLineItemOptions || []).filter((option) => option.orderLineItemId === line.id)
        .sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
        .map((option) => ({ groupName: option.groupNameSnapshot, label: option.optionLabelSnapshot }));
      return {
        id: line.id, itemName: line.itemNameSnapshot || "", quantity: line.quantity,
        ...(order.groupOrder&&['supplier','ops_admin','super_admin'].includes(user?.role)?{groupMember:{id:line.expressPrint?.groupMemberId,name:line.expressPrint?.groupMemberName}}:{}),
        ...(user?.role === "client" && order.clientId === user.id ? {
          // Use only the immutable line snapshot, never today's listing or taxonomy.
          subcategoryCode: typeof line.artworkGuidance?.subcategoryCode === "string"
            ? line.artworkGuidance.subcategoryCode : null,
        } : {}),
        turnaroundDays: line.turnaroundDaysSnapshot ?? null,
        turnaroundMinutes: line.turnaroundMinutesSnapshot ?? (line.turnaroundHoursSnapshot == null ? null : line.turnaroundHoursSnapshot * 60),
        pricingUnit: line.pricingUnitSnapshot || null, packageQty: line.packageQtySnapshot ?? productSelection?.packQty ?? null,
        measurement,
        documentPages: structuredClone(line.documentPages ?? null),
        quantityMode: line.quantityMode ?? null,
        totalSheets: line.colourPricing?.totalSheets ?? (line.measurement?.pages ? line.measurement.pages * line.quantity : null),
        colourPricing: publicColourQuote(line.colourPricing,user?.role,line.colourPricing ? orderColourClientAmount(store,order,line) : null),
        ...(production ? {
          specialInstructions: line.specialInstructions || '',
          ...(productSelection ? { productSelection } : {}),
          ...(agreedTerms ? { agreedTerms } : {}),
          ...(order.oneOrderFlow && spec.sizeCounts ? { sizeCounts: structuredClone(spec.sizeCounts) } : {}),
          ...(order.oneOrderFlow && Array.isArray(spec.sizeOverrideFileIds) ? {
            sizeOverrideFileIds: spec.sizeOverrideFileIds.filter(id => artworkFileIdsFor(line).includes(id)),
          } : {}),
          ...(() => { const change = changesFor(store, order).filter(r => r.status === 'applied' && r.lineItemId === line.id && r.data.proposedSpec).at(-1);
            return change ? { agreedChange: { id: change.id, proposedSpec: change.data.proposedSpec, appliedAt: change.data.appliedAt } } : {}; })(),
          ...(() => { const change = changesFor(store, order).filter(r => r.status === 'applied' && r.lineItemId === line.id && r.data.colourCorrection).at(-1);
            return change ? { agreedColourCorrection: { id: change.id, appliedAt: change.data.appliedAt, ...publicColourChange(store,order,change,user.role) } } : {}; })(),
        } : {}),
        structuredSpec: {
          ...Object.fromEntries(
            ["size", "material", "finish", "colorMode", "colourMode", "sides", "bleed", "layout", "binding", "instructions", "notes", "specialInstructions"]
              .filter((key) => !(scanPlan && key === "layout") && ["string", "number", "boolean"].includes(typeof spec[key]))
              .map((key) => [key, key === "size" ? maskPreviewText(spec[key], maskPreview) : spec[key]]),
          ),
          ...(productSelection?.size && typeof spec.size !== "string" ? { size: productSelection.size } : {}),
          ...(productSelection?.material && typeof spec.material !== "string" ? { material: productSelection.material } : {}),
          ...(scanPlan && production ? { trueScale: scanPlan.trueScale, ...(layout ? { layout } : {}) } : {}),
        },
        ...(["ops_admin", "super_admin"].includes(user?.role) ? {
          effectiveUnitPriceMinor: line.effectiveUnitPriceMinor ?? null,
          lineSubtotalMinor: line.lineSubtotalMinor ?? null,
        } : {}),
        options: lineOptions.length ? lineOptions
          : (productSelection?.choices || []).map((choice) => ({ groupName: choice.group, label: choice.name })),
        artworkFileId: line.artworkFileId || null, mockupFileId: line.mockupFileId || null,
        artworkLinks: structuredClone(line.artworkLinks || []),
        artworkAttachments: artworkAttachmentsFor(line),
        artworkPreviewFileId: artworkPreviewFileId(store, line),
        // The client's layout and the fit they were shown. Null on products
        // without a layout choice and on older orders.
        printLayout: layout ?? null,
        printLayoutCheck: structuredClone(line.printLayout?.check ?? null),
        // What the uploaded files measured against the product type, and which
        // warnings the client accepted at checkout. Null on older orders.
        artworkGuidance: publicArtworkGuidance(line.artworkGuidance, user),
        // The client's exact colours as agreed at checkout, and the colours
        // each uploaded file uses. Production parties only; [] for riders.
        colorTargets: production ? colorTargetsFor(line) : [],
        artworkColors: production ? artworkColorsFor(store, artworkFileIdsFor(line)) : [],
        // The cover choice and spine lettering agreed at checkout. Null for
        // products that do not ask, older orders and riders.
        coverSpine: production ? publicOrderCoverSpine(line.coverSpine ?? null) : null,
      };
    });
}

function clientCorrectionFor(order) {
  let previousState;
  let correction = null;
  for (const entry of Array.isArray(order.timeline) ? order.timeline : []) {
    if (!entry?.state || entry.milestoneCode || entry.state === previousState) continue;
    if (entry.state === "client_correction") {
      // Only this edge is Operations-written. A client can also reject a
      // proof; repeated-state claim/proof/payout notes are never a reason.
      correction = previousState === "needs_qa" && typeof entry.note === "string" && entry.note.trim()
        ? { reason: entry.note, requestedAt: typeof entry.at === "string" ? entry.at : null }
        : null;
    }
    previousState = entry.state;
  }
  return correction;
}

function minimizePartyContact(value, rider = false) {
  if (!value || typeof value !== 'object') return;
  const privateKeys = new Set(['client', 'clientProfile', 'clientName', 'clientPhone', 'clientEmail',
    'customer', 'customerName', 'customerPhone', 'customerEmail', 'billingAddress', 'organizationOfficer', 'collection',
    'legalAcceptances', 'artworkRightsAcceptance', 'artworkRights', 'privacyRequests']);
  for (const key of Object.keys(value)) {
    if (key === 'supplierContact') continue;
    if (privateKeys.has(key)) { delete value[key]; continue; }
    // Recipient contact is delivery-only. Shop production needs neither it nor an address book.
    if (['recipient','contact','recipientName','recipientPhone','contactName','contactPhone','phone','email'].includes(key)
        && !rider) { delete value[key]; continue; }
    minimizePartyContact(value[key], rider);
  }
}

export function publicOrderFor(order, user, store = null) {
  if (!order) return null;
  const publicRecord = clone(order);
  if (publicRecord.scheduling?.source === 'agreement') publicRecord.scheduling.readyBy = order.promiseBy;
  delete publicRecord.shopName;
  delete publicRecord.logo;
  delete publicRecord.expressOrder;
  delete publicRecord.catalogPaper;
  delete publicRecord.groupOrder;
  delete publicRecord.oneOrderFlow;
  delete publicRecord.bigOrder;
  delete publicRecord.scanCopy;
  delete publicRecord.heldPaymentVersion;
  delete publicRecord.heldPaymentRelease;
  delete publicRecord.shopFailureRefund;
  if (['ops_admin', 'super_admin'].includes(user?.role)
    || (user?.role === 'client' && user.id === order.clientId)
    || (user?.role === 'supplier' && user.id === order.supplierId)) {
    const payment = heldPayment(store, order);
    if (payment) publicRecord.heldPayment = payment;
  }
  const projectedBigOrder = publicBigOrderFor(order, user);
  if (projectedBigOrder) publicRecord.bigOrder = projectedBigOrder;
  const projectedScanCopy = publicScanCopyFor(order, user, store);
  if (projectedScanCopy) publicRecord.scanCopy = projectedScanCopy;
  if(order.groupOrder)publicRecord.groupOrder={id:order.groupOrder.id,memberCount:order.groupOrder.memberCount,hostName:order.groupOrder.hostName};
  if(order.orderType === "express") publicRecord.expressOrder = publicExpress(order,user);
  delete publicRecord.actions;
  delete publicRecord.deliveryReminder;
  if (['ops_admin', 'super_admin'].includes(user?.role)
    || user?.role === 'rider' && user.id === order.riderId
    || user?.role === 'client' && user.id === order.clientId) {
    publicRecord.deliveryReminder = clone(store?.deliveryReminders?.find(row => row.orderId === order.id) ?? null);
    if (user?.role !== 'rider') {
      const selected = deliveryPackagePhotoId(store, order);
      publicRecord.deliveryPackagePhotoFileIds = selected ? [selected] : [];
    }
  } else delete publicRecord.deliveryPackagePhotoFileIds;
  if (!["ops_admin", "super_admin"].includes(user?.role)) {
    for (const record of [publicRecord, publicRecord.acceptedQuote, publicRecord.pendingQuote, ...(publicRecord.quoteHistory || [])]) {
      if (!record) continue;
      delete record.serviceFeeSchedule;
      delete record.serviceFeeWorking;
    }
  }
  delete publicRecord.changeRequests;
  if (['client','supplier','ops_admin','super_admin'].includes(user?.role)) {
    publicRecord.changeRequests = changesFor(store, order).filter(row => user.role !== 'supplier'
      || !row.data.expressReplacement || row.status === 'applied').map(row => publicChange(store, row, user.role));
    publicRecord.specialInstructionLines = instructionLines(store, order, user);
  } else { delete publicRecord.specialInstructions; delete publicRecord.specialInstructionsAcknowledgement; }
  if (user?.role === 'client' && publicRecord.specialInstructionsAcknowledgement) delete publicRecord.specialInstructionsAcknowledgement.supplierId;
  const supplement = supplementTotals(store, order);
  if (['client','ops_admin','super_admin'].includes(user?.role) && supplement.totalMinor) {
    publicRecord.supplementalTotalMinor = supplement.totalMinor;
    publicRecord.totalIncludingSupplementsMinor = order.totalMinor + supplement.totalMinor;
  }
  // Sample First (docs/SAMPLE_FIRST_API.md): tags and links are for every party;
  // the client's sample decision and the held-price basis are not the rider's.
  if (!['client', 'supplier', 'ops_admin', 'super_admin'].includes(user?.role)) {
    delete publicRecord.sampleDecision;
    delete publicRecord.sampleBatchPricing;
  }
  delete publicRecord.riderProgress;
  delete publicRecord.deliveryMilestones;
  delete publicRecord.riderArrivedAtShopAt;
  const assignedSupplier = user?.role === "supplier" && order.supplierId === user.id;
  if (user?.role === 'supplier') {
    const at = assignedSupplier && order.fulfillmentMode === 'delivery' && order.riderId
      ? deliveryMilestones(order).find(row => row.code === 'at_shop')?.at : null;
    publicRecord.riderArrivedAtShopAt = typeof at === 'string' ? at : null;
  }
  if (order.fulfillmentMode === 'delivery' && (['ops_admin', 'super_admin'].includes(user?.role)
      || (user?.role === 'client' && user.id === order.clientId) || (user?.role === 'rider' && user.id === order.riderId))) {
    publicRecord.deliveryMilestones = deliveryMilestones(order);
  }
  delete publicRecord.operatingClock;
  delete publicRecord.shopClock;
  delete publicRecord.shopClockVersion;
  delete publicRecord.performanceClock;
  if (order.shopClockVersion === 1 && (['ops_admin', 'super_admin'].includes(user?.role)
      || (user?.role === 'client' && user.id === order.clientId))) {
    const finishedAt = order.readyAt && productionTiming(order, order.readyAt).finishedAt;
    publicRecord.readyEarly = Boolean(finishedAt && order.readyBy && Date.parse(finishedAt) < Date.parse(order.readyBy));
    publicRecord.readyLabel = publicRecord.readyEarly ? 'Ready early' : null;
  }
  delete publicRecord.productionTimeCorrection;
  delete publicRecord.reviewSchedule;
  delete publicRecord.reviewDelayed;
  if (['ops_admin', 'super_admin'].includes(user?.role) || (user?.role === 'client' && user.id === order.clientId)) {
    const review = orderReviewTiming(order, store?.settings);
    if (review) publicRecord.review = review;
  }
  if (!["ops_admin", "super_admin"].includes(user?.role) && !(user?.role === "client" && user.id === order.clientId)) delete publicRecord.organizationOfficer;
  if (user?.role === "client" && (order.organizationDiscountRateBps > 0 || groupLevelFee(order.serviceFeeSchedule) || order.pendingQuote?.serviceFeeSchedule?.version === 2)) {
    for (const record of [publicRecord, publicRecord.acceptedQuote, publicRecord.pendingQuote, ...(publicRecord.quoteHistory || [])]) {
      if (!record) continue;
      if (record.supplierSubtotalMinor != null && record.serviceFeeMinor != null) record.clientItemSubtotalMinor = record.supplierSubtotalMinor + (record.grossServiceFeeMinor ?? record.serviceFeeMinor);
      for (const field of ["subtotalMinor", "supplierSubtotalMinor", "serviceFeeMinor", "serviceFeeRateBps", "grossServiceFeeMinor", "organizationDiscountRateBps", "initialSupplierPrincipalMinor", "supplierRemainderMinor"]) delete record[field];
      for (const payment of Object.values(record.payments || {})) delete payment.componentLines;
    }
  }
  if (order.basketId && user?.role === "client") {
    publicRecord.clientItemSubtotalMinor = order.supplierSubtotalMinor + (order.grossServiceFeeMinor ?? order.serviceFeeMinor);
    for (const field of ["supplierId", "subtotalMinor", "serviceFeeMinor", "serviceFeeRateBps", "grossServiceFeeMinor", "organizationDiscountRateBps"]) delete publicRecord[field];
  }
  if (store) fillOrderSpecFromLineItems(store, publicRecord, user);
  const hideProductionFiles = user?.role === 'supplier' && (!supplierArtworkReleased(order) || replacementAwaitingPayment(order));
  publicRecord.productionItems = hideProductionFiles ? [] : productionItemsFor(store, order, user);
  if (["ops_admin", "super_admin", "client"].includes(user?.role) && order.fileCheck) {
    publicRecord.fileCheck = fileCheckProjection(order);
    if (user.role === "client") {
      delete publicRecord.fileCheck.reviewedBy;
      delete publicRecord.fileCheck.checklist;
    }
  } else delete publicRecord.fileCheck;
  if (!["ops_admin", "super_admin"].includes(user?.role)) delete publicRecord.qaHold;
  delete publicRecord.rescheduleRequest;
  const reschedule = publicReschedule(order, user);
  if (reschedule) publicRecord.rescheduleRequest = reschedule;
  if (changesFor(store, order).some(row => row.status === 'applied' && row.data.proposedReadyBy) || order.rescheduleRequest?.status === 'accepted' || order.rescheduleRequest?.resolution === 'rematched') {
    publicRecord.promisedDate = user?.role === 'supplier' ? order.readyBy : order.promiseBy;
  }
  if (["supplier", "rider"].includes(user?.role) || order.groupOrder && user?.role==='client') {
    const artworkIds = publicRecord.artworkFileIds || [];
    for (const purpose of ["artwork", "mockup"]) {
      const field = `${purpose}FileIds`;
      publicRecord[field] = (publicRecord[field] || []).filter((fileId) =>
        canReadOrderArtwork(user, store, order, fileId, purpose));
    }
    // The old order-wide filename can also belong to another shop's line.
    const lastId = publicRecord.artworkFileIds.at(-1);
    const unchanged = publicRecord.artworkFileIds.length === artworkIds.length;
    publicRecord.artworkName = (store?.files || []).find((file) => file.fileId === lastId)?.originalFilename
      || (lastId && unchanged ? publicRecord.artworkName : null) || null;
  }
  if (replacementHistory(order).some(row => row.print)) {
    const prints = expressProductionPrints(order, { includePending: user?.role === 'supplier' });
    const fileIds = [...new Set(prints.map(print => print.fileId))].filter(fileId => canReadOrderArtwork(user, store, order, fileId, 'artwork'));
    publicRecord.artworkFileIds = fileIds;
    publicRecord.artworkName = (store?.files || []).find(file => file.fileId === fileIds.at(-1))?.originalFilename ?? null;
  }
  publicRecord.artworkPreviews = (publicRecord.artworkFileIds || [])
    .map(fileId => (store?.files || []).find(file => file.fileId === fileId))
    .filter(file => publicArtworkPreview(file))
    .map(file => ({ fileId: file.fileId, ...publicArtworkPreview(file) }));
  delete publicRecord.fileAccesses;
  if (user?.role === 'supplier' && supplierArtworkReleased(order)) {
    const accesses = publicShopFileAccesses(store, order, user);
    // Empty regular-job reads retain their released projection.
    if (order.orderType === 'express' || accesses.length) publicRecord.fileAccesses = accesses;
  }
  /*
    Whether this order has been rated, so a client is asked once.

    Without it the app cannot tell a finished order from a rated one, so it
    either asks forever or finds out by being refused — and "you have already
    rated this" is a poor way to learn that the screen was wrong to ask.

    A flag rather than the review itself: what somebody said about a shop is
    not something to hand back through an order that any of several roles can
    read.
  */
  publicRecord.rated = Boolean(
    store && (store.shopReviews || []).some((review) => review.orderId === order.id),
  );
  // Live tracker (docs/ORDER_TRACKING_API.md). The raw progress count stays
  // behind it, so riders and other readers never see who printed what.
  delete publicRecord.productionCount;
  const tracker = orderTracker(store, order, user);
  if (tracker) publicRecord.tracker = tracker;
  // Every client order screen reads this as an array. Seeded queue jobs and
  // older rows never stored one; omitting it crashes the order page.
  if (!Array.isArray(publicRecord.timeline)) publicRecord.timeline = [];
  // A checkout order placed before the split was snapshotted was 75/25.
  const downpaymentPercent = orderDownpaymentPercent(order);
  if (downpaymentPercent != null) publicRecord.downpaymentPercent = downpaymentPercent;
  /*
   Which payout plan the order was committed under, and every stage in words.

   Orders placed before the escrow split keep four stages and newer ones have
   three, so a screen renders whatever stages the order carries -- in their
   order, with their label and what each waits on -- instead of a list of codes
   it had to know in advance. Null until a commitment creates the stages.
  */
  const milestones = Array.isArray(publicRecord.payoutMilestones) ? publicRecord.payoutMilestones : [];
  publicRecord.payoutPlanVersion = milestones.length ? payoutPlanVersionOf(order) : null;
  if (milestones.length) {
    publicRecord.payoutMilestones = milestones.map((milestone) => {
      const stage = payoutStageFor(order, milestone.code);
      return {
        ...milestone,
        // One entry per picture, including stages stored before uploads
        // were compared, so a screen can draw every id it is given.
        pofFileIds: distinctProofIds(milestone.pofFileIds, store?.files),
        label: stage?.label ?? payoutStageLabel(milestone.code),
        releaseRequires: stage?.releaseRequires ?? null,
      };
    });
  }
  const reporting = order.commercialCommittedAt ? moneyReportingForOrder(order, store) : null;
  delete publicRecord.attachments;
  // Credentials are available only from the caller-scoped handover endpoint.
  delete publicRecord.handover;
  delete publicRecord.deliveryPin;
  const deliveryPin = publicDeliveryPin(order, user?.role);
  if (deliveryPin) {
    publicRecord.deliveryPin = deliveryPin;
    publicRecord.address = deliveryPin.point.label;
    if (order.deliveryPin.change?.status === 'applied') publicRecord.deliveryDistanceMeters = order.deliveryPin.change.distanceMeters;
    if (user?.role === 'rider') {
      delete publicRecord.requestedDropoff;
      delete publicRecord.requestFulfillment;
    }
    publicRecord.effectiveDeliveryFeeMinor = effectiveDeliveryFeeMinor(order);
    publicRecord.effectiveTotalMinor = order.totalMinor + (effectiveDeliveryFeeMinor(order) - order.deliveryFeeMinor);
  }
  delete publicRecord.dropoffConfirmationPricing;
  delete publicRecord.dropoffConfirmation;
  const dropoffConfirmation = publicDropoffConfirmation(order, user?.role);
  if (dropoffConfirmation) publicRecord.dropoffConfirmation = dropoffConfirmation;
  if (order.fulfillmentMode === "delivery") publicRecord.dropoff = structuredClone(deliveryDestination(order));
  const ops = user && ["ops_admin", "super_admin"].includes(user.role);
  delete publicRecord.dispatchOfferAttempts;
  delete publicRecord.starterRiderAcceptances;
  delete publicRecord.starterCancellationRole;
  delete publicRecord.dispatchOffer;
  if (order.dispatchOffer && (ops || user?.role === 'rider' && order.dispatchOffer.riderId === user.id)) {
    // Keep fresh reservations byte-identical to JSONB reloads; never expose future internal metadata.
    // Operations also sees when an exhausted order is next offered on its own,
    // only while it can be dispatched now: a parked (held or closed) order's
    // wake time is not a re-offer time.
    const retryShown = ops && store && !order.dispatchOffer.retryHeld && availableDispatch(order, store);
    publicRecord.dispatchOffer = Object.fromEntries(['id', 'status', 'riderId', 'offeredAt', 'timeoutSeconds', 'expiresAt', 'respondedAt', 'at', ...(retryShown ? ['retryAt'] : [])]
      .filter(key => Object.hasOwn(order.dispatchOffer, key)).map(key => [key, order.dispatchOffer[key]]));
  }
  delete publicRecord.acknowledgementSignatureFileIds;
  if (!ops && !(user?.role === 'client' && order.clientId === user.id)) delete publicRecord.acknowledgementSignature;
  delete publicRecord.shopRecoveryHistory;
  delete publicRecord.shopFailureEvents;
  delete publicRecord.declinedBy;
  if (order.shopRecovery) publicRecord.shopRecovery = publicRecovery(order, user);
  // Substitute-shop moves: full audit for staff, prices and cover for the owning client, nothing for others.
  delete publicRecord.shopMoves;
  const shopMoves = publicShopMoves(order, user);
  if (shopMoves) publicRecord.shopMoves = shopMoves;
  if (publicRecord.shopAcceptance) {
    delete publicRecord.shopAcceptance.schedule;
    if (!ops && user?.role !== 'supplier') delete publicRecord.shopAcceptance;
  }
  delete publicRecord.approvalProofs;
  delete publicRecord.approvalPolicy;
  if (canReadApprovalProof(store, order, user)) publicRecord.approvalProof = approvalProofSummary(order);
  const owningClient = user?.role === "client" && order.clientId === user.id;
  const rider = user?.role === "rider";
  if (!ops && !(rider && order.riderId === user.id)) delete publicRecord.riderCommissionFree;
  delete publicRecord.cashProgress;
  delete publicRecord.cashAmounts;
  delete publicRecord.cashRedelivery;
  delete publicRecord.activeTrip;
  delete publicRecord.cashIncident;
  delete publicRecord.cashRemedyPayouts;
  delete publicRecord.cashSettlement;
  if (order.cash) {
    publicRecord.cash = { method: 'cash', version:order.cashProgress?.version||1, status: order.state==='cancelled'?'cancelled':order.cashProgress?.incident?.status==='outstanding'?'work_stopped':order.cashProgress?.repaymentConfirmedAt ? 'no_show_repaid' : order.cashProgress?.noShowApprovedAt ? 'online_repayment_required'
      : order.payments?.initial?.status === 'confirmed' ? 'collected' : 'due', noShowWaitSeconds: order.cash.noShowWaitSeconds };
    const cashRider=rider && (order.riderId===user.id || order.dispatchOffer?.status==='offered' && order.dispatchOffer.riderId===user.id);
    if (ops || cashRider) publicRecord.cashAmounts = cashAmounts(order);
    if (ops || assignedSupplier) {
      const grossPaidMinor=order.cashProgress?.shopPaidAt?cashAmounts(order).shopMinor:0;
      const returnedMinor=order.cashProgress?.incident?.resolvedMinor||0;
      publicRecord.cashSettlement={grossPaidMinor,returnedMinor,netPaidMinor:grossPaidMinor-returnedMinor,
        currentObligationMinor:order.state==='cancelled'?0:cashAmounts(order).shopMinor};
    }
    if (ops) publicRecord.cashProgress = clone(order.cashProgress || {});
    const incident=order.cashProgress?.incident;
    if (incident && (ops || cashRider || assignedSupplier)) publicRecord.cashIncident=clone(incident);
    if (incident && owningClient) publicRecord.cashIncident={status:incident.status,clientCashBarred:false};
    if (ops || assignedSupplier) publicRecord.cashRemedyPayouts=[...new Map([...(order.cashProgress?.remedyAttempts||[]),order.cashProgress?.remedy].filter(r=>r?.status==='paid' && ['reprint','replacement'].includes(r.remedyType)).map(r=>[r.id,r])).values()]
      .map(r=>({id:r.id,amountMinor:r.amountMinor,receiptFileId:r.receiptFileId,reference:r.reference,paidAt:r.paidAt}));
    const leg=order.cashProgress?.redelivery;
    if (leg && (ops || owningClient)) publicRecord.cashRedelivery={id:leg.id,feeMinor:leg.feeMinor,paidAt:leg.paidAt??null,deliveredAt:leg.deliveredAt??null,invoice:clone(leg.invoice??null)};
    if (leg?.paidAt && (ops || cashRider)) publicRecord.activeTrip={kind:'redelivery',id:leg.id,pickup:clone(leg.pickup),dropoff:clone(leg.dropoff),
      deliveryFeeMinor:leg.feeMinor,riderPayoutMinor:leg.riderPayoutMinor,riderCommissionBps:leg.riderCommissionBps};
  }
  if (!ops && !owningClient) {
    for (const field of ['voucher', 'voucherDiscountMinor', 'voucherServiceFeeMinor', 'voucherDeliveryMinor', 'clientServiceFeeMinor', 'clientDeliveryFeeMinor', 'voucherSupplierMinor', 'clientSupplierSubtotalMinor', 'gridgoSupplierTopupMinor', 'gridgoRiderTopupMinor', 'coversOrderTotal', 'memberPerk', 'memberPerkMinor']) delete publicRecord[field];
    // A membership is the client's own business: no shop or rider learns of it from a quote either.
    for (const record of [publicRecord.acceptedQuote, publicRecord.pendingQuote, ...(publicRecord.quoteHistory || [])]) if (record) { delete record.memberPerk; delete record.memberPerkMinor; }
  }
  if (!ops) {
    if (publicRecord.memberPerk) publicRecord.memberPerk = clientPerk(publicRecord.memberPerk);
    for (const field of ['voucherSupplierMinor', 'clientSupplierSubtotalMinor', 'gridgoSupplierTopupMinor', 'gridgoRiderTopupMinor']) delete publicRecord[field];
    if (publicRecord.voucher) publicRecord.voucher = clientVoucher(publicRecord.voucher);
    // Supplier settlement shows the complete principal; client cash/funding details are staff-only.
    if (!owningClient && publicRecord.paymentAllocations) publicRecord.paymentAllocations = publicRecord.paymentAllocations.map(row => {
      const { gridgoFundedMinor = 0, ...visible } = row; return { ...visible, amountMinor: row.amountMinor + gridgoFundedMinor };
    });
  }
  // Legacy payment breakdowns carry fee labels. Hide that breakdown for the
  // client when checkout hides fees, including immutable quote snapshots.
  if (owningClient && store?.settings?.serviceFeeVisibleToClient === false) {
    const quotes = [publicRecord, publicRecord.acceptedQuote, publicRecord.pendingQuote, ...(publicRecord.quoteHistory || [])];
    for (const quote of quotes) {
      for (const installment of Object.values(quote?.payments || {})) {
        if (installment && typeof installment === "object") delete installment.componentLines;
      }
    }
  }
  // Derive from the existing history, including pre-field orders. Never trust
  // an arbitrary orders.data field or expose this projection to another party.
  delete publicRecord.correction;
  if (owningClient) publicRecord.correction = clientCorrectionFor(order);
  // Same related parties as artwork; signing rechecks file authorization.
  delete publicRecord.packingProgress;
  delete publicRecord.packingPhotoFileIds;
  if (ops || owningClient || assignedSupplier || (riderPackingFlow(order) && rider && order.riderId === user.id)) {
    publicRecord.packingProgress = packingProgressFor(store, order);
  }
  delete publicRecord.finishedProductPhotoFileIds;
  delete publicRecord.shopHandover;
  delete publicRecord.forcedSteps;
  const relatedRider = rider && order.riderId === user.id;
  if (ops || assignedSupplier || relatedRider) {
    publicRecord.shopHandover = structuredClone(order.shopHandover || {});
    publicRecord.forcedSteps = structuredClone(order.forcedSteps || []);
    publicRecord.handoverFlow = riderPackingFlow(order) ? 'rider_packs' : 'legacy';
    if (riderPackingFlow(order)) publicRecord.pickupReminder = 'Ready for rider pickup. Prepare packing materials. Do not pack yet; unpack any already-packed items for the rider check.';
  }
  publicRecord.forcedByGridgo = Boolean(order.forcedSteps?.length);
  // Shop invoice/receipt scans are Operations/Super Admin finance evidence:
  // never projected to clients, riders or other shops.
  delete publicRecord.receiptScan;
  if (ops) {
    const scans = receiptScanFiles(store, order).sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)) || a.fileId.localeCompare(b.fileId));
    publicRecord.receiptScan = { attached: scans.length > 0, fileIds: scans.map(file => file.fileId),
      latestFileId: scans.at(-1)?.fileId ?? null, latestUploadedAt: scans.at(-1)?.createdAt ?? null };
    publicRecord.forcedStepReasonCodes = [...FORCED_STEP_REASONS];
    publicRecord.shopArrivedPackedCount = store?.shopArrivedPackedCounts?.get(order.supplierId) ?? (store?.orders || []).reduce((count, candidate) => count
      + (candidate.shopHandover?.arrivedPacked || []).filter(event => event.supplierId === order.supplierId).length, 0);
  }
  delete publicRecord.transitionReadiness;
  delete publicRecord.jobDetails;
  if (ops || assignedSupplier) {
    publicRecord.transitionReadiness = Object.fromEntries(PACKAGING_STATES.map(next =>
      [next, productionTransitionReadiness(store, order, next)]));
    publicRecord.jobDetails = supplierJobDetails(order, publicRecord.productionItems, store);
  }
  if (assignedSupplier) {
    publicRecord.promisedDate = publicRecord.jobDetails.missing.includes("promisedDate") ? null : publicRecord.jobDetails.promisedDate;
    publicRecord.material = publicRecord.jobDetails.material;
    publicRecord.artworkName = displayFilename(publicRecord.artworkName);
    publicRecord.timeline = supplierProgressTimeline(order);
  }
  // Masked production chat includes Operations oversight.
  delete publicRecord.clientShopChat;
  const clientShopChat = clientShopChatProjection(order, user, store);
  if (clientShopChat) publicRecord.clientShopChat = clientShopChat;
  // Only the two people in the pickup conversation learn it exists (#198).
  delete publicRecord.pickupChat;
  const pickupChat = pickupChatProjection(order, user, store);
  if (pickupChat) publicRecord.pickupChat = pickupChat;
  delete publicRecord.deliveryChat;
  const deliveryChat = deliveryChatProjection(order, user);
  if (deliveryChat) publicRecord.deliveryChat = deliveryChat;
  delete publicRecord.productionProgress;
  if (ops || owningClient || assignedSupplier || (rider && order.riderId === user.id)) {
    publicRecord.productionProgress = productionProgressFor(store, order);
  }
  if (!ops && !assignedSupplier) {
    publicRecord.timeline = clientProgressTimeline(order);
    if (publicRecord.state === "payout_released") publicRecord.state = "completed";
    for (const field of ["shopLaunchBonus", "payoutMilestones", "payoutPlanVersion", "payoutHold", "fulfilmentProofFileIds", "productionPhotoFileIds"]) {
      delete publicRecord[field];
    }
  }
  if (ops || rider) {
    if (order.deliveryFeeMinor != null) Object.assign(publicRecord,
      adjustedDeliverySplit(order, deliverySplit(order.deliveryFeeMinor, order.riderCommissionBps ?? 10_000)));
    // Rider screens display the simulated split; staff finance projections stay zero.
    if (isReviewData(order) && !rider) Object.assign(publicRecord, { riderPayoutMinor: 0, platformDeliveryShareMinor: 0 });
  } else {
    for (const field of ["riderCommissionBps", "riderPayoutMinor", "platformDeliveryShareMinor"]) {
      delete publicRecord[field];
    }
  }
  if (!ops) delete publicRecord.revenueAdjustments;
  // Who is at the shop counter. The rider needs it to prefill the handoff
  // signature; the shop and Operations may read back who was named.
  if ((ops || assignedSupplier || rider) && store) {
    publicRecord.supplierContact = supplierContactFor(store, order.supplierId);
    publicRecord.pickupCountItems = pickupCountItemsFor(store, order);
  }
  // The handoff signature is between the shop, the rider and Operations. The
  // client learns the checks passed from the status; not who signed for it.
  if (!ops && !assignedSupplier && !rider && publicRecord.pickupChecklist
      && Object.hasOwn(publicRecord.pickupChecklist, "handoffSignature")) {
    delete publicRecord.pickupChecklist.handoffSignature;
  }

  /*
   What the shop is paid, under the name its own app asks for.

   The order stores this as `supplierSubtotalMinor`, which is the right name
   inside a total made of several parts. To a shop it is simply its price, and
   both the supplier app and the portal have been reading `supplierPriceMinor`
   — a field the platform never sent, so a shop opening a job it had been
   assigned was shown no price at all and asked to name one.

   Same number, named for who is reading it. Withheld from everyone who may not
   see the shop's side, exactly as the field it comes from is.
  */
  if (publicRecord.supplierSubtotalMinor != null) {
    publicRecord.supplierPriceMinor = publicRecord.supplierSubtotalMinor;
  }

  /*
   The padded date is not the shop's to see.

   `promiseBy` is what the client was told; `readyBy` is what the shop is held
   to, and the gap between them is the allowance that absorbs a bad afternoon.
   A shop shown the padded date works to the padded date, and the allowance is
   spent before the job even starts.
  */
  if (!ops && !owningClient && !rider) delete publicRecord.promiseBy;
  if (publicRecord.scheduling && !ops && !owningClient) {
    const { status, sameDay, tightDeadline, label } = publicRecord.scheduling;
    publicRecord.scheduling = { status, sameDay, tightDeadline, label };
  }
  // And the shop's own date is not the client's to see. Told it, a client
  // expects the job two days before the date they agreed to, and every
  // on-time order arrives late.
  if (!ops && !assignedSupplier && !rider) delete publicRecord.readyBy;

  if (!ops && !assignedSupplier) {
    delete publicRecord.supplierInvoiceFileIds;
    delete publicRecord.productionReassignmentEligible;
    delete publicRecord.productionNoCommunication;
    delete publicRecord.supplierPriceMinor;
    delete publicRecord.supplierSubtotalMinor;
    delete publicRecord.supplierPlatformPayoutMinor;
    delete publicRecord.supplierEarningsMinor;
    delete publicRecord.paymentAllocations;
    // A client never sees the shop's money, nor the wallet receipt that paid it.
    delete publicRecord.payoutReceiptFileIds;
    if (Array.isArray(publicRecord.payoutMilestones)) {
      publicRecord.payoutMilestones = publicRecord.payoutMilestones.map((milestone) => {
        const { amountMinor: _amountMinor, productionDeductionMinor: _productionDeductionMinor, priceAdjustmentMinor: _priceAdjustmentMinor, receiptFileId: _receipt, reference: _reference, ...visible } = milestone;
        return visible;
      });
    }
  }
  if ((ops || assignedSupplier) && reporting) publicRecord.supplierEarningsMinor = reporting.supplierSettlement.totalSupplierEarningsMinor;
  if (assignedSupplier && reporting) publicRecord.supplierSettlement = reporting.supplierSettlement;
  if (ops && reporting) {
    publicRecord.supplierSettlement = reporting.supplierSettlement;
    if (reporting.voucherFunding) publicRecord.voucherFunding = reporting.voucherFunding;
    publicRecord.platformRevenue = reporting.platformRevenue;
    publicRecord.deliverySettlement = reporting.deliverySettlement;
  }
  // The release desk pays a shop by scanning its own receiving QR, so the
  // account rides with every order Operations reads. Never for anyone else.
  if (store) {
    const settlement = refundSettlementFor(store, order);
    publicRecord.refundHold = refundHold(store, order);
    publicRecord.refundDisposition = settlement?.disposition || null;
    publicRecord.unpaidBalanceCancelled = Boolean(settlement?.disposition === "cancelled");
    if (ops || assignedSupplier) publicRecord.supplierSettlementPayouts = supplierRefundPayouts(store, order);
    if ((ops || rider) && settlement) publicRecord.refundDeliverySettlement = {
      riderEntitlementMinor: settlement.riderEntitlementMinor, settlementId: settlement.id,
    };
    if (ops) {
      const settlements = (store.refundSettlements || []).filter((row) => row.orderId === order.id);
      const payments = (store.refundPayments || []).filter((row) => settlements.some((s) => s.requestId === row.requestId));
      publicRecord.refundFinance = {
        approvedMinor: settlements.reduce((sum, row) => sum + row.totalMinor, 0),
        paidMinor: payments.reduce((sum, row) => sum + row.amountMinor, 0),
        refundedPrincipalMinor: settlements.reduce((sum, row) => sum + row.principalMinor, 0),
      };
      publicRecord.refundFinance.reservedMinor = publicRecord.refundFinance.approvedMinor - publicRecord.refundFinance.paidMinor;
    }
  }
  if (ops && store && order.supplierId) {
    publicRecord.supplierPayoutAccount = opsPayoutAccountProjection(store, order.supplierId);
  }
  if (rider) {
    delete publicRecord.payoutMilestones;
    delete publicRecord.payoutPlanVersion;
    delete publicRecord.quoteHistory;
    delete publicRecord.supplierDownpaymentRateBps;
    delete publicRecord.initialSupplierPrincipalMinor;
    delete publicRecord.supplierRemainderMinor;
    const paymentCollections = [publicRecord.payments, publicRecord.acceptedQuote?.payments];
    for (const payments of paymentCollections) {
      if (!payments) continue;
      for (const installment of Object.values(payments)) {
        if (!installment || typeof installment !== "object") continue;
        delete installment.componentLines;
        delete installment.supplierPrincipalRateBps;
      }
    }
    if (publicRecord.acceptedQuote) {
      delete publicRecord.acceptedQuote.paymentTerms;
      delete publicRecord.acceptedQuote.supplierDownpaymentRateBps;
    }
  }
  /*
    What "pickup" is, to the person reading it.

    The stored point is the assigned shop, because that is where a rider
    actually collects. A client is not going there: GRIDGO is the counter they
    bought from, a rider brings the finished job to GRIDGO's office, and they
    collect it there. So a collected order reads back with the office as its
    pickup, and a delivered one carries no origin at all for the client —
    they watch the rider and their own address, and the shop's coordinates are
    not theirs to have. Ops, the assigned supplier and riders are untouched.
  */
  if (owningClient && !ops) {
    if (order.orderType === "scan_copy") publicRecord.pickup = clone(order.pickup);
    else if (order.fulfillmentMode === "pickup") publicRecord.pickup = order.orderType === "express" ? clone(order.pickup) : gridgoOfficePoint();
    else delete publicRecord.pickup;
  }

  /*
   Nobody is delivering to a client who is collecting.

   A rider does carry a collected job, but only between two places that are
   GRIDGO's own -- the shop and the office counter. Handing the client a rider
   to watch invites them to set out while the job is still on the road, and
   dresses an errand of ours up as their delivery. What they are owed is the
   moment it is on the shelf, which the state already says.
  */
  if (owningClient && !ops && carriedToOffice(order)) delete publicRecord.riderId;

  /*
   Where a collected order is carried to.

   The client collects at GRIDGO Office, and a rider brings the finished run
   from the shop to that counter — so the job has a destination even though
   nobody is delivering to a home. It is not stored: a pickup job is required
   to have no drop-off, which is the older meaning of the word, where
   collecting meant the job never travelled.

   Supplied here instead, to the people who move it. Without it dispatch had
   no destination to draw and a rider's offer read as going nowhere.

   It replaces rather than fills. A collected order can still be carrying the
   address the client shopped with, and that address is not where this job is
   going — a rider sent to it would deliver work the client is on their way to
   the office to collect.
  */
  if (order.fulfillmentMode === "pickup") {
    if (ops || assignedSupplier || rider) publicRecord.dropoff = gridgoOfficePoint();
    else delete publicRecord.dropoff;
  }

  /*
   Where to courier a paper invoice is the client's own address book.

   The request names a person, an office and the hours somebody is there to
   receive a document. That is the client's correspondent, not a fact about
   the job: no shop prints it and no rider carries it, so neither has a reason
   to read it, and a deny-list projection that forgets to say so hands the
   client's office contact to every party on the order.

   Operations is who acts on it, so Operations and the client who asked keep
   it; everybody else reads the order without it.
  */
  if (!ops && !owningClient) delete publicRecord.physicalInvoiceRequest;

  if (!ops && !owningClient) {
    for (const installment of [publicRecord.payments, publicRecord.acceptedQuote?.payments].flatMap((payments) => Object.values(payments || {}))) {
      if (!installment || typeof installment !== "object") continue;
      delete installment.proofFileId;
      delete installment.reference;
      delete installment.submittedBy;
      delete installment.confirmedBy;
      delete installment.rejectedBy;
      delete installment.rejectionReason;
    }
  }
  if (['supplier', 'rider'].includes(user?.role)) {
    if (user.role === 'supplier') publicRecord.timeline = publicRecord.timeline.map(entry => {
      if (entry.state === 'delivered' || entry.by === order.clientId) {
        const plain = publicProgressTimeline([entry])[0];
        return { at: entry.at, state: entry.state, note: plain?.note || 'Client updated order' };
      }
      return entry;
    });
    const assignedRider = rider && (order.riderId === user.id || (store?.orderJobs || []).some(job => job.orderId === order.id && job.riderId === user.id));
    minimizePartyContact(publicRecord, assignedRider);
    if (rider) {
      if (publicRecord.payments) publicRecord.payments = Object.fromEntries(Object.entries(publicRecord.payments).map(([code, payment]) => [code, { status: payment?.status }]));
      // All ordinary rider projections (including active orders, lists and history)
      // omit client billing. The sole exception is the separate acknowledgement
      // receipt endpoint during the assigned rider's active, arrived door handover;
      // acknowledgement-receipts.js closes that access at completion/cancellation.
      // Never inline that receipt here, even while its dedicated read is allowed.
      for (const key of ['acceptedQuote','pendingQuote','quoteHistory','priceRange','invoice','billing',
        'acknowledgementReceipt','clientItemSubtotalMinor','grandTotalMinor','supplementalTotalMinor','totalIncludingSupplementsMinor',
        'credit','credits','organizationDiscountMinor','organizationDiscountRateBps','serviceFeeMinor',
        'serviceFeeRateBps','grossServiceFeeMinor','supplierSubtotalMinor','subtotalMinor','totalMinor',
        'supplierPlatformPayoutMinor','onlineDueMinor','initialOnlineMinor','finalOnlineMinor','directStoreDueMinor','paymentPlan','effectiveTotalMinor']) delete publicRecord[key];
    }
  }
  // The orders queue names the client. Only Operations and Super Admin receive
  // it. A shop, a rider, and the client keep the projection they already had.
  if (owningClient && order.orderType === 'express') {
    const profile = store?.supplierProfiles?.find(row=>row.userId===order.supplierId);
    if (profile && !profile.homePrinter && profile.supplierType !== 'home' && order.homePrinter?.supplierId !== order.supplierId) {
      publicRecord.shopName = profile.shopName || null;
      publicRecord.logo = expressShopLogo(store,order.supplierId,false);
    }
    publicRecord.clientItemSubtotalMinor = order.supplierSubtotalMinor + (order.grossServiceFeeMinor ?? order.serviceFeeMinor);
    for(const key of ['supplierSubtotalMinor','subtotalMinor','serviceFeeMinor','grossServiceFeeMinor','serviceFeeRateBps','serviceFeeSchedule','serviceFeeWorking','organizationDiscountRateBps','downpaymentPercent']) delete publicRecord[key];
    for(const payment of Object.values(publicRecord.payments||{})) delete payment.componentLines;
  }
  if (ops) publicRecord.clientName = clientNameFor(store, order.clientId);
  // Typed removal confirmation is a Super Admin capability. Never trust an
  // arbitrary historical orders.data contact field for this projection.
  delete publicRecord.clientEmail;
  if (user?.role === 'super_admin') publicRecord.clientEmail = store?.users?.find(row => row.id === order.clientId)?.email ?? null;
  delete publicRecord.removal;
  if (store?.users && user?.role === 'super_admin' && identityHasMembership(user, 'super_admin')) {
    const blockedReason = orderRemovalBlock(store, order);
    publicRecord.removal = { allowed: blockedReason === null, blockedReason };
  }
  if (ops || assignedSupplier) publicRecord.actions = (store?.orderActions || []).filter(row => row.orderId === order.id)
    .sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
    .map(row => ({ id: row.id, at: row.at, action: row.action, actor: { userId: row.actorUserId, name: row.actorName, role: row.actorRole, ...(row.actorPinStaffId ? {pinStaffId:row.actorPinStaffId} : {}) } }));
  if (order.expressOrder?.askPrice && order.expressOrder.priceDiscussion?.status !== 'agreed'
    && ['client', 'supplier'].includes(user?.role)) {
    for (const field of ['totalMinor', 'clientItemSubtotalMinor', 'subtotalMinor', 'supplierSubtotalMinor', 'serviceFeeMinor', 'onlineDueMinor']) {
      if (Object.hasOwn(publicRecord, field)) publicRecord[field] = null;
    }
    if (publicRecord.payments?.initial) publicRecord.payments.initial.amountMinor = null;
  }
  if (['staff','manager'].includes(user?.shopRole)) return staffOrderProjection(publicRecord);
  const projected = homePrinterResponse(store, owningClient && order.orderType === "express" ? expressClientProjection(publicRecord) : publicRecord, user);
  if (rider && !relatedRider && !shopVisibleTo(store?.supplierProfiles?.find(row => row.userId === order.supplierId), user)) {
    // A job can keep its offer without publishing the shop's pickup pin before acceptance.
    projected.pickup = null;
    for (const field of ['supplierId', 'supplierName', 'supplierContact']) delete projected[field];
  }
  return projected;
}

export function issueWindowExpiresAt(openedAt, issueWindowHours) {
  const opened = new Date(openedAt).getTime();
  return new Date(opened + issueWindowHours * 60 * 60 * 1000).toISOString();
}

/*
 Closing the issue window is one transition with two triggers: the clock, and
 the client saying the order arrived fine. Both end the same way -- the order
 completes -- so both go through here, and only the timeline note says which.

 Closing the window pays nobody on an escrow-plan order: its last share now
 waits for Operations or Super Admin (gridgo-web#58). Only a legacy four-stage
 order still has its retention released here, exactly as it was sold.
*/
function closeIssueWindow(store, order, at, { by, note }) {
  order.state = "completed";
  order.updatedAt = at;
  if (!Array.isArray(order.timeline)) order.timeline = [];
  order.timeline.push({ at, state: "completed", by, note });
  if (onlinePaymentClock(order)) {
    order.heldPaymentRelease = { at, by: by === 'system' ? 'timer' : 'client' };
    appendAudit(store, { actor: by === 'system' ? null : { id: by, role: 'client' },
      action: 'order.held_payment_released', entityType: 'order', entityId: order.id, orderId: order.id,
      reason: note, detail: order.heldPaymentRelease, before: { state: 'issue_window_open' },
      after: { state: order.state } }, { at });
  }
  if (isReviewData(order) || payoutPlanVersionOf(order) !== LEGACY_PAYOUT_PLAN_VERSION || supplementTotals(store, order).totalMinor > 0) return;
  // Completion never waits for a share the shop already has in cash.
  if (shopPaidInCash(order)) return;
  const retention = (order.payoutMilestones || []).find((item) => item.code === "retention");
  if (retention?.pofFileIds?.length && !supplierPayoutStatus(store,order.supplierId,at).held) {
    releaseMilestone(order, "retention", { id: "system", role: "system" }, at, store);
    order.timeline.push({
      at,
      state: "completed",
      by: "system",
      note: retention.status==='released'?"Client retention milestone released":"Retention is waiting for shop verification",
    });
  }
}

export function expireIssueWindows(store, at, {limit = 100} = {}) {
  let processed = 0;
  const timestamp = new Date(at).getTime();
  let changed = false;
  for (const order of store.orders || []) {
    if (order.state !== "issue_window_open" || !order.issueWindowExpiresAt) continue;
    if (new Date(order.issueWindowExpiresAt).getTime() > timestamp) continue;
    if (activePayoutHold(store, order)) continue;
    if (processed >= limit) break;
    processed += 1;
    closeIssueWindow(store, order, at, {
      by: "system",
      note: "Issue window expired with no active claim",
    });
    changed = true;
  }
  return changed;
}

/*
 The client confirming the order arrived with no problems.

 It is the issue window's other ending. Rather than sit out the clock, the
 owning client says the job is fine and the window closes now. It pays nobody:
 the shop's last share becomes releasable by Operations, and only a legacy
 four-stage order still has its retention released on the spot. The refusals
 are the two things the clock would also have waited on: the window has to be
 open, and nothing can be holding the payout -- a client with an open report
 cannot also call the job clean.
*/
export function confirmIssueWindow(store, order, actor, at) {
  if (order.state !== "issue_window_open") {
    fail(409, "issue_window_not_open", "This order is not in its issue window, so there is nothing to confirm.", {
      state: order.state,
    });
  }
  const openIssue = (store?.issues || []).find(
    (issue) => issue.orderId === order.id && !["resolved", "dismissed"].includes(issue.status),
  );
  if (openIssue || activePayoutHold(store, order)) {
    fail(409, "issue_open", "A problem is already reported on this order. Operations closes it once that is settled.", {
      issueId: openIssue?.id || null,
    });
  }
  closeIssueWindow(store, order, at, {
    by: actor.id,
    note: "Client confirmed the order arrived with no problems",
  });
  return order;
}
