import { requestShopFailureRefund } from './shop-failure-refund.js';
import { heldPaymentList, paymentDispute } from './held-payments.js';
import { assertShopNotPaidInCash, chooseOnlinePayment, clearUnpaidCashChoice, refreshClientPayment, staleCashRelease } from './shop-payment-method.js';
import { clearServiceStop, keepStopBeforeShopChange, recordServiceStop } from './service-stops.js';
import { publicExpressLocation } from './express-unavailable-shops.js';
import { EXPRESS_ARTWORK_DIRECT_URL_DRAIN_MS, EXPRESS_ARTWORK_REDIRECT_TTL_SECONDS, EXPRESS_SHOP_ARTWORK_ROUTE,
  expressReplacementDefaults, expressScopedArtworkActive, expressScopedArtworkReads, replacementWorkHold } from './express-replacement-policy.js';
import { TimedResponse, traceRequest, requestTiming, timeRequestPhase } from "./request-timing.js";
import { scanChatMedia } from './chat-media-privacy.js';
import { syncShopChatEvents } from './shop-chat.js';
import { leaderboardSettings, nextLeaderboardSettings } from './shop-leaderboard.js';
import { closeLeaderboardMonth, leaderboardMonthDue } from './shop-leaderboard-months.js';
import { routeShopLeaderboard } from './shop-leaderboard-routes.js';
import { isShopPhotoRoute, prepareShopPhoto, routeShopPhotos } from './shop-photos.js';
import { isShopSetupRoute, routeShopSetup, setupOwner } from './shop-setup.js';
import { isShopCodeRoute, routeShopCode, scanLock } from './shop-codes.js';
import { PAPER_PREVIEW } from './paper-eligibility.js';
import { routeMarketPrices, marketReminderDue, queueMarketReminders } from './market-admin.js';
import { loadMarketPolicy } from './market-policy.js';
import { routePaperPrices } from './paper-prices.js';
import { assertPaperAcceptance, canPrintPaperOrder } from './paper-express.js';
import { designPreview, validateDesignPreview, withDesignPreview } from './design-preview.js';
import { routeShopMapVisibility } from './shop-map-visibility-routes.js';
import { riderVerification, requestRiderReupload, notifyRiderReview, riderDocumentReview, startRiding, remindRider,
  resubmitRejectedRider, RIDER_DOCUMENT_STATUSES } from './rider-onboarding.js';
import { riderCase, hasStartedRiding, STARTER_JOB_LIMIT, RIDER_PAYOUT_QR_PURPOSE } from './rider-starter.js';
import { RIDER_PAYOUT_CONSENT, riderPayoutAccountProjection, saveRiderPayoutAccount } from './rider-payout-account.js';
import { completeRiderCommission, routeRiderCommissionFree, commissionReminderDue, queueCommissionReminders } from './rider-commission-free.js';
import { creditRiderDelivery, routeRiderPayouts, riderPayoutWorkDue, runRiderPayouts } from './rider-payouts.js';
import { riderCommissionFreeEnabled } from './rider-commission-policy.js';
import { homePrinterResponse, homePrinterStatus, homeSettings, homeProfile, snapshotHomePrinter } from './home-printers.js';
import { routeHomePrinters } from './home-printer-routes.js';
import { routeExpressGroups } from './express-group-routes.js';
import { validateGroupSettings } from './express-groups.js';
import { templatePhotoKey } from './product-template-media.js';
import {routeShopMoney,syncShopMoney,sweepShopMoney,shopMoneySettings,shopMoneyWorkDue,shopMoneyChanged} from './shop-money.js';
import {validateShopMoneySettings} from './shop-money-settings.js';
import {activeShopTransferForKey} from './shop-money-policy.js';
import { supplierCanWork, verificationSettings, verificationSummary, assertVerificationPolicyChange,
  prepareVerificationPayout, completeVerificationPayout, recordVerificationRecovery, reconcileVerificationRecovery, cancelVerificationReservation, markVerificationTransferUnknown, verificationReservationsForOrder, assertVerificationReplay, reconcileVerificationHolds, remindSupplierVerification } from "./supplier-verification.js";
import { supplierMatchBlockersFor } from "./supplier-eligibility.js";
import {recordPreparedSupplierTransfer} from './supplier-transfer-reconciliation.js';
import { changePaymentsFor, changePayoutsFor } from "./order-change-policy.js";
import { enforceShopWorkerBoundary } from './shop-worker-boundary.js';
import { bindShopDeviceRequest, effectiveShopRole, resolveShopWorker, managerRouteAllowed } from './shop-team-work.js';
import { shopPaused } from './shop-availability.js';
import { routeShopStatus } from './shop-status.js';
import { createRecapSweep } from './clients-waiting-recap.js';
import { DEMAND_LOCK, DEMAND_RATE_LIMIT, DEMAND_RATE_WINDOW_MS, clientsWaitingEnabled, demandFromBody, recordDemand, pendingDemands, liveDemandEvents,
  markDemandEvaluated, purgeDemandEvents, clientsWaitingAlerts, routeClientsWaiting } from './clients-waiting.js';
import { routeSupplierSignup, signupProjection, signupForShop, routeSignupSetup } from './supplier-signup.js';
import { routeWaitingShops } from "./waiting-shops.js";
import { supplierOnboardingSettings } from './supplier-onboarding.js';
import { addProductsSettings } from './add-products-settings.js';
import { bigOrdersSettings } from './big-orders-settings.js';
import { scanCopySettings, scanCopyPendingCorrection } from './scan-copy-settings.js';
import { checkDatedPayment, datedPaymentDue } from './dated-payment-window.js';
import { routeOrderFlow, isOrderFlowOfferPreview, prepareFlowLinks, orderFlowExpiryDue, expireOrderFlowRequests } from './order-flow.js';
import { routeBigOrders, directOrderDecision } from './big-orders.js';
import { bigOrderPreview, previewOrderAccess, previewStaff } from './big-order-preview.js';
import {
  routeScanCopy,
  onScanCopyPaymentConfirmed,
  onScanCopyReady,
  markScanCopyScanDeleted,
  scanCopySweepDue,
  sweepScanCopyLifecycle,
} from './scan-copy.js';
import { nextReleaseSwitches, releaseSwitches } from './release-switches.js';
import {
  PHOTO_VARIANT_PURPOSES,
  deletePhotoVariants,
  isPhotoVariantEligible,
  uploadPhotoVariants,
} from './photo-variants.js';
import {
  SHOP_PROFILE_PATH,
  buildShopProfile,
  isShopProfileRoute,
  shopProfileEnabled,
  signShopProfilePhotos,
} from './shop-profile.js';
import { categoryAddProductsFields } from './add-products.js';
import { supplierPayoutStatus } from './supplier-payout-policy.js';
import { supplierSupportsDocumentOrder } from './document-capabilities.js';
import { routeShopFileAccess, recordShopFileAccess, fileAccessJobs } from './shop-file-access.js';
import { isExpressDocumentOrder } from './express-offers.js';
import { awardExpressFriendPass } from './express-rewards.js';
import { expressRates, expressEvent, expressStatus, assertExpressPaymentSubmission, expireExpressPayments } from './express-orders.js';
import { expressAskPriceDefaults, expressCheckoutSettings, expressPriceLoweringDefaults, nextExpressCheckoutSettings } from './express-checkout-rules.js';
import { expressDeliveryMinimumMinor, paymentGatewayDisplayName } from './express-display-settings.js';
import { acceptFirstWorkDue, reopenExpressPayWindow, sweepAcceptFirst } from './express-accept-first.js';
import {
  KNOCK_PATH,
  KNOCK_LIMIT_MESSAGES,
  SHOP_KNOCKS_PATH,
  SHOP_KNOCK_PATH,
  SHOP_KNOCK_ACTION_PATH,
  isKnockRoute,
  createKnock,
  expireKnocks,
  knockEnabled,
  knocksDue,
  readKnock,
  withdrawKnocks,
  listShopKnocks,
  readShopKnock,
  declineShopKnock,
  acceptShopKnock,
} from './express-knocks.js';
import { discussionActive, resolvePriceDiscussion } from './express-price-discussion.js';
import { routeExpressOrders } from './express-routes.js';
import { routeOrderTracking, ratingAllowed } from './order-tracker.js';
import { riderPinBlocksPickup } from './pickup-pin.js';
import { DISPATCH_RETRY_DUE_SQL, RIDER_REOFFER_DUE_SQL, LEGACY_EXHAUSTED_SQL } from './dispatch-probes.js';
import { reconcileDispatchOffers, declineDispatchOffer, requireDispatchOffer, recordStarterAcceptance, offerTimeoutSeconds } from './dispatch-offers.js';
import { routeCash, collectCash, cashRequest, settleCashRedelivery } from './cash-routes.js';
import { hydrateCashWallets, reserveCash } from './cash-ledger.js';
import { cashAmounts, cashCovered, cashFail, cashSettings } from './cash-policy.js';
import { recordOrderActions } from './shop-order-actions.js';
import { shopMembershipsFor, selectedShop, assertActiveShop, shopSummary, staffRouteAllowed, identityShopRoute,
  supplierShopActor, notifyShopStaff, routeShopTeam, claimShopInvite, discoverShopInvites, previewShopInvite, isShopStaff, actorUserId, assertStaffFile } from './shop-team.js';
import { STAFF_LIST_PAGE, staffListPlan, staffPageRequested, staffPageBody } from './staff-list-pages.js';
import { ORDER_REMOVAL_ROUTE, removeOrder, activeOrderSql } from './order-removal.js';
import { routeTesterProgram } from './tester-program-routes.js';
import { routeReferrals } from './referral-routes.js';
import { bindSignupInvite, reconcileReferrals } from './referrals.js';
import { isQuoteListing, checkProductCartAccess } from "./quote-listings.js";
import { routePreviewProducts } from './preview-products.js';
import { routeQuoteRequests, expireQuoteRequests, quoteValidityDays, quoteSaveError } from "./quote-requests.js";
import { matchTesterInvites, reconcileTesterInvite, publicTesterInvites } from './tester-invites.js';
import { testerBudget } from './tester-rewards.js';
import { testerProgress, publicFoundingTester, reconcileFoundingTester, recordTesterCartStep, remindFoundingTesters } from './founding-testers.js';
import { isReviewData, sameReviewData, setReviewData, reviewReportView, includeReviewData, enforceReviewData, labelReviewNotifications, assertReviewMoneyAllowed, markReviewPayment } from './review-data.js';
import { canReadOrderArtwork, orderFileReadStore } from './order-file-access.js';
import { mapConcurrent } from './concurrent-map.js';
import { syncSupplierPerformance, routeSupplierPerformance } from './supplier-performance.js';
import { gatherIssueEvidence, problemPhotos, publicIssue } from './issue-evidence.js';
import { routeIssueDecisions } from './issue-decisions.js';
import { approvalPolicy, recordApprovalProof, assertApprovalBeforeProceeding, approveSample, routeApprovalProof } from './approval-proof.js';
import { routeAcknowledgement, issueAcknowledgement, recordAcknowledgementSignature } from './acknowledgement-receipts.js';
import { colourSettings } from './colour-pricing.js';
import { sourceColourRequest, queueColourRequest, colourPriceChecks } from './colour-analysis.js';
import { createColourWorker, createExpressPdfMaterializer } from './colour-worker.js';
import { measureExpressPrintInWorker, renderColourAnalysisInWorker } from './express-print-worker.js';
import { createExpressMeasurePrewarm } from './express-measure-prewarm.js';
import { createExpressPreviewHold } from './express-preview-hold.js';
import { signArtworkAttachments } from './artwork-attachments.js';
import { routeOrderChanges, releaseChangePayouts, closeUnavailableChanges } from './order-changes.js';
import { changePaymentPending, changeWindowOpen, supplementTotals, assertSupplementCollectionsUnique, changesFor } from './order-change-policy.js';
import { awaitedTopUp, shopMoveCoverBps } from './shop-move-pricing.js';
import { routeSampleFirst, sampleBatchHoldDays } from './sample-first.js';
import { specialInstructions, acknowledgeInstructions } from './special-instructions.js';
import { requestDeliveryPin, routeDeliveryPin } from './delivery-pin.js';
import { deliveryPinPaymentPending, deliveryPinLocked } from './delivery-pin-policy.js';
import { feeSchedule, feeSettings, nextFeeSettings, serviceFeePreview } from './service-fee.js';
import { organizationFeeMoney } from './organization-money.js';
import { riderPackingFlow, finishedProductPhotos, currentInspection, inspectedPackingPhotos, claimBlocksHandover, handoverRequirements } from './shop-handover.js';
import { createArtworkPreviews, isPreviewDocument, logPreviewFailure } from './artwork-preview.js';
import { appendAudit, currentAuditActor, deriveMissingAudit, readAudit, setAuditActor, withAuditRequest } from './audit.js';
import { parseGridgoApp, riderPacksMinimumBuilds, isRiderCustodyRoute, riderPacksUpdateRequired } from './app-builds.js';
import { syncSupplierInvoiceExpectations, routeSupplierInvoices } from './supplier-invoices.js';
import { routeSurveys } from './survey-routes.js';
import { routeOrderSharing } from './order-sharing.js';
import { validateDeliveryReminder } from './delivery-reminders.js';
import { finalizeDeliveryPackagePhotos } from './delivery-package-photos.js';
import { routePricingFeedback } from './pricing-feedback-routes.js';
import { syncSurveys } from './surveys.js';
import { PACKAGING_STATES, productionTransitionReadiness, supplierJobDetails } from './job-readiness.js';
import { ACTIVE_TRACKING_STATES, assignmentTime, pickupTime, currentRiderPings, latestPing, trackingSettings, locationFreshness, clientTracking, pingDiagnostics } from './rider-tracking.js';
import { routePromotions } from './promotion-routes.js';
import { reconcilePromotionInvites } from './promotions.js';
import { testerBootstrapNeedsWrite } from './client-bootstrap.js';
import { routeVouchers } from './voucher-routes.js';
import { confirmVoucher, sweepVouchers, voucherSweepDue, cancelVoucherReservations, restoreVoucherForRefund, returnUnpaidVoucher } from './vouchers.js';
import { routeOrganizationMembers, needsVerifiedAddresses, sweepMembers } from './organization-members.js';
import { memberListWorkDue } from './member-list.js';
import { createMemberInviteWorker } from './member-invite-email.js';
import { partnerFor, reconcileMemberPerks, releaseMemberPerk, selectMemberPerk, perkSnapshot, reserveMemberPerk } from './member-perks.js';
import { isEarlyAccessRoute, isStaffEarlyAccessRoute, routeEarlyAccess } from './early-access.js';
import { createEarlyAccessEmailWorker } from './early-access-email.js';
import { createVoucherEmailWorker } from './voucher-email.js';
import { routeLegal, validateEnrollmentConsent, recordEnrollmentConsent, recordArtworkConsent } from './legal.js';
import { loadVapid, createWebPushDelivery, routeWebPush, removeClientWebSubscriptions, unregisterWebSubscription } from "./web-push.js";
import { operatingHours, reviewTiming, operatingClockSnapshot, tagDelayedReviews, requireOperatingHours, outsideHoursMark } from './operating-hours.js';
import {
  FUNNEL_BURST, FUNNEL_DAILY_LIMIT, assertFunnelBody, buildFunnelEvent, insertFunnelEvent, readPricingDashboard, recentFunnelState,
} from "./pricing-dashboard.js";
import { routeAccountDeletion } from './account-deletion.js';
import { tooManyRequests } from "./support-rate-limit.js";
import { productionDuration, shopProductionDayMinutes, displayProductionDayMinutes } from "./production-days.js";
import { ANNOUNCEMENT_AUDIENCES, appendAnnouncement } from "./announcements.js";
import { isReleaseAnnouncementRoute, routeReleaseAnnouncement } from "./release-announcements.js";
import { parseBuildNumber } from "./release-channels.js";
import { routeHubHandover, prepareHandover, sweepHubReminders, completeHandover, checkHandoverAttempt } from './hub-handover.js';
import { redeemStaffInvite } from './staff-access.js';
import { routeOrganization, organizationProjection, sweepOfficerConfirmations } from "./organization-routes.js";
import { createOrganizationMailer } from "./organization-email.js";
import { officerSnapshot } from "./client-applications.js";
import { routeOrganizationStatements } from "./organization-statements.js";
import { approvedOrganization } from "./organization-money.js";
import { catalogReviewNotice } from "./catalog-review-routes.js";

import { rescheduleHold } from './order-reschedule-policy.js';
import { routeOrderReschedule, expireRescheduleRequests } from './order-reschedule.js';
import { assertPaymentProofUnused } from './payment-proof-use.js';
import { routeBaskets, basketForOrder } from "./baskets.js";
import { isArtworkCheckout, prepareArtworkCheckout, isExpressDraftWrite, prepareExpressDraftLinks, prepareExpressKnockLinks } from "./order-match-routes.js";
import { checkArtworkUpload } from "./artwork-file-check.js";
import { supplierArtworkReleased, recordFileCheckTransition } from "./artwork-gates.js";
import { prohibitedItemHold, assertProhibitedItemIntake } from './prohibited-items.js';
import { hubPickupSettings, settingsHubPickup } from "./hub-pickup.js";
import { routeShopRecovery } from './shop-recovery-routes.js';
import { startShopAcceptance, expireShopAcceptances, recordShopFailure, recoveryHeld } from './shop-recovery.js';
import { assessProductionLapses, productionPenaltySettings, supplierLapses, productionTiming, productionLatenessTier } from './production-penalties.js';
import { createFileRetention } from "./file-retention.js";
import { DEFAULT_SAVED_FILES_LIMIT_BYTES, ownLibraryFile, setFileSaved, savedFilesUsage,
  listSavedFiles, requestAccountSavedFileDeletion } from './saved-files.js';
import { packingPhotoFiles } from "./packing-progress.js";
import { productionPhotoFiles, signProductionPhotos } from "./production-progress.js";
import { routeRefunds } from "./refunds.js";
import { assertRefundWorkAllowed, collectionOnOrder, refundHold, refundSettlementFor } from "./refund-policy.js";
import { routeArtworkLinkCheck, hasShortArtworkLinks } from "./artwork-links.js";
import { createRealtimeTransport } from "./realtime-transport.js";
import { createApnsDelivery, routePushDelivery } from "./apns.js";
import { enqueueNotificationPushes, createOutboxWorker } from "./push-outbox.js";
import { createTokenValidator } from "./push-token-validation.js";
import { pushStats } from "./push-stats.js";
import { deriveDomainEvents, notifyAdmins } from "./domain-events.js";
import { originalDomainStore, DISPATCH_OFFERS_WITHHELD } from "./postgres-store.js";
import { clientSaveScope, isClientSavePath, isProfileSavePath, saveMaintenanceView } from './save-scope.js';
import { assertStoredSupplementUnique, assertStoredOrderPaymentGuards } from './save-guards.js';
import { saveUpkeepNeeded, pruneMatchSelections } from './save-upkeep.js';
import { TEST_OPERATIONS_FORBIDDEN, isTestOperationsUser, mergeTestOperationsView, reviewSubject, testOperationsRouteAllowed, testOperationsView } from "./test-operations.js";
import { hasRole, hasSupplierAppAccess, approvedRole, riderCanWork, riderCanReceiveOrder, canAccessOrder, notificationVisible, EVENT_ROLES, invalidateFrameVisible, shopFrameVisible } from "./notifications.js";
import { availableDispatch, dispatchWorkHeld, riderOfferVisible } from "./dispatch-policy.js";
import { requireShopDispatchHours } from './shop-dispatch-hours.js';
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyWebhook } from "@clerk/backend/webhooks";
import { recordUserSignIn } from './last-sign-in.js';
import {
  activateClerkClientProfile, clerkClientProfile,
  applyClerkIdentityCopy,
  applyClerkWebhookEvent,
  authConfiguration,
  authenticateBearerToken,
  clientEmailAvailable,
  createClerkBackend,
  loadClerkAppleAccount,
  verifyClerkClaims,
  authFailureBody,
} from "./auth.js";
import {
  selectActorRole,
  authorizationContextFor,
  approvalCaseFor,
  approvalCaseSummary,
  contextHasMembership,
  identityHasMembership,
  membershipFor,
  membershipSummary,
} from "./authorization-context.js";
import {
  APPROVAL_CASE_KINDS,
  APPROVAL_CASE_STATUSES,
  APPROVAL_DECISIONS,
  approvalDecisionInput,
  businessApplicationProjection,
  decideApprovalCase,
  LEGACY_ACCOUNT_SUSPEND_REASON,
  supplierApprovalReadiness,
  suspendedWithAccount,
} from "./approval-cases.js";
import {
  AttachmentError,
  attachCatalogItemPhoto,
  attachSupplierShopImage,
  attachRiderDocument,
  attachFileReference,
  authorizeFileAttach,
  authorizeFileAttachOwner,
  authorizeFileRead,
  authorizeDirectFileRead,
  authorizeFileUpload,
  createPendingFile,
  fileWithVisibleQuoteReferences,
  findFile,
  markFileDeleted,
  markFileReady,
  parseMultipartStream,
  publicFile,
  readArtworkMeasurements,
  resolveFileTarget,
  validateUploadFromDisk,
} from "./attachments.js";
import {
  isPublicSupplierCatalogRoute,
  routeSupplierCatalog,
} from "./catalog-routes.js";
import {
  isPrivateRiderProfileRoute,
  routeRiderProfile,
} from "./rider-profile-routes.js";
import { routeOrderMatch, isCartArtworkWrite, prepareCartArtworkLinks } from "./order-match-routes.js";
import {
  isPrivatePayoutAccountRoute,
  opsPayoutAccountProjection,
  routePayoutAccount,
} from "./payout-account.js";
import {
  bindPayoutReceipt,
  paymentReferenceValue,
  resolvePayoutReceipt,
} from "./payout-receipt.js";
import { rankShops, shopScoreboard, supplierReviewsView } from "./shop-reviews.js";
import { defaultShopSchedule, projectFinish } from "./availability.js";
import { catalogMediaLinks, catalogMediaOrigin, serveCatalogMedia } from './catalog-media.js';
import { decorateCatalogPhotoUrls as signCatalogPhotoUrls } from "./catalog-photo-urls.js";
import { privateCatalogItem, publicSupplierShop } from "./supplier-catalog.js";
import { approvedCatalogView } from './catalog-review-state.js';
import { reviewCatalogView } from './review-data.js';
import { ratingTags, reviewTags, visibleReviewComment, reviewPrivateLabels, shopRatingsSummary } from './shop-rating.js';
import {
  applyForBusiness,
  assertRiderLegacyVerificationReady,
  enrollRider,
  enrollSupplier,
  reapplyForApproval,
  requireIdempotencyKey,
  submitRiderApplication,
} from "./enrollment.js";
import {
  notifyClientPaymentRejected,
  notifyOpsIssueReported,
  notifyOpsJobNeedsQa,
  notifyOpsPaymentSubmitted,
  notifyOrderParties,
  notifyShopPayoutHeld,
} from "./client-order-notifications.js";
import {
  createNotificationEvents,
  formatInvalidateEvent,
  formatNotificationEvent,
  listInbox,
  notificationSnapshot,
  orderFromNotification,
  privilegedAdminMemberships,
  publicNotification,
  moveQueuedInvalidates,
  publishQueuedInvalidates,
  queueInvalidate,
  queueOrderInvalidate,
} from "./notifications.js";
import { createObjectStorage } from "./object-storage.js";
import {
  DEVICE_PLATFORMS,
  INSTALL_CHANNELS,
  announcementPushMessage,
  createPushDeliveryOrDisable,
  deviceTokensFor,
  isFcmTokenShaped,
  normalizeAnnouncementImageUrl,
  normalizeDeviceToken,
  publicDevice,
  pushMessageFor,
  registerDeviceToken,
  registerUnclaimedDeviceToken,
  releaseDeviceToken,
  removeDeviceTokenIds,
  unclaimedDeviceLimit,
  unregisterDeviceToken,
  validDeviceCapabilities,
} from "./push.js";
import {
  buildCategoryTree,
  resolveCategoryCode,
} from "./taxonomy.js";
import { routeTaxonomyDelete } from "./taxonomy-delete.js";
import { routeAccountProfile, themePreferenceFor } from "./account-profile-routes.js";
import { clientHomeSummary } from './client-home.js';
import { routeSeasonWindows, applySeasonNotices, manilaDate } from "./season-windows.js";
import { publicFeaturedPrints, routeFeaturedPrints } from './featured-prints.js';
import { routeHomePromotions } from './home-promotions.js';
import { requestDropoffConfirmation, routeDropoffConfirmation, deliveryDestination } from "./dropoff-confirmation.js";
import { routePhysicalInvoice } from "./physical-invoice-routes.js";
import { gridgoOfficePoint } from "./gridgo-office.js";
import { applyProductionNudges, continueAfterStepFailure } from "./production-inactivity.js";
import { formatMinorPhp, payoutStageLabel } from "./payout-copy.js";
import {
  calculateOrderMoney,
  clientRiderLocationPing,
  carriedToOffice,
  confirmIssueWindow,
  createPaymentSchedule,
  snapshotPayoutPlan,
  defaultOperationalSettings,
  defaultProductionNudge,
  estimatePriceRange,
  expireIssueWindows,
  isContainedPickup,
  issueWindowExpiresAt,
  jobDetailLinesFor,
  checklistDigest,
  cargoSummaryFor,
  pickupCountItemsFor,
  downpaymentPercentSetting,
  paymentSettled,
  PICKUP_CHECK_CODES,
  PICKUP_SIGN_OFF_PROMPT,
  publicOrderFor,
  recordDeliveryProof,
  releaseMilestone,
  OperationalError,
  validateOperationalSettings,
} from "./operational-model.js";
import { artworkGuidanceSettings, validateArtworkGuidance } from "./artwork-guidance.js";
import {
  parseAllowedOrigins,
  validateProductionServerEnvironment,
} from "./runtime-config.js";
import { createDatabase, DOMAIN_MUTATION_LOCK } from "./database.js";
import { createSupportMailer, emailConfigured } from "./support-mail.js";
import {
  isSupportDeskRoute,
  routeSupportDesk,
} from "./support-desk.js";
import { isSupportChatRoute, postMessage, routeSupportChat } from "./support-chat.js";
import {
  artworkDownloadAudits,
  orderArtworkFileIds,
  qaCheckState,
  qaClientActionAudit,
  qaRequestFileAudit,
  qaTickAudit,
} from "./qa-review.js";
import { isPickupChatRoute, pickupChatUnread, pickupChatUnreadCounts, purgeClosedPickupChats, routePickupChat } from "./pickup-chat.js";
import { routeClientShopChat, isClientShopChatRoute } from './client-shop-chat-routes.js';
import { routeTeamChats } from './team-chats.js';
import { prepareOrganizationLogo } from './organization-logo.js';
import { sanitizeChatUpload } from './chat-image-sanitizer.js';
import { purgeClosedDeliveryChats, routeDeliveryChat } from "./delivery-chat.js";
import { isOrderCallRoute, routeOrderCalls, reconcileCalls, callParty } from "./order-calls.js";
import {
  isFirstmateIssueReportsRoute,
  isStaffIssueReportsRoute,
  issueReportsPathname,
  routeFirstmateIssueReports,
  routeIssueReports,
  routeStaffIssueReports,
  routeConfirmIssueReportBug,
} from "./issue-reports.js";
import {
  createTracker,
  isAdminTrackerRoute,
  isFirstmateTrackerRoute,
} from "./tracker.js";
import {
  loadDeviceTokenStore,
  loadTesterProgramIdentityStore,
  loadKnockStore,
  loadShopKnockAuthStore,
  loadKnockAcceptStore,
  loadShopProfileStore,
  appendDirectNotifications,
  appendTesterProgramAudit,
  loadNotificationStore,
  loadInboxStore,
  loadDeliveryStore,
  loadPushDeliveryStore,
  isHotReadPath, isDispatchLocationRead, isClientHomeReadPath, isTeamReadPath, isPersonalClientReadPath, SHOP_HOME_READ_PATHS, isOwnerOrShopRead, isOrderSubresourceReadPath, isFilePreviewReadPath,
  readRiderPickupPage, loadHotReadStore, loadExpressReadStore, isOrderCallsListPath, loadOrderCallsReadStore, orderCallsRead, isPlainCallerReadPath,
  loadClientSaveStore, loadOrderMutationStore, loadPaymentQrStore, orderPushStore,
  loadClientSavePreflightStore,
  loadCheckoutPreflightStore,
  loadStore, loadReadOnlyStore,
  loadUploadIntakeStore, loadUploadMetadataStore,
  readFileRecord,
  saveArtworkPreviewPage,
  saveColourAnalysisDirect,
  finishExpressOutputUpload,
  readUploadReplay,
  recordUploadKey,
  savedUploadBytes,
  insertPendingUpload,
  finishPendingUpload,
  appendUploadAudit,
  loadColourSourceStore,
  loadColourSaveStore,
  loadClientBootstrapStore,
  loadProductionSweepStore,
  originalNotificationIds,
  saveDeviceTokenStore,
  saveStore,
} from "./postgres-store.js";
import { sweepCallLifecycle, purgeCallHistory, callSweepProbe } from './call-sweeps.js';
import { sweepExpressGroups, sweepGroupsWithLimits } from './express-group-sweeps.js';
import { PLAY_OPTIN_COPY, runPlayOptinReminders } from './play-optin.js';
import { isTesterProgramRoute, routeTesterProgram as routePlayTesterProgram } from './tester-program.js';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || "0.0.0.0";
const AUTH = authConfiguration(process.env);
const clerkBackend = createClerkBackend(AUTH);
// Sign-in (/auth/me) waits this long for the Clerk profile copy; see clerkProfileForSignIn.
const CLERK_PROFILE_WAIT_MS = 1000;
// A Clerk subject's in-flight marker stops counting after this long, so a call
// that never settles cannot block that subject's lookups or keep the map growing.
const CLERK_LOOKUP_MARKER_MS = 30_000;
const CLERK_PROFILE_TIMED_OUT = Symbol('clerk profile timed out');
// Clerk subject -> { startedAt } while its users.getUser call is in flight. Only a marker: no result is ever read through it.
const clerkProfileLookups = new Map();
const database = createDatabase(process.env);
// Baked into the image at build time (see Dockerfile). `/health` reports them so
// a deploy can be *proven* to have taken: a stale container answering `ok` is
// otherwise indistinguishable from a deploy that never happened.
const BUILD_COMMIT = process.env.GRIDGO_BUILD_SHA || "unknown";
const BUILD_TIME = process.env.GRIDGO_BUILD_TIME || "unknown";
const ALLOWED_ORIGINS = parseAllowedOrigins(process.env);
validateProductionServerEnvironment(process.env, ALLOWED_ORIGINS);
const objectStorage = createObjectStorage(process.env);
const mediaOrigin = catalogMediaOrigin(process.env);
const expressPdfMaterializer = createExpressPdfMaterializer({
  database, storage: objectStorage, load: () => load(),
  loadSource: fileId => loadColourSourceStore(database, fileId),
  loadForSave: (file, outputFileId) => loadColourSaveStore(database, file, outputFileId),
  finishDirect: finishExpressOutputUpload,
  save: store => save(store), now,
});
const drainColourAnalyses = createColourWorker({
  database, storage: objectStorage, load: () => load(),
  loadSource: fileId => loadColourSourceStore(database, fileId),
  loadForSave: file => loadColourSaveStore(database, file),
  saveDirect: saveColourAnalysisDirect,
  save: store => save(store), now, id,
  render: renderColourAnalysisInWorker,
  measureExpress: measureExpressPrintInWorker,
  onProductionPending: () => { expressPdfMaterializer.scheduleDrain(); },
  onJobSettled: fileId => { expressPreviewHold.settled(fileId); },
  // Counts only: shows in the log how often a preview reused the head start.
  onMeasured: ({ pages, read, reused, ms }) => { console.log(`[gridgo-api] express_measure pages=${pages} read=${read} reused=${reused} ${ms}ms`); },
});
const expressMeasurePrewarm = createExpressMeasurePrewarm({ env: process.env });
const expressPreviewHold = createExpressPreviewHold({
  env: process.env,
  // One keyed read on the pool, never inside a transaction.
  stillPending: async fileIds => (await database.query(
    `SELECT 1 FROM files WHERE file_id = ANY($1::text[]) AND state = 'ready'
       AND data @? '$.colourAnalyses[*] ? (@.status == "pending")' LIMIT 1`, [fileIds])).rowCount > 0,
});
const artworkPreviews = createArtworkPreviews({
  database, storage: objectStorage, now,
  readFile: (fileId, options) => readFileRecord(database, fileId, options),
  savePage: (file, page, state) => saveArtworkPreviewPage(database, file, page, state),
  onChange: async file => {
    const store = await loadDeliveryStore(database, { userIds: [file.ownerId] });
    queueInvalidate(store, { resource: 'files', id: file.fileId, userIds: [file.ownerId] });
    await realtimeTransport.enqueue(store, []);
  },
});
// Push is optional configuration, not a startup requirement. A hosted pilot
// without a usable service-account file must still serve every route — the
// phones simply fall back to in-app and SSE delivery — because the deploy that
// ships this code runs before an operator can install the secret. `/health`
// reports `push.status` as `disabled` or `misconfigured` with the reason, so
// the gap is loud rather than silent.
const pushDelivery = routePushDelivery(createPushDeliveryOrDisable(process.env),createApnsDelivery(process.env));
const supportMailer = createSupportMailer(process.env);
const drainEarlyAccessEmail = createEarlyAccessEmailWorker({ database, mailer: supportMailer });
const kickEarlyAccessMail = () => { void drainEarlyAccessEmail().catch(() => {
  console.warn('early_access_mail_drain_failed');
}); };
// Super Admin Tracker over GitHub. Optional: without GITHUB_TRACKER_TOKEN its
// routes answer 503 tracker_not_configured and nothing else changes.
const tracker = createTracker({
  env: process.env,
  database,
  storage: objectStorage,
  load: () => load(),
  save: (store) => save(store),
  audit: (store, entry) => audit(store, entry),
});
const fileRetention = createFileRetention({ database, storage: objectStorage,
  load: () => load(), save: (store) => save(store), now, id,
  enabled: process.env.GRIDGO_FILE_RETENTION_DELETE_ENABLED === "true",
});
// Ceiling on registrations nobody has signed in on. See `registerUnclaimedDeviceToken`.
const MAX_UNCLAIMED_DEVICES = unclaimedDeviceLimit(process.env);
const organizationMailer = createOrganizationMailer(process.env);
const drainVoucherEmail = createVoucherEmailWorker({ database, env: process.env });
const drainMemberInvites = createMemberInviteWorker({ database, env: process.env, id });
const enqueueMutation = (mutation) => database.transaction(mutation);
const uploadMetadataLock = (ownerId) => `gridgo-upload-metadata:${ownerId}`;
// The anonymous device routes touch nothing but device_tokens, so they commit
// under their own advisory lock and can never hold up the domain lock that
// serializes every credentialed platform mutation.
const enqueueDeviceMutation = (mutation) => database.transaction(mutation, { lockKey: "gridgo-device-tokens" });
const notificationEvents = createNotificationEvents();
const realtimeTransport = createRealtimeTransport({database,loadStore:loadDeliveryStore,events:notificationEvents,connectionString:process.env.DATABASE_URL});
const NOTIFICATION_HEARTBEAT_MS = Number(process.env.NOTIFICATION_HEARTBEAT_MS || 25_000);
// Longest a single notification stream stays open before the client must reconnect with a fresh token.
const NOTIFICATION_STREAM_MAX_MS = Number(process.env.NOTIFICATION_STREAM_MAX_MS || 10 * 60_000);
let storageInitializing = true;
let webPushDelivery = createWebPushDelivery();
let drainPushOutbox;

/**
 * Send freshly committed outbox rows now instead of on the next lifecycle
 * tick. Never awaited and never rejects: the triggering request has already
 * committed, and the tick remains the retry backstop. `drainPushOutbox` is
 * single-flight, so a burst of commits costs one drain plus one re-pass.
 */
function kickPushDrain() {
  drainPushOutbox().catch((error) => {
    console.warn(`push drain failed reason=${error?.message || "unknown"}`);
  });
}

/**
 * Clients waiting alerts (docs/EXPRESS_API.md#clients-waiting). The client's
 * POST /express/demand only writes its row; this matches it to shops and sends
 * the counted push under the domain lock, after that request has answered.
 * Single-flight: a burst of looks costs one pass plus one re-pass. Never
 * rejects; the lifecycle tick is the retry backstop for rows left pending.
 */
let clientsWaitingRun = null, clientsWaitingAgain = false;
function kickClientsWaitingAlerts() {
  if (clientsWaitingRun) { clientsWaitingAgain = true; return clientsWaitingRun; }
  clientsWaitingRun = (async () => {
    do { clientsWaitingAgain = false; await enqueueMutation(alertWaitingClients); } while (clientsWaitingAgain);
  })().catch((error) => {
    console.warn(`clients waiting alerts failed reason=${error?.message || "unknown"}`);
  }).finally(() => { clientsWaitingRun = null; });
  return clientsWaitingRun;
}

async function alertWaitingClients() {
  const at = now();
  const pending = await pendingDemands(database);
  if (!pending.length) return;
  const store = await load();
  const live = await liveDemandEvents(database, at);
  const pendingIds = new Set(pending.map(row => row.id));
  const { matches, changed, closedMatches } = clientsWaitingEnabled(store.settings)
    ? clientsWaitingAlerts(store, { live, pendingIds: live.filter(e => pendingIds.has(e.id)).map(e => e.id), at, id })
    : { matches: {}, changed: false };
  if (changed) await save(store);
  // A row the client refreshed meanwhile keeps waiting for the next pass.
  await markDemandEvaluated(database, pending, matches, at, closedMatches);
}

function notifyMissingJobDetails(store, order) {
  if (!order?.supplierId) return;
  const details = supplierJobDetails(order, jobDetailLinesFor(store, order), store);
  const labels = { material: 'material', zone: 'zone', promisedDate: 'promised date' };
  if (details.missing.length) notifyAdmins(store, 'order_job_details_missing',
    `Job details need review: ${details.missing.map(key => labels[key]).join(', ')}`, order,
    `job-details:${order.id}:${details.missing.slice().sort().join(',')}`, { createId: id, at: now() });
}

async function refreshFoundingTester(store, clientId) {
  // Probe on a read snapshot first. Almost every /me and /auth/me finds
  // nothing to write, and need not queue behind every mutation for the
  // domain lock (seconds at busy times) to learn that.
  const probe = await loadClientBootstrapStore(database, clientId);
  if (!testerBootstrapNeedsWrite(probe, clientId, { id, at: now() })) return probe;
  return enqueueMutation(async () => {
    let latest = await loadClientBootstrapStore(database, clientId);
    const ctx = { id, at: now() };
    if (!testerBootstrapNeedsWrite(latest, clientId, ctx)) return latest;
    // A real change keeps the complete, audited save boundary. The probe and
    // this reload run under the same transaction-scoped domain advisory lock.
    latest = await load();
    let changed = matchTesterInvites(latest, ctx);
    changed = reconcilePromotionInvites(latest, ctx) || changed;
    changed = recordTesterCartStep(latest, clientId, ctx.at) || changed;
    changed = reconcileFoundingTester(latest, clientId, ctx) || changed;
    changed = reconcileTesterInvite(latest, clientId, ctx) || changed;
    if (changed) await save(latest);
    return latest;
  });
}

async function broadcastPlayOptin({ app, recipientIds, actor, at }) {
  const store = await load();
  const { announcement } = appendAnnouncement(store, {
    audience: `${app}s`, app, recipientIds, actor, type: 'play_optin',
    title: 'Help us launch GRIDGO on Play', body: PLAY_OPTIN_COPY,
  }, { id, at, audit });
  await save(store, { notificationsOnly: true });
  return announcement;
}

function shortExpressArtworkUrl(store, user, file) {
  return user.role === 'supplier' && file?.purpose === 'artwork' && file.references?.some(ref => ref.type === 'order'
    && store.orders.some(order => order.id === ref.id && expressScopedArtworkActive(store.settings, order)));
}

function scopedShopArtwork(store, user, orderId, fileId) {
  const order = store.orders.find(order => order.id === orderId);
  const file = findFile(store, fileId);
  if (user?.role !== 'supplier' || order?.supplierId !== user.id || !supplierCanWork(store, user.id)
    || !expressScopedArtworkReads(order).some(read => read.fileId === fileId)
    || !canReadOrderArtwork(user, store, order, fileId, 'artwork', file)) {
    throw new AttachmentError(403, 'forbidden', 'This artwork is unavailable on this Express order.');
  }
  authorizeFileRead(user, store, file);
  if (file.state !== 'ready' || file.purpose !== 'artwork' || !file.objectKey || file.deleteRequestedAt || file.deletedAt) {
    throw new AttachmentError(409, 'artwork_not_ready', 'This artwork is no longer ready to download.');
  }
  return { order, file };
}

async function recordArtworkDownloadAuthorization(req, store, user, file, orderIds) {
  for (const orderId of orderIds) {
    const order = store.orders.find(order => order.id === orderId);
    if (order && fileAccessJobs(store, user, order, file).length) {
      recordShopFileAccess(store, user, order, file, { action: 'download_authorized',
        deviceId: req.headers['x-gridgo-device-id'] || 'unspecified', at: now() });
    }
  }
  audit(store, { actor: user, action: 'artwork.download_authorized', entityType: 'file', entityId: file.fileId,
    orderId: orderIds.length === 1 ? orderIds[0] : null,
    detail: { purpose: file.purpose }, before: null, after: { authorized: true } });
  await save(store);
}

/** The first row per id, as `rows.find(row => row.id === id)` returns it. */
function firstById(rows) {
  const byId = new Map();
  for (const row of rows || []) if (!byId.has(row.id)) byId.set(row.id, row);
  return byId;
}

async function deliverDirectNotifications(deliveryStore, notifications, at = now()) {
  if (!notifications?.length) {
    await realtimeTransport.enqueue(deliveryStore, []);
    return;
  }
  await appendDirectNotifications(database, notifications);
  const queued = await enqueueNotificationPushes(database, deliveryStore, notifications, at);
  if (queued > 0 && (pushDelivery.configured || webPushDelivery.configured)) database.afterCommit(kickPushDrain);
  await realtimeTransport.enqueue(deliveryStore, notifications);
}

function save(view, options) {
  return timeRequestPhase('save', () => saveDomain(view, options));
}

async function saveDomain(view, { notificationsOnly = false, finalSave = false, appendNotifications } = {}) {
  // A scoped delivery graph is read-only. Only append its new inbox rows.
  if (appendNotifications) return deliverDirectNotifications(view, appendNotifications);
  // A test operations view commits through its underlying full store.
  const store = mergeTestOperationsView(view);
  if (store !== view) moveQueuedInvalidates(view, store);
  if (notificationsOnly) {
    // Tester broadcasts share the durable save/outbox/realtime boundary but
    // never invoke order, file, reward or lifecycle maintenance.
    const previousIds = originalNotificationIds(store);
    const created = store.notifications.filter(notification => !previousIds.has(notification.id));
    await saveStore(database, store);
    const queued = await enqueueNotificationPushes(database, store, created, now());
    if (queued > 0 && (pushDelivery.configured || webPushDelivery.configured)) database.afterCommit(kickPushDrain);
    await realtimeTransport.enqueue(store, created);
    return;
  }
  validateGroupSettings(store.settings);
  const scope = clientSaveScope(store);
  const maintenance = saveMaintenanceView(store);
  if (!scope) {
    const beforeOrders=firstById(originalDomainStore(store)?.orders);
    for(const order of store.orders||[]) {
      const previous=beforeOrders.get(order.id);
      if(order.state==='cancelled' && previous && previous.state!=='cancelled'
        && order.cancelledBy===order.supplierId)recordVerificationRecovery(store,order,{at:order.cancelledAt||now(),failureId:`cancelled:${order.cancelledAt||order.id}`,actor:{id:order.cancelledBy,role:'supplier'},id});
      if(reconcileVerificationRecovery(store,order,{at:now(),actor:{role:'system'},id}))queueOrderInvalidate(store,order,['payouts']);
    }
    reconcileVerificationHolds(store,{at:now(),actor:{role:'system'},id});
  }
  const flushMaintenanceInvalidates = () => { if (maintenance !== store) moveQueuedInvalidates(maintenance, store); };
  let closedSavedFiles = 0;
  const savedOwners = new Set((maintenance.files || []).filter(file => file.state !== 'deleted'
    && (file.savedAt || file.saveToMyFilesRequestedAt)).map(file => file.ownerId));
  for (const owner of store.users || []) {
    if ((!scope || owner.id === scope.clientId) && owner.accountStatus === 'removed' && savedOwners.has(owner.id)) {
      closedSavedFiles += requestAccountSavedFileDeletion(maintenance, owner.id, { at: now(), audit });
    }
  }
  if (closedSavedFiles) database.afterCommit(() => { void fileRetention.reconcile().catch(() => console.warn('saved file closure cleanup deferred')); });
  enforceReviewData(maintenance, originalDomainStore(store));
  if ((maintenance.files || []).some(file => file.colourAnalyses?.some(job => job.status === "pending"))) database.afterCommit(() => { void drainColourAnalyses().catch(() => console.warn("colour worker failed")); });
  if (scope) await assertStoredSupplementUnique(database);
  else assertSupplementCollectionsUnique(store);
  syncSupplierInvoiceExpectations(maintenance, originalDomainStore(store), { at: now(), id, audit });
  flushMaintenanceInvalidates();
  await reconcileCalls(database, store, { createId: id, at: now(), ...(scope ? { orderIds: maintenance.orders.map(row => row.id) } : {}) });
  // Only orders cancelled in this save; a client-scoped save never cancels an order.
  const ordersBefore = scope ? null : originalDomainStore(store)?.orders;
  const cancelledOrderIds = new Set(ordersBefore ? (() => { const before = firstById(ordersBefore);
    return maintenance.orders.filter(order => order.state === 'cancelled' && before.get(order.id)?.state !== 'cancelled').map(order => order.id); })() : []);
  cancelVoucherReservations(maintenance, { id, at: now(), cancelledOrderIds });
  reconcileMemberPerks(maintenance, { id, at: now() });
  flushMaintenanceInvalidates();
  syncSurveys(maintenance, { id, at: now() });
  flushMaintenanceInvalidates();
  reconcilePromotionInvites(store, { id, at: now(), ...(scope ? { clientIds: [scope.clientId] } : {}) });
  const previousStore = originalDomainStore(store);
  if (previousStore) {
    const touched = new Set();
    for (const key of ['orders', 'issues', 'refundSettlements', 'orderSurveys', 'carts', 'cartLines', 'users']) {
      const rowKey = row => key === 'orderSurveys' ? row.orderId : row.id;
      const previous = new Map((previousStore[key] || []).map(row => [rowKey(row), row]));
      for (const row of store[key] || []) if (JSON.stringify(row) !== JSON.stringify(previous.get(rowKey(row)))) {
        const order = key === 'orders' ? row : store.orders.find(o => o.id === row.orderId);
        const clientId = order?.clientId || row.clientId || (key === 'users' ? row.id : key === 'cartLines' ? store.carts.find(c => c.id === row.cartId)?.clientId : null);
        if (clientId) touched.add(clientId);
      }
    }
    matchTesterInvites(store, { id, at: now(), ...(scope ? { clientIds: [scope.clientId] } : {}) });
    for (const clientId of touched) {
      // Incidental order maintenance (invoice expectations, lifecycle metadata)
      // must not turn save() into a historical/bulk award sweep.
      const progressChanged = JSON.stringify(testerProgress(previousStore, clientId).missions)
        !== JSON.stringify(testerProgress(store, clientId).missions);
      recordTesterCartStep(store, clientId, now());
      if (progressChanged) {
        reconcileFoundingTester(store, clientId, { id, at: now() });
        reconcileTesterInvite(store, clientId, { id, at: now() });
      }
    }
  }
  // Invite a friend (api#596): a friend's first confirmed payment awards both
  // vouchers. Scoped saves skip it; the one-second upkeep probe catches those.
  if (!scope) reconcileReferrals(store, { id, at: now() });
  const before = new Map((originalDomainStore(store)?.orders || []).map(order => [order.id, order]));
  if (scope) await assertStoredOrderPaymentGuards(database);
  for (const order of maintenance.orders || []) {
    if (order.state === 'cancelled' && discussionActive(order)) {
      resolvePriceDiscussion(store, order, 'cancelled', { at: now(), id, actor: currentAuditActor() });
      order.shopAcceptance.status = 'withdrawn';
    }
    if(!scope) awardExpressFriendPass(store,order,before.get(order.id),{id,at:now()});
    if(order.orderType==='express' && order.expressOrder.events.at(-1)?.state!==expressStatus(order)) expressEvent(store,order,expressStatus(order),{id,at:now()});
    const previous = before.get(order.id);
    if (replacementWorkHold(order) && previous && (previous.state !== order.state
        || previous.supplierId !== order.supplierId || previous.shopRecovery?.status !== order.shopRecovery?.status)) {
      throw Object.assign(new Error('Resolve the pending file replacement before changing the order.'), { status: 409, code: 'express_file_replacement_pending' });
    }
    if (before.get(order.id)?.state !== order.state && ["payment_authorized", "production"].includes(order.state)) assertApprovalBeforeProceeding(order);
    const topUpPending = changesFor(store, order).some(row => row.status === 'pending_confirmation' && awaitedTopUp(order, row));
    if (changePaymentPending(store, order) && (!changeWindowOpen(order)
        || order.supplierId !== before.get(order.id)?.supplierId || (order.shopRecovery && order.shopRecovery.status !== 'accepted' && !topUpPending))) {
      throw Object.assign(new Error('Resolve the submitted change transfer before closing production or changing shops.'), { status: 409, code: 'change_payment_pending' });
    }
    if (before.get(order.id)?.supplierId !== order.supplierId && supplementTotals(store, order).totalMinor > 0) {
      throw Object.assign(new Error('Reconcile the paid supplement before reassignment.'), { status: 409, code: 'change_payment_reconciliation_required' });
    }
    closeUnavailableChanges(store, order, { at: now(), id, audit });
    if (deliveryPinPaymentPending(order) && deliveryPinLocked(order)) {
      throw Object.assign(new Error('Verify or reject the submitted delivery transfer before dispatch or closure.'), { status: 409, code: 'delivery_pin_payment_pending' });
    }
    if (order.deliveryPin && !before.get(order.id)?.riderId && order.riderId) {
      order.deliveryPin.dispatchedAt ||= now();
    }
    // Existing completed/ready orders keep their legacy contract until a new
    // physical readiness transition; unrelated saves never activate the gate.
    if (before.get(order.id)?.state !== order.state && ['ready_for_dispatch', 'awaiting_collection'].includes(order.state)) {
      prepareHandover(store, order, { at: now() });
    }
    if (order.state === 'cancelled' && before.get(order.id)?.state !== 'cancelled' && order.starterRiderAcceptances) {
      for (const riderId of Object.keys(order.starterRiderAcceptances)) {
        queueInvalidate(store, { resource: 'identity', userIds: [riderId] });
        queueInvalidate(store, { resource: 'approvals', id: riderCase(store, riderId)?.id });
      }
    }
  }
  syncSupplierPerformance(store, { at: now(), id, clockStore: originalDomainStore(store) || store,
    ...(scope ? { orderIds: maintenance.orders.map(order => order.id) } : {}) });
  sweepHubReminders(maintenance, { at: now(), id });
  flushMaintenanceInvalidates();
  const previousFiles = new Map((originalDomainStore(store)?.files || []).map(file => [file.fileId, file]));
  for (const file of maintenance.files || []) {
    if (file.purpose !== 'supplier_invoice' || file.state !== 'ready') continue;
    for (const ref of file.references || []) {
      if (ref.type !== 'order' || (previousFiles.get(file.fileId)?.references || []).some(r => r.type === 'order' && r.id === ref.id)) continue;
      const order = store.orders.find(o => o.id === ref.id);
      notifyAdmins(store, 'supplier_invoice_scanned', 'Supplier invoice scan received', order, `invoice-scan:${file.fileId}`, { createId: id, at: now() });
      if (order) queueOrderInvalidate(store, order, ['orders']);
    }
  }
  if (!scope) { await hydrateCashWallets(database,store); reconcileDispatchOffers(store, { at: now(), id, audit }); }
  if(!scope&&shopMoneyChanged(store,originalDomainStore(store)))syncShopMoney(store,{at:now(),id});
  deriveMissingAudit(store, originalDomainStore(store));
  recordOrderActions(store, originalDomainStore(store));
  await syncShopChatEvents(database, store, originalDomainStore(store), now());
  // Shop details invalidate the public catalogue and every supplier's
  // availability. Resolve those audiences without hydrating their accounts.
  const catalogueAudience = scope?.supplierProfileSave ? (await database.query(`SELECT u.id, EXISTS (
    SELECT 1 FROM user_role_memberships m WHERE m.user_id=u.id AND m.role='supplier'
  ) AS supplier FROM users u ORDER BY u.position`)).rows : null;
  deriveDomainEvents(store, originalDomainStore(store), { createId: id, at: now(), catalogueAudience });
  await sweepGroupsWithLimits(database,store,{id,at:now()});
  notifyShopStaff(store, originalDomainStore(store), { id });
  labelReviewNotifications(store, originalDomainStore(store));
  const ordersById=firstById(store.orders);
  for(const n of store.notifications||[]) {
    const o=n.orderId&&ordersById.get(n.orderId);
    if(o?.groupOrder&&n.userId===o.clientId&&(!n.appRole||n.appRole==='client')&&['express_order','order_supplier_accepted','order_assignment_changed','order_receipt_ready','order_rate_reminder'].includes(n.type))n.push=false;
  }
  // A client who sends an Express job to any shop (or whose account is removed)
  // ends their waiting knocks in this transaction (CEO answer Q8; docs/EXPRESS_API.md#knock-a-closed-shop).
  // Switch off: no statement (a knock left waiting ends by the sweep).
  const previousUsers = new Map((originalDomainStore(store)?.users || []).map(user => [user.id, user]));
  const knockClients = originalDomainStore(store) && knockEnabled(store.settings) ? [...new Set([
    ...(store.orders || []).filter(order => order.orderType === 'express' && order.clientId && !before.has(order.id)).map(order => order.clientId),
    ...(store.users || []).filter(user => user.accountStatus === 'removed' && previousUsers.get(user.id)?.accountStatus !== 'removed').map(user => user.id),
  ])] : [];
  const withdrawnKnocks = await withdrawKnocks(database, knockClients, now());
  for (const knock of withdrawnKnocks) {
    audit(store, { actor: { role: 'system' }, action: 'express_knock.withdrawn', entityType: 'express_knock', entityId: knock.id,
      detail: { supplierId: knock.supplier_id, status: 'withdrawn' } });
  }
  if (withdrawnKnocks.length) {
    const withdrawnShops = [...new Set(withdrawnKnocks.map(knock => knock.supplier_id))];
    const { rows: memberRows } = await database.query(
      `SELECT DISTINCT user_id FROM (
         SELECT user_id FROM shop_memberships WHERE shop_id = ANY($1::text[]) AND status = 'active'
         UNION
         SELECT user_id FROM user_role_memberships WHERE user_id = ANY($1::text[]) AND role = 'supplier'
       ) members`,
      [withdrawnShops],
    );
    queueInvalidate(store, { resource: 'notifications', userIds: memberRows.map(row => row.user_id) });
  }
  const previousNotificationIds = originalNotificationIds(store);
  const createdNotifications = (store.notifications || []).filter(
    (notification) => !previousNotificationIds.has(notification.id),
  );
  await saveStore(database, store, { finalSave });
  const pushStore = await orderPushStore(database, store, createdNotifications);
  const queuedPushes = await enqueueNotificationPushes(database, pushStore, createdNotifications, now());
  if (queuedPushes > 0 && (pushDelivery.configured || webPushDelivery.configured)) database.afterCommit(kickPushDrain);
  await realtimeTransport.enqueue(store,createdNotifications);
}

/** Inbox row plus a staff-only refetch ping. Party apps never receive either. */
async function notifyStaffDesk({ type, title, occurrenceKey, resource, id: resourceId }) {
  await enqueueMutation(async () => {
    // Desk writes already hold their own transaction lock. Nested transactions
    // reuse it, so take the domain lock explicitly before loading its snapshot.
    await database.query("SELECT pg_advisory_xact_lock(hashtext($1))", [DOMAIN_MUTATION_LOCK]);
    const latest = await load();
    notifyAdmins(latest, type, title, null, occurrenceKey, { createId: id, at: now() });
    queueInvalidate(latest, { resource, ...(resourceId ? { id: resourceId } : {}) });
    await save(latest);
  });
}

/** Staff replies share the message transaction and the normal save/outbox boundary. */
async function notifySupportParty({ thread, message }) {
  if (thread.staffPeerUserId || !["client", "supplier", "rider"].includes(thread.partyRole)) return;
  await enqueueMutation(async () => {
    await database.query("SELECT pg_advisory_xact_lock(hashtext($1))", [DOMAIN_MUTATION_LOCK]);
    const latest = await load();
    const at = message.createdAt;
    const quiet = latest.notifications.some(n => n.userId === thread.partyUserId
      && n.appRole === thread.partyRole && n.type === "support_message" && n.threadId === thread.id
      && !n.read && !n.deletedAt && Date.parse(at) - Date.parse(n.at) < 5 * 60_000);
    if (quiet) return;
    latest.notifications.push({
      id: id("ntf"), userId: thread.partyUserId, appRole: thread.partyRole,
      type: "support_message", threadId: thread.id,
      title: "Message from Operations", body: "Operations sent you a message. Open your support chat to read it and reply.",
      read: false, at,
    });
    await save(latest);
  });
}

/**
 * Push a platform-wide announcement to every handset nobody has signed in on.
 *
 * The single exception to "`save()` is the only place push fires", and it is
 * not one a call site can forget: an unclaimed device has no user, so there is
 * no notification record for it to be derived from, and no `save()` to hook.
 * The rule the hook exists to enforce — one push per readable notification —
 * still holds, because this path carries no notification at all. It is shared by
 * staff announcements and release announcements, and `pushDelivery.send` refuses
 * anything but a stranger-safe message for these devices regardless.
 */
function deliverAnnouncementPush(devices, { title, body, imageUrl, releaseChannel, releaseTrack }) {
  if (!pushDelivery.configured || devices.length === 0) return;
  fanOutPush("announcement", announcementPushMessage({ title, body, imageUrl, releaseChannel, releaseTrack }), devices);
}

async function legalEvent({ action, id: entityId, actor, detail, before, after, reason }) {
  const latest = await load();
  audit(latest, { actor, action, entityType: action.startsWith('privacy.') ? 'privacy_request' : 'legal_document', entityId, detail, before, after, reason });
  notifyAdmins(latest, action, action.startsWith('privacy.') ? 'Privacy request updated' : 'Legal record updated', null, `${action}:${entityId}:${id('event')}`, { createId: id, at: now() });
  queueInvalidate(latest, { resource: action.startsWith('privacy.') ? 'privacy-requests' : 'legal' });
  await save(latest);
}
async function legalResponse(req, res, url, user = null) {
  const result = await routeLegal({ req, url, user, database, readBody, onEvent: legalEvent,
    signPdf: async fileId => {
      const file = (await database.query("SELECT object_key FROM files WHERE file_id=$1 AND state='ready' AND purpose='legal_document'", [fileId])).rows[0];
      if (!file) throw Object.assign(new Error('file_not_found'), {status:404,code:'file_not_found'});
      return objectStorage.presignGet(file.object_key);
    } });
  if (!result) return false;
  res.setHeader('Cache-Control', 'no-store');
  if (result.csv != null) {
    res.writeHead(200, { ...res.gridgoCorsHeaders, 'Content-Type': 'text/csv; charset=utf-8',
      'Content-Disposition': 'attachment; filename="legal-acceptances.csv"',
      'Access-Control-Expose-Headers': 'X-Request-Id, Server-Timing, X-Next-Offset, Date',
      ...(result.nextOffset != null ? {'X-Next-Offset':String(result.nextOffset)} : {}) });
    res.end(result.csv);
  } else send(res,result.status,result.body);
  return true;
}

async function deletionRequestEvent({ action, id: requestId, eventId, actor, detail }) {
  const latest = await load();
  if (action === 'account_deletion_request_completed') {
    // Web intake never proves ownership and must not link a library by email.
    const request = (await database.query('SELECT user_id FROM account_deletion_requests WHERE id=$1', [requestId])).rows[0];
    if (request?.user_id) await removeClientWebSubscriptions(database, request.user_id);
    if (request?.user_id && requestAccountSavedFileDeletion(latest, request.user_id, { at: now(), actor, audit })) {
      database.afterCommit(() => { void fileRetention.reconcile().catch(() => console.warn('saved file deletion deferred')); });
    }
  }
  audit(latest, { actor, action, entityType: 'account_deletion_request', entityId: requestId, detail });
  const title = action === 'account_deletion_requested' ? 'Account deletion requested'
    : action === 'account_deletion_request_completed' ? 'Account deletion completed' : 'Apple revocation updated';
  notifyAdmins(latest, action, title, null, `${action}:${requestId}:${eventId || ''}`, { createId: id, at: now() });
  queueInvalidate(latest, { resource: 'account-deletion-requests' });
  await save(latest);
}

/**
 * Fire-and-forget fan-out shared by both push paths. Cannot reject: whatever
 * created the message is already committed, and neither a dead phone nor
 * an unreachable Google may turn that into a failed request.
 */
function fanOutPush(label, message, devices) {
  pushDelivery
    .send(message, devices)
    .then((results) => {
      for (const result of results) {
        if (!result.ok && !result.prune) {
          console.warn(`push delivery failed ${label} device=${result.deviceId} code=${result.code}`);
        }
      }
      return pruneDeadDeviceTokens(results.filter((result) => result.prune).map(({ deviceId }) => deviceId));
    })
    .catch((error) => {
      console.warn(`push delivery error ${label} reason=${error?.message || "unknown"}`);
    });
}

/**
 * Drop registrations FCM reported as gone. Left in place, they fill the database
 * with reinstalled and wiped phones and cost a request on every later send.
 *
 * Re-reads the database snapshot in a transaction instead of editing the caller's
 * copy: by the time FCM answers, that copy is stale and writing it back would
 * lose whatever landed in between.
 */
async function pruneDeadDeviceTokens(deviceIds) {
  if (deviceIds.length === 0) return;
  await enqueueMutation(async () => {
    const latestStore = await load();
    const removed = removeDeviceTokenIds(latestStore, deviceIds);
    if (removed === 0) return;
    await save(latestStore);
    console.warn(`push pruned ${removed} unregistered device token(s)`);
  });
}
function id(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString("hex")}`;
}
function now() {
  return new Date().toISOString();
}

async function compensatePendingFile(fileId, objectKey) {
  try {
    // A commit may have reached PostgreSQL even if the connection lost its reply.
    const pending = await readFileRecord(database, fileId);
    if (pending?.state !== 'pending_upload') return;
    if (PHOTO_VARIANT_PURPOSES.includes(pending.purpose)) {
      await deletePhotoVariants(objectStorage, objectKey).catch(() => {});
    }
    await objectStorage.deleteObject(objectKey);
    await enqueueMutation(async () => {
      const latestFile = await readFileRecord(database, fileId);
      if (latestFile?.state !== "pending_upload") return;
      markFileDeleted(latestFile, now());
      await finishPendingUpload(database, latestFile);
    });
  } catch {
    // The pending record is the durable reconciliation marker for the next successful boot.
  }
}

let previewDrainBusy = false;
let previewRetryTimer;
let previewDeferTimer;
function scheduleArtworkPreviewDrain(delayMs = 300) {
  if (previewDeferTimer) return;
  previewDeferTimer = setTimeout(() => {
    previewDeferTimer = undefined;
    void drainArtworkPreviews();
  }, delayMs).unref();
}
async function drainArtworkPreviews() {
  if (previewDrainBusy || storageInitializing) return;
  previewDrainBusy = true;
  try {
    for (;;) {
      const { rows: [job] } = await database.query(
        'SELECT file_id FROM artwork_preview_queue ORDER BY queued_at, file_id LIMIT 1',
      );
      if (!job) break;
      await artworkPreviews.prewarm(job.file_id);
      await database.query('DELETE FROM artwork_preview_queue WHERE file_id=$1', [job.file_id]);
    }
  } catch (error) {
    if (error.code === 'preview_busy') {
      previewRetryTimer ??= setTimeout(() => {
        previewRetryTimer = undefined;
        void drainArtworkPreviews();
      }, 1_000).unref();
    } else {
      console.warn('artwork preview queue deferred');
    }
  } finally {
    previewDrainBusy = false;
  }
}

function validateUploadKey(value) {
  if (value === undefined) return;
  if (typeof value !== 'string' || !/^[A-Za-z0-9._:-]{1,200}$/.test(value)) {
    throw new AttachmentError(400, 'invalid_idempotency_key', 'Use a 1 to 200 character Idempotency-Key.');
  }
}

function writeJsonResponse(res, status, body) {
  if (res.writableEnded || res.destroyed) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...(res.requestTrace?.upload && { "Content-Length": Buffer.byteLength(payload) }),
    ...(res.gridgoCorsHeaders || {}),
  });
  res.end(payload);
}

function transitionRefusalMessage(code) {
  return {
    forbidden: 'This account cannot update this order. Refresh the job or ask Operations for help.',
    order_not_found: 'This order is no longer available. Refresh your jobs.',
    handover_verification_required: 'Complete the verified handover before closing this order.',
    shop_acceptance_expired: 'The shop acceptance time has expired. Operations must arrange the next step.',
    shop_cancel_reason_required: 'Explain why the shop cannot take this job, using at most 2,000 characters.',
    payout_held: 'Operations must resolve the payout hold before releasing payment.',
    payment_authorization_started: 'Payment review has already started. Operations must review any price change.',
    quote_supersession_reason_required: 'Explain why the existing quote needs to change.',
    supplier_payment_terms_required: 'Set the shop payment terms before issuing a quote.',
    quote_stale: 'The quote has changed. Refresh the order and review the latest quote.',
    payment_plan_not_offered: 'The shop does not offer this payment plan. Refresh and choose an available plan.',
    invalid_payment_plan: 'Choose a supported payment plan for this fulfillment method.',
    pickup_not_available: 'This shop does not offer pickup. Choose an available fulfillment method.',
  }[code] || 'This step could not be completed. Refresh the order and ask Operations to review what is needed.';
}

function send(res, status, body, { afterCommit = true } = {}) {
  if(res.gridgoHomePrivacy)body=res.gridgoHomePrivacy(body);
  if (status >= 400 && status < 500 && res.gridgoTransitionRefusal) {
    const record = res.gridgoTransitionRefusal;
    delete res.gridgoTransitionRefusal;
    return record(status, body);
  }
  if (afterCommit && database.inWriteTransaction()) {
    database.afterCommit(() => writeJsonResponse(res, status, body));
    return;
  }
  writeJsonResponse(res, status, body);
}

function clerkWebhookSigningSecret() {
  return String(process.env.CLERK_WEBHOOK_SIGNING_SECRET || "").trim();
}

function readRawBody(req) {
  if (Object.hasOwn(req, "gridgoRawBody")) return Promise.resolve(req.gridgoRawBody);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024 && !tooLarge) {
        tooLarge = true;
        chunks.length = 0;
        reject(
          new AttachmentError(
            413,
            "request_body_too_large",
            "This request body is larger than 1 MiB. Remove extra data and try again.",
            { maxBytes: 1024 * 1024 },
          ),
        );
      } else if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      if (tooLarge) return;
      req.gridgoRawBody = Buffer.concat(chunks);
      resolve(req.gridgoRawBody);
    });
    req.on("error", reject);
  });
}

async function verifiedClerkWebhookEvent(req) {
  const signingSecret = clerkWebhookSigningSecret();
  if (!signingSecret) {
    const error = new Error("Clerk webhook signing secret is not configured.");
    error.status = 503;
    error.code = "webhook_unconfigured";
    throw error;
  }
  const raw = await readRawBody(req);
  const request = new Request("https://gridgo.invalid/webhooks/clerk", {
    method: "POST",
    headers: {
      "svix-id": String(req.headers["svix-id"] || ""),
      "svix-timestamp": String(req.headers["svix-timestamp"] || ""),
      "svix-signature": String(req.headers["svix-signature"] || ""),
      "content-type": "application/json",
    },
    body: raw,
  });
  try {
    return await verifyWebhook(request, { signingSecret });
  } catch {
    const error = new Error("This Clerk webhook could not be verified. Check the signing secret and retry.");
    error.status = 400;
    error.code = "invalid_webhook";
    throw error;
  }
}

function readBody(req) {
  if (req.gridgoBodyError) return Promise.reject(req.gridgoBodyError);
  if (Object.hasOwn(req, "gridgoParsedBody")) return Promise.resolve(req.gridgoParsedBody);
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > 1024 * 1024 && !tooLarge) {
        tooLarge = true;
        chunks.length = 0;
        reject(
          new AttachmentError(
            413,
            "request_body_too_large",
            "This request body is larger than 1 MiB. Remove extra data and try again.",
            { maxBytes: 1024 * 1024 },
          ),
        );
      } else if (!tooLarge) {
        chunks.push(chunk);
      }
    });
    req.on("end", () => {
      if (tooLarge) return;
      if (!chunks.length) {
        req.gridgoParsedBody = {};
        return resolve(req.gridgoParsedBody);
      }
      try {
        req.gridgoParsedBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        resolve(req.gridgoParsedBody);
      } catch {
        reject(
          new AttachmentError(
            400,
            "invalid_json",
            "The request body is not valid JSON. Fix the JSON syntax and try again.",
          ),
        );
      }
    });
    req.on("error", reject);
  });
}

function sendDomainError(res, error, options) {
  return send(res, error.status || 500, {
    error: error.code || "server_error",
    message: error.message,
    ...(error.details || {}),
  }, options);
}

async function decorateCatalogPhotoUrls(store, body, { publicRead = true } = {}) {
  await signCatalogPhotoUrls(store, body, {
    publicLinks: publicRead ? catalogMediaLinks(store, mediaOrigin) : undefined,
    findFile,
    presignGet: (key) => objectStorage.presignGet(key),
  });
}

const PAYMENT_QR_PUBLIC_PATH = "/public/payment-qr";

function readyPaymentQrFile(store) {
  const fileId = store?.settings?.paymentQrFileId;
  if (!fileId) return null;
  const file = findFile(store, fileId);
  if (
    !file
    || file.purpose !== "payment_qr"
    || file.state !== "ready"
    || file.deletedAt
    || file.deleteRequestedAt
    || !file.objectKey
  ) {
    return null;
  }
  return file;
}

/**
 * Shop builds released before the 8 December Add products answers open the new
 * flow on `enabled === true` and dead-end there, and the server cannot tell
 * builds apart. So `enabled` reads `false` to everyone but Operations and Super
 * Admin, and `shopFlowEnabled` carries the real switch for the builds that read
 * it. The stored switch still governs every server behaviour.
 */
function projectedAddProductsSwitch(settings, user) {
  const real = addProductsSettings(settings);
  const staff = ['ops_admin', 'super_admin'].includes(user?.role);
  return { enabled: staff ? real.enabled : false, autoApprove: real.autoApprove, shopFlowEnabled: real.enabled };
}

function publicOperationalSettings(settings, store = null, user = null) {
  const {
    paymentQrFileId: _paymentQrFileId,
    featuredPrints: _featuredPrints,
    pricingFixedCostsMinor: _pricingFixedCostsMinor,
    pricingPaymentFeeBps: _pricingPaymentFeeBps,
    ...rest
  } = settings || {};
  if (user?.role !== 'super_admin' || !contextHasMembership(authorizationContextFor(user), 'super_admin')) {
    delete rest.supplierOnboarding;
    delete rest.designPreview;
    delete rest.shopSignPagesEnabled;
  }
  if (!['ops_admin', 'super_admin'].includes(user?.role)) {
    delete rest.officialReceiptsReleased;
    delete rest.organizationTiersEnabled;
    delete rest.expressRates;
    delete rest.expressCheckout;
    delete rest.shopLeaderboard;
    delete rest.serviceFeeSchedule;
    delete rest.scheduledServiceFee;
  } else {
    rest.expressCheckout = expressCheckoutSettings(settings);
    if (user.role === 'super_admin') rest.shopLeaderboard = leaderboardSettings(settings);
    else delete rest.shopLeaderboard;
  }
  const paymentQr = { method: "qr_manual", caption: "QR Ph", gatewayDisplayName: paymentGatewayDisplayName(settings) };
  const file = store ? readyPaymentQrFile(store) : null;
  if (file) paymentQr.imageUrl = `${PAYMENT_QR_PUBLIC_PATH}?v=${encodeURIComponent(file.fileId)}`;
  return {
    ...rest,
    expressDeliveryMinimumMinor: expressDeliveryMinimumMinor(settings),
    // A capability, not a setting: POST /express/drafts keeps files[].artworkLinks (docs/EXPRESS_API.md#design-links).
    expressDesignLinks: true,
    ...Object.fromEntries(Object.keys({ ...expressAskPriceDefaults, ...expressPriceLoweringDefaults, ...expressReplacementDefaults }).map(key => [key, settings[key] ?? false])),
    expressFileReplacementDirectUrlsDrainUntil: settings.expressFileReplacementDirectUrlsDrainUntil ?? null,
    paymentGatewayDisplayName: paymentGatewayDisplayName(settings),
    riderPacksMinimumBuilds: riderPacksMinimumBuilds(settings),
    foundingTesterLaunchAt: rest.foundingTesterLaunchAt ?? null,
    testerMonthlyBudgetMinor: rest.testerMonthlyBudgetMinor ?? null,
    testerSignupFormUrlTemplate: rest.testerSignupFormUrlTemplate ?? null,
    inviteLinkBaseUrl: rest.inviteLinkBaseUrl ?? null,
    colourDetection: colourSettings(settings),
    operatingHours: operatingHours(settings),
    homePrinter: homeSettings(settings),
    shopMoney: shopMoneySettings(settings),
    addProducts: projectedAddProductsSwitch(settings, user),
    bigOrders: bigOrdersSettings(settings),
    scanAndCopy: scanCopySettings(settings),
    ...releaseSwitches(settings),
    riderCommissionBps: rest.riderCommissionBps ?? 8_000,
    riderCommissionFreeEnabled: riderCommissionFreeEnabled(settings),
    riderOfferTimeoutSeconds: offerTimeoutSeconds(rest),
    shopTeamJoinQrRefreshSeconds: rest.shopTeamJoinQrRefreshSeconds ?? 60,
    shopEarlyAccessEnabled: rest.shopEarlyAccessEnabled === true,
    clientRiderLocationRevealDistanceMeters: rest.clientRiderLocationRevealDistanceMeters ?? 1_000,
    riderLocationRefreshIntervalSeconds: trackingSettings(rest).refreshIntervalSeconds,
    riderLocationStaleAfterSeconds: trackingSettings(rest).staleAfterSeconds,
    downpaymentPercent: downpaymentPercentSetting(rest),
    shopMoveCoverBps: shopMoveCoverBps(rest),
    sampleBatchHoldDays: sampleBatchHoldDays(rest),
    clientShopChatContactThreshold: rest.clientShopChatContactThreshold ?? 3,
    orderChatCloseAfterPickupHours: rest.orderChatCloseAfterPickupHours ?? 24,
    savedFilesLimitBytes: rest.savedFilesLimitBytes ?? DEFAULT_SAVED_FILES_LIMIT_BYTES,
    hubPickup: settingsHubPickup(settings),
    hubPickupEnabled: rest.hubPickupEnabled === true,
    handoverOtpEnabled: rest.handoverOtpEnabled === true,
    serviceFeeVisibleToClient: rest.serviceFeeVisibleToClient ?? true,
    physicalInvoiceRequestsEnabled: rest.physicalInvoiceRequestsEnabled === true,
    coverSpineRequired: rest.coverSpineRequired === true,
    shopReceiptScanRequired: rest.shopReceiptScanRequired === true,
    expressRiderPinRequired: rest.expressRiderPinRequired === true,
    quoteValidityDays: quoteValidityDays(rest),
    approvalProofRequired: rest.approvalProofRequired === true,
    productionNudge: rest.productionNudge ?? defaultProductionNudge(),
    productionPenalty: productionPenaltySettings(rest),
    artworkGuidance: artworkGuidanceSettings(rest),
    paymentQr,
  };
}

/**
 * Lock-screen and in-app broadcast pictures. Unauthenticated on purpose: FCM
 * fetches this URL from Google, and a signed MinIO URL would expire before a
 * shop opened the alert. Only `announcement_image` files that are ready.
 */
async function serveAnnouncementImage(req, res, store, pathname) {
  const fileId = pathname.slice("/public/announcement-images/".length);
  const file = findFile(store, fileId);
  if (
    !file
    || file.purpose !== "announcement_image"
    || file.state !== "ready"
    || file.deletedAt
    || file.deleteRequestedAt
    || !file.objectKey
  ) {
    return send(res, 404, { error: "announcement_image_not_found" });
  }
  try {
    const headers = {
      "Content-Type": file.detectedContentType || "application/octet-stream",
      "Cache-Control": "public, max-age=86400",
      "Content-Length": String(file.size),
      ...(res.gridgoCorsHeaders || {}),
    };
    if (req.method === "HEAD") {
      res.writeHead(200, headers);
      res.end();
      return;
    }
    const stream = await objectStorage.getObject(file.objectKey);
    res.writeHead(200, headers);
    stream.on("error", () => {
      if (!res.writableEnded) res.destroy();
    });
    stream.pipe(res);
  } catch (error) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (error instanceof AttachmentError || (error && Number.isInteger(error.status) && error.code)) {
      return sendDomainError(res, error);
    }
    throw error;
  }
}

/**
 * GRIDGO's one receiving QR. Unauthenticated on purpose: checkout needs the
 * plate even when totals are not ready, and a signed MinIO URL would expire
 * while a client still has the sheet open. Only the current ready `payment_qr`.
 */
async function servePaymentQr(req, res, store) {
  const file = readyPaymentQrFile(store);
  if (!file) {
    return send(res, 404, { error: "payment_qr_not_found" });
  }
  try {
    const headers = {
      "Content-Type": file.detectedContentType || "application/octet-stream",
      "Cache-Control": "public, max-age=86400",
      "Content-Length": String(file.size),
      ...(res.gridgoCorsHeaders || {}),
    };
    if (req.method === "HEAD") {
      res.writeHead(200, headers);
      res.end();
      return;
    }
    const stream = await objectStorage.getObject(file.objectKey);
    res.writeHead(200, headers);
    stream.on("error", () => {
      if (!res.writableEnded) res.destroy();
    });
    stream.pipe(res);
  } catch (error) {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (error instanceof AttachmentError || (error && Number.isInteger(error.status) && error.code)) {
      return sendDomainError(res, error);
    }
    throw error;
  }
}

/** Whether the caller presented a bearer token at all — valid or not. */
function hasBearerToken(req) {
  return /^Bearer\s+(.+)$/i.test(req.headers.authorization || "");
}

/**
 * Verify the request's Clerk token once per request and reuse the verdict.
 *
 * Verification can reach the Clerk JWKS endpoint over the network, and every
 * mutation handler runs inside the transaction that holds the global mutation
 * advisory lock — so the network round trip must happen before the transaction
 * starts, never inside it, or a slow Clerk API stalls every platform mutation.
 */
async function verifiedClerkClaimsFor(req) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  const token = m?.[1] || null;
  if (!token) return null;
  if (!req.gridgoVerifiedClaims) {
    req.gridgoVerifiedClaims = await timeRequestPhase("auth", () => verifyClerkClaims(token, AUTH));
  }
  return req.gridgoVerifiedClaims;
}

/** Whether the bearer belongs to a test operations identity; see test-operations.js. */
async function testOperationsSession(req) {
  if (!hasBearerToken(req)) return false;
  const subject = (await verifiedClerkClaimsFor(req))?.claims?.sub;
  if (!subject) return false;
  const { rows } = await database.query(`SELECT 1 FROM users u WHERE u.clerk_user_id = $1 AND u.review_data
    AND EXISTS (SELECT 1 FROM user_role_memberships m WHERE m.user_id = u.id AND m.role = 'ops_admin')
    AND NOT EXISTS (SELECT 1 FROM user_role_memberships m WHERE m.user_id = u.id AND m.role = 'super_admin')`, [subject]);
  return rows.length > 0;
}

async function authenticateRequest(req, store, { recordSignIn = true } = {}) {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization || "");
  const verified = await verifiedClerkClaimsFor(req);
  const auth = await timeRequestPhase("auth", () => authenticateBearerToken(m?.[1] || null, store, AUTH, verified));
  if (auth.user) {
    bindShopDeviceRequest(store,req,auth.user);
    setAuditActor(auth.user);
    if (recordSignIn) noteLastAuthenticated(auth.user, verified.claims?.sid);
  }
  return auth;
}

function wantsShop(req, store, user, role) {
  if (!user || (role && role !== 'supplier')) return false;
  return role === 'supplier' || req.headers['x-gridgo-shop-id'] || user.role === 'supplier'
    || (user.role === 'staff' && shopMembershipsFor(store, user.id).length);
}
function shopBootstrap(req, store, user, pathname) {
  if (!wantsShop(req, store, user, pathname === '/auth/me/supplier' ? 'supplier' : req.headers['x-gridgo-role'])) return null;
  const member = selectedShop(store, user, req.headers['x-gridgo-shop-id']);
  if (!member) return null;
  if (member.status === 'removed') assertActiveShop(member);
  const worker=resolveShopWorker(store,req,user,member,now());
  if (!worker && member.userId === member.shopId && member.role === 'owner' && member.status === 'active') return null;
  const held = accountHoldDenial(user);
  if (held) throw Object.assign(new Error(held.error), { status: 403, code: held.error });
  return { user: { id: user.id, name: user.name, role: 'supplier' }, shop: {...shopSummary(store, member),...(worker?{role:worker.role,worker}: {})},
    memberships: [{ role: 'supplier' }], approvalCases: [] };
}
// The retired product catalogue sells packs of 100 flyers and boxes of
// 100 cards. A draft takes the policy in force when its owner submits it.
async function checkLegacySend(database, user, order, at) {
  const policy = await bigOrderPreview(database, user);
  if (!policy) return;
  const serviceId = { prod_sticker: 'ap_stickers', prod_flyer: 'ap_flyers',
    prod_card: 'ap_business_cards', prod_apparel: 'ap_shirts' }[order.productId];
  const packageQty = ['prod_flyer', 'prod_card'].includes(order.productId) ? 100 : 1;
  order.bigOrderDecision = directOrderDecision(policy, [{
    serviceId, item: { pricingUnit: 'per_package', packageQty }, line: { quantity: order.quantity },
  }], at);
}

function shopRequestActor(req, store, user, role) {
  if (!wantsShop(req, store, user, role)) return null;
  const member = selectedShop(store, user, req.headers['x-gridgo-shop-id']);
  if (!member) return null;
  assertActiveShop(member);
  const worker=resolveShopWorker(store,req,user,member,now());
  const shopRole=worker?.role || effectiveShopRole(store,member);
  // Existing Owners without an explicit app role keep the legacy role resolver.
  if (!worker && shopRole === 'owner' && member.shopId === user.id && !role) return null;
  const pathname = new URL(req.url, 'http://localhost').pathname;
  if (shopRole !== 'owner' && !staffRouteAllowed(req.method, pathname) && !(shopRole === 'manager' && managerRouteAllowed(req.method,pathname))) {
    throw Object.assign(new Error('shop_owner_required'), { status: 403, code: 'shop_owner_required' });
  }
  if (identityShopRoute(pathname)) {
    if (worker) throw Object.assign(new Error('shop_owner_required'),{status:403,code:'shop_owner_required'});
    // Inbox/device ownership always remains the signed-in person's, not the shop.
    const actor = new Proxy(user, { get(target, key) {
      if (key === 'role') return 'supplier';
      if (key === 'shopRole') return shopRole;
      if (key === 'shopId') return member.shopId;
      return target[key];
    } });
    return actor;
  }
  return supplierShopActor(store, user, member,worker);
}
function requestActor(req, store, user, role) {
  const held = user && accountHoldDenial(user);
  if (held) throw Object.assign(new Error(held.error), { status: 403, code: held.error });
  const actor = shopRequestActor(req, store, user, role)
    || selectActorRole(store, user, role, { restrictMemberships: Boolean(role) });
  if (actor) setAuditActor(actor);
  return actor;
}

/**
 * First time GRIDGO accepts each verified session, for every role.
 * Session fingerprints and the monotonic timestamp commit together, outside
 * the request transaction. This does not create `staff.sign_in` audit rows.
 */
function noteLastAuthenticated(user, sessionId) {
  const at = now();
  // Do not change the request's store: a later save must not reintroduce this
  // optional write into the domain transaction. Directory reads see persisted
  // telemetry on a subsequent load.
  void recordUserSignIn(database, user.id, sessionId, at);
}

/**
 * The Clerk profile for /auth/me's name, email and photo copy, or null when
 * there is none to use: Clerk did not answer within CLERK_PROFILE_WAIT_MS, it
 * failed, or this subject already has a lookup in flight (a retry starts no
 * second call). A result that arrives after its request answered is discarded,
 * never saved; the stored copy catches up on the next sign-in Clerk answers in
 * time, or through the Clerk user webhook. Backend SDK 3.16.5 offers no request
 * deadline, so the call itself is unbounded, as it was when every sign-in
 * waited on it; the marker keeps it to one call per subject at a time.
 */
async function clerkProfileForSignIn(user) {
  const subject = user.clerkUserId, at = performance.now();
  const inFlight = clerkProfileLookups.get(subject);
  if (inFlight && at - inFlight.startedAt < CLERK_LOOKUP_MARKER_MS) return null;
  for (const [key, marker] of clerkProfileLookups) if (at - marker.startedAt >= CLERK_LOOKUP_MARKER_MS) clerkProfileLookups.delete(key);
  const marker = { startedAt: at };
  clerkProfileLookups.set(subject, marker);
  const call = Promise.resolve().then(() => clerkBackend.users.getUser(subject)).catch(() => null);
  void call.finally(() => { if (clerkProfileLookups.get(subject) === marker) clerkProfileLookups.delete(subject); });
  let timer;
  const answer = await Promise.race([call,
    new Promise((resolve) => { timer = setTimeout(resolve, CLERK_PROFILE_WAIT_MS, CLERK_PROFILE_TIMED_OUT); })]);
  clearTimeout(timer);
  return answer === CLERK_PROFILE_TIMED_OUT ? null : answer;
}

// Clerk owns sign-in. Record the first authenticated app bootstrap for a session;
// the one-way session fingerprint deduplicates refreshes without storing credentials.
async function recordStaffSignIn(req, store, user) {
  const staffRole = ['super_admin', 'ops_admin', 'staff'].find(role => hasRole(store, user.id, role));
  const session = req.gridgoVerifiedClaims?.claims?.sid;
  if (!staffRole || !session) return;
  const actor = { ...user, role: ['super_admin', 'ops_admin', 'staff'].includes(user.role) ? user.role : staffRole };
  const sessionHash = crypto.createHash('sha256').update(session).digest('hex');
  if (store.auditLog.some(row => row.action === 'staff.sign_in' && row.actorId === user.id && row.detail?.sessionHash === sessionHash)) return;
  await enqueueMutation(async () => {
    const latest = await load();
    if (latest.auditLog.some(row => row.action === 'staff.sign_in' && row.actorId === user.id && row.detail?.sessionHash === sessionHash)) return;
    setAuditActor(actor);
    audit(latest, { actor, action: 'staff.sign_in', entityType: 'user', entityId: actor.id,
      detail: { sessionHash, observation: 'authenticated_app_bootstrap' }, before: null, after: { authenticated: true } });
    await saveStore(database, latest);
  });
}

/**
 * All Clerk network traffic a mutation needs, performed before its transaction.
 * Activation additionally loads the Clerk user profile; a failure is carried as
 * `clerkUser: null` so the handler can still answer its ordering-sensitive
 * 401/403 checks against the store before reporting Clerk as unavailable.
 */
async function verifyClerkBeforeMutation(req, pathname) {
  const verified = await verifiedClerkClaimsFor(req);
  await timeRequestPhase("auth", () => enforceShopWorkerBoundary(database,req,verified?.claims,now()));
  const needsClerkProfile = [
    "/auth/staff/redeem",
    "/auth/shop-invites",
    "/auth/shop-invites/claim",
    "/auth/clerk/activate",
    "/auth/clerk/enroll/supplier",
    "/auth/clerk/enroll/rider",
    '/auth/clerk/supplier-signup',
  ].includes(pathname);
  if (req.method === 'POST' && needsVerifiedAddresses(pathname) && verified?.claims?.sub) {
    if (tooManyRequests(`member-match:${verified.claims.sub}`, 30, 10 * 60_000)) { req.gridgoClerkUser = { clerkUser: null, limited: true }; return verified; }
    try { req.gridgoClerkUser = { clerkUser: await clerkBackend.users.getUser(verified.claims.sub) }; } catch { req.gridgoClerkUser = { clerkUser: null }; }
    return verified;
  }
  if (["POST","PATCH"].includes(req.method) && needsClerkProfile && verified?.claims?.sub) {
    try {
      req.gridgoClerkUser = { clerkUser: await clerkBackend.users.getUser(verified.claims.sub) };
    } catch {
      req.gridgoClerkUser = { clerkUser: null };
    }
  }
  return verified;
}

/** Client account types for branding (GRIDGO vs GRIDGO Business). Not inferred from orgName. */
const CLIENT_ACCOUNT_TYPES = new Set(["individual", "business", "organization"]);
const FIXED_AUTH_ROLES = new Map([
  ["/auth/me/client", "client"],
  ["/auth/me/supplier", "supplier"],
  ["/auth/me/rider", "rider"],
  ["/auth/me/ops", "ops_admin"],
  ["/auth/me/admin", "super_admin"],
]);

/**
 * Safe default when a client has no recorded type: individual.
 * Business branding must be explicit opt-in, never accidental from orgName.
 */
function resolveClientAccountType(u) {
  if (u && CLIENT_ACCOUNT_TYPES.has(u.accountType)) return u.accountType;
  return "individual";
}

function publicUser(u) {
  if (!u) return null;
  const rest = { ...u };
  delete rest.clerkUserId;
  delete rest.expressGuide;
  // Identity-document references are exposed only through the dedicated, caller-aware
  // verification projection. publicUser is reused in catalogue and matching responses.
  delete rest.verificationDocumentFileIds;
  delete rest.profileNameManaged;
  // Account standing is for the signed-in person and the Roles directory.
  // publicUser is also embedded in catalogue and matching payloads.
  delete rest.accountStatus;
  delete rest.accountStatusReason;
  delete rest.accountStatusAt;
  delete rest.accountStatusBy;
  // Sign-in time is for the Roles directory (`GET /users`) only.
  // Catalogue, matching, and every other publicUser payload omit it.
  delete rest.lastAuthenticatedAt;
  delete rest.lastDispatchOfferAt;
  // Clients always expose an authoritative accountType (never undefined for consumers).
  // Non-client roles omit the field — same pattern as orgName / shop / verificationStatus.
  if (u.role === "client") {
    rest.accountType = resolveClientAccountType(u);
    rest.version = u.version || 1;
  } else {
    delete rest.accountType;
    delete rest.version;
  }
  return rest;
}

const LAST_SUPER_ADMIN_DENIAL = {
  error: "last_super_admin",
  message: "GRIDGO must keep at least one Super Admin. Promote another user to super_admin before changing this account's role.",
};

function accountStateFields(user) {
  const status = user?.accountStatus === "suspended" || user?.accountStatus === "removed"
    ? user.accountStatus
    : "active";
  return {
    accountStatus: status,
    accountStatusReason: status === "active" ? null : (user.accountStatusReason ?? null),
    accountStatusAt: status === "active" ? null : (user.accountStatusAt ?? null),
  };
}

function userWithAccountState(user) {
  const projected = publicUser(user);
  if (!projected) return projected;
  return { ...projected, ...accountStateFields(user), reviewData: isReviewData(user), version: user.version || 1 };
}

function directoryLastAuthenticatedAt(value) {
  if (value == null || value === "") return null;
  const parsed = value instanceof Date ? value : new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

/** `GET /users` is the only projection that includes when GRIDGO last accepted the account. */
function directoryUser(user) {
  const projected = userWithAccountState(user);
  if (!projected) return projected;
  return { ...projected, lastAuthenticatedAt: directoryLastAuthenticatedAt(user.lastAuthenticatedAt) };
}

function accountHoldDenial(user) {
  const fields = accountStateFields(user);
  if (fields.accountStatus === "active") return null;
  if (fields.accountStatus === "suspended") {
    return {
      error: "account_suspended",
      message: "This account is suspended.",
      reason: fields.accountStatusReason ?? "",
    };
  }
  return {
    error: "account_removed",
    message: "This account has been removed.",
    reason: fields.accountStatusReason ?? "",
  };
}

function targetHasMembership(store, target, role) {
  return target?.role === role || (store.userRoleMemberships || []).some(
    (membership) => membership.userId === target.id && membership.role === role,
  );
}

function targetIsSuperAdmin(store, target) {
  return targetHasMembership(store, target, "super_admin");
}

/** Active means the membership can still open GRIDGO. A held Super Admin cannot. */
function otherActiveSuperAdmin(store, targetId) {
  const seen = new Set();
  for (const membership of store.userRoleMemberships || []) {
    if (membership.role !== "super_admin" || membership.userId === targetId || seen.has(membership.userId)) continue;
    seen.add(membership.userId);
    const person = (store.users || []).find((candidate) => candidate.id === membership.userId);
    if (person && accountStateFields(person).accountStatus === "active") return true;
  }
  return false;
}

/** Directory filters select authoritative memberships, retaining their role profile. */
function roleDirectoryUser(store, user, role, { staffDirectory = false } = {}) {
  const projected = { ...user, role };
  if (role !== "client") delete projected.orgName;
  if (user.role !== role) {
    delete projected.verifiedAt;
    delete projected.verifiedBy;
    delete projected.verificationNote;
    delete projected.verificationStatus;
  }
  if (["supplier", "rider"].includes(role)) {
    const approval = (store.approvalCases || []).find((c) => c.userId === user.id && c.kind === role);
    projected.verificationStatus = approval?.status || (user.role === role ? user.verificationStatus : "unverified");
    if (staffDirectory && user.role !== role && approval?.decidedAt) {
      projected.verifiedAt = approval.decidedAt;
      projected.verifiedBy = approval.decidedBy ?? null;
      projected.verificationNote = approval.rejectionReason ?? approval.suspensionReason
        ?? store.approvalCaseEvents.find(e => e.approvalCaseId === approval.id && e.actorKind === "approver"
          && e.actorUserId === approval.decidedBy && e.createdAt === approval.decidedAt && e.toStatus === approval.status)?.reason
        ?? null;
    }
  }
  if (role === "supplier") {
    const profile = supplierProfileProjection(store, user.id);
    if (profile) { projected.supplierName = profile.shopName; projected.shop = profile.shop; }
    if (staffDirectory) projected.contactName = profile?.contactName ?? null;
  } else if (role === "rider") {
    const profile = riderProfileProjection(store, user.id);
    if (profile) projected.riderProfile = profile;
  }
  return projected;
}

function publicIdentity(user) {
  if (!user) return null;
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    ...(user.phone ? { phone: user.phone } : {}),
    createdAt: user.createdAt,
  };
}

function clientProfileProjection(store, userId) {
  const profile = (store.clientProfiles || []).find((candidate) => candidate.userId === userId);
  if (!profile) return null;
  return {
    clientKind: profile.clientKind,
    businessName: profile.businessName ?? null,
    businessNature: profile.businessNature ?? null,
    themePreference: profile.themePreference ?? "system",
    updatedAt: profile.updatedAt,
  };
}

function supplierProfileProjection(store, userId) {
  const profile = (store.supplierProfiles || []).find((candidate) => candidate.userId === userId);
  if (!profile) return null;
  return {
    shopName: profile.shopName,
    contactName: profile.contactName,
    shop: profile.shop,
    pickupAvailable: profile.pickupAvailable,
    updatedAt: profile.updatedAt,
  };
}

/** A finite snapshot point, or null when the order has no usable coordinates. */
function mapPointOrNull(point) {
  if (!point || !Number.isFinite(point.lat) || !Number.isFinite(point.lng)) return null;
  return { lat: point.lat, lng: point.lng, label: point.label ?? null };
}

function riderProfileProjection(store, userId) {
  const profile = (store.riderProfiles || []).find((candidate) => candidate.userId === userId);
  if (!profile) return null;
  return {
    vehicleType: profile.vehicleType,
    plateNumber: profile.plateNumber,
    licenseNumber: profile.licenseNumber ?? null,
    updatedAt: profile.updatedAt,
  };
}

function supplierReadiness(store, userId, approvalCase) {
  if (approvalCase?.status === "approved") return { readyForApproval: true, missing: [] };
  return supplierApprovalReadiness(store, userId);
}

function currentRiderDocuments(store, userId) {
  return (store.riderDocuments || [])
    .filter((document) => document.riderId === userId && document.isCurrent !== false)
    .map((document) => ({
      id: document.id,
      kind: document.kind,
      fileId: document.fileId,
      expiresOn: document.expiresOn ?? null,
      description: document.description ?? null,
      reuploadReason: document.reuploadReason ?? null,
      uploadedAt: document.uploadedAt,
    }));
}

function approvalCaseForApprover(store, approvalCase) {
  const decider = approvalCase.decidedBy
    ? (store.users || []).find((candidate) => candidate.id === approvalCase.decidedBy)
    : null;
  return {
    ...approvalCaseSummary(approvalCase),
    decidedBy: approvalCase.decidedBy ?? null,
    decidedByName: decider?.name ?? null,
  };
}

/** The applicant's suspended lines, flagged when they went down with the account. */
function suspendedServiceLinesFor(store, approvalCase) {
  if (approvalCase.kind !== "supplier") return [];
  return (store.supplierServices || [])
    .filter((service) => service.supplierId === approvalCase.userId && service.state === "suspended")
    .map((service) => ({
      id: service.id,
      name: resolveCategoryCode(store.taxonomy, service.categoryCode)?.name || service.categoryCode,
      suspendedAt: service.suspendedAt ?? null,
      suspendReason: service.suspendReason ?? null,
      suspendedWithAccount: suspendedWithAccount(store, approvalCase, service),
    }));
}

function approvalHistoryFor(store, caseId) {
  return (store.approvalCaseEvents || [])
    .filter((event) => event.approvalCaseId === caseId)
    .sort((left, right) => left.createdAt.localeCompare(right.createdAt) || left.id.localeCompare(right.id))
    .map((event) => ({
      id: event.id,
      applicationRevision: event.applicationRevision,
      fromStatus: event.fromStatus ?? null,
      toStatus: event.toStatus,
      actorUserId: event.actorUserId ?? null,
      actorKind: event.actorKind,
      reason: event.reason ?? null,
      requestId: event.requestId,
      snapshot: stripCommissionFields(event.snapshot || {}),
      createdAt: event.createdAt,
    }));
}

function stripCommissionFields(value) {
  if (Array.isArray(value)) return value.map(stripCommissionFields);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !key.toLowerCase().includes("commission"))
      .map(([key, child]) => [key, stripCommissionFields(child)]),
  );
}

function riderDocumentsForApproval(store, userId) {
  return currentRiderDocuments(store, userId).map((document) => {
    const file = findFile(store, document.fileId);
    return {
      ...document,
      file: file?.state === "ready" && file.ownerId === userId ? publicFile(file) : null,
    };
  });
}

function approvalCaseDetail(store, approvalCase) {
  const applicant = (store.users || []).find((candidate) => candidate.id === approvalCase.userId);
  const base = {
    approvalCase: approvalCaseForApprover(store, approvalCase),
    applicant: publicIdentity(applicant),
    history: approvalHistoryFor(store, approvalCase.id),
    suspendedServiceLines: suspendedServiceLinesFor(store, approvalCase),
  };
  if (approvalCase.kind === "business_client") {
    return {
      ...base,
      clientProfile: clientProfileProjection(store, approvalCase.userId),
      application: businessApplicationProjection(store, approvalCase),
      organization: organizationProjection(store, approvalCase.userId, { includeHistory: true }),
    };
  }
  if (approvalCase.kind === "rider") {
    return {
      ...base,
      riderProfile: riderProfileProjection(store, approvalCase.userId),
      riderDocuments: riderDocumentsForApproval(store, approvalCase.userId),
      riderVerification: riderVerification(store, approvalCase),
      riderPayoutAccount: riderPayoutAccountProjection(store, approvalCase.userId),
      ...riderDocumentReview(store, approvalCase.userId, now()),
    };
  }
  const services = (store.supplierServices || [])
    .filter((service) => service.supplierId === approvalCase.userId)
    .map(service => summarizeService(service, store));
  return {
    ...base,
    supplierProfile: supplierProfileProjection(store, approvalCase.userId),
    verification: verificationSummary(store,approvalCase.userId,now()),
    verificationDocuments: verificationDocumentsFor(store,applicant),
    verificationLedger:(store.supplierVerificationLedger||[]).filter(e=>e.supplierId===approvalCase.userId),
    categories: [...new Set(services.map((service) => service.categoryCode))],
    services,
    readiness: supplierReadiness(store, approvalCase.userId, approvalCase),
    // Task E owns these settled sections. Stable placeholders keep this detail
    // contract additive while its relational tables are absent on main.
    pickupPaymentTerms: null,
    shopMedia: [],
    catalogPreview: [],
  };
}

function encodeApprovalCursor(approvalCase) {
  return Buffer.from(JSON.stringify({ submittedAt: approvalCase.submittedAt, id: approvalCase.id }))
    .toString("base64url");
}

function decodeApprovalCursor(value) {
  if (!value) return null;
  try {
    const cursor = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (typeof cursor.submittedAt !== "string" || typeof cursor.id !== "string") return null;
    if (Number.isNaN(Date.parse(cursor.submittedAt)) || !cursor.id) return null;
    return cursor;
  } catch {
    return null;
  }
}

function approvalQueue(store, url) {
  const status = url.searchParams.get("status") || "pending";
  const kind = url.searchParams.get("kind");
  if (!APPROVAL_CASE_STATUSES.has(status)) {
    return { error: "invalid_approval_status", status: 400, allowed: [...APPROVAL_CASE_STATUSES] };
  }
  if (kind && !APPROVAL_CASE_KINDS.has(kind)) {
    return { error: "invalid_approval_kind", status: 400, allowed: [...APPROVAL_CASE_KINDS] };
  }
  const encodedCursor = url.searchParams.get("cursor");
  const cursor = decodeApprovalCursor(encodedCursor);
  if (encodedCursor && !cursor) return { error: "invalid_cursor", status: 400 };

  let cases = (store.approvalCases || [])
    .filter((approvalCase) => approvalCase.submittedAt != null && approvalCase.status === status)
    .filter((approvalCase) => !kind || approvalCase.kind === kind)
    .sort(
      (left, right) =>
        left.submittedAt.localeCompare(right.submittedAt) || left.id.localeCompare(right.id),
    );
  if (cursor) {
    cases = cases.filter(
      (approvalCase) =>
        approvalCase.submittedAt > cursor.submittedAt ||
        (approvalCase.submittedAt === cursor.submittedAt && approvalCase.id > cursor.id),
    );
  }
  const page = cases.slice(0, 51);
  const hasMore = page.length > 50;
  if (hasMore) page.pop();
  return {
    status: 200,
    approvalCases: page.map((approvalCase) => ({
      ...approvalCaseForApprover(store, approvalCase),
      ...(approvalCase.kind === "rider" ? {
        riderVerification: riderVerification(store, approvalCase),
        ...riderDocumentReview(store, approvalCase.userId, now()),
      } : {}),
      ...(approvalCase.kind === "supplier" ? {verification:verificationSummary(store,approvalCase.userId,now()),verificationDocuments:verificationDocumentsFor(store,store.users.find(u=>u.id===approvalCase.userId))}:{}),
      applicant: publicIdentity(
        (store.users || []).find((candidate) => candidate.id === approvalCase.userId),
      ),
    })),
    nextCursor: hasMore ? encodeApprovalCursor(page.at(-1)) : null,
  };
}

function fixedAuthProjection(store, auth, role) {
  const context = auth.authorization;
  const membership = membershipSummary(membershipFor(context, role));
  const base = { user: { ...publicIdentity(auth.user), ...accountStateFields(auth.user) }, membership };
  if (role === "client") {
    const approvalCase = approvalCaseFor(context, "business_client");
    const approved = approvalCase?.status === "approved" || (Boolean(officerSnapshot(store, auth.user.id)) && approvalCase?.status !== "suspended");
    return {
      ...base,
      clientProfile: { themePreference: themePreferenceFor(store, auth.user.id), ...clientProfileProjection(store, auth.user.id), foundingTester: publicFoundingTester(store, auth.user.id, now()) },
      organization: organizationProjection(store, auth.user.id),
      approvalCase: approvalCaseSummary(approvalCase),
      capabilities: {
        placePersonalOrders: true,
        maintainBusinessProfile: Boolean(approvalCase),
        placeBusinessOrders: approved,
        requestOfficialReceipts: approved,
      },
    };
  }
  if (role === "supplier") {
    const approvalCase = approvalCaseFor(context, "supplier");
    const canEdit = approvalCase?.status !== "suspended";
    return {
      ...base,
      supplierProfile: supplierProfileProjection(store, auth.user.id),
      approvalCase: approvalCaseSummary(approvalCase),
      readiness: supplierReadiness(store, auth.user.id, approvalCase),
      verification: verificationSummary(store,auth.user.id,now()),
      ...(store.supplierProfiles.find(p=>p.userId===auth.user.id)?.homePrinter ? {homePrinter:homePrinterStatus(store,store.supplierProfiles.find(p=>p.userId===auth.user.id),now())} : {}),
      capabilities: {
        editCatalogue: canEdit,
        editSettings: canEdit,
        receiveJobOffers: supplierMatchBlockersFor(store)(auth.user.id,store.supplierProfiles?.find(p=>p.userId===auth.user.id)).length===0,
        acceptJobs: supplierCanWork(store,auth.user.id),
      },
    };
  }
  if (role === "rider") {
    const approvalCase = approvalCaseFor(context, "rider");
    const documents = currentRiderDocuments(store, auth.user.id);
    const approved = approvalCase?.status === "approved" && approvedRole(store, auth.user.id, 'rider');
    const review = riderDocumentReview(store, auth.user.id, now());
    const canTakeWork = approved || (review.starter.active && !review.starter.missing.length && review.starter.jobsUsed < STARTER_JOB_LIMIT);
    return {
      ...base,
      riderProfile: riderProfileProjection(store, auth.user.id),
      approvalCase: approvalCaseSummary(approvalCase),
      onboardingIncomplete: approvalCase?.status === "pending" && approvalCase.submittedAt == null,
      documents,
      riderVerification: riderVerification(store, approvalCase),
      riderPayoutAccount: riderPayoutAccountProjection(store, auth.user.id),
      ...review,
      capabilities: {
        maintainProfile: true,
        uploadDocuments: true,
        receiveDispatchOffers: canTakeWork,
        acceptAssignments: canTakeWork,
        startTracking: approved || review.starter.active,
      },
    };
  }
  if (role === "ops_admin") {
    return {
      ...base,
      testOperations: isTestOperationsUser(store, auth.user.id),
      capabilities: {
        manageApprovalCases: false,
        manageOperations: true,
      },
    };
  }
  return {
    ...base,
    capabilities: {
      manageApprovalCases: true,
      manageOperations: true,
      manageRoleMemberships: true,
      managePlatformSettings: true,
    },
  };
}

function isOps(user) {
  return identityHasMembership(user, "ops_admin") || identityHasMembership(user, "super_admin");
}

async function lockApprovalCase(caseId) {
  const result = await database.query("SELECT id FROM approval_cases WHERE id = $1 FOR UPDATE", [caseId]);
  return result.rowCount > 0;
}

function isSuper(user) {
  return identityHasMembership(user, "super_admin");
}

// Staff audience rules and release app scoping live in announcements.js.
const ANNOUNCEMENT_TITLE_MAX = 120;
const ANNOUNCEMENT_BODY_MAX = 500;

function validatedShop(value) {
  if (
    !value ||
    typeof value.lat !== "number" ||
    typeof value.lng !== "number" ||
    !Number.isFinite(value.lat) ||
    !Number.isFinite(value.lng) ||
    value.lat < -90 ||
    value.lat > 90 ||
    value.lng < -180 ||
    value.lng > 180
  ) {
    return {
      error: "invalid_shop_coordinates",
      message: "Pin the shop with finite latitude from -90 to 90 and longitude from -180 to 180.",
    };
  }
  if (typeof value.label !== "string" || !value.label.trim()) {
    return {
      error: "shop_label_required",
      message: "Add the shop address or landmark label before saving the pin.",
    };
  }
  return { shop: { lat: value.lat, lng: value.lng, label: value.label.trim() } };
}

function verificationDocumentsFor(store, supplier) {
  if (!supplier || !(store.userRoleMemberships||[]).some(m=>m.userId===supplier.id&&m.role==="supplier")) return [];
  return (supplier.verificationDocumentFileIds || [])
    .map((fileId) => findFile(store, fileId))
    .filter(
      (file) =>
        file?.state === "ready" &&
        file.purpose === "verification_document" &&
        file.ownerId === supplier.id,
    )
    .map(publicFile);
}

function verificationUserResponse(store, target) {
  return {
    user: { ...publicUser(target), ...(target.role === 'client' ? { foundingTester: publicFoundingTester(store, target.id, now()) } : {}), reviewData: isReviewData(target), version: target.version || 1 },
    ...(target.role === "supplier" ? { verificationDocuments: verificationDocumentsFor(store, target) } : {}),
  };
}

// Only an audited primary-role assignment can predate its case. A secondary
// membership must have its own application, and demotion leaves old cases behind.
function verificationChoices(store, person) {
  const choices = [];
  for (const kind of ["supplier", "rider"]) {
    if (!hasRole(store, person.id, kind)) continue;
    const approvalCase = store.approvalCases.find(c => c.userId === person.id && c.kind === kind);
    if (approvalCase || person.role === kind) choices.push({ kind, approvalCase });
  }
  return choices;
}

// Legacy unverified maps to pending. A re-promoted supplier or rider re-earns
// approval, and approval never transfers between the supplier and rider kinds.
function syncApprovalCaseWithVerification(store, target, status, actor, reason, { createMissing = true } = {}) {
  const caseStatus = status === "unverified" ? "pending" : status;
  const decisionReason = typeof reason === "string" && reason.trim() ? reason.trim() : null;
  const at = now();
  if (!Array.isArray(store.approvalCases)) store.approvalCases = [];
  if (!Array.isArray(store.approvalCaseEvents)) store.approvalCaseEvents = [];
  let approvalCase = store.approvalCases.find(
    (candidate) => candidate.userId === target.id && candidate.kind === target.role,
  );
  const fromStatus = approvalCase?.status ?? null;
  if (!approvalCase) {
    if (!createMissing) return;
    approvalCase = {
      id: id("apc"),
      userId: target.id,
      kind: target.role,
      status: caseStatus,
      version: 1,
      applicationRevision: 1,
      createdAt: at,
      updatedAt: at,
    };
    store.approvalCases.push(approvalCase);
  }
  approvalCase.status = caseStatus;
  approvalCase.updatedAt = at;
  delete approvalCase.rejectionReason;
  delete approvalCase.suspensionReason;
  if (caseStatus === "pending") {
    delete approvalCase.decidedAt;
    delete approvalCase.decidedBy;
  } else {
    approvalCase.decidedAt = at;
    approvalCase.decidedBy = actor.id;
    if (approvalCase.submittedAt == null) approvalCase.submittedAt = at;
    if (caseStatus === "rejected") {
      approvalCase.rejectionReason = decisionReason || "Verification rejected";
    }
    if (caseStatus === "suspended") {
      approvalCase.suspensionReason = decisionReason || "Verification suspended";
    }
  }
  const changed = fromStatus !== caseStatus;
  if (changed && fromStatus !== null) approvalCase.version += 1;
  // Approval notes live on the decision event. Editing a note on an
  // already-approved case does not advance its status version.
  if (changed || (caseStatus === "approved" && decisionReason)) {
    store.approvalCaseEvents.push({
      id: id("ace"),
      approvalCaseId: approvalCase.id,
      applicationRevision: approvalCase.applicationRevision,
      ...(fromStatus ? { fromStatus } : {}),
      toStatus: caseStatus,
      actorUserId: actor.id,
      actorKind: "approver",
      ...(decisionReason ? { reason: decisionReason } : {}),
      requestId: id("acr"),
      snapshot: {},
      createdAt: at,
    });
  }
  return approvalCase;
}

/** Plausible Davao City zone anchors (real neighbourhoods). Centre ~7.0731, 125.6128. */
const ZONE_COORDS = {
  davao_central: { lat: 7.0865, lng: 125.6135 }, // Bajada / JP Laurel
  davao_south: { lat: 7.0495, lng: 125.5875 }, // Matina Crossing
  davao_north: { lat: 7.1165, lng: 125.6452 }, // Lanang
  davao_west: { lat: 7.0380, lng: 125.5450 }, // Toril side
  davao_east: { lat: 7.0950, lng: 125.6500 }, // Buhangin / Sasa
};

function hashString(s) {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/** Deterministic dropoff near the zone so new orders do not stack on one pin. */
function dropoffFor(address, zone) {
  const base = ZONE_COORDS[zone] || { lat: 7.0731, lng: 125.6128 };
  const h = hashString(`${zone}|${address || ""}`);
  const dLat = ((h % 200) - 100) * 0.00003;
  const dLng = ((((h / 200) | 0) % 200) - 100) * 0.00003;
  return {
    lat: Math.round((base.lat + dLat) * 1e6) / 1e6,
    lng: Math.round((base.lng + dLng) * 1e6) / 1e6,
    label: address || zone || "Davao City",
  };
}

/** True when a map point already has usable coordinates (do not overwrite). */
function hasCoords(point) {
  return (
    point != null &&
    typeof point.lat === "number" &&
    typeof point.lng === "number" &&
    Number.isFinite(point.lat) &&
    Number.isFinite(point.lng)
  );
}

/** Pickup from supplier shop; null when no supplier assigned yet. */
function pickupFromSupplier(supplier) {
  if (!supplier?.shop || !hasCoords(supplier.shop)) return null;
  return {
    lat: supplier.shop.lat,
    lng: supplier.shop.lng,
    label: supplier.shop.label || supplier.supplierName || supplier.name,
  };
}

function setOrderPickup(order, store) {
  if (!order.supplierId) {
    order.pickup = null;
    return;
  }
  const profile = (store.supplierProfiles || []).find((candidate) => candidate.userId === order.supplierId);
  const supplier = store.users.find((candidate) => candidate.id === order.supplierId);
  order.pickup = profile?.shop ? structuredClone(profile.shop) : pickupFromSupplier(supplier);
  snapshotHomePrinter(store,order);
}

function supplierTermsFor(store, supplierId) {
  return (store.supplierPaymentTerms || []).find((terms) => terms.supplierId === supplierId) || null;
}

function paymentCodeForRoute(code) {
  return ({ downpayment: "initial", balance: "final_online" })[code] || code;
}

/*
 A 100 percent order has no balance to pay, so there is nothing for the client
 to submit or for Operations to confirm or reject. Refused the same way from
 every side rather than letting a zero-peso payment be invented.
*/
function balanceNotRequired(res, order, installmentCode) {
  if (order.payments?.[installmentCode]?.status !== "not_required") return false;
  send(res, 409, {
    error: "balance_not_required",
    message: "This order was paid in full up front, so it has no balance to pay.",
    installment: installmentCode,
    status: "not_required",
  });
  return true;
}

// ---------------------------------------------------------------------------
// Default platform data used by route validation and the explicit reference seed.
// ---------------------------------------------------------------------------

function audit(store, entry) {
  return appendAudit(store, entry, { id, at: now() });
}

/**
 * Whether this is the pickup shape that was never finished.
 *
 * The contained one is a commercial plan: the client pays the shop directly,
 * or pays in full for a counter collection, and nothing was ever built to hand
 * the job over. An order on the order-match plan is collected at GRIDGO Office
 * instead, which a rider delivers to — the same journey as any other order,
 * ending at a different pin.
 */

async function load() {
  return timeRequestPhase("load", async () => hydrateCashWallets(database, await loadStore(database)));
}

async function expireElapsedIssueWindows() {
  const candidate = await database.query(`
    SELECT 1
      FROM orders AS candidate
     WHERE ${activeOrderSql('candidate.id')} AND candidate.state = 'issue_window_open'
       AND candidate.issue_window_expires_at <= now()
       AND candidate.payout_hold = false
       AND NOT EXISTS (
         SELECT 1 FROM claims
          WHERE claims.order_id = candidate.id
            AND claims.status IN ('open', 'payout_held')
       )
     LIMIT 1
  `);
  if (candidate.rowCount === 0) return;
  await enqueueMutation(async () => {
    const store = await load();
    const pending = new Set(
      (store.orders || [])
        .filter((order) => order.state === "issue_window_open")
        .map((order) => order.id),
    );
    const at = now();
    if (!expireIssueWindows(store, at)) return;
    for (const order of store.orders || []) {
      if (order.state === "completed" && pending.has(order.id)) {
        markScanCopyScanDeleted(store, order, { at, id, audit });
        notifyOrderParties(store, order, { createId: id, at });
      }
    }
    await save(store);
  });
}

async function sweepRescheduleRequests() {
  const candidate = await database.query(`SELECT 1 FROM orders
    WHERE ${activeOrderSql('orders.id')} AND data #>> '{rescheduleRequest,status}' = 'pending'
      AND (data #>> '{rescheduleRequest,expiresAt}')::timestamptz <= now() LIMIT 1`);
  if (!candidate.rowCount) return;
  await enqueueMutation(async () => {
    const store = await load();
    if (expireRescheduleRequests(store, { at: now(), id })) await save(store);
  });
}

// The lifecycle probes decide on a read-only snapshot outside the domain lock.
// Their ids are discarded; only the complete writable graph below is saved.
let productionProbeSequence = 0;
const productionProbeId = (prefix) => `${prefix}_probe_${++productionProbeSequence}`;

async function sweepProductionPenalties() {
  const probe = await loadProductionSweepStore(database);
  const probeAt = now();
  const probePerformance = syncSupplierPerformance(probe, { at: probeAt, id: productionProbeId });
  if (!assessProductionLapses(probe, { at: probeAt, createId: productionProbeId }) && !probePerformance) return;
  await enqueueMutation(async () => {
    const store = await load();
    const at = now();
    const performanceChanged = syncSupplierPerformance(store, { at, id });
    if (assessProductionLapses(store, { at, createId: id }) || performanceChanged) await save(store);
  });
}

async function sweepSeasonWindows() {
  const candidate = await database.query(`
    SELECT 1 FROM platform_settings WHERE settings #> '{seasonWindowPush,enabled}' = 'true'::jsonb
      AND EXISTS (SELECT 1 FROM season_windows WHERE notice_queued_at IS NULL
        AND $1::date BETWEEN start_date - 42 AND start_date - 28)
  `, [manilaDate(now())]);
  if (!candidate.rowCount) return;
  await enqueueMutation(async () => {
    const store = await load();
    if (applySeasonNotices(store, { at: now(), createId: id, audit }).length) await save(store);
  });
}

async function sweepOrganizationOfficers() {
  // An empty or not-yet-due roster must not acquire the domain lock on every tick.
  const candidate = await database.query(`SELECT 1 FROM organization_accounts
    WHERE (data->>'nextConfirmationAt')::timestamptz <= now() LIMIT 1`);
  if (!candidate.rowCount) return;
  await enqueueMutation(async () => {
    const store = await load();
    if (sweepOfficerConfirmations(store, { at: now(), createId: id })) await save(store);
  });
}

// A delivery's messages go one day after it is delivered (gridgo-client#198),
// and their photos with them (gridgo-client#218). The photos are file rows, so
// this takes the domain lock; their bytes are removed once it has committed.
async function sweepDeliveryChats() {
  const candidate = await database.query(`SELECT 1 FROM delivery_chat_messages LIMIT 1`);
  if (!candidate.rowCount) return;
  const { fileIds } = await enqueueMutation(() => purgeClosedDeliveryChats(database, now()));
  for (const fileId of fileIds) {
    try { await fileRetention.finishPending(fileId); } catch { /* The file retention pass retries it. */ }
  }
}

async function sweepPickupChats() {
  const candidate = await database.query(`SELECT 1 FROM pickup_chat_messages LIMIT 1`);
  if (!candidate.rowCount) return;
  const { fileIds } = await enqueueMutation(() => purgeClosedPickupChats(database, now()));
  for (const fileId of fileIds) {
    try { await fileRetention.finishPending(fileId); } catch { /* The file retention pass retries it. */ }
  }
}

async function sweepOrderCallHistory() {
  const candidate = await database.query('SELECT 1 FROM order_calls LIMIT 1');
  if (!candidate.rowCount) return;
  await enqueueMutation(async () => {
    await purgeCallHistory(database, now());
  });
}

async function sweepProductionInactivity() {
  try {
    const probe = await loadProductionSweepStore(database);
    if (!applyProductionNudges(probe, { at: now(), createId: productionProbeId, limit: 1 }).length) return;
    await enqueueMutation(async () => {
      const store = await load();
      const created = applyProductionNudges(store, { at: now(), createId: id, limit: 100 });
      if (created.length === 0) return;
      await save(store);
    });
  } catch (error) {
    console.warn(`production inactivity sweep failed: ${error?.code || "unavailable"}`);
  }
}

/*
 Remaining QR balance vs handing the job to a rider.

 A shop-marked ready delivery is a rider offer even when the client's remaining
 installment is still unpaid — that money is owed at the door (or at the office
 counter), not as a condition of leaving the shop. Withholding the offer left a
 packed Business Card job sitting at the printer while Rider showed nothing.

 The remaining balance still gates completing a door delivery and releasing a
 collected job at the counter.
*/
function deliveryBalanceSettled(order) {
  if (carriedToOffice(order)) return true;
  const balance = order?.payments?.final_online;
  if (!balance) return true;
  return paymentSettled(balance);
}

function syncJobsWithOrder(store, order, at, state = order.state) {
  for (const job of store.orderJobs || []) {
    if (job.orderId !== order.id || job.state === "cancelled") continue;
    job.state = state;
    job.riderId = order.riderId ?? null;
    job.updatedAt = at;
  }
}

function canViewOrderLocation(user, order, store) {
  return canAccessOrder(store,user?.id,order,{role:user?.role,location:true});
}

function ordersFor(user, store) {
  return store.orders.filter(order => canAccessOrder(store,user.id,order,{role:user.role,offer:true}));
}

function orderVisible(user, order, store) {
  return ordersFor(user, store).some((o) => o.id === order.id);
}

function attachedReadyOrderFile(store, order, fileId, purpose, ownerId) {
  const file = (store.files || []).find((candidate) => candidate.fileId === fileId);
  if (!file || file.state !== "ready" || file.purpose !== purpose || file.ownerId !== ownerId) return null;
  const referenced = (file.references || []).some(
    (reference) => reference.type === "order" && reference.id === order.id,
  );
  return referenced ? file : null;
}

async function publicOrder(order, user, orderStore, unreadCounts = null, signingConcurrency = 1, previewAccess = null) {
  const record = publicOrderFor(order, user, orderStore, {
    previewStaff: previewAccess ?? await previewOrderAccess(database, user, [order]),
  });
  const fileStore = orderFileReadStore(orderStore);
  if (record.pickupChat) record.pickupChat.unread = unreadCounts
    ? unreadCounts.get(order.id) ?? 0 : await pickupChatUnread(database, order, actorUserId(user));
  const signing = {
    findFile: (fileId) => findFile(orderStore, fileId),
    authorizeRead: (file) => authorizeFileRead(user, fileStore, file),
    presignGet: (key) => objectStorage.presignGet(key),
    concurrency: signingConcurrency,
  };
  await signProductionPhotos(record, signing);
  await signProductionPhotos(record, signing, "packingProgress");
  const scoped = user.role === 'supplier' && record.expressOrder && expressScopedArtworkActive(orderStore.settings, order);
  if (scoped) record.expressOrder.artworkReads = expressScopedArtworkReads(order)
    .filter(read => canReadOrderArtwork(user, fileStore, order, read.fileId, 'artwork'));
  if (!record.expressOrder?.artworkReads?.length) {
    await signArtworkAttachments(record, { ...signing, presignGet: (key, file) => {
      const short = scoped || shortExpressArtworkUrl(fileStore, user, file);
      return objectStorage.presignGet(key, short ? { maxTtlSeconds: EXPRESS_ARTWORK_REDIRECT_TTL_SECONDS, privateFinancial: true } : {});
    } });
  }
  if (record.logo) await decorateCatalogPhotoUrls(orderStore, {order:record});
  return record;
}

async function publicOrderList(orders, user, orderStore) {
  const unreadCounts = await pickupChatUnreadCounts(database, orders, user, orderStore);
  // Four orders, each with at most four file signers: at most sixteen active
  // presigns in this response, irrespective of its historical order count.
  const previewAccess = await previewOrderAccess(database, user, orders);
  return mapConcurrent(orders, 4, order => publicOrder(order, user, orderStore, unreadCounts, 4, previewAccess));
}

function taxonomyCodeSet(taxonomy, kind) {
  const list = taxonomy?.[kind] || [];
  return new Set(list.filter((x) => x.active !== false).map((x) => x.code));
}

/** A category code is valid when it names, or aliases, an active category. */
function activeCategoryFor(taxonomy, code) {
  const category = resolveCategoryCode(taxonomy, code);
  return category && category.active !== false ? category : null;
}

function validateTaxonomyRefs(store, body) {
  const mats = taxonomyCodeSet(store.taxonomy, "materials");
  const fins = taxonomyCodeSet(store.taxonomy, "finishes");
  if (body.categoryCode != null && !activeCategoryFor(store.taxonomy, body.categoryCode)) {
    return { error: "invalid_category_code", code: body.categoryCode };
  }
  if (Array.isArray(body.materialCodes)) {
    for (const c of body.materialCodes) {
      if (!mats.has(c)) return { error: "invalid_material_code", code: c };
    }
  }
  if (Array.isArray(body.finishCodes)) {
    for (const c of body.finishCodes) {
      if (!fins.has(c)) return { error: "invalid_finish_code", code: c };
    }
  }
  const zoneCodes = new Set((store.zones || []).filter((z) => z.active !== false).map((z) => z.code));
  if (Array.isArray(body.zones)) {
    for (const z of body.zones) {
      if (!zoneCodes.has(z)) return { error: "invalid_zone_code", code: z };
    }
  }
  return null;
}

function materialMatches(orderMaterial, materialCodes, taxonomy) {
  if (!orderMaterial) return true; // no constraint on order
  const raw = String(orderMaterial).toLowerCase().trim();
  for (const code of materialCodes || []) {
    const codeSpaced = code.replace(/_/g, " ");
    if (raw.includes(codeSpaced) || raw.includes(code) || code.includes(raw) || codeSpaced.includes(raw)) return true;
    const mat = (taxonomy?.materials || []).find((m) => m.code === code);
    if (mat) {
      const name = String(mat.name).toLowerCase();
      if (raw.includes(name) || name.includes(raw)) return true;
      // token overlap (e.g. "13oz" vs "13oz tarpaulin")
      const tokens = raw.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
      for (const tok of tokens) {
        if (name.includes(tok) || code.includes(tok)) return true;
      }
    }
    // common pilot shorthand
    if (code.includes("tarpaulin") && raw.includes("tarpaulin")) return true;
    if (code.includes("matte") && raw.includes("matte")) return true;
    if (code.includes("vinyl") && raw.includes("vinyl")) return true;
    if (code.includes("gloss") && raw.includes("gloss")) return true;
    if (code.includes("cotton") && raw.includes("cotton")) return true;
  }
  return false;
}

function serviceCoversOrder(service, order, product, taxonomy) {
  if (service.state !== "live" || service.expressAskPriceOnly) return { ok: false, reason: "service_not_live" };
  const family = product?.family;
  if (family && Array.isArray(service.productFamilyIds) && service.productFamilyIds.length) {
    if (!service.productFamilyIds.includes(family)) {
      return { ok: false, reason: "product_family_mismatch", need: family, have: service.productFamilyIds };
    }
  }
  if (order.zone && Array.isArray(service.zones) && service.zones.length) {
    if (!service.zones.includes(order.zone)) {
      return { ok: false, reason: "zone_mismatch", need: order.zone, have: service.zones };
    }
  }
  if (order.quantity != null) {
    const q = Number(order.quantity);
    if (service.qtyMin != null && q < Number(service.qtyMin)) {
      return { ok: false, reason: "qty_below_min", need: service.qtyMin, have: q };
    }
    if (service.qtyMax != null && q > Number(service.qtyMax)) {
      return { ok: false, reason: "qty_above_max", need: service.qtyMax, have: q };
    }
  }
  if (order.material && !materialMatches(order.material, service.materialCodes, taxonomy)) {
    return { ok: false, reason: "material_mismatch", need: order.material, have: service.materialCodes };
  }
  return { ok: true };
}

function eligibleSuppliersForOrder(store, order) {
  const product = (store.catalog || []).find((p) => p.id === order.productId);
  const suppliers = (store.users || []).filter((u) => hasRole(store, u.id, "supplier")
    && (u.accountStatus ?? "active") === "active" && sameReviewData(u, order))
    .map((u) => roleDirectoryUser(store, u, "supplier"));
  const results = [];

  for (const supplier of suppliers) {
    if ((store.supplierProfiles || []).find(profile => profile.userId === supplier.id)?.isClosed || shopPaused((store.supplierProfiles || []).find(profile => profile.userId === supplier.id), now())) {
      results.push({ supplier: publicUser(supplier), eligible: false, reasons: ['shop_closed'], matchingServiceIds: [], services: [] });
      continue;
    }
    const reasons = [];
    if(!supplierSupportsDocumentOrder(store,supplier.id,order) || !canPrintPaperOrder(store,order,supplier.id,now())) {
      results.push({supplier:publicUser(supplier),eligible:false,reasons:['document_capability_unavailable'],matchingServiceIds:[],services:[]});
      continue;
    }
    if (supplierMatchBlockersFor(store)(supplier.id,store.supplierProfiles.find(p=>p.userId===supplier.id)).length) {
      results.push({
        supplier: publicUser(supplier),
        eligible: false,
        reasons: [`verification_status:${supplier.verificationStatus || "unverified"}`],
        matchingServiceIds: [],
        services: [],
      });
      continue;
    }
    const services = (store.supplierServices || []).filter((s) => s.supplierId === supplier.id);
    const live = services.filter((s) => s.state === "live");
    if (!live.length) {
      results.push({
        supplier: publicUser(supplier),
        eligible: false,
        reasons: ["no_live_services"],
        matchingServiceIds: [],
        services: services.map(service => summarizeService(service, store)),
      });
      continue;
    }
    const matching = [];
    const rejectNotes = [];
    for (const svc of live) {
      const cover = serviceCoversOrder(svc, order, product, store.taxonomy);
      if (cover.ok) matching.push(svc);
      else rejectNotes.push(`${svc.id}:${cover.reason}`);
    }
    if (!matching.length) {
      results.push({
        supplier: publicUser(supplier),
        eligible: false,
        reasons: rejectNotes.length ? rejectNotes : ["no_covering_service"],
        matchingServiceIds: [],
        services: services.map(service => summarizeService(service, store)),
      });
      continue;
    }
    results.push({
      supplier: publicUser(supplier),
      eligible: true,
      reasons: [],
      matchingServiceIds: matching.map((s) => s.id),
      services: matching.map(service => summarizeService(service, store)),
      rankingInputs: {
        liveServiceCount: live.length,
        matchingServiceCount: matching.length,
        minTurnaroundHours: Math.min(...matching.map((s) => Number(s.turnaroundHours) || 9999)),
        totalCapacityDaily: matching.reduce((a, s) => a + (Number(s.capacityDaily) || 0), 0),
        verificationStatus: supplier.verificationStatus,
      },
    });
  }

  // eligible first, then by turnaround
  results.sort((a, b) => {
    if (a.eligible !== b.eligible) return a.eligible ? -1 : 1;
    const ta = a.rankingInputs?.minTurnaroundHours ?? 9999;
    const tb = b.rankingInputs?.minTurnaroundHours ?? 9999;
    return ta - tb;
  });
  return { product, candidates: results };
}

function summarizeService(s, store) {
  return {
    id: s.id,
    supplierId: s.supplierId,
    categoryCode: s.categoryCode,
    materialCodes: s.materialCodes,
    finishCodes: s.finishCodes,
    productFamilyIds: s.productFamilyIds,
    sizeMin: s.sizeMin,
    sizeMax: s.sizeMax,
    qtyMin: s.qtyMin,
    qtyMax: s.qtyMax,
    pricingBasis: s.pricingBasis,
    referenceRateMinor: s.referenceRateMinor,
    turnaroundDays: s.turnaroundDays,
    turnaroundMinutes: s.turnaroundMinutes ?? s.turnaroundHours * 60,
    standardTurnaroundMinutes: s.standardTurnaroundMinutes ?? s.turnaroundMinutes,
    standardTurnaroundDays: s.standardTurnaroundDays ?? s.turnaroundDays,
    productionDayMinutes: displayProductionDayMinutes(store, s.supplierId),
    turnaroundHours: s.turnaroundHours,
    capacityDaily: s.capacityDaily,
    capacityWeekly: s.capacityWeekly,
    zones: s.zones,
    equipmentNotes: s.equipmentNotes,
    state: s.state,
    verifiedAt: s.verifiedAt,
    suspendedAt: s.suspendedAt,
    suspendReason: s.suspendReason,
    withdrawnAt: s.withdrawnAt,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    imageFileIds: s.imageFileIds || [],
  };
}

function activePayoutHold(store, orderId) {
  return (store.claims || []).find(
    (c) => c.orderId === orderId && (c.status === "open" || c.status === "payout_held"),
  );
}

function openIssueOnOrder(store, orderId) {
  return (store.issues || []).find((i) => i.orderId === orderId && i.status !== "resolved" && i.status !== "dismissed");
}

/** Simplified PRD state machine: who may trigger which transition. */
const TRANSITIONS = {
  draft: { submitted: ["client"], cancelled: ["ops_admin", "super_admin"] },
  submitted: { needs_qa: ["ops_admin", "super_admin"], cancelled: ["ops_admin", "super_admin"] },
  needs_qa: {
    client_correction: ["ops_admin", "super_admin"],
    proof_approval: ["ops_admin", "super_admin"],
    approved_for_matching: ["ops_admin", "super_admin"],
    // A checkout order already knows its shop, so passing quality control hands
    // it straight to that shop. There is nothing left to match.
    supplier_assigned: ["ops_admin", "super_admin"],
    cancelled: ["ops_admin", "super_admin"],
  },
  // A correction keeps the money. The client fixes the artwork and it goes back
  // to the same quality check, rather than starting the order again.
  client_correction: { submitted: ["client"], needs_qa: ["client"], cancelled: ["ops_admin", "super_admin"] },
  initial_payment_review: { cancelled: ["ops_admin", "super_admin"] },
  proof_approval: {
    approved_for_matching: ["client"],
    client_correction: ["client"],
  },
  approved_for_matching: { supplier_assigned: ["ops_admin", "super_admin"], cancelled: ["ops_admin", "super_admin"] },
  supplier_assigned: {
    supplier_accepted: ["supplier"], // legacy quote path
    approved_for_matching: ["supplier"], // legacy decline -> rematch
    // The shop has nothing to price and nothing to promise: accepting is only
    // confirming it can run the work. Declining is its own route, because it
    // has to find a replacement rather than just step aside.
    payment_authorized: ["supplier"],
    cancelled: ["ops_admin", "super_admin"],
  },
  awaiting_checkout: { awaiting_initial_payment: ["client"], supplier_accepted: ["supplier"], cancelled: ["ops_admin", "super_admin"] },
  awaiting_initial_payment: { supplier_accepted: ["supplier"], cancelled: ["ops_admin", "super_admin"] },
  awaiting_downpayment: { cancelled: ["ops_admin", "super_admin"] },
  // Always has a receipt waiting, so a cancel is refused until Operations decides it.
  downpayment_review: { cancelled: ["ops_admin", "super_admin"] },
  payment_authorized: { production: ["supplier"], cancelled: ["ops_admin", "super_admin"] },
  production: {
    ready_for_dispatch: ["supplier", "ops_admin", "super_admin"], // versioned photo/QA readiness; joint pickup inspection still required
    supplier_self_qc: ["supplier", "ops_admin", "super_admin"], // legacy self-QC or version-2 finished-product review
  },
  supplier_self_qc: { ready_for_dispatch: ["supplier", "ops_admin", "super_admin"] },
  ready_for_dispatch: { rider_assigned: ["rider", "ops_admin", "super_admin"] },
  rider_assigned: {},
  picked_up: { out_for_delivery: ["rider"] },
  out_for_delivery: {},
  // A collected job waits on our shelf. Only the counter can end it, and only
  // once the client has settled what is left.
  awaiting_collection: { delivered: ["ops_admin", "super_admin"] },
  delivered: { issue_window_open: ["system", "ops_admin", "super_admin", "client", "rider"] },
  issue_window_open: {}, // expiry or explicit client confirmation; refund/claim holds block both
  completed: { payout_released: ["ops_admin", "super_admin"] },
};

/** The same bound as other client-visible notes on an order. */
const CANCELLATION_REASON_MAX = 2000;
/** Before any money: Operations may cancel these once no receipt waits and nothing is confirmed. */
const UNPAID_CANCEL_STATES = ['draft', 'submitted', 'awaiting_checkout', 'awaiting_initial_payment', 'awaiting_downpayment', 'downpayment_review'];
/**
 * A cancelled order never reopens. A receipt decision that only records money and leaves the state
 * alone stays allowed on it (a balance, or an Express receipt the shop was already released on), so
 * its refund path keeps working; the initial (downpayment) decision would move the order, so it is refused.
 */
function paymentDecisionMovesCancelledOrder(order, installmentCode) {
  return order.state === "cancelled" && installmentCode === "initial" && !order.expressOrder?.paymentRelease;
}

function sendPaymentOrderCancelled(res, order, installment) {
  return send(res, 409, {
    error: "payment_order_cancelled",
    message: "This order is cancelled. This payment step cannot be taken on it; reconcile any transfer by hand.",
    state: order.state,
    installment,
    status: order.payments?.[installment]?.status || null,
  });
}

/** Open shop recoveries in which Operations may still decide a receipt that released the shop. */
const RECEIPT_DECISION_RECOVERY_STATUSES = new Set(["awaiting_client", "ops_review", "refund_requested"]);

/** The installment whose receipt Operations has still to confirm or reject, if any. */
function pendingPaymentDecision(order) {
  return Object.entries(order.payments || {}).find(([, payment]) => payment?.status === 'pending_confirmation')?.[0] || null;
}

/**
 * A staff cancel before payment. The transition already releases the voucher and member perk
 * and writes the audit row; this tells the client why and closes an Express attempt the way
 * the client's own cancel does, so a shop holding the slot stops.
 */
function closeUnpaidOrder(store, order, notified, { at, id }) {
  if (notified.client && notified.created.includes(notified.client)) {
    notified.client.body = `${notified.client.body} Reason: ${order.cancellationReason}`;
  }
  if (order.orderType !== 'express') return;
  for (const job of store.orderJobs || []) if (job.orderId === order.id) { job.state = 'cancelled'; job.updatedAt = at; }
  if (['pending', 'discussing'].includes(order.shopAcceptance?.status)) order.shopAcceptance.status = 'withdrawn';
  if (order.shopAcceptance?.status === 'accepted' && !notified.created.some(row => row.userId === order.supplierId)) {
    store.notifications.push({ id: id('ntf'), at, userId: order.supplierId, appRole: 'supplier', type: 'express_order', orderId: order.id,
      title: 'Express request cancelled', body: 'GRIDGO cancelled this order before the client paid. Do not print it.', read: false });
  }
}

async function custodyAppUpdateRequired(req, pathname) {
  const app = parseGridgoApp(req.headers['x-gridgo-app']);
  if (app?.app !== 'rider' || !isRiderCustodyRoute(req.method, pathname)) return null;
  // Keep every custody route authenticated. Verify without recording a sign-in
  // or resolving domain authorization until the compatibility check passes.
  if (!(await verifiedClerkClaimsFor(req))?.claims?.sub) return null;
  const body = req.method === 'POST' ? await readBody(req) : null;
  return riderPacksUpdateRequired(database, app, req.method, pathname, body);
}

function handleRequest(req, res, expectContinue = false) {
  return withAuditRequest(req, () => handleAuditedRequest(req, res, expectContinue));
}

async function handleAuditedRequest(req, res, expectContinue) {
  let pathname = "/";
  try {
    const requestOrigin = typeof req.headers.origin === "string" ? req.headers.origin : null;
    res.gridgoCorsHeaders = { Vary: "Origin" };
    if (requestOrigin && !ALLOWED_ORIGINS.has(requestOrigin)) {
      return send(res, 403, {
        error: "origin_not_allowed",
        message: `Origin ${requestOrigin} is not allowed. Add its exact origin to CORS_ALLOWED_ORIGINS and restart the API.`,
      });
    }
    if (requestOrigin) {
      res.gridgoCorsHeaders = {
        "Access-Control-Allow-Origin": requestOrigin,
        "Access-Control-Allow-Credentials": "true",
        "Access-Control-Allow-Headers": "Content-Type, Authorization, Last-Event-ID, Idempotency-Key, X-GRIDGO-Role, X-GRIDGO-Shop-Id, X-GRIDGO-Worker-Token, X-GRIDGO-Device-Id, X-GRIDGO-App, X-GRIDGO-Paper-Preview, If-Match, X-Request-Id",
        "Access-Control-Expose-Headers": "X-Request-Id, Server-Timing, X-Next-Offset, Date" + (res.requestTrace.upload ? ", Retry-After" : ""),
        "Timing-Allow-Origin": requestOrigin,
        "Access-Control-Allow-Methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
        Vary: "Origin",
      };
    }
    if (req.method === "OPTIONS") return send(res, 204, {});

    const url = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`);
    pathname = url.pathname;
    // Keep the bound-device allowlist ahead of every route registration.
    // Mutations also check before provider/preflight work and recheck here under their lock.
    if (hasBearerToken(req) || req.headers['x-gridgo-worker-token']) {
      const verified=await verifiedClerkClaimsFor(req);
      await timeRequestPhase("auth", () => enforceShopWorkerBoundary(database,req,verified?.claims,now()));
    }

    if (['GET', 'HEAD'].includes(req.method) && /^\/catalog\/media\/[^/]+\//.test(pathname)) {
      if (!mediaOrigin) return send(res, 404, { error: 'catalog_media_not_found' });
      return await serveCatalogMedia(req, res, pathname, {
        load: fileId => timeRequestPhase('load', () => loadHotReadStore(database, null, `/catalog/media/${fileId}`)),
        storage: objectStorage, send,
      });
    }

    if (req.method === 'GET' && pathname.startsWith('/product-template-photos/')) {
      const key = templatePhotoKey(pathname);
      if (!key) return send(res, 404, { error: 'not_found' });
      const signed = await objectStorage.presignGet(key);
      res.writeHead(302, { Location: signed.url, 'Cache-Control': 'private, no-store', ...res.gridgoCorsHeaders });
      return res.end();
    }

    if (req.method === "GET" && pathname === "/health") {
      const databaseHealth = await database.health();
      return send(res, databaseHealth.status === "available" ? 200 : 503, {
        ok: databaseHealth.status === "available",
        service: "gridgo-api",
        version: 3,
        commit: BUILD_COMMIT,
        builtAt: BUILD_TIME,
        database: databaseHealth,
        storage: objectStorage.health(),
        push: { ...pushDelivery.health(), webPush: { status: webPushDelivery.configured ? "configured" : "misconfigured" } },
        emailConfigured: emailConfigured(process.env),
        at: now(),
      });
    }
    if (req.method === 'GET' && pathname === '/rider-commission-free') {
      const { rows: [row] } = await database.query("SELECT settings->'riderCommissionFreeEnabled' AS enabled FROM platform_settings WHERE singleton");
      res.setHeader('Cache-Control', 'no-store');
      return send(res, 200, { riderCommissionFreeEnabled: riderCommissionFreeEnabled({ riderCommissionFreeEnabled: row?.enabled }) });
    }
    if (req.method === 'GET' && pathname === '/app-minimum-builds') {
      const { rows: [row] } = await database.query('SELECT version, settings FROM platform_settings WHERE singleton');
      res.setHeader('Cache-Control', 'no-store');
      return send(res, 200, { version: row?.version ?? 3, minimumBuilds: riderPacksMinimumBuilds(row?.settings) });
    }
    const appUpdate = req.gridgoAppUpdateRequired || await custodyAppUpdateRequired(req, pathname);
    if (appUpdate) return send(res, 426, appUpdate);
    if (!testOperationsRouteAllowed(req.method, pathname) && await testOperationsSession(req)) {
      return send(res, 403, ORDER_REMOVAL_ROUTE.test(pathname) ? { error: 'forbidden' } : TEST_OPERATIONS_FORBIDDEN);
    }
    const previewRoute = isShopCodeRoute(pathname) ? routeShopCode
      : isShopSetupRoute(pathname) ? routeShopSetup : isShopPhotoRoute(pathname) ? routeShopPhotos : null;
    if (previewRoute) {
      res.setHeader('Cache-Control', 'private, no-store');
      const verified = await verifiedClerkClaimsFor(req);
      const body = ['POST','PATCH'].includes(req.method) ? await readBody(req) : null;
      const run = async () => {
        let identity = null, store = null;
        if (req.headers.authorization || req.headers['x-gridgo-worker-token']) {
          store = await loadTesterProgramIdentityStore(database, verified?.claims?.sub || null);
          const auth = await authenticateRequest(req, store);
          if (!auth.user) return {status:auth.status || 401, body:authFailureBody(auth)};
          const held = accountHoldDenial(auth.user);
          if (held) return {status:403,body:held};
          identity = auth.user;
        }
        return previewRoute({db:database, req, path:pathname, at:now(), identity, store, body,
          sign: key => objectStorage.presignGet(key, { maxTtlSeconds: 300, privateFinancial: true })});
      };
      // Public scans lock only their own counters. Management uses the domain
      // transaction, so a stale check, registry update and audit commit together.
      const result = req.method === 'GET' ? await database.snapshot(run)
        : pathname.startsWith('/shop-codes/') ? await database.transaction(run,{lockKey:scanLock(pathname)})
        : await run();
      if (result.bytes) {
        res.writeHead(200, { 'Content-Type':result.contentType,
          'Content-Disposition':`attachment; filename="${result.filename}"`, 'Content-Length':result.bytes.length,
          'X-Content-Type-Options':'nosniff', 'Content-Security-Policy':"default-src 'none'; sandbox", ...res.gridgoCorsHeaders });
        return res.end(result.bytes);
      }
      return send(res,result.status || 200,result.body);
    }
    if (pathname === '/me/team-chats' || pathname.startsWith('/me/team-chats/')) {
      res.setHeader('Cache-Control', 'private, no-store');
      const verified = await verifiedClerkClaimsFor(req);
      const body = req.method === 'POST' ? await readBody(req) : null;
      // GET uses a single snapshot for membership, clients and deliveries.
      // Credentialed POSTs already hold the domain lock through commit.
      const run = async () => {
        const store = await loadShopKnockAuthStore(database, verified?.claims?.sub || null);
        const auth = await authenticateRequest(req, store);
        if (!auth.user) return {status: auth.status || 401, body: authFailureBody(auth)};
        if (req.headers['x-gridgo-role'] !== 'supplier' || !req.headers['x-gridgo-shop-id']
          || req.headers['x-gridgo-worker-token']) return {status: 403, body: {error: 'forbidden'}};
        const user = requestActor(req, store, auth.user, 'supplier');
        return routeTeamChats({db: database, user, identity: auth.user, req, url, body, at: now()});
      };
      const result = req.method === 'GET' ? await database.snapshot(run) : await run();
      return send(res, result.status ?? 200, result.body);
    }
    if (pathname.startsWith('/legal/') && await legalResponse(req, res, url)) return;
    if (pathname === '/account-deletion-requests' || pathname === '/api/account-deletion-requests') {
      const result = await routeAccountDeletion({ req, url, database, readBody, onEvent: deletionRequestEvent });
      return send(res, result.status, result.body);
    }
    if (await routeSupportDesk({
      req,
      res,
      pathname,
      readBody,
      send,
      database,
      mailer: supportMailer,
      verifyClerk: (token) => verifyClerkClaims(token, AUTH),
      loadClerkUser: (clerkUserId) => clerkBackend.users.getUser(clerkUserId),
    })) {
      return;
    }
    if (isEarlyAccessRoute(pathname) && await routeEarlyAccess({
      req, res, pathname, url, send, database,
      verifyClerk: token => verifyClerkClaims(token, AUTH),
      loadClerkUser: clerkUserId => clerkBackend.users.getUser(clerkUserId),
      notifyStaff: notifyStaffDesk, kickMail: kickEarlyAccessMail,
    })) return;
    if (await routeIssueReports({
      req,
      res,
      pathname,
      url,
      send,
      database,
      storage: objectStorage,
      verifyClerk: (token) => verifyClerkClaims(token, AUTH),
      loadClerkUser: (clerkUserId) => clerkBackend.users.getUser(clerkUserId),
      notifyStaff: notifyStaffDesk,
    })) {
      return;
    }
    if (await routeReleaseAnnouncement({
      req, res, pathname, send, readBody, database, enqueueMutation,
      broadcast: async (input) => {
        const store = await load();
        const { announcement, unclaimed } = appendAnnouncement(store, input, { id, at: now(), audit });
        await save(store);
        database.afterCommit(() => deliverAnnouncementPush(unclaimed, announcement));
        return announcement;
      },
    })) return;

    // firstmate's service token, not a Clerk session.
    if (await tracker.routeFirstmate({ req, res, pathname, url, send })) return;
    if (await routeFirstmateIssueReports({ req, res, pathname, url, send, database, storage: objectStorage })) return;

    // ---- push registration before there is an account ----
    //
    // An unauthenticated write, and it exists so an
    // "update your app" announcement reaches an install whose owner never
    // signed in — the people most likely to be stuck on a broken build.
    //
    // Anonymous only when the request carries no Authorization header at all.
    // A *stale* bearer token still gets `401`, so an app with an expired
    // session learns to sign in again instead of silently demoting its
    // registration to unclaimed.
    //
    // Every response on this path is a fixed body. It must not disclose whether
    // the token was already known, whether it belongs to somebody, or how many
    // registrations exist: the caller supplies the token, so any variation
    // would answer those questions for whoever asked. `GET /devices` stays
    // authenticated and caller-scoped.
    //
    // Handled before the store load on purpose: these routes read and write
    // only device_tokens through their own targeted transaction, so anonymous
    // callers can neither hold the domain mutation lock nor force full-store
    // work.
    if (!hasBearerToken(req) && req.method === "POST" && pathname === "/devices") {
      const body = await readBody(req);
      const token = normalizeDeviceToken(body.token);
      if (!token) {
        return send(res, 400, {
          error: "device_token_required",
          message: "Send the FCM registration token this device received from Firebase.",
        });
      }
      const tokenProvider = body.tokenProvider || "fcm";
      if (!["fcm", "apns"].includes(tokenProvider) || (tokenProvider === "apns" && body.platform !== "ios")) {
        return send(res, 400, { error: "invalid_token_provider" });
      }
      if (tokenProvider === "apns" ? !/^[a-fA-F0-9]{64}$/.test(token) : !isFcmTokenShaped(token)) {
        return send(res, 400, {
          error: "invalid_device_token",
          message:
            "Send the unmodified registration token issued by the selected push provider.",
        });
      }
      const platform = String(body.platform || "").trim();
      if (!DEVICE_PLATFORMS.includes(platform)) {
        return send(res, 400, {
          error: "invalid_device_platform",
          message: "Choose android, ios, or web for this device registration.",
          allowed: DEVICE_PLATFORMS,
        });
      }
      const installChannel = body.installChannel ?? null;
      if (installChannel !== null && !INSTALL_CHANNELS.includes(installChannel)) {
        return send(res, 400, { error: "invalid_install_channel", allowed: INSTALL_CHANNELS });
      }
      const build = parseBuildNumber(body.buildNumber);
      if (!build.ok) return send(res, 400, { error: "invalid_build_number" });
      const result = await enqueueDeviceMutation(async () => {
        const deviceStore = await loadDeviceTokenStore(database);
        const outcome = registerUnclaimedDeviceToken(deviceStore, {
          token,
          tokenProvider,
          platform,
          installChannel,
          buildNumber: build.value,
          at: now(),
          limit: MAX_UNCLAIMED_DEVICES,
        });
        if (outcome.changed) await saveDeviceTokenStore(database, deviceStore);
        return outcome;
      });
      if (result.evicted > 0) {
        console.warn(
          `unclaimed device registry at capacity ${MAX_UNCLAIMED_DEVICES}; evicted ${result.evicted} least-recently-seen registration(s)`,
        );
      }
      return send(res, 200, { ok: true });
    }

    if (!hasBearerToken(req) && req.method === "POST" && pathname === "/devices/unregister") {
      const body = await readBody(req);
      const token = normalizeDeviceToken(body.token);
      if (!token) {
        return send(res, 400, {
          error: "device_token_required",
          message: "Send the FCM registration token this device is registered with.",
        });
      }
      // Unclaimed rows only. A claimed registration still requires its owner's
      // bearer token, and the identical response is what stops this from
      // reporting which of the two it was.
      await enqueueDeviceMutation(async () => {
        const deviceStore = await loadDeviceTokenStore(database);
        if (unregisterDeviceToken(deviceStore, { userId: null, token }).changed) {
          await saveDeviceTokenStore(database, deviceStore);
        }
      });
      return send(res, 200, { ok: true });
    }

    if (req.method === "POST" && pathname === "/webhooks/clerk") {
      let event;
      try {
        event = await verifiedClerkWebhookEvent(req);
      } catch (error) {
        if (error.status === 503 || error.status === 400 || error.status === 413) {
          return send(res, error.status, { error: error.code, message: error.message });
        }
        throw error;
      }
      const store = await load();
      const { mutated } = applyClerkWebhookEvent(store, event);
      if (mutated) await save(store);
      return send(res, 200, { ok: true });
    }

    if (req.gridgoClientsWaitingDemand) {
      // Authenticate even a silent look. Never route a new client through
      // the legacy printer ping when Clients waiting is disabled.
      res.setHeader('Cache-Control', 'private, no-store');
      const verified = await verifiedClerkClaimsFor(req);
      const identityStore = await timeRequestPhase("load", () => loadTesterProgramIdentityStore(database, verified?.claims?.sub || null));
      const auth = await authenticateRequest(req, identityStore);
      if (!auth.user) return send(res, auth.status || 401, authFailureBody(auth));
      const held = accountHoldDenial(auth.user);
      if (held) return send(res, 403, held);
      const role = req.headers['x-gridgo-role'] || auth.user.role;
      if (role !== 'client' || req.headers['x-gridgo-shop-id'] || req.headers['x-gridgo-worker-token'] || !hasRole(identityStore, auth.user.id, 'client')) {
        return send(res, 403, { error: 'membership_required', message: 'A GRIDGO client membership is required.', requiredRole: 'client' });
      }
      if (!clientsWaitingEnabled(req.gridgoClientsWaitingSettings)) return send(res, 200, { ok: true });
      const demand = demandFromBody(await readBody(req), req.gridgoClientsWaitingSettings);
      // A flooding client is answered the same way but writes nothing.
      if (tooManyRequests(`express-demand:${auth.user.id}`, DEMAND_RATE_LIMIT, DEMAND_RATE_WINDOW_MS)) return send(res, 200, { ok: true });
      const waitMinutes = shopMoneySettings(req.gridgoClientsWaitingSettings).knockWaitMinutes;
      const { pending } = await database.transaction(() => recordDemand(database, { client: auth.user, demand, at: now(), waitMinutes }), { lockKey: DEMAND_LOCK });
      if (pending) kickClientsWaitingAlerts();
      return send(res, 200, { ok: true });
    }

    if (req.gridgoShopProfileOff) return send(res, 404, { error: 'not_found' });
    if (req.gridgoShopProfileSettings) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
      const rawSupplierId = SHOP_PROFILE_PATH.exec(pathname)?.[1];
      let supplierId;
      try { supplierId = decodeURIComponent(rawSupplierId || ''); } catch { return send(res, 404, { error: 'shop_not_found' }); }
      if (!supplierId || supplierId.includes('\0') || supplierId.length > 200) {
        return send(res, 404, { error: 'shop_not_found' });
      }
      let location = null;
      const hasLat = url.searchParams.has('lat');
      const hasLng = url.searchParams.has('lng');
      if (hasLat || hasLng) {
        const lat = Number(url.searchParams.get('lat'));
        const lng = Number(url.searchParams.get('lng'));
        if (!hasLat || !hasLng || !Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
          return send(res, 400, { error: 'invalid_location' });
        }
        location = { lat, lng };
      }
      const at = now();
      const verified = await verifiedClerkClaimsFor(req);
      const profileStore = await timeRequestPhase('load', () =>
        loadShopProfileStore(database, verified?.claims?.sub || null, supplierId, { at }));
      const auth = await authenticateRequest(req, profileStore);
      if (!auth.user) return send(res, auth.status || 401, authFailureBody(auth));
      const held = accountHoldDenial(auth.user);
      if (held) return send(res, 403, held);
      const role = req.headers['x-gridgo-role'] || auth.user.role;
      if (role !== 'client' || req.headers['x-gridgo-shop-id'] || req.headers['x-gridgo-worker-token'] || !hasRole(profileStore, auth.user.id, 'client')) {
        return send(res, 403, { error: 'forbidden' });
      }
      let client;
      try { client = selectActorRole(profileStore, auth.user, 'client', { restrictMemberships: true }); }
      catch (error) { if (error?.status === 403) return send(res, 403, { error: 'forbidden' }); throw error; }
      const body = buildShopProfile(profileStore, supplierId, { viewer: client, location, at });
      if (!body) return send(res, 404, { error: 'shop_not_found' });
      await signShopProfilePhotos(profileStore, body, {
        publicLinks: catalogMediaLinks(profileStore, mediaOrigin),
        findFile: (s, fileId) => (s.files || []).find((row) => row.fileId === fileId),
        presignGet: (key) => objectStorage.presignGet(key),
      });
      return send(res, 200, homePrinterResponse(profileStore, body, client));
    }

    if (req.gridgoKnockOff) return send(res, 404, { error: 'not_found' });
    if (req.gridgoKnockSettings && (pathname === SHOP_KNOCKS_PATH || SHOP_KNOCK_PATH.test(pathname) || SHOP_KNOCK_ACTION_PATH.test(pathname))) {
      // Knock, shop side (pieces S3 & S4; docs/EXPRESS_API.md#knock-a-closed-shop).
      // Owner and active staff/managers may list, read, decline and accept;
      // never loads the complete domain store.
      res.setHeader('Cache-Control', 'private, no-store');
      const actionMatch = SHOP_KNOCK_ACTION_PATH.exec(pathname);
      const detailMatch = !actionMatch ? SHOP_KNOCK_PATH.exec(pathname) : null;
      const expectedMethod = actionMatch ? 'POST' : 'GET';
      if (req.method !== expectedMethod) return send(res, 405, { error: 'method_not_allowed' });
      const verified = await verifiedClerkClaimsFor(req);
      const authStore = await timeRequestPhase('load', () => loadShopKnockAuthStore(database, verified?.claims?.sub || null));
      const auth = await authenticateRequest(req, authStore);
      if (!auth.user) return send(res, auth.status || 401, authFailureBody(auth));
      const held = accountHoldDenial(auth.user);
      if (held) return send(res, 403, held);
      let user;
      try { user = requestActor(req, authStore, auth.user, req.headers['x-gridgo-role']); }
      catch (error) {
        if (error && Number.isInteger(error.status) && error.code) return sendDomainError(res, error);
        throw error;
      }
      if (!user || user.role !== 'supplier' || !supplierCanWork(authStore, user.id)) {
        return send(res, 403, { error: 'forbidden', message: 'Active shop access is required.' });
      }
      const at = now();
      if (pathname === SHOP_KNOCKS_PATH) {
        const limitParam = url.searchParams.get('limit');
        const limit = limitParam == null ? 50 : Number(limitParam);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) return send(res, 400, { error: 'invalid_limit' });
        return send(res, 200, await listShopKnocks(database, { supplierId: user.id, at, limit }));
      }
      let decoded;
      try { decoded = decodeURIComponent((actionMatch || detailMatch)[1]); } catch { return send(res, 404, { error: 'knock_not_found' }); }
      if (!decoded || decoded.includes('\0') || decoded.length > 200) return send(res, 404, { error: 'knock_not_found' });
      if (detailMatch) {
        return send(res, 200, await readShopKnock(database, { id: decoded, supplierId: user.id, at }));
      }
      const body = await readBody(req);
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length > 0) {
        return send(res, 400, { error: 'invalid_request' });
      }
      if (actionMatch[2] === 'decline') {
        return send(res, 200, await declineShopKnock(database, {
          id: decoded, user, at, createId: id, onNotifications: deliverDirectNotifications,
        }));
      }
      return send(res, 201, await acceptShopKnock(database, {
        id: decoded,
        user,
        at,
        createId: id,
        loadAcceptStore: params => timeRequestPhase('load', () => loadKnockAcceptStore(database, params)),
        save,
      }));
    }
    if (req.gridgoKnockSettings) {
      // Knock (docs/EXPRESS_API.md#knock-a-closed-shop), switch on (dispatchRequest
      // checked it). A scoped read of one draft and one shop; the create runs
      // in the domain transaction dispatchDomainMutation opened, the read in none.
      res.setHeader('Cache-Control', 'private, no-store');
      const knockId = KNOCK_PATH.exec(pathname)?.[1];
      if (knockId === undefined ? req.method !== 'POST' : req.method !== 'GET') return send(res, 405, { error: 'method_not_allowed' });
      const verified = await verifiedClerkClaimsFor(req);
      const identityStore = await timeRequestPhase("load", () => loadTesterProgramIdentityStore(database, verified?.claims?.sub || null));
      const auth = await authenticateRequest(req, identityStore);
      if (!auth.user) return send(res, auth.status || 401, authFailureBody(auth));
      const held = accountHoldDenial(auth.user);
      if (held) return send(res, 403, held);
      const role = req.headers['x-gridgo-role'] || auth.user.role;
      const denied = () => send(res, 403, { error: 'membership_required', message: 'A GRIDGO client membership is required.', requiredRole: 'client' });
      if (role !== 'client' || req.headers['x-gridgo-shop-id'] || req.headers['x-gridgo-worker-token'] || !hasRole(identityStore, auth.user.id, 'client')) return denied();
      // The acting client, as every client route builds it: the map's visibility
      // and review checks read this role, never the legacy users.role.
      let client;
      try { client = selectActorRole(identityStore, auth.user, 'client', { restrictMemberships: true }); }
      catch (error) { if (error?.status === 403) return denied(); throw error; }
      try {
        if (knockId !== undefined) {
          let decoded;
          try { decoded = decodeURIComponent(knockId); } catch { return send(res, 404, { error: 'knock_not_found' }); }
          return send(res, 200, await readKnock(database, { id: decoded, clientId: client.id, at: now(), settings: req.gridgoKnockSettings }));
        }
        const at = now();
        const trial = req.headers['x-gridgo-paper-preview'];
        if (trial && (trial !== '1' || !(await designPreview(database,auth.user,'client')))) return send(res,404,{error:'not_found'});
        const result = await createKnock(database, { client, policy: await bigOrderPreview(database, client), paperPreview: trial === '1', body: await readBody(req), at, id, settings: req.gridgoKnockSettings,
          loadStore: (cartId, supplierId) => timeRequestPhase("load", () => loadKnockStore(database, client.id, { cartId, supplierId, at })),
          onNotifications: deliverDirectNotifications });
        return send(res, 201, result);
      } catch (error) {
        if (error?.code === '23505') return send(res, 409, { error: 'knock_too_soon', message: KNOCK_LIMIT_MESSAGES.knock_too_soon });
        throw error;
      }
    }

    if (isTesterProgramRoute(pathname)) {
      res.setHeader('Cache-Control', 'private, no-store');
      const verified = await verifiedClerkClaimsFor(req);
      const identityStore = await loadTesterProgramIdentityStore(database, verified?.claims?.sub || null);
      const auth = await authenticateRequest(req, identityStore);
      if (!auth.user) return send(res, auth.status || 401, authFailureBody(auth));
      const held = accountHoldDenial(auth.user);
      if (held) return send(res, 403, held);
      const role = req.headers['x-gridgo-role'];
      const supplierTester = pathname.startsWith('/me/') && (req.method === 'GET'
        ? url.searchParams.get('app') === 'supplier'
        : req.method === 'POST' && (await readBody(req))?.app === 'supplier');
      // This lightweight route precedes the normal shop gate. Keep supplier
      // tester access Owner-only without granting the person's shop identity.
      if (wantsShop(req, identityStore, auth.user, role) || (!role && supplierTester)) {
        const member = selectedShop(identityStore, auth.user, req.headers['x-gridgo-shop-id']);
        if (member) {
          assertActiveShop(member);
          if (resolveShopWorker(identityStore,req,auth.user,member,now()) || effectiveShopRole(identityStore,member) !== 'owner') return send(res, 403, { error: 'shop_owner_required' });
        }
      }
      if (role && (!EVENT_ROLES.includes(role) || !hasRole(identityStore, auth.user.id, role))) return send(res, 403, { error: 'forbidden' });
      const user = selectActorRole(identityStore, auth.user, role || auth.user.role, { restrictMemberships: Boolean(role) });
      const result = await routePlayTesterProgram({ req, url, user, database, readBody, now,
        auditEvent: entry => appendTesterProgramAudit(database, entry, now()),
        broadcast: broadcastPlayOptin });
      return send(res, result.status, result.body);
    }

    if (['GET','HEAD'].includes(req.method) && [PAYMENT_QR_PUBLIC_PATH, PAYMENT_QR_PUBLIC_PATH + '.jpg'].includes(pathname)) {
      return servePaymentQr(req, res, await timeRequestPhase('load', () => loadPaymentQrStore(database)));
    }
    const clientSave = database.inWriteTransaction() && isClientSavePath(req.method, pathname);
    const scopedClientStore = clientSave
      ? await timeRequestPhase("load", async () => loadClientSaveStore(database, req.gridgoVerifiedClaims?.claims?.sub || null, pathname, await readBody(req), {
        activation: pathname === '/auth/clerk/activate'
          ? { id: id('user'), email: clerkClientProfile(req.gridgoClerkUser?.clerkUser).email } : null,
        profileActor: (context, identity) => shopRequestActor(req, context, identity, req.headers['x-gridgo-role']),
      }))
      : !req.gridgoVerifiedClaims?.claims?.sub && isProfileSavePath(req.method, pathname)
        ? await timeRequestPhase("load", () => loadHotReadStore(database, null, pathname))
        : null;
    // Unrelated lifecycle upkeep runs on the existing candidate timers. The
    // legacy graph (including checkout) retains its established boundary.
    const uploadIntake = req.method === 'POST' && pathname === '/files';
    const filePreviewRead = isFilePreviewReadPath(req.method, pathname);
    const printerDirectory = req.method === 'GET' && pathname === '/express/shops/locations';
    // These reads do not consume issue-window transitions. The lifecycle
    // sweep and the next relevant request still expire elapsed windows.
    const ownerOrShopRead = req.method === 'GET' && isOwnerOrShopRead(pathname);
    const offerPreview = isOrderFlowOfferPreview(req.method, pathname);
    if (!offerPreview && !scopedClientStore && !uploadIntake && !filePreviewRead && !printerDirectory && !ownerOrShopRead && !req.gridgoLockFreeRead) await expireElapsedIssueWindows();
    const inboxRead = req.method === 'GET' && pathname === '/notifications';
    let streamRead = req.method === 'GET' && pathname === '/notifications/stream';
    let hotRead = req.method === 'GET' && isHotReadPath(pathname);
    hotRead ||= filePreviewRead;
    const personalRead = hotRead && isPersonalClientReadPath(pathname);
    const notificationClaims = inboxRead || streamRead || hotRead ? await verifiedClerkClaimsFor(req) : null;
    const homeRead = hotRead && isClientHomeReadPath(pathname);
    const locationRead = hotRead && isDispatchLocationRead(pathname);
    // Targeted Home and team reads include the caller's memberships and all shared-device
    // binding facts. Other graphs retain the established team/worker fallback.
    if ((hotRead || streamRead) && notificationClaims?.claims?.sub && !personalRead && !homeRead && !locationRead && !isTeamReadPath(pathname)) {
      const team = await database.query(`SELECT 1 FROM shop_memberships m JOIN users u ON u.id=m.user_id
        WHERE u.clerk_user_id=$1 AND (m.shop_id<>m.user_id OR m.status<>'active' OR m.role<>'owner') LIMIT 1`, [notificationClaims.claims.sub]);
      const worker = await database.query(`SELECT 1 FROM shop_worker_sessions s JOIN users u ON u.id=s.user_id
        WHERE u.clerk_user_id=$1 AND s.session_hash=$2 AND s.expires_at IS NOT NULL LIMIT 1`,
        [notificationClaims.claims.sub,notificationClaims.claims.sid ? crypto.createHash('sha256').update(notificationClaims.claims.sid).digest('hex') : '']);
      if (team.rowCount || worker.rowCount || req.headers['x-gridgo-worker-token']) { hotRead = false; streamRead = false; }
    }
    const clientContext = {
      role: req.headers['x-gridgo-role'], shopId: req.headers['x-gridgo-shop-id'],
      hasWorkerToken: Boolean(req.headers['x-gridgo-worker-token']),
    };
    const hotReadOptions = {
      at: now(), after: url.searchParams.get('after') || '', status: url.searchParams.get('status'), searchParams: url.searchParams,
      role: req.headers['x-gridgo-role'], shopId: req.headers['x-gridgo-shop-id'] || null, includeReviewData: url.searchParams.get('includeReviewData') === '1',
      clientTeamContext: personalRead ? clientContext : null,
      sessionHash: notificationClaims?.claims?.sid ? crypto.createHash('sha256').update(notificationClaims.claims.sid).digest('hex') : null,
    };
    // The shop app's Home polls these. An owner's own device reads the targeted
    // graph; team members and bound devices keep the complete graph, without
    // the write baseline these reads never use (see loadReadOnlyStore).
    const shopHomeRead = req.method === 'GET' && SHOP_HOME_READ_PATHS.has(pathname);
    const readHotStore = () => loadHotReadStore(database, notificationClaims?.claims?.sub || null, pathname, hotReadOptions);
    const expressRead = printerDirectory || req.gridgoLockFreeRead || (req.method === 'GET' && pathname === '/express/shops');
    let expressFiles, includeUnavailable = false;
    if (expressRead && (await verifiedClerkClaimsFor(req))?.claims?.sub) {
      if (req.method === 'POST') {
        // Finish receiving before opening a database snapshot. Keep JSON errors
        // for the route so authentication and standing refusals still come first.
        try {
          const body = await readBody(req);
          expressFiles = body?.files;
          includeUnavailable = body?.includeUnavailable === true;
        } catch (error) { req.gridgoBodyError = error; }
      } else {
        try { expressFiles = JSON.parse(url.searchParams.get('files')); } catch { /* route validates it */ }
        includeUnavailable = Array.isArray(expressFiles) && url.searchParams.get('includeUnavailable') === 'true';
      }
    }
    // GET /orders/:id/calls answers lock-free from one snapshot unless a call
    // is due to end or the caller needs the complete graph (see
    // loadOrderCallsReadStore); then it runs again as the locked mutation.
    if (req.gridgoLockFreeCallsRead) {
      const claims = (await verifiedClerkClaimsFor(req))?.claims;
      if (!claims?.sub || req.headers['x-gridgo-worker-token']) throw new RetryUnderDomainLock();
      const sessionHash = claims.sid ? crypto.createHash('sha256').update(claims.sid).digest('hex') : null;
      const callsStore = await timeRequestPhase("load", () => loadOrderCallsReadStore(database, claims.sub, pathname, {
        at: now(), sessionHash, sweepProbe: () => callSweepProbe(database) }));
      if (callsStore.fallback) throw new RetryUnderDomainLock();
      req.gridgoCallsStore = callsStore;
    }
    let store = req.gridgoCallsStore || await timeRequestPhase("load", async () => uploadIntake
      ? await loadUploadIntakeStore(database, (await verifiedClerkClaimsFor(req))?.claims?.sub || null, clientContext)
      : inboxRead ? await loadInboxStore(database, notificationClaims?.claims?.sub || null, {
        limit: url.searchParams.get('limit'), role: url.searchParams.get('role') || clientContext.role,
        inboxContext: { ...clientContext, sessionHash: hotReadOptions.sessionHash },
      })
      : streamRead ? await loadNotificationStore(database, notificationClaims?.claims?.sub || null, {
        replay: true, lastEventId: String(req.headers['last-event-id'] || '').trim() || null,
      })
      : expressRead ? await loadExpressReadStore(database, req.gridgoVerifiedClaims?.claims?.sub || null, pathname, expressFiles, { ...clientContext, includeUnavailable, productType: url.searchParams.get('productType'), at: hotReadOptions.at })
      : hotRead ? await readHotStore() : filePreviewRead ? await loadStore(database)
      : offerPreview ? await loadReadOnlyStore(database)
      : shopHomeRead ? await hydrateCashWallets(database, await loadReadOnlyStore(database))
      : scopedClientStore || (database.inWriteTransaction() && req.method === 'POST'
        && (isArtworkCheckout(req.method, pathname) || /^\/orders\/[^/]+\/(express\/pay(?:\/start)?|express\/accept|payments\/initial\/confirm|transition)$/.test(pathname))
        ? await loadOrderMutationStore(database, req.gridgoVerifiedClaims.claims.sub, pathname, await readBody(req))
        : await load()));

    if (personalRead && originalDomainStore(store)) hotRead = false;
    res.gridgoHomePrivacy = body => {
      const safe = homePrinterResponse(store, body, res.gridgoHomeUser);
      return printerDirectory && Array.isArray(safe?.shops) ? { shops: safe.shops.map(publicExpressLocation), ...(safe.paperHidden ? {paperHidden:safe.paperHidden} : {}) } : safe;
    };
    // Files and these order subresources use their own persisted facts.
    // Cash wallets serve only cashCovered (dispatch offers, rider accept);
    // the plain-caller reads never consult them.
    if (!inboxRead && !homeRead && !locationRead && !expressRead && !filePreviewRead && !req.gridgoCallsStore && !(hotRead && (isOrderSubresourceReadPath(pathname) || ownerOrShopRead || isPlainCallerReadPath(pathname)))) {
      await timeRequestPhase("load", () => hydrateCashWallets(database, store));
    }
    if (clientSaveScope(store)) {
      const maintenance = saveMaintenanceView(store);
      const pending = new Set(maintenance.orders.filter(order => order.state === 'issue_window_open').map(order => order.id));
      const at = now();
      if (expireIssueWindows(maintenance, at)) {
        for (const order of maintenance.orders) if (order.state === 'completed' && pending.has(order.id)) notifyOrderParties(store, order, { createId: id, at });
        await save(store);
      }
    }

    if (
      (req.method === "GET" || req.method === "HEAD")
      && pathname.startsWith("/public/announcement-images/")
    ) {
      return serveAnnouncementImage(req, res, store, pathname);
    }

    if (req.method === "GET" && pathname === "/season-windows") {
      const response = await routeSeasonWindows({ req, url, store, now });
      return send(res, response.status, response.body);
    }

    if (req.method === 'GET' && pathname === '/featured-prints') {
      const featuredAuth = await authenticateRequest(req, store);
      const body = publicFeaturedPrints(store, featuredAuth.user);
      await decorateCatalogPhotoUrls(store, body);
      res.setHeader('Cache-Control', 'no-store');
      return send(res, 200, body);
    }

    if (req.method === 'POST' && pathname === '/auth/staff/redeem') {
      const body = await readBody(req);
      const result = redeemStaffInvite({ store, claims: req.gridgoVerifiedClaims?.claims,
        clerkUser: req.gridgoClerkUser?.clerkUser, code: body.code, id, at: now(), audit });
      if (result.mutated) await save(store);
      res.setHeader('Cache-Control', 'private, no-store');
      return send(res, 200, { staff: result.staff });
    }

    if (req.method === 'POST' && ['/auth/shop-invites', '/auth/shop-invites/claim'].includes(pathname)) {
      const verified = await verifiedClerkClaimsFor(req);
      if (!verified?.claims?.sub) return send(res, 401, { error: 'unauthorized' });
      const clerkUser = req.gridgoClerkUser?.clerkUser;
      if (!clerkUser || clerkUser.id !== verified.claims.sub) return send(res, 502, { error: 'clerk_unavailable' });
      res.setHeader('Cache-Control', 'private, no-store');
      if (pathname === '/auth/shop-invites') {
        const body = await readBody(req);
        if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'invalid_shop_invite_claim' });
        return send(res, 200, Object.hasOwn(body, 'token') ? previewShopInvite(store, body.token, now())
          : { invites: discoverShopInvites(store, clerkUser, now()) });
      }
      const result = claimShopInvite({ store, claims: verified.claims, clerkUser, body: await readBody(req), id, at: now(), audit });
      await save(store);
      return send(res, 200, result);
    }
    if(req.method==='GET'&&pathname==='/auth/clerk/supplier-signup/document-sample') {
      if(!(await verifiedClerkClaimsFor(req))?.claims?.sub)return send(res,401,{error:'unauthorized'});
      const bytes=await fs.promises.readFile(new URL('./seed-assets/document-signup-sample.png',import.meta.url));
      res.writeHead(200,{'Content-Type':'image/png','Content-Length':bytes.length,'Cache-Control':'private, max-age=3600'});
      return res.end(bytes);
    }
    const signupResponse=pathname==='/auth/clerk/supplier-signup'?await routeSupplierSignup({req,url,store,claims:(await verifiedClerkClaimsFor(req))?.claims,
      clerkUser:req.gridgoClerkUser?.clerkUser,readBody,now,id}):null;
    if(signupResponse){
      const sub=(await verifiedClerkClaimsFor(req))?.claims?.sub;
      const identity=store.users.find(u=>u.clerkUserId===sub);
      if(identity)res.gridgoHomeUser={...identity,role:'supplier'};
      if(signupResponse.mutated)await save(store);
      res.setHeader('Cache-Control','private, no-store');
      return send(res,signupResponse.status,signupResponse.body);
    }
    // ---- auth ----
    if (req.method === "POST" && ["/auth/login", "/auth/signup"].includes(pathname)) {
      return send(res, 404, { error: "not_found", path: pathname });
    }
    if (req.method === "GET" && pathname === "/auth/me") {
      let auth = await authenticateRequest(req, store);
      res.gridgoHomeUser=auth.user;
      if (!auth.user) return send(res, auth.status || 401, authFailureBody(auth));
      const supplierBootstrap = shopBootstrap(req, store, auth.user, pathname);
      if (supplierBootstrap) {
        res.setHeader('Cache-Control', 'private, no-store');
        return send(res, 200, await withDesignPreview(database, auth.user, 'supplier', supplierBootstrap));
      }
      res.setHeader('Cache-Control', 'private, no-store');
      const clerkUser = await clerkProfileForSignIn(auth.user);
      if (!clerkUser) {
        // No Clerk profile to copy: keep the stored name, email and photo, and
        // read the identity mapping, standing and memberships again now, through
        // the same reader, so the answer is current apart from that display copy.
        store = await timeRequestPhase("load", async () => hydrateCashWallets(database, hotRead ? await readHotStore() : await load()));
        auth = await authenticateRequest(req, store, { recordSignIn: false });
        res.gridgoHomeUser = auth.user;
        if (!auth.user) return send(res, auth.status || 401, authFailureBody(auth));
      }
      let user = auth.user;
      const identityProbe = clerkUser ? { users: store.users.map(candidate => candidate.id === user.id ? structuredClone(candidate) : candidate) } : null;
      if (clerkUser && applyClerkIdentityCopy(identityProbe, identityProbe.users.find(candidate => candidate.id === user.id), clerkUser).mutated) {
        user = await enqueueMutation(async () => {
          const latest = await load();
          const latestUser = (latest.users || []).find((candidate) => candidate.id === auth.user.id);
          if (!latestUser) return auth.user;
          if (applyClerkIdentityCopy(latest, latestUser, clerkUser).mutated) {
            await save(latest);
          }
          return latestUser;
        });
      }
      const requestedRole = req.headers['x-gridgo-role'];
      if (requestedRole && !EVENT_ROLES.includes(requestedRole)) return send(res,403,{error:'forbidden'});
      // An unenrolled app still receives the identity probe needed to enroll.
      // Once the membership exists, return its compatible user projection.
      if (requestedRole && hasRole(store,user.id,requestedRole)) {
        const approval = (store.approvalCases || []).find(c=>c.userId===user.id&&c.kind===requestedRole);
        const supplierProfile = (store.supplierProfiles || []).find(p=>p.userId===user.id);
        user = {...user,role:requestedRole,...(['supplier','rider'].includes(requestedRole)?{verificationStatus:approval?.status || 'unverified'}:{}),...(requestedRole==='supplier' && supplierProfile?{supplierName:supplierProfile.shopName,shop:supplierProfile.shop}:{})};
      }
      res.gridgoHomeUser=user;
      await recordStaffSignIn(req, store, user);
      if (user.role === 'client') store = await refreshFoundingTester(store, user.id);
      const projected = userWithAccountState(user);
      if (user.role === 'client') projected.foundingTester = publicFoundingTester(store, user.id, now());
      if ((store.userRoleMemberships || []).some(
        (membership) => membership.userId === user.id && membership.role === "rider",
      )) {
        const profile = riderProfileProjection(store, user.id);
        if (profile) projected.riderProfile = profile;
      }
      const staff = ["ops_admin", "super_admin"].some((role) => hasRole(store, user.id, role));
      return send(res, 200, await withDesignPreview(database, user, requestedRole || user.role, {
        user: projected,
        memberships: auth.authorization.memberships.map(membershipSummary),
        approvalCases: auth.authorization.approvalCases.map(approvalCaseSummary),
        ...(staff ? { testOperations: isTestOperationsUser(store, user.id) } : {}),
      }));
    }

    const fixedAuthRole = FIXED_AUTH_ROLES.get(pathname);
    if (req.method === "GET" && fixedAuthRole) {
      const auth = await authenticateRequest(req, store);
      res.gridgoHomeUser=auth.user;
      if (!auth.user) return send(res, auth.status || 401, authFailureBody(auth));
      const supplierBootstrap = fixedAuthRole === 'supplier' ? shopBootstrap(req, store, auth.user, pathname) : null;
      if (supplierBootstrap) {
        res.setHeader('Cache-Control', 'private, no-store');
        return send(res, 200, await withDesignPreview(database, auth.user, 'supplier', supplierBootstrap));
      }
      if (!contextHasMembership(auth.authorization, fixedAuthRole)) {
        if (fixedAuthRole === "supplier") {
          return send(res, 403, {
            error: "supplier_account_not_found",
            message: "This identity has no supplier account. Sign up as a supplier or use another account.",
          });
        }
        return send(res, 403, {
          error: "membership_required",
          message: `This surface requires the ${fixedAuthRole} membership assigned in GRIDGO.`,
          requiredRole: fixedAuthRole,
        });
      }
      res.gridgoHomeUser={...auth.user,role:fixedAuthRole};
      await recordStaffSignIn(req, store, { ...auth.user, role: fixedAuthRole });
      if (fixedAuthRole === 'client') store = await refreshFoundingTester(store, auth.user.id);
      res.setHeader('Cache-Control', 'private, no-store');
      return send(res, 200, await withDesignPreview(database, auth.user, fixedAuthRole, {
        ...fixedAuthProjection(store, auth, fixedAuthRole),
        ...(fixedAuthRole === 'supplier' ? { shop: shopSummary(store, selectedShop(store, auth.user, req.headers['x-gridgo-shop-id'])) } : {}),
      }));
    }

    if (req.method === "POST" && pathname === "/auth/clerk/client-available") {
      const body = await readBody(req);
      return send(res, 200, { available: clientEmailAvailable(store, body?.email) });
    }

    if (req.method === "POST" && pathname === "/auth/clerk/activate") {
      const enrollmentBody = await readBody(req);
      const consent = await validateEnrollmentConsent(database, enrollmentBody, "client");
      const header = req.headers.authorization || "";
      const match = /^Bearer\s+(.+)$/i.exec(header);
      const result = await activateClerkClientProfile({
        token: match?.[1] || null,
        store,
        config: AUTH,
        clerkBackend,
        createId: prefix => clientSaveScope(store)?.signupId || id(prefix),
        now,
        preVerified: req.gridgoVerifiedClaims || null,
        preloadedClerkUser: req.gridgoClerkUser || null,
      });
      if (result.created) bindSignupInvite(store, result.user.id, enrollmentBody?.inviteCode);
      if (result.mutated) await save(store);
      if (result.status !== 200) {
        return send(res, result.status, {
          error: result.error,
          message: result.message,
        });
      }
      await recordEnrollmentConsent(database, result.user, consent);
      return send(res, 200, { user: publicUser(result.user) });
    }

    if (req.method === "POST" && [
      "/auth/clerk/enroll/supplier",
      "/auth/clerk/enroll/rider",
    ].includes(pathname)) {
      const claims = req.gridgoVerifiedClaims?.claims;
      if (!claims?.sub) {
        return send(res, 401, {
          error: "unauthorized",
          message: "Sign in with Clerk before submitting this role application.",
        });
      }
      const body = await readBody(req);
      const idempotencyKey = requireIdempotencyKey(req.headers["idempotency-key"]);
      const common = {
        store,
        clerkUserId: claims.sub,
        clerkUser: req.gridgoClerkUser?.clerkUser || null,
        body,
        idempotencyKey,
        createId: id,
        now,
      };
      const role = pathname.endsWith("/supplier") ? "supplier" : "rider";
      const consent = await validateEnrollmentConsent(database, body, role);
      const result = role === "supplier" ? enrollSupplier(common) : enrollRider(common);
      if (result.status === 201) await save(store);
      await recordEnrollmentConsent(database, result.user, consent);
      const refreshed = await authenticateRequest(req, store);
      res.gridgoHomeUser={...refreshed.user,role};
      const response = fixedAuthProjection(store, refreshed, role);
      if (role === "supplier") {
        response.supplierServices = (result.supplierServices || []).map(service => summarizeService(service, store));
        response.shop=shopSummary(store,selectedShop(store,result.user));
      }
      return send(res, result.status, response);
    }

    if (req.method === "POST" && pathname === "/me/business-application") {
      const auth = await authenticateRequest(req, store);
      res.gridgoHomeUser=auth.user;
      if (!auth.user) {
        return send(res, auth.status || 401, {
          error: "unauthorized",
          message: "Activate ordinary client access before applying for GRIDGO Business.",
        });
      }
      const result = applyForBusiness({
        store,
        user: auth.user,
        body: await readBody(req),
        idempotencyKey: requireIdempotencyKey(req.headers["idempotency-key"]),
        createId: id,
        now,
      });
      if (result.status === 201) await save(store);
      const refreshed = await authenticateRequest(req, store);
      return send(res, result.status, fixedAuthProjection(store, refreshed, "client"));
    }

    if (req.method === "POST" && pathname === "/auth/logout") {
      // Signing out is the moment a phone must stop receiving that person's
      // notifications. Accepting the device token here removes the ordering
      // trap of "unregister first, then log out" — after logout the bearer
      // token is gone and the phone can no longer authenticate an unregister
      // call at all.
      //
      // The registration is *released*, not deleted: it returns to the
      // unclaimed pool so an app-update announcement still reaches the handset.
      // Deleting it would close that channel at exactly the moment the person
      // is most likely to be stuck on a build that made them sign out.
      const body = await readBody(req);
      const deviceToken = normalizeDeviceToken(body?.deviceToken);
      let released = false;
      const auth = await authenticateRequest(req, store);
      res.gridgoHomeUser=auth.user;
      if (!auth.user) {
        return send(res, auth.status || 401, { error: auth.status === 403 ? "forbidden" : "unauthorized" });
      }
      if (deviceToken) {
        released = releaseDeviceToken(store, {
          userId: auth.user.id,
          token: deviceToken,
          at: now(),
        }).released;
      }
      if (typeof body?.webPushEndpoint === 'string') {
        await unregisterWebSubscription(database, auth.user.id, body.webPushEndpoint);
      }
      if (released) await save(store);
      // `deviceUnregistered` keeps its published meaning — this phone no longer
      // receives the caller's notifications — for app builds already shipped.
      return send(res, 200, { ok: true, deviceUnregistered: released, deviceUnclaimed: released });
    }

    const auth = await authenticateRequest(req, store, { recordSignIn: !offerPreview });
    res.gridgoHomeUser=auth.user;
    let user = auth.user;
    if (user && pathname.startsWith('/me/shop-team') && !pathname.startsWith('/me/shop-team/working')) {
      const m=selectedShop(store,user,req.headers['x-gridgo-shop-id']);
      if(m) setAuditActor(supplierShopActor(store,user,m,resolveShopWorker(store,req,user,m,now())));
    }
    const teamResponse = await routeShopTeam({ req, url, store, user, readBody, id, now, audit });
    if (teamResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (teamResponse.mutated) await save(store);
      return send(res, teamResponse.status, teamResponse.body);
    }
    // All authenticated transition refusals, including common work/identity guards,
    // commit an audit before responding. Reload discards unsaved partial route edits.
    if (user && req.method === 'POST' && /^\/orders\/[^/]+\/transition$/.test(pathname)) {
      const transitionBody = await readBody(req);
      const requestedOrderId = pathname.split('/')[2];
      res.gridgoTransitionRefusal = async (status, response) => {
        const latest = await timeRequestPhase('load', async () => hydrateCashWallets(database,
          await loadOrderMutationStore(database, req.gridgoVerifiedClaims.claims.sub, pathname, transitionBody)));
        const order = latest.orders.find(row => row.id === requestedOrderId);
        const next = typeof transitionBody.state === 'string' ? transitionBody.state.slice(0, 100) : null;
        const message = response.message || transitionRefusalMessage(response.error);
        const visible = order && (isOps(user) || (user.role === 'supplier' && order.supplierId === user.id));
        const readiness = visible && PACKAGING_STATES.includes(next) && ![401, 403, 404].includes(status)
          ? productionTransitionReadiness(latest, order, next, { operations: isOps(user), reason: transitionBody.reason, reasonCode: transitionBody.reasonCode }) : null;
        const missing = readiness?.missing.length ? readiness.missing : [{ code: response.error, message }];
        const body = { ...response, message, missing };
        audit(latest, { actor: user, action: 'order.transition_refused', entityType: 'order',
          entityId: requestedOrderId, orderId: order?.id, reason: message,
          detail: { from: order?.state || null, to: next, code: response.error, status, missing } });
        if (visible) notifyMissingJobDetails(latest, order);
        await save(latest);
        return send(res, status, body);
      };
    }
    if (!pathname.startsWith("/admin/") && await legalResponse(req, res, url, user)) return;
    if (pathname === '/me/account-deletion-request' || pathname === '/me/account-deletion-request/apple-revocation') {
      res.setHeader('Cache-Control', 'private, no-store');
      const result = await routeAccountDeletion({ req, url, user, database, readBody, onEvent: deletionRequestEvent,
        loadClerkUser: clerkUserId => loadClerkAppleAccount(AUTH, clerkUserId) });
      return send(res, result.status, result.body);
    }
    // Other routes already use ?role as a directory filter. Only the inbox
    // contract interprets that query as actor context.
    const notificationRoleQuery = ["/notifications", "/notifications/stream", "/notifications/read-all"].includes(pathname)
      ? url.searchParams.get("role") : undefined;
    const eventRole = notificationRoleQuery || req.headers['x-gridgo-role'] || undefined;
    if (user) {
      const held = accountHoldDenial(user);
      if (held) return send(res, 403, held);
      const teamActor = shopRequestActor(req, store, user, eventRole);
      if (teamActor) user = teamActor;
      else {
        if (eventRole && (!EVENT_ROLES.includes(eventRole) || !hasRole(store,user.id,eventRole))) return send(res,403,{error:'forbidden'});
        const auditSurface = pathname === '/audit' || /^\/orders\/[^/]+\/audit$/.test(pathname);
        const inferredRole = !eventRole && auditSurface && isOps(user) ? (isSuper(user) ? 'super_admin' : 'ops_admin')
          : !eventRole && !isOps(user) && (pathname === '/dispatch/offers' || (req.method === 'POST' && pathname.startsWith('/dispatch'))) && hasRole(store,user.id,'rider') ? 'rider'
          : !eventRole && pathname === '/jobs' && hasRole(store,user.id,'supplier') ? 'supplier' : user.role;
        const selectedRole = eventRole || inferredRole;
        // Actor projection is never written into users.role. Other legacy user-field
        // writes still target the actual row through this proxy.
        user = selectActorRole(store, user, selectedRole, { restrictMemberships: Boolean(eventRole) });
      }
      if (/^\/(orders|jobs|dispatch|payouts|claims|issues|escalations|refund-requests)(\/|$)/.test(pathname)) {
        if (!hasRole(store,user.id,user.role) || (['supplier','rider'].includes(user.role) && (user.role==='supplier' ? !supplierCanWork(store,user.id) : !riderCanWork(store,user.id)))) return send(res,403,{error:'forbidden'});
      }
    }

    res.gridgoHomeUser=user;
    if (user && ['rider', 'ops_admin', 'super_admin'].includes(user.role)
      && (req.method === 'GET' && pathname === '/dispatch/offers' || req.method === 'POST' && /^\/dispatch\/[^/]+\/(accept|decline)$/.test(pathname))) {
      // A rider's own offer read is the only presence the server has: it lifts
      // the scheduler's re-offer limit for that rider. Accept and decline only
      // close reservations; they act on one already live and never make one.
      const reading = req.method === 'GET' && pathname === '/dispatch/offers';
      const presentRiderIds = reading && user.role === 'rider' ? new Set([user.id]) : undefined;
      const dispatchCtx = () => ({ at: now(), id, audit, presentRiderIds, ...(reading ? {} : { allocate: false }) });
      if (database.inWriteTransaction()) {
        if (reconcileDispatchOffers(store, dispatchCtx())) await save(store);
      } else if (await dispatchOffersDue(true) || (presentRiderIds && await riderReofferDue(user.id))) {
        store = await enqueueMutation(async () => {
          const latest = await load();
          if (reconcileDispatchOffers(latest, dispatchCtx())) await save(latest);
          return latest;
        });
      } else if (req.method === 'GET' && user.role === 'rider') {
        // The timer may have issued a reservation after the scoped read but
        // before the due probe. Refresh only when that snapshot missed it.
        const current = await database.query(`SELECT id, data#>>'{dispatchOffer,id}' AS offer_id FROM orders
          WHERE ${activeOrderSql('orders.id')} AND state = 'ready_for_dispatch' AND rider_id IS NULL
            AND data#>>'{dispatchOffer,status}' = 'offered' AND data#>>'{dispatchOffer,riderId}' = $1
            AND data#>>'{dispatchOffer,expiresAt}' > $2`, [user.id, now()]);
        if (current.rows.some(row => !store.orders.some(order => order.id === row.id && order.dispatchOffer?.id === row.offer_id))) {
          store = await loadHotReadStore(database, user.clerkUserId, pathname, {
            at: now(), role: 'rider', searchParams: url.searchParams,
          });
        }
      }
    }

    // Shop members use the complete graph for current access decisions. Once
    // those gates pass, reuse the existing SQL page selector for their selected
    // identity; handlers still enforce their own role and field projections.
    if (user && !hotRead && req.method === 'GET' && staffListPlan(pathname)
      && staffPageRequested(url.searchParams) && !store[STAFF_LIST_PAGE]) {
      const pageIdentity = store.users.find(row => row.id === user.id);
      const pageStore = await loadHotReadStore(database, pageIdentity?.clerkUserId || null, pathname, {
        role: user.shopRole ? 'supplier' : eventRole, searchParams: url.searchParams,
        includeReviewData: url.searchParams.get('includeReviewData') === '1',
      });
      if (pageStore[STAFF_LIST_PAGE]) store[STAFF_LIST_PAGE] = pageStore[STAFF_LIST_PAGE];
    }
    if (user) setAuditActor(user);
    const paperHandler = pathname === '/admin/market-prices' ? routeMarketPrices : routePaperPrices;
    const paperResponse = await paperHandler({req,url,store,user,identity:auth.user,database,readBody,id,now,audit});
    if (paperResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (paperResponse.mutated) await save(store);
      return send(res,paperResponse.status,paperResponse.body);
    }
    if (req.headers['x-gridgo-paper-preview'] && /^(?:\/express\/|\/scan-copy\/|\/me\/(?:one-)?order-flow\/|\/me\/(?:matches(?:\/next)?|catalog-quotes|deadline-days|print-layout-check|sample-batches\/[^/]+\/cart)$|\/me\/carts(?:\/|$))/.test(pathname)) {
      if (req.headers['x-gridgo-paper-preview'] !== '1' || user?.role !== 'client' || req.headers['x-gridgo-shop-id']
        || req.headers['x-gridgo-worker-token'] || !(await designPreview(database,auth.user,'client'))) {
        return send(res,404,{error:'not_found'});
      }
      store[PAPER_PREVIEW] = true;
      await loadMarketPolicy(database, store);
    }
    const homePromotionResponse = await routeHomePromotions({ req, url, store, user, database,
      storage: objectStorage, readBody, now, id, audit });
    if (homePromotionResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (homePromotionResponse.mutated) await save(store);
      return send(res, homePromotionResponse.status, homePromotionResponse.body);
    }

    if (req.method === 'GET' && pathname === '/me/home-summary') {
      // Targeted read (loadHotReadStore): the caller's own orders, missions and tester vouchers.
      if (!user) return send(res, auth.status || 401, authFailureBody(auth));
      if (!identityHasMembership(user, 'client')) {
        return send(res, 403, { error: 'membership_required', message: 'This surface requires the client membership assigned in GRIDGO.', requiredRole: 'client' });
      }
      res.setHeader('Cache-Control', 'private, no-store');
      return send(res, 200, clientHomeSummary(store, user.id, now()));
    }
    if (req.method === 'POST' && ORDER_REMOVAL_ROUTE.test(pathname)) {
      const result = await removeOrder({ database, store, user, orderId: ORDER_REMOVAL_ROUTE.exec(pathname)[1],
        body: await readBody(req), at: now(), audit, invalidate: queueOrderInvalidate, load, save });
      return send(res, result.status, result.body);
    }
    // Test operations read and write through a review-only view of the store.
    const testOperations = Boolean(user) && isTestOperationsUser(store, user.id);
    if (testOperations) {
      store = testOperationsView(store, user);
      const commissionRiderId = /^\/ops\/riders\/([^/]+)\/commission-free$/.exec(pathname)?.[1];
      if (commissionRiderId && !isReviewData(store.users.find(row => row.id === commissionRiderId))) {
        return send(res, 403, TEST_OPERATIONS_FORBIDDEN);
      }
      const orderId = pathname === '/dispatch/offers' ? null : /^\/(?:orders|dispatch)\/([^/]+)/.exec(pathname)?.[1];
      if (orderId && !store.orders.some(order => order.id === orderId)) return send(res, 404, { error: 'order_not_found' });
    }
    if (req.method === 'PATCH' && /^\/users\/[^/]+\/review-data$/.test(pathname)) {
      if (!user) return send(res, 401, { error: 'unauthorized' });
      const target = setReviewData(store, user, pathname.split('/')[2], await readBody(req));
      queueInvalidate(store, { resource: 'identity', userIds: [target.id] });
      queueInvalidate(store, { resource: 'catalog' });
      await save(store);
      return send(res, 200, { user: { id: target.id, reviewData: target.reviewData, version: target.version } });
    }
    // Scope only staff collection reads: party order history and explicit order
    // details retain their historical visibility. The view cannot be saved.
    if (req.method === 'GET' && isOps(user) && !testOperations && (
      ['/orders', '/jobs', '/baskets', '/claims', '/issues', '/escalations', '/refund-requests', '/admin/pricing',
        '/admin/survey-responses', '/admin/pricing-feedback', '/admin/checkout-exit-feedback', '/admin/voucher-redemptions',
        '/ops/shop-failures', '/admin/shop-rankings', '/ops/riders/locations', '/ops/colour-price-checks', '/ops/express/price-changes', '/ops/express/file-replacements', '/ops/big-orders', '/ops/held-payments'].includes(pathname)
      || pathname.startsWith('/ops/hub/') || pathname.startsWith('/ops/finance/')
      || /^\/ops\/shops(?:\/[^/]+)?\/performance$/.test(pathname))) {
      store = reviewReportView(store, includeReviewData(user, url.searchParams));
    }

    if (!user
        && /^Bearer\s+.+$/i.test(req.headers.authorization || "")
        && isPublicSupplierCatalogRoute(req.method, pathname)) {
      return send(res, 401, {
        error: "unauthorized",
        message: "Sign in to GRIDGO, then retry this request with the new access token.",
      });
    }

    if (pathname.startsWith("/admin/") && await legalResponse(req, res, url, user)) return;

    const privateCatalogRoute = pathname === "/listing-starters"
      || pathname === "/me/supplier-readiness"
      || pathname === "/me/supplier-profile"
      || pathname === "/me/shop-hours"
      || pathname === "/me/supplier-payment-terms"
      || pathname.startsWith("/me/supplier-services")
      || pathname.startsWith("/me/catalog-items")
      || pathname.startsWith("/me/catalog-option-groups");
    if (!user && (privateCatalogRoute || isPrivateRiderProfileRoute(pathname) || isPrivatePayoutAccountRoute(pathname)
      || pathname === '/me/rider/start' || pathname === '/me/rider/payout-account')) {
      return send(res, 401, {
        error: "unauthorized",
        message: "Sign in to GRIDGO, then retry this request with the new access token.",
      });
    }

    if (isPublicSupplierCatalogRoute(req.method, pathname) || pathname.startsWith("/ops/catalog/") || pathname === "/me/catalog-preview" || pathname === "/express/shops" || printerDirectory
        || pathname === "/me/catalog-quotes" || /^\/me\/carts\/[^/]+\/quote$/.test(pathname)) {
      res.setHeader("Cache-Control", "private, no-store, max-age=0");
    }
    if (pathname.startsWith('/me/carts/')) await checkProductCartAccess(database, user, pathname);
    const referralResponse = await routeReferrals({ req, url, store, user, readBody, now, id });
    if (referralResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (referralResponse.mutated) await save(store);
      return send(res, referralResponse.status, referralResponse.body);
    }
    const testerResponse = await routeTesterProgram({ req, url, store, user, readBody, now, id });
    if (testerResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (testerResponse.mutated) await save(store);
      return send(res, testerResponse.status, testerResponse.body);
    }
    const surveyResponse = await routeOrderSharing({ req, url, store, user, readBody, now, id })
      || await routeSurveys({ req, url, store, user, readBody, readRawBody, now, id })
      || await routePricingFeedback({ req, url, store, user, readBody, now, id });
    if (surveyResponse) {
      res.setHeader("Cache-Control", "private, no-store");
      if (surveyResponse.mutated) await save(store);
      if (surveyResponse.bytes) {
        res.writeHead(surveyResponse.status, { 'Content-Type': surveyResponse.contentType,
          'Content-Disposition': `attachment; filename="${surveyResponse.filename}"`, 'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff', ...(res.gridgoCorsHeaders || {}) });
        return res.end(surveyResponse.bytes);
      }
      return send(res, surveyResponse.status, surveyResponse.body);
    }

    const promotionResponse = await routePromotions({ req, url, store, user, readBody, now, id });
    if (promotionResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (promotionResponse.mutated) await save(store);
      return send(res, promotionResponse.status, promotionResponse.body);
    }
    const voucherResponse = await routeVouchers({ req, url, store, user, readBody, readRawBody, now, id });
    if (voucherResponse) {
      if (voucherResponse.mutated) await save(store);
      if (voucherResponse.bytes) {
        res.writeHead(voucherResponse.status, { 'Content-Type': voucherResponse.contentType,
          'Content-Disposition': `attachment; filename="${voucherResponse.filename}"`, 'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff', ...(res.gridgoCorsHeaders || {}) });
        return res.end(voucherResponse.bytes);
      }
      return send(res, voucherResponse.status, voucherResponse.body);
    }
    const memberResponse = await routeOrganizationMembers({ req, url, store, user, readBody, database, now, id,
      secret: process.env.CLERK_SECRET_KEY, clerk: req.gridgoClerkUser });
    if (memberResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (memberResponse.mutated) await save(store);
      if (memberResponse.bytes) {
        res.writeHead(memberResponse.status, { 'Content-Type': memberResponse.contentType,
          'Content-Disposition': `attachment; filename="${memberResponse.filename}"`, 'Cache-Control': 'private, no-store',
          'X-Content-Type-Options': 'nosniff', ...(res.gridgoCorsHeaders || {}) });
        return res.end(memberResponse.bytes);
      }
      return send(res, memberResponse.status, memberResponse.body);
    }
    const organizationResponse = await routeOrganization({ req, url, store, user, readBody, now, createId: id,
      mailer: organizationMailer, emailSecret: process.env.CLERK_SECRET_KEY });
    if (organizationResponse) {
      res.setHeader("Cache-Control", "private, no-store");
      if (organizationResponse.mutated) await save(store);
      return send(res, organizationResponse.status, organizationResponse.body);
    }
    const mapVisibilityResponse = await routeShopMapVisibility({ req, url, store, user, readBody, now, id });
    if (mapVisibilityResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (mapVisibilityResponse.mutated) await save(store);
      return send(res, mapVisibilityResponse.status, mapVisibilityResponse.body);
    }
    const catalogResponse = await routeSupplierCatalog({
      req,
      url,
      store,
      user,
      readRiderPickupPage: (rider, cursor, at) => readRiderPickupPage(database, rider, cursor, at),
      readBody,
      id,
      now,
      audit,
    });
    if (catalogResponse) {
      if (catalogResponse.mutated) await save(store);
      if (catalogResponse.status < 400) {
        await decorateCatalogPhotoUrls(store, catalogResponse.body, {
          publicRead: isPublicSupplierCatalogRoute(req.method, pathname),
        });
      }
      return send(res, catalogResponse.status, catalogResponse.body);
    }

    if (pathname === '/me/rider/payout-account' && ['GET', 'PATCH'].includes(req.method)) {
      if (!hasRole(store, user.id, 'rider') || (eventRole && eventRole !== 'rider')) return send(res, 403, { error: 'forbidden' });
      res.setHeader('Cache-Control', 'private, no-store');
      const current = riderPayoutAccountProjection(store, user.id);
      if (req.method === 'GET') return send(res, 200, { payoutAccount: current, consentWording: RIDER_PAYOUT_CONSENT });
      const body = await readBody(req);
      const at = now();
      if (saveRiderPayoutAccount(store, user, body, { at, id, audit })) {
        if (current?.qr?.fileId !== body.qrFileId) {
          resubmitRejectedRider(store, user, { id: body.qrFileId, kind: 'payout_qr' }, { at, id });
        }
        await save(store);
      }
      return send(res, current ? 200 : 201, { payoutAccount: riderPayoutAccountProjection(store, user.id), consentWording: RIDER_PAYOUT_CONSENT });
    }
    if (req.method === 'POST' && pathname === '/me/rider/start') {
      if (!hasRole(store, user.id, 'rider') || (eventRole && eventRole !== 'rider')) return send(res, 403, { error: 'forbidden' });
      if (startRiding(store, user, await readBody(req), { at: now(), id, audit })) await save(store);
      res.setHeader('Cache-Control', 'private, no-store');
      return send(res, 200, { approvalCase: approvalCaseSummary(riderCase(store, user.id)), ...riderDocumentReview(store, user.id, now()) });
    }

    const riderProfileResponse = await routeRiderProfile({
      req,
      url,
      store,
      user,
      readBody,
      now,
      audit,
    });
    if (riderProfileResponse) {
      if (riderProfileResponse.mutated) await save(store);
      return send(res, riderProfileResponse.status, riderProfileResponse.body);
    }

    res.gridgoHomeUser=user;
    const homeResponse=await routeHomePrinters({req,url,store,user,readBody,now,id,audit});
    if(homeResponse){if(homeResponse.mutated)await save(store);return send(res,homeResponse.status,homeResponse.body);}
    const signupSetup=await routeSignupSetup({req,url,store,user,readBody,now,id,audit});
    if(signupSetup){if(signupSetup.mutated)await save(store);res.setHeader('Cache-Control','private, no-store');return send(res,signupSetup.status,signupSetup.body);}
    if(req.method==='GET'&&['/me/supplier-signup','/me/payout-status'].includes(pathname)) {
      if(!user||user.role!=='supplier'||user.shopRole==='staff')return send(res,403,{error:'shop_owner_or_manager_required'});
      res.setHeader('Cache-Control','private, no-store');
      return send(res,200,{...(pathname==='/me/supplier-signup'?{signup:signupProjection(store,signupForShop(store,user.id))}:{}),payoutStatus:supplierPayoutStatus(store,user.id,now())});
    }
    const leaderboardResponse=await routeShopLeaderboard({req,url,store,user,readBody,now,id});
    if(leaderboardResponse){res.setHeader('Cache-Control','private, no-store');if(leaderboardResponse.mutated)await save(store);return send(res,leaderboardResponse.status,leaderboardResponse.body);}
    const moneyResponse=await routeShopMoney({req,url,store,user,readBody,now,id,database});
    if(moneyResponse){res.setHeader('Cache-Control','private, no-store');if(moneyResponse.mutated)await save(store);return send(res,moneyResponse.status,moneyResponse.body);}
    const riderPayoutResponse = await routeRiderPayouts({ req, url, db: database, store, user, readBody, now, testOperations, id, audit });
    if (riderPayoutResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (riderPayoutResponse.mutated) await save(store);
      return send(res, 200, riderPayoutResponse.body);
    }

    const payoutAccountResponse = await routePayoutAccount({
      req,
      url,
      store,
      user,
      readBody,
      now,
      audit,
      id,
    });
    if (payoutAccountResponse) {
      if (payoutAccountResponse.mutated) await save(store);
      return send(res, payoutAccountResponse.status, payoutAccountResponse.body);
    }

    if (req.method === 'GET' && pathname === '/me' && user?.role === 'client') store = await refreshFoundingTester(store, user.id);
    const accountProfileResponse = await routeAccountProfile({
      req,
      url,
      store,
      user,
      readBody,
      createId: id,
      now,
      audit,
      publicUser: u => ({ ...publicUser(u), ...(u.role === 'client' ? { foundingTester: publicFoundingTester(store, u.id, now()), themePreference: themePreferenceFor(store, u.id) } : {}) }),
    });
    if (accountProfileResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (accountProfileResponse.mutated) await save(store);
      return send(res, accountProfileResponse.status, accountProfileResponse.body);
    }

    const featuredResponse = await routeFeaturedPrints({ req, url, store, user, readBody, now, id, audit });
    if (featuredResponse) {
      if (featuredResponse.mutated) await save(store);
      await decorateCatalogPhotoUrls(store, featuredResponse.body);
      res.setHeader('Cache-Control', 'private, no-store');
      return send(res, featuredResponse.status, featuredResponse.body);
    }

    const seasonResponse = await routeSeasonWindows({ req, url, store, user, readBody, now, createId: id, audit });
    if (seasonResponse) {
      if (seasonResponse.mutated) await save(store);
      return send(res, seasonResponse.status, seasonResponse.body);
    }

    const physicalInvoiceResponse = await routePhysicalInvoice({
      req,
      url,
      store,
      user,
      readBody,
      now,
      audit,
    });
    if (physicalInvoiceResponse) {
      if (physicalInvoiceResponse.mutated) await save(store);
      return send(res, physicalInvoiceResponse.status, physicalInvoiceResponse.body);
    }

    // public catalog for demo convenience
    if (req.method === "GET" && pathname === "/catalog") {
      return send(res, 200, { catalog: store.catalog });
    }

    if (!user) {
      if (auth.status === 403) return send(res, 403, { error: "forbidden" });
      return send(res, 401, {
        error: "unauthorized",
        message: "Sign in to GRIDGO, then retry this request with the new access token.",
      });
    }

    if (pathname === '/ops/account-deletion-requests' || pathname.startsWith('/ops/account-deletion-requests/')) {
      res.setHeader('Cache-Control', 'private, no-store');
      const result = await routeAccountDeletion({ req, url, user, database, readBody, onEvent: deletionRequestEvent });
      return send(res, result.status, result.body);
    }

    if (isStaffEarlyAccessRoute(pathname)) {
      await routeEarlyAccess({ req, res, pathname, url, send, database, user, notifyStaff: notifyStaffDesk, kickMail: kickEarlyAccessMail });
      return;
    }
    if (isStaffIssueReportsRoute(pathname)) {
      await routeStaffIssueReports({
        req,
        res,
        pathname,
        url,
        user,
        readBody,
        send,
        database,
        storage: objectStorage,
        store,
      });
      return;
    }
    if (await routeConfirmIssueReportBug({
      req, res, pathname, user, send, database, storage: objectStorage, store, save, audit,
      ctx: { id, at: now(), actorId: user?.id ?? null },
    })) return;

    if (isAdminTrackerRoute(pathname)) {
      await tracker.routeAdmin({ req, res, pathname, url, user, readBody, send });
      return;
    }

    if (req.method === "GET" && pathname === "/ops/push/stats") {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      return send(res, 200, { ...(await pushStats(database)), provider: pushDelivery.health() });
    }

    if (isSupportChatRoute(pathname)) {
      return routeSupportChat({
        req,
        res,
        pathname,
        url,
        user,
        reviewOnly: testOperations,
        readBody,
        send,
        database,
        notifyStaff: notifyStaffDesk,
        notifyParty: notifySupportParty,
      });
    }

    const callsRead = orderCallsRead(store);
    if (callsRead && callsRead.userId !== user?.id) throw new RetryUnderDomainLock();
    if (await routeOrderCalls({ req, res, pathname, user, store, database, readBody, send, save, createId: id, now,
      callsRead: callsRead && { ...callsRead, fallback: () => { throw new RetryUnderDomainLock(); } } })) return;

    if (await routeClientShopChat({ req, res, pathname, user, store, database, readBody, send, save, createId: id, now })) return;
    if (await routePickupChat({ req, res, pathname, user, store, database, readBody, send, save, createId: id, now })) {
      return;
    }

    if (await routeDeliveryChat({ req, res, pathname, user, store, database, readBody, send, save, createId: id, now })) {
      return;
    }

    if (req.method === 'GET' && /^\/shops\/[^/]+\/ratings$/.test(pathname)) {
      if (user.role !== 'client') return send(res, 403, { error: 'forbidden' });
      const supplierId = decodeURIComponent(pathname.split('/')[2]);
      const catalog = reviewCatalogView(approvedCatalogView(store), user);
      if (!publicSupplierShop(catalog, supplierId)) return send(res, 404, { error: 'shop_not_found' });
      res.setHeader('Cache-Control', 'private, no-store');
      return send(res, 200, { summary: shopRatingsSummary(store, supplierId, now()) });
    }

    /**
     * What clients said about this shop's work, read back by the shop.
     *
     * One row per rated job with the three stars and the note, plus where the
     * shop stands against every other shop overall and in each category it
     * has been reviewed in. The client is never named: they were told nobody
     * would see who left it.
     */
    if (req.method === "GET" && pathname === "/me/reviews") {
      if (user.role !== "supplier") {
        return send(res, 403, { error: "forbidden", message: "Only a shop can read its own reviews." });
      }
      return send(res, 200, supplierReviewsView(store, user.id));
    }

    /**
     * The league table Operations reads: every shop ranked by what clients
     * said, overall or within one category, with the cheapest listing price
     * in that category beside the stars so price and quality can be read
     * against each other.
     */
    if (req.method === "GET" && pathname === "/admin/shop-rankings") {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const categoryCode = String(url.searchParams.get("categoryCode") || "").trim() || null;
      const rankedPage=store[STAFF_LIST_PAGE];
      if(rankedPage?.rankTable) {
        if(categoryCode && !rankedPage.rankTable.categories.some(row=>row.code===categoryCode)) return send(res,400,{error:'invalid_category_code',code:categoryCode});
        if(rankedPage.error) throw rankedPage.error;
        return send(res,200,rankedPage.rankTable);
      }
      const board = shopScoreboard(store);
      if (categoryCode && !board.categories.some((row) => row.code === categoryCode)) {
        return send(res, 400, { error: "invalid_category_code", code: categoryCode });
      }
      const table = rankShops(board, categoryCode);
      return send(res, 200, { categories: board.categories, ...table });
    }

    const supplierInvoiceResponse = await routeSupplierInvoices({ req, url, store, user, readBody, now, id, audit, storage: objectStorage });
    if (supplierInvoiceResponse) {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      if (supplierInvoiceResponse.mutated) await save(store);
      return send(res, supplierInvoiceResponse.status, supplierInvoiceResponse.body);
    }

    const acknowledgementResponse = await routeAcknowledgement({ req, url, store, user, database, now, id, audit });
    if (acknowledgementResponse) {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      if (acknowledgementResponse.mutated) await save(store);
      if (acknowledgementResponse.pdf) {
        res.writeHead(200, { ...res.gridgoCorsHeaders, 'Content-Type': 'application/pdf',
          'Content-Disposition': `attachment; filename="${acknowledgementResponse.filename}"` });
        return res.end(acknowledgementResponse.pdf);
      }
      return send(res, acknowledgementResponse.status, acknowledgementResponse.body);
    }

    const approvalResponse = await routeApprovalProof({ req, url, store, user, readBody, now, id });
    if (approvalResponse) {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      if (approvalResponse.mutated) await save(store);
      if (approvalResponse.pdf) {
        res.writeHead(200, { ...res.gridgoCorsHeaders, 'Content-Type': 'application/pdf',
          'Content-Disposition': 'attachment; filename="gridgo-approval-proof.pdf"' });
        return res.end(approvalResponse.pdf);
      }
      return send(res, approvalResponse.status, approvalResponse.body);
    }

    const hubResponse = await routeHubHandover({ req, url, store, user, readBody, now, id, audit });
    if (hubResponse) {
      if (req.method === 'GET' && pathname === '/staff/me' && hubResponse.status === 200) await recordStaffSignIn(req, store, user);
      res.setHeader('Cache-Control', 'private, no-store');
      if (hubResponse.mutated) await save(store);
      return send(res, hubResponse.status, hubResponse.body);
    }

    const artworkLinkResponse = await routeArtworkLinkCheck({ req, url, user, readBody });
    if (artworkLinkResponse) return send(res, artworkLinkResponse.status, artworkLinkResponse.body);

    if (pathname.startsWith("/issues") || /\/(issues|cancellation-quote)$/.test(pathname) || pathname.startsWith("/refund-requests") || /\/refund-requests$/.test(pathname)) {
      res.setHeader("Cache-Control", "private, no-store, max-age=0");
    }
    const commissionResponse = await routeRiderCommissionFree({ req, url, db: database, store, user, now });
    if (commissionResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      return send(res, commissionResponse.status, commissionResponse.body);
    }
    const cashResponse = await routeCash({req,url,db:database,store,user,readBody,now,id,audit,storage:objectStorage});
    if (cashResponse) {
      res.setHeader('Cache-Control','private, no-store, max-age=0');
      if (cashResponse.mutated) await save(store);
      return send(res,cashResponse.status,cashResponse.body);
    }
    const cashTarget = /^\/(?:orders|dispatch)\/([^/]+)/.exec(pathname);
    const cashOrder = cashTarget && store.orders.find(o=>o.id===cashTarget[1] && o.cash);
    if (cashOrder && !user) return send(res,401,{error:'unauthorized'});
    if (cashOrder && (req.method!=='GET' || pathname.endsWith('/cancellation-quote')) && !isOps(user)
      && !(user.role==='client' && cashOrder.clientId===user.id) && !(user.role==='supplier' && cashOrder.supplierId===user.id)
      && !(user.role==='rider' && (cashOrder.riderId===user.id || cashOrder.dispatchOffer?.status==='offered' && cashOrder.dispatchOffer.riderId===user.id))) return send(res,403,{error:'forbidden'});
    if (cashOrder && req.method!=='GET') {
      if (/^\/orders\/[^/]+\/(payments|milestones|refund-requests|delivery-pin|changes|shop-recovery|reschedule-request|assign-supplier|assign-rider)(\/|$)/.test(pathname)) cashFail('cash_route_required');
      const progress=cashOrder.cashProgress;
      if (progress?.incident?.status==='outstanding') cashFail('cash_incident_hold');
      if (progress?.noShowReportedAt && !progress.noShowApprovedAt || progress?.noShowApprovedAt && !progress.redelivery?.paidAt) cashFail('cash_no_show_hold');
      // Only these shortcuts bypass a cash reservation, actual return or signed
      // settlement. QA, transport and bookkeeping use the shared state machine.
      if (pathname.endsWith('/transition') && ['rider_assigned','cancelled','delivered'].includes((await readBody(req)).state)) cashFail('cash_governed_handover_required');
    }
    if (cashOrder && pathname.endsWith('/cancellation-quote')) cashFail('cash_change_of_mind_refund_unavailable');
    const changeResponse = await routeOrderChanges({ req, url, store, user, readBody, now, id, audit, testOperations, database });
    if (changeResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (changeResponse.mutated) await save(store);
      return send(res, changeResponse.status, changeResponse.body);
    }
    const performanceResponse = await routeSupplierPerformance({ req, url, store, user, readBody, now, id });
    if (performanceResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (performanceResponse.mutated) await save(store);
      return send(res, performanceResponse.status, performanceResponse.body);
    }
    const rescheduleResponse = await routeOrderReschedule({ req, url, store, user, readBody, now, id, audit });
    if (rescheduleResponse) {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      if (rescheduleResponse.mutated) await save(store);
      return send(res, rescheduleResponse.status, rescheduleResponse.body);
    }
    const productResponse = await routePreviewProducts({req, url, store, user, readBody, now, id, audit, database});
    if (productResponse) {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      if (productResponse.mutated) await save(store);
      await decorateCatalogPhotoUrls(store, productResponse.body, {publicRead: false});
      return send(res, productResponse.status, productResponse.body);
    }
    const quoteResponse = await routeQuoteRequests({ req, url, store, user, readBody, now, id, audit, database });
    if (quoteResponse) {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      if (quoteResponse.mutated) {
        try { await save(store); } catch (error) { throw quoteSaveError(error); }
      }
      if (quoteResponse.status < 400 && quoteResponse.body.cart) await decorateCatalogPhotoUrls(store, quoteResponse.body);
      return send(res, quoteResponse.status, quoteResponse.body);
    }
    const sampleFirstResponse = await routeSampleFirst({ req, url, store, user, readBody, now, id });
    if (sampleFirstResponse) {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      if (sampleFirstResponse.mutated) await save(store);
      return send(res, sampleFirstResponse.status, sampleFirstResponse.body);
    }
    const recoveryResponse = await routeShopRecovery({ req, url, store, user, readBody, now, id, audit });
    if (recoveryResponse) {
      if (recoveryResponse.mutated) await save(store);
      return send(res, recoveryResponse.status, recoveryResponse.body);
    }
    const decisionResponse = await routeIssueDecisions({ req, url, store, user, readBody, now, id, audit });
    if (decisionResponse) {
      if (decisionResponse.mutated) await save(store);
      return send(res, decisionResponse.status, decisionResponse.body);
    }
    const refundResponse = await routeRefunds({ req, url, store, user, readBody, now, id, audit });
    if (refundResponse) {
      if (refundResponse.mutated) {
        const settledOrderId = refundResponse.body?.refund?.orderId;
        const settledOrder = settledOrderId && store.orders.find((o) => o.id === settledOrderId);
        if (settledOrder?.orderType === 'scan_copy' && ['cancelled', 'completed', 'payout_released'].includes(settledOrder.state)) {
          markScanCopyScanDeleted(store, settledOrder, { at: now(), id, actor: user, audit });
        }
        await save(store);
      }
      return send(res, refundResponse.status, refundResponse.body);
    }
    // Intake and production serialize under the domain lock. A released claim
    // never releases this independent work stop or a terminal settlement.
    if (!["GET", "HEAD", "OPTIONS"].includes(req.method)) {
      const refundGuard = pathname.match(/^\/(?:orders|dispatch)\/([^/]+)\/(.+)$/);
      if (refundGuard && !["issues", "physical-invoice"].includes(refundGuard[2])) {
        const guardedOrder = store.orders.find((order) => order.id === refundGuard[1]);
        if (pathname.startsWith("/dispatch/") && refundGuard[2] === "accept"
          && user.role === "rider" && riderCanWork(store, user.id)
          && guardedOrder?.state === "ready_for_dispatch" && !guardedOrder.riderId
          && !isContainedPickup(guardedOrder) && dispatchWorkHeld(store, guardedOrder)) {
          return send(res, 409, { error: "dispatch_paused",
            message: "This job is paused and cannot be accepted. Refresh Offers to choose another job." });
        }
        if (guardedOrder && (refundHold(store, guardedOrder) || refundSettlementFor(store, guardedOrder) || recoveryHeld(guardedOrder) || rescheduleHold(guardedOrder))
          && !canAccessOrder(store, user.id, guardedOrder, { role: user.role, offer: true })) {
          return send(res, 403, { error: "forbidden" });
        }
        const reconcileBalance = /^payments\/(final_online|balance)\/(confirm|reject)$/.test(refundGuard[2])
          && guardedOrder && refundHold(store, guardedOrder) && !refundSettlementFor(store, guardedOrder);
        // Resolve money already sent before an independent work hold; never reopen fulfillment.
        const reconcilePin = /^delivery-pin\/payment\/(confirm|reject)$/.test(refundGuard[2])
          && guardedOrder && isOps(user) && deliveryPinPaymentPending(guardedOrder);
        const reconcileSupplier=req.method==='POST'&&isOps(user)
          && /^(payout-reservations\/(reconcile|cancel)|milestones\/[^/]+\/cancel-reservation)$/.test(refundGuard[2]);
        const replacementRoute = guardedOrder?.expressOrder?.fileReplacementRefund
          && /^express\/(reroute|cancel|file-replacement(?:\/respond)?)$/.test(refundGuard[2]);
        // A receipt under the instant limit already released the shop. While a shop recovery waits on the
        // client or Operations, or an unsettled refund is open, the client's refund waits for this decision,
        // and deciding it keeps the order's state. Never after the client chose a shop to pay more for.
        const reconcileReleasedReceipt = req.method === "POST" && /^payments\/(initial|downpayment)\/(confirm|reject)$/.test(refundGuard[2])
          && guardedOrder && isOps(user) && (guardedOrder.expressOrder?.paymentRelease?.kind === "receipt_under_limit" || staleCashRelease(guardedOrder))
          && guardedOrder.payments?.initial?.status === "pending_confirmation"
          && (!recoveryHeld(guardedOrder) || RECEIPT_DECISION_RECOVERY_STATUSES.has(guardedOrder.shopRecovery.status));
        if (guardedOrder && !reconcileBalance && !reconcilePin && !reconcileSupplier && !replacementRoute) {
          assertRefundWorkAllowed(store, guardedOrder, { releasedReceipt: Boolean(reconcileReleasedReceipt) });
        }
      }
    }

    const pinResponse = await routeDeliveryPin({ req, url, store, user, readBody, now, id, audit });
    if (pinResponse) {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      if (pinResponse.mutated) await save(store);
      return send(res, pinResponse.status, pinResponse.body);
    }

    const dropoffResponse = await routeDropoffConfirmation({ req, url, store, user, readBody, now, id, audit });
    if (dropoffResponse) {
      if (dropoffResponse.mutated) await save(store);
      return send(res, dropoffResponse.status, dropoffResponse.body);
    }

    const statementResponse = routeOrganizationStatements({ req, url, store, user, now });
    if (statementResponse) {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      if (statementResponse.bytes) {
        res.writeHead(statementResponse.status, { 'Content-Type': statementResponse.contentType,
          'Content-Disposition': `attachment; filename="${statementResponse.filename}"`,
          'Content-Length': statementResponse.bytes.length, 'X-Content-Type-Options': 'nosniff', ...(res.gridgoCorsHeaders || {}) });
        return res.end(statementResponse.bytes);
      }
      return send(res, statementResponse.status, statementResponse.body);
    }
    const basketResponse = await routeBaskets({ req, url, store, user, readBody, id, now, database });
    if (basketResponse) {
      if (basketResponse.mutated) await save(store);
      await signArtworkAttachments(basketResponse.body, {
        findFile: (fileId) => findFile(store, fileId),
        authorizeRead: (file) => authorizeFileRead(user, store, file),
        presignGet: (key) => objectStorage.presignGet(key),
      });
      return send(res, basketResponse.status, basketResponse.body);
    }
    if (req.method === "POST" && /^\/orders\/[^/]+\/payments\//.test(pathname)) {
      const orderId = pathname.split("/")[2];
      const unavailableBasket = store.removedBasketMemberships?.get(orderId);
      if (unavailableBasket) {
        if (unavailableBasket.clientId !== user.id && !isOps(user)) return send(res, 403, { error: "forbidden" });
        return send(res, 409, { error: "basket_payment_unavailable",
          message: "This basket includes a removed order and can no longer accept payment. Contact Operations for help." });
      }
      const basket = basketForOrder(store, orderId);
      if (basket) {
        if (basket.clientId !== user.id && !isOps(user)) return send(res, 403, { error: "forbidden" });
        return send(res, 409, { error: "basket_payment_required", basketId: basket.id });
      }
    }

    const fileAccessResponse = await routeShopFileAccess({req,url,store,user,readBody,now,audit,authorizeFileRead});
    if (fileAccessResponse) {
      await save(store);
      return send(res,fileAccessResponse.status,fileAccessResponse.body);
    }
    const shopStatusResponse = await routeShopStatus({req,url,store,user,readBody,id,now,audit});
    if (shopStatusResponse) {
      if (shopStatusResponse.mutated) await save(store);
      return send(res, shopStatusResponse.status, shopStatusResponse.body);
    }
    const clientsWaitingResponse = await routeClientsWaiting({ req, url, store, user, database, now });
    if (clientsWaitingResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      return send(res, clientsWaitingResponse.status, clientsWaitingResponse.body);
    }
    if (req.method === 'GET' && pathname === '/ops/held-payments') {
      if (!isOps(user)) return send(res, 403, { error: 'forbidden' });
      res.setHeader('Cache-Control', 'private, no-store');
      if (!store.settings.heldPayments?.enabled && !store.orders.some(order => !order.removedAt && order.heldPaymentVersion === 1)) {
        return send(res, 404, { error: 'not_found' });
      }
      return send(res, 200, heldPaymentList(store, url.searchParams));
    }
    const flowResponse = await routeOrderFlow({ req, url, store, user, readBody, now, id, audit, database,
      presign: key => objectStorage.presignGet(key) });
    if (flowResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (flowResponse.mutated) await save(store);
      if (flowResponse.order) await recordArtworkConsent(database, flowResponse.client, flowResponse.order, await readBody(req));
      return send(res, flowResponse.status, flowResponse.body);
    }
    const bigOrdersResponse = await routeBigOrders({ req, url, store, user, readBody, now, id, audit, database });
    if (bigOrdersResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (bigOrdersResponse.mutated) await save(store);
      return send(res, bigOrdersResponse.status, bigOrdersResponse.body);
    }
    const scanCopyResponse = await routeScanCopy({ req, url, store, user, readBody, now, id, audit, publicOrder });
    if (scanCopyResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if (scanCopyResponse.mutated) await save(store);
      return send(res, scanCopyResponse.status, scanCopyResponse.body);
    }
    const groupResponse=await routeExpressGroups({req,url,store,user,readBody,id,now,database});
    if(groupResponse){
      if(groupResponse.mutated){
        audit(store,{actor:user,action:'express_group.change',entityType:'express_group',entityId:groupResponse.body.group?.id||null,orderId:groupResponse.body.orderId||null});
        await save(store);
      }
      return send(res,groupResponse.status,groupResponse.body);
    }
    const trackingResponse=await routeOrderTracking({req,url,store,user,readBody,now,audit});
    if(trackingResponse) {
      if(trackingResponse.mutated) await save(store);
      return send(res,trackingResponse.status,trackingResponse.body);
    }
    const expressResponse=await routeExpressOrders({req,url,store,user,readBody,id,now,audit,database});
    if(expressResponse) {
      res.setHeader('Cache-Control', 'private, no-store');
      if(expressResponse.mutated) await save(store);
      return send(res,expressResponse.status,expressResponse.body);
    }
    const orderMatchResponse = await routeOrderMatch({
      req,
      url,
      store,
      user,
      readBody,
      id,
      now,
      database,
    });
    if (orderMatchResponse) {
      // A lock-free preview poll that queued a preparation commits it as a mutation.
      if (orderMatchResponse.mutated && req.gridgoLockFreeRead) throw new RetryUnderDomainLock();
      // The bounded poll proves whether a preparation changes. A real enqueue
      // reloads and saves the complete graph under the lock: surveys, vouchers,
      // member perks, verification holds and notifications commit with the job.
      if (orderMatchResponse.mutated) await save(store);
      // A preparation still running: rather than answer 202 for the app to ask
      // again on its timer, wait for the worker (bounded) and read once more.
      // The wait starts only after this transaction has committed and released
      // its connection, or outside any transaction on the lock-free read.
      if (pathname === '/express/preview' && orderMatchResponse.status === 202 && req.gridgoPreviewHold?.remaining() > 0
          && expressPreviewHold.canHold() && !res.destroyed) {
        const pendingFileIds = orderMatchResponse.body.files.filter(row => row.status === 'pending').map(row => row.fileId);
        const resume = () => { void resumeHeldExpressPreview(req, res, pathname, pendingFileIds); };
        if (database.inWriteTransaction()) {
          database.afterCommit(resume);
          return;
        }
        if (!database.inTransaction()) {
          resume();
          return;
        }
      }
      if ((isArtworkCheckout(req.method, pathname) || pathname === '/express/ask-price') && orderMatchResponse.mutated && orderMatchResponse.status < 400) {
        const body = await readBody(req);
        const result = orderMatchResponse.body;
        const orders = result.basket
          ? store.orders.filter(order => order.basketId === result.basket.id)
          : store.orders.filter(order => order.id === result.order?.id);
        for (const order of orders) await recordArtworkConsent(database, user, order, body);
      }
      if (orderMatchResponse.status < 400) {
        await decorateCatalogPhotoUrls(store, orderMatchResponse.body);
        await signArtworkAttachments(orderMatchResponse.body, {
          findFile: (fileId) => findFile(store, fileId),
          authorizeRead: (file) => authorizeFileRead(user, store, file),
          presignGet: (key) => objectStorage.presignGet(key),
        });
      }
      return send(res, orderMatchResponse.status, orderMatchResponse.body);
    }

    if (req.method === "GET" && pathname === "/me/supplier-verification") {
      if(user.role!=="supplier" || isShopStaff(user)) return send(res,403,{error:"forbidden"});
      res.setHeader('Cache-Control','private, no-store');
      return send(res,200,{verification:verificationSummary(store,user.id,now()),
        verificationDocuments:verificationDocumentsFor(store,store.users.find(u=>u.id===user.id)),
        ledger:(store.supplierVerificationLedger||[]).filter(e=>e.supplierId===user.id)});
    }

    const supplierVerificationRead=/^\/ops\/supplier-verification(?:\/([^/]+))?$/.exec(pathname);
    if(req.method==='GET' && supplierVerificationRead) {
      if(!isOps(user))return send(res,403,{error:'forbidden'});
      res.setHeader('Cache-Control','private, no-store');
      const supplierId=supplierVerificationRead[1];
      const project=approvalCase=>({supplierId:approvalCase.userId,approvalCaseId:approvalCase.id,approvalStatus:approvalCase.status,
        shopName:store.supplierProfiles.find(p=>p.userId===approvalCase.userId)?.shopName||null,
        verification:verificationSummary(store,approvalCase.userId,now()),
        verificationDocuments:verificationDocumentsFor(store,store.users.find(u=>u.id===approvalCase.userId)),
        ...(supplierId?{ledger:(store.supplierVerificationLedger||[]).filter(e=>e.supplierId===approvalCase.userId)}:{})});
      if(supplierId) {
        const approvalCase=store.approvalCases.find(c=>c.kind==='supplier'&&c.userId===supplierId);
        if(!approvalCase)return send(res,404,{error:'supplier_not_found'});
        return send(res,200,{supplier:project(approvalCase)});
      }
      const queueUrl=new URL(url);queueUrl.searchParams.set('kind','supplier');
      const queue=approvalQueue(store,queueUrl);
      if(queue.status!==200)return send(res,queue.status,queue);
      return send(res,200,{suppliers:queue.approvalCases.map(row=>project(store.approvalCases.find(c=>c.id===row.id))),nextCursor:queue.nextCursor});
    }

    if (pathname.startsWith('/ops/supplier-onboarding/')) {
      const result = await routeWaitingShops({ req, url, store, user, canRead: isOps(user), canApprove: isSuper(user),
        readBody, id, now, audit, lockApprovalCase });
      if (result) {
        res.setHeader('Cache-Control', 'private, no-store');
        if (result.mutated) await save(store);
        return send(res, result.status, result.body);
      }
    }

    // ---- Super Admin approval queue ----
    if (req.method === "GET" && pathname === "/approval-cases") {
      if (!isSuper(user) && !(isOps(user) && url.searchParams.get('kind') === 'rider')) return send(res, 403, { error: "forbidden" });
      const result = approvalQueue(store, url);
      const { status: responseStatus, ...body } = result;
      return send(res, responseStatus, body);
    }

    if (req.method === "GET" && /^\/approval-cases\/[^/]+$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const caseId = pathname.split("/")[2];
      const approvalCase = (store.approvalCases || []).find((candidate) => candidate.id === caseId);
      if (!approvalCase) return send(res, 404, { error: "approval_case_not_found" });
      if (!isSuper(user) && approvalCase.kind !== 'rider') return send(res, 403, { error: 'forbidden' });
      return send(res, 200, approvalCaseDetail(store, approvalCase));
    }

    if (req.method === "POST" && /^\/approval-cases\/[^/]+\/(approve|reject|suspend|restore)$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const [, , caseId, action] = pathname.split("/");
      const targetCase = store.approvalCases.find(c => c.id === caseId);
      const opsRiderDecision = targetCase?.kind === 'rider' && (
        action === 'approve' || (action === 'reject' && !testOperations && targetCase.submittedAt)
        || (action === 'suspend' && hasStartedRiding(targetCase) && targetCase.status !== 'approved')
      );
      if (!isSuper(user) && !opsRiderDecision) return send(res, 403, { error: 'forbidden' });
      if (!APPROVAL_DECISIONS.has(action)) return send(res, 404, { error: "not_found", path: pathname });
      const input = approvalDecisionInput(action, await readBody(req));
      if (input.error) {
        return send(res, input.status, { error: input.error, ...(input.details || {}) });
      }

      // Every decision request has already entered the global domain
      // transaction. The row lock makes the optimistic case boundary explicit
      // and remains necessary if the compatibility adapter is later narrowed.
      if (!await lockApprovalCase(caseId)) return send(res, 404, { error: "approval_case_not_found" });
      const actorRole = contextHasMembership(authorizationContextFor(user), "super_admin")
        ? "super_admin"
        : "ops_admin";
      const outcome = decideApprovalCase({
        store,
        caseId,
        action,
        input,
        actor: user,
        actorRole,
        at: now(),
        createId: id,
      });
      if (!outcome.replayed) {
        queueInvalidate(store, { resource: "approvals", id: outcome.approvalCase.id });
        await save(store);
      }
      return send(res, 200, {
        ...approvalCaseDetail(store, outcome.approvalCase),
        publishedServiceIds: outcome.publishedServiceIds,
        suspendedServiceIds: outcome.suspendedServiceIds,
        restoredServiceIds: outcome.restoredServiceIds,
        replayed: outcome.replayed,
      });
    }

    if (req.method === 'POST' && /^\/approval-cases\/[^/]+\/remind$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: 'forbidden' });
      const approvalCase = store.approvalCases.find(row => row.id === pathname.split('/')[2]);
      const sent = remindRider(store, approvalCase, user, await readBody(req), { at: now(), id, audit });
      if (sent) await save(store);
      return send(res, 200, { ok: true, replayed: !sent });
    }

    if (req.method === 'POST' && /^\/approval-cases\/[^/]+\/needs-reupload$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: 'forbidden' });
      const approvalCase = store.approvalCases.find(c => c.id === pathname.split('/')[2]);
      const result = requestRiderReupload({ store, approvalCase, body: await readBody(req), actor: user,
        actorRole: isSuper(user) ? 'super_admin' : 'ops_admin', at: now(), createId: id });
      if (!result.replayed) await save(store);
      return send(res, 200, { ...approvalCaseDetail(store, approvalCase), replayed: result.replayed });
    }

    if (req.method === "POST" && pathname === "/me/approval-cases/rider/submit") {
      const idempotencyKey = requireIdempotencyKey(req.headers["idempotency-key"]);
      const body = await readBody(req);
      const result = submitRiderApplication({
        store,
        user,
        body,
        idempotencyKey,
        createId: id,
        now,
      });
      if (!result.replay) await save(store);
      return send(res, 200, { approvalCase: approvalCaseSummary(result.approvalCase) });
    }

    const reapplyMatch = /^\/me\/approval-cases\/(business-client|supplier|rider)\/reapply$/.exec(pathname);
    if (req.method === "POST" && reapplyMatch) {
      const result = reapplyForApproval({
        store,
        user,
        pathKind: reapplyMatch[1],
        body: await readBody(req),
        idempotencyKey: requireIdempotencyKey(req.headers["idempotency-key"]),
        createId: id,
        now,
      });
      if (!result.replay) await save(store);
      return send(res, result.status, { approvalCase: approvalCaseSummary(result.approvalCase) });
    }

    const needsInitializedStorage =
      (req.method === "POST" && /^\/files\/[^/]+\/attach$/.test(pathname)) ||
      (req.method === "DELETE" && /^\/(?:files|me\/files)\/[^/]+$/.test(pathname));
    if (storageInitializing && needsInitializedStorage) {
      throw new AttachmentError(
        503,
        "storage_initializing",
        "MinIO file recovery is still finishing. Wait a moment, then try the file action again.",
      );
    }

    // ---- private files: streamed upload control plane + presigned MinIO download plane ----
    if (req.method === 'GET' && pathname === '/me/files') {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      return send(res, 200, await listSavedFiles({ store, user, offset: Number(url.searchParams.get('offset') || 0), storage: objectStorage }));
    }
    if (req.method === 'PATCH' && /^\/me\/files\/[^/]+$/.test(pathname)) {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      const body = await readBody(req);
      const result = setFileSaved(store, user, pathname.split('/')[3], body?.saved, now());
      if (result.changed) {
        audit(store, { actor: user, action: body.saved ? 'file.saved' : 'file.unsaved', entityType: 'file', entityId: result.file.fileId });
        await save(store);
      }
      const visible = await fileWithVisibleQuoteReferences(database, user, result.file);
      return send(res, 200, { file: publicFile(visible, user), usage: savedFilesUsage(store, user) });
    }
    if (req.method === "POST" && pathname === "/files") {
      req.setTimeout(Number(process.env.UPLOAD_REQUEST_TIMEOUT_MS || 15 * 60 * 1000));
      let continued = false;
      let photoOwner;
      const authorizePurpose = async purpose => {
        assertStaffFile(user, store, null, { upload: true, purpose });
        authorizeFileUpload(user, purpose);
        if (purpose === 'shop_photo') {
          res.setHeader('Cache-Control', 'private, no-store');
          photoOwner ??= await setupOwner(database, req, store, user);
        }
      };
      const { fields, file } = await timeRequestPhase('receive', () =>
        parseMultipartStream(req, req.headers["content-type"], {
          tempDir: path.join(ROOT, ".tmp", "uploads"),
          contentLength: Number(req.headers["content-length"]),
          authorizePurpose,
          onReady: expectContinue ? () => {
            res.writeContinue();
            continued = true;
          } : undefined,
        })).catch(error => {
        if (expectContinue && !continued) {
          res.setHeader("Connection", "close");
        } else if (!req.readableEnded) {
          // Let a sending client read the refusal before closing the socket.
          res.once("finish", () => {
            if (req.destroyed || req.readableEnded) return;
            const drainTimeout = setTimeout(() => req.destroy(), 1_000).unref();
            req.once("close", () => clearTimeout(drainTimeout));
            req.resume();
          });
        }
        throw error;
      });
      try {
        const unexpectedFields = Object.keys(fields).filter((name) => !['purpose', 'saveToMyFiles'].includes(name));
        if (unexpectedFields.length) {
          throw new AttachmentError(
            400,
            "unexpected_form_field",
            `Remove the unsupported upload form field: ${unexpectedFields[0]}. Send only \`purpose\`, \`file\` and optional \`saveToMyFiles\`.`,
            { field: unexpectedFields[0] },
          );
        }
        const purpose = String(fields.purpose || "");
        await authorizePurpose(purpose);
        if (fields.saveToMyFiles !== undefined && !['true', 'false'].includes(fields.saveToMyFiles)) {
          throw new AttachmentError(400, 'invalid_saved_file_choice', 'Send saveToMyFiles as true or false.');
        }
        const saveToMyFiles = fields.saveToMyFiles === 'true';
        if (saveToMyFiles && !['artwork', 'mockup'].includes(purpose)) {
          throw new AttachmentError(400, 'saved_file_purpose_not_allowed', 'Only artwork and design mockups can be saved to My files.');
        }
        const key = req.headers['idempotency-key'];
        validateUploadKey(key);
        const requestHash = key !== undefined && crypto.createHash('sha256').update(JSON.stringify([
          file.sha256, file.originalFilename, file.declaredContentType ?? null, saveToMyFiles,
        ])).digest('hex');
        const pending = await timeRequestPhase('check', async () => {
          let detectedContentType = await validateUploadFromDisk(file, purpose);
          if (purpose === 'shop_photo') detectedContentType = await prepareShopPhoto(file);
          if (purpose === 'organization_logo') detectedContentType = await prepareOrganizationLogo(file);
          if (purpose === 'client_shop_chat_attachment') detectedContentType = await sanitizeChatUpload(file, detectedContentType);
          if (storageInitializing) {
            throw new AttachmentError(503, "storage_initializing", "MinIO file recovery is still finishing. Wait a moment, then try the file action again.");
          }
          const createdAt = now();
          const fileId = id("file");
          const datePath = createdAt.slice(0, 10).replaceAll("-", "/");
          const extension = path.extname(file.originalFilename).toLowerCase();
          const objectKey = `${purpose}/${datePath}/${fileId}${extension}`;
          const detected = await readArtworkMeasurements(file, detectedContentType, purpose);
          const record = createPendingFile({ fileId, objectKey, user, purpose, file, detectedContentType, detected, at: createdAt });
          if (purpose === 'shop_photo') record.shopPhotoReviewData = photoOwner.reviewData;
          if (purpose === 'client_shop_chat_attachment') {
            if (detectedContentType.startsWith('image/')) record.metadataSanitizedAt = createdAt;
            record.chatSafety = await scanChatMedia(file.tempPath, detectedContentType);
          }
          if (purpose === 'artwork') record.artworkCheck = await checkArtworkUpload(file, detectedContentType, createdAt);
          return record;
        });
        const { fileId, objectKey, createdAt, detectedContentType } = pending;
        const clerkSubject = (await verifiedClerkClaimsFor(req))?.claims?.sub || null;
        // Upload metadata touches only its own file row, upload key and (for
        // the colour/preview queues) rows keyed by that file. It serializes on
        // its owner's upload lock, not behind every domain mutation's
        // complete-store save. File positions are taken under the counter's
        // row lock. Uploads that append audit rows (My files, supplier invoice
        // scans), depend on preview access or check the shared quota keep the domain lock.
        const uploadLock = saveToMyFiles || purpose === 'supplier_invoice' || purpose === 'shop_photo' ? undefined : uploadMetadataLock(pending.ownerId);
        const uploadTransaction = (work) => timeRequestPhase('meta', () => database.transaction(async () => {
          // Domain-locked uploads also take the owner's upload lock (always in
          // this order), so one idempotency key is never checked concurrently.
          if (!uploadLock) await database.query('SELECT pg_advisory_xact_lock(hashtext($1))', [uploadMetadataLock(pending.ownerId)]);
          const latestStore = await loadUploadMetadataStore(database, clerkSubject, { ...clientContext, purpose });
          const latestUser = requestActor(req, latestStore, (await authenticateRequest(req, latestStore)).user, eventRole);
          if (purpose === 'shop_photo') {
            const owner = await setupOwner(database, req, latestStore, latestUser);
            if (owner.id !== pending.ownerId || owner.reviewData !== photoOwner.reviewData
              || owner.actorUserId !== photoOwner.actorUserId) throw new AttachmentError(403, 'forbidden', 'Shop changed.');
          }
          if (purpose === 'organization_logo' && latestUser && !partnerFor(latestStore, latestUser.id)) {
            throw new AttachmentError(403, 'organization_partner_required', 'Only a partner officer can upload a logo.');
          }
          return work(latestStore, latestUser);
        }, uploadLock && { lockKey: uploadLock }));
        const projectUpload = record => ({ file: publicFile(record, ['artwork', 'mockup'].includes(purpose) ? user : null, store.settings) });

        // Listing photos and shop images always get small copies (catalogue tiles,
        // galleries and logos read them); the backfill covers older uploads.
        const makePhotoVariants = isPhotoVariantEligible({ purpose, detectedContentType });
        const replay = await uploadTransaction(async (latestStore, latestUser) => {
          if (!latestUser) {
            throw new AttachmentError(401, "unauthorized", "Your sign-in expired. Sign in and upload the file again.");
          }
          authorizeFileUpload(latestUser, purpose);
          if (latestUser.id !== pending.ownerId) {
            throw new AttachmentError(401, "unauthorized", "Your sign-in expired. Sign in and upload the file again.");
          }
          pending.createdByUserId = actorUserId(latestUser);
          const keyHash = key === undefined ? null : crypto.createHash('sha256')
            .update(JSON.stringify([key, latestUser.actorPinStaffId ?? null])).digest('hex');
          if (keyHash) {
            const prior = await readUploadReplay(database, pending.ownerId, pending.createdByUserId, purpose, keyHash);
            if (purpose === 'shop_photo' && prior && prior.file.shopPhotoReviewData !== photoOwner.reviewData)
              throw new AttachmentError(409, 'idempotency_file_unavailable', 'Use a new upload key.');
            if (prior && prior.requestHash !== requestHash) {
              throw new AttachmentError(409, 'idempotency_key_conflict', 'Use a new Idempotency-Key for a different upload.');
            }
            if (prior?.file.state === 'ready') return prior.file;
            if (prior?.file.state === 'pending_upload') {
              res.setHeader('Retry-After', '1');
              throw new AttachmentError(409, 'upload_in_progress', 'This upload is finishing. Retry with the same key.');
            }
            if (prior && (prior.file.state !== 'deleted' || prior.file.readyAt)) {
              throw new AttachmentError(409, 'idempotency_file_unavailable', 'This upload was removed. Use a new key to upload again.');
            }
          }
          latestStore.files.push(pending);
          if (saveToMyFiles) {
            latestStore.savedFilesPage = { ownerId: latestUser.id, usedBytes: await savedUploadBytes(database, latestUser.id) };
            setFileSaved(latestStore, latestUser, fileId, true, createdAt, { pendingUpload: true });
            audit(latestStore, { actor: latestUser, action: 'file.saved', entityType: 'file', entityId: fileId });
          }
          await insertPendingUpload(database, pending);
          if (keyHash) await recordUploadKey(database, pending, keyHash, requestHash);
          if (saveToMyFiles) await appendUploadAudit(database, latestStore);
          return null;
        });
        if (replay) return send(res, 200, projectUpload(replay));

        // The upload is accepted: start reading a document's pages now, from
        // the bytes already on this disk, while storage and metadata finish.
        // It holds no database connection and fills only worker memory.
        await expressMeasurePrewarm.start(store.settings, pending, file.tempPath);

        try {
          await timeRequestPhase('store', () => objectStorage.putObject({
            key: objectKey,
            body: fs.createReadStream(file.tempPath),
            sha256: file.sha256,
            contentType: detectedContentType,
            size: file.size,
            privateFinancial: purpose === "shop_photo" || purpose.startsWith("cash_") || ["refund_qr", "refund_receipt", "refund_evidence", "supplier_invoice", "acknowledgement_signature", RIDER_PAYOUT_QR_PURPOSE].includes(purpose),
          }));
          let photoVariants = null;
          if (makePhotoVariants) {
            try {
              photoVariants = await timeRequestPhase('variants', () =>
                uploadPhotoVariants({ objectKey, input: file.tempPath, storage: objectStorage, now }));
            } catch (variantError) {
              const reason = String(variantError?.code || variantError?.name || 'photo_variants_failed')
                .replace(/[^a-zA-Z0-9_]/g, '_').slice(0, 64);
              console.warn(JSON.stringify({ event: 'photo_variants_failed', fileId, purpose, reason }));
            }
          }
          const ready = await uploadTransaction(async (latestStore, latestUser) => {
            const latestFile = await readFileRecord(database, fileId);
            if (!latestUser || latestUser.id !== pending.ownerId || !latestFile) {
              throw new AttachmentError(
                401,
                "unauthorized",
                "Your sign-in expired while the file was uploading. Sign in and upload the file again.",
              );
            }
            authorizeFileUpload(latestUser, purpose);
            const previous = purpose === 'supplier_invoice' ? { ...latestFile } : null;
            markFileReady(latestFile, now());
            if (photoVariants) latestFile.photoVariants = photoVariants;
            const colour = queueColourRequest(latestFile, sourceColourRequest(latestStore.settings), now());
            await finishPendingUpload(database, latestFile);
            if (isPreviewDocument(latestFile)) {
              await database.query('INSERT INTO artwork_preview_queue(file_id, queued_at) VALUES ($1,$2)', [fileId, latestFile.readyAt]);
            }
            if (previous) {
              latestStore.files.push(latestFile);
              audit(latestStore, { actor: latestUser, action: 'supplier_invoice.scan_uploaded', entityType: 'file', entityId: fileId,
                detail: { fileId, supplierId: latestUser.id, contentType: latestFile.detectedContentType, size: latestFile.size } });
              await appendUploadAudit(database, latestStore, previous);
            }
            if (colour) database.afterCommit(() => { void drainColourAnalyses().catch(() => console.warn("colour worker failed")); });
            return latestFile;
          });
          // A fileId is the readiness signal and is returned only after PutObject and ready metadata both persist.
          send(res, 201, projectUpload(ready));
          if (isPreviewDocument(ready)) scheduleArtworkPreviewDrain(300);
          return;
        } catch (error) {
          await compensatePendingFile(fileId, objectKey);
          throw error;
        }
      } finally {
        await fs.promises.unlink(file.tempPath).catch(() => {});
      }
    }

    const scopedExpressArtwork = req.method === 'GET' && EXPRESS_SHOP_ARTWORK_ROUTE.exec(pathname);
    if (scopedExpressArtwork) {
      const [, orderId, fileId, action] = scopedExpressArtwork;
      const initialArtwork = findFile(store, fileId);
      if (initialArtwork?.state === 'pending_upload' && initialArtwork.expressRendering) {
        // Authorize caller before triggering Stage-2 materialization.
        const order = store.orders.find(row => row.id === orderId);
        if (user?.role !== 'supplier' || order?.supplierId !== user.id || !supplierCanWork(store, user.id)
          || !expressScopedArtworkReads(order).some(read => read.fileId === fileId)
          || !canReadOrderArtwork(user, store, order, fileId, 'artwork', initialArtwork)) {
          throw new AttachmentError(403, 'forbidden', 'This artwork is unavailable on this Express order.');
        }
        authorizeFileRead(user, store, initialArtwork);
        await expressPdfMaterializer.ensureReady(fileId);
        store = hotRead ? await loadHotReadStore(database, notificationClaims?.claims?.sub || null, pathname) : await loadStore(database);
      }
      const { file } = scopedShopArtwork(store, user, orderId, fileId);
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      if (storageInitializing) throw new AttachmentError(503, 'storage_initializing', 'File storage is still initializing. Retry shortly.');
      const maxTtlSeconds = EXPRESS_ARTWORK_REDIRECT_TTL_SECONDS;
      const reload = hotRead
        ? () => loadHotReadStore(database, notificationClaims?.claims?.sub || null, pathname)
        : () => loadStore(database);
      const authorize = async current => {
        const actor = requestActor(req, current, (await authenticateRequest(req, current)).user, eventRole);
        return { ...scopedShopArtwork(current, actor, orderId, fileId), actor };
      };
      let signed;
      if (action === 'preview') {
        const selected = url.searchParams.get('page');
        const page = selected === null ? 1 : /^[1-9]\d{0,2}$/.test(selected) ? Number(selected) : NaN;
        signed = await artworkPreviews.resolve(fileId, { authorize, loadRead: reload, page, maxTtlSeconds });
      } else {
        const stat = await objectStorage.statObject(file.objectKey);
        if (stat.size !== file.size) throw new AttachmentError(409, 'storage_object_mismatch', 'The stored object size does not match its file record.');
        await enqueueMutation(async () => {
          const latest = await load();
          const allowed = await authorize(latest);
          await recordArtworkDownloadAuthorization(req, latest, allowed.actor, allowed.file, [orderId]);
        });
        signed = await objectStorage.presignGet(file.objectKey, { maxTtlSeconds, privateFinancial: true });
      }
      await authorize(await reload());
      res.setHeader('Location', signed.url);
      return send(res, 307, {});
    }

    if ((req.method === 'GET' && /^\/files\/[^/]+\/preview-url$/.test(pathname))
        || (req.method === 'POST' && /^\/files\/[^/]+\/(preview|preview-failure)$/.test(pathname))) {
      const fileId = pathname.split('/')[2];
      const pageSelected = url.searchParams.has('page');
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      try {
        const maybePending = findFile(store, fileId);
        if (maybePending?.state === 'pending_upload' && maybePending.expressRendering && user
            && (maybePending.ownerId === user.id || ['ops_admin', 'super_admin'].includes(user.role))) {
          await expressPdfMaterializer.ensureReady(fileId);
          store = hotRead ? await readHotStore() : await loadStore(database);
        }
        const authorize = async (current, file) => {
          const actor = requestActor(req, current, (await authenticateRequest(req, current)).user, eventRole);
          await authorizeDirectFileRead(database, actor, current, file);
          if (pageSelected && file.expressRendering && !['client','supplier','ops_admin','super_admin'].includes(actor.role)) {
            throw new AttachmentError(403, 'forbidden', 'This page preview is private to the print parties.');
          }
        };
        await authorize(store, findFile(store, fileId));
        if (pathname.endsWith('/preview-failure')) {
          const body = await readBody(req);
          if (!['image_load_failed', 'download_failed'].includes(body.reason)) {
            throw new AttachmentError(400, 'invalid_preview_failure', 'Choose a supported preview failure reason.');
          }
          logPreviewFailure(fileId, 'client_read', { code: body.reason });
          return send(res, 200, { ok: true });
        }
        if (storageInitializing) throw new AttachmentError(503, 'storage_initializing', 'File storage is still initializing. Retry shortly.');
        const page = url.searchParams.has('page') ? (/^[1-9]\d{0,2}$/.test(url.searchParams.get('page')) ? Number(url.searchParams.get('page')) : NaN) : 1;
        const maxTtlSeconds = shortExpressArtworkUrl(store, user, findFile(store, fileId)) ? EXPRESS_ARTWORK_REDIRECT_TTL_SECONDS : undefined;
        const preview = await artworkPreviews.resolve(fileId, { authorize, page, maxTtlSeconds, retry: req.method === 'POST',
          loadRead: hotRead ? readHotStore : () => loadStore(database) });
        return send(res, 200, preview);
      } catch (error) { logPreviewFailure(fileId, 'route', error); throw error; }
    }

    if (req.method === "GET" && /^\/files\/[^/]+$/.test(pathname)) {
      const fileId = pathname.split("/")[2];
      let file = findFile(store, fileId);
      if (file?.state === 'pending_upload' && file.expressRendering && user
          && (file.ownerId === user.id || ['ops_admin', 'super_admin'].includes(user.role))) {
        await expressPdfMaterializer.ensureReady(fileId);
        store = hotRead ? await readHotStore() : await loadStore(database);
        file = findFile(store, fileId);
      }
      if (file?.references?.some(ref => ['preview_product', 'quote_request'].includes(ref.type))) {
        res.setHeader('Cache-Control', 'private, no-store');
      }
      file = await authorizeDirectFileRead(database, user, store, file);
      if ((file.purpose.startsWith("refund_") || file.purpose.startsWith("cash_")) || ["supplier_invoice", "approval_signature", "approval_sample_photo", "acknowledgement_signature", RIDER_PAYOUT_QR_PURPOSE].includes(file.purpose)
          || (file.purpose === 'payout_receipt' && file.references.some(ref => ref.type === 'rider_payout'))) res.setHeader("Cache-Control", "private, no-store, max-age=0");
      return send(res, 200, { file: publicFile(file, user, store.settings) });
    }

    if (req.method === "GET" && /^\/files\/[^/]+\/(download-url|content)$/.test(pathname)) {
      const serveContent = pathname.endsWith("/content");
      if (serveContent) res.setHeader("Cache-Control", "private, no-store, max-age=0");
      const fileId = pathname.split("/")[2];
      let file = findFile(store, fileId);
      if (file?.state === 'pending_upload' && file.expressRendering && user
          && (file.ownerId === user.id || ['ops_admin', 'super_admin'].includes(user.role))) {
        await expressPdfMaterializer.ensureReady(fileId);
        store = hotRead ? await readHotStore() : await loadStore(database);
        file = findFile(store, fileId);
      }
      if (file?.references?.some(ref => ['preview_product', 'quote_request'].includes(ref.type))) {
        res.setHeader('Cache-Control', 'private, no-store');
      }
      file = await authorizeDirectFileRead(database, user, store, file);
      if (file.purpose === 'organization_logo') res.setHeader('Cache-Control', 'private, no-store');
      if (serveContent && !["payment_proof", "payout_receipt", "refund_receipt"].includes(file.purpose)) {
        throw new AttachmentError(400, "file_content_not_supported", "Only payment proofs and payout or refund receipts can be read through this route.");
      }
      // Refused readers must get the same response regardless of storage readiness.
      if (storageInitializing) {
        throw new AttachmentError(503, "storage_initializing", "MinIO file recovery is still finishing. Wait a moment, then try the file action again.");
      }
      const stat = await objectStorage.statObject(file.objectKey);
      if (stat.size !== file.size) {
        throw new AttachmentError(
          409,
          "storage_object_mismatch",
          "The stored object size does not match its file record. Upload the file again before using it.",
        );
      }
      if (serveContent) {
        const stream = await objectStorage.getObject(file.objectKey);
        if (res.destroyed) {
          stream.destroy();
          return;
        }
        res.writeHead(200, {
          "Content-Type": file.detectedContentType || "application/octet-stream",
          "Content-Length": String(file.size),
          "X-Content-Type-Options": "nosniff",
          ...(res.gridgoCorsHeaders || {}),
        });
        stream.once("error", () => res.destroy());
        res.once("close", () => stream.destroy());
        stream.pipe(res);
        return;
      }
      const privateFinancial = (file.purpose.startsWith("refund_") || file.purpose.startsWith("cash_")) || ["supplier_invoice", "approval_signature", "approval_sample_photo", "acknowledgement_signature", RIDER_PAYOUT_QR_PURPOSE].includes(file.purpose)
        || (file.purpose === 'payout_receipt' && file.references.some(ref => ref.type === 'rider_payout'));
      if (privateFinancial) res.setHeader("Cache-Control", "private, no-store, max-age=0");
      const short = shortExpressArtworkUrl(store, user, file);
      const signed = await objectStorage.presignGet(file.objectKey, short
        ? { privateFinancial: true, maxTtlSeconds: EXPRESS_ARTWORK_REDIRECT_TTL_SECONDS } : { privateFinancial });
      if (['artwork', 'mockup'].includes(file.purpose)) {
        res.setHeader('Cache-Control', 'private, no-store');
        await enqueueMutation(async () => {
          const latest = await load();
          const latestUser = requestActor(req, latest, (await authenticateRequest(req, latest)).user, eventRole);
          const latestFile = findFile(latest, file.fileId);
          await authorizeDirectFileRead(database, latestUser, latest, latestFile);
          const orderIds = [...new Set((latestFile.references || []).filter(ref => ref.type === 'order').map(ref => ref.id))];
          await recordArtworkDownloadAuthorization(req, latest, latestUser, latestFile, orderIds);
        });
      }
      return send(res, 200, { fileId: file.fileId, ...signed });
    }

    if (req.method === "POST" && /^\/files\/[^/]+\/attach$/.test(pathname)) {
      const fileId = pathname.split("/")[2];
      const body = await readBody(req);
      const file = findFile(store, fileId);
      authorizeFileAttachOwner(user, file);
      const target = resolveFileTarget(store, file.purpose, body, user);
      authorizeFileAttach(user, file, target, store);
      if (target.type === "order" && file.purpose !== "supplier_invoice") assertRefundWorkAllowed(store, target.record);
      const stat = await objectStorage.statObject(file.objectKey);
      if (stat.size !== file.size) {
        throw new AttachmentError(
          409,
          "storage_object_mismatch",
          "The stored object size does not match its file record. Upload the file again before attaching it.",
        );
      }
      return await enqueueMutation(async () => {
        const appUpdate = await custodyAppUpdateRequired(req, pathname);
        if (appUpdate) return send(res, 426, appUpdate);
        const latestStore = await load();
        const latestUser = requestActor(req, latestStore, (await authenticateRequest(req, latestStore)).user, eventRole);
        if (!latestUser) {
          throw new AttachmentError(401, "unauthorized", "Your sign-in expired. Sign in and attach the file again.");
        }
        const latestFile = findFile(latestStore, fileId);
        authorizeFileAttachOwner(latestUser, latestFile);
        const latestTarget = resolveFileTarget(latestStore, latestFile.purpose, body, latestUser);
        authorizeFileAttach(latestUser, latestFile, latestTarget, latestStore);
        if (latestTarget.type === "order" && latestFile.purpose !== "supplier_invoice") assertRefundWorkAllowed(latestStore, latestTarget.record);
        if (latestFile.purpose === 'artwork' && latestTarget.type === 'order') {
          await recordArtworkConsent(database, latestUser, latestTarget.record, body);
        }
        if (latestTarget.type === "supplier_catalog_item") {
          const priorReviewStatus = latestTarget.record.reviewStatus;
          const attached = attachCatalogItemPhoto(latestStore, latestFile, latestTarget, { at: now() });
          if (priorReviewStatus !== "pending") catalogReviewNotice(latestStore, attached.item, { id, now }, "catalog_review_pending");
          await save(latestStore);
          const item = privateCatalogItem(latestStore, attached.item);
          await decorateCatalogPhotoUrls(latestStore, { item }, { publicRead: false });
          return send(res, 200, { file: publicFile(latestFile), item });
        }
        if (latestTarget.type === "supplier_shop_media") {
          const attached = attachSupplierShopImage(latestStore, latestFile, latestTarget, { at: now() });
          await save(latestStore);
          return send(res, 200, {
            file: publicFile(latestFile),
            profile: attached.profile,
            media: attached.media,
          });
        }
        if (latestTarget.type === "rider_document") {
          const attachedAt = now();
          const attached = attachRiderDocument(latestStore, latestFile, latestTarget, {
            documentId: id("rdoc"),
            at: attachedAt,
          });
          resubmitRejectedRider(latestStore, latestUser, attached.document, { at: attachedAt, id });
          audit(latestStore, { actor: latestUser, action: 'rider.document_attached', entityType: 'rider_document',
            entityId: attached.document.id, detail: { kind: attached.document.kind } });
          queueInvalidate(latestStore, { resource: 'approvals', id: attached.approvalCase?.id });
          await save(latestStore);
          return send(res, 200, {
            file: publicFile(latestFile),
            riderDocument: {
              id: attached.document.id,
              kind: attached.document.kind,
              fileId: attached.document.fileId,
              expiresOn: attached.document.expiresOn ?? null,
              description: attached.document.description ?? null,
              reuploadReason: attached.document.reuploadReason ?? null,
              uploadedAt: attached.document.uploadedAt,
            },
            approvalCase: approvalCaseSummary(attached.approvalCase),
          });
        }
        attachFileReference(latestFile, latestTarget, latestStore);
        const attachedAt = now();
        if (latestFile.purpose === 'supplier_invoice') {
          audit(latestStore, { actor: latestUser, action: 'supplier_invoice.scan_attached', entityType: 'supplier_invoice',
            entityId: latestTarget.record.id, orderId: latestTarget.record.id, detail: { fileId, supplierId: latestUser.id } });
        }
        latestTarget.record.updatedAt = attachedAt;
        if (latestTarget.type === "order") {
          if (latestFile.purpose === "artwork") latestTarget.record.artworkName = latestFile.originalFilename;
          if (latestFile.purpose === "fulfilment_proof") {
            latestTarget.record.timeline.push({
              at: attachedAt,
              state: latestTarget.record.state,
              by: actorUserId(latestUser),
              note: `Proof of Fulfilment attached for ${latestTarget.milestoneCode}`,
              fileId: latestFile.fileId,
              milestoneCode: latestTarget.milestoneCode,
            });
          }
          if (latestFile.purpose === "packing_photo") {
            const order = latestTarget.record;
            latestStore.notifications.push({
              id: id("ntf"), userId: order.clientId, appRole: "client",
              type: "order_packed", orderId: order.id, occurrenceKey: `packing:${latestFile.fileId}`,
              title: "Your order is packed",
              body: riderPackingFlow(order) ? "Your order was checked and packed in front of the rider. Open the order to see the packing photo." : "Your order is packed and waiting for the rider. Open the order to see the packing photo.",
              read: false, at: attachedAt,
            });
            if (riderPackingFlow(order)) {
              const evidence = { at: attachedAt, by: actorUserId(latestUser), fileId: latestFile.fileId, inspectionId: order.pickupChecklist.inspectionId };
              (order.shopHandover ||= {}).packingPhotos ||= [];
              order.shopHandover.packingPhotos.push(evidence);
              audit(latestStore, { actor: latestUser, action: 'order.rider_packing_photo', entityType: 'order', entityId: order.id,
                orderId: order.id, detail: evidence });
            }
            notifyAdmins(latestStore, "order_packing_photo_received", "Packing photo received", order,
              `packing:${latestFile.fileId}`, { createId: id, at: attachedAt });
          }
          queueOrderInvalidate(latestStore, latestTarget.record, ["orders", "jobs"]);
          await save(latestStore);
          // A retained invoice obligation grants paperwork access, not access to
          // the replacement shop's order, artwork or customer details.
          if (latestFile.purpose === 'supplier_invoice' && latestTarget.record.supplierId !== latestUser.id) {
            return send(res, 200, { file: publicFile(latestFile, latestUser) });
          }
          return send(res, 200, { file: publicFile(latestFile, latestUser), order: await publicOrder(latestTarget.record, latestUser, latestStore) });
        }
        if (latestTarget.type === "user") {
          await save(latestStore);
          return send(res, 200, {
            file: publicFile(latestFile),
            ...verificationUserResponse(latestStore, latestTarget.record),
          });
        }
        await save(latestStore);
        return send(res, 200, { file: publicFile(latestFile), supplierService: summarizeService(latestTarget.record, latestStore) });
      });
    }

    if (req.method === "GET" && pathname === "/admin/files/retention") {
      if (user.role !== "super_admin") return send(res, 403, { error: "forbidden" });
      return send(res, 200, await fileRetention.run({ dryRun: true, readStore: store }));
    }

    if (req.method === "DELETE" && /^\/(?:files|me\/files)\/[^/]+$/.test(pathname)) {
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      const body = await readBody(req);
      const libraryRoute = pathname.startsWith('/me/files/');
      const fileId = pathname.split('/')[libraryRoute ? 3 : 2];
      if (libraryRoute) ownLibraryFile(store, user, fileId, { savedOnly: true });
      const deleted = await fileRetention.deleteEarly(fileId, async (latestStore) => {
        const latestUser = requestActor(req, latestStore, (await authenticateRequest(req, latestStore)).user, eventRole);
        if (latestUser && accountHoldDenial(latestUser)) throw new AttachmentError(403, "forbidden");
        if (libraryRoute) ownLibraryFile(latestStore, latestUser, fileId, { savedOnly: true });
        return latestUser;
      }, body?.reason);
      const visible = await fileWithVisibleQuoteReferences(database, user, deleted);
      return send(res, 200, { file: publicFile(visible, user), ...(libraryRoute ? { usage: savedFilesUsage(await load(), user) } : {}) });
    }

    if (pathname.startsWith('/web-push/')) {
      const result = await routeWebPush({ database, store, user, role: eventRole, method: req.method, pathname,
        body: req.method === 'POST' ? await readBody(req) : null,
        userAgent: req.headers['user-agent'], delivery: webPushDelivery });
      return send(res, result.status, result.body);
    }

    // ---- push device registrations ----
    //
    // Ownership is established exactly as it is for /notifications: the bearer
    // token names the caller, and a caller only ever sees or edits records
    // whose userId is their own. There is no second rule and no ops override —
    // nothing on the platform needs to read another person's device tokens.
    //
    // Registering an already-unclaimed token here claims it for the caller: one
    // row, now owned. Unclaimed rows never appear in `GET /devices` — they
    // belong to nobody, so they are nobody's to list.
    if (req.method === "GET" && pathname === "/devices") {
      return send(res, 200, { devices: deviceTokensFor(store, user.id).map(publicDevice) });
    }

    if (req.method === "POST" && pathname === "/devices") {
      const body = await readBody(req);
      const token = normalizeDeviceToken(body.token);
      if (!token) {
        return send(res, 400, {
          error: "device_token_required",
          message: "Send the FCM registration token this device received from Firebase.",
        });
      }
      if (token.length > 4096) {
        return send(res, 400, {
          error: "device_token_too_long",
          message: "An FCM registration token is far shorter than this. Send the token Firebase issued, unmodified.",
        });
      }
      const platform = String(body.platform || "").trim();
      if (!DEVICE_PLATFORMS.includes(platform)) {
        return send(res, 400, {
          error: "invalid_device_platform",
          message: "Choose android, ios, or web for this device registration.",
          allowed: DEVICE_PLATFORMS,
        });
      }
      const appRole = body.appRole || null;
      if (appRole && (!EVENT_ROLES.includes(appRole) || !(appRole === 'supplier' ? hasSupplierAppAccess(store, user.id) : hasRole(store,user.id,appRole)))) return send(res,403,{error:'forbidden'});
      const tokenProvider = body.tokenProvider || "fcm";
      if (!['fcm','apns'].includes(tokenProvider) || (tokenProvider === 'apns' && platform !== 'ios')) return send(res,400,{error:'invalid_token_provider'});
      // Absent means a build that predates the field: an APK install.
      const installChannel = body.installChannel ?? null;
      if (installChannel !== null && !INSTALL_CHANNELS.includes(installChannel)) {
        return send(res, 400, { error: "invalid_install_channel", allowed: INSTALL_CHANNELS });
      }
      // The installed store build (versionCode / CFBundleVersion); absent on builds that predate it.
      const build = parseBuildNumber(body.buildNumber);
      if (!build.ok) return send(res, 400, { error: "invalid_build_number" });
      const { capabilities = [] } = body;
      if (!validDeviceCapabilities(capabilities)) return send(res, 400, { error: "invalid_device_capabilities" });
      const { device, created, reassignedFrom } = registerDeviceToken(store, {
        capabilities,
        userId: user.id,
        token,
        platform,
        appRole, tokenProvider, installChannel, buildNumber: build.value,
        at: now(),
      });
      await save(store);
      return send(res, created ? 201 : 200, {
        device: publicDevice(device),
        created,
        // A shared handset or a re-login moves the token; the response says so
        // rather than leaving the app to guess whether it now owns the phone.
        reassigned: reassignedFrom !== null,
      });
    }

    if (req.method === "POST" && pathname === "/devices/unregister") {
      const body = await readBody(req);
      const token = normalizeDeviceToken(body.token);
      if (!token) {
        return send(res, 400, {
          error: "device_token_required",
          message: "Send the FCM registration token this device is registered with.",
        });
      }
      const { removed } = unregisterDeviceToken(store, { userId: user.id, token });
      if (!removed) {
        return send(res, 404, {
          error: "device_token_not_found",
          message: "This device token is not registered to your account. Nothing was changed.",
        });
      }
      await save(store);
      return send(res, 200, { id: removed.id, unregistered: true });
    }

    // ---- notifications ----
    if (req.method === "GET" && pathname === "/notifications/stream") {
      const streamShopId = user.shopId || (user.role === 'supplier' ? selectedShop(store, auth.user, req.headers['x-gridgo-shop-id'])?.shopId : null);
      const lastEventId = String(req.headers["last-event-id"] || "").trim();
      let resumeIndex = -1;
      if (lastEventId) {
        resumeIndex = store.notifications.findIndex((notification) => notification.id === lastEventId);
        if (resumeIndex === -1) {
          return send(res, 409, { error: "notification_resume_unavailable" });
        }
        if (store.notifications[resumeIndex].userId !== user.id) {
          return send(res, 403, { error: "forbidden" });
        }
      }

      res.writeHead(200, {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
        ...(res.gridgoCorsHeaders || {}),
      });
      res.flushHeaders();
      res.write("retry: 5000\n\n");

      const sharedSessionHash = req.gridgoVerifiedClaims?.claims?.sid ? crypto.createHash('sha256').update(req.gridgoVerifiedClaims.claims.sid).digest('hex') : null;
      const workerSessionLocked = current => sharedSessionHash && (current.shopWorkerSessions || []).some(s=>s.userId===user.id && s.sessionHash===sharedSessionHash && s.expiresAt);
      const writeNotification = (notification, committedStore = store) => {
        if (workerSessionLocked(committedStore)) { res.end(); return; }
        if (notification.push === false || !notificationVisible(committedStore, notification, user.id, eventRole, { shopId: streamShopId })) return;
        res.write(formatNotificationEvent(notification, orderFromNotification(committedStore, notification)));
      };
      const unsubscribe = notificationEvents.subscribe(user.id, writeNotification);
      const unsubscribeInvalidate = notificationEvents.subscribeInvalidate(user.id, (payload, committedStore = store) => {
        if (workerSessionLocked(committedStore)) {res.end();return;}
        const requiredRole = eventRole || (payload.resource === 'files' ? user.role : undefined);
        if (!invalidateFrameVisible(payload.resource, requiredRole)) return;
        if (testOperations && !reviewSubject(committedStore, payload)) return;
        if (payload.shopId && !shopFrameVisible(committedStore, user.id, payload.shopId, { actorRole: user.role, eventRole, streamShopId })) return;
        if (streamShopId && payload.resource === 'identity') {
          const current = shopMembershipsFor(committedStore, user.id).find(m => m.shopId === streamShopId);
          if (!current || current.status !== 'active') {
            res.write('event: access_revoked\ndata: {"error":"shop_access_removed"}\n\n');
            res.end(); return;
          }
        }
        if (requiredRole && !(requiredRole === 'supplier' ? hasSupplierAppAccess(committedStore, user.id) : hasRole(committedStore,user.id,requiredRole)) && payload.resource !== 'identity') return;
        if (payload.resource === 'calls' && !['delivery', 'pickup'].some(pair => callParty(
          { id: user.id, role: eventRole || user.role }, (committedStore.orders || []).find(o => o.id === payload.id), committedStore, pair))) return;
        if (payload.resource === 'location' && payload.id && !canAccessOrder(committedStore,user.id,(committedStore.orders || []).find(o=>o.id===payload.id),{role:eventRole,location:true})) return;
        res.write(formatInvalidateEvent(payload));
      });
      for (let index = resumeIndex + 1; index < store.notifications.length; index += 1) {
        const notification = store.notifications[index];
        if (notification.userId === user.id && notification.deletedAt == null) {
          writeNotification(notification);
        }
      }

      // The bearer was verified when this stream opened. Clerk session tokens
      // live about a minute, so ending the stream at token expiry made every
      // dashboard and handset reconnect once a minute, and anything committed
      // in that gap arrived late. Membership, role, and order access are
      // re-checked against the committed store on every frame instead, and the
      // stream is bounded by NOTIFICATION_STREAM_MAX_MS so a revoked session
      // still has to present a fresh token to reconnect.
      const openedAt = Date.now();
      const heartbeat = setInterval(async () => {
        if (streamShopId) {
          try {
            const locked=await database.query('SELECT 1 FROM shop_worker_sessions WHERE user_id=$1 AND session_hash=$2 AND expires_at IS NOT NULL LIMIT 1',[user.id,sharedSessionHash]);
            if(locked.rowCount){res.end();return;}
            const current = await database.query(`SELECT status FROM shop_memberships WHERE shop_id=$1 AND user_id=$2
              UNION ALL SELECT 'active' WHERE $1=$2
                AND NOT EXISTS (SELECT 1 FROM shop_memberships WHERE shop_id=$1 AND user_id=$2)
                AND EXISTS (SELECT 1 FROM user_role_memberships WHERE user_id=$2 AND role='supplier')`, [streamShopId, user.id]);
            if (current.rows[0]?.status !== 'active') {
              res.write('event: access_revoked\ndata: {"error":"shop_access_removed"}\n\n'); res.end(); return;
            }
          } catch { res.end(); return; }
        }
        if (Date.now() - openedAt >= NOTIFICATION_STREAM_MAX_MS) { res.end(); return; }
        res.write(`: heartbeat ${now()}\n\n`);
      }, streamShopId ? Math.min(NOTIFICATION_HEARTBEAT_MS, 25_000) : NOTIFICATION_HEARTBEAT_MS);
      heartbeat.unref();
      let closed = false;
      const cleanup = () => {
        if (closed) return;
        closed = true;
        clearInterval(heartbeat);
        unsubscribe();
        unsubscribeInvalidate();
      };
      req.once("aborted", cleanup);
      res.once("close", cleanup);
      return;
    }

    if (req.method === "GET" && pathname === "/notifications") {
      return send(res, 200, listInbox(store, user.id, { limit: url.searchParams.get("limit"), role:eventRole, shopId: user.shopId }));
    }

    if (req.method === "PATCH" && pathname === "/notifications/read-all") {
      const body = await readBody(req);
      if (typeof body.snapshot !== "string" || !body.snapshot) {
        return send(res, 400, { error: "notification_snapshot_required" });
      }
      const snapshotIndex = store.notifications.findIndex((notification) => notification.id === body.snapshot);
      if (snapshotIndex === -1) return send(res, 404, { error: "notification_not_found" });
      if (store.notifications[snapshotIndex].userId !== user.id) {
        return send(res, 403, { error: "forbidden" });
      }
      let updatedCount = 0;
      for (let index = 0; index <= snapshotIndex; index += 1) {
        const notification = store.notifications[index];
        if (!notificationVisible(store,notification,user.id,eventRole, { shopId: user.shopId }) || notification.read) continue;
        notification.read = true;
        updatedCount += 1;
      }
      if (updatedCount) await save(store);
      return send(res, 200, { updatedCount });
    }

    if (req.method === "PATCH" && /^\/notifications\/[^/]+$/.test(pathname)) {
      const notificationId = pathname.split("/")[2];
      const notification = store.notifications.find((candidate) => candidate.id === notificationId);
      if (!notification) return send(res, 404, { error: "notification_not_found" });
      if (notification.userId !== user.id) return send(res, 403, { error: "forbidden" });
      if (!notificationVisible(store, { ...notification, deletedAt: null }, user.id, eventRole, { shopId: user.shopId })) {
        return send(res, 403, { error: "forbidden" });
      }
      if (notification.deletedAt != null) return send(res, 404, { error: "notification_not_found" });
      const body = await readBody(req);
      if (typeof body.read !== "boolean") {
        return send(res, 400, { error: "notification_read_required" });
      }
      notification.read = body.read;
      await save(store);
      return send(res, 200, { notification: publicNotification(notification, orderFromNotification(store, notification)) });
    }

    if (req.method === "DELETE" && /^\/notifications\/[^/]+$/.test(pathname)) {
      const notificationId = pathname.split("/")[2];
      const notification = store.notifications.find((candidate) => candidate.id === notificationId);
      if (!notification) return send(res, 404, { error: "notification_not_found" });
      if (notification.userId !== user.id) return send(res, 403, { error: "forbidden" });
      if (!notificationVisible(store, { ...notification, deletedAt: null }, user.id, eventRole, { shopId: user.shopId })) {
        return send(res, 403, { error: "forbidden" });
      }
      if (notification.deletedAt == null) {
        notification.deletedAt = now();
        await save(store);
      }
      return send(res, 200, { id: notification.id, deletedAt: notification.deletedAt });
    }

    // ---- platform announcements ----
    //
    // One general message to a whole audience. `everyone` is the app-update
    // channel: it writes a notification for every account (which pushes to
    // their claimed devices through the outbox) *and* pushes to every unclaimed
    // handset, which is the only way to reach an install that never signed in.
    //
    // An announcement is deliberately not a way to say something personal to a
    // crowd. Nothing order-, money- or person-specific belongs in one, because
    // for `everyone` the same words land on handsets nobody has signed in on.
    if (req.method === "POST" && pathname === "/announcements") {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const body = await readBody(req);
      const audience = String(body.audience || "").trim();
      if (!ANNOUNCEMENT_AUDIENCES.has(audience)) {
        return send(res, 400, {
          error: "invalid_announcement_audience",
          message: "Choose everyone, clients, suppliers, riders, or ops for this announcement.",
          allowed: [...ANNOUNCEMENT_AUDIENCES.keys()],
        });
      }
      const title = String(body.title || "").trim();
      const text = String(body.body || "").trim();
      if (!title || title.length > ANNOUNCEMENT_TITLE_MAX) {
        return send(res, 400, {
          error: "invalid_announcement_title",
          message: `Enter an announcement title of 1 to ${ANNOUNCEMENT_TITLE_MAX} characters.`,
        });
      }
      if (!text || text.length > ANNOUNCEMENT_BODY_MAX) {
        return send(res, 400, {
          error: "invalid_announcement_body",
          message: `Enter announcement text of 1 to ${ANNOUNCEMENT_BODY_MAX} characters.`,
        });
      }
      const image = normalizeAnnouncementImageUrl(body.imageUrl);
      if (image.error) {
        return send(res, 400, {
          error: "invalid_announcement_image",
          message: "Attach a JPEG, PNG or WebP, or paste an http(s) picture link. Nothing was sent.",
        });
      }
      const imageUrl = image.imageUrl;

      const { announcement, unclaimed } = appendAnnouncement(store, {
        audience, title, body: text, imageUrl, actor: user, reason: body.reason || null,
      }, { id, at: now(), audit });
      await save(store);
      database.afterCommit(() => deliverAnnouncementPush(unclaimed, announcement));
      return send(res, 201, { announcement });
    }

    if (req.method === "GET" && (pathname === "/me/production-lapses" || /^\/users\/[^/]+\/production-lapses$/.test(pathname))) {
      const own = pathname === "/me/production-lapses";
      if (own ? !identityHasMembership(user, "supplier") : !isOps(user)) return send(res, 403, { error: "forbidden" });
      const supplierId = own ? user.id : pathname.split("/")[2];
      if (!hasRole(store, supplierId, "supplier")) return send(res, 404, { error: "supplier_not_found" });
      return send(res, 200, staffPageBody(store, url, { supplierId, lapses: supplierLapses(store, supplierId) }));
    }

    // Silence outside this API cannot be inferred. Operations attests it with an audited reason.
    if (req.method === "POST" && /^\/orders\/[^/]+\/production-no-communication$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const order = store.orders.find((row) => row.id === pathname.split("/")[2]);
      if (!order) return send(res, 404, { error: "order_not_found" });
      const body = await readBody(req);
      const reason = String(body.reason || "").trim();
      if (!reason) return send(res, 400, { error: "reason_required" });
      const timing = productionTiming(order, now());
      if (!order.supplierId || timing.finishedAt || timing.pendingReview || !["payment_authorized", "production", "supplier_self_qc"].includes(order.state)
          || !productionLatenessTier(order, now(), false)) return send(res, 409, { error: "production_deadline_not_missed" });
      if (!order.productionNoCommunication) {
        order.productionNoCommunication = { at: now(), by: actorUserId(user), reason };
        audit(store, { actor: user, action: "production_lapse.no_communication", entityType: "order", entityId: order.id, orderId: order.id, reason });
        assessProductionLapses(store, { at: now(), createId: id, orderId: order.id });
        await save(store);
      }
      return send(res, 200, { lapses: supplierLapses(store, order.supplierId).filter((row) => row.orderId === order.id) });
    }

    if (req.method === 'GET' && pathname === '/ops/colour-price-checks') {
      if (!['ops_admin', 'super_admin'].includes(user?.role)) return send(res, 403, {error:'forbidden'});
      return send(res, 200, { checks: colourPriceChecks(store).slice(0, 100) });
    }

    // ---- global operational settings ----
    if (req.method === "GET" && pathname === "/settings") {
      return send(res, 200, {
        version: store.version,
        settings: publicOperationalSettings(store.settings || defaultOperationalSettings(), store, user),
        operatingStatus: reviewTiming(store.settings, now()),
      });
    }

    if (req.method === "POST" && pathname === "/settings/service-fee/preview") {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const body = await readBody(req);
      if (body.expectedVersion !== store.version) return send(res, 409, { error: "settings_version_conflict", version: store.version });
      return send(res, 200, serviceFeePreview(store.settings, body, store.version, now()));
    }

    if (req.method === "PATCH" && pathname === "/settings") {
      const body = await readBody(req);
      const countdownOnly = user.role === 'ops_admin' && Object.hasOwn(body, 'riderOfferTimeoutSeconds')
        && Object.keys(body).every(key => ['expectedVersion', 'reason', 'riderOfferTimeoutSeconds'].includes(key));
      if (!isSuper(user) && !countdownOnly) return send(res, 403, { error: 'forbidden' });
      if (!Number.isInteger(body.expectedVersion) || body.expectedVersion !== store.version) {
        return send(res, 409, { error: "settings_version_conflict", version: store.version });
      }
      const reason = String(body.reason || "").trim();
      if (!reason) return send(res, 400, { error: "settings_reason_required" });
      if ((Object.hasOwn(body, "productionPenalty") || Object.hasOwn(body, "hubPickup") || Object.hasOwn(body, "shopEarlyAccessEnabled"))
          && !identityHasMembership(user, "super_admin")) {
        return send(res, 403, { error: "forbidden" });
      }
      if(Object.hasOwn(body,'shopMoney')) {
        validateShopMoneySettings({shopMoney:body.shopMoney&&typeof body.shopMoney==='object'&&!Array.isArray(body.shopMoney)?{...shopMoneySettings(store.settings),...body.shopMoney}:body.shopMoney});
        if(Object.hasOwn(body.shopMoney,'launchedAt')&&body.shopMoney.launchedAt!==shopMoneySettings(store.settings).launchedAt)return send(res,400,{error:'shop_money_launch_immutable'});
      }
      if (Object.hasOwn(body,'shopSignPagesEnabled') && typeof body.shopSignPagesEnabled !== 'boolean') {
        return send(res,400,{error:'invalid_shop_sign_pages'});
      }
      const next = {
        ...store.settings,
        ...(Object.hasOwn(body,'shopSignPagesEnabled') ? {shopSignPagesEnabled:body.shopSignPagesEnabled} : {}),
        ...(Object.hasOwn(body, 'designPreview') ? {designPreview: validateDesignPreview(body.designPreview)} : {}),
        shopLeaderboard: Object.hasOwn(body,"shopLeaderboard") ? nextLeaderboardSettings(store.settings, body.shopLeaderboard) : leaderboardSettings(store.settings),
        shopMoney: Object.hasOwn(body,"shopMoney") ? {...shopMoneySettings(store.settings),...body.shopMoney,launchedAt:shopMoneySettings(store.settings).launchedAt} : shopMoneySettings(store.settings),
        supplierVerification: Object.hasOwn(body,"supplierVerification") ? body.supplierVerification : verificationSettings(store.settings),
        supplierOnboarding: Object.hasOwn(body,"supplierOnboarding") ? body.supplierOnboarding : supplierOnboardingSettings(store.settings),
        // Partial patches keep the other switch; validation rejects anything but the two booleans.
        // `shopFlowEnabled` is a read-only projection of `enabled`, so an editor's round trip drops it.
        addProducts: Object.hasOwn(body,"addProducts")
          ? (body.addProducts && typeof body.addProducts === "object" && !Array.isArray(body.addProducts)
            ? (({ shopFlowEnabled: _shopFlow, ...sent }) => ({ ...addProductsSettings(store.settings), ...sent }))(body.addProducts) : body.addProducts)
          : addProductsSettings(store.settings),
        bigOrders: Object.hasOwn(body,"bigOrders")
          ? (body.bigOrders && typeof body.bigOrders === "object" && !Array.isArray(body.bigOrders)
            ? { ...bigOrdersSettings(store.settings), ...body.bigOrders } : body.bigOrders)
          : bigOrdersSettings(store.settings),
        scanAndCopy: Object.hasOwn(body, "scanAndCopy")
          ? (body.scanAndCopy && typeof body.scanAndCopy === "object" && !Array.isArray(body.scanAndCopy)
            ? { ...scanCopySettings(store.settings), ...body.scanAndCopy } : body.scanAndCopy)
          : scanCopySettings(store.settings),
        // Knock, Clients waiting and shop profile switches; a partial object keeps the stored value.
        ...nextReleaseSwitches(store.settings, body),
        areaPriceGuides: Object.hasOwn(body,"areaPriceGuides") ? body.areaPriceGuides : (store.settings.areaPriceGuides||[]),
        homePrinter: Object.hasOwn(body,"homePrinter") ? body.homePrinter : homeSettings(store.settings),
        expressRates: Object.hasOwn(body,"expressRates") ? body.expressRates : expressRates(store.settings),
        ...Object.fromEntries(Object.keys({ ...expressAskPriceDefaults, ...expressPriceLoweringDefaults, ...expressReplacementDefaults }).map(key => [key, Object.hasOwn(body,key) ? body[key] : store.settings[key] ?? false])),
        expressDeliveryMinimumMinor: Object.hasOwn(body,"expressDeliveryMinimumMinor") ? body.expressDeliveryMinimumMinor : expressDeliveryMinimumMinor(store.settings),
        paymentGatewayDisplayName: Object.hasOwn(body,"paymentGatewayDisplayName") ? body.paymentGatewayDisplayName : paymentGatewayDisplayName(store.settings),
        // Accept-first Express fee and QR confirmation rules; partial patches keep the rest.
        expressCheckout: Object.hasOwn(body,"expressCheckout") ? nextExpressCheckoutSettings(store.settings, body.expressCheckout) : expressCheckoutSettings(store.settings),
        groupPaymentTimeoutMinutes: Object.hasOwn(body,"groupPaymentTimeoutMinutes") ? body.groupPaymentTimeoutMinutes : (store.settings.groupPaymentTimeoutMinutes??10),
        cash: Object.hasOwn(body,'cash') ? (body.cash && typeof body.cash==='object' && !Array.isArray(body.cash)
          ? {...cashSettings(store.settings),...body.cash}:body.cash) : cashSettings(store.settings),
        shopTeamJoinQrRefreshSeconds: Object.hasOwn(body, 'shopTeamJoinQrRefreshSeconds') ? body.shopTeamJoinQrRefreshSeconds : (store.settings.shopTeamJoinQrRefreshSeconds ?? 60),
        riderOfferTimeoutSeconds: Object.hasOwn(body, 'riderOfferTimeoutSeconds') ? body.riderOfferTimeoutSeconds : offerTimeoutSeconds(store.settings),
        riderPacksMinimumBuilds: Object.hasOwn(body, 'riderPacksMinimumBuilds')
          ? body.riderPacksMinimumBuilds : riderPacksMinimumBuilds(store.settings),
        testerMonthlyBudgetMinor: Object.hasOwn(body, 'testerMonthlyBudgetMinor') ? body.testerMonthlyBudgetMinor : (store.settings.testerMonthlyBudgetMinor ?? null),
        testerSignupFormUrlTemplate: Object.hasOwn(body, 'testerSignupFormUrlTemplate') ? body.testerSignupFormUrlTemplate : (store.settings.testerSignupFormUrlTemplate ?? null),
        inviteLinkBaseUrl: Object.hasOwn(body, 'inviteLinkBaseUrl') ? body.inviteLinkBaseUrl : (store.settings.inviteLinkBaseUrl ?? null),
        foundingTesterLaunchAt: Object.hasOwn(body, 'foundingTesterLaunchAt') ? body.foundingTesterLaunchAt : (store.settings.foundingTesterLaunchAt ?? null),
        ...nextFeeSettings(store.settings, body, store.version + 1, now()),
        orderChatCloseAfterPickupHours: Object.hasOwn(body, 'orderChatCloseAfterPickupHours') ? body.orderChatCloseAfterPickupHours : (store.settings.orderChatCloseAfterPickupHours ?? 24),
        clientShopChatContactThreshold: Object.hasOwn(body, 'clientShopChatContactThreshold') ? body.clientShopChatContactThreshold : (store.settings.clientShopChatContactThreshold ?? 3),
        savedFilesLimitBytes: Object.hasOwn(body, 'savedFilesLimitBytes') ? body.savedFilesLimitBytes : (store.settings.savedFilesLimitBytes ?? DEFAULT_SAVED_FILES_LIMIT_BYTES),
        operatingHours: Object.hasOwn(body, "operatingHours") ? body.operatingHours && {
          sameDayReviewMinutes: operatingHours(store.settings).sameDayReviewMinutes,
          sameDayPromiseAllowanceMinutes: operatingHours(store.settings).sameDayPromiseAllowanceMinutes, ...body.operatingHours,
        } : operatingHours(store.settings),
        clientRiderLocationRevealDistanceMeters: Object.hasOwn(body, "clientRiderLocationRevealDistanceMeters")
          ? body.clientRiderLocationRevealDistanceMeters : (store.settings.clientRiderLocationRevealDistanceMeters ?? 1_000),
        riderLocationRefreshIntervalSeconds: Object.hasOwn(body, 'riderLocationRefreshIntervalSeconds')
          ? body.riderLocationRefreshIntervalSeconds : trackingSettings(store.settings).refreshIntervalSeconds,
        riderLocationStaleAfterSeconds: Object.hasOwn(body, 'riderLocationStaleAfterSeconds')
          ? body.riderLocationStaleAfterSeconds : trackingSettings(store.settings).staleAfterSeconds,
        handoverOtpEnabled: Object.hasOwn(body, 'handoverOtpEnabled') ? body.handoverOtpEnabled : (store.settings.handoverOtpEnabled ?? false),
        hubPickupEnabled: Object.hasOwn(body, "hubPickupEnabled") ? body.hubPickupEnabled : store.settings.hubPickupEnabled === true,
        hubPickup: Object.hasOwn(body, "hubPickup") ? body.hubPickup : hubPickupSettings(store.settings),
        productionPenalty: Object.hasOwn(body, "productionPenalty") ? body.productionPenalty : productionPenaltySettings(store.settings),
        riderCommissionBps: Object.hasOwn(body, "riderCommissionBps")
          ? body.riderCommissionBps : (store.settings.riderCommissionBps ?? 8_000),
        riderCommissionFreeEnabled: Object.hasOwn(body, 'riderCommissionFreeEnabled')
          ? body.riderCommissionFreeEnabled : riderCommissionFreeEnabled(store.settings),
        // New checkouts only: every order keeps the split it was placed under.
        downpaymentPercent: Object.hasOwn(body, "downpaymentPercent")
          ? body.downpaymentPercent : downpaymentPercentSetting(store.settings),
        // Live recoveries re-price on acceptance; an accepted move keeps its snapshot.
        shopMoveCoverBps: Object.hasOwn(body, "shopMoveCoverBps") ? body.shopMoveCoverBps : shopMoveCoverBps(store.settings),
        // New sample checkouts only: each draft keeps the hold length it was ordered under.
        sampleBatchHoldDays: Object.hasOwn(body, "sampleBatchHoldDays") ? body.sampleBatchHoldDays : sampleBatchHoldDays(store.settings),
        serviceFeeRateBps: body.serviceFeeRateBps ?? store.settings.serviceFeeRateBps,
        organizationDiscountRateBps: Object.hasOwn(body, "organizationDiscountRateBps") ? body.organizationDiscountRateBps : (store.settings.organizationDiscountRateBps ?? 500),
        serviceFeeVisibleToClient:
          body.serviceFeeVisibleToClient ?? store.settings.serviceFeeVisibleToClient ?? true,
        physicalInvoiceRequestsEnabled:
          body.physicalInvoiceRequestsEnabled ?? store.settings.physicalInvoiceRequestsEnabled ?? false,
        approvalProofRequired: Object.hasOwn(body, "approvalProofRequired") ? body.approvalProofRequired : store.settings.approvalProofRequired === true,
        coverSpineRequired: Object.hasOwn(body, "coverSpineRequired") ? body.coverSpineRequired : store.settings.coverSpineRequired === true,
        shopEarlyAccessEnabled: Object.hasOwn(body, "shopEarlyAccessEnabled") ? body.shopEarlyAccessEnabled : store.settings.shopEarlyAccessEnabled === true,
        // Applies at the next Ready-for-rider-pickup transition only; orders already ready are unaffected.
        shopReceiptScanRequired: Object.hasOwn(body, "shopReceiptScanRequired") ? body.shopReceiptScanRequired : store.settings.shopReceiptScanRequired === true,
        // Gates the next rider pickup check only; a PIN already confirmed stays confirmed.
        expressRiderPinRequired: Object.hasOwn(body, "expressRiderPinRequired") ? body.expressRiderPinRequired : store.settings.expressRiderPinRequired === true,
        // New publications only: a published quote keeps the validity it was given.
        quoteValidityDays: Object.hasOwn(body, "quoteValidityDays") ? body.quoteValidityDays : quoteValidityDays(store.settings),
        issueWindowHours: body.issueWindowHours ?? store.settings.issueWindowHours,
        deliveryFeeBands: body.deliveryFeeBands ?? store.settings.deliveryFeeBands,
        productionNudge: body.productionNudge ?? store.settings.productionNudge ?? defaultProductionNudge(),
        pricingFixedCostsMinor: Object.hasOwn(body, "pricingFixedCostsMinor")
          ? body.pricingFixedCostsMinor
          : (store.settings.pricingFixedCostsMinor ?? null),
        pricingPaymentFeeBps: Object.hasOwn(body, "pricingPaymentFeeBps")
          ? body.pricingPaymentFeeBps
          : (store.settings.pricingPaymentFeeBps ?? null),
        expressLightColourMaxBps: Object.hasOwn(body,"expressLightColourMaxBps") ? body.expressLightColourMaxBps : store.settings.expressLightColourMaxBps ?? 2500,
        colourDetection: Object.hasOwn(body, "colourDetection") ? body.colourDetection : colourSettings(store.settings),
        artworkGuidance: Object.hasOwn(body, "artworkGuidance")
          ? validateArtworkGuidance(body.artworkGuidance, store.taxonomy, (status, code, message, details) => {
            throw new OperationalError(status, code, message, details);
          }) : artworkGuidanceSettings(store.settings),
      };
      validateOperationalSettings(next);
      const scopedReads = next.expressFileReplacementScopedReadsEnabled === true;
      if (scopedReads) {
        next.expressFileReplacementDirectUrlsDrainUntil = store.settings.expressFileReplacementScopedReadsEnabled === true
          && store.settings.expressFileReplacementDirectUrlsDrainUntil
          || new Date(Date.parse(now()) + EXPRESS_ARTWORK_DIRECT_URL_DRAIN_MS).toISOString();
      } else delete next.expressFileReplacementDirectUrlsDrainUntil;
      if (next.expressFileReplacementEnabled === true) {
        if (!scopedReads) return send(res, 409, { error: 'express_file_replacement_scoped_reads_required' });
        const drainUntil = Date.parse(next.expressFileReplacementDirectUrlsDrainUntil);
        if (!Number.isFinite(drainUntil) || Date.parse(now()) < drainUntil) {
          return send(res, 409, { error: 'express_file_replacement_direct_urls_draining',
            drainUntil: next.expressFileReplacementDirectUrlsDrainUntil });
        }
      }
      assertVerificationPolicyChange(store,next);
      next.deliveryFeeBands = next.deliveryFeeBands.map((band) => ({
        zone: band.zone,
        label: band.label,
        maxDistanceMeters: band.maxDistanceMeters,
        ...(band.zone === "out_of_zone"
          ? { baseFeeMinor: band.baseFeeMinor, perKmMinor: band.perKmMinor }
          : { feeMinor: band.feeMinor }),
      }));
      next.hubPickup = { schedule: structuredClone(next.hubPickup.schedule), feeMinor: next.hubPickup.feeMinor };
      const previous = structuredClone(store.settings);
      store.settings = structuredClone(next);
      store.version += 1;
      const reviewDelayedOrderIds = tagDelayedReviews(store, previous, now());
      for (const orderId of reviewDelayedOrderIds) {
        const affected = store.orders.find(order => order.id === orderId);
        queueOrderInvalidate(store, affected, ['orders', 'jobs']);
      }
      audit(store, {
        actor: user,
        action: "settings.operational_update",
        entityType: "settings",
        entityId: "operational",
        detail: {
          previous: { ...previous, supplierOnboarding: supplierOnboardingSettings(previous) },
          current: { ...store.settings, supplierOnboarding: supplierOnboardingSettings(store.settings) },
          reviewDelayedOrderIds,
        },
        reason,
      });
      if (JSON.stringify(addProductsSettings(previous)) !== JSON.stringify(store.settings.addProducts)) {
        audit(store, {
          actor: user,
          action: "settings.add_products_update",
          entityType: "settings",
          entityId: "addProducts",
          detail: { previous: addProductsSettings(previous), current: store.settings.addProducts },
          reason,
        });
      }
      if (JSON.stringify(bigOrdersSettings(previous)) !== JSON.stringify(store.settings.bigOrders)) {
        audit(store, {
          actor: user,
          action: "settings.big_orders_update",
          entityType: "settings",
          entityId: "bigOrders",
          detail: { previous: bigOrdersSettings(previous), current: store.settings.bigOrders },
          reason,
        });
      }
      if (JSON.stringify(scanCopySettings(previous)) !== JSON.stringify(store.settings.scanAndCopy)) {
        audit(store, {
          actor: user,
          action: "settings.scan_copy_update",
          entityType: "settings",
          entityId: "scanAndCopy",
          detail: { previous: scanCopySettings(previous), current: store.settings.scanAndCopy },
          reason,
        });
      }
      await save(store);
      return send(res, 200, { version: store.version, settings: publicOperationalSettings(store.settings, store, user), operatingStatus: reviewTiming(store.settings, now()) });
    }

    if (req.method === "POST" && pathname === "/settings/payment-qr") {
      if (!isSuper(user)) return send(res, 403, { error: "forbidden" });
      const body = await readBody(req);
      const reason = String(body.reason || "").trim();
      if (!reason) return send(res, 400, { error: "settings_reason_required" });
      const fileId = String(body.fileId || "").trim();
      const file = findFile(store, fileId);
      if (
        !file
        || file.purpose !== "payment_qr"
        || file.state !== "ready"
        || file.deletedAt
        || file.deleteRequestedAt
        || !file.objectKey
      ) {
        return send(res, 400, {
          error: "invalid_payment_qr",
          message: "Upload a JPEG, PNG or WebP with purpose payment_qr, then activate that file as the platform QR.",
        });
      }
      if (!store.settings) store.settings = defaultOperationalSettings();
      const previousId = store.settings.paymentQrFileId || null;
      if (previousId === file.fileId) {
        return send(res, 200, {
          version: store.version,
          settings: publicOperationalSettings(store.settings, store, user),
        });
      }
      store.settings = { ...store.settings, paymentQrFileId: file.fileId };
      store.version += 1;
      audit(store, {
        actor: user,
        action: "settings.payment_qr_replace",
        entityType: "settings",
        entityId: "payment_qr",
        detail: { previousFileId: previousId, fileId: file.fileId },
        reason,
      });
      await save(store);
      return send(res, 200, {
        version: store.version,
        settings: publicOperationalSettings(store.settings, store, user),
      });
    }

    // ---- supplier payment timing terms ----
    if (req.method === "GET" && pathname === "/supplier-payment-terms") {
      const supplierId = isOps(user) ? (url.searchParams.get("supplierId") || user.id) : user.id;
      if (user.role !== "supplier" && !isOps(user)) return send(res, 403, { error: "forbidden" });
      const terms = supplierTermsFor(store, supplierId);
      if (!terms) return send(res, 404, { error: "supplier_payment_terms_not_found" });
      return send(res, 200, { terms });
    }

    if (req.method === "PATCH" && pathname === "/supplier-payment-terms") {
      if (user.role !== "supplier") return send(res, 403, { error: "forbidden" });
      const body = await readBody(req);
      const terms = supplierTermsFor(store, user.id);
      if (!terms) return send(res, 409, { error: "supplier_profile_required" });
      const next = {
        ...terms,
        deliveryDownpaymentRateBps: body.deliveryDownpaymentRateBps ?? terms.deliveryDownpaymentRateBps,
        pickupFullOnlineEnabled: body.pickupFullOnlineEnabled ?? terms.pickupFullOnlineEnabled,
        pickupDownpaymentStoreEnabled: body.pickupDownpaymentStoreEnabled ?? terms.pickupDownpaymentStoreEnabled,
        pickupDownpaymentRateBps: body.pickupDownpaymentStoreEnabled === false
          ? null
          : (body.pickupDownpaymentRateBps ?? terms.pickupDownpaymentRateBps),
      };
      if (![0, 2_500, 5_000].includes(next.deliveryDownpaymentRateBps)) {
        return send(res, 400, { error: "invalid_delivery_downpayment_rate" });
      }
      if (typeof next.pickupFullOnlineEnabled !== "boolean" || typeof next.pickupDownpaymentStoreEnabled !== "boolean") {
        return send(res, 400, { error: "invalid_pickup_payment_mode" });
      }
      if (next.pickupDownpaymentStoreEnabled !== [2_500, 5_000].includes(next.pickupDownpaymentRateBps)) {
        return send(res, 400, { error: "invalid_pickup_downpayment_rate" });
      }
      const profile = (store.supplierProfiles || []).find((candidate) => candidate.userId === user.id);
      if (profile?.pickupAvailable && !next.pickupFullOnlineEnabled && !next.pickupDownpaymentStoreEnabled) {
        return send(res, 400, { error: "pickup_payment_mode_required" });
      }
      next.updatedAt = now();
      Object.assign(terms, next);
      audit(store, {
        actor: user,
        action: "supplier_payment_terms.update",
        entityType: "supplier_payment_terms",
        entityId: user.id,
        detail: { current: terms },
      });
      await save(store);
      return send(res, 200, { terms });
    }

    // ---- credits ----
    if (req.method === "GET" && pathname === "/credits/balance") {
      if (user.role !== "client" && user.role !== "ops_admin" && user.role !== "super_admin") {
        return send(res, 403, { error: "forbidden" });
      }
      const clientId = url.searchParams.get("clientId") || user.id;
      // clients may only read their own balance
      if (user.role === "client" && clientId !== user.id) {
        return send(res, 403, { error: "forbidden" });
      }
      const acct = store.credits[clientId] || { balanceMinor: 0, ledger: [] };
      return send(res, 200, staffPageBody(store, url, { clientId, balanceMinor: acct.balanceMinor, ledger: acct.ledger }));
    }

    if (req.method === "POST" && pathname === "/credits/authorize") {
      return send(res, 410, {
        error: "payment_route_retired",
        message: "Order payments use the installment plan snapshotted at final checkout. Refresh the order and submit its required online payment.",
      });
    }

    // Super Admin grants Pilot Credits (not a purchase; non-cash, non-transferable)
    if (req.method === "POST" && pathname === "/credits/grant") {
      if (!isSuper(user)) return send(res, 403, { error: "forbidden" });
      const body = await readBody(req);
      const clientId = body.clientId;
      const amountMinor = Number(body.amountMinor);
      if (!clientId || !Number.isSafeInteger(amountMinor) || amountMinor <= 0) {
        return send(res, 400, { error: "invalid_grant", need: "clientId, amountMinor > 0" });
      }
      const client = store.users.find((u) => u.id === clientId);
      if (!client || client.role !== "client") return send(res, 404, { error: "client_not_found" });
      const acct = store.credits[clientId] || { balanceMinor: 0, ledger: [] };
      acct.balanceMinor += amountMinor;
      const entry = {
        id: id("led"),
        type: "grant",
        amountMinor,
        balanceAfterMinor: acct.balanceMinor,
        reason: body.reason || "Pilot Credits grant",
        orderId: null,
        at: now(),
        actorId: actorUserId(user),
      };
      acct.ledger.push(entry);
      store.credits[clientId] = acct;
      audit(store, {
        actor: user,
        action: "credits.grant",
        entityType: "credits",
        entityId: clientId,
        detail: { amountMinor, balanceAfterMinor: acct.balanceMinor },
        reason: entry.reason,
      });
      await save(store);
      return send(res, 200, { clientId, balanceMinor: acct.balanceMinor, entry, ledger: acct.ledger });
    }

    if (req.method === 'GET' && pathname === '/ops/founding-testers') {
      if (!isOps(user)) return send(res, 403, { error: 'forbidden' });
      const offset = Number(url.searchParams.get('offset') || 0), limit = Number(url.searchParams.get('limit') || 100);
      if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 500) return send(res, 400, { error: 'invalid_pagination' });
      const clients = store.users.filter(u => hasRole(store, u.id, 'client')).map(u => ({ clientId: u.id, name: u.name,
        foundingTester: publicFoundingTester(store, u.id, now()), invites: publicTesterInvites(store, u.id) }));
      res.setHeader('Cache-Control', 'private, no-store');
      return send(res, 200, { serverTime: now(), total: clients.length, clients: clients.slice(offset, offset + limit), budget: testerBudget(store, now()) });
    }

    // ---- users directory ----
    if (req.method === "GET" && pathname === "/users") {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const role = url.searchParams.get("role");
      const testerFilter = url.searchParams.get('foundingTester');
      if (testerFilter != null && !['true', 'false'].includes(testerFilter)) return send(res, 400, { error: 'invalid_founding_tester_filter' });
      let list = role
        ? store.users.filter((u) => hasRole(store, u.id, role)).map((u) => directoryUser(roleDirectoryUser(store, u, role, { staffDirectory: true })))
        : store.users.map(directoryUser);
      list = list.map(u => u.role === 'client' ? { ...u, foundingTester: publicFoundingTester(store, u.id, now()).label !== null } : u);
      if (testerFilter != null) list = list.filter(u => u.role === 'client' && u.foundingTester === (testerFilter === 'true'));
      res.setHeader('Cache-Control', 'private, no-store');
      if (role === 'rider') {
        const at = now();
        const documentStatusCounts = Object.fromEntries(RIDER_DOCUMENT_STATUSES.map(status => [status, 0]));
        list = list.map(row => {
          const { documentStatus, starter } = riderDocumentReview(store, row.id, at);
          documentStatusCounts[documentStatus] += 1;
          return { ...row, approvalCaseId: riderCase(store, row.id)?.id ?? null, documentStatus, starter };
        });
        return send(res, 200, staffPageBody(store, url, { users: list, documentStatusCounts }));
      }
      return send(res, 200, staffPageBody(store, url, { users: list }));
    }

    if (req.method === "GET" && /^\/users\/[^/]+$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const uid = pathname.split("/")[2];
      const target = store.users.find((u) => u.id === uid);
      if (!target) return send(res, 404, { error: "user_not_found" });
      res.setHeader('Cache-Control', 'private, no-store');
      return send(res, 200, verificationUserResponse(store, target));
    }

    if (req.method === "GET" && /^\/users\/[^/]+\/verification-documents$/.test(pathname)) {
      const uid = pathname.split("/")[2];
      const target = store.users.find((candidate) => candidate.id === uid);
      if (!target) {
        return send(res, 404, {
          error: "user_not_found",
          message: "That supplier account no longer exists. Refresh the account list and try again.",
        });
      }
      const ownsSupplierProfile = user.role === "supplier" && user.id === target.id;
      if (!isOps(user) && !ownsSupplierProfile) {
        return send(res, 403, {
          error: "forbidden",
          message: "Verification documents are private. Open your own supplier documents or ask Operations for access.",
        });
      }
      if (target.role !== "supplier") {
        return send(res, 400, {
          error: "verification_documents_require_supplier",
          message: "Verification documents apply only to supplier accounts. Choose a supplier profile.",
        });
      }
      return send(res, 200, {
        userId: target.id,
        verificationDocuments: verificationDocumentsFor(store, target),
      });
    }

    // Where a shop wants its payouts sent. Private to that shop and the
    // release desk; the plate bytes come from GET /files/:id/download-url.
    if (req.method === "GET" && /^\/users\/[^/]+\/payout-account$/.test(pathname)) {
      const uid = pathname.split("/")[2];
      const target = store.users.find((candidate) => candidate.id === uid);
      if (!target) {
        return send(res, 404, {
          error: "user_not_found",
          message: "That supplier account no longer exists. Refresh the account list and try again.",
        });
      }
      const ownsSupplierProfile = user.role === "supplier" && user.id === target.id;
      if (!isOps(user) && !ownsSupplierProfile) {
        return send(res, 403, {
          error: "forbidden",
          message: "A payout account is private. Open your own payout account or ask Operations for access.",
        });
      }
      if (!hasRole(store, target.id, "supplier")) {
        return send(res, 400, {
          error: "payout_account_requires_supplier",
          message: "Payout accounts apply only to supplier accounts. Choose a supplier profile.",
        });
      }
      return send(res, 200, { userId: target.id, payoutAccount: opsPayoutAccountProjection(store, target.id) });
    }

    // Supplier shop correction. Orders retain their pickup and money snapshots.
    if (req.method === "PATCH" && /^\/users\/[^/]+\/shop$/.test(pathname)) {
      const uid = pathname.split("/")[2];
      const target = store.users.find((candidate) => candidate.id === uid);
      if (!target) {
        return send(res, 404, {
          error: "user_not_found",
          message: "That supplier account no longer exists. Refresh the account list and try again.",
        });
      }
      const ownsSupplierProfile = user.role === "supplier" && user.id === target.id;
      if (!isOps(user) && !ownsSupplierProfile) {
        return send(res, 403, {
          error: "forbidden",
          message: "You can move only your own supplier shop pin. Open your supplier profile and try again.",
        });
      }
      if (target.role !== "supplier") {
        return send(res, 400, {
          error: "shop_requires_supplier",
          message: "Shop pins apply only to supplier accounts. Choose a supplier profile.",
        });
      }
      const body = await readBody(req);
      const validation = validatedShop(body.shop);
      if (!validation.shop) return send(res, 400, validation);
      const profile = (store.supplierProfiles || []).find((candidate) => candidate.userId === target.id);
      if(profile?.homePrinter)return send(res,409,{error:'home_pin_route_required'});
      const previousShop = profile?.shop
        ? structuredClone(profile.shop)
        : (target.shop ? structuredClone(target.shop) : null);
      const updatedAt = now();
      target.shop = structuredClone(validation.shop);
      target.shopUpdatedAt = updatedAt;
      target.updatedAt = updatedAt;
      if (profile) {
        profile.shop = structuredClone(validation.shop);
        profile.updatedAt = updatedAt;
      }
      audit(store, {
        actor: user,
        action: "user.shop_update",
        entityType: "user",
        entityId: target.id,
        detail: { from: previousShop, to: target.shop, existingOrdersRepriced: false },
      });
      await save(store);
      return send(res, 200, { user: publicUser(target) });
    }

    // Super Admin role change
    if (req.method === "PATCH" && /^\/users\/[^/]+\/role$/.test(pathname)) {
      if (!isSuper(user)) return send(res, 403, { error: "forbidden" });
      const uid = pathname.split("/")[2];
      const target = store.users.find((u) => u.id === uid);
      if (!target) return send(res, 404, { error: "user_not_found" });
      const body = await readBody(req);
      const allowedRoles = ["client", "supplier", "rider", "ops_admin", "super_admin"];
      if (!allowedRoles.includes(body.role)) {
        return send(res, 400, { error: "invalid_role", allowed: allowedRoles });
      }
      const prev = target.role;
      const requestedMembership = (store.userRoleMemberships || []).find(
        (membership) => membership.userId === target.id && membership.role === body.role,
      );
      if (prev === body.role && requestedMembership) {
        return send(res, 200, { user: publicUser(target) });
      }
      // Administrator bootstrap closes permanently after first use, so losing
      // the final super_admin would lock role management until manual SQL.
      if (
        prev === "super_admin"
        && body.role !== "super_admin"
        && !store.userRoleMemberships.some(
          (membership) => membership.role === "super_admin" && membership.userId !== target.id,
        )
      ) {
        return send(res, 409, LAST_SUPER_ADMIN_DENIAL);
      }
      if (prev !== body.role) {
        store.userRoleMemberships = store.userRoleMemberships.filter(
          (membership) => !(membership.userId === target.id && membership.role === prev),
        );
      }
      if (!requestedMembership) {
        store.userRoleMemberships.push({
          userId: target.id,
          role: body.role,
          createdAt: now(),
          createdBy: user.id,
        });
      }
      target.role = body.role;
      if (body.role === "client") {
        target.accountType = resolveClientAccountType(target);
      } else {
        delete target.accountType;
        delete target.orgName;
      }
      if (["supplier", "rider"].includes(body.role) && (prev !== body.role || target.verificationStatus == null)) {
        target.verificationStatus = "unverified";
        delete target.verificationNote;
        delete target.verifiedAt;
        delete target.verifiedBy;
        syncApprovalCaseWithVerification(store, target, "unverified", user, null, { createMissing: false });
      }
      if (body.role === "supplier" && !Array.isArray(target.verificationDocumentFileIds)) {
        target.verificationDocumentFileIds = [];
      }
      if (body.role !== "supplier") {
        delete target.shop;
        delete target.shopUpdatedAt;
        delete target.supplierName;
        delete target.categoryRanks;
        delete target.verificationDocumentFileIds;
      }
      if (body.role !== "rider") delete target.riderProfile;
      if (!["supplier", "rider"].includes(body.role)) {
        delete target.verificationStatus;
        delete target.verificationNote;
        delete target.verifiedAt;
        delete target.verifiedBy;
      }
      audit(store, {
        actor: user,
        action: "user.role_change",
        entityType: "user",
        entityId: target.id,
        detail: { from: prev, to: body.role },
        reason: body.reason || null,
      });
      await save(store);
      return send(res, 200, verificationUserResponse(store, target));
    }

    // Account standing. Accreditation is a different field.
    // Operations may suspend or restore clients, shops and riders.
    // Privileged accounts and removal require a Super Admin.
    // `removed` still only sets accountStatus: the row, memberships, orders,
    // and Clerk user stay. Cutting off login is not implemented here — this
    // API only loads a Clerk user, it does not ban or delete one.
    if (req.method === "PATCH" && /^\/users\/[^/]+\/account$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const uid = pathname.split("/")[2];
      const target = store.users.find((candidate) => candidate.id === uid);
      if (!target) return send(res, 404, { error: "user_not_found" });
      const body = await readBody(req);
      const allowedStatus = ["active", "suspended", "removed"];
      if (!allowedStatus.includes(body.status)) {
        return send(res, 400, {
          error: "invalid_account_status",
          message: "Account status must be active, suspended, or removed.",
          allowed: allowedStatus,
        });
      }
      if ((body.status === "removed" || target.accountStatus === "removed") && !isSuper(user)) {
        return send(res, 403, { error: "forbidden" });
      }
      if (!isSuper(user) && (targetIsSuperAdmin(store, target) || targetHasMembership(store, target, "ops_admin"))) {
        return send(res, 403, { error: "forbidden" });
      }
      const reason = typeof body.reason === "string" ? body.reason.trim() : "";
      if (!reason) {
        return send(res, 400, {
          error: "reason_required",
          message: "Enter a reason. GRIDGO stores it on the account and the audit log.",
        });
      }
      if (
        body.status !== "active"
        && targetIsSuperAdmin(store, target)
        && !otherActiveSuperAdmin(store, target.id)
      ) {
        return send(res, 409, LAST_SUPER_ADMIN_DENIAL);
      }
      if (target.id === user.id) {
        return send(res, 409, {
          error: "self_account",
          message: "You cannot change your own account status. Ask another Super Admin.",
        });
      }
      const at = now();
      if (body.status === "active") {
        target.accountStatus = "active";
        delete target.accountStatusReason;
        delete target.accountStatusAt;
        delete target.accountStatusBy;
      } else {
        target.accountStatus = body.status;
        target.accountStatusReason = reason;
        target.accountStatusAt = at;
        target.accountStatusBy = user.id;
      }
      if (body.status === "removed") await removeClientWebSubscriptions(database, target.id);
      audit(store, {
        actor: user,
        action: body.status === "suspended"
          ? "user.account_suspend"
          : body.status === "removed"
            ? "user.account_remove"
            : "user.account_restore",
        entityType: "user",
        entityId: target.id,
        detail: { status: body.status },
        reason,
      });
      await save(store);
      return send(res, 200, { user: userWithAccountState(target) });
    }

    // Supplier / rider verification (Super Admin only)
    if (req.method === "POST" && /^\/users\/[^/]+\/verification$/.test(pathname)) {
      if (!isSuper(user)) return send(res, 403, { error: "forbidden" });
      const uid = pathname.split("/")[2];
      const person = store.users.find((u) => u.id === uid);
      if (!person) return send(res, 404, { error: "user_not_found" });
      const choices = verificationChoices(store, person);
      if (!choices.length) {
        return send(res, 400, { error: "not_verifiable_role", role: person.role });
      }
      const body = await readBody(req);
      const allowed = ["unverified", "pending", "approved", "suspended", "rejected"];
      if (!allowed.includes(body?.status)) {
        return send(res, 400, { error: "invalid_verification_status", allowed });
      }
      let candidates = choices;
      if (body.kind !== undefined) {
        candidates = choices.filter(c => c.kind === body.kind);
        if (!candidates.length) return send(res, 400, { error: "not_verifiable_role", role: body.kind });
      } else if (body.status === "approved" || body.status === "rejected") {
        // The dashboard also offers approval on rejected, suspended and
        // unverified cards. Only an already approved role can be ruled out.
        const open = choices.filter(c => (c.approvalCase?.status ?? person.verificationStatus) !== "approved");
        if (open.length === 1 && open[0].approvalCase?.status === "pending") candidates = open;
      }
      if (candidates.length > 1) {
        return send(res, 409, {
          error: "verification_kind_required",
          message: "Choose the application to verify by setting kind to supplier or rider.",
          kinds: candidates.map(c => c.kind),
        });
      }
      const { kind, approvalCase: current } = candidates[0];
      if (body.expectedVersion !== undefined) {
        if (!Number.isSafeInteger(body.expectedVersion) || body.expectedVersion < 1) {
          return send(res, 400, { error: "expected_version_required" });
        }
        if (current?.version !== body.expectedVersion) {
          return send(res, 409, { error: "approval_case_stale", approvalCase: approvalCaseSummary(current) });
        }
      }

      // Only mutate legacy user fields for the primary role. A secondary
      // decision uses a detached response projection and persists on its case.
      const target = person.role === kind ? person : roleDirectoryUser(store, person, kind);
      const prev = target.verificationStatus || "unverified";
      if (target.role === "rider" && body.status === "approved") {
        assertRiderLegacyVerificationReady(store, target.id, now());
      }
      const previousCaseStatus = current?.status;
      const approvalCase = syncApprovalCaseWithVerification(
        store, target, body.status, user, body.reason || body.note || null,
      );
      if (kind === "rider" && previousCaseStatus !== approvalCase.status) {
        notifyRiderReview(store, approvalCase, approvalCase.status, { createId: id, at: now() });
      }
      target.verificationStatus = body.status;
      target.verificationNote = body.reason || body.note || null;
      if (body.status === "approved" || (target !== person && approvalCase.decidedAt)) {
        target.verifiedAt = approvalCase.decidedAt;
        target.verifiedBy = approvalCase.decidedBy;
      }
      if (body.status === "suspended" || body.status === "rejected") {
        // suspend all live services for suppliers (new matching only; in-flight orders kept)
        if (target.role === "supplier") {
          for (const svc of store.supplierServices || []) {
            if (svc.supplierId === target.id && svc.state === "live") {
              // Tagged like a canonical account suspension so a restore can bring it back.
              svc.approvalSuspensionPreviousState = "live";
              svc.approvalSuspensionCaseId = approvalCase.id;
              svc.state = "suspended";
              svc.suspendedAt = now();
              svc.suspendedBy = user.id;
              svc.suspendReason = body.reason || LEGACY_ACCOUNT_SUSPEND_REASON;
              svc.updatedAt = now();
              recordServiceStop(store, svc, { at: svc.updatedAt, actorId: user.id, reason: svc.suspendReason });
            }
          }
        }
      }
      audit(store, {
        actor: user,
        action: "user.verification",
        entityType: "user",
        entityId: target.id,
        detail: { from: prev, to: body.status, kind, approvalCaseId: approvalCase.id },
        reason: body.reason || body.note || null,
      });
      await save(store);
      return send(res, 200, { ...verificationUserResponse(store, target), approvalCase: approvalCaseSummary(approvalCase) });
    }

    // ---- zones ----
    if (req.method === "GET" && pathname === "/zones") {
      return send(res, 200, { zones: store.zones || [] });
    }

    if (req.method === "POST" && pathname === "/zones") {
      if (!isSuper(user)) return send(res, 403, { error: "forbidden" });
      const body = await readBody(req);
      if (!body.code || !body.name) return send(res, 400, { error: "invalid_zone", need: "code, name" });
      if ((store.zones || []).some((z) => z.code === body.code)) {
        return send(res, 409, { error: "zone_code_exists", code: body.code });
      }
      const zone = {
        id: id("zone"),
        code: String(body.code),
        name: String(body.name),
        active: body.active !== false,
      };
      store.zones.push(zone);
      audit(store, { actor: user, action: "zone.create", entityType: "zone", entityId: zone.id, detail: zone });
      await save(store);
      return send(res, 201, { zone });
    }

    if (req.method === "PATCH" && /^\/zones\/[^/]+$/.test(pathname)) {
      if (!isSuper(user)) return send(res, 403, { error: "forbidden" });
      const zid = pathname.split("/")[2];
      const zone = (store.zones || []).find((z) => z.id === zid || z.code === zid);
      if (!zone) return send(res, 404, { error: "zone_not_found" });
      const body = await readBody(req);
      if (body.name != null) zone.name = String(body.name);
      if (body.active != null) zone.active = Boolean(body.active);
      // code is stable identity for orders; allow rename only if unused, else ignore code change
      if (body.code != null && body.code !== zone.code) {
        if ((store.zones || []).some((z) => z.code === body.code && z.id !== zone.id)) {
          return send(res, 409, { error: "zone_code_exists", code: body.code });
        }
        zone.code = String(body.code);
      }
      audit(store, { actor: user, action: "zone.update", entityType: "zone", entityId: zone.id, detail: zone });
      await save(store);
      return send(res, 200, { zone });
    }

    // ---- taxonomy ----
    // Super Admin delete of a category or print job. Refuses (409) anything a
    // shop, an order, or the seed still stands on; never cascades.
    const taxonomyDeleteResponse = await routeTaxonomyDelete({ req, url, store, user, audit });
    if (taxonomyDeleteResponse) {
      if (taxonomyDeleteResponse.mutated) await save(store);
      return send(res, taxonomyDeleteResponse.status, taxonomyDeleteResponse.body);
    }

    if (req.method === "GET" && pathname === "/taxonomy") {
      // categoryTree is derived per request from the flat collections; it is a
      // convenience projection for pickers and is never persisted.
      return send(res, 200, { taxonomy: store.taxonomy, categoryTree: buildCategoryTree(store.taxonomy) });
    }

    if (req.method === "POST" && pathname === "/taxonomy/categories") {
      if (!isSuper(user)) return send(res, 403, { error: "forbidden" });
      const body = await readBody(req);
      if (!body.code || !body.name) return send(res, 400, { error: "invalid_category", need: "code, name" });
      if (store.taxonomy.categories.some((c) => c.code === body.code)) {
        return send(res, 409, { error: "code_exists", code: body.code });
      }
      if ((store.taxonomy.categoryAliases || []).some((a) => a.code === body.code)) {
        return send(res, 409, { error: "code_is_alias", code: body.code });
      }
      const item = {
        id: id("taxc"),
        code: String(body.code),
        name: String(body.name),
        bestFor: body.bestFor != null ? String(body.bestFor) : null,
        sortOrder: body.sortOrder != null ? Number(body.sortOrder) : store.taxonomy.categories.length + 1,
        productFamilyIds: Array.isArray(body.productFamilyIds) ? body.productFamilyIds : [],
        active: body.active !== false,
        ...categoryAddProductsFields(body),
      };
      store.taxonomy.categories.push(item);
      audit(store, { actor: user, action: "taxonomy.category_create", entityType: "taxonomy_category", entityId: item.id, detail: item });
      await save(store);
      return send(res, 201, { category: item });
    }

    if (req.method === "PATCH" && /^\/taxonomy\/categories\/[^/]+$/.test(pathname)) {
      if (!isSuper(user)) return send(res, 403, { error: "forbidden" });
      const cid = pathname.split("/")[3];
      const item = store.taxonomy.categories.find((c) => c.id === cid || c.code === cid);
      if (!item) return send(res, 404, { error: "category_not_found" });
      const body = await readBody(req);
      const addProductsFields = categoryAddProductsFields(body);
      if (body.name != null) item.name = String(body.name);
      if (body.bestFor != null) item.bestFor = String(body.bestFor);
      Object.assign(item, addProductsFields);
      if (body.sortOrder != null) item.sortOrder = Number(body.sortOrder);
      if (body.productFamilyIds != null) item.productFamilyIds = body.productFamilyIds;
      if (body.active != null) item.active = Boolean(body.active);
      audit(store, { actor: user, action: "taxonomy.category_update", entityType: "taxonomy_category", entityId: item.id, detail: item });
      await save(store);
      return send(res, 200, { category: item });
    }

    if (req.method === "POST" && pathname === "/taxonomy/subcategories") {
      if (!isSuper(user)) return send(res, 403, { error: "forbidden" });
      const body = await readBody(req);
      if (!body.code || !body.name || !body.categoryCode) {
        return send(res, 400, { error: "invalid_subcategory", need: "code, name, categoryCode" });
      }
      if (store.taxonomy.subcategories.some((s) => s.code === body.code)) {
        return send(res, 409, { error: "code_exists", code: body.code });
      }
      // Accept a retired legacy code but always store the canonical category code.
      const parent = activeCategoryFor(store.taxonomy, body.categoryCode);
      if (!parent) return send(res, 400, { error: "invalid_category_code", code: body.categoryCode });
      const siblings = store.taxonomy.subcategories.filter((s) => s.categoryCode === parent.code);
      const item = {
        id: id("taxs"),
        code: String(body.code),
        name: String(body.name),
        categoryCode: parent.code,
        examples: Array.isArray(body.examples) ? body.examples.map((e) => String(e)) : [],
        sortOrder: body.sortOrder != null ? Number(body.sortOrder) : siblings.length + 1,
        active: body.active !== false,
      };
      store.taxonomy.subcategories.push(item);
      audit(store, { actor: user, action: "taxonomy.subcategory_create", entityType: "taxonomy_subcategory", entityId: item.id, detail: item });
      await save(store);
      return send(res, 201, { subcategory: item });
    }

    if (req.method === "PATCH" && /^\/taxonomy\/subcategories\/[^/]+$/.test(pathname)) {
      if (!isSuper(user)) return send(res, 403, { error: "forbidden" });
      const sid = pathname.split("/")[3];
      const item = store.taxonomy.subcategories.find((s) => s.id === sid || s.code === sid);
      if (!item) return send(res, 404, { error: "subcategory_not_found" });
      const body = await readBody(req);
      if (body.categoryCode != null) {
        const parent = activeCategoryFor(store.taxonomy, body.categoryCode);
        if (!parent) return send(res, 400, { error: "invalid_category_code", code: body.categoryCode });
        item.categoryCode = parent.code;
      }
      if (body.name != null) item.name = String(body.name);
      if (body.examples != null) item.examples = Array.isArray(body.examples) ? body.examples.map((e) => String(e)) : [];
      if (body.sortOrder != null) item.sortOrder = Number(body.sortOrder);
      if (body.active != null) item.active = Boolean(body.active);
      audit(store, { actor: user, action: "taxonomy.subcategory_update", entityType: "taxonomy_subcategory", entityId: item.id, detail: item });
      await save(store);
      return send(res, 200, { subcategory: item });
    }

    if (req.method === "POST" && pathname === "/taxonomy/materials") {
      if (!isSuper(user)) return send(res, 403, { error: "forbidden" });
      const body = await readBody(req);
      if (!body.code || !body.name) return send(res, 400, { error: "invalid_material", need: "code, name" });
      if (store.taxonomy.materials.some((m) => m.code === body.code)) {
        return send(res, 409, { error: "code_exists", code: body.code });
      }
      const item = {
        id: id("taxm"),
        code: String(body.code),
        name: String(body.name),
        categoryCodes: Array.isArray(body.categoryCodes) ? body.categoryCodes : [],
        active: body.active !== false,
      };
      store.taxonomy.materials.push(item);
      audit(store, { actor: user, action: "taxonomy.material_create", entityType: "taxonomy_material", entityId: item.id, detail: item });
      await save(store);
      return send(res, 201, { material: item });
    }

    if (req.method === "PATCH" && /^\/taxonomy\/materials\/[^/]+$/.test(pathname)) {
      if (!isSuper(user)) return send(res, 403, { error: "forbidden" });
      const mid = pathname.split("/")[3];
      const item = store.taxonomy.materials.find((m) => m.id === mid || m.code === mid);
      if (!item) return send(res, 404, { error: "material_not_found" });
      const body = await readBody(req);
      if (body.name != null) item.name = String(body.name);
      if (body.categoryCodes != null) item.categoryCodes = body.categoryCodes;
      if (body.active != null) item.active = Boolean(body.active);
      audit(store, { actor: user, action: "taxonomy.material_update", entityType: "taxonomy_material", entityId: item.id, detail: item });
      await save(store);
      return send(res, 200, { material: item });
    }

    if (req.method === "POST" && pathname === "/taxonomy/finishes") {
      if (!isSuper(user)) return send(res, 403, { error: "forbidden" });
      const body = await readBody(req);
      if (!body.code || !body.name) return send(res, 400, { error: "invalid_finish", need: "code, name" });
      if (store.taxonomy.finishes.some((f) => f.code === body.code)) {
        return send(res, 409, { error: "code_exists", code: body.code });
      }
      const item = {
        id: id("taxf"),
        code: String(body.code),
        name: String(body.name),
        categoryCodes: Array.isArray(body.categoryCodes) ? body.categoryCodes : [],
        active: body.active !== false,
      };
      store.taxonomy.finishes.push(item);
      audit(store, { actor: user, action: "taxonomy.finish_create", entityType: "taxonomy_finish", entityId: item.id, detail: item });
      await save(store);
      return send(res, 201, { finish: item });
    }

    if (req.method === "PATCH" && /^\/taxonomy\/finishes\/[^/]+$/.test(pathname)) {
      if (!isSuper(user)) return send(res, 403, { error: "forbidden" });
      const fid = pathname.split("/")[3];
      const item = store.taxonomy.finishes.find((f) => f.id === fid || f.code === fid);
      if (!item) return send(res, 404, { error: "finish_not_found" });
      const body = await readBody(req);
      if (body.name != null) item.name = String(body.name);
      if (body.categoryCodes != null) item.categoryCodes = body.categoryCodes;
      if (body.active != null) item.active = Boolean(body.active);
      audit(store, { actor: user, action: "taxonomy.finish_update", entityType: "taxonomy_finish", entityId: item.id, detail: item });
      await save(store);
      return send(res, 200, { finish: item });
    }

    // ---- supplier services ----
    if (req.method === "GET" && pathname === "/supplier-services") {
      const supplierIdParam = url.searchParams.get("supplierId");
      const stateParam = url.searchParams.get("state");
      let list = store.supplierServices || [];

      if (user.role === "supplier") {
        list = list.filter((s) => s.supplierId === user.id);
      } else if (isOps(user)) {
        if (supplierIdParam) list = list.filter((s) => s.supplierId === supplierIdParam);
      } else {
        return send(res, 403, { error: "forbidden" });
      }
      if (stateParam) list = list.filter((s) => s.state === stateParam);
      return send(res, 200, staffPageBody(store, url, { services: list.map(service => summarizeService(service, store)) }));
    }

    if (req.method === "POST" && pathname === "/supplier-services") {
      if (user.role !== "supplier") return send(res, 403, { error: "forbidden" });
      const body = await readBody(req);
      if (!body.categoryCode) return send(res, 400, { error: "invalid_service", need: "categoryCode" });
      const bad = validateTaxonomyRefs(store, body);
      if (bad) return send(res, 400, bad);
      const referenceRateMinor = body.referenceRateMinor != null ? Number(body.referenceRateMinor) : 0;
      const duration = productionDuration(body, { turnaroundHours: 48 }, "turnaround", shopProductionDayMinutes(store, user.id), "invalid_service");
      const turnaroundHours = duration.turnaroundHours;
      if (!Number.isSafeInteger(referenceRateMinor) || referenceRateMinor < 0 || !Number.isFinite(turnaroundHours) || turnaroundHours <= 0) {
        return send(res, 400, {
          error: "invalid_service",
          message: "referenceRateMinor must be a non-negative integer and turnaroundHours must be a positive integer.",
        });
      }
      const ts = now();
      const service = {
        id: id("svc"),
        supplierId: user.id,
        categoryCode: body.categoryCode,
        materialCodes: Array.isArray(body.materialCodes) ? body.materialCodes : [],
        finishCodes: Array.isArray(body.finishCodes) ? body.finishCodes : [],
        productFamilyIds: Array.isArray(body.productFamilyIds) ? body.productFamilyIds : [],
        sizeMin: body.sizeMin ?? null,
        sizeMax: body.sizeMax ?? null,
        qtyMin: body.qtyMin != null ? Number(body.qtyMin) : null,
        qtyMax: body.qtyMax != null ? Number(body.qtyMax) : null,
        pricingBasis: body.pricingBasis || "per_unit",
        referenceRateMinor,
        ...duration,
        standardTurnaroundDays: duration.turnaroundDays,
        standardTurnaroundMinutes: duration.turnaroundMinutes,
        standardTurnaroundHours: duration.turnaroundHours,
        capacityDaily: body.capacityDaily != null ? Number(body.capacityDaily) : null,
        capacityWeekly: body.capacityWeekly != null ? Number(body.capacityWeekly) : null,
        zones: Array.isArray(body.zones) ? body.zones : [],
        equipmentNotes: body.equipmentNotes || "",
        state: "draft",
        verifiedAt: null,
        verifiedBy: null,
        suspendedAt: null,
        suspendedBy: null,
        suspendReason: null,
        withdrawnAt: null,
        imageFileIds: [],
        createdAt: ts,
        updatedAt: ts,
      };
      store.supplierServices.push(service);
      audit(store, {
        actor: user,
        action: "supplier_service.create",
        entityType: "supplier_service",
        entityId: service.id,
        detail: { categoryCode: service.categoryCode, state: service.state },
      });
      await save(store);
      return send(res, 201, { service: summarizeService(service, store) });
    }

    if (req.method === "GET" && /^\/supplier-services\/[^/]+$/.test(pathname)) {
      const sid = pathname.split("/")[2];
      const service = (store.supplierServices || []).find((s) => s.id === sid);
      if (!service) return send(res, 404, { error: "service_not_found" });
      if (user.role === "supplier" && service.supplierId !== user.id) {
        return send(res, 403, { error: "forbidden" });
      }
      if (user.role !== "supplier" && !isOps(user)) {
        return send(res, 403, { error: "forbidden" });
      }
      return send(res, 200, { service: summarizeService(service, store) });
    }

    if (req.method === "PATCH" && /^\/supplier-services\/[^/]+$/.test(pathname)) {
      const sid = pathname.split("/")[2];
      const service = (store.supplierServices || []).find((s) => s.id === sid);
      if (!service) return send(res, 404, { error: "service_not_found" });

      // suppliers edit own; ops may only use dedicated suspend/verify endpoints for state
      if (user.role === "supplier") {
        if (service.supplierId !== user.id) return send(res, 403, { error: "forbidden" });
        if (service.state === "withdrawn") return send(res, 409, { error: "service_withdrawn" });
      } else if (!isOps(user)) {
        return send(res, 403, { error: "forbidden" });
      }

      const body = await readBody(req);
      // Suppliers cannot invent taxonomy codes
      const checkBody = {
        categoryCode: body.categoryCode,
        materialCodes: body.materialCodes,
        finishCodes: body.finishCodes,
        zones: body.zones,
      };
      // only validate fields present
      const toValidate = {};
      if (body.categoryCode != null) toValidate.categoryCode = body.categoryCode;
      if (body.materialCodes != null) toValidate.materialCodes = body.materialCodes;
      if (body.finishCodes != null) toValidate.finishCodes = body.finishCodes;
      if (body.zones != null) toValidate.zones = body.zones;
      const bad = validateTaxonomyRefs(store, toValidate);
      if (bad) return send(res, 400, bad);
      const referenceRateMinor = body.referenceRateMinor == null ? null : Number(body.referenceRateMinor);
      const duration = body.turnaroundMinutes != null || body.turnaroundDays != null || body.turnaroundHours != null
        ? productionDuration(body, service, "turnaround", shopProductionDayMinutes(store, service.supplierId), "invalid_service") : null;
      const turnaroundHours = duration?.turnaroundHours;
      if (
        (referenceRateMinor != null && (!Number.isSafeInteger(referenceRateMinor) || referenceRateMinor < 0)) ||
        (turnaroundHours != null && (!Number.isFinite(turnaroundHours) || turnaroundHours <= 0))
      ) {
        return send(res, 400, {
          error: "invalid_service",
          message: "referenceRateMinor must be a non-negative integer and turnaroundHours must be a positive integer.",
        });
      }

      const paramKeys = [
        "sizeMin",
        "sizeMax",
        "qtyMin",
        "qtyMax",
        "pricingBasis",
        "referenceRateMinor",
        "capacityDaily",
        "capacityWeekly",
        "equipmentNotes",
      ];
      const prevCategory = service.categoryCode;
      const prevMaterials = [...(service.materialCodes || [])];

      if (user.role === "supplier") {
        if (body.categoryCode != null && body.categoryCode !== service.categoryCode) keepStopBeforeShopChange(store, service, now());
        if (body.categoryCode != null) service.categoryCode = body.categoryCode;
        if (body.materialCodes != null) service.materialCodes = body.materialCodes;
        if (body.finishCodes != null) service.finishCodes = body.finishCodes;
        if (body.productFamilyIds != null) service.productFamilyIds = body.productFamilyIds;
        if (body.zones != null) service.zones = body.zones;
        for (const k of paramKeys) {
          if (body[k] != null) {
            if (["qtyMin", "qtyMax", "referenceRateMinor", "turnaroundHours", "capacityDaily", "capacityWeekly"].includes(k)) {
              service[k] = Number(body[k]);
            } else {
              service[k] = body[k];
            }
          }
        }
        if (duration) {
          Object.assign(service, duration);
          service.standardTurnaroundDays = duration.turnaroundDays;
          service.standardTurnaroundMinutes = duration.turnaroundMinutes;
          service.standardTurnaroundHours = duration.turnaroundHours;
        }
        // Capability expansion on a live service requires re-verification
        const categoryChanged = body.categoryCode != null && body.categoryCode !== prevCategory;
        const materialsExpanded =
          Array.isArray(body.materialCodes) &&
          body.materialCodes.some((c) => !prevMaterials.includes(c));
        if (service.state === "live" && (categoryChanged || materialsExpanded)) {
          service.state = "pending_verification";
          service.verifiedAt = null;
          service.verifiedBy = null;
        }
        // Routine param edits on live stay live (blueprint: within verified envelope)
      } else if (isOps(user)) {
        // ops can annotate notes fields only via PATCH; state changes use action routes
        if (body.equipmentNotes != null) service.equipmentNotes = body.equipmentNotes;
      }

      service.updatedAt = now();
      audit(store, {
        actor: user,
        action: "supplier_service.update",
        entityType: "supplier_service",
        entityId: service.id,
        detail: { state: service.state },
      });
      await save(store);
      return send(res, 200, { service: summarizeService(service, store) });
    }

    if (req.method === "POST" && /^\/supplier-services\/[^/]+\/submit$/.test(pathname)) {
      if (user.role !== "supplier") return send(res, 403, { error: "forbidden" });
      const sid = pathname.split("/")[2];
      const service = (store.supplierServices || []).find((s) => s.id === sid);
      if (!service) return send(res, 404, { error: "service_not_found" });
      if (service.supplierId !== user.id) return send(res, 403, { error: "forbidden" });
      if (!["draft", "suspended", "withdrawn"].includes(service.state) && service.state !== "pending_verification") {
        // allow re-submit from draft or after suspension (reactivate path uses submit after draft-like)
      }
      if (service.state === "live") return send(res, 409, { error: "already_live" });
      if (service.state === "withdrawn") {
        // re-activation after withdraw needs verification
        service.withdrawnAt = null;
      }
      if (service.state === "suspended") {
        // re-activation after suspension requires verification (blueprint)
        keepStopBeforeShopChange(store, service, now());
        service.suspendedAt = null;
        service.suspendedBy = null;
        service.suspendReason = null;
      }
      service.state = "pending_verification";
      service.updatedAt = now();
      audit(store, {
        actor: user,
        action: "supplier_service.submit",
        entityType: "supplier_service",
        entityId: service.id,
      });
      await save(store);
      return send(res, 200, { service: summarizeService(service, store) });
    }

    if (req.method === "POST" && /^\/supplier-services\/[^/]+\/verify$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const sid = pathname.split("/")[2];
      const service = (store.supplierServices || []).find((s) => s.id === sid);
      if (!service) return send(res, 404, { error: "service_not_found" });
      const owner = store.users.find((u) => u.id === service.supplierId);
      if (!owner || !supplierCanWork(store, owner.id)) {
        const approval = (store.approvalCases || []).find((c) => c.userId === owner?.id && c.kind === "supplier");
        return send(res, 409, { error: "supplier_not_approved", verificationStatus: approval?.status || owner?.verificationStatus || null });
      }
      if (service.state === "withdrawn") return send(res, 409, { error: "service_withdrawn" });
      const body = await readBody(req);
      service.state = "live";
      service.verifiedAt = now();
      service.verifiedBy = user.id;
      service.suspendedAt = null;
      service.suspendedBy = null;
      service.suspendReason = null;
      delete service.approvalSuspensionPreviousState;
      delete service.approvalSuspensionCaseId;
      service.updatedAt = now();
      clearServiceStop(store, service, { at: service.updatedAt, actorId: user.id });
      audit(store, {
        actor: user,
        action: "supplier_service.verify",
        entityType: "supplier_service",
        entityId: service.id,
        reason: body.reason || null,
      });
      await save(store);
      return send(res, 200, { service: summarizeService(service, store) });
    }

    if (req.method === "POST" && /^\/supplier-services\/[^/]+\/suspend$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const sid = pathname.split("/")[2];
      const service = (store.supplierServices || []).find((s) => s.id === sid);
      if (!service) return send(res, 404, { error: "service_not_found" });
      const body = await readBody(req);
      if (!body.reason) return send(res, 400, { error: "reason_required" });
      // Suspended on its own now, so an account restore no longer brings it back.
      delete service.approvalSuspensionPreviousState;
      delete service.approvalSuspensionCaseId;
      service.state = "suspended";
      service.suspendedAt = now();
      service.suspendedBy = user.id;
      service.suspendReason = body.reason;
      service.updatedAt = now();
      recordServiceStop(store, service, { at: service.updatedAt, actorId: user.id, reason: body.reason });
      audit(store, {
        actor: user,
        action: "supplier_service.suspend",
        entityType: "supplier_service",
        entityId: service.id,
        reason: body.reason,
      });
      await save(store);
      return send(res, 200, { service: summarizeService(service, store) });
    }

    if (req.method === "POST" && /^\/supplier-services\/[^/]+\/withdraw$/.test(pathname)) {
      if (user.role !== "supplier") return send(res, 403, { error: "forbidden" });
      const sid = pathname.split("/")[2];
      const service = (store.supplierServices || []).find((s) => s.id === sid);
      if (!service) return send(res, 404, { error: "service_not_found" });
      if (service.supplierId !== user.id) return send(res, 403, { error: "forbidden" });
      // Withdrawal never cancels in-flight orders — only removes from new matching
      keepStopBeforeShopChange(store, service, now());
      service.state = "withdrawn";
      service.withdrawnAt = now();
      service.updatedAt = now();
      audit(store, {
        actor: user,
        action: "supplier_service.withdraw",
        entityType: "supplier_service",
        entityId: service.id,
      });
      await save(store);
      return send(res, 200, { service: summarizeService(service, store) });
    }

    // ---- matching support ----
    if (req.method === "GET" && /^\/orders\/[^/]+\/eligible-suppliers$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const orderId = pathname.split("/")[2];
      const order = store.orders.find((o) => o.id === orderId);
      if (!order) return send(res, 404, { error: "order_not_found" });
      const result = eligibleSuppliersForOrder(store, order);
      return send(res, 200, {
        orderId: order.id,
        orderState: order.state,
        productId: order.productId,
        productFamily: result.product?.family || null,
        zone: order.zone,
        material: order.material || null,
        quantity: order.quantity,
        candidates: result.candidates,
      });
    }

    // ---- claims ----
    if (req.method === "GET" && pathname === "/claims") {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      let list = store.claims || [];
      const orderId = url.searchParams.get("orderId");
      const status = url.searchParams.get("status");
      if (orderId) list = list.filter((c) => c.orderId === orderId);
      if (status) list = list.filter((c) => c.status === status);
      list = [...list].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      return send(res, 200, staffPageBody(store, url, { claims: list }));
    }

    if (req.method === "POST" && pathname === "/claims") {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const body = await readBody(req);
      if (!body.orderId || !body.reason) {
        return send(res, 400, { error: "invalid_claim", need: "orderId, reason" });
      }
      const order = store.orders.find((o) => o.id === body.orderId);
      if (!order) return send(res, 404, { error: "order_not_found" });
      const ts = now();
      const claim = {
        id: id("clm"),
        orderId: order.id,
        raisedBy: user.id,
        reason: body.reason,
        status: body.hold === false ? "open" : "payout_held",
        holdReason: body.hold === false ? null : body.reason,
        releaseReason: null,
        heldAt: body.hold === false ? null : ts,
        heldBy: body.hold === false ? null : user.id,
        releasedAt: null,
        releasedBy: null,
        createdAt: ts,
        updatedAt: ts,
        issueId: null,
        timeline: [{ at: ts, action: body.hold === false ? "raised" : "raised_and_held", by: actorUserId(user), note: body.reason }],
      };
      store.claims.push(claim);
      order.payoutHold = claim.status === "payout_held";
      order.updatedAt = ts;
      order.timeline.push({
        at: ts,
        state: order.state,
        by: actorUserId(user),
        note: claim.status === "payout_held" ? `Claim raised; payout held: ${body.reason}` : `Claim raised: ${body.reason}`,
      });
      audit(store, {
        actor: user,
        action: "claim.raise",
        entityType: "claim",
        entityId: claim.id,
        orderId: order.id,
        reason: body.reason,
        detail: { status: claim.status },
      });
      if (claim.status === "payout_held") {
        notifyShopPayoutHeld(store, order, { createId: id, at: ts });
      }
      queueOrderInvalidate(store, order, ["payouts", "orders"]);
      queueInvalidate(store, { resource: "claims", id: claim.id, supplierId: order.supplierId });
      await save(store);
      return send(res, 201, { claim });
    }

    if (req.method === "GET" && /^\/claims\/[^/]+$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const cid = pathname.split("/")[2];
      const claim = (store.claims || []).find((c) => c.id === cid);
      if (!claim) return send(res, 404, { error: "claim_not_found" });
      return send(res, 200, { claim });
    }

    if (req.method === "POST" && /^\/claims\/[^/]+\/hold$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const cid = pathname.split("/")[2];
      const claim = (store.claims || []).find((c) => c.id === cid);
      if (!claim) return send(res, 404, { error: "claim_not_found" });
      const body = await readBody(req);
      if (!body.reason) return send(res, 400, { error: "reason_required" });
      if (claim.status === "released" || claim.status === "resolved") {
        return send(res, 409, { error: "claim_closed", status: claim.status });
      }
      const ts = now();
      claim.status = "payout_held";
      claim.holdReason = body.reason;
      claim.heldAt = ts;
      claim.heldBy = user.id;
      claim.updatedAt = ts;
      claim.timeline.push({ at: ts, action: "hold", by: actorUserId(user), note: body.reason });
      const order = store.orders.find((o) => o.id === claim.orderId);
      if (order) {
        order.payoutHold = true;
        order.updatedAt = ts;
        order.timeline.push({ at: ts, state: order.state, by: actorUserId(user), note: `Payout held: ${body.reason}` });
      }
      audit(store, {
        actor: user,
        action: "claim.hold",
        entityType: "claim",
        entityId: claim.id,
        orderId: claim.orderId,
        reason: body.reason,
      });
      if (order) notifyShopPayoutHeld(store, order, { createId: id, at: ts });
      queueInvalidate(store, { resource: "payouts", id: claim.orderId, supplierId: order?.supplierId });
      queueInvalidate(store, { resource: "claims", id: claim.id, supplierId: order?.supplierId });
      await save(store);
      return send(res, 200, { claim });
    }

    if (req.method === "POST" && /^\/claims\/[^/]+\/release$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const cid = pathname.split("/")[2];
      const claim = (store.claims || []).find((c) => c.id === cid);
      if (!claim) return send(res, 404, { error: "claim_not_found" });
      const body = await readBody(req);
      if (!body.reason) return send(res, 400, { error: "reason_required" });
      const ts = now();
      claim.status = "released";
      claim.releaseReason = body.reason;
      claim.releasedAt = ts;
      claim.releasedBy = user.id;
      claim.updatedAt = ts;
      claim.timeline.push({ at: ts, action: "release", by: actorUserId(user), note: body.reason });
      const order = store.orders.find((o) => o.id === claim.orderId);
      if (order) {
        // clear hold only if no other active hold claims
        const other = (store.claims || []).some(
          (c) => c.id !== claim.id && c.orderId === order.id && (c.status === "open" || c.status === "payout_held"),
        );
        order.payoutHold = other || Boolean(paymentDispute(store, order));
        order.updatedAt = ts;
        order.timeline.push({ at: ts, state: order.state, by: actorUserId(user), note: `Payout hold released: ${body.reason}` });
      }
      audit(store, {
        actor: user,
        action: "claim.release",
        entityType: "claim",
        entityId: claim.id,
        orderId: claim.orderId,
        reason: body.reason,
      });
      queueInvalidate(store, { resource: "payouts", id: claim.orderId, supplierId: order?.supplierId });
      queueInvalidate(store, { resource: "claims", id: claim.id, supplierId: order?.supplierId });
      await save(store);
      return send(res, 200, { claim });
    }

    // ---- issues (global configurable window) ----
    if (req.method === "GET" && pathname === "/issues") {
      let list = store.issues || [];
      if (user.role === "client") {
        list = list.filter((i) => i.clientId === user.id);
      } else if (user.role === "supplier") {
        // suppliers see issues on their orders only
        const myOrderIds = new Set((store.orders || []).filter((o) => o.supplierId === user.id && supplierArtworkReleased(o)).map((o) => o.id));
        list = list.filter((i) => myOrderIds.has(i.orderId));
      } else if (!isOps(user)) {
        return send(res, 403, { error: "forbidden" });
      }
      const orderId = url.searchParams.get("orderId");
      const status = url.searchParams.get("status");
      if (orderId) list = list.filter((i) => i.orderId === orderId);
      if (status) list = list.filter((i) => i.status === status);
      list = [...list].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1));
      return send(res, 200, staffPageBody(store, url, { issues: list.map(issue => publicIssue(issue, user)) }));
    }

    /**
     * What the client thought of the work.
     *
     * Three scores, because they are three different experiences and an order
     * that came out beautifully a day late should be able to say so. Only the
     * quality star reaches matching: speed is measured from whether the shop hit
     * its own date, and marking a shop down for a price printed on its listing
     * would count the same thing twice.
     *
     * Asked once the order is finished and the issue window has closed, so a
     * rating is never a bargaining chip in an open dispute. Express is the
     * exception: its rating pops up right after pickup or delivery
     * (docs/ORDER_TRACKING_API.md#rating-after-pickup).
     */
    if (req.method === "POST" && /^\/orders\/[^/]+\/review$/.test(pathname)) {
      const orderId = pathname.split("/")[2];
      const order = store.orders.find((candidate) => candidate.id === orderId);
      if (!order) return send(res, 404, { error: "order_not_found" });
      if (user.role !== "client" || order.clientId !== user.id) {
        return send(res, 403, {
          error: "forbidden",
          message: "Only the client who placed this order can rate it.",
        });
      }
      if (!ratingAllowed(order)) {
        return send(res, 409, {
          error: "order_not_complete",
          message: "You can rate this once the order is finished and the issue window has closed.",
          state: order.state,
        });
      }
      if (!order.supplierId) {
        return send(res, 409, { error: "order_has_no_shop", message: "This order was never run by a shop." });
      }
      store.shopReviews ||= [];
      if (store.shopReviews.some((row) => row.orderId === order.id)) {
        return send(res, 409, {
          error: "already_rated",
          message: "You have already rated this order.",
        });
      }
      const body = await readBody(req);
      const scores = {};
      for (const field of ["qualityStars", "speedStars", "valueStars"]) {
        const value = body[field];
        if (!Number.isInteger(value) || value < 1 || value > 5) {
          return send(res, 400, {
            error: "invalid_rating",
            message: "Give each of quality, speed and value a whole number of stars from 1 to 5.",
            field,
          });
        }
        scores[field] = value;
      }
      const tags = ratingTags(body.tags, scores.qualityStars);
      const comment = body.comment == null ? null : String(body.comment).trim();
      if (comment && comment.length > 2_000) {
        return send(res, 400, { error: "invalid_rating", message: "Keep a comment under 2,000 characters.", field: "comment" });
      }
      const at = now();
      const review = {
        id: id("rev"),
        orderId: order.id,
        supplierId: order.supplierId,
        clientId: user.id,
        qualityStars: scores.qualityStars,
        speedStars: scores.speedStars,
        valueStars: scores.valueStars,
        comment: comment || null,
        tags,
        createdAt: at,
      };
      store.shopReviews.push(review);
      if(order.orderType==='express' && review.qualityStars<=2) notifyAdmins(store,'express_low_rating','Low Express rating',order,`express-rating:${review.id}`,{createId:id,at});
      audit(store, {
        actor: user,
        action: "order.rated",
        entityType: "order",
        entityId: order.id,
        orderId: order.id,
        detail: { supplierId: order.supplierId, qualityStars: review.qualityStars },
      });
      await save(store);
      return send(res, 201, { review: { ...review, tags: reviewTags(review), comment: visibleReviewComment(review.comment, reviewPrivateLabels(store, review.supplierId)) } });
    }

    if (req.method === "POST" && /^\/orders\/[^/]+\/issues$/.test(pathname)) {
      if (user.role !== "client") return send(res, 403, { error: "forbidden" });
      const orderId = pathname.split("/")[2];
      const order = store.orders.find((o) => o.id === orderId);
      if (!order) return send(res, 404, { error: "order_not_found" });
      if (order.clientId !== user.id) return send(res, 403, { error: "forbidden" });
      if (
        order.state !== "issue_window_open" ||
        !order.issueWindowExpiresAt ||
        new Date(order.issueWindowExpiresAt).getTime() <= Date.now()
      ) {
        return send(res, 409, {
          error: "issue_window_closed",
          message: "The issue-reporting window has ended. Contact Operations if this order still needs review.",
          state: order.state,
          issueWindowExpiresAt: order.issueWindowExpiresAt || null,
        });
      }
      const body = await readBody(req);
      const description = body.description || body.reason;
      if (typeof description !== 'string' || !description.trim() || description.length > 2000) {
        return send(res, 400, { error: "invalid_issue", need: "description" });
      }
      const existing = openIssueOnOrder(store, order.id);
      if (existing) return send(res, 409, { error: "issue_already_open", issueId: existing.id });

      const photos = problemPhotos(store, user, body);
      const ts = now();
      const issue = {
        id: id("iss"),
        orderId: order.id,
        clientId: user.id,
        description: description.trim(),
        kind: body.problemType || body.kind || "material_quality",
        version: 1,
        photoFileIds: photos.map(file => file.fileId),
        evidenceSnapshot: gatherIssueEvidence(store, order, photos, ts),
        status: "open",
        consequence: "payout_hold",
        claimId: null,
        createdAt: ts,
        updatedAt: ts,
        resolvedAt: null,
        resolvedBy: null,
        resolution: null,
      };

      // Timely issue freezes payout — create claim hold automatically
      const claim = {
        id: id("clm"),
        orderId: order.id,
        raisedBy: user.id,
        reason: `Client issue report: ${issue.description}`,
        status: "payout_held",
        holdReason: `Auto-hold from issue ${issue.id}`,
        releaseReason: null,
        heldAt: ts,
        heldBy: "system",
        releasedAt: null,
        releasedBy: null,
        createdAt: ts,
        updatedAt: ts,
        issueId: issue.id,
        timeline: [{ at: ts, action: "auto_hold_from_issue", by: "system", note: issue.description }],
      };
      issue.claimId = claim.id;
      for (const file of photos) {
        file.references ||= [];
        file.references.push({ type: "order", id: order.id, field: `issue:${issue.id}` });
      }
      store.issues.push(issue);
      store.claims.push(claim);
      order.payoutHold = true;
      order.updatedAt = ts;
      order.timeline.push({
        at: ts,
        state: order.state,
        by: actorUserId(user),
        note: `Material issue reported: ${issue.description}`,
      });
      audit(store, {
        actor: user,
        action: "issue.report",
        entityType: "issue",
        entityId: issue.id,
        orderId: order.id,
        detail: { kind: issue.kind, claimId: claim.id, evidenceVersion: issue.evidenceSnapshot.version,
          evidenceFileIds: issue.evidenceSnapshot.files.map(file => file.fileId) },
        reason: issue.description,
      });
      notifyShopPayoutHeld(store, order, { createId: id, at: ts });
      notifyOpsIssueReported(store, order, { createId: id, at: ts });
      queueOrderInvalidate(store, order, ["orders", "claims"]);
      if (order.deliveryEvidence?.riderId) queueInvalidate(store, { resource: 'payouts', id: order.id, userIds: [order.deliveryEvidence.riderId] });
      await save(store);
      return send(res, 201, { issue: publicIssue(issue, user), claim });
    }

    /*
      The client saying the delivery is fine. Ends the issue window now rather
      than on the clock -- the same completion the expiry sweep performs, with
      the client's name on the timeline. Refused while a report is open.
    */
    if (req.method === "POST" && /^\/orders\/[^/]+\/confirm$/.test(pathname)) {
      if (user.role !== "client") return send(res, 403, { error: "forbidden" });
      const orderId = pathname.split("/")[2];
      const order = store.orders.find((o) => o.id === orderId);
      if (!order) return send(res, 404, { error: "order_not_found" });
      if (order.clientId !== user.id) return send(res, 403, { error: "forbidden" });
      const ts = now();
      if (order.orderType === "scan_copy" && !order.scanCopy?.originalReturnedAt) {
        return send(res, 409, {
          error: "scan_copy_original_return_required",
          message: "Original returned must be confirmed before closing this paper-original order.",
        });
      }
      try {
        confirmIssueWindow(store, order, user, ts);
      } catch (error) {
        if (error?.name === "OperationalError") {
          return send(res, error.status, { error: error.code, message: error.message, ...error.details });
        }
        throw error;
      }
      if (order.orderType === "scan_copy" && order.state === "completed") {
        markScanCopyScanDeleted(store, order, { at: ts, id, actor: user, audit });
      }
      notifyOrderParties(store, order, { createId: id, at: ts });
      audit(store, {
        actor: user,
        action: "order.confirm_delivery",
        entityType: "order",
        entityId: order.id,
        orderId: order.id,
        detail: { state: order.state },
        reason: "Client confirmed the order arrived with no problems",
      });
      queueOrderInvalidate(store, order, ["orders", "claims"]);
      await save(store);
      return send(res, 200, { order: await publicOrder(order, user, store) });
    }

    if (req.method === "GET" && /^\/issues\/[^/]+$/.test(pathname)) {
      const iid = pathname.split("/")[2];
      const issue = (store.issues || []).find((i) => i.id === iid);
      if (!issue) return send(res, 404, { error: "issue_not_found" });
      if (user.role === "client" && issue.clientId !== user.id) return send(res, 403, { error: "forbidden" });
      if (user.role === "supplier") {
        const order = store.orders.find((o) => o.id === issue.orderId);
        if (!order || order.supplierId !== user.id) return send(res, 403, { error: "forbidden" });
      } else if (user.role === "rider") {
        return send(res, 403, { error: "forbidden" });
      } else if (!isOps(user) && user.role !== "client" && user.role !== "supplier") {
        return send(res, 403, { error: "forbidden" });
      }
      return send(res, 200, { issue: publicIssue(issue, user) });
    }

    if (req.method === "POST" && /^\/issues\/[^/]+\/resolve$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const iid = pathname.split("/")[2];
      const issue = (store.issues || []).find((i) => i.id === iid);
      if (!issue) return send(res, 404, { error: "issue_not_found" });
      if (issue.status === "resolved" || issue.status === "dismissed") {
        return send(res, 409, { error: "issue_closed", status: issue.status });
      }
      const body = await readBody(req);
      const ts = now();
      if (issue.faultDecision?.status === 'awaiting_approval') return send(res, 409, { error: 'fault_approval_pending' });
      if (issue.faultDecision && body.expectedVersion !== issue.version) return send(res, 409, { error: 'issue_stale', currentVersion: issue.version });
      issue.version = (issue.version || 1) + 1;
      issue.status = body.status === "dismissed" ? "dismissed" : "resolved";
      issue.resolution = body.resolution || body.reason || "";
      issue.resolvedAt = ts;
      issue.resolvedBy = user.id;
      issue.updatedAt = ts;
      const order = store.orders.find((o) => o.id === issue.orderId);
      if (order) {
        if (order.cash && issue.status==='resolved' && issue.faultDecision?.fault!=='client'
          && ['reprint','replacement'].includes(issue.faultDecision?.remedy)) restoreVoucherForRefund(store,order,
          {id,at:ts,actorId:user.id,clientCaused:false,reason:issue.resolution});
        order.timeline.push({
          at: ts,
          state: order.state,
          by: actorUserId(user),
          note: `Issue ${issue.status}: ${issue.resolution}`,
        });
        order.updatedAt = ts;
      }
      if (order?.heldPaymentVersion === 1 && !paymentDispute(store, order)) {
        order.payoutHold = store.claims.some(c => c.orderId === order.id && ['open', 'payout_held'].includes(c.status));
      }
      // Optionally release linked claim if requested
      if (body.releasePayout && issue.claimId) {
        const claim = (store.claims || []).find((c) => c.id === issue.claimId);
        if (claim && (claim.status === "open" || claim.status === "payout_held")) {
          claim.status = "released";
          claim.releaseReason = body.resolution || "Issue resolved";
          claim.releasedAt = ts;
          claim.releasedBy = user.id;
          claim.updatedAt = ts;
          claim.timeline.push({ at: ts, action: "release", by: actorUserId(user), note: claim.releaseReason });
          if (order) {
            const other = (store.claims || []).some(
              (c) => c.id !== claim.id && c.orderId === order.id && (c.status === "open" || c.status === "payout_held"),
            );
            order.payoutHold = other || Boolean(paymentDispute(store, order));
          }
        }
      }
      audit(store, {
        actor: user,
        action: "issue.resolve",
        entityType: "issue",
        entityId: issue.id,
        orderId: issue.orderId,
        reason: issue.resolution,
        detail: { status: issue.status, releasePayout: Boolean(body.releasePayout) },
      });
      if (order) queueOrderInvalidate(store, order, ["orders", "claims"]);
      else queueInvalidate(store, { resource: "claims", id: issue.orderId });
      if (order?.deliveryEvidence?.riderId) queueInvalidate(store, { resource: 'payouts', id: order.id, userIds: [order.deliveryEvidence.riderId] });
      await save(store);
      return send(res, 200, { issue: publicIssue(issue, user) });
    }

    // ---- pickup escalations ----
    if (req.method === "GET" && pathname === "/escalations") {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      let list = store.escalations || [];
      const status = url.searchParams.get("status");
      const orderId = url.searchParams.get("orderId");
      if (status) list = list.filter((item) => item.status === status);
      if (orderId) list = list.filter((item) => item.orderId === orderId);
      return send(res, 200, staffPageBody(store, url, {
        escalations: [...list].sort((a, b) => (a.createdAt < b.createdAt ? 1 : -1)),
      }));
    }

    if (req.method === "POST" && /^\/escalations\/[^/]+\/resolve$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const escalationId = pathname.split("/")[2];
      const escalation = (store.escalations || []).find((item) => item.id === escalationId);
      if (!escalation) return send(res, 404, { error: "escalation_not_found" });
      if (escalation.status !== "open") {
        return send(res, 409, {
          error: "escalation_closed",
          message: "This pickup escalation is already resolved. Refresh the escalation list before taking action.",
        });
      }
      const body = await readBody(req);
      const resolution = String(body.resolution || "").trim();
      if (!resolution) {
        return send(res, 400, {
          error: "resolution_required",
          message: "Record the instruction given to the rider before resolving this pickup escalation.",
        });
      }
      const resolvedAt = now();
      escalation.status = "resolved";
      escalation.resolution = resolution;
      escalation.resolvedAt = resolvedAt;
      escalation.resolvedBy = user.id;
      const order = store.orders.find((candidate) => candidate.id === escalation.orderId);
      if (order) {
        order.pickupChecklist.status = "escalation_resolved";
        order.updatedAt = resolvedAt;
        order.timeline.push({
          at: resolvedAt,
          state: order.state,
          by: actorUserId(user),
          note: `Pickup escalation resolved; repeat all six checks: ${resolution}`,
        });
        store.notifications.push({
          id: id("ntf"),
          userId: escalation.riderId,
          type: "pickup_escalation_resolved",
          appRole: "rider",
          orderId: order.id,
          title: "Repeat the pickup quality check",
          body: resolution,
          read: false,
          at: resolvedAt,
        });
      }
      audit(store, {
        actor: user,
        action: "pickup_escalation.resolve",
        entityType: "escalation",
        entityId: escalation.id,
        orderId: escalation.orderId,
        reason: resolution,
      });
      queueInvalidate(store, {
        resource: "escalations",
        id: escalation.id,
        riderId: escalation.riderId,
      });
      if (order) queueOrderInvalidate(store, order, ["orders"]);
      await save(store);
      return send(res, 200, { escalation, order: await publicOrder(order, user, store) });
    }

    if (req.method === "POST" && pathname === "/funnel-events") {
      if (!user || user.role !== "client") return send(res, 403, { error: "forbidden" });
      if (tooManyRequests(`funnel-event:${user.id}`, FUNNEL_BURST.limit, FUNNEL_BURST.windowMs)) {
        return send(res, 429, { error: "too_many_funnel_events", message: "Too many funnel events from this account. Wait a few minutes." });
      }
      const body = await readBody(req);
      let event;
      try {
        assertFunnelBody(body);
        event = buildFunnelEvent(body, user, now(), id("fun"));
      } catch (error) {
        return send(res, error.status || 400, { error: error.code || "invalid_funnel_event" });
      }
      try {
        // The domain lock serialises this check with the insert, so a twin cannot slip in between.
        const recent = await recentFunnelState(database, event);
        if (recent.duplicate) return send(res, 200, { ...recent.duplicate, duplicate: true });
        if (recent.today >= FUNNEL_DAILY_LIMIT) {
          return send(res, 429, { error: "funnel_event_daily_limit", message: "This account has sent the most funnel events allowed for one day." });
        }
        await insertFunnelEvent(database, event);
      } catch {
        return send(res, 500, { error: "funnel_event_not_stored" });
      }
      return send(res, 201, { id: event.id, at: event.at });
    }

    if (req.method === "GET" && pathname === "/admin/pricing") {
      if (!isSuper(user)) return send(res, 403, { error: "forbidden" });
      try {
        return send(res, 200, await readPricingDashboard(database, {
          orders: store.orders || [],
          lines: store.orderLineItems || [],
          catalog: (store.catalogItems || []).filter(item => !isQuoteListing(item)),
          users: store.users || [],
          audit: store.auditLog || [],
          auditActivity: store.pricingAuditActivity,
          readContext: store.pricingReadContext,
          refundRequests: store.refundRequests || [],
          refunds: store.refundSettlements || [],
          settings: store.settings || {},
          version: store.version,
          query: Object.fromEntries(url.searchParams.entries()),
          now: now(),
        }));
      } catch (error) {
        if (error?.status === 400 && error.code) return send(res, 400, { error: error.code, message: error.message });
        throw error;
      }
    }

    // ---- audit trail ----
    const auditOrderId = /^\/orders\/([^/]+)\/audit$/.exec(pathname)?.[1];
    if (req.method === 'GET' && (pathname === '/audit' || auditOrderId)) {
      if (!isOps(user)) return send(res, 403, { error: 'forbidden' });
      if (auditOrderId && !store.orders.some(order => order.id === auditOrderId)) return send(res, 404, { error: 'order_not_found' });
      const result = await readAudit(database, user, url.searchParams, auditOrderId);
      res.setHeader('Cache-Control', 'private, no-store');
      if (result.csv != null) {
        res.writeHead(200, { ...res.gridgoCorsHeaders, 'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="gridgo-audit.csv"', 'X-Content-Type-Options': 'nosniff',
          'Access-Control-Expose-Headers': 'X-Request-Id, Server-Timing, X-Next-Offset, Date', 'X-Next-Offset': result.nextOffset == null ? '' : String(result.nextOffset) });
        return res.end(result.csv);
      }
      return send(res, result.status, result.body);
    }

    // ---- supplier payout milestones ----
    if(req.method==='POST' && (/^\/orders\/[^/]+\/milestones\/[^/]+\/cancel-reservation$/.test(pathname)||/^\/orders\/[^/]+\/payout-reservations\/(cancel|reconcile)$/.test(pathname))) {
      if(!isOps(user))return send(res,403,{error:'forbidden'});
      const order=store.orders.find(o=>o.id===pathname.split('/')[2]);if(!order)return send(res,404,{error:'order_not_found'});
      const body=await readBody(req);
      const unknown=pathname.endsWith('/reconcile')&&body.outcome==='unknown',paid=pathname.endsWith('/reconcile')&&body.outcome==='paid';
      if(activeShopTransferForKey(store,body.payoutKey||`stage:${order.id}:${pathname.split('/')[4]}`))return send(res,409,{error:'shop_money_transfer_route_required'});
      if(pathname.endsWith('/reconcile')&&!['unknown','not_sent','paid'].includes(body.outcome))return send(res,400,{error:'invalid_verification_transfer_outcome'});
      if((!unknown&&!paid&&body.noFundsSentConfirmed!==true)||typeof body.reason!=='string'||!body.reason.trim())return send(res,400,{error:'verification_reservation_confirmation_required'});
      const code=pathname.split('/')[4],ctx={at:now(),actor:user,id,attemptId:body.attemptId,reason:body.reason.trim()};
      if(paid) {
        assertReviewMoneyAllowed(order);
        const alreadyRecorded=(store.supplierVerificationLedger||[]).some(e=>e.payoutKey===body.payoutKey&&e.kind==='released');
        const result=recordPreparedSupplierTransfer(store,order,{...ctx,payoutKey:body.payoutKey,amountMinor:body.amountMinor,
          fundsSentConfirmed:body.fundsSentConfirmed,paidAt:body.paidAt,reference:paymentReferenceValue(body.reference),receipt:alreadyRecorded?null:resolvePayoutReceipt(store,body.receiptFileId,user)});
        queueOrderInvalidate(store,order,['payouts']);await save(store);return send(res,200,{ok:true,...result});
      }
      const active=verificationReservationsForOrder(store,order),targetKey=pathname.includes('/payout-reservations/')?body.payoutKey:`stage:${order.id}:${code}`;
      const target=active.find(e=>e.payoutKey===targetKey);
      const keys=target?active.filter(e=>e.data.attemptId===target.data.attemptId).map(e=>e.payoutKey):[targetKey];
      if(keys.some(key=>typeof key!=='string'||!(store.supplierVerificationLedger||[]).some(e=>e.orderId===order.id&&e.supplierId===order.supplierId&&e.payoutKey===key)))return send(res,409,{error:'verification_reservation_not_pending'});
      for(const key of new Set(keys))(unknown?markVerificationTransferUnknown:cancelVerificationReservation)(store,order,key,ctx);
      queueOrderInvalidate(store,order,['payouts']);await save(store);return send(res,200,{ok:true});
    }

    if (req.method === "POST" && /^\/orders\/[^/]+\/milestones\/[^/]+\/(prepare|release)$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const parts = pathname.split("/");
      const orderId = parts[2];
      const milestoneCode = parts[4];
      const order = store.orders.find((candidate) => candidate.id === orderId);
      if (!order) return send(res, 404, { error: "order_not_found" });
      assertReviewMoneyAllowed(order);
      const body = await readBody(req);
      const existing=order.payoutMilestones.find(stage=>stage.code===milestoneCode);
      if(activeShopTransferForKey(store,`stage:${order.id}:${milestoneCode}`))return send(res,409,{error:'shop_money_transfer_route_required'});
      if(existing?.status==='released') {
        if(pathname.endsWith('/prepare'))return send(res,200,{payout:{status:'released'},milestone:existing});
        if(verificationReservationsForOrder(store,order).some(e=>e.payoutKey===`stage:${order.id}:${milestoneCode}`))return send(res,409,{error:'verification_transfer_reconciliation_required'});
        const reference=paymentReferenceValue(body.reference);
        if((reference||null)!==(existing.reference||null))return send(res,409,{error:'verification_transfer_reconciliation_required'});
        assertVerificationReplay(store,order,`stage:${order.id}:${milestoneCode}`,{attemptId:body.attemptId,reference,amountMinor:body.amountMinor});
        return send(res,200,{order:await publicOrder(order,user,store),milestone:existing,replayed:true});
      }
      const releasedAt = now();
      releaseMilestone(structuredClone(order),milestoneCode,user,releasedAt,store);
      const finalCode=order.payoutPlanVersion===4?'delivered':order.payoutPlanVersion===2?'issue_window':'retention';
      const extra=milestoneCode===finalCode?changePaymentsFor(store,order).filter(p=>!changePayoutsFor(store,order).some(r=>r.changeId===p.changeId)):[];
      const recording=pathname.endsWith('/release');
      const stagePayout=prepareVerificationPayout(store,order,{key:`stage:${order.id}:${milestoneCode}`,amountMinor:existing.amountMinor,at:releasedAt,actor:user,id,recording,attemptId:body.attemptId});
      const prepared=[stagePayout,...(stagePayout.status==='held'?[]:extra.map(p=>prepareVerificationPayout(store,order,{key:`change:${order.id}:${p.changeId}`,amountMinor:p.principalMinor,at:releasedAt,actor:user,id,recording,attemptId:stagePayout.attemptId,sharedAttempt:true})))];
      const netAmountMinor=prepared.reduce((n,p)=>n+p.netAmountMinor,0);
      const verificationHold=prepared.find(p=>p.status==='held');
      if(pathname.endsWith('/prepare')||verificationHold) {
        queueOrderInvalidate(store,order,['payouts']);await save(store);
        return send(res,verificationHold?202:200,{payout:{status:verificationHold?'held':'ready',netAmountMinor,attemptId:stagePayout.attemptId,payerId:stagePayout.payerId,items:prepared}});
      }
      const amountRequired=extra.length>0||prepared.some(p=>p.beforeVerification||p.recoveryMinor>0)||body.amountMinor!==undefined;
      if(amountRequired && body.amountMinor!==netAmountMinor) return send(res,409,{error:extra.length && !prepared.some(p=>p.recoveryMinor>0)?'supplement_payout_amount_mismatch':'verification_net_payout_amount_required',netAmountMinor});
      // The wallet receipt and its reference are read before the share moves,
      // so a refused screenshot never leaves a released share with no proof.
      const reference = paymentReferenceValue(body.reference);
      const receipt = resolvePayoutReceipt(store, body.receiptFileId, user);
      const milestone = releaseMilestone(order, milestoneCode, user, releasedAt, store);
      if (receipt) bindPayoutReceipt(order, milestone, receipt);
      if (reference) milestone.reference = reference;
      const supplementalAmountMinor = releaseChangePayouts(store, order, milestoneCode,
        { user, reference, receipt, amountMinor: existing.amountMinor+extra.reduce((n,p)=>n+p.principalMinor,0), at: releasedAt, id, audit, verificationOffset:netAmountMinor===0 });
      for(const payout of prepared) completeVerificationPayout(store,order,payout,{at:releasedAt,actor:user,id,transferReference:reference,transferAmountMinor:netAmountMinor});
      order.updatedAt = releasedAt;
      order.timeline.push({
        at: releasedAt,
        state: order.state,
        by: actorUserId(user),
        note: reference
          ? `${milestoneCode} supplier payout milestone released, reference ${reference}`
          : `${milestoneCode} supplier payout milestone released`,
        milestoneCode,
      });
      audit(store, {
        actor: user,
        action: "payout_milestone.release",
        entityType: "order",
        entityId: order.id,
        orderId: order.id,
        detail: {
          milestoneCode,
          supplementalAmountMinor,
          netAmountMinor,
          recoveryMinor:prepared.reduce((n,p)=>n+p.recoveryMinor,0),
          amountMinor: milestone.amountMinor,
          reference: reference || null,
          receiptFileId: receipt?.fileId || null,
        },
        reason: body.note || null,
      });
      /*
       Tell the shop its money moved.

       A shop is told about its jobs at every step and never about its money,
       which is the half it is actually waiting on. The amount is in the
       notification rather than behind it, because "a payout was released" sends
       somebody looking for a figure they already had a right to.
      */
      if (order.supplierId) {
        store.notifications.push({
          id: id("ntf"),
          userId: order.supplierId,
          type: "shop_payout_released",
          appRole: "supplier",
          orderId: order.id,
          title: `${formatMinorPhp(netAmountMinor)} released`,
          body: reference
            ? `${payoutStageLabel(milestoneCode)} was sent, reference ${reference}. Open the payout ledger for the receipt.`
            : `${payoutStageLabel(milestoneCode)} was recorded as released. Open the payout ledger for the recorded details.`,
          read: false,
          at: releasedAt,
        });
      }
      queueOrderInvalidate(store, order, ["payouts"]);
      await save(store);
      return send(res, 200, { order: await publicOrder(order, user, store), milestone,netAmountMinor });
    }

    // ---- manual QR installment payments ----
    if (req.method === "POST" && /^\/orders\/[^/]+\/payments\/(initial|final_online|downpayment|balance)\/submit$/.test(pathname)) {
      if (user.role !== "client") return send(res, 403, { error: "forbidden" });
      const parts = pathname.split("/");
      const orderId = parts[2];
      const installmentCode = paymentCodeForRoute(parts[4]);
      const body = await readBody(req);
      const order = store.orders.find((candidate) => candidate.id === orderId);
      if (!order || order.clientId !== user.id) return send(res, 404, { error: "order_not_found" });
      // A receipt sent into a cancelled order would wait forever: nothing reopens it.
      if (order.state === "cancelled") return sendPaymentOrderCancelled(res, order, installmentCode);
      if (balanceNotRequired(res, order, installmentCode)) return;
      if (body.method !== "qr_manual") {
        return send(res, 400, {
          error: "payment_method_not_allowed",
          message: "Cash on Delivery is unavailable. Choose the digital QR payment method and submit its reference.",
          allowed: ["qr_manual"],
        });
      }
      if (!order.commercialCommittedAt) {
        return send(res, 409, {
          error: "commercial_commitment_required",
          message: "Accept the current final quote before submitting its initial online payment.",
        });
      }
      const installment = order.payments?.[installmentCode];
      if (!installment || !Number.isSafeInteger(installment.amountMinor)) {
        return send(res, 409, {
          error: "final_price_required",
          message: "The final price is not ready. Wait for the supplier assignment notification and refresh the order.",
        });
      }
      if (installmentCode === "initial" && !["awaiting_initial_payment", "initial_payment_review", "awaiting_downpayment", "downpayment_review"].includes(order.state)) {
        return send(res, 409, {
          error: "initial_payment_not_available",
          message: "The initial online payment is not available at this order step. Refresh the order to see the current payment action.",
          state: order.state,
        });
      }
      if(installmentCode==='initial')assertExpressPaymentSubmission(order,now());
      if (
        installmentCode === "final_online" &&
        order.payments?.initial?.status !== "confirmed"
      ) {
        return send(res, 409, {
          error: "initial_payment_not_confirmed",
          message: "Operations must confirm the initial payment before you submit the final online payment.",
        });
      }
      if (["pending_confirmation", "confirmed"].includes(installment.status)) {
        return send(res, 409, {
          error: "payment_already_submitted",
          message: "This installment already has a submitted payment. Refresh the order to see its confirmation status.",
          installment: installmentCode,
          status: installment.status,
        });
      }
      const reference = String(body.reference || "").trim();
      if (!reference) {
        return send(res, 400, {
          error: "payment_reference_required",
          message: "Enter the GCash, Maya, or e-wallet payment reference so Operations can confirm it.",
        });
      }
      let proofFile = null;
      if (body.proofFileId != null) {
        if (typeof body.proofFileId !== "string" || !body.proofFileId.trim()) {
          return send(res, 400, { error: "payment_proof_invalid", message: "Choose an uploaded payment receipt." });
        }
        proofFile = store.files.find((file) => file.fileId === body.proofFileId && file.ownerId === user.id);
        if (!proofFile) return send(res, 404, { error: "file_not_found", message: "Upload your own payment receipt and try again." });
        if (proofFile.purpose !== "payment_proof") return send(res, 400, { error: "payment_proof_invalid", message: "Use a payment receipt upload for this installment." });
        if (proofFile.state !== "ready") return send(res, 409, { error: "file_not_ready", message: "Wait for the receipt upload to finish and try again." });
      }
      assertPaymentProofUnused(store, { orderIds: [order.id], reference, proof: proofFile });
      const submittedAt = now();
      if (proofFile) {
        const field = `payment:${installmentCode}:proof`;
        if (!(proofFile.references || []).some((ref) => ref.type === "order" && ref.id === order.id && ref.field === field)) {
          proofFile.references = [...(proofFile.references || []), { type: "order", id: order.id, field }];
        }
        installment.proofFileId = proofFile.fileId;
      }
      installment.method = "qr_manual";
      installment.status = "pending_confirmation";
      installment.reference = reference;
      installment.submittedAt = submittedAt;
      installment.confirmedAt = null;
      installment.confirmedBy = null;
      installment.confirmationSource = null;
      installment.rejectedAt = null;
      installment.rejectedBy = null;
      installment.rejectionReason = null;
      chooseOnlinePayment(order);
      order.paymentStatus = installmentCode === "initial" ? "initial_payment_pending" : "final_online_pending";
      if (installmentCode === "initial") order.state = "initial_payment_review";
      order.updatedAt = submittedAt;
      order.timeline.push({
        at: submittedAt,
        state: order.state,
        by: actorUserId(user),
        note: `${installmentCode === "initial" ? "Initial online payment" : "Final online payment"} submitted for Operations confirmation`,
      });
      audit(store, {
        actor: user,
        action: `payment.${installmentCode}_submit`,
        entityType: "order",
        entityId: order.id,
        orderId: order.id,
        detail: { amountMinor: installment.amountMinor, method: "qr_manual" },
      });
      notifyOpsPaymentSubmitted(store, order, { createId: id, at: submittedAt });
      queueOrderInvalidate(store, order, ["orders"]);
      await save(store);
      return send(res, 200, { order: await publicOrder(order, user, store) });
    }

    if (req.method === "POST" && /^\/orders\/[^/]+\/payments\/(initial|final_online|downpayment|balance)\/reject$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const parts = pathname.split("/");
      const orderId = parts[2];
      const installmentCode = paymentCodeForRoute(parts[4]);
      const order = store.orders.find((candidate) => candidate.id === orderId);
      if (!order) return send(res, 404, { error: "order_not_found" });
      if (paymentDecisionMovesCancelledOrder(order, installmentCode)) return sendPaymentOrderCancelled(res, order, installmentCode);
      if (balanceNotRequired(res, order, installmentCode)) return;
      const installment = order.payments?.[installmentCode];
      if (installment?.status === "confirmed") {
        return send(res, 409, {
          error: "payment_already_confirmed",
          message: "Operations already accepted this installment, so it cannot be rejected here. Escalate any payment correction for manual reconciliation.",
          installment: installmentCode,
          status: installment.status,
        });
      }
      if (!installment || installment.status !== "pending_confirmation") {
        return send(res, 409, {
          error: "payment_not_pending",
          message: "This installment has no submitted payment waiting for review. Refresh the order before taking action.",
          installment: installmentCode,
          status: installment?.status || null,
        });
      }
      const body = await readBody(req);
      const reason = String(body.reason || "").trim();
      if (!reason) {
        return send(res, 400, {
          error: "payment_rejection_reason_required",
          message: "Explain what is wrong with the submitted payment and tell the client what to correct before resubmitting.",
        });
      }
      const rejectedAt = now();
      let retryBy = null;
      installment.status = "not_submitted";
      installment.reference = null;
      installment.proofFileId = null;
      installment.submittedAt = null;
      installment.confirmedAt = null;
      installment.confirmedBy = null;
      installment.confirmationSource = null;
      installment.rejectedAt = rejectedAt;
      installment.rejectedBy = user.id;
      installment.rejectionReason = reason;
      // A receipt still under review never released the shop, whatever an earlier shop's cash choice says.
      if (installmentCode === "initial" && staleCashRelease(order) && order.state === "payment_authorized" && !recoveryHeld(order)) delete order.expressOrder.paymentRelease;
      if (installmentCode === "initial" && order.expressOrder?.paymentRelease) {
        // The shop already started on the receipt: work continues, handover waits for a new payment.
        order.expressOrder.paymentRelease.receiptRejected = { at: rejectedAt, reason };
        order.paymentStatus = "unpaid";
      } else if (installmentCode === "initial") {
        order.state = order.moneyModelVersion === 3
          ? "awaiting_initial_payment"
          : (order.moneyModelVersion === 1 ? "awaiting_downpayment" : "awaiting_initial_payment");
        order.paymentStatus = "unpaid";
        retryBy = reopenExpressPayWindow(store, order, { at: rejectedAt, id });
      } else {
        order.paymentStatus = "initial_payment_confirmed";
      }
      if (order.shopFailureRefund?.waiting) requestShopFailureRefund(store, order, { actor: user, id, at: rejectedAt });
      order.updatedAt = rejectedAt;
      order.timeline.push({
        at: rejectedAt,
        state: order.state,
        by: actorUserId(user),
        note: `${installmentCode === "initial" ? "Initial online payment" : "Final online payment"} rejected by Operations: ${reason}`,
      });
      audit(store, {
        actor: user,
        action: `payment.${installmentCode}_reject`,
        entityType: "order",
        entityId: order.id,
        orderId: order.id,
        detail: { amountMinor: installment.amountMinor, source: "manual_ops" },
        reason,
      });
      // A failed shop cannot take a replacement receipt. The refund flow
      // sends the cancellation or refund notice instead.
      if (!order.shopFailureRefund) notifyClientPaymentRejected(store, order, { createId: id, at: rejectedAt, reason, retryBy });
      queueOrderInvalidate(store, order, ["orders"]);
      await save(store);
      return send(res, 200, { order: await publicOrder(order, user, store) });
    }

    if (req.method === "POST" && /^\/orders\/[^/]+\/payments\/(initial|final_online|downpayment|balance)\/confirm$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const parts = pathname.split("/");
      const orderId = parts[2];
      const installmentCode = paymentCodeForRoute(parts[4]);
      const order = store.orders.find((candidate) => candidate.id === orderId);
      if (!order) return send(res, 404, { error: "order_not_found" });
      if (paymentDecisionMovesCancelledOrder(order, installmentCode)) return sendPaymentOrderCancelled(res, order, installmentCode);
      if (balanceNotRequired(res, order, installmentCode)) return;
      const installment = order.payments?.[installmentCode];
      if (!installment || installment.status !== "pending_confirmation") {
        return send(res, 409, {
          error: "payment_not_pending",
          message: "This installment has no payment waiting for confirmation. Refresh the order before taking action.",
          installment: installmentCode,
          status: installment?.status || null,
        });
      }
      const body = await readBody(req);
      const confirmedAt = now();
      if (installmentCode === 'initial') confirmVoucher(store, [order], { id, at: confirmedAt, actorId: actorUserId(user) });
      const previousState = order.state;
      installment.status = "confirmed";
      installment.confirmedAt = confirmedAt;
      installment.confirmedBy = user.id;
      installment.confirmationSource = "manual_ops";
      markReviewPayment(order, installment);
      if (installmentCode === "initial") {
        // A cart checkout is paid before anything is checked, so confirming the
        // transfer hands the order to quality control rather than to the shop.
        // Older orders were quoted and approved long before payment, so for
        // them a confirmed payment really is the last gate.
        // An accept-first receipt under the instant limit already let the shop start.
        if (order.orderType === "scan_copy") {
          onScanCopyPaymentConfirmed(store, order, { at: confirmedAt, id, audit, actor: user });
        } else {
          order.state = order.expressOrder?.paymentRelease ? order.state
            : order.expressOrder?.paymentTiming==='after_acceptance'&&order.shopAcceptance?.status==='accepted'&&order.fileCheck?.status==='passed'
            ? 'payment_authorized' : order.moneyModelVersion === 3 ? "needs_qa" : "payment_authorized";
        }
        if (staleCashRelease(order)) delete order.expressOrder.paymentRelease;
        refreshClientPayment(order);
        if (order.expressOrder?.paymentReview) order.expressOrder.paymentReview.confirmedAt = confirmedAt;
        if (order.expressOrder?.paymentRelease?.receiptRejected) delete order.expressOrder.paymentRelease.receiptRejected;
        // Paid up front, the one confirmation settles the whole order.
        order.paymentStatus = order.payments?.final_online?.status === "not_required"
          ? "paid" : "initial_payment_confirmed";
      } else {
        order.paymentStatus = "paid";
      }
      if (order.shopFailureRefund?.waiting) requestShopFailureRefund(store, order, { actor: user, id, at: confirmedAt });
      order.updatedAt = confirmedAt;
      if (order.state === "needs_qa") {
        notifyOpsJobNeedsQa(store, order, { createId: id, at: confirmedAt });
      }
      queueOrderInvalidate(store, order, ["orders", "jobs"]);
      order.timeline.push({
        at: confirmedAt,
        state: order.state,
        by: actorUserId(user),
        note: `${installmentCode === "initial" ? "Initial online payment" : "Final online payment"} confirmed manually by Operations`,
      });
      if (order.state !== previousState) {
        notifyOrderParties(store, order, { createId: id, at: confirmedAt });
      }
      audit(store, {
        actor: user,
        action: `payment.${installmentCode}_confirm`,
        entityType: "order",
        entityId: order.id,
        orderId: order.id,
        detail: { amountMinor: installment.amountMinor, source: installment.confirmationSource },
        reason: body.note || null,
      });
      await save(store);
      return send(res, 200, { order: await publicOrder(order, user, store) });
    }

    if (req.method === 'GET' && /^\/ops\/orders\/[^/]+\/location-diagnostics$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: 'forbidden' });
      const order = store.orders.find(row => row.id === pathname.split('/')[3]);
      if (!order) return send(res, 404, { error: 'order_not_found' });
      const pings = currentRiderPings(store, order);
      return send(res, 200, { orderId: order.id, riderId: order.riderId ?? null,
        ...locationFreshness(latestPing(pings), store.settings, Date.now(), assignmentTime(order)),
        ...pingDiagnostics(pings) });
    }

    // ---- orders list / create ----
    // Include active riders who have never sent a fix, so Operations can contact them.
    if (req.method === "GET" && pathname === "/ops/riders/locations") {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const tracking = new Set(ACTIVE_TRACKING_STATES);
      const latestByRider = new Map();
      for (const order of store.orders || []) {
        if (!order.riderId || !tracking.has(order.state)) continue;
        const ping = latestPing(currentRiderPings(store, order));
        const prev = latestByRider.get(order.riderId);
        if (!prev || (ping?.at || '') > (prev.ping?.at || '')) {
          latestByRider.set(order.riderId, { order, ping });
        }
      }
      const riders = [...latestByRider.values()].map(({ order, ping }) => {
        const rider = (store.users || []).find((u) => u.id === order.riderId);
        const profile = riderProfileProjection(store, order.riderId);
        // Same destination rule as publicOrderFor: a collected order travels to
        // the GRIDGO Office counter, never to the address the client shopped with.
        const dropoff =
          order.fulfillmentMode === "pickup" ? gridgoOfficePoint() : mapPointOrNull(deliveryDestination(order));
        return {
          riderId: order.riderId,
          name: rider?.name || "Rider",
          vehicleType: profile?.vehicleType ?? null,
          plateNumber: profile?.plateNumber ?? null,
          orderId: order.id,
          orderTitle: order.title || null,
          state: order.state,
          lat: ping?.lat ?? null,
          lng: ping?.lng ?? null,
          accuracy: ping?.accuracy ?? null,
          at: ping?.at ?? null,
          receivedAt: ping?.receivedAt ?? null,
          ...locationFreshness(ping, store.settings, Date.now(), assignmentTime(order)),
          pickup: mapPointOrNull(order.pickup),
          dropoff,
        };
      });
      return send(res, 200, { riders });
    }

    if (req.method === "GET" && pathname === "/orders") {
      const paperParam = url.searchParams.get("paperOriginal");
      if (paperParam != null && !["true", "false"].includes(paperParam)) {
        return send(res, 400, { error: "invalid_filter", message: "paperOriginal must be true or false." });
      }
      let list = ordersFor(user, store);
      if (paperParam === "true") list = list.filter((o) => o.orderType === "scan_copy");
      else if (paperParam === "false") list = list.filter((o) => o.orderType !== "scan_copy");
      return send(res, 200, staffPageBody(store, url, { orders: await publicOrderList(list, user, store) }));
    }

    if (req.method === "GET" && pathname.startsWith("/orders/")) {
      const parts = pathname.slice("/orders/".length).split("/");
      const orderId = parts[0];
      // subpaths handled elsewhere (transition POST, eligible-suppliers, issues)
      if (parts.length === 1) {
        const order = store.orders.find((o) => o.id === orderId);
        if (!order) return store.orderReadForbidden ? send(res, 403, { error: "forbidden" }) : send(res, 404, { error: "order_not_found" });
        const visible = ordersFor(user, store).some((o) => o.id === orderId);
        if (!visible) return send(res, 403, { error: "forbidden" });
        return send(res, 200, { order: await publicOrder(order, user, store) });
      }
    }

    if (req.method === "POST" && pathname === "/orders") {
      if (user.role !== "client") return send(res, 403, { error: "forbidden" });
      const body = await readBody(req);
      if (store.catalog.length === 0) {
        return send(res, 409, {
          error: "catalog_not_seeded",
          message: "The product catalog is unavailable. Run the platform reference seed and try again.",
        });
      }
      const product = store.catalog.find((p) => p.id === body.productId) || store.catalog[0];
      const qty = body.quantity == null ? 1 : Number(body.quantity);
      if (!Number.isSafeInteger(qty) || qty < 1) {
        return send(res, 400, {
          error: "invalid_quantity",
          message: "quantity must be a positive integer.",
        });
      }
      const referenceCandidates = [(product?.basePriceMinor || 10000) * qty];
      for (const service of store.supplierServices || []) {
        if (service.state !== "live" || service.expressAskPriceOnly || !Number.isSafeInteger(Number(service.referenceRateMinor))) continue;
        if (Array.isArray(service.productFamilyIds) && service.productFamilyIds.includes(product?.family)) {
          referenceCandidates.push(Number(service.referenceRateMinor) * qty);
        }
      }
      const priceRange = estimatePriceRange({ supplierSubtotalCandidatesMinor: referenceCandidates });
      const zoneCode = body.zone || "davao_central";
      if (!store.zones.some((zone) => zone.code === zoneCode && zone.active !== false)) {
        return send(res, 400, {
          error: "invalid_zone",
          message: "Choose an active delivery zone from GET /zones.",
        });
      }
      const ts = now();
      const address = body.address || "";
      const requestedDropoff = dropoffFor(address, zoneCode);
      const order = {
        ...(store.settings.heldPayments?.enabled === true ? { heldPaymentVersion: 1 } : {}),
        reviewData: isReviewData(user),
        id: id("ord"),
        shopClockVersion: 1,
        operatingClock: operatingClockSnapshot(store.settings, store.version),
        ...(body.submit ? { fileCheck: { status: 'pending', requestedAt: ts, reviewedAt: null, reviewedBy: null, reason: null },
          reviewSchedule: reviewTiming(store.settings, ts) } : {}),
        clientId: user.id,
        approvalPolicy: approvalPolicy(store.settings, { quoted: true }),
        organizationOfficer: officerSnapshot(store, user.id),
        supplierId: null,
        riderId: null,
        state: body.submit ? "submitted" : "draft",
        productId: product.id,
        title: body.title || product.name,
        specialInstructions: specialInstructions(body.specialInstructions),
        quantity: qty,
        size: body.size || "",
        material: body.material || "",
        finish: body.finish || "",
        deadline: body.deadline || null,
        address,
        zone: zoneCode,
        pickup: null,
        dropoff: structuredClone(requestedDropoff),
        requestedDropoff,
        operationalModelVersion: 2,
        moneyModelVersion: 2,
        priceRange,
        supplierSubtotalMinor: null,
        subtotalMinor: null,
        serviceFeeRateBps: null,
        serviceFeeMinor: null,
        deliveryDistanceMeters: null,
        deliveryFeeMinor: null,
        totalMinor: null,
        fulfillmentMode: null,
        paymentPlan: null,
        quoteVersion: null,
        supplierDownpaymentRateBps: null,
        onlineDueMinor: null,
        directStoreDueMinor: null,
        supplierPlatformPayoutMinor: null,
        commercialCommittedAt: null,
        paymentMethod: null,
        paymentStatus: "unpaid",
        payments: {},
        paymentAllocations: [],
        payoutHold: false,
        payoutMilestones: [],
        promisedDate: null,
        matchingServiceIds: null,
        assignmentNotificationId: null,
        assignmentNotifiedAt: null,
        artworkName: body.artworkName || null,
        artworkFileIds: [],
        proofFileIds: [],
        fulfilmentProofFileIds: [],
        deliveryPhotoFileIds: [],
        createdAt: ts,
        updatedAt: ts,
        timeline: [{ at: ts, state: body.submit ? "submitted" : "draft", by: actorUserId(user), note: body.submit ? "Submitted" : "Draft saved" }],
      };
      if (body.submit) await checkLegacySend(database, user, order, ts);
      store.orders.unshift(order);
      await save(store);
      return send(res, 201, { order: await publicOrder(order, user, store) });
    }

    if (req.method === "POST" && /^\/orders\/[^/]+\/artwork-downloads$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const orderId = pathname.split("/")[2];
      const order = store.orders.find((row) => row.id === orderId);
      if (!order || !ordersFor(user, store).some((row) => row.id === orderId)) {
        return send(res, order ? 403 : 404, { error: order ? "forbidden" : "order_not_found" });
      }
      const body = await readBody(req);
      const known = orderArtworkFileIds(store, order);
      const all = body?.all === true;
      const fileIds = all
        ? known
        : (typeof body?.fileId === "string" && known.includes(body.fileId) ? [body.fileId] : null);
      if (!fileIds) {
        return send(res, 404, { error: "artwork_not_found", message: "That file is not artwork on this order." });
      }
      if (!fileIds.length) {
        return send(res, 409, { error: "artwork_missing", message: "This order has no artwork file to download." });
      }
      const files = [];
      for (const fileId of fileIds) {
        const file = findFile(store, fileId);
        if (!file || file.state !== "ready" || !file.objectKey) {
          return send(res, 409, { error: "artwork_not_ready", message: "That artwork is not ready to download." });
        }
        const signed = await objectStorage.presignGet(file.objectKey);
        files.push({ fileId, filename: file.originalFilename || "artwork", url: signed.url });
      }
      for (const entry of artworkDownloadAudits({ fileIds, all })) {
        audit(store, {
          actor: user, action: entry.action, entityType: "order", entityId: order.id, orderId: order.id,
          detail: entry.detail, reason: null,
        });
      }
      await save(store);
      return send(res, 200, { files });
    }

    if (req.method === "POST" && /^\/orders\/[^/]+\/qa-checks$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const orderId = pathname.split("/")[2];
      const order = store.orders.find((row) => row.id === orderId);
      if (!order || !ordersFor(user, store).some((row) => row.id === orderId)) {
        return send(res, order ? 403 : 404, { error: order ? "forbidden" : "order_not_found" });
      }
      if (order.state !== "needs_qa") {
        return send(res, 409, { error: "qa_not_open", message: "These checks are saved while the file is still waiting on Operations." });
      }
      const body = await readBody(req);
      let tick;
      try {
        tick = qaTickAudit(body?.checkId, body?.checked);
      } catch (error) {
        return send(res, error.status || 400, { error: error.code || "invalid_qa_check", message: error.message });
      }
      // The permanent log records state changes only; re-sending the current state writes nothing.
      const recorded = qaCheckState(store, order, tick.detail.checkId) !== tick.detail.checked;
      if (recorded) {
        audit(store, {
          actor: user, action: tick.action, entityType: "order", entityId: order.id, orderId: order.id,
          detail: tick.detail, reason: null,
        });
        await save(store);
      }
      return send(res, 200, { ok: true, checkId: tick.detail.checkId, checked: tick.detail.checked, recorded });
    }

    if (req.method === "POST" && /^\/orders\/[^/]+\/qa-actions$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const orderId = pathname.split("/")[2];
      const order = store.orders.find((row) => row.id === orderId);
      if (!order || !ordersFor(user, store).some((row) => row.id === orderId)) {
        return send(res, order ? 403 : 404, { error: order ? "forbidden" : "order_not_found" });
      }
      const body = await readBody(req);
      let planned;
      try {
        planned = qaClientActionAudit(body?.action, { note: body?.note, threadId: null });
      } catch (error) {
        return send(res, error.status || 400, { error: error.code || "invalid_qa_action", message: error.message });
      }
      let posted;
      try {
        posted = await database.transaction(() => postMessage(database, {
          senderUserId: user.id,
          senderRole: user.role === "super_admin" ? "super_admin" : "ops_admin",
          body: planned.clientText,
          createParty: { userId: order.clientId, role: "client" },
        }));
      } catch (error) {
        if (error?.status && error?.code) {
          return send(res, error.status, { error: error.code, message: error.message });
        }
        throw error;
      }
      if (!posted?.thread) {
        return send(res, 502, { error: "qa_message_failed", message: "The client was not told. Try again." });
      }
      // qaHold is display-only for Operations and Super Admin: nothing reads it as a gate yet.
      if (body.action === "hold") {
        order.qaHold = { at: now(), by: actorUserId(user), reason: planned.reason };
        order.updatedAt = order.qaHold.at;
      }
      const recorded = qaClientActionAudit(body.action, { note: planned.reason, threadId: posted.thread.id });
      audit(store, {
        actor: user, action: recorded.action, entityType: "order", entityId: order.id, orderId: order.id,
        detail: recorded.detail, reason: recorded.reason,
      });
      await save(store);
      return send(res, 200, { ok: true, threadId: posted.thread.id, order: await publicOrder(order, user, store) });
    }

    if (req.method === "POST" && /^\/orders\/[^/]+\/transition$/.test(pathname)) {
      const orderId = pathname.split("/")[2];
      const body = await readBody(req);
      const order = store.orders.find((o) => o.id === orderId);
      if (!order) return send(res, 404, { error: "order_not_found" });
      // Only the printer that reviewed and agreed to this dated request
      // can skip a second acceptance. Recovery and reassignment stay manual.
      const agreement = order.oneOrderFlow && !order.expressOrder && !order.shopRecovery && !order.shopAcceptance
        && Date.parse(now()) < Date.parse(order.readyBy)
        && ['needs_qa', 'approved_for_matching'].includes(order.state)
        && ['supplier_assigned', 'approved_for_matching'].includes(body.state)
        && (!body.supplierId || body.supplierId === order.supplierId)
        && store.orderFlowRequests.find(r => r.oneOrderFlow && r.mode === 'dated' && r.status === 'ordered'
          && r.orderId === order.id && r.clientId === order.clientId && r.supplierId === order.supplierId && r.fileChecked);
      const next = agreement && order.state === 'needs_qa' ? 'supplier_assigned' : body.state;
      // Separate acceptance from readiness on the shared transition route.
      if (['supplier_accepted', 'payment_authorized', 'production', 'supplier_self_qc', 'ready_for_dispatch'].includes(next)) {
        res.gridgoRequestLogFields = `transition=${next}`;
      }
      if(order.orderType==='express'&&homeProfile(store,order.supplierId)&&order.shopAcceptance?.status!=='accepted'
        &&['supplier_accepted','payment_authorized','production','supplier_self_qc','ready_for_dispatch'].includes(next))return send(res,409,{error:'home_express_accept_required'});
      if(order.expressOrder?.paymentTiming==='after_acceptance'&&['supplier_accepted','payment_authorized','production','supplier_self_qc','ready_for_dispatch'].includes(next)
        && !paymentSettled(order.payments?.initial) && !(order.expressOrder.paymentRelease && !order.expressOrder.paymentRelease.receiptRejected && !staleCashRelease(order)))return send(res,409,{error:'payment_required',message:'The shop must accept A3 Express through its accept action, then the client pays before work starts.'});
      // Accept-first delivery reaches a rider only on a confirmed payment; a receipt lets the shop print, not dispatch.
      if(order.expressOrder?.acceptFlow===2 && order.fulfillmentMode==='delivery' && !paymentSettled(order.payments?.initial)
        && ['ready_for_dispatch','rider_assigned','picked_up','out_for_delivery','awaiting_collection','delivered','issue_window_open','completed'].includes(next))return send(res,409,{error:'payment_required'});
      if(order.orderType==='express' && order.fulfillmentMode==='pickup' && ['rider_assigned','picked_up','out_for_delivery','awaiting_collection','delivered','issue_window_open','completed'].includes(next)) {
        return send(res,409,{error:'express_pickup_code_required'});
      }
      if (order.orderType === 'scan_copy') {
        if (scanCopyPendingCorrection(order) && ['production', 'supplier_self_qc', 'ready_for_dispatch', 'rider_assigned', 'picked_up', 'out_for_delivery', 'delivered', 'issue_window_open', 'completed'].includes(next)) {
          return send(res, 409, { error: 'scan_copy_correction_pending', message: 'Wait for the client to approve the counter correction before scanning or advancing.' });
        }
        if (!order.scanCopy?.originalReceivedAt && ['production', 'supplier_self_qc', 'ready_for_dispatch'].includes(next)) {
          return send(res, 409, { error: 'scan_copy_original_not_received', message: 'Enter the 4-digit drop-off code and mark Original received first.' });
        }
        if (!order.scanCopy?.originalReturnedAt && ['delivered', 'issue_window_open', 'completed', 'payout_released'].includes(next)) {
          return send(res, 409, { error: 'scan_copy_original_return_required', message: 'Original returned must be confirmed before closing a paper-original order.' });
        }
        if (order.fulfillmentMode === 'pickup' && ['rider_assigned', 'picked_up', 'out_for_delivery', 'awaiting_collection'].includes(next)) {
          return send(res, 409, { error: 'scan_copy_pickup_handover_required', message: 'Use the counter handover action with Original returned ticked.' });
        }
      }
      if (isShopStaff(user) && (Object.keys(body).some(key => !['state', 'note', 'reason', 'specialInstructionsRead'].includes(key))
        || !['supplier_accepted', 'payment_authorized', 'approved_for_matching', 'production', 'supplier_self_qc', 'ready_for_dispatch', 'awaiting_collection'].includes(next))) {
        return send(res, 403, { error: 'shop_owner_required' });
      }

      const releasingProhibitedItem = prohibitedItemHold(order) && next === 'needs_qa' && isOps(user);
      const cancellingProhibitedReview = next === 'cancelled' && isReviewData(order)
        && (body.reasonCode === 'prohibited_item' || prohibitedItemHold(order));
      if (body.reasonCode === 'prohibited_item' || releasingProhibitedItem || cancellingProhibitedReview) {
        assertProhibitedItemIntake(order, user);
        if (next === 'cancelled' && !cancellingProhibitedReview) return send(res, 409, { error: 'prohibited_item_refund_required', message: 'Open a prohibited-item cancellation through the refund request route.' });
        if (!releasingProhibitedItem && !cancellingProhibitedReview && (order.state !== 'needs_qa' || next !== 'client_correction')) {
          return send(res, 409, { error: 'prohibited_item_file_check_required' });
        }
        if (!cancellingProhibitedReview && (typeof body.note !== 'string' || !body.note.trim() || body.note.length > 2000)) {
          return send(res, 400, { error: 'file_check_reason_required', message: 'Record a client-visible reason (maximum 2000 characters).' });
        }
      }
      if (prohibitedItemHold(order) && !releasingProhibitedItem && !cancellingProhibitedReview) {
        return send(res, 409, { error: next === 'cancelled' ? 'prohibited_item_refund_required' : 'prohibited_item_hold',
          message: 'Operations must release this prohibited-item hold or use the refund workflow to cancel.' });
      }
      if (order.state === 'supplier_assigned' && ['supplier_accepted', 'payment_authorized'].includes(next)
          && user.role === 'supplier' && user.id === order.supplierId) {
        if(supplierMatchBlockersFor(store)(user.id,store.supplierProfiles.find(p=>p.userId===user.id))
          .some(code=>['shop_payment_overdue','shop_missed_jobs'].includes(code)))return send(res,409,{error:'shop_new_jobs_paused'});
        acknowledgeInstructions(store, order, user, body, now(), audit);
      }
      if (order.handover && ['delivered', 'issue_window_open', 'completed', 'payout_released'].includes(next)
          && !order.handover.consumedAt) return send(res, 409, { error: 'handover_verification_required' });
      if (!hasRole(store,user.id,user.role) || (['supplier','rider'].includes(user.role) && (user.role==='supplier' ? !supplierCanWork(store,user.id) : !riderCanWork(store,user.id)))) return send(res,403,{error:'forbidden'});
      if (body.paymentMethod != null && String(body.paymentMethod).trim().toLowerCase() !== "qr_manual") {
        return send(res, 400, {
          error: "payment_method_not_allowed",
          message: "Order transitions do not accept cash or legacy payment methods. Submit the digital QR installment for Operations confirmation.",
          allowed: ["qr_manual"],
        });
      }
      if (order.state === 'supplier_assigned' && user.role === 'supplier'
          && (order.expressOrder?.priceDiscussion || order.expressOrder?.fileReplacementResend || order.expressOrder?.fileReplacementChoiceId)
          && order.shopAcceptance?.status !== 'accepted') return send(res, 409, { error: 'express_price_discussion_route_required' });
      if (order.state === "supplier_assigned" && user.role === "supplier" && order.supplierId === user.id) {
        if (!order.shopAcceptance) startShopAcceptance(store, order, now());
        if (Date.parse(now()) >= Date.parse(order.shopAcceptance.deadlineAt)) {
          recordShopFailure(store, order, { kind: 'timed_out', reason: 'No response within one opening hour.', at: now(), createId: id });
          await save(store);
          return send(res, 409, { error: 'shop_acceptance_expired' });
        }
        if (next === 'approved_for_matching') {
          const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
          if (!reason || reason.length > 2000) return send(res, 400, { error: 'shop_cancel_reason_required' });
          recordShopFailure(store, order, { kind: 'declined', reason, at: now(), createId: id, actorId: actorUserId(user) });
          await save(store);
          return send(res, 200, { order: await publicOrder(order, user, store) });
        }
      }
      // A checkout order was matched to its shop before the client paid, against
      // live listings, real opening hours and the client's own deadline. Handing
      // it to that shop is not an assignment decision, so the legacy eligibility
      // check -- which reads the retired product catalogue -- has nothing to say.
      const handingToMatchedShop = next === "supplier_assigned" && !body.supplierId && Boolean(order.supplierId);
      if (next === "supplier_assigned") {
        // Cash delivery has no online installment to confirm. Collection
        // and rider handoff gates still apply.
        if (agreement && !paymentSettled(order.payments?.initial) && !(order.cash && order.paymentStatus === 'cash_due')) {
          return send(res, 409, { error: 'payment_required' });
        }
        const supplier = store.users.find(
          (candidate) => candidate.id === (body.supplierId || order.supplierId) && hasRole(store, candidate.id, "supplier"),
        );
        if (!supplier) {
          return send(res, 404, {
            error: "supplier_not_found",
            message: "That supplier account no longer exists. Refresh eligible suppliers and choose another.",
          });
        }
        const blockers=supplierMatchBlockersFor(store)(supplier.id,store.supplierProfiles.find(p=>p.userId===supplier.id));
        if(blockers.some(code=>['shop_payment_overdue','shop_missed_jobs'].includes(code)))return send(res,409,{error:'shop_new_jobs_paused'});
        if (!supplierCanWork(store,supplier.id) || (!handingToMatchedShop && blockers.length)) {
          const approval = (store.approvalCases || []).find((c) => c.userId === supplier.id && c.kind === "supplier");
          return send(res, 409, {
            error: "supplier_not_approved",
            message: "Operations must approve this supplier before assigning new work.",
            verificationStatus: approval?.status || supplier.verificationStatus || "unverified",
          });
        }
        if (handingToMatchedShop) assertPaperAcceptance(store,order,now());
        const candidate = !handingToMatchedShop && eligibleSuppliersForOrder(store, order).candidates.find(
          (item) => item.supplier.id === supplier.id,
        );
        if (!handingToMatchedShop && !candidate?.eligible) {
          return send(res, 409, {
            error: "supplier_not_eligible",
            message: "This supplier has no approved live service that covers the order. Refresh eligible suppliers and choose a listed match.",
            reasons: candidate?.reasons || ["no_covering_service"],
          });
        }
      }
      /*
       Two different things have been called pickup, and only one is contained.

       The old one was the client collecting from the shop's own counter, whose
       handover lifecycle was never built — that is what this guard was written
       to hold back, and it still does, by the payment plan that shape uses.

       The one that shipped is different: a client collects at GRIDGO Office,
       and a rider carries the finished run there. It needs production and a
       rider exactly as a delivery does. Held by fulfilment mode alone, this
       refused every collected order the moment its shop pressed start, and the
       shop was told GRIDGO was unreachable.
      */
      if (isContainedPickup(order) && ["production", "rider_assigned"].includes(next)) {
        return send(res, 409, {
          error: "pickup_fulfillment_not_available",
          message: "Collecting from the shop counter is not available yet. Operations can switch this order to delivery.",
        });
      }
      if (next === 'rider_assigned' && user.role === 'rider') {
        if (reconcileDispatchOffers(store, { at: now(), id, audit, allocate: false })) await save(store);
        requireDispatchOffer(store, order, user.id, body.offerId, now());
      }
      if (next === "rider_assigned") {
        const riderId = user.role === "rider" ? user.id : body.riderId;
        const rider = store.users.find((candidate) => candidate.id === riderId && hasRole(store,candidate.id,"rider"));
        if (!rider) {
          return send(res, 404, {
            error: "rider_not_found",
            message: "That rider account no longer exists. Refresh approved riders and choose another.",
          });
        }
        if (user.role !== "rider" && !approvedRole(store,rider.id,"rider")) {
          return send(res, 409, {
            error: "rider_not_approved",
            message: "Operations must approve this rider profile before dispatch assignment.",
            verificationStatus: rider.verificationStatus || "unverified",
          });
        }
      }
      if (next === "cancelled") {
        if (body.reason != null && typeof body.reason !== "string" || /\u0000/.test(body.reason || "") || !String(body.reason || "").isWellFormed()
          || String(body.reason || "").length > CANCELLATION_REASON_MAX) {
          return send(res, 400, { error: "cancellation_reason_invalid",
            message: `Write the reason as plain text of at most ${CANCELLATION_REASON_MAX} characters.` });
        }
        // C0 and C1 control characters become spaces; the client reads this text in a notice.
        const reason = String(body.reason || "").replace(/[\u0001-\u001f\u007f-\u009f]/g, " ").replace(/\s+/g, " ").trim();
        body.reason = reason;
        if (!reason) {
          return send(res, 400, {
            error: "cancellation_reason_required",
            message: "Say why this order is being cancelled. The client is told, and the record has to explain itself later.",
          });
        }
        // A receipt still waiting would be stranded on a closed order: decide it first.
        const pendingInstallment = isOps(user) && pendingPaymentDecision(order);
        if (pendingInstallment) {
          return send(res, 409, {
            error: "payment_decision_pending",
            message: "A payment receipt is waiting. Reject it if no matching transfer arrived, or confirm it and then cancel with a refund.",
            installment: pendingInstallment,
            basketId: basketForOrder(store, order.id)?.id || null,
          });
        }
        if (isOps(user) && UNPAID_CANCEL_STATES.includes(order.state) && collectionOnOrder(store, order)) {
          return send(res, 409, {
            error: "payment_confirmed_refund_required",
            message: "This order has a confirmed payment. Cancel it through the refund request route.",
          });
        }
        // Refunding is still a manual transfer. This records the decision, who
        // made it and why -- it does not move money, and must not read as if it
        // has.
        order.cancelledAt = now();
        order.cancelledBy = user.id;
        // A staff cancel never forfeits the client's voucher, even when the same person is the client.
        if (isOps(user)) returnUnpaidVoucher(store, order, { id, at: order.cancelledAt, actorId: user.id, clientCaused: false, reason });
        if (order.starterRiderAcceptances) order.starterCancellationRole = user.role;
        order.cancellationReason = reason;
      }

      if (order.fileCheck && order.state === "needs_qa" && next === "client_correction"
          && (typeof body.note !== "string" || !body.note.trim())) {
        return send(res, 400, { error: "file_check_reason_required", message: "Explain what the client must fix in the artwork." });
      }
      const expressReady = isExpressDocumentOrder(order) && order.state === 'payment_authorized' && next === 'ready_for_dispatch';
      const allowed = releasingProhibitedItem ? ['ops_admin', 'super_admin'] : expressReady ? ['supplier', 'ops_admin', 'super_admin'] : TRANSITIONS[order.state]?.[next];
      if (!allowed || !allowed.includes(user.role)) {
        return send(res, 409, {
          error: "transition_not_allowed",
          message: "This order cannot move to the requested state from its current step. Refresh the order and use an available action.",
          from: order.state,
          to: next,
          role: user.role,
        });
      }
      const wrongRelatedParty =
        (user.role === "client" && order.clientId !== user.id) ||
        (user.role === "supplier" && order.supplierId !== user.id) ||
        (user.role === "rider" && next !== "rider_assigned" && order.riderId !== user.id);
      if (wrongRelatedParty) {
        return send(res, 403, {
          error: "forbidden",
          message: "This order is assigned to another account. Open one of your own orders before taking this action.",
        });
      }
      if (order.operatingClock && (next === 'rider_assigned'
        || (order.state === 'needs_qa' && ['supplier_assigned', 'approved_for_matching', 'proof_approval', 'client_correction'].includes(next)))) {
        requireOperatingHours(store.settings, now(), next === 'rider_assigned' ? 'Dispatch' : 'Artwork review');
      }
      if (next === 'rider_assigned') requireShopDispatchHours(order, store.settings, now());
      if (order.state === "proof_approval" && next === "approved_for_matching") {
        approveSample({ store, order, user, approval: body.approval, at: now(), id, req });
      }
      if (replacementWorkHold(order) && (expressReady || ['production', 'supplier_self_qc', 'ready_for_dispatch'].includes(next))) {
        return send(res, 409, { error: 'express_file_replacement_pending' });
      }
      if (expressReady) assertApprovalBeforeProceeding(order);
      if (PACKAGING_STATES.includes(next)) {
        const readiness = productionTransitionReadiness(store, order, next, { operations: isOps(user), reason: body.reason, reasonCode: body.reasonCode });
        if (!readiness.allowed) {
          const first = readiness.missing[0];
          return send(res, first.code.startsWith('production_override_reason') ? 400 : 409,
            { error: first.code, message: first.message, missing: readiness.missing });
        }
        if (isOps(user)) {
          const skippedChecks = isExpressDocumentOrder(order) ? [] : riderPackingFlow(order) ? handoverRequirements(store, order, next).map(item => item.code)
            : [!productionPhotoFiles(store, order).length && 'production_photo_required',
              next === 'ready_for_dispatch' && !packingPhotoFiles(store, order).length && 'packing_photo_required'].filter(Boolean);
          if (readiness.receiptScan.required && !readiness.receiptScan.attached) skippedChecks.push('receipt_scan_required');
          const forced = { at: now(), by: actorUserId(user), role: user.role, from: order.state, to: next,
            reasonCode: body.reasonCode, note: body.reason.trim(), skippedChecks };
          (order.forcedSteps ||= []).push(forced);
          audit(store, {
            actor: user, action: 'order.production_override', entityType: 'order', entityId: order.id,
            orderId: order.id, reason: body.reason.trim(), detail: { ...forced,
              photoMissing: productionPhotoFiles(store, order).length === 0,
              packingPhotoMissing: next === 'ready_for_dispatch' && packingPhotoFiles(store, order).length === 0,
              receiptScanMissing: readiness.receiptScan.required && !readiness.receiptScan.attached },
          });
        }
      }
      // Soft guard: do not release payout while claim hold is active (missing half of completed → payout_released)
      if (next === "payout_released") {
        assertReviewMoneyAllowed(order);
        const hold = activePayoutHold(store, order.id);
        if (hold || order.payoutHold) {
          return send(res, 409, {
            error: "payout_held",
            claimId: hold?.id || null,
            reason: hold?.holdReason || "payout hold active",
          });
        }
        const unreleased = (order.payoutMilestones || []).filter((milestone) => milestone.status !== "released");
        if (unreleased.length) {
          assertShopNotPaidInCash(order);
          return send(res, 409, {
            error: "milestones_not_released",
            message: "Release every eligible supplier payout milestone before closing the supplier payout.",
            milestoneCodes: unreleased.map((milestone) => milestone.code),
          });
        }
      }
      if (['supplier_accepted', 'payment_authorized'].includes(next) && order.shopAcceptance) {
        if (order.shopAcceptance.status !== 'accepted') assertPaperAcceptance(store,order,now());
        order.shopAcceptance.status = 'accepted'; order.shopAcceptance.acceptedAt = now(); order.shopAcceptance.acceptedBy = actorUserId(user);
      }
      if (next === "supplier_accepted") {
        if (isShopStaff(user)) return send(res, 403, { error: 'shop_owner_required' });
        if (user.role !== "supplier" || !supplierCanWork(store,user.id) || order.supplierId !== user.id) {
          return send(res, 403, {
            error: "forbidden",
            message: "Only the supplier assigned to this order can accept it and set the final price.",
          });
        }
        const priorQuote = order.pendingQuote || order.acceptedQuote;
        const superseding = Boolean(priorQuote || order.commercialCommittedAt);
        if (superseding) {
          if (Object.values(order.payments || {}).some((payment) => payment.status !== "not_submitted")) {
            return send(res, 409, { error: "payment_authorization_started" });
          }
          const reason = String(body.reason || "").trim();
          if (!reason) return send(res, 400, { error: "quote_supersession_reason_required" });
          order.quoteHistory ||= [];
          if (priorQuote) order.quoteHistory.push(structuredClone(priorQuote));
          order.dropoff = order.requestedDropoff ? structuredClone(order.requestedDropoff) : order.dropoff;
          for (const field of [
            "supplierSubtotalMinor", "subtotalMinor", "serviceFeeRateBps", "serviceFeeMinor", "serviceFeeSchedule", "serviceFeeWorking",
            "deliveryDistanceMeters", "deliveryFeeMinor", "riderCommissionBps", "riderPayoutMinor", "platformDeliveryShareMinor", "totalMinor", "fulfillmentMode",
            "paymentPlan", "supplierDownpaymentRateBps", "initialSupplierPrincipalMinor",
            "supplierRemainderMinor", "initialOnlineMinor", "finalOnlineMinor", "onlineDueMinor",
            "directStoreDueMinor", "supplierPlatformPayoutMinor", "supplierEarningsMinor",
          ]) order[field] = null;
          releaseMemberPerk(store, order, 'quote_superseded', { id, at: now(), actorId: user.id });
          order.quoteVersion = null;
          order.commercialCommittedAt = null;
          order.payments = {};
          order.paymentAllocations = [];
          order.payoutMilestones = [];
          order.paymentStatus = "unpaid";
          delete order.acceptedQuote;
          audit(store, {
            actor: user,
            action: "order.quote_superseded",
            entityType: "order",
            entityId: order.id,
            orderId: order.id,
            detail: { priorQuoteVersion: order.quoteHistory.at(-1)?.version || null },
            reason,
          });
        }
        const supplierSubtotalMinor = body.supplierSubtotalMinor;
        if (!Number.isSafeInteger(supplierSubtotalMinor) || supplierSubtotalMinor < 0) {
          return send(res, 400, {
            error: "invalid_supplier_subtotal",
            message: "Enter the final supplier subtotal as a non-negative integer in PHP minor units.",
          });
        }
        const terms = supplierTermsFor(store, user.id);
        if (!terms) return send(res, 409, { error: "supplier_payment_terms_required" });
        order.promisedDate = body.promisedDate || order.deadline;
        setOrderPickup(order, store);
        const quoteVersion = Math.max(
          order.pendingQuote?.version || 0,
          order.quoteHistory?.at(-1)?.version || 0,
          order.quoteVersion || 0,
        ) + 1;
        order.pendingQuote = {
          version: quoteVersion,
          supplierSubtotalMinor,
          ...organizationFeeMoney(supplierSubtotalMinor, feeSettings(store.settings, feeSchedule(store.settings, now())), approvedOrganization(store, order.clientId)),
          promisedDate: order.promisedDate,
          supplierShop: structuredClone(order.pickup),
          paymentTerms: structuredClone(terms),
          orderLines: structuredClone(order.orderLines || [{
            productId: order.productId,
            label: order.title,
            quantity: order.quantity,
            amountMinor: supplierSubtotalMinor,
            size: order.size || null,
            material: order.material || null,
            finish: order.finish || null,
            optionSnapshots: order.optionSnapshots || [],
            structuredSpecification: order.structuredSpecification || null,
            acceptedFormatCodes: order.acceptedFormatCodes || [],
          }]),
          createdAt: now(),
        };
        const acceptedAt = now();
        order.timeline.push({
          at: acceptedAt,
          state: "supplier_accepted",
          by: actorUserId(user),
          note: `Supplier issued final quote version ${quoteVersion}`,
        });
        order.state = "awaiting_checkout";
        order.updatedAt = acceptedAt;
        order.timeline.push({
          at: acceptedAt,
          state: "awaiting_checkout",
          by: "system",
          note: "Client notified that the final quote is ready for checkout",
        });
        const { client: notification } = notifyOrderParties(store, order, {
          createId: id,
          at: acceptedAt,
        });
        if (notification) {
          order.assignmentNotificationId = notification.id;
          order.assignmentNotifiedAt = notification.at;
        }
        queueOrderInvalidate(store, order, ["orders", "jobs"]);
        await save(store);
        return send(res, 200, { order: await publicOrder(order, user, store) });
      }
      if (next === "awaiting_initial_payment") {
        if (user.role !== "client" || order.clientId !== user.id) {
          return send(res, 403, { error: "forbidden" });
        }
        const quote = order.pendingQuote;
        if (!quote || !Number.isInteger(body.quoteVersion) || body.quoteVersion !== quote.version) {
          return send(res, 409, {
            error: "quote_stale",
            quoteVersion: quote?.version || null,
          });
        }
        const fulfillmentMode = body.fulfillmentMode;
        const paymentPlan = body.paymentPlan;
        const terms = quote.paymentTerms;
        let supplierDownpaymentRateBps;
        if (paymentPlan === "delivery_online" && fulfillmentMode === "delivery") {
          supplierDownpaymentRateBps = terms.deliveryDownpaymentRateBps;
        } else if (paymentPlan === "pickup_full_online" && fulfillmentMode === "pickup") {
          if (!terms.pickupFullOnlineEnabled) return send(res, 409, { error: "payment_plan_not_offered" });
          supplierDownpaymentRateBps = 10_000;
        } else if (paymentPlan === "pickup_downpayment_store" && fulfillmentMode === "pickup") {
          if (!terms.pickupDownpaymentStoreEnabled) return send(res, 409, { error: "payment_plan_not_offered" });
          supplierDownpaymentRateBps = terms.pickupDownpaymentRateBps;
        } else {
          return send(res, 400, { error: "invalid_payment_plan" });
        }
        if (fulfillmentMode === "pickup") {
          return send(res, 409, {
            error: "pickup_fulfillment_not_available",
            message: "Pickup commercial commitment remains unavailable until the pickup handover lifecycle is implemented.",
          });
        }
        const supplierProfile = (store.supplierProfiles || []).find((candidate) => candidate.userId === order.supplierId);
        if (fulfillmentMode === "pickup" && (!supplierProfile?.pickupAvailable || !quote.supplierShop)) {
          return send(res, 409, { error: "pickup_not_available" });
        }

        const committedAt = now();
        const orderMoney = (memberPerkMinor = 0) => calculateOrderMoney({
          supplierSubtotalMinor: quote.supplierSubtotalMinor,
          organizationEligible: approvedOrganization(store, user.id),
          memberPerkMinor,
          fulfillmentMode,
          paymentPlan,
          supplierDownpaymentRateBps,
          pickup: quote.supplierShop,
          dropoff: order.dropoff,
          settings: feeSettings({ ...store.settings, organizationTiersEnabled: false, organizationDiscountRateBps: quote.organizationDiscountRateBps ?? store.settings.organizationDiscountRateBps },
            quote.serviceFeeSchedule || { version: 1, rateBps: quote.serviceFeeRateBps ?? store.settings.serviceFeeRateBps }),
        });
        let money = orderMoney();
        const memberPerk = selectMemberPerk(store, order.clientId, [money], committedAt);
        if (memberPerk && memberPerk.amountMinor > money.organizationDiscountMinor) {
          const useId = id('mpu');
          money = { ...orderMoney(memberPerk.amountMinor), memberPerk: perkSnapshot(store, memberPerk, useId, memberPerk.amountMinor) };
          reserveMemberPerk(store, memberPerk, useId, [order], { id, at: committedAt });
        }
        const schedule = createPaymentSchedule(money);
        Object.assign(order, money, schedule, {
          operationalModelVersion: 2,
          moneyModelVersion: 2,
          quoteVersion: quote.version,
          commercialCommittedAt: committedAt,
          promisedDate: quote.promisedDate,
          pickup: structuredClone(quote.supplierShop),
          acceptedQuote: {
            ...structuredClone(quote),
            acceptedAt: committedAt,
            fulfillmentMode,
            paymentPlan,
            serviceFeeSchedule: structuredClone(money.serviceFeeSchedule),
            serviceFeeWorking: structuredClone(money.serviceFeeWorking),
            serviceFeeRateBps: money.serviceFeeRateBps,
            serviceFeeMinor: money.serviceFeeMinor,
            grossServiceFeeMinor: money.grossServiceFeeMinor,
            organizationDiscountRateBps: money.organizationDiscountRateBps,
            organizationDiscountMinor: money.organizationDiscountMinor,
            ...(money.memberPerk ? { memberPerkMinor: money.memberPerkMinor, memberPerk: structuredClone(money.memberPerk) } : {}),
            deliveryDistanceMeters: money.deliveryDistanceMeters,
            deliveryFeeMinor: money.deliveryFeeMinor,
            totalMinor: money.totalMinor,
            supplierDownpaymentRateBps: money.supplierDownpaymentRateBps,
            onlineDueMinor: money.onlineDueMinor,
            directStoreDueMinor: money.directStoreDueMinor,
            payments: structuredClone(schedule.payments),
          },
        });
        recordApprovalProof({ store, order, user, approval: body.approval, at: committedAt, id, req });
        delete order.pendingQuote;
        if (fulfillmentMode === "pickup") {
          order.dropoff = null;
          order.riderId = null;
        }
        order.priceRange.deliveryFeeStatus = "final";
        snapshotPayoutPlan(order);
        order.state = "awaiting_initial_payment";
        order.updatedAt = committedAt;
        order.timeline.push({
          at: committedAt,
          state: order.state,
          by: actorUserId(user),
          note: `Client accepted quote version ${quote.version}`,
        });
        audit(store, {
          actor: user,
          action: "order.commercial_commitment",
          entityType: "order",
          entityId: order.id,
          orderId: order.id,
          detail: {
            quoteVersion: quote.version,
            fulfillmentMode,
            paymentPlan,
            serviceFeeSchedule: structuredClone(order.serviceFeeSchedule),
            serviceFeeWorking: structuredClone(order.serviceFeeWorking),
            serviceFeeRateBps: order.serviceFeeRateBps,
            serviceFeeMinor: order.serviceFeeMinor,
          },
        });
        await save(store);
        return send(res, 200, { order: await publicOrder(order, user, store) });
      }
      if (next === "supplier_assigned" && body.supplierId) {
        const previousSupplierId = order.supplierId;
        order.supplierId = body.supplierId;
        if (previousSupplierId !== order.supplierId) clearUnpaidCashChoice(order);
        // optional: record which service lines justified eligibility
        if (Array.isArray(body.matchingServiceIds)) {
          order.matchingServiceIds = body.matchingServiceIds;
        } else {
          const elig = eligibleSuppliersForOrder(store, order);
          const cand = elig.candidates.find((c) => c.supplier.id === body.supplierId && c.eligible);
          order.matchingServiceIds = cand?.matchingServiceIds || [];
        }
        setOrderPickup(order, store);
        // Artwork and production lines follow their job, so transfer ownership
        // with the parent assignment without rewriting immutable line/file refs.
        for (const job of store.orderJobs || []) {
          if (job.orderId !== order.id || job.supplierId !== previousSupplierId) continue;
          job.supplierId = order.supplierId;
          job.pickup = structuredClone(order.pickup);
          job.updatedAt = now();
        }
        audit(store, {
          actor: user,
          action: "order.supplier_assigned",
          entityType: "order",
          entityId: order.id,
          orderId: order.id,
          detail: { supplierId: body.supplierId, matchingServiceIds: order.matchingServiceIds },
          reason: body.note || null,
        });
      }
      if (next === "approved_for_matching" && order.state === "supplier_assigned" && user.role === "supplier") {
        // treat as decline
        order.supplierId = null;
        order.pickup = null;
        clearUnpaidCashChoice(order);
        order.matchingServiceIds = null;
      }
      if (next === "rider_assigned") {
        order.riderId = user.role === "rider" ? user.id : body.riderId || order.riderId;
        order.riderAssignedAt = now();
        if (user.role === 'rider') recordStarterAcceptance(store, order, user.id, { at: order.riderAssignedAt, id, audit });
        delete order.riderProgress;
      }
      // The moment the shop's own work is done. Its on-time record is measured
      // from this against readyBy -- the date its board promised -- and never
      // against the padded date the client was given, or against a delivery a
      // rider was late for.
      if (next === "ready_for_dispatch" && !order.readyAt) {
        order.readyAt = now();
      }
      notifyMissingJobDetails(store, order);
      const previousState = order.state;
      if (previousState === 'draft' && next === 'submitted' && order.clientId === user.id) {
        await checkLegacySend(database, user, order, now());
      }
      const previousFileCheck = JSON.stringify(order.fileCheck);
      order.state = next;
      order.updatedAt = now();
      if (['supplier_self_qc', 'ready_for_dispatch'].includes(next)) requestDeliveryPin(store, order, { at: order.updatedAt, id, audit, user });
      if (next === "out_for_delivery") requestDropoffConfirmation(store, order, order.updatedAt);
      recordFileCheckTransition(order, previousState, next, user, order.updatedAt,
        cancellingProhibitedReview ? order.cancellationReason : body.note || "", body.qaChecklist, store.settings,
        body.reasonCode === 'prohibited_item' ? body.reasonCode : null);
      if (next === "supplier_assigned") startShopAcceptance(store, order, order.updatedAt);
      if (previousFileCheck !== JSON.stringify(order.fileCheck)) {
        audit(store, { actor: user, action: "order.file_check", entityType: "order", entityId: order.id,
          orderId: order.id, reason: releasingProhibitedItem ? body.note.trim() : order.fileCheck.reason || null,
          detail: { from: previousState, to: next, fileCheck: { ...order.fileCheck } } });
      }
      if (next === "client_correction" && body.qaAction === "request_file") {
        const request = qaRequestFileAudit(body.note);
        audit(store, { actor: user, action: request.action, entityType: "order", entityId: order.id,
          orderId: order.id, reason: request.reason, detail: request.detail });
      }
      order.timeline.push({ at: order.updatedAt, state: next, by: actorUserId(user), note: body.note || "",
        ...(next === "out_for_delivery" ? outsideHoursMark(order, store.settings, order.updatedAt) : {}) });
      if (agreement && next === 'supplier_assigned' && order.fileCheck?.status === 'passed') {
        Object.assign(order.shopAcceptance, { status: 'accepted', acceptedAt: order.updatedAt, acceptedBy: agreement.offeredBy });
        order.state = 'payment_authorized';
        order.timeline.push({ at: order.updatedAt, state: order.state, by: 'system', note: 'Shop agreed before checkout.' });
        audit(store, { actor: { role: 'system' }, action: 'order.prior_shop_acceptance', entityType: 'order',
          entityId: order.id, orderId: order.id, detail: { requestId: agreement.id, supplierId: order.supplierId } });
        syncJobsWithOrder(store, order, order.updatedAt, 'approved_for_production');
      }
      if (next === "ready_for_dispatch" || next === "rider_assigned") {
        syncJobsWithOrder(store, order, order.updatedAt);
      }
      if (order.orderType === "scan_copy" && next === "ready_for_dispatch") {
        onScanCopyReady(store, order, { at: order.updatedAt, id, actor: user, audit });
      }
      if (order.orderType === "scan_copy" && ["completed", "payout_released", "cancelled"].includes(next)) {
        markScanCopyScanDeleted(store, order, { at: order.updatedAt, id, actor: user, audit });
      }
      const notified = notifyOrderParties(store, order, { createId: id, at: order.updatedAt });
      if (next === "cancelled" && UNPAID_CANCEL_STATES.includes(previousState)) closeUnpaidOrder(store, order, notified, { at: order.updatedAt, id });
      if (next === "needs_qa") {
        notifyOpsJobNeedsQa(store, order, { createId: id, at: order.updatedAt });
      }
      queueOrderInvalidate(
        store,
        order,
        next === "ready_for_dispatch" ? ["orders", "jobs", "dispatch"] : ["orders", "jobs"],
      );
      // finalSave leaves the graph read-only for the response.
      await save(store, { finalSave: true });
      return send(res, 200, { order: await publicOrder(order, user, store) });
    }

    // Finished-product review is separate from the pre-production artwork check.
    if (req.method === 'POST' && /^\/orders\/[^/]+\/(production-finished|production-review)$/.test(pathname)) {
      const order = store.orders.find(row => row.id === pathname.split('/')[2]);
      if (!order) return send(res, 404, { error: 'order_not_found' });
      const review = pathname.endsWith('/production-review');
      if (review ? !isOps(user) : user.role !== 'supplier' || !supplierCanWork(store,user.id) || order.supplierId !== user.id) {
        return send(res, 403, { error: 'forbidden' });
      }
      if (!riderPackingFlow(order)) return send(res, 409, { error: 'handover_flow_not_available' });
      if (claimBlocksHandover(store, order)) return send(res, 409, { error: 'claim_hold_active' });
      const body = await readBody(req);
      const at = now();
      order.shopHandover ||= {};
      if (!review) {
        if (order.state !== 'production') return send(res, 409, { error: 'production_finish_not_available' });
        const photos = finishedProductPhotos(store, order).filter(file => !(order.shopHandover.attempts || [])
          .some(attempt => attempt.finished.photoFileIds.includes(file.fileId)));
        if (!photos.length) return send(res, 409, { error: 'finished_product_photo_required' });
        order.shopHandover.finished = { at, by: actorUserId(user), supplierId: order.supplierId, photoFileIds: photos.map(file => file.fileId) };
        order.shopHandover.review = null;
        order.state = 'supplier_self_qc';
        requestDeliveryPin(store, order, { at, id, audit, user });
        notifyAdmins(store, 'order_finished_review_required', 'Finished products need review', order, `finished:${at}`, { createId: id, at });
      } else {
        if (order.state !== 'supplier_self_qc' || !order.shopHandover.finished || order.shopHandover.finished.supplierId !== order.supplierId || order.shopHandover.review) return send(res, 409, { error: 'production_review_not_available' });
        if (!['approved', 'rejected'].includes(body.decision)) return send(res, 400, { error: 'invalid_production_review' });
        if (body.decision === 'rejected' && (typeof body.note !== 'string' || !body.note.trim())) return send(res, 400, { error: 'production_review_note_required' });
        const reviewPhotos = finishedProductPhotos(store, order);
        if (!order.shopHandover.finished.photoFileIds.every(fileId => reviewPhotos.some(file => file.fileId === fileId))) return send(res, 409, { error: 'finished_product_photo_required' });
        order.shopHandover.review = { at, by: actorUserId(user), decision: body.decision, note: typeof body.note === 'string' ? body.note.trim().slice(0, 2000) : '' };
        (order.shopHandover.attempts ||= []).push({ finished: structuredClone(order.shopHandover.finished), review: structuredClone(order.shopHandover.review) });
        if (body.decision === 'rejected') { order.state = 'production'; order.shopHandover.finished = null; }
        store.notifications.push({ id: id('ntf'), userId: order.supplierId, appRole: 'supplier', type: 'order_finished_reviewed',
          orderId: order.id, title: body.decision === 'approved' ? 'Ready for rider pickup' : 'Finished products need a correction',
          body: body.decision === 'approved' ? 'Prepare packing materials. Do not pack yet; the rider checks the unpacked items first.' : order.shopHandover.review.note, read: false, at });
        notifyAdmins(store, 'order_finished_reviewed', 'Finished-product review recorded', order, `review:${at}`, { createId: id, at });
      }
      order.updatedAt = at;
      order.timeline.push({ at, state: order.state, by: actorUserId(user), note: review ? `Finished-product review: ${body.decision}` : 'Finished, unpacked products submitted for review' });
      audit(store, { actor: user, action: review ? 'order.production_review' : 'order.production_finished', entityType: 'order', entityId: order.id,
        orderId: order.id, detail: { finished: order.shopHandover.finished, review: order.shopHandover.review, attempt: order.shopHandover.attempts?.at(-1) || null } });
      notifyOrderParties(store, order, { createId: id, at });
      queueOrderInvalidate(store, order, ['orders', 'jobs']);
      await save(store);
      return send(res, 200, { order: await publicOrder(order, user, store) });
    }

    if (req.method === 'POST' && /^\/dispatch\/[^/]+\/arrived-packed$/.test(pathname)) {
      if (user.role !== 'rider' || !riderCanWork(store, user.id)) return send(res, 403, { error: 'forbidden' });
      const order = store.orders.find(row => row.id === pathname.split('/')[2] && row.riderId === user.id);
      if (!order) return send(res, 404, { error: 'order_not_found' });
      if (!riderPackingFlow(order) || order.state !== 'rider_assigned' || currentInspection(order)) return send(res, 409, { error: 'arrived_packed_not_available' });
      order.shopHandover ||= {};
      const events = order.shopHandover.arrivedPacked ||= [];
      if (!events.some(event => event.riderId === user.id && event.assignedAt === (order.riderAssignedAt || null))) {
        const at = now();
        const event = { at, riderId: user.id, supplierId: order.supplierId, assignedAt: order.riderAssignedAt || null };
        events.push(event);
        order.updatedAt = at;
        audit(store, { actor: user, action: 'order.arrived_packed', entityType: 'order', entityId: order.id, orderId: order.id, detail: event });
        notifyAdmins(store, 'order_arrived_packed', 'Shop presented an already-packed job', order, `arrived-packed:${at}`, { createId: id, at });
        queueOrderInvalidate(store, order, ['orders', 'jobs']);
        await save(store);
      }
      return send(res, 200, { order: await publicOrder(order, user, store) });
    }

    // ---- dispatch (rider) ----
    if (req.method === "GET" && pathname === "/dispatch/offers") {
      if (user.role !== "rider" && user.role !== "ops_admin" && user.role !== "super_admin") {
        return send(res, 403, { error: "forbidden" });
      }
      // A collected order is offered too. It is carried from the shop to
      // GRIDGO Office rather than to the client's door, which is a different
      // destination and not a different job. Only the unfinished
      // counter-collection shape has no journey to offer.
      const offers = store.orders.filter(
        (o) => (sameReviewData(o, user) && availableDispatch(o, store) && (user.role !== 'rider' || (riderOfferVisible(o, user.id) && riderCanReceiveOrder(store, user.id, o)))) || (!isContainedPickup(o) && !dispatchWorkHeld(store, o)
          && o.state === "rider_assigned" && o.riderId === user.id),
      );
      // Request-log fields for this read only: a one-way caller tag, the offers
      // answered, and the caller's live offers read but not answered (withheld
      // by the scoped load's policy or by this filter) -- so a log shows
      // whether a rider's read carried their offer. Logging never fails the
      // read: on any error the fields are simply left off.
      try {
        const answered = new Set(offers.map(order => order.id));
        const notReturned = (store[DISPATCH_OFFERS_WITHHELD] || 0)
          + store.orders.filter(order => !answered.has(order.id) && riderOfferVisible(order, user.id)).length;
        res.gridgoRequestLogFields = `caller=${requestLogCallerTag(user.id)} offers=${offers.length} offers_not_returned=${notReturned}`;
      } catch {
        delete res.gridgoRequestLogFields;
      }
      res.setHeader('Cache-Control', 'private, no-store, max-age=0');
      return send(res, 200, { serverTime: now(), offers: await Promise.all(offers.map(async order => {
        const projected = await publicOrder(order, user, store);
        return { ...projected, cargoSummary: cargoSummaryFor(store, order),
          travelEstimate: { distanceMeters: projected.deliveryDistanceMeters ?? null, durationSeconds: null, source: 'order_snapshot' } };
      })) });
    }

    if (req.method === 'POST' && /^\/dispatch\/[^/]+\/decline$/.test(pathname)) {
      if (user.role !== 'rider' || !riderCanWork(store, user.id)) return send(res, 403, { error: 'forbidden' });
      const order = store.orders.find(o => o.id === pathname.split('/')[2]);
      const body = await readBody(req);
      if (declineDispatchOffer(store, order, user.id, body.offerId, { at: now(), id, audit })) await save(store);
      return send(res, 200, { ok: true });
    }

    if (req.method === "POST" && /^\/dispatch\/[^/]+\/accept$/.test(pathname)) {
      if (user.role !== "rider" || !riderCanWork(store,user.id)) return send(res, 403, { error: "forbidden" });

      const orderId = pathname.split("/")[2];
      const order = store.orders.find((o) => o.id === orderId);
      const acceptBody = await readBody(req);
      if (order?.cash && order.riderId!==user.id && !(order.dispatchOffer?.status==='offered' && order.dispatchOffer.riderId===user.id)) return send(res,403,{error:'forbidden'});
      const cashAccept = order?.cash ? await cashRequest(database,req,user,acceptBody) : null;
      if (cashAccept?.cached) return send(res,cashAccept.cached.status,cashAccept.cached.body);
      if (!order || order.state !== "ready_for_dispatch" || order.riderId) return send(res, 409, { error: "not_offerable", message: "This job is no longer available. Refresh Offers to choose another job." });
      // A collected order needs a rider too — it is carried to GRIDGO Office
      // rather than to the client's door. Only the unfinished counter-pickup
      // shape has no journey to offer.
      if (isContainedPickup(order)) {
        return send(res, 409, { error: "pickup_fulfillment_not_available" });
      }
      if (order.operatingClock) requireOperatingHours(store.settings, now(), "Dispatch");
      requireShopDispatchHours(order, store.settings, now());
      requireDispatchOffer(store, order, user.id, acceptBody.offerId, now());
      if (order.cash) {
        if (!acceptBody.offerId) cashFail('cash_offer_id_required',400);
        if (order.cashProgress?.redelivery?.paidAt) {
          Object.assign(order.cashProgress.redelivery,{riderId:user.id,assignedAt:now()});
        } else {
          if (acceptBody.shopCashConfirmed!==true) cashFail('cash_shop_funds_confirmation_required',400);
          if (!cashCovered(store,order,user.id)) cashFail('cash_wallet_insufficient');
          (order.cashProgress||={version:1}).acceptedCashAmounts=cashAmounts(order);
          const share=cashAmounts(order).gridgoMinor;
          if (share) await reserveCash(database,order.id,user.id,share);
        }
      }
      order.riderId = user.id;
      order.riderAssignedAt = now();
      recordStarterAcceptance(store, order, user.id, { at: order.riderAssignedAt, id, audit });
      delete order.riderProgress;
      order.state = "rider_assigned";
      order.updatedAt = now();
      order.timeline.push({ at: order.updatedAt, state: order.state, by: actorUserId(user), note: "Rider accepted" });
      syncJobsWithOrder(store, order, order.updatedAt);
      notifyOrderParties(store, order, { createId: id, at: order.updatedAt });
      queueOrderInvalidate(store, order, ["dispatch", "orders", "jobs"]);
      await save(store);
      if (cashAccept) {
        const response = await cashAccept.finish({status:200,body:{order:await publicOrder(order,user,store)}});
        return send(res,response.status,response.body);
      }
      return send(res, 200, { order: await publicOrder(order, user, store) });
    }

    if (req.method === "POST" && /^\/dispatch\/[^/]+\/(pickup-checklist|pickup-confirm)$/.test(pathname)) {
      if (user.role !== "rider" || !riderCanWork(store,user.id)) return send(res, 403, { error: "forbidden" });

      const orderId = pathname.split("/")[2];
      const order = store.orders.find((candidate) => candidate.id === orderId && candidate.riderId === user.id);
      if (!order) return send(res, 404, { error: "order_not_found" });
      if (order.cash && !order.cashProgress?.shopPaidAt) cashFail('cash_shop_receipt_required');
      // The rider is already assigned and at the shop: hours gate new dispatch only, never this handover.
      if (order.state !== "rider_assigned") {
        return send(res, 409, {
          error: "pickup_checklist_not_available",
          message: "The pickup checklist is available only before transport begins. Refresh the delivery to see its current step.",
          state: order.state,
        });
      }
      const openEscalation = (store.escalations || []).find(
        (item) => item.orderId === order.id && item.status === "open",
      );
      if (riderPinBlocksPickup(store, order)) {
        return send(res, 409, { error: "express_rider_pin_required",
          message: "Tap I'm on my way, then give the shop your 6-digit PIN before the pickup checks." });
      }
      if (openEscalation) {
        return send(res, 409, {
          error: "pickup_escalation_open",
          message: "Do not transport this order. Wait for Operations to resolve the failed pickup check, then repeat all six checks.",
          escalationId: openEscalation.id,
        });
      }
      const body = await readBody(req);
      const confirming = pathname.endsWith('/pickup-confirm');
      const riderPacks = riderPackingFlow(order);
      if (confirming && !riderPacks) return send(res, 409, { error: 'handover_flow_not_available' });
      if (riderPacks && claimBlocksHandover(store, order)) return send(res, 409, { error: 'claim_hold_active' });
      const inspection = currentInspection(order);
      if (confirming) {
        if (!inspection) return send(res, 409, { error: 'unpacked_inspection_required' });
        if (!inspectedPackingPhotos(store, order).length) return send(res, 409, { error: 'packing_photo_required' });
        body.checks = inspection.checks;
        body.counts = inspection.counts;
      }
      let checks = Array.isArray(body.checks) ? body.checks : [];
      const expected = new Set(PICKUP_CHECK_CODES);
      const received = new Set(checks.map((item) => item?.code));
      const valid =
        checks.length === PICKUP_CHECK_CODES.length &&
        received.size === PICKUP_CHECK_CODES.length &&
        checks.every((item) => expected.has(item?.code) && typeof item.passed === "boolean");
      if (!valid) {
        return send(res, 400, {
          error: "invalid_pickup_checklist",
          message: "Complete each of the six pickup checks once and mark every check passed or failed.",
          requiredCheckCodes: PICKUP_CHECK_CODES,
        });
      }
      const countItems = pickupCountItemsFor(store, order);
      if (!countItems) return send(res, 409, {
        error: "pickup_count_unavailable",
        message: "The order snapshot has no valid expected count. Ask Operations to review it before pickup.",
      });
      const submittedCounts = Array.isArray(body.counts) ? body.counts : [];
      const countIds = new Set(submittedCounts.map((item) => item?.lineItemId));
      if (submittedCounts.length !== countItems.length || countIds.size !== countItems.length
          || !submittedCounts.every((item) => item && countItems.some((expected) => expected.lineItemId === item.lineItemId)
            && Number.isSafeInteger(item.countedQuantity) && item.countedQuantity >= 0)) {
        return send(res, 400, {
          error: "invalid_pickup_counts",
          message: "Record a nonnegative integer countedQuantity for every pickupCountItems lineItemId exactly once.",
        });
      }
      const counts = countItems.map(({ lineItemId, expectedQuantity }) => ({
        lineItemId, expectedQuantity,
        countedQuantity: submittedCounts.find((item) => item.lineItemId === lineItemId).countedQuantity,
      }));
      const quantityMismatch = counts.some((item) => item.countedQuantity !== item.expectedQuantity);
      // A checked box cannot override the pieces actually counted. Preserve
      // an explicit quantity failure even if its numbers happen to match.
      checks = checks.map(({ code, passed }) => ({ code, passed: passed && !(code === "quantity_match" && quantityMismatch) }));
      const failedCheckCodes = checks.filter((item) => !item.passed).map((item) => item.code);
      const checkedAt = now();
      if (failedCheckCodes.length) {
        const failureNote = String(body.failureNote || "").trim();
        const evidenceFileIds = Array.isArray(body.evidenceFileIds) ? [...new Set(body.evidenceFileIds)] : [];
        if (!failureNote || evidenceFileIds.length === 0) {
          return send(res, 400, {
            error: "checklist_evidence_required",
            message: "Describe the failed pickup check and attach at least one photo before escalating it.",
            failedCheckCodes,
          });
        }
        const invalidEvidence = evidenceFileIds.find(
          (fileId) => !attachedReadyOrderFile(store, order, fileId, "delivery_photo", user.id),
        );
        if (invalidEvidence) {
          return send(res, 400, {
            error: "invalid_checklist_evidence",
            message: "Attach each failure photo to this order before submitting the pickup escalation.",
            fileId: invalidEvidence,
          });
        }
        const escalation = {
          id: id("esc"),
          type: "pickup_check_failed",
          status: "open",
          orderId: order.id,
          riderId: user.id,
          supplierId: order.supplierId,
          failedCheckCodes,
          checks: structuredClone(checks),
          counts,
          evidenceFileIds,
          failureNote,
          createdAt: checkedAt,
          resolvedAt: null,
          resolvedBy: null,
          resolution: null,
        };
        store.escalations.push(escalation);
        order.pickupChecklist = {
          status: "failed_escalated",
          checks: structuredClone(checks),
          counts,
          evidenceFileIds,
          failureNote,
          completedAt: checkedAt,
          completedBy: user.id,
          escalationId: escalation.id,
          signOffPrompt: PICKUP_SIGN_OFF_PROMPT,
          handoffSignature: null,
        };
        order.updatedAt = checkedAt;
        order.timeline.push({
          at: checkedAt,
          state: order.state,
          by: actorUserId(user),
          note: `Pickup blocked and escalated: ${failedCheckCodes.join(", ")}`,
          escalationId: escalation.id,
          ...outsideHoursMark(order, store.settings, checkedAt),
        });
        for (const membership of privilegedAdminMemberships(store)) {
          store.notifications.push({
            id: id("ntf"),
            userId: membership.userId,
            appRole: membership.role,
            type: "pickup_check_escalation",
            orderId: order.id,
            title: "Pickup blocked by a failed quality check",
            body: `${failedCheckCodes.join(", ")}: ${failureNote} The rider is waiting for Operations instruction.`,
            read: false,
            at: checkedAt,
          });
        }
        audit(store, {
          actor: user,
          action: "pickup_checklist.escalate",
          entityType: "escalation",
          entityId: escalation.id,
          orderId: order.id,
          detail: { failedCheckCodes, counts, evidenceFileIds },
          reason: failureNote,
        });
        queueInvalidate(store, { resource: "escalations", id: escalation.id, riderId: user.id });
        queueOrderInvalidate(store, order, ["orders"]);
        await save(store);
        return send(res, 200, { order: await publicOrder(order, user, store), escalation });
      }

      if (riderPacks && !confirming) {
        order.pickupChecklist = { status: 'inspected', inspectionId: id('inspection'), checks: structuredClone(checks), counts,
          completedAt: checkedAt, completedBy: user.id, handoffSignature: null, signOffPrompt: PICKUP_SIGN_OFF_PROMPT };
        (order.shopHandover ||= {}).inspections ||= [];
        order.shopHandover.inspections.push(structuredClone(order.pickupChecklist));
        order.updatedAt = checkedAt;
        audit(store, { actor: user, action: 'pickup_checklist.inspected', entityType: 'order', entityId: order.id, orderId: order.id,
          detail: { inspectionId: order.pickupChecklist.inspectionId, checks, counts } });
        notifyAdmins(store, 'order_unpacked_checked', 'Rider checked the unpacked products', order, order.pickupChecklist.inspectionId, { createId: id, at: checkedAt });
        queueOrderInvalidate(store, order, ['orders', 'jobs']);
        await save(store);
        return send(res, 200, { order: await publicOrder(order, user, store) });
      }

      /*
        Six passes move nothing on their own. Custody changes hands only once
        the supplier has signed for the handoff on the rider's phone, so the
        same request has to carry that signature: a client that does not know
        about it is refused here rather than allowed to take the package on
        the strength of the checks alone. The signature file is uploaded and
        attached first (purpose `handoff_signature`); this request names it.
      */
      const signature = body.signature && typeof body.signature === "object" ? body.signature : null;
      const signatureFileId = String(signature?.fileId || "").trim();
      if (!signatureFileId) {
        return send(res, 409, {
          error: "handoff_signature_required",
          message: "All six checks passed, but the package cannot move until the supplier signs the handoff on the rider's phone. Attach the signature as a handoff_signature file and send its fileId with the checks.",
        });
      }
      const signerName = String(signature.signerName || "").trim();
      if (signerName.length < 2 || signerName.length > 120) {
        return send(res, 400, {
          error: "handoff_signer_name_required",
          message: "Send the name of the person at the shop who signed, between 2 and 120 characters.",
        });
      }
      if (!attachedReadyOrderFile(store, order, signatureFileId, "handoff_signature", user.id)) {
        return send(res, 400, {
          error: "invalid_handoff_signature",
          message: "Attach the signature to this order as a handoff_signature file before submitting the checks.",
          fileId: signatureFileId,
        });
      }
      if (riderPacks && !attachedReadyOrderFile(store, order, signatureFileId, 'handoff_signature', user.id).references
        .some(ref => ref.type === 'order' && ref.id === order.id && ref.inspectionId === inspection.inspectionId)) {
        return send(res, 400, { error: 'invalid_handoff_signature' });
      }
      const packedFileIds = riderPacks ? inspectedPackingPhotos(store, order).map(file => file.fileId) : [];
      const handoffSignature = {
        fileId: signatureFileId,
        signerName,
        signedAt: checkedAt,
        riderId: user.id,
        checklistHash: checklistDigest(order.id, checks, counts),
      };

      order.pickupChecklist = {
        ...(riderPacks ? { inspectionId: inspection.inspectionId, inspectedAt: inspection.completedAt, packedPhotoFileIds: packedFileIds } : {}),
        status: "passed",
        checks: structuredClone(checks),
        counts,
        evidenceFileIds: [],
        failureNote: null,
        completedAt: checkedAt,
        completedBy: user.id,
        escalationId: order.pickupChecklist?.escalationId || null,
        signOffPrompt: PICKUP_SIGN_OFF_PROMPT,
        handoffSignature,
      };
      order.state = "picked_up";
      order.updatedAt = checkedAt;
      order.timeline.push({
        at: checkedAt,
        state: "picked_up",
        by: actorUserId(user),
        note: `All six pickup checks passed; ${signerName} signed the handoff on the rider's phone`,
        fileId: signatureFileId,
        ...outsideHoursMark(order, store.settings, checkedAt),
      });
      audit(store, {
        actor: user,
        action: "pickup_checklist.handoff_signed",
        entityType: "order",
        entityId: order.id,
        orderId: order.id,
        detail: { fileId: signatureFileId, signerName, counts, packedPhotoFileIds: packedFileIds, checklistHash: handoffSignature.checklistHash },
      });
      notifyOrderParties(store, order, { createId: id, at: checkedAt });
      queueOrderInvalidate(store, order, ["orders", "jobs"]);
      // finalSave leaves the graph read-only for the response.
      await save(store, { finalSave: true });
      return send(res, 200, {
        order: await publicOrder(order, user, store),
        signOffPrompt: PICKUP_SIGN_OFF_PROMPT,
        handoffSignature,
      });
    }

    // Rider-reported progress never advances the governed pickup or delivery state.
    if (req.method === 'POST' && /^\/dispatch\/[^/]+\/milestones$/.test(pathname)) {
      if (user.role !== 'rider' || !riderCanWork(store, user.id)) return send(res, 403, { error: 'forbidden' });
      const order = store.orders.find(row => row.id === pathname.split('/')[2] && row.riderId === user.id);
      if (!order) return send(res, 404, { error: 'order_not_found' });
      const { milestone } = await readBody(req);
      if (!['heading_to_shop', 'at_shop', 'arrived'].includes(milestone)) return send(res, 400, { error: 'invalid_delivery_milestone' });
      const allowed = milestone === 'arrived' ? ['picked_up', 'out_for_delivery'] : ['rider_assigned'];
      if (order.fulfillmentMode !== 'delivery' || !allowed.includes(order.state) || order.deliveryEvidence?.recordedAt) {
        return send(res, 409, { error: 'delivery_milestone_not_available' });
      }
      const assignedAt = assignmentTime(order);
      if (order.riderProgress?.riderId !== user.id || order.riderProgress?.assignedAt !== assignedAt) {
        order.riderProgress = { riderId: user.id, assignedAt, events: {} };
      }
      const events = order.riderProgress.events;
      if (!events[milestone]) {
        if (milestone === 'heading_to_shop' && events.at_shop) return send(res, 409, { error: 'delivery_milestone_out_of_order' });
        const at = now();
        events[milestone] = at;
        order.updatedAt = at;
        const label = { heading_to_shop: 'Heading to the shop', at_shop: 'At the shop', arrived: 'Arrived' }[milestone];
        const recipients = [{ userId: order.clientId, role: 'client' }, ...privilegedAdminMemberships(store)];
        for (const membership of recipients) store.notifications.push({
          id: id('ntf'), userId: membership.userId, appRole: membership.role,
          type: 'rider_delivery_milestone', orderId: order.id, title: label,
          body: `Delivery progress: ${label.toLowerCase()}.`, read: false, at,
        });
        audit(store, { actor: user, action: 'dispatch.milestone', entityType: 'order', entityId: order.id,
          orderId: order.id, detail: { milestone } });
        queueOrderInvalidate(store, order, ['orders', 'dispatch']);
        await save(store);
      }
      return send(res, 200, { order: await publicOrder(order, user, store) });
    }

    if (req.method === "POST" && /^\/dispatch\/[^/]+\/location$/.test(pathname)) {
      if (user.role !== "rider" || !riderCanWork(store,user.id)) return send(res, 403, { error: "forbidden" });
      const orderId = pathname.split("/")[2];
      const order = store.orders.find((o) => o.id === orderId && o.riderId === user.id);
      if (!order) return send(res, 404, { error: "order_not_found" });
      if (!["rider_assigned", "picked_up", "out_for_delivery"].includes(order.state)) {
        return send(res, 409, { error: "tracking_not_active", state: order.state });
      }
      const body = await readBody(req);
      const receivedMs = Date.parse(req.receivedAt);
      const rejectLocation = (code) => {
        console.warn(JSON.stringify({ event: 'rider_location_rejected', orderId, riderId: user.id,
          receivedAt: req.receivedAt, code }));
        return send(res, 400, { error: code });
      };
      const sourceMs = body.recordedAt == null ? receivedMs
        : typeof body.recordedAt === 'string' ? Date.parse(body.recordedAt) : NaN;
      if (!Number.isFinite(sourceMs)) return rejectLocation('invalid_location_timestamp');
      const recordedAt = new Date(sourceMs).toISOString();
      const fixMs = Date.parse(recordedAt);
      if (fixMs > receivedMs + 30000 || fixMs < receivedMs - 5 * 60 * 1000) return rejectLocation('invalid_location_timestamp');
      if (!Number.isFinite(body.lat) || Math.abs(body.lat)>90 || !Number.isFinite(body.lng) || Math.abs(body.lng)>180 || (body.accuracy != null && (!Number.isFinite(body.accuracy) || body.accuracy < 0))) return rejectLocation('invalid_location');
      const latest = latestPing(currentRiderPings(store, order));
      if (latest && Date.parse(latest.at) >= fixMs) {
        console.info(JSON.stringify({ event: 'rider_location_ignored', orderId, riderId: user.id,
          receivedAt: req.receivedAt, code: 'out_of_order_fix' }));
        return send(res, 200, { ping: latest, ignored: true });
      }
      // A delayed handset fix from before the handoff is still a pick-up ping,
      // even if it arrives after the checklist has moved the order forward.
      const pickupAt = pickupTime(order);
      const pickupLeg = order.state === "rider_assigned" || (pickupAt && fixMs < Date.parse(pickupAt));
      const ping = {
        id: id("ping"),
        orderId,
        riderId: user.id,
        lat: Number(body.lat),
        lng: Number(body.lng),
        accuracy: body.accuracy ?? null,
        at: recordedAt,
        receivedAt: req.receivedAt,
        processedAt: now(),
        leg: pickupLeg ? "pickup" : "delivery",
      };
      store.locationPings.push(ping);
      await save(store);
      return send(res, 201, { ping });
    }

    // Latest rider location for tracking (assigned rider, client, supplier, ops/super).
    if (req.method === "GET" && /^\/dispatch\/[^/]+\/location$/.test(pathname)) {
      const orderId = pathname.split("/")[2];
      const order = store.orders.find((o) => o.id === orderId);
      if (!order) return send(res, 404, { error: "order_not_found" });
      if (!canViewOrderLocation(user, order, store)) return send(res, 403, { error: "forbidden" });
      if (user.role === "supplier" && order.state !== "rider_assigned") {
        const pickedUp = Boolean(order.pickupChecklist?.completedAt)
          || ["picked_up", "out_for_delivery", "awaiting_collection", "delivered", "issue_window_open", "completed", "payout_released"].includes(order.state);
        return send(res, 200, { ping: null, ...(pickedUp ? { hidden: "picked_up" } : {}) });
      }
      const point = mapPointOrNull(order.pickup);
      const shop = user.role === "supplier" ? { shop: point ? { lat: point.lat, lng: point.lng } : null } : {};
      const pings = currentRiderPings(store, order).filter(p => user.role !== 'supplier' || p.leg === 'pickup');
      const ping = latestPing(pings);
      if (user.role === 'client') {
        const visible = clientRiderLocationPing(order, ping);
        // Explicit fields keep server receive/queue diagnostics private to staff and the rider.
        const publicPing = visible ? { id: visible.id, orderId, riderId: visible.riderId,
          lat: visible.lat, lng: visible.lng, accuracy: visible.accuracy ?? null, at: visible.at, leg: 'delivery' } : null;
        return send(res, 200, { ping: publicPing, tracking: clientTracking(order, ping, store.settings, store.version) });
      }
      return send(res, 200, { ping, ...shop });
    }

    if (req.method === "POST" && /^\/dispatch\/[^/]+\/delivery$/.test(pathname)) {
      if (user.role !== "rider" || !riderCanWork(store,user.id)) return send(res, 403, { error: "forbidden" });
      const orderId = pathname.split("/")[2];
      const order = store.orders.find((candidate) => candidate.id === orderId && candidate.riderId === user.id);
      if (!order) return send(res, 404, { error: "order_not_found" });
      const cashDeliveryBody = order.cash ? await readBody(req) : null;
      const cashDelivery = order.cash ? await cashRequest(database,req,user,cashDeliveryBody) : null;
      if (cashDelivery?.cached) return send(res,cashDelivery.cached.status,cashDelivery.cached.body);
      if (!["picked_up", "out_for_delivery"].includes(order.state)) {
        return send(res, 409, {
          error: "delivery_not_available",
          message: "Complete the pickup checklist and begin transport before recording delivery.",
          state: order.state,
        });
      }
      /*
       Money is owed by whoever is being handed the job.

       On a delivery that is the client at their own door, so the rider holds
       the package until the balance clears. A collected job is only being put
       on GRIDGO's own shelf; blocking that strands a rider at our office
       waiting on something no one present can do, and the job can never move
       again. The gate moves to the counter, where the client actually is.
      */
      if (!carriedToOffice(order) && !paymentSettled(order.payments?.final_online)) {
        return send(res, 409, {
          error: "final_payment_not_confirmed",
          message: "Operations must confirm the client's final online payment before the rider completes delivery.",
        });
      }
      if (order.moneyModelVersion === 1) {
        const deliveredMilestone = (order.payoutMilestones || []).find((milestone) => milestone.code === "delivered");
        if (!deliveredMilestone?.pofFileIds?.length) {
          return send(res, 409, {
            error: "pof_required",
            message: "Attach the delivered Proof of Fulfilment before completing this legacy delivery.",
            milestoneCode: "delivered",
          });
        }
      }
      const body = await readBody(req);
      if (!["photo", "signature"].includes(body.evidenceType)) {
        return send(res, 400, {
          error: "invalid_delivery_evidence_type",
          message: "Choose photo evidence, or signature only when the camera cannot be used.",
          allowed: ["photo", "signature"],
        });
      }
      const evidenceFileId = String(body.evidenceFileId || "");
      if (!attachedReadyOrderFile(store, order, evidenceFileId, "delivery_photo", user.id)) {
        return send(res, 400, {
          error: "delivery_evidence_required",
          message: "Attach the delivery photo or signature image to this order before completing delivery.",
        });
      }
      const reminder = validateDeliveryReminder(store, order, body);
      if (!carriedToOffice(order) && order.handover) {
        const denied = checkHandoverAttempt(order, body.otp, now());
        audit(store, { actor: user,
          action: denied ? 'delivery.handover_otp_rejected' : 'delivery.handover_otp_verified',
          entityType: 'order', entityId: order.id, orderId: order.id,
          detail: denied ? { error: denied.body.error, failedAttempts: order.handover.failedAttempts || 0,
            ...(order.handover.retryAfter ? { retryAfter: order.handover.retryAfter } : {}) } : null });
        if (denied) { await save(store); return send(res, denied.status, denied.body); }
      }
      if (!carriedToOffice(order) && order.orderType === 'scan_copy') {
        if (body.originalReturned !== true) {
          return send(res, 409, {
            error: 'scan_copy_original_return_required',
            message: 'Confirm the paper original was returned in the same package before completing delivery.',
          });
        }
      }
      const deliveredAt = now();
      if (!carriedToOffice(order) && order.orderType === 'scan_copy' && order.scanCopy) {
        order.scanCopy.originalReturnedAt = deliveredAt;
        order.scanCopy.originalReturnedBy = actorUserId(user);
        order.scanCopy.originalReturnMethod = 'same_package_delivery';
        order.scanCopy.status = 'original_returned';
      }
      finalizeDeliveryPackagePhotos(store, order, reminder);
      order.deliveryEvidence = {
        fileId: evidenceFileId,
        evidenceType: body.evidenceType,
        riderId: user.id,
        recordedAt: deliveredAt,
      };
      if (reminder) {
        store.deliveryReminders.push({ orderId: order.id, clientId: order.clientId, riderId: user.id,
          deliveredAt, ...reminder });
        audit(store, { actor: user, action: 'delivery.reminder_recorded', entityType: 'order', entityId: order.id,
          orderId: order.id, detail: reminder });
        notifyAdmins(store, 'delivery_reminder_recorded', 'Delivery reminder recorded', order,
          `delivery-reminder:${order.id}`, { createId: id, at: deliveredAt });
      }
      recordDeliveryProof(order, evidenceFileId, store.files);
      if (carriedToOffice(order)) {
        await completeRiderCommission({ db: database, store, order, user, at: deliveredAt, id, audit });
        await creditRiderDelivery(database, store, order, user, { at: deliveredAt, audit });
        order.state = "awaiting_collection";
        order.awaitingCollectionAt = deliveredAt;
        order.updatedAt = deliveredAt;
        order.timeline.push({
          at: deliveredAt,
          state: "awaiting_collection",
          by: actorUserId(user),
          note: "Left at GRIDGO Office for the client to collect",
          fileId: evidenceFileId,
          ...outsideHoursMark(order, store.settings, deliveredAt),
        });
        notifyOrderParties(store, order, { createId: id, at: deliveredAt });
        queueOrderInvalidate(store, order, ["orders", "jobs"]);
        await save(store);
        return send(res, 200, { order: await publicOrder(order, user, store) });
      }
      // Older rider builds have no preparation call; still issue atomically before handover.
      if (order.cash) {
        if (body.receiptMode!=='digital' || !body.acknowledgementSignature?.fileId) cashFail('cash_client_signature_required',400);
        if (!order.cashProgress?.redelivery?.paidAt && !order.cashProgress?.collectedAt) await collectCash({db:database,store,order,user,body,at:deliveredAt,id,audit});
      }
      const { receipt } = await issueAcknowledgement({ database, store, order, user, now: () => deliveredAt, id, audit });
      recordAcknowledgementSignature({ store, order, user, receipt, signature: body.acknowledgementSignature,
        at: deliveredAt, id, audit, digitalRequired: body.receiptMode === 'digital' });
      await completeRiderCommission({ db: database, store, order, user, at: deliveredAt, id, audit });
      await creditRiderDelivery(database, store, order, user, { at: deliveredAt, audit });
      if (order.cashProgress?.redelivery?.paidAt) await settleCashRedelivery({db:database,store,order,user,at:deliveredAt,id,audit});
      completeHandover(store, order, { actor: user, at: deliveredAt, id,
        note: body.evidenceType === 'photo' ? 'Delivery completed with photo evidence' : 'Delivery completed with signature evidence', fileId: evidenceFileId,
        mark: outsideHoursMark(order, store.settings, deliveredAt) });
      await save(store);
      if (cashDelivery) {
        const response = await cashDelivery.finish({status:200,body:{order:await publicOrder(order,user,store)}});
        return send(res,response.status,response.body);
      }
      return send(res, 200, { order: await publicOrder(order, user, store) });
    }

    /*
     The counter hand-over: the second ending a collected job has.

     A rider's proof says the job reached our shelf, which is not the same as
     the client having it. This is the moment it leaves GRIDGO -- so it is the
     moment the balance has to be settled, and the moment the complaint window
     starts running.
    */
    if (req.method === "POST" && /^\/orders\/[^/]+\/collection$/.test(pathname)) {
      if (!isOps(user)) return send(res, 403, { error: "forbidden" });
      const orderId = pathname.split("/")[2];
      const order = store.orders.find((candidate) => candidate.id === orderId);
      if (!order) return send(res, 404, { error: "order_not_found" });
      if (order.handover?.qrToken) return send(res, 409, {
        error: 'hub_claim_required', message: 'Scan the QR and matching OTP using the staff claim endpoint.',
        claimPath: '/staff/hub/claims',
      });
      if (order.state !== "awaiting_collection") {
        return send(res, 409, {
          error: "collection_not_available",
          message: "This order is not waiting at the counter. Refresh it to see where it actually is.",
          state: order.state,
        });
      }
      if (!paymentSettled(order.payments?.final_online)) {
        return send(res, 409, {
          error: "final_payment_not_confirmed",
          message: "Confirm the client's remaining balance before releasing this order at the counter.",
        });
      }
      const body = await readBody(req);
      const receivedBy = String(body.receivedBy || "").trim();
      if (!receivedBy) {
        return send(res, 400, {
          error: "collector_name_required",
          message: "Record who collected this order. A counter hand-over with no name cannot be checked later.",
        });
      }
      const collectedAt = now();
      order.collection = { receivedBy, recordedBy: user.id, at: collectedAt };
      completeHandover(store, order, { actor: user, at: collectedAt, id, note: `Collected at GRIDGO Office by ${receivedBy}` });
      audit(store, {
        actor: user,
        action: "order_collected",
        entityType: "order",
        entityId: order.id,
        orderId: order.id,
        detail: { receivedBy },
      });
      queueOrderInvalidate(store, order, ["orders"]);
      await save(store);
      return send(res, 200, { order: await publicOrder(order, user, store) });
    }

    if (req.method === "POST" && /^\/dispatch\/[^/]+\/proof$/.test(pathname)) {
      return send(res, 410, {
        error: "dispatch_proof_route_retired",
        message: "Use the pickup checklist or delivery evidence route. Direct proof names and cash collection are no longer accepted.",
      });
    }

    // ---- supplier jobs helper alias ----
    if (req.method === "GET" && pathname === "/jobs") {
      if (user.role !== "supplier" || !supplierCanWork(store,user.id)) return send(res, 403, { error: "forbidden" });
      return send(res, 200, {
        jobs: await publicOrderList(store.orders
          .filter((o) => o.supplierId === user.id && supplierArtworkReleased(o)), user, store),
      });
    }

    return send(res, 404, { error: "not_found", path: pathname });
  } catch (err) {
    if (err instanceof RetryUnderDomainLock) throw err;
    if (res.gridgoTransitionRefusal && Number.isInteger(err?.status) && err.status >= 400 && err.status < 500 && err.code) {
      return sendDomainError(res, err);
    }
    database.markRollback();
    if (res.headersSent) {
      res.destroy(err);
      return;
    }
    if (err instanceof AttachmentError || (err && Number.isInteger(err.status) && err.code)) {
      return sendDomainError(res, err, { afterCommit: false });
    }
    if (isEarlyAccessRoute(pathname) || isStaffEarlyAccessRoute(pathname)) {
      console.error({ event: 'early_access_request_failed', code: /^[0-9A-Z]{5}$/.test(err?.code || '') ? err.code : 'unknown' });
    } else if (req.method === 'POST' && pathname === '/files') {
      console.error({ event: 'file_upload_failed', code: /^[0-9A-Z]{5}$/.test(err?.code || '') ? err.code : 'unknown' });
    } else if (pathname.startsWith('/me/shop-team')) {
      // PostgreSQL errors can include entire invite rows in detail/message.
      // Keep hashes and recipient data out of diagnostics, including failed saves.
      console.error({ event: 'shop_invite_request_failed', code: /^[0-9A-Z]{5}$/.test(err?.code || '') ? err.code : 'unknown' });
    } else {
      console.error({ event: 'request_failed', requestId: res.requestTrace?.id,
        code: /^[0-9A-Z]{5}$/.test(err?.code || '') ? err.code : 'unknown' });
    }
    return send(res, 500, {
      error: "server_error",
      message: "GRIDGO could not complete that request. Try again, or check the API log if the problem continues.",
    }, { afterCommit: false });
  }
}

const loggedPaths = new Set([
  '/health', '/me', '/me/supplier-profile', '/me/home-summary', '/auth/me',
  '/orders', '/jobs', '/notifications', '/notifications/stream', '/settings', '/taxonomy',
  '/files', '/me/matches', '/me/matches/next', '/express/preview', '/express/drafts', '/express/ask-price', '/me/carts',
  '/dispatch/offers',
]);

/** First 8 hex of SHA-256 of the user id: joins one caller's log lines, never names them. */
function requestLogCallerTag(userId) {
  return crypto.createHash('sha256').update(String(userId)).digest('hex').slice(0, 8);
}

function requestLogPath(pathname) {
  if (loggedPaths.has(pathname)) return pathname;
  if (/^\/catalog\/shops\/[^/]+$/.test(pathname)) return '/catalog/shops/:id';
  if (/^\/orders\/[^/]+$/.test(pathname)) return '/orders/:id';
  if (isArtworkCheckout('POST', pathname)) return '/me/carts/:id/checkout';
  if (/^\/me\/carts\/[^/]+$/.test(pathname)) return '/me/carts/:id';
  if (/^\/me\/carts\/[^/]+\/lines$/.test(pathname)) return '/me/carts/:id/lines';
  if (/^\/me\/carts\/[^/]+\/lines\/[^/]+$/.test(pathname)) return '/me/carts/:id/lines/:lineId';
  if (isShopProfileRoute(pathname)) return '/shops/:id/profile';
  return requestLogTemplate(pathname);
}

/**
 * Mask known dynamic positions even for word-shaped identifiers. Fall back
 * to the bounded segment convention for routes without a fixed template.
 */
function requestLogTemplate(pathname) {
  const segments = String(pathname).split('/').slice(1);
  if (segments.length > 8) return '/:other';
  if (segments.length >= 2 && ['orders', 'dispatch', 'files'].includes(segments[0])) segments[1] = ':id';
  return '/' + segments.map((segment) => (/^[a-z][a-z-]{0,39}$/.test(segment) ? segment : ':id')).join('/');
}

function logHttpRequest(req, res, pathname) {
  const trace = res.requestTrace;
  const log = aborted => {
    const durations = Object.entries(requestTiming(trace)).map(([name, value]) => `${name}=${value}`).join(' ');
    console.log(`[gridgo-api] ${req.method} ${requestLogPath(pathname)} ${aborted ? 0 : res.statusCode} ${Math.round(performance.now() - trace.start)}ms request_id=${trace.id} ${durations}${trace.completeLoads ? ` full=${trace.completeLoads} cached=${trace.cachedLoads || 0}` : ''}${res.gridgoRequestLogFields ? ` ${res.gridgoRequestLogFields}` : ''}${aborted ? ' aborted=1' : ''}`);
  };
  res.once('finish', () => log(false));
  res.once('close', () => { if (!res.writableFinished) log(true); });
}

/** Thrown by a lock-free read that found work to commit; nothing was sent. */
class RetryUnderDomainLock extends Error {}
const LOCK_FREE_EXPRESS_READS = new Set(["/express/shops", "/express/preview"]);

const server = http.createServer({ ServerResponse: TimedResponse }, (req, res) => {
  traceRequest(req, res, () => dispatchRequest(req, res));
});
server.on('checkContinue', (req, res) => traceRequest(req, res, () => dispatchRequest(req, res, true)));

function runLockFreeExpressRead(req, res, pathname) {
  req.gridgoLockFreeRead = true;
  void handleRequest(req, res).catch((error) => {
    if (!(error instanceof RetryUnderDomainLock) || res.headersSent) throw error;
    req.gridgoLockFreeRead = false;
    dispatchDomainMutation(req, res, pathname);
  });
}

/**
 * Finishes a preview request whose preparation was still running. It runs
 * after the request's own transaction, holding no connection or lock while it
 * waits; then the request is read again, whole, exactly as a new poll would
 * be. Once the budget is spent that read answers pending, as before.
 */
async function resumeHeldExpressPreview(req, res, pathname, pendingFileIds) {
  const gone = new AbortController();
  const onClose = () => gone.abort();
  res.once('close', onClose);
  let reason;
  try {
    reason = await expressPreviewHold.wait(pendingFileIds, req.gridgoPreviewHold.remaining(), { signal: gone.signal });
  } finally {
    res.removeListener('close', onClose);
  }
  if (reason === 'aborted' || res.destroyed || res.writableEnded) return;
  // Out of time: the same read answers, pending or not, without waiting again.
  if (reason === 'timeout') req.gridgoPreviewHold = null;
  runLockFreeExpressRead(req, res, pathname);
}

function dispatchRequest(req, res, expectContinue = false) {
  req.receivedAt = now();
  // The same WHATWG normalization handleRequest routes on — a raw string split
  // would let dot-segment paths reach a route the dispatch classified
  // differently.
  let pathname = "/";
  try {
    pathname = new URL(req.url || "/", `http://${req.headers.host || "localhost"}`).pathname;
  } catch {
    // handleRequest fails the same parse and answers 500 itself.
  }
  // Image extensions can be cached by default, including negative responses.
  if (pathname.startsWith('/catalog/media/')) res.setHeader('Cache-Control', 'private, no-store, max-age=0');
  res.requestTrace.upload = req.method === 'POST' && pathname === '/files';
  if (expectContinue && !res.requestTrace.upload) res.writeContinue();
  logHttpRequest(req, res, pathname);
  const mutatesStore = (req.method === "GET" && (isPickupChatRoute(pathname) || isClientShopChatRoute(pathname) || isOrderCallRoute(pathname))) || req.method === "POST" || req.method === "PUT" || req.method === "PATCH" || req.method === "DELETE";
  // Upload/attach routes queue their own transactions. Deletion commits intent
  // first, then holds the domain lock through the final case check and storage call.
  const isSelfQueuedFileMutation =
    (req.method === "POST" && pathname === "/files") ||
    (req.method === 'POST' && /^\/files\/[^/]+\/(preview|preview-failure)$/.test(pathname)) ||
    (req.method === "POST" && /^\/files\/[^/]+\/attach$/.test(pathname)) ||
    (req.method === "DELETE" && /^\/(?:files|me\/files)\/[^/]+$/.test(pathname));
  if (req.method === 'POST' && pathname.startsWith('/shop-codes/') && isShopCodeRoute(pathname)) {
    void handleRequest(req, res);
    return;
  }
  // Read-only despite POST: never hold the domain lock during outbound checks.
  if (req.method === "POST" && pathname === "/artwork/link-check") {
    void handleRequest(req, res);
    return;
  }
  // The file-aware printer list persists nothing, and an Express preview poll
  // writes only when it queues a preparation: both read one snapshot instead
  // of waiting behind the domain lock (each poll held it for a whole-store
  // load). A read that must write after all runs again, whole, as a mutation.
  if (req.method === "POST" && LOCK_FREE_EXPRESS_READS.has(pathname)) {
    if (pathname === '/express/preview' && expressPreviewHold.holdMs > 0) req.gridgoPreviewHold = expressPreviewHold.budget();
    runLockFreeExpressRead(req, res, pathname);
    return;
  }
  // A call list poll answers from one snapshot without the domain lock; one
  // that finds a call to end runs again, whole, as the locked mutation.
  if (req.method === "GET" && isOrderCallsListPath(pathname)) {
    // Read the body first, as the locked dispatcher does: a malformed or
    // oversized body gets that dispatcher's own 400/413 answer.
    void readBody(req).then(() => {
      req.gridgoLockFreeCallsRead = true;
      return handleRequest(req, res);
    }, (error) => { req.gridgoBodyError = error; throw new RetryUnderDomainLock(); }).catch((error) => {
      if (!(error instanceof RetryUnderDomainLock) || res.headersSent) throw error;
      req.gridgoLockFreeCallsRead = false;
      req.gridgoCallsStore = null;
      dispatchDomainMutation(req, res, pathname);
    });
    return;
  }
  if (isSelfQueuedFileMutation) {
    void handleRequest(req, res, expectContinue);
    return;
  }
  // Auth is checked before the release handler enters its domain transaction.
  if (isReleaseAnnouncementRoute(pathname)) {
    void handleRequest(req, res);
    return;
  }
  if (mutatesStore && (isFirstmateTrackerRoute(pathname) || isFirstmateIssueReportsRoute(pathname))) {
    // The firstmate service token is not a Clerk session; the route commits
    // under its own lock (the tracker's, or the issue reports').
    void handleRequest(req, res);
    return;
  }
  if (mutatesStore && (issueReportsPathname(pathname) || isEarlyAccessRoute(pathname))) {
    // These public/desk handlers read bounded bodies and own their transactions.
    // Issue reports also accept screenshots above the generic JSON cap.
    void handleRequest(req, res);
    return;
  }
  if (req.method === "POST" && pathname === "/webhooks/clerk") {
    // Raw body and Svix headers are the credential. The generic mutation
    // path would parse JSON first and demand a Clerk session JWT.
    void enqueueMutation(() => handleRequest(req, res)).catch((error) => {
      if (res.headersSent) {
        res.destroy(error);
        return;
      }
      if (error instanceof AttachmentError || (error && Number.isInteger(error.status) && error.code)) {
        sendDomainError(res, error);
        return;
      }
      send(res, 500, {
        error: "server_error",
        message: "GRIDGO could not read that request. Try again, or check the API log if the problem continues.",
      });
    });
    return;
  }
  if (mutatesStore && (isSupportChatRoute(pathname) || isStaffIssueReportsRoute(pathname) || isAdminTrackerRoute(pathname)
    || pathname === '/me/account-deletion-request/apple-revocation')) {
    // Clerk-authenticated, but its own tables and lock — do not hold the
    // domain mutation lock while someone is typing to Operations (or marking
    // an issue report, or while GitHub/Apple answers a request; tracker and
    // Apple revocation take the domain lock only for the final audit commit).
    void readBody(req)
      .then(() => verifyClerkBeforeMutation(req, pathname))
      .then(() => handleRequest(req, res))
      .catch((error) => {
        if (res.headersSent) {
          res.destroy(error);
          return;
        }
        if (error instanceof AttachmentError || (error && Number.isInteger(error.status) && error.code)) {
          sendDomainError(res, error);
          return;
        }
        send(res, 500, {
          error: "server_error",
          message: "GRIDGO could not read that request. Try again, or check the API log if the problem continues.",
        });
      });
    return;
  }
  if (mutatesStore && isSupportDeskRoute(pathname)) {
    // Public ticket submissions and Clerk desk writes commit under their own
    // advisory lock inside the handler rather than the domain lock.
    void readBody(req)
      .then(() => handleRequest(req, res))
      .catch((error) => {
        if (res.headersSent) {
          res.destroy(error);
          return;
        }
        if (error instanceof AttachmentError || (error && Number.isInteger(error.status) && error.code)) {
          sendDomainError(res, error);
          return;
        }
        send(res, 500, {
          error: "server_error",
          message: "GRIDGO could not read that request. Try again, or check the API log if the problem continues.",
        });
      });
    return;
  }
  if (isShopProfileRoute(pathname)) {
    // Shop profile read is behind its release switch (off: 404, nothing loaded)
    // and always runs lock-free against a single-shop snapshot.
    void database.query("SELECT settings FROM platform_settings WHERE singleton")
      .then(({ rows }) => {
        const settings = rows[0]?.settings || {};
        if (!shopProfileEnabled(settings)) { req.gridgoShopProfileOff = true; return handleRequest(req, res); }
        req.gridgoShopProfileSettings = settings;
        return handleRequest(req, res);
      })
      .catch((error) => {
        if (res.headersSent) {
          res.destroy(error);
          return;
        }
        if (error instanceof AttachmentError || (error && Number.isInteger(error.status) && error.code)) {
          sendDomainError(res, error);
          return;
        }
        send(res, 500, {
          error: "server_error",
          message: "GRIDGO could not read that request. Try again, or check the API log if the problem continues.",
        });
      });
    return;
  }
  if (isKnockRoute(pathname)) {
    // Knock is behind its release switch: off, every client and shop route is
    // 404 and nothing else is read. On, mutations join the domain transaction.
    void database.query("SELECT settings FROM platform_settings WHERE singleton")
      .then(({ rows }) => {
        const settings = rows[0]?.settings || {};
        if (!knockEnabled(settings)) { req.gridgoKnockOff = true; return handleRequest(req, res); }
        req.gridgoKnockSettings = settings;
        if (mutatesStore) return dispatchDomainMutation(req, res, pathname);
        return handleRequest(req, res);
      })
      .catch((error) => {
        if (res.headersSent) {
          res.destroy(error);
          return;
        }
        if (error instanceof AttachmentError || (error && Number.isInteger(error.status) && error.code)) {
          sendDomainError(res, error);
          return;
        }
        send(res, 500, {
          error: "server_error",
          message: "GRIDGO could not read that request. Try again, or check the API log if the problem continues.",
        });
      });
    return;
  }
  if (req.method === "POST" && pathname === "/express/demand") {
    // Only legacy requests without a job may use the old demand ping.
    // readBody caches the parsed JSON for both dispatch paths.
    void database.query("SELECT settings FROM platform_settings WHERE singleton")
      .then(async ({ rows }) => {
        const settings = rows[0]?.settings || {};
        const body = await readBody(req);
        if (!clientsWaitingEnabled(settings) && !Object.hasOwn(body ?? {}, 'job')) {
          return dispatchDomainMutation(req, res, pathname);
        }
        req.gridgoClientsWaitingDemand = true;
        req.gridgoClientsWaitingSettings = settings;
        await verifyClerkBeforeMutation(req, pathname);
        return handleRequest(req, res);
      })
      .catch((error) => {
        if (res.headersSent) {
          res.destroy(error);
          return;
        }
        if (error instanceof AttachmentError || (error && Number.isInteger(error.status) && error.code)) {
          sendDomainError(res, error);
          return;
        }
        send(res, 500, {
          error: "server_error",
          message: "GRIDGO could not read that request. Try again, or check the API log if the problem continues.",
        });
      });
    return;
  }
  if (mutatesStore) {
    dispatchDomainMutation(req, res, pathname);
    return;
  }
  void handleRequest(req, res);
}

/** A mutation (or a lock-free read that must write after all) in the domain transaction. */
function dispatchDomainMutation(req, res, pathname) {
  // Only a mutation bearing a verified Clerk subject enters the global
  // domain transaction. Without one, no store-mutating route is reachable:
  // anonymous or garbage-token requests end at 401/404, and the two
  // documented anonymous device routes commit through their own targeted
  // device-token transaction inside handleRequest.
  void readBody(req)
    .then(() => verifyClerkBeforeMutation(req, pathname))
    .then(async (verified) => {
      // A shop may reprice each edit without taking the order write lock.
      if (!verified?.claims?.sub || isOrderFlowOfferPreview(req.method, pathname)) return handleRequest(req, res);
      const appUpdate = await custodyAppUpdateRequired(req, pathname);
      if (appUpdate) {
        // Refuse before opening the domain mutation transaction. The handler
        // still applies its normal CORS policy, using this request's verdict.
        req.gridgoAppUpdateRequired = appUpdate;
        return handleRequest(req, res);
      }
      if (isCartArtworkWrite(req.method, pathname)) {
        const body = await readBody(req);
        if (hasShortArtworkLinks(body?.artworkAttachments ?? body?.artworkLinks)) {
          const store = await loadClientSavePreflightStore(database, verified.claims.sub, pathname, body) || await load();
          const auth = await authenticateRequest(req, store);
          if (auth.user && !accountHoldDenial(auth.user)) {
            const role = req.headers["x-gridgo-role"];
            const user = selectActorRole(store, auth.user, role || auth.user.role, { restrictMemberships: Boolean(role) });
            await checkProductCartAccess(database, user, pathname);
            await prepareCartArtworkLinks({ req, pathname, store, user, body });
          }
        }
      }
      if (isExpressDraftWrite(req.method, pathname)) {
        const body = await readBody(req);
        if (Array.isArray(body?.files) && body.files.length) {
          await expressPdfMaterializer.ensureReadyForSources(body.files, verified.claims.sub);
        }
        if (Array.isArray(body?.files) && body.files.some(file => hasShortArtworkLinks(file?.artworkLinks))) {
          const store = await timeRequestPhase("load", () => loadTesterProgramIdentityStore(database, verified.claims.sub));
          const auth = await authenticateRequest(req, store);
          if (auth.user && !accountHoldDenial(auth.user)) {
            const role = req.headers["x-gridgo-role"];
            const user = selectActorRole(store, auth.user, role || auth.user.role, { restrictMemberships: Boolean(role) });
            await prepareExpressDraftLinks({ req, pathname, user, body });
          }
        }
      }
      if (req.method === "POST" && pathname === "/express/ask-price") {
        const body = await readBody(req);
        if (Array.isArray(body?.files) && body.files.length) {
          await expressPdfMaterializer.ensureReadyForSources(body.files, verified.claims.sub);
        }
      }
      if (req.method === "POST" && /^\/orders\/[^/]+\/express\/file-replacement(?:\/preview)?$/.test(pathname)) {
        const body = await readBody(req);
        if (typeof body?.fileId === "string") {
          await expressPdfMaterializer.ensureReadyForSources([body.fileId], verified.claims.sub);
        }
      }
      if (req.gridgoKnockSettings && req.method === "POST" && pathname === "/express/knocks") {
        const cartId = (await readBody(req))?.cartId;
        if (typeof cartId === "string" && cartId && !cartId.includes("/")) {
          await expressPdfMaterializer.ensureReadyForCart(cartId, verified.claims.sub);
          const store = await timeRequestPhase("load", () => loadCheckoutPreflightStore(database, verified.claims.sub, `/me/carts/${encodeURIComponent(cartId)}/checkout`));
          const auth = await authenticateRequest(req, store);
          let client = null;
          if (auth.user && !accountHoldDenial(auth.user) && hasRole(store, auth.user.id, "client")) {
            try { client = selectActorRole(store, auth.user, "client", { restrictMemberships: true }); } catch (error) { if (error?.status !== 403) throw error; }
          }
          // The knock route answers every refusal of its own; this checks links only.
          if (client) await prepareExpressKnockLinks({ store, user: client, cartId });
        }
      }
      if (req.method === 'POST' && /^\/me\/(?:one-)?order-flow\/requests(?:\/[^/]+\/(?:checkout|reply|quote))?$/.test(pathname)) {
        const body = await readBody(req);
        if (pathname.endsWith('/requests')) {
          if (Array.isArray(body?.fileIds) && body.fileIds.length) {
            await expressPdfMaterializer.ensureReadyForSources(body.fileIds, verified.claims.sub);
          }
        } else {
          const requestId = (() => { try { return decodeURIComponent(pathname.split('/')[4] || ''); } catch { return ''; } })();
          if (requestId) await expressPdfMaterializer.ensureReadyForOrderFlowRequest(requestId, verified.claims.sub);
        }
        if (/^\/me\/(?:one-)?order-flow\/requests(?:\/[^/]+\/checkout)?$/.test(pathname)
          && (body?.artworkLinks?.length || pathname.endsWith('/checkout'))) {
          const store = await loadReadOnlyStore(database);
          const auth = await authenticateRequest(req, store, { recordSignIn: false });
          if (auth.user && !accountHoldDenial(auth.user)) await prepareFlowLinks(req, pathname, body, store, auth.user, undefined,
            await bigOrderPreview(database, auth.user));
        }
      }
      if (req.method === 'POST' && /^\/supplier\/(?:one-)?order-flow\/requests\/[^/]+\/(?:reply|offer-preview)$/.test(pathname)) {
        const requestId = (() => { try { return decodeURIComponent(pathname.split('/')[4] || ''); } catch { return ''; } })();
        if (requestId) await expressPdfMaterializer.ensureReadyForOrderFlowRequest(requestId, verified.claims.sub);
      }
      if (isArtworkCheckout(req.method, pathname)) {
        const cartId = (() => { try { return decodeURIComponent(pathname.split("/")[3] || ""); } catch { return ""; } })();
        if (cartId) await expressPdfMaterializer.ensureReadyForCart(cartId, verified.claims.sub);
        const store = await timeRequestPhase("load", () => loadCheckoutPreflightStore(database, verified.claims.sub, pathname));
        const auth = await authenticateRequest(req, store);
        if (auth.user && !accountHoldDenial(auth.user)) {
          const role = req.headers["x-gridgo-role"];
          const user = selectActorRole(store, auth.user, role || auth.user.role, { restrictMemberships: Boolean(role) });
          await checkProductCartAccess(database, user, pathname);
          await prepareArtworkCheckout({ req, pathname, store, user });
        }
      }
      return enqueueMutation(() => handleRequest(req, res));
    })
    .catch((error) => {
      if (res.headersSent) {
        res.destroy(error);
        return;
      }
      if (error instanceof AttachmentError || (error && Number.isInteger(error.status) && error.code)) {
        sendDomainError(res, error);
        return;
      }
      send(res, 500, {
        error: "server_error",
        message: "GRIDGO could not read that request. Try again, or check the API log if the problem continues.",
      });
    });
}

// Caddy keeps idle upstream connections for two minutes. Let it retire
// the socket first so a reused connection cannot race our idle close.
server.keepAliveTimeout = 130_000;
server.headersTimeout = server.keepAliveTimeout + 5_000;
server.requestTimeout = Number(process.env.UPLOAD_REQUEST_TIMEOUT_MS || 15 * 60 * 1000);

let retentionBusy = false;
async function runFileRetention() {
  if (retentionBusy || storageInitializing) return;
  retentionBusy = true;
  try {
    // Retrying explicitly authorized deletes is independent of automatic cleanup.
    await fileRetention.reconcile();
    console.log(`file retention ${JSON.stringify(await fileRetention.run({ dryRun: false }))}`);
  } catch (error) {
    console.warn(`file retention failed reason=${error?.code || "unavailable"}`);
  } finally { retentionBusy = false; }
}

const validatePushTokens = createTokenValidator({database,delivery:pushDelivery});
const PUSH_TOKEN_CHECK_INTERVAL_MS = Number(process.env.GRIDGO_PUSH_TOKEN_CHECK_INTERVAL_MS ?? 3_600_000);
function runPushTokenValidation() {
  validatePushTokens().catch((error) => {
    console.warn(`push token validation failed reason=${error?.message || "unknown"}`);
  });
}
// A separate short tick keeps the 30s ringing deadline independent of the
// slower file/production lifecycle. All replicas serialize through the domain lock.
let callsBusy = false;
let saveUpkeepBusy = false;
async function sweepSaveUpkeep() {
  if (saveUpkeepBusy) return;
  saveUpkeepBusy = true;
  try {
    const at = now();
    await pruneMatchSelections(database, at);
    if (!await saveUpkeepNeeded(database, at)) return;
    await enqueueMutation(async () => { await save(await load()); });
  } catch (error) { console.warn(`save upkeep failed reason=${error?.code || 'unavailable'}`); }
  finally { saveUpkeepBusy = false; }
}
async function sweepCalls() {
  if (callsBusy) return;
  callsBusy = true;
  try {
    await sweepCallLifecycle({ database, load, save, createId: id, now });
  } catch { console.warn("call lifecycle sweep failed"); }
  finally { callsBusy = false; }
}
let dispatchOffersBusy = false;
async function dispatchOffersDue(includeWaiting = false) {
  return (await database.query(`SELECT 1 FROM orders WHERE ${activeOrderSql('orders.id')}
    AND state = 'ready_for_dispatch' AND rider_id IS NULL AND (
      ($2::boolean AND (data->'dispatchOffer' IS NULL OR (data#>>'{dispatchOffer,status}' IN ('waiting','withdrawn')
        AND NOT data->'dispatchOffer' ? 'retryHeld')))
      OR (data#>>'{dispatchOffer,status}' = 'offered' AND data#>>'{dispatchOffer,expiresAt}' <= $1)) LIMIT 1`,
  [now(), includeWaiting])).rowCount > 0
    || (await database.query(DISPATCH_RETRY_DUE_SQL, [now()])).rowCount > 0;
}
/** A rider's offer read: its own pending re-offers, or an exhausted order from before re-offers. */
async function riderReofferDue(riderId) {
  return (await database.query(RIDER_REOFFER_DUE_SQL, [now(), riderId])).rowCount > 0
    || (await database.query(LEGACY_EXHAUSTED_SQL)).rowCount > 0;
}
async function sweepDispatchOffers(includeWaiting = false) {
  if (dispatchOffersBusy) return;
  dispatchOffersBusy = true;
  try {
    if (!await dispatchOffersDue(includeWaiting)) return;
    await enqueueMutation(async () => {
      const store = await load();
      if (reconcileDispatchOffers(store, { at: now(), id, audit })) await save(store);
    });
  } catch (error) { console.warn(`dispatch offer sweep failed: ${error?.code || 'unavailable'}`); }
  finally { dispatchOffersBusy = false; }
}
// Accept-first Express runs on one-minute shop windows, so it is swept every second.
let acceptFirstBusy = false;
async function sweepExpressAcceptFirst() {
  if (acceptFirstBusy) return;
  acceptFirstBusy = true;
  try {
    // Knocks end at exactly their wait (docs/EXPRESS_API.md#knock-a-closed-shop).
    try {
      if (await knocksDue(database, now())) {
        await enqueueMutation(() => expireKnocks(database, now(), { id, onNotifications: deliverDirectNotifications }));
      }
    } catch (error) { console.warn(`express knock expiry failed: ${error?.code || 'unavailable'}`); }
    if (!await acceptFirstWorkDue(database, now())) return;
    await enqueueMutation(async () => {
      const store = await load();
      if (sweepAcceptFirst(store, { at: now(), id })) await save(store);
    });
  } catch (error) { console.warn(`express accept-first sweep failed: ${error?.code || 'unavailable'}`); }
  finally { acceptFirstBusy = false; }
}
const sweepClientsWaitingRecap = createRecapSweep({ database, now, id, save });
let lifecycleBusy = false;
let startupWorkLogged = false;
async function runLifecycleWork() {
  if (lifecycleBusy) return;
  lifecycleBusy = true;
  try {
    await continueAfterStepFailure([
      async () => {
        if (!await marketReminderDue(database, now())) return;
        await enqueueMutation(async () => {
          const store = await load();
          if (await queueMarketReminders(database, store, { at: now(), id })) await save(store);
        });
      },
      async () => {
        if (!await commissionReminderDue(database, now())) return;
        await enqueueMutation(async () => {
          const store = await load();
          if (await queueCommissionReminders(database, store, { at: now(), id })) await save(store);
        });
      },
      async () => {if(await leaderboardMonthDue(database,now()))await enqueueMutation(async()=>{const s=await load();if(closeLeaderboardMonth(s,{at:now(),id}))await save(s);});},
      () => runPlayOptinReminders({ database, broadcast: broadcastPlayOptin, now }),
      sweepClientsWaitingRecap,
      // Backstop for Clients waiting rows a failed pass left pending, and the 48-hour purge.
      async () => {
        await purgeDemandEvents(database, now());
        if ((await database.query('SELECT 1 FROM express_demand_events WHERE evaluated_at IS NULL LIMIT 1')).rowCount) await kickClientsWaitingAlerts();
      },
      async () => {if(await shopMoneyWorkDue(database,now()))await enqueueMutation(async()=>{const s=await load();if(sweepShopMoney(s,{at:now(),id}))await save(s);});},
      async () => {
        if (!await riderPayoutWorkDue(database, now())) return;
        await enqueueMutation(async () => {
          const store = await load();
          const at = now();
          let changed = false;
          for (const reviewData of [false, true]) {
            const result = await runRiderPayouts(database, store, { at, reviewData, id, audit });
            changed ||= result.mutated;
          }
          if (changed) await save(store);
        });
      },
      sweepRescheduleRequests,
      async () => {
        if (!await orderFlowExpiryDue(database, now()) && !await datedPaymentDue(database, now())) return;
        await enqueueMutation(async () => {
          const store = await load();
          const ctx = { at: now(), id, audit };
          if (store.settings.designPreview?.enabled) ctx.audience = await previewStaff(database);
          let changed = expireOrderFlowRequests(store, ctx);
          for (const order of store.orders) {
            if (checkDatedPayment(store, order, ctx)) changed = true;
          }
          if (changed) await save(store);
        });
      },
      async () => {
        const candidate=await database.query(`SELECT 1 FROM orders o JOIN order_payments p ON p.order_id=o.id AND p.code='initial' WHERE ${activeOrderSql('o.id')} AND o.state='awaiting_initial_payment'
          AND o.data#>>'{expressOrder,paymentTiming}'='after_acceptance'
          AND p.status='not_submitted'
          AND (o.data#>>'{expressOrder,payBy}')::timestamptz <= now() LIMIT 1`);
        if(candidate.rowCount)await enqueueMutation(async()=>{const store=await load();if(expireExpressPayments(store,{at:now(),id}))await save(store);});
      },
      async () => {
        await sweepExpressGroups({ database, load, save, id, now });
      },
      () => sweepDispatchOffers(true),
      async () => {
        // Judge the deadline on the same clock expireShopAcceptances uses, so
        // the preflight never takes the domain lock for work the sweep skips.
        const candidate = await database.query(`SELECT 1 FROM orders
          WHERE ${activeOrderSql('orders.id')} AND state = 'supplier_assigned' AND supplier_id IS NOT NULL AND (
            data->'shopAcceptance' IS NULL
            OR data #>> '{shopAcceptance,supplierId}' IS DISTINCT FROM supplier_id
            OR (data #>> '{shopAcceptance,status}' = 'pending'
              AND (data #>> '{shopAcceptance,deadlineAt}')::timestamptz <= $1::timestamptz)) LIMIT 1`, [now()]);
        if (!candidate.rowCount) return;
        await enqueueMutation(async () => {
          const store = await load();
          if (expireShopAcceptances(store, { at: now(), createId: id })) await save(store);
        });
      },
      sweepProductionPenalties,
      async () => {
        const candidates=await database.query(`SELECT 1 FROM user_role_memberships m JOIN approval_cases c ON c.user_id=m.user_id AND c.kind='supplier'
          WHERE m.role='supplier' AND c.status='pending' AND floor(extract(epoch FROM ($1::timestamptz-m.created_at))/86400)>=7
          AND floor(extract(epoch FROM ($1::timestamptz-m.created_at))/86400)<COALESCE((SELECT (settings#>>'{supplierVerification,windowDays}')::int FROM platform_settings WHERE singleton),30)
          AND EXISTS(SELECT 1 FROM users u WHERE u.id=m.user_id AND u.account_status='active')
          AND NOT EXISTS (SELECT 1 FROM supplier_verification_ledger l WHERE l.payout_key='reminder:'||m.user_id||':'||(CASE WHEN $1::timestamptz-m.created_at>=interval '27 days' THEN 27 WHEN $1::timestamptz-m.created_at>=interval '20 days' THEN 20 ELSE 7 END)::text) LIMIT 1`,[now()]);
        if(candidates.rowCount)await enqueueMutation(async()=>{const store=await load();if(remindSupplierVerification(store,{at:now(),id}))await save(store);});
      },
      expireElapsedIssueWindows,
      async () => {
        // Quote options past their validity; idle ticks read one indexed row.
        const candidate = await database.query(`SELECT 1 FROM quote_requests
          WHERE status IN ('published', 'accepted') AND valid_until <= $1 LIMIT 1`, [now()]);
        if (!candidate.rowCount) return;
        await enqueueMutation(async () => {
          const store = await load();
          if (expireQuoteRequests(store, { at: now(), id, audit })) await save(store);
        });
      },
      sweepProductionInactivity,
      sweepSeasonWindows,
      async () => {
        if (!await scanCopySweepDue(database, now())) return;
        await enqueueMutation(async () => {
          const store = await load();
          if (sweepScanCopyLifecycle(store, { at: now(), id, audit })) await save(store);
        });
      },
      async () => {
        // Avoid taking the global mutation lock when there are no active hub
        // handovers. Recheck the graph under the lock if a candidate exists.
        const candidates = await database.query(`SELECT 1 FROM orders
          WHERE ${activeOrderSql('orders.id')} AND state = 'awaiting_collection' AND data->'handover'->>'qrToken' IS NOT NULL
          AND data->'handover'->>'consumedAt' IS NULL LIMIT 1`);
        if (!candidates.rowCount) return;
        await enqueueMutation(async () => {
          const store = await load();
          if (sweepHubReminders(store, { at: now(), id })) await save(store);
        });
      },
      async () => {
        // Idle wallets must not contend with checkout/provider work. Recheck
        // the graph under the domain lock only when a release or notice is due.
        if (!await voucherSweepDue(database, now())) return;
        await enqueueMutation(async () => {
          const store = await load();
          if (sweepVouchers(store, { id, at: now() })) await save(store);
        });
      },
      async () => {
        const candidate = await database.query(`SELECT 1 FROM orders o CROSS JOIN survey_launch l
          CROSS JOIN LATERAL (SELECT coalesce(o.issue_window_opened_at,
            (SELECT (e->>'at')::timestamptz FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o.data->'timeline')='array' THEN o.data->'timeline' ELSE '[]'::jsonb END)
              WITH ORDINALITY AS entry(e,n) WHERE e->>'state'='delivered' ORDER BY n LIMIT 1)) AS completed_at) c
          WHERE ${activeOrderSql('o.id')} AND o.state IN ('delivered','issue_window_open','completed','payout_released')
            AND c.completed_at >= l.launched_at - interval '336 hours'
            AND greatest(c.completed_at,l.launched_at) <= $1
            AND greatest(c.completed_at,l.launched_at) + interval '168 hours' > $1
            AND NOT EXISTS (SELECT 1 FROM order_surveys s WHERE s.order_id=o.id)
            AND NOT EXISTS (SELECT 1 FROM refund_requests r WHERE r.order_id=o.id AND r.status NOT IN ('paid','rejected','withdrawn'))
            AND o.data->>'shopFailureRefund' IS NULL
            AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(o.data->'shopFailureEvents')='array'
              THEN o.data->'shopFailureEvents' ELSE '[]'::jsonb END) e
              WHERE o.data#>>'{shopRecovery,status}' IS DISTINCT FROM 'accepted'
                AND COALESCE(e->>'fault', e->>'kind', 'shop') NOT IN ('client','gridgo'))
            AND NOT EXISTS (SELECT 1 FROM issues i WHERE i.order_id=o.id AND i.data#>>'{faultDecision,status}'='approved'
              AND i.data#>>'{faultDecision,fault}'='shop') LIMIT 1`, [now()]);
        if (!candidate.rowCount) return;
        await enqueueMutation(async () => {
          const store = await load();
          if (syncSurveys(store, { id, at: now() })) await save(store);
        });
      },
      async () => {
        const candidate = await database.query(`SELECT 1 FROM users u
          JOIN user_role_memberships m ON m.user_id=u.id AND m.role='client'
          LEFT JOIN founding_testers f ON f.client_id=u.id
          WHERE NOT u.review_data AND u.created_at <= $1::timestamptz - interval '48 hours'
          AND u.created_at > $1::timestamptz - interval '144 hours'
          AND f.awarded_at IS NULL AND f.reminded_5_at IS NULL
          AND (f.reminded_2_at IS NULL OR u.created_at <= $1::timestamptz - interval '120 hours')
          AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.client_id=u.id AND ${activeOrderSql('o.id')}) LIMIT 1`, [now()]);
        if (!candidate.rowCount) return;
        await enqueueMutation(async () => {
          const store = await load();
          if (remindFoundingTesters(store, { id, at: now() })) await save(store);
        });
      },
      // A drain now runs its queue back to back; the tick only wakes it.
      () => { void drainColourAnalyses().catch(() => console.warn("colour worker failed")); },
      () => { void expressPdfMaterializer.drain().catch(() => console.warn("express pdf worker failed")); },
      () => { void drainArtworkPreviews(); },
      async () => {
        // Term end, unanswered requests and unclaimed list contacts.
        if (!await memberListWorkDue(database, now())) return;
        await enqueueMutation(async () => {
          const store = await load();
          if (await sweepMembers(store, database, { at: now(), id })) await save(store);
        });
      },
      drainMemberInvites,
      drainVoucherEmail,
      drainEarlyAccessEmail,
      sweepOrganizationOfficers,
      sweepDeliveryChats,
      sweepPickupChats,
      sweepOrderCallHistory,
      drainPushOutbox,
    ]);
  } finally {
    lifecycleBusy = false;
    if (!startupWorkLogged) { startupWorkLogged = true; console.log('startup work finished'); }
  }
}
// Migrations and the reference seed are explicit operator steps. Boot never
// creates schema; it refuses before listening when PostgreSQL is not ready.
// The only automatic data initialization here is the durable Web Push key pair.
await database.assertReady();
try {
  webPushDelivery = createWebPushDelivery({ vapid: await loadVapid(database) });
} catch {
  console.warn('Web Push unavailable: check VAPID configuration and web_push_vapid migration');
}
drainPushOutbox = createOutboxWorker({database,loadStore:loadPushDeliveryStore,delivery:pushDelivery,webDelivery:webPushDelivery});
await realtimeTransport.start();

server.listen(PORT, HOST, () => {
  const dispatchOfferTimer = setInterval(sweepDispatchOffers, 1000);
  dispatchOfferTimer.unref();
  const lifecycleTimer = setInterval(runLifecycleWork, Math.max(1000,Number(process.env.GRIDGO_LIFECYCLE_INTERVAL_MS)||30000));
  lifecycleTimer.unref();
  const acceptFirstTimer = setInterval(sweepExpressAcceptFirst, 1000);
  acceptFirstTimer.unref();
  const callsTimer = setInterval(sweepCalls, 1000);
  callsTimer.unref();
  const saveUpkeepTimer = setInterval(sweepSaveUpkeep, 1000);
  saveUpkeepTimer.unref();
  void runLifecycleWork();
  // Off the lifecycle tick: a pass paces itself for seconds and must never
  // hold up issue windows, nudges, or the outbox backstop. `0` disables it.
  if (PUSH_TOKEN_CHECK_INTERVAL_MS > 0) {
    setTimeout(runPushTokenValidation, Math.min(60_000, PUSH_TOKEN_CHECK_INTERVAL_MS)).unref();
    setInterval(runPushTokenValidation, Math.max(60_000, PUSH_TOKEN_CHECK_INTERVAL_MS)).unref();
  }
  console.log(`gridgo-api listening on http://${HOST}:${PORT}`);
  console.log(`health: http://127.0.0.1:${PORT}/health`);
  objectStorage
    .ensureBucket()
    .then(async () => {
      await fileRetention.reconcile();
      console.log(`MinIO ready: ${objectStorage.health().bucket}`);
    })
    .catch(() => {
      console.warn("MinIO unavailable; non-file routes remain available. Start it with `docker compose up -d`.");
    })
    .finally(() => {
      storageInitializing = false;
      void drainArtworkPreviews();
      void runFileRetention();
      setInterval(runFileRetention, 24 * 60 * 60 * 1000).unref();
    });
});
