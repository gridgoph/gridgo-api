import { CatalogError } from "./supplier-catalog.js";
import { isDeepStrictEqual } from 'node:util';
import { noteCompleteStoreLoad } from "./request-timing.js";
import { EXPRESS_SHOP_ARTWORK_ROUTE } from './express-replacement-policy.js';
import { expressRates } from './express-orders.js';
import { expressFlag } from './add-products-express.js';
import { starterWorkActive } from './rider-starter.js';
import { clientShopChatPage } from './client-shop-chat-reads.js';
import { groupTables, groupRows, loadGroupRows } from './express-group-store.js';
import { reconcileVerificationHolds } from './supplier-verification.js';
import { verificationLedgerTable, verificationLedgerRows, loadVerificationLedgerRows } from "./supplier-verification-store.js";
import {shopMoneyTables,shopMoneyRows,loadShopMoneyRows} from './shop-money-store.js';
import {clientPaymentSnapshot} from './shop-payment-method.js';
import {shopMoneyDeadlineSql} from './shop-money-policy.js';
import { fileAccessTable, fileAccessRows, loadFileAccessRows } from './shop-file-access.js';
import { shopTeamTables, emptyShopTeam, shopTeamRows, loadShopTeamRows, ensureShopOwners } from './shop-team-store.js';
import { STAFF_LIST_PAGE, readStaffPage, staffPageRequested, staffListPlan, parseStaffPage, encodeStaffCursor } from './staff-list-pages.js';
import { orderReadQuery, activeOrderSql, attachOrderRemovalContext } from './order-removal.js';
import { createHash } from 'node:crypto';
import { bindClientSaveScope, clientSaveScope, isProfileSavePath } from './save-scope.js';
import { testerProgress, foundingTesterEligible } from './founding-testers.js';
import { artworkFileIdsFor } from './artwork-attachments.js';
import { parseCatalogListQuery, parseStaffCatalogQuery } from './catalog-routes.js';
import { releaseSwitch } from './release-switches.js';
import { nightWindow } from './shop-availability.js';
import { riderPickupShops } from './rider-pickup-shops.js';
import { shopMapVisibility } from './shop-map-visibility.js';
import { isShopMapVisibilityPath } from './shop-map-visibility-routes.js';
import { isStaffDeskRead, readStaffDesk } from './staff-desk-reads.js';
import { notificationVisible, parseNotificationListLimit, canAccessOrder, hasRole } from './notifications.js';
import { isTestOperationsUser, testOperationsView } from './test-operations.js';
import { identityHasMembership, selectActorRole } from './authorization-context.js';
import { supplierArtworkReleased } from './artwork-gates.js';
import { testerProgramTables, emptyTesterProgram, testerProgramRows, loadTesterProgramRows } from './tester-program-store.js';
import { referralTable, emptyReferralStore, referralRows, loadReferralRows } from './referral-store.js';
import { foundingTesterTable, foundingTesterRows, loadFoundingTesterRows } from './founding-tester-store.js';
import { enforceReviewData, labelReviewNotifications, reviewReportView, reviewCatalogView, shopMapCatalogView } from './review-data.js';
import { performanceTable, performanceRows, loadPerformanceRows } from './supplier-performance-store.js';
import { hasPendingSupplierPerformanceOutside } from './supplier-performance.js';
import { parsePaperSize } from './print-layout.js';
import { canonicalColourPricing } from './colour-pricing.js';
import { appendAudit, finalizeAuditEntries } from './audit.js';
import { supplierInvoiceTable, supplierInvoiceRows, loadSupplierInvoiceRows } from './supplier-invoice-store.js';
import { sampleBatchTable, sampleBatchRows, loadSampleBatchRows } from './sample-batch-store.js';
import { surveyTable, surveyRows, loadSurveyRows } from './survey-store.js';
import { sharingTables, emptySharingStore, sharingRows, loadSharingRows } from './sharing-store.js';
import { checkoutExitTables, checkoutExitRows, loadCheckoutExitRows } from './checkout-exit-store.js';
import { voucherTables, emptyVoucherStore, voucherRows, loadVoucherRows } from './voucher-store.js';
import { memberTables, emptyMemberStore, memberRows, loadMemberRows } from './member-store.js';
import { loadLegalPenaltyGate } from './legal.js';
import { manilaDate } from './season-windows.js';
import { synchronizeProductionHours, productionHoursSynchronized } from "./production-days.js";
import { staffTables, emptyStaffStore, staffRows, loadStaffRows } from './staff-store.js';
import { refundTableDefinitions, writeRefundRows, readRefundRows } from "./refund-records.js";
import { availableDispatch, dispatchWorkHeld, riderOfferVisible } from './dispatch-policy.js';
import { deliverySplit, isContainedPickup } from "./operational-model.js";
import { listingPrintLayouts } from "./print-layout.js";
import { quoteRequestTables, emptyQuoteRequestStore, quoteRequestRows, loadQuoteRequestRows, productQuoteAudienceSql } from './quote-request-store.js';
import { readOnlyStores, isReadOnlyStore } from './read-only-stores.js';

const BASELINE = Symbol("postgresStoreBaseline");
const notificationReadStores = readOnlyStores;
export { isReadOnlyStore };
const completeDomainTransactions = new WeakMap();

function without(record, keys) {
  const result = { ...record };
  for (const key of keys) delete result[key];
  return result;
}

function present(record, key, value) {
  if (value !== null && value !== undefined) record[key] = value;
}

function money(value, field) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value)) throw new RangeError(`${field} must be a JavaScript safe integer in minor units`);
  return value;
}

function stable(value) {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stable(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function rowKey(row, columns) {
  return columns.map((column) => String(row[column])).join("\u0000");
}

const TABLES = [
  { name: "season_windows", keys: ["id"], columns: ["id", "name", "start_date", "end_date", "demand_level", "message", "version", "notice_queued_at", "created_at", "updated_at"] },
  { name: "platform_settings", keys: ["singleton"], columns: ["singleton", "version", "settings"] },
  { name: "users", keys: ["id"], columns: ["review_data", "id", "clerk_user_id", "email", "name", "phone", "role", "account_type", "org_name", "verification_status", "account_status", "account_status_reason", "account_status_at", "account_status_by", "shop_lat", "shop_lng", "shop_label", "version", "created_at", "last_authenticated_at", "position", "data"] },
  { name: "organization_accounts", keys: ["user_id"], columns: ["user_id", "name_key", "school_key", "data"] },
  { name: "organization_email_challenges", keys: ["user_id"], columns: ["user_id", "data"] },
  { name: "user_role_memberships", keys: ["user_id", "role"], columns: ["user_id", "role", "created_at", "created_by"] },
  { name: "client_match_selections", keys: ["token_hash"], columns: ["token_hash", "client_id", "request_id", "expires_at", "selection"] },
  { name: "client_match_preferences", keys: ["client_id"], columns: ["client_id", "ranking", "version", "updated_at"] },
  { name: "client_saved_addresses", keys: ["id"], columns: ["id", "client_id", "label", "address_line", "lat", "lng", "is_default", "version", "created_at", "updated_at", "deleted_at"] },
  { name: "supplier_profiles", keys: ["user_id"], columns: ["user_id", "shop_name", "contact_name", "shop_lat", "shop_lng", "shop_label", "pickup_available", "is_closed", "express_enabled", "availability", "schedule", "week_from_default", "home_printer", "version", "updated_at", "visible_to_clients", "visible_to_shops", "visible_to_riders", "map_visibility_version", "paper_preferences"] },
  { name: 'supplier_signups', keys: ['clerk_user_id'], columns: ['clerk_user_id','supplier_id','version','steps','updated_at'] },
  { name: 'supplier_payout_policies', keys: ['supplier_id'], columns: ['supplier_id','holder','consent','paused_until','updated_at'] },
  { name: 'shop_leaderboard_months', keys: ['month'], columns: ['month','closed_at','data'], appendOnly: true },
  { name: 'shop_top_stickers', keys: ['month','supplier_id'], columns: ['month','supplier_id','delivered_at','delivered_by'] },
  { name: "shop_reviews", keys: ["id"], columns: ["id", "order_id", "supplier_id", "client_id", "quality_stars", "speed_stars", "value_stars", "comment", "tags", "created_at"] },
  { name: "supplier_payment_terms", keys: ["supplier_id"], columns: ["supplier_id", "delivery_downpayment_rate_bps", "pickup_full_online_enabled", "pickup_downpayment_store_enabled", "pickup_downpayment_rate_bps", "version", "updated_at"] },
  { name: "rider_profiles", keys: ["user_id"], columns: ["user_id", "vehicle_type", "plate_number", "license_number", "version", "updated_at"] },
  { name: "approval_cases", keys: ["id"], columns: ["id", "user_id", "kind", "status", "version", "application_revision", "business_permit_required", "submitted_at", "decided_at", "decided_by", "rejection_reason", "suspension_reason", "created_at", "updated_at", "rider_review"] },
  { name: "approval_case_events", keys: ["id"], columns: ["id", "approval_case_id", "application_revision", "from_status", "to_status", "actor_user_id", "actor_kind", "reason", "request_id", "snapshot", "created_at"], appendOnly: true },
  { name: "catalog_products", keys: ["id"], columns: ["id", "name", "family", "base_price_minor", "unit", "position", "data"] },
  { name: "taxonomy_categories", keys: ["id"], columns: ["id", "code", "name", "active", "sort_order", "position", "data"] },
  { name: "taxonomy_category_aliases", keys: ["code"], columns: ["code", "category_code", "position", "data"] },
  { name: "taxonomy_subcategories", keys: ["id"], columns: ["id", "code", "category_code", "name", "active", "sort_order", "position", "data"] },
  { name: "product_templates", keys: ["id"], columns: ["id", "subcategory_code", "active", "version", "data"] },
  { name: "add_products_services", keys: ["id"], columns: ["id", "subcategory_code", "active", "version", "seeded_version", "data"] },
  { name: "product_setup_requests", keys: ["id"], columns: ["id", "supplier_id", "kind", "status", "version", "created_at", "updated_at", "data"] },
  { name: "product_type_requests", keys: ["id"], columns: ["id", "supplier_id", "category_code", "name", "description", "status", "reason", "product_type_code", "version", "created_at", "updated_at", "reviewed_at", "reviewed_by"] },
  { name: "taxonomy_materials", keys: ["id"], columns: ["id", "code", "name", "category_codes", "active", "position", "data"] },
  { name: "taxonomy_finishes", keys: ["id"], columns: ["id", "code", "name", "category_codes", "active", "position", "data"] },
  { name: "zones", keys: ["id"], columns: ["id", "code", "name", "active", "position", "data"] },
  { name: "supplier_services", keys: ["id"], columns: ["id", "supplier_id", "category_code", "state", "reference_rate_minor", "turnaround_hours", "turnaround_days", "turnaround_minutes", "pricing_basis", "standard_turnaround_hours", "standard_turnaround_days", "standard_turnaround_minutes", "rush_enabled", "rush_turnaround_hours", "rush_turnaround_days", "rush_turnaround_minutes", "rush_price_minor", "version", "created_at", "updated_at", "position", "data"] },
  { name: "supplier_scan_copy_services", keys: ["id"], columns: ["id", "supplier_id", "supplier_service_id", "enabled", "max_scan_width_mm", "scan_fees_minor", "version", "created_at", "updated_at"] },
  { name: "supplier_service_stops", keys: ["supplier_id"], columns: ["supplier_id", "supplier_service_id", "stopped_at", "stopped_by", "reason", "cleared_at", "cleared_by"] },
  { name: "supplier_service_price_tiers", keys: ["id"], columns: ["id", "supplier_service_id", "tier_code", "color_tier", "min_quantity", "max_quantity", "unit_price_minor", "sort_order"] },
  { name: "accepted_file_formats", keys: ["code"], columns: ["code", "display_name", "input_kind", "extensions", "mime_types", "active"] },
  { name: "supplier_service_file_formats", keys: ["supplier_service_id", "format_code"], columns: ["supplier_service_id", "format_code"] },
  ...quoteRequestTables,
  { name: 'order_flow_requests', keys: ['id'], columns: ['id', 'client_id', 'supplier_id', 'version', 'status', 'offer_minor', 'unit_minor', 'order_id', 'created_at', 'updated_at', 'data'] },
  { name: "supplier_catalog_items", keys: ["id"], columns: ["id", "supplier_id", "supplier_service_id", "subcategory_code", "name", "description", "base_price_minor", "pricing_unit", "package_qty", "measure_unit", "minimum_width_milli", "minimum_height_milli", "minimum_length_milli", "minimum_order_quantity", "printer_max_width_feet", "print_layouts", "priced_by_colour", "one_colour", "express", "sample_available", "sample_price_minor", "production_time_review_reasons", "turnaround_mode", "turnaround_hours", "turnaround_days", "turnaround_minutes", "minimum_turnaround_hours", "minimum_turnaround_days", "minimum_turnaround_minutes", "file_format_mode", "active", "suspend_reason", "suspended_at", "suspended_by", "sort_order", "version", "created_at", "updated_at", "review_status", "review_reason", "reviewed_at", "reviewed_by", "approved_snapshot", "template_data", "signup_document_standard", "shop_base_price_set", "quote_request_id", "quote_client_id", "unit_name", "ready_by_close"] },
  { name: "supplier_catalog_express_prices", keys: ["catalog_item_id", "paper_size", "plan_type", "tier_code"], columns: ["catalog_item_id", "paper_size", "plan_type", "tier_code", "price_minor"] },
  { name: "supplier_catalog_colour_sizes", keys: ["catalog_item_id", "size_key"], columns: ["catalog_item_id", "size_key", "paper_size", "width_milli", "height_milli", "tier_set"] },
  { name: "supplier_catalog_colour_prices", keys: ["catalog_item_id", "size_key", "tier_code"], columns: ["catalog_item_id", "size_key", "tier_code", "price_minor"] },
  { name: "supplier_catalog_option_groups", keys: ["id"], columns: ["id", "catalog_item_id", "name", "kind", "help_text", "required", "selection_mode", "sort_order", "version", "created_at", "updated_at"] },
  { name: "supplier_catalog_options", keys: ["id"], columns: ["id", "option_group_id", "label", "price_modifier_minor", "price_multiplier_bps", "spec_binding", "active", "sort_order", "created_at", "updated_at"] },
  { name: "supplier_catalog_price_tiers", keys: ["id"], columns: ["id", "catalog_item_id", "min_quantity", "unit_price_minor", "created_at", "updated_at"] },
  { name: "supplier_catalog_speed_tiers", keys: ["id"], columns: ["id", "catalog_item_id", "label", "turnaround_hours", "turnaround_days", "turnaround_minutes", "price_minor", "surcharge_minor", "sort_order", "created_at", "updated_at"] },
  { name: "supplier_catalog_item_file_formats", keys: ["catalog_item_id", "format_code"], columns: ["catalog_item_id", "format_code"] },
  { name: "supplier_catalog_prep_steps", keys: ["id"], columns: ["id", "catalog_item_id", "sort_order", "title", "body", "created_at", "updated_at"] },
  { name: "listing_starters", keys: ["id"], columns: ["id", "subcategory_code", "name", "default_pricing_unit", "default_package_qty", "default_turnaround_hours", "default_turnaround_days", "default_turnaround_minutes", "default_format_codes"] },
  { name: "listing_starter_groups", keys: ["id"], columns: ["id", "starter_id", "name", "kind", "help_text", "required", "sort_order"] },
  { name: "listing_starter_options", keys: ["id"], columns: ["id", "starter_group_id", "label", "price_modifier_minor", "price_multiplier_bps", "spec_binding", "sort_order"] },
  { name: "files", keys: ["file_id"], columns: ["file_id", "owner_id", "purpose", "original_filename", "declared_content_type", "detected_content_type", "size_bytes", "state", "object_key", "created_at", "position", "data"] },
  { name: "rider_payout_accounts", keys: ["rider_id"], columns: ["rider_id", "qr_file_id", "account_name", "holder", "consent_wording", "version", "updated_at"] },
  { name: "orders", keys: ["id"], columns: ["review_data", "id", "client_id", "supplier_id", "rider_id", "product_id", "state", "zone_code", "supplier_subtotal_minor", "subtotal_minor", "service_fee_rate_bps", "service_fee_minor", "delivery_fee_minor", "rider_commission_bps", "total_minor", "fulfillment_mode", "payment_plan", "quote_version", "supplier_downpayment_rate_bps", "online_due_minor", "direct_store_due_minor", "supplier_platform_payout_minor", "commercial_committed_at", "money_model_version", "payout_plan_version", "payout_hold", "pickup_lat", "pickup_lng", "pickup_label", "dropoff_lat", "dropoff_lng", "dropoff_label", "issue_window_opened_at", "issue_window_expires_at", "ready_by", "ready_at", "cancelled_at", "cancelled_by", "cancellation_reason", "created_at", "updated_at", "position", "data"] },
  sampleBatchTable,
  performanceTable,
  ...staffTables,
  ...shopTeamTables.filter(table => table.name !== 'order_actions'),
  ...groupTables,
  { name: "client_carts", keys: ["id"], columns: ["id", "client_id", "state", "version", "service_level", "scheduled_for", "fulfillment_mode", "default_dropoff_lat", "default_dropoff_lng", "default_dropoff_label", "checked_out_order_id", "created_at", "updated_at", "checked_out_at", "deadline", "request_fulfillment", "order_type", "express_location", "member_perk_choice"] },
  { name: "client_cart_lines", keys: ["id"], columns: ["id", "cart_id", "supplier_id", "catalog_item_id", "option_ids", "speed_tier_id", "quantity", "service_fee_snapshot", "structured_spec", "artwork_file_id", "artwork_links", "artwork_attachments", "artwork_warning_acceptances", "express_print", "print_layout", "quantity_mode", "color_targets", "cover_spine", "special_instructions", "document_pages", "match_deadline", "deadline", "delivery_key", "sample", "sample_batch_draft_id", "sample_batch_pricing", "mockup_file_id", "dropoff_lat", "dropoff_lng", "dropoff_label", "measure_pages", "measure_width_milli", "measure_height_milli", "measure_length_milli", "sort_order", "created_at", "updated_at"] },
  { name: "order_jobs", keys: ["id"], columns: ["id", "order_id", "supplier_id", "rider_id", "state", "fulfillment_mode", "pickup_lat", "pickup_lng", "pickup_label", "dropoff_lat", "dropoff_lng", "dropoff_label", "supplier_subtotal_minor", "delivery_distance_meters", "delivery_fee_minor", "rider_commission_bps", "estimated_hours", "estimated_production_minutes", "scheduled_for", "deadline", "created_at", "updated_at"] },
  { name: "order_line_items", keys: ["id"], columns: ["id", "order_id", "job_id", "source_catalog_item_id", "source_supplier_service_id", "item_name_snapshot", "description_snapshot", "pricing_basis_snapshot", "pricing_unit_snapshot", "package_qty_snapshot", "turnaround_hours_snapshot", "speed_tier_snapshot", "turnaround_days_snapshot", "turnaround_minutes_snapshot", "production_day_minutes_snapshot", "base_unit_price_minor", "effective_unit_price_minor", "quantity", "line_subtotal_minor", "accepted_format_codes_snapshot", "structured_spec_snapshot", "artwork_file_id", "artwork_links", "artwork_attachments", "artwork_guidance", "express_print", "express_original_file_id", "express_original_guidance", "print_layout", "quantity_mode", "colour_pricing", "color_targets", "cover_spine", "special_instructions", "document_pages", "mockup_file_id", "dropoff_lat", "dropoff_lng", "dropoff_label", "measure_pages", "measure_width_milli", "measure_height_milli", "measure_length_milli", "sort_order", "snapshot_finalized", "created_at"] },
  { name: "order_line_item_options", keys: ["id"], columns: ["id", "order_line_item_id", "source_option_group_id", "source_option_id", "group_name_snapshot", "group_kind_snapshot", "option_label_snapshot", "price_modifier_minor", "sort_order"] },
  { name: "order_invoices", keys: ["order_id"], columns: ["order_id", "invoice_number", "issued_at", "snapshot"] },
  { name: "order_baskets", keys: ["id"], columns: ["id", "client_id", "receipt_order_id", "total_minor", "pickup_fee_minor", "deadline", "fulfillment_mode", "payment", "created_at", "updated_at"] },
  { name: "order_basket_groups", keys: ["basket_id", "position"], columns: ["basket_id", "order_id", "position"] },
  { name: "order_payments", keys: ["order_id", "code"], columns: ["order_id", "code", "amount_minor", "method", "status", "position", "data"] },
  { name: "order_payment_allocations", keys: ["order_id", "payment_code", "component"], columns: ["order_id", "payment_code", "component", "amount_minor", "gridgo_funded_minor"] },
  { name: "platform_revenue_adjustments", keys: ["id"], columns: ["id", "order_id", "kind", "amount_minor", "reason", "created_by", "created_at"], appendOnly: true },
  { name: "payout_milestones", keys: ["order_id", "code"], columns: ["order_id", "code", "share_percent", "amount_minor", "production_deduction_minor", "status", "position", "data"] },
  // Money is relational; policy and bounded warning history are snapshots.
  { name: "production_lapses", keys: ["id"], columns: ["id", "order_id", "supplier_id", "tier", "deadline_at", "detected_at", "rate_bps", "deduction_minor", "remaining_balance_minor", "applied_at", "data"] },
  ...refundTableDefinitions,
  ...voucherTables,
  ...memberTables,
  surveyTable,
  ...sharingTables,
  foundingTesterTable,
  ...testerProgramTables,
  // A profile may reference a tester_invite_codes row created in this save.
  { name: "client_profiles", keys: ["user_id"], columns: ["user_id", "client_kind", "business_name", "business_nature", "theme_preference", "signup_inviter_id", "updated_at"] },
  referralTable,
  ...checkoutExitTables,
  supplierInvoiceTable,
  { name: "supplier_catalog_item_photos", keys: ["catalog_item_id", "file_id"], columns: ["catalog_item_id", "file_id", "sort_order", "alt_text", "created_at"] },
  { name: "supplier_shop_media", keys: ["supplier_id", "slot"], columns: ["supplier_id", "slot", "file_id", "updated_at"] },
  { name: "supplier_payout_accounts", keys: ["supplier_id"], columns: ["supplier_id", "provider", "account_name", "account_number", "institution", "qr_file_id", "version", "updated_at"] },
  { name: "file_references", keys: ["file_id", "reference_type", "reference_id", "field"], columns: ["file_id", "reference_type", "reference_id", "field", "position", "data"] },
  { name: "rider_documents", keys: ["id"], columns: ["id", "rider_id", "kind", "file_id", "expires_on", "is_current", "uploaded_at", "replaced_at", "description", "reupload_reason"] },
  { name: "credit_accounts", keys: ["user_id"], columns: ["user_id", "balance_minor", "data"] },
  { name: "credit_ledger", keys: ["id"], columns: ["id", "user_id", "amount_minor", "balance_after_minor", "created_at", "position", "data"] },
  { name: "claims", keys: ["id"], columns: ["id", "order_id", "status", "created_at", "updated_at", "position", "data"] },
  { name: "issues", keys: ["id"], columns: ["id", "order_id", "client_id", "claim_id", "kind", "status", "created_at", "updated_at", "position", "data"] },
  ...shopTeamTables.filter(table => table.name === 'order_actions'),
  fileAccessTable,
  { name: "audit_log", appendOnly: true, keys: ["id"], columns: ["id", "at", "actor_id", "actor_role", "action", "entity_type", "entity_id", "order_id", "position", "data"] },
  { name: "notifications", keys: ["id"], columns: ["id", "user_id", "type", "order_id", "created_at", "read_at", "deleted_at", "position", "data"] },
  { name: "location_pings", keys: ["id"], columns: ["id", "order_id", "rider_id", "lat", "lng", "accuracy_meters", "at", "position", "data"] },
  { name: "escalations", keys: ["id"], columns: ["id", "order_id", "rider_id", "status", "created_at", "updated_at", "position", "data"] },
  verificationLedgerTable,
  ...shopMoneyTables,
  { name: "device_tokens", keys: ["id"], columns: ["id", "user_id", "token", "platform", "capabilities", "created_at", "updated_at", "position", "data"] },
];

export function emptyStore() {
  return {
    ...emptyStaffStore(),
    ...emptyShopTeam(),
    paperPreferences: {},
    expressGroups: [],
    expressGroupMembers: [],
    supplierVerificationLedger: [],
    shopMoneyLedger: [],
    shopMoneyEvents: [],
    shopFileAccesses: [],
    ...emptyVoucherStore(),
    ...emptyMemberStore(),
    orderSurveys: [],
    ...emptySharingStore(),
    ...emptyQuoteRequestStore(),
    orderFlowRequests: [],
    checkoutVisits: [],
    checkoutExitPrompts: [],
    supplierInvoices: [],
    sampleBatchDrafts: [],
    surveyLaunchedAt: null,
    foundingTesters: [],
    ...emptyTesterProgram(),
    ...emptyReferralStore(),
    supplierPerformanceLaunchedAt: null,
    supplierPerformanceEvents: [],
    version: 3,
    legalPenaltyGate: null,
    users: [],
    userRoleMemberships: [],
    clientProfiles: [],
    organizationAccounts: [],
    organizationEmailChallenges: [],
    clientPreferences: [],
    matchSelections: [],
    clientAddresses: [],
    supplierProfiles: [],
    supplierSignups: [],
    supplierPayoutPolicies: [],
    supplierPaymentTerms: [],
    riderProfiles: [],
    riderPayoutAccounts: [],
    approvalCases: [],
    approvalCaseEvents: [],
    catalog: [],
    taxonomy: { categories: [], categoryAliases: [], subcategories: [], materials: [], finishes: [] },
    settings: {},
    seasonWindows: [],
    zones: [],
    supplierServices: [],
    supplierScanCopyServices: [],
    supplierServiceStops: [],
    supplierServicePriceTiers: [],
    acceptedFileFormats: [],
    supplierServiceFileFormats: [],
    productTemplates: [],
    addProductsServices: [],
    productSetupRequests: [],
    catalogItems: [],
    productTypeRequests: [],
    catalogItemPhotos: [],
    supplierShopMedia: [],
    supplierPayoutAccounts: [],
    catalogOptionGroups: [],
    catalogOptions: [],
    catalogItemFileFormats: [],
    catalogPrepSteps: [],
    listingStarters: [],
    listingStarterGroups: [],
    listingStarterOptions: [],
    baskets: [],
    carts: [],
    cartLines: [],
    orders: [],
    productionLapses: [],
    orderJobs: [],
    shopReviews: [],
    shopLeaderboardMonths: [],
    shopTopStickers: [],
    catalogPriceTiers: [],
    catalogSpeedTiers: [],
    orderLineItems: [],
    orderLineItemOptions: [],
    orderInvoices: [],
    files: [],
    riderDocuments: [],
    credits: {},
    deliveryPinPayments: [],
    orderChanges: [], orderChangePayments: [], orderChangePayouts: [],
    refundRequests: [],
    refundSettlements: [],
    refundSupplierPayouts: [],
    refundAttempts: [],
    refundPayments: [],
    refundEvents: [],
    refundCommands: [],
    claims: [],
    issues: [],
    auditLog: [],
    notifications: [],
    locationPings: [],
    escalations: [],
    deviceTokens: [],
  };
}

function rowsFromStore(store) {
  const rows = Object.fromEntries(TABLES.map(({ name }) => [name, []]));
  ensureShopOwners(store);
  shopTeamRows(store, rows);
  groupRows(store, rows);
  verificationLedgerRows(store, rows);
  shopMoneyRows(store, rows);
  rows.shop_file_accesses = fileAccessRows(store);
  staffRows(store, rows);
  voucherRows(store, rows);
  memberRows(store, rows);
  performanceRows(store, rows);
  surveyRows(store, rows);
  sharingRows(store, rows);
  foundingTesterRows(store, rows);
  testerProgramRows(store, rows);
  referralRows(store, rows);
  checkoutExitRows(store, rows);
  quoteRequestRows(store, rows);
  rows.order_flow_requests = (store.orderFlowRequests || []).map(({ id, clientId, supplierId, version, status,
    offerMinor, unitMinor, orderId, createdAt, updatedAt, ...data }) => ({
    id, client_id: clientId, supplier_id: supplierId, version, status, offer_minor: money(offerMinor, 'orderFlow.offerMinor'),
    unit_minor: money(unitMinor, 'orderFlow.unitMinor'), order_id: orderId ?? null, created_at: createdAt, updated_at: updatedAt, data,
  }));
  supplierInvoiceRows(store, rows);
  sampleBatchRows(store, rows);
  for (const item of store.seasonWindows || []) rows.season_windows.push({
    id: item.id, name: item.name, start_date: item.startDate, end_date: item.endDate,
    demand_level: item.demandLevel, message: item.message, version: item.version,
    notice_queued_at: item.noticeQueuedAt ?? null, created_at: item.createdAt, updated_at: item.updatedAt,
  });
  for (const account of store.organizationAccounts || []) rows.organization_accounts.push({
    user_id: account.userId, name_key: account.nameKey, school_key: account.schoolKey,
    data: without(account, ["userId", "nameKey", "schoolKey"]),
  });
  for (const challenge of store.organizationEmailChallenges || []) rows.organization_email_challenges.push({
    user_id: challenge.userId, data: without(challenge, ["userId"]),
  });
  rows.platform_settings.push({ singleton: true, version: store.version || 3, settings: store.settings || {} });

  for (const [position, user] of (store.users || []).entries()) {
    const accountHeld = user.accountStatus === "suspended" || user.accountStatus === "removed";
    rows.users.push({
      review_data: user.reviewData === true,
      id: user.id,
      clerk_user_id: user.clerkUserId,
      email: user.email,
      name: user.name,
      phone: user.phone ?? null,
      role: user.role,
      account_type: user.role === "client" ? (user.accountType || "individual") : null,
      org_name: user.orgName ?? null,
      verification_status: user.verificationStatus ?? null,
      account_status: accountHeld ? user.accountStatus : "active",
      account_status_reason: accountHeld ? (user.accountStatusReason ?? null) : null,
      account_status_at: accountHeld ? (user.accountStatusAt ?? null) : null,
      account_status_by: accountHeld ? (user.accountStatusBy ?? null) : null,
      shop_lat: user.shop?.lat ?? null,
      shop_lng: user.shop?.lng ?? null,
      shop_label: user.shop?.label ?? null,
      version: user.version || 1,
      created_at: user.createdAt,
      last_authenticated_at: user.lastAuthenticatedAt ?? null,
      position,
      data: without(user, ["reviewData", "id", "clerkUserId", "email", "name", "phone", "role", "accountType", "orgName", "verificationStatus", "accountStatus", "accountStatusReason", "accountStatusAt", "accountStatusBy", "shop", "version", "createdAt", "lastAuthenticatedAt"]),
    });
  }
  for (const membership of (store.userRoleMemberships || [])) {
    rows.user_role_memberships.push({ user_id: membership.userId, role: membership.role, created_at: membership.createdAt, created_by: membership.createdBy ?? null });
  }
  for (const profile of (store.clientProfiles || [])) {
    rows.client_profiles.push({ user_id: profile.userId, client_kind: profile.clientKind, business_name: profile.businessName ?? null, business_nature: profile.businessNature ?? null, theme_preference: profile.themePreference ?? "system", signup_inviter_id: profile.signupInviterId ?? null, updated_at: profile.updatedAt });
  }
  for (const selection of (store.matchSelections || [])) {
    rows.client_match_selections.push({ token_hash: selection.tokenHash, client_id: selection.clientId,
      request_id: selection.requestId, expires_at: selection.expiresAt, selection: selection.selection });
  }
  for (const preference of (store.clientPreferences || [])) {
    rows.client_match_preferences.push({
      client_id: preference.userId,
      ranking: preference.ranking,
      version: preference.version || 1,
      updated_at: preference.updatedAt,
    });
  }
  for (const address of (store.clientAddresses || [])) {
    rows.client_saved_addresses.push({
      id: address.id,
      client_id: address.clientId,
      label: address.label,
      address_line: address.addressLine,
      lat: address.point?.lat,
      lng: address.point?.lng,
      is_default: Boolean(address.isDefault),
      deleted_at: address.deletedAt ?? null,
      version: address.version || 1,
      created_at: address.createdAt,
      updated_at: address.updatedAt,
    });
  }
  for (const profile of (store.supplierProfiles || [])) {
    const visibility = shopMapVisibility(profile);
    rows.supplier_profiles.push({ user_id: profile.userId, shop_name: profile.shopName, contact_name: profile.contactName, shop_lat: profile.shop.lat, shop_lng: profile.shop.lng, shop_label: profile.shop.label, pickup_available: Boolean(profile.pickupAvailable), is_closed: Boolean(profile.isClosed), express_enabled: profile.expressEnabled !== false, availability: profile.availability ?? null, schedule: profile.schedule ?? null, week_from_default: profile.weekFromDefault === true, home_printer: profile.homePrinter ?? null, version: profile.version || 1, updated_at: profile.updatedAt,
      visible_to_clients: visibility.clients, visible_to_shops: visibility.shops, visible_to_riders: visibility.riders, map_visibility_version: visibility.version, paper_preferences: store.paperPreferences?.[profile.userId] ?? null });
  }
  rows.supplier_signups=(store.supplierSignups||[]).map(s=>({clerk_user_id:s.clerkUserId,supplier_id:s.supplierId,version:s.version,steps:s.steps,updated_at:s.updatedAt}));
  rows.supplier_payout_policies=(store.supplierPayoutPolicies||[]).map(p=>({supplier_id:p.supplierId,holder:p.holder??null,consent:p.consent??null,paused_until:p.pausedUntil??null,updated_at:p.updatedAt}));
  rows.shop_leaderboard_months=(store.shopLeaderboardMonths||[]).map(row=>({month:row.month,closed_at:row.closedAt,
    data:without(row,['month','closedAt'])}));
  rows.shop_top_stickers=(store.shopTopStickers||[]).map(row=>({month:row.month,supplier_id:row.supplierId,
    delivered_at:row.deliveredAt??null,delivered_by:row.deliveredBy??null}));
  for (const review of (store.shopReviews || [])) {
    rows.shop_reviews.push({
      id: review.id,
      order_id: review.orderId,
      supplier_id: review.supplierId,
      client_id: review.clientId,
      quality_stars: review.qualityStars,
      speed_stars: review.speedStars,
      value_stars: review.valueStars,
      comment: review.comment ?? null,
      tags: review.tags || [],
      created_at: review.createdAt,
    });
  }
  for (const terms of (store.supplierPaymentTerms || [])) {
    rows.supplier_payment_terms.push({
      supplier_id: terms.supplierId,
      delivery_downpayment_rate_bps: terms.deliveryDownpaymentRateBps,
      pickup_full_online_enabled: terms.pickupFullOnlineEnabled,
      pickup_downpayment_store_enabled: terms.pickupDownpaymentStoreEnabled,
      pickup_downpayment_rate_bps: terms.pickupDownpaymentRateBps ?? null,
      version: terms.version || 1,
      updated_at: terms.updatedAt,
    });
  }
  const suppliersWithTerms = new Set(rows.supplier_payment_terms.map((terms) => terms.supplier_id));
  for (const profile of (store.supplierProfiles || [])) {
    if (suppliersWithTerms.has(profile.userId)) continue;
    rows.supplier_payment_terms.push({
      supplier_id: profile.userId,
      delivery_downpayment_rate_bps: 0,
      pickup_full_online_enabled: true,
      pickup_downpayment_store_enabled: false,
      pickup_downpayment_rate_bps: null,
      version: 1,
      updated_at: profile.updatedAt,
    });
  }
  for (const profile of (store.riderProfiles || [])) {
    rows.rider_profiles.push({ user_id: profile.userId, vehicle_type: profile.vehicleType, plate_number: profile.plateNumber, license_number: profile.licenseNumber ?? null, version: profile.version || 1, updated_at: profile.updatedAt });
  }
  rows.rider_payout_accounts = (store.riderPayoutAccounts || []).map(account => ({
    rider_id: account.riderId, qr_file_id: account.qrFileId, account_name: account.accountName,
    holder: account.holder, consent_wording: account.consentWording, version: account.version, updated_at: account.updatedAt,
  }));
  for (const approvalCase of (store.approvalCases || [])) {
    rows.approval_cases.push({
      id: approvalCase.id, user_id: approvalCase.userId, kind: approvalCase.kind, status: approvalCase.status,
      version: approvalCase.version, application_revision: approvalCase.applicationRevision,
      business_permit_required: Boolean(approvalCase.businessPermitRequired),
      submitted_at: approvalCase.submittedAt ?? null, decided_at: approvalCase.decidedAt ?? null,
      decided_by: approvalCase.decidedBy ?? null, rejection_reason: approvalCase.rejectionReason ?? null,
      suspension_reason: approvalCase.suspensionReason ?? null, created_at: approvalCase.createdAt,
      updated_at: approvalCase.updatedAt, rider_review: approvalCase.riderReview || {},
    });
  }
  for (const event of (store.approvalCaseEvents || [])) {
    rows.approval_case_events.push({
      id: event.id, approval_case_id: event.approvalCaseId, application_revision: event.applicationRevision,
      from_status: event.fromStatus ?? null, to_status: event.toStatus, actor_user_id: event.actorUserId ?? null,
      actor_kind: event.actorKind, reason: event.reason ?? null, request_id: event.requestId,
      snapshot: event.snapshot || {}, created_at: event.createdAt,
    });
  }
  for (const [position, item] of (store.catalog || []).entries()) {
    rows.catalog_products.push({ id: item.id, name: item.name, family: item.family, base_price_minor: money(item.basePriceMinor, "catalog.basePriceMinor"), unit: item.unit, position, data: without(item, ["id", "name", "family", "basePriceMinor", "unit"]) });
  }
  for (const [position, item] of (store.taxonomy?.categories || []).entries()) {
    rows.taxonomy_categories.push({ id: item.id, code: item.code, name: item.name, active: item.active !== false, sort_order: item.sortOrder ?? position + 1, position, data: without(item, ["id", "code", "name", "active", "sortOrder"]) });
  }
  for (const [position, item] of (store.taxonomy?.categoryAliases || []).entries()) {
    rows.taxonomy_category_aliases.push({ code: item.code, category_code: item.categoryCode, position, data: without(item, ["code", "categoryCode"]) });
  }
  for (const [position, item] of (store.taxonomy?.subcategories || []).entries()) {
    rows.taxonomy_subcategories.push({ id: item.id, code: item.code, category_code: item.categoryCode, name: item.name, active: item.active !== false, sort_order: item.sortOrder ?? position + 1, position, data: without(item, ["id", "code", "categoryCode", "name", "active", "sortOrder"]) });
  }
  for (const [position, item] of (store.taxonomy?.materials || []).entries()) {
    rows.taxonomy_materials.push({ id: item.id, code: item.code, name: item.name, category_codes: item.categoryCodes || [], active: item.active !== false, position, data: without(item, ["id", "code", "name", "categoryCodes", "active"]) });
  }
  for (const [position, item] of (store.taxonomy?.finishes || []).entries()) {
    rows.taxonomy_finishes.push({ id: item.id, code: item.code, name: item.name, category_codes: item.categoryCodes || [], active: item.active !== false, position, data: without(item, ["id", "code", "name", "categoryCodes", "active"]) });
  }
  for (const [position, zone] of (store.zones || []).entries()) {
    rows.zones.push({ id: zone.id, code: zone.code, name: zone.name, active: zone.active !== false, position, data: without(zone, ["id", "code", "name", "active"]) });
  }
  for (const [position, service] of (store.supplierServices || []).entries()) {
    rows.supplier_services.push({
      id: service.id, supplier_id: service.supplierId, category_code: service.categoryCode, state: service.state,
      reference_rate_minor: money(service.referenceRateMinor, "supplierService.referenceRateMinor"),
      turnaround_hours: service.turnaroundHours,
      turnaround_days: service.turnaroundDays ?? null,
      turnaround_minutes: service.turnaroundMinutes ?? null,
      pricing_basis: String(service.pricingBasis || "").trim() || null,
      standard_turnaround_hours: Object.hasOwn(service, "standardTurnaroundHours")
        ? service.standardTurnaroundHours
        : null,
      standard_turnaround_days: service.standardTurnaroundDays ?? null,
      standard_turnaround_minutes: service.standardTurnaroundMinutes ?? null,
      rush_enabled: Boolean(service.rushEnabled),
      rush_turnaround_hours: service.rushEnabled ? service.rushTurnaroundHours : null,
      rush_turnaround_days: service.rushTurnaroundDays ?? null,
      rush_turnaround_minutes: service.rushTurnaroundMinutes ?? null,
      rush_price_minor: service.rushEnabled ? money(service.rushPriceMinor, "supplierService.rushPriceMinor") : null,
      version: service.version || 1,
      created_at: service.createdAt, updated_at: service.updatedAt,
      position, data: without(service, ["id", "supplierId", "categoryCode", "state", "referenceRateMinor", "turnaroundHours", "turnaroundDays", "turnaroundMinutes", "pricingBasis", "standardTurnaroundHours", "standardTurnaroundDays", "standardTurnaroundMinutes", "rushEnabled", "rushTurnaroundHours", "rushTurnaroundDays", "rushTurnaroundMinutes", "rushPriceMinor", "version", "createdAt", "updatedAt"]),
    });
  }
  for (const stop of (store.supplierServiceStops || [])) {
    rows.supplier_service_stops.push({ supplier_id: stop.supplierId, supplier_service_id: stop.supplierServiceId ?? null,
      stopped_at: stop.stoppedAt, stopped_by: stop.stoppedBy ?? null, reason: stop.reason ?? null,
      cleared_at: stop.clearedAt ?? null, cleared_by: stop.clearedBy ?? null });
  }
  for (const tier of (store.supplierServicePriceTiers || [])) {
    rows.supplier_service_price_tiers.push({
      id: tier.id, supplier_service_id: tier.supplierServiceId, tier_code: tier.tierCode,
      color_tier: tier.colorTier ?? null, min_quantity: tier.minQuantity ?? 1,
      max_quantity: tier.maxQuantity ?? null, unit_price_minor: money(tier.unitPriceMinor, "supplierServicePriceTier.unitPriceMinor"),
      sort_order: tier.sortOrder,
    });
  }
  for (const format of (store.acceptedFileFormats || [])) {
    rows.accepted_file_formats.push({
      code: format.code, display_name: format.displayName, input_kind: format.inputKind,
      extensions: format.extensions || [], mime_types: format.mimeTypes || [], active: format.active !== false,
    });
  }
  for (const format of (store.supplierServiceFileFormats || [])) {
    rows.supplier_service_file_formats.push({ supplier_service_id: format.supplierServiceId, format_code: format.formatCode });
  }
  for (const scanService of (store.supplierScanCopyServices || [])) {
    rows.supplier_scan_copy_services.push({
      id: scanService.id,
      supplier_id: scanService.supplierId,
      supplier_service_id: scanService.supplierServiceId,
      enabled: scanService.enabled === true,
      max_scan_width_mm: scanService.maxScanWidthMm,
      scan_fees_minor: scanService.scanFeesMinor || {},
      version: scanService.version || 1,
      created_at: scanService.createdAt,
      updated_at: scanService.updatedAt,
    });
  }
  for (const request of (store.productTypeRequests || [])) {
    rows.product_type_requests.push({ id: request.id, supplier_id: request.supplierId, category_code: request.categoryCode,
      name: request.name, description: request.description, status: request.status, reason: request.reason ?? null,
      product_type_code: request.productTypeCode ?? null, version: request.version, created_at: request.createdAt,
      updated_at: request.updatedAt, reviewed_at: request.reviewedAt ?? null, reviewed_by: request.reviewedBy ?? null });
  }
  for (const template of store.productTemplates || []) rows.product_templates.push({ id: template.id, subcategory_code: template.subcategoryCode, active: template.active !== false, version: template.version, data: without(template, ["id", "subcategoryCode", "active", "version"]) });
  for (const service of store.addProductsServices || []) rows.add_products_services.push({ id: service.id, subcategory_code: service.subcategoryCode, active: service.active !== false, version: service.version, seeded_version: service.seededVersion ?? null, data: without(service, ["id", "subcategoryCode", "active", "version", "seededVersion"]) });
  for (const request of store.productSetupRequests || []) rows.product_setup_requests.push({ id: request.id, supplier_id: request.supplierId, kind: request.kind, status: request.status, version: request.version, created_at: request.createdAt, updated_at: request.updatedAt, data: without(request, ["id", "supplierId", "kind", "status", "version", "createdAt", "updatedAt"]) });
  for (const item of (store.catalogItems || [])) {
    rows.supplier_catalog_items.push({
      id: item.id, supplier_id: item.supplierId, supplier_service_id: item.supplierServiceId,
      template_data: item.templateData ?? null,
      signup_document_standard: item.signupDocumentStandard === true,
      shop_base_price_set: item.shopBasePriceSet === true,
      review_status: item.reviewStatus || "approved", review_reason: item.reviewReason ?? null,
      reviewed_at: item.reviewedAt ?? null, reviewed_by: item.reviewedBy ?? null, approved_snapshot: item.approvedSnapshot ?? null,
      subcategory_code: item.subcategoryCode, name: item.name, description: item.description || "",
      base_price_minor: money(item.basePriceMinor, "catalogItem.basePriceMinor"),
      pricing_unit: item.pricingUnit || "per_unit", package_qty: item.packageQty ?? null,
      unit_name: item.unitName ?? null,
      ready_by_close: item.readyByClose === true ? true : null,
      measure_unit: item.measureUnit ?? null,
      minimum_width_milli: item.minimumWidthMilli ?? null,
      minimum_height_milli: item.minimumHeightMilli ?? null,
      minimum_length_milli: item.minimumLengthMilli ?? null,
      minimum_order_quantity: item.minimumOrderQuantity ?? null,
      printer_max_width_feet: item.printerMaxWidthFeet ?? null,
      print_layouts: listingPrintLayouts(item),
      priced_by_colour: item.pricedByColour === true, one_colour: item.oneColour === true,
      express: item.express === true,
      sample_available: item.sampleAvailable === true,
      sample_price_minor: money(item.samplePriceMinor ?? null, "catalogItem.samplePriceMinor"),
      production_time_review_reasons: item.productionTimeReviewReasons || [],
      turnaround_mode: item.turnaroundMode || "inherit", turnaround_hours: item.turnaroundHours ?? null,
      turnaround_days: item.turnaroundDays ?? null,
      turnaround_minutes: item.turnaroundMinutes ?? null,
      minimum_turnaround_hours: item.minimumTurnaroundHours ?? null,
      minimum_turnaround_days: item.minimumTurnaroundDays ?? null,
      minimum_turnaround_minutes: item.minimumTurnaroundMinutes ?? null,
      file_format_mode: item.fileFormatMode || "inherit", active: item.active !== false,
      suspend_reason: item.suspendReason ?? null,
      suspended_at: item.suspendedAt ?? null,
      suspended_by: item.suspendedBy ?? null,
      sort_order: item.sortOrder, version: item.version || 1,
      created_at: item.createdAt, updated_at: item.updatedAt,
      quote_request_id: item.quoteRequestId ?? null, quote_client_id: item.quoteClientId ?? null,
    });
  }
  for (const item of store.catalogItems || []) {
    for (const [paper,prices] of Object.entries(item.expressPricing || {})) {
      if(paper==='plans') {
        for(const [type,sizes] of Object.entries(prices))for(const [size,tiers] of Object.entries(sizes))for(const [tier,price] of Object.entries(tiers))
          rows.supplier_catalog_express_prices.push({catalog_item_id:item.id,paper_size:size,plan_type:type,tier_code:tier,price_minor:money(price,'express.pagePriceMinor')});
      } else for(const [tier,price] of Object.entries(prices))rows.supplier_catalog_express_prices.push({catalog_item_id:item.id,paper_size:paper,plan_type:'',tier_code:tier,price_minor:money(price,'express.pagePriceMinor')});
    }
    for (const size of item.colourPricing?.sizes || []) {
      const key = `${size.widthMilli}:${size.heightMilli}`;
      rows.supplier_catalog_colour_sizes.push({catalog_item_id:item.id,size_key:key,paper_size:size.paperSize,width_milli:size.widthMilli,height_milli:size.heightMilli,tier_set:size.tierSet});
      for (const [tier,price] of Object.entries(size.prices)) rows.supplier_catalog_colour_prices.push({catalog_item_id:item.id,size_key:key,tier_code:tier,price_minor:money(price,'colour.sheetPriceMinor')});
    }
  }
  for (const group of (store.catalogOptionGroups || [])) {
    rows.supplier_catalog_option_groups.push({
      id: group.id, catalog_item_id: group.catalogItemId, name: group.name,
      kind: group.kind || "spec", help_text: group.helpText ?? null,
      required: group.required !== false, selection_mode: "single", sort_order: group.sortOrder,
      version: group.version || 1, created_at: group.createdAt, updated_at: group.updatedAt,
    });
  }
  for (const option of (store.catalogOptions || [])) {
    rows.supplier_catalog_options.push({
      id: option.id, option_group_id: option.optionGroupId, label: option.label,
      price_modifier_minor: money(option.priceModifierMinor ?? 0, "catalogOption.priceModifierMinor"),
      price_multiplier_bps: option.priceMultiplierBps ?? null,
      spec_binding: option.specBinding ?? null, active: option.active !== false,
      sort_order: option.sortOrder, created_at: option.createdAt, updated_at: option.updatedAt,
    });
  }
  for (const tier of (store.catalogPriceTiers || [])) {
    rows.supplier_catalog_price_tiers.push({
      id: tier.id, catalog_item_id: tier.catalogItemId, min_quantity: tier.minQuantity,
      unit_price_minor: money(tier.unitPriceMinor, "catalogPriceTier.unitPriceMinor"),
      created_at: tier.createdAt, updated_at: tier.updatedAt,
    });
  }
  for (const tier of (store.catalogSpeedTiers || [])) {
    rows.supplier_catalog_speed_tiers.push({
      id: tier.id, catalog_item_id: tier.catalogItemId, label: tier.label,
      turnaround_hours: tier.turnaroundHours,
      turnaround_days: tier.turnaroundDays ?? null,
      turnaround_minutes: tier.turnaroundMinutes ?? null,
      price_minor: tier.priceMinor == null ? null : money(tier.priceMinor, "catalogSpeedTier.priceMinor"),
      surcharge_minor: tier.surchargeMinor == null ? null : money(tier.surchargeMinor, "catalogSpeedTier.surchargeMinor"),
      sort_order: tier.sortOrder, created_at: tier.createdAt, updated_at: tier.updatedAt,
    });
  }
  for (const format of (store.catalogItemFileFormats || [])) {
    rows.supplier_catalog_item_file_formats.push({ catalog_item_id: format.catalogItemId, format_code: format.formatCode });
  }
  for (const step of (store.catalogPrepSteps || [])) {
    rows.supplier_catalog_prep_steps.push({
      id: step.id, catalog_item_id: step.catalogItemId, sort_order: step.sortOrder,
      title: step.title, body: step.body || "", created_at: step.createdAt, updated_at: step.updatedAt,
    });
  }
  for (const starter of (store.listingStarters || [])) {
    rows.listing_starters.push({
      id: starter.id, subcategory_code: starter.subcategoryCode, name: starter.name,
      default_pricing_unit: starter.defaultPricingUnit || "per_unit",
      default_package_qty: starter.defaultPackageQty ?? null,
      default_turnaround_hours: starter.defaultTurnaroundHours ?? null,
      default_turnaround_days: starter.defaultTurnaroundDays ?? null,
      default_turnaround_minutes: starter.defaultTurnaroundMinutes ?? null,
      default_format_codes: starter.defaultFormatCodes || [],
    });
  }
  for (const group of (store.listingStarterGroups || [])) {
    rows.listing_starter_groups.push({
      id: group.id, starter_id: group.starterId, name: group.name, kind: group.kind || "spec",
      help_text: group.helpText ?? null, required: group.required !== false, sort_order: group.sortOrder,
    });
  }
  for (const option of (store.listingStarterOptions || [])) {
    rows.listing_starter_options.push({
      id: option.id, starter_group_id: option.starterGroupId, label: option.label,
      price_modifier_minor: money(option.priceModifierMinor ?? 0, "listingStarterOption.priceModifierMinor"),
      price_multiplier_bps: option.priceMultiplierBps ?? null,
      spec_binding: option.specBinding ?? null, sort_order: option.sortOrder,
    });
  }
  for (const [position, order] of (store.orders || []).entries()) {
    rows.orders.push({
      review_data: order.reviewData === true,
      id: order.id, client_id: order.clientId, supplier_id: order.supplierId ?? null, rider_id: order.riderId ?? null,
      product_id: order.productId ?? null, state: order.state, zone_code: order.zone ?? null,
      supplier_subtotal_minor: money(order.supplierSubtotalMinor, "order.supplierSubtotalMinor"),
      subtotal_minor: money(order.subtotalMinor, "order.subtotalMinor"),
      service_fee_rate_bps: order.serviceFeeRateBps ?? null,
      service_fee_minor: money(order.serviceFeeMinor, "order.serviceFeeMinor"),
      rider_commission_bps: order.riderCommissionBps ?? 10_000,
      delivery_fee_minor: money(order.deliveryFeeMinor, "order.deliveryFeeMinor"), total_minor: money(order.totalMinor, "order.totalMinor"),
      fulfillment_mode: order.fulfillmentMode ?? null, payment_plan: order.paymentPlan ?? null,
      quote_version: order.quoteVersion ?? null, supplier_downpayment_rate_bps: order.supplierDownpaymentRateBps ?? null,
      online_due_minor: money(order.onlineDueMinor, "order.onlineDueMinor"), direct_store_due_minor: money(order.directStoreDueMinor, "order.directStoreDueMinor"),
      supplier_platform_payout_minor: money(order.supplierPlatformPayoutMinor, "order.supplierPlatformPayoutMinor"),
      commercial_committed_at: order.commercialCommittedAt ?? null, money_model_version: order.moneyModelVersion ?? 1,
      // An order with no stored plan was committed under the four-stage plan.
      payout_plan_version: order.payoutPlanVersion ?? 1,
      payout_hold: Boolean(order.payoutHold), pickup_lat: order.pickup?.lat ?? null, pickup_lng: order.pickup?.lng ?? null,
      pickup_label: order.pickup?.label ?? null, dropoff_lat: order.dropoff?.lat ?? null, dropoff_lng: order.dropoff?.lng ?? null,
      dropoff_label: order.dropoff?.label ?? null, issue_window_opened_at: order.issueWindowOpenedAt ?? null,
      issue_window_expires_at: order.issueWindowExpiresAt ?? null,
      // The shop's own promised date and when it actually finished: the pair an
      // on-time record is computed from, and what the Operations schedule sorts
      // on. The client's padded date stays in `data` -- nothing queries it.
      ready_by: order.readyBy ?? null, ready_at: order.readyAt ?? null,
      cancelled_at: order.cancelledAt ?? null, cancelled_by: order.cancelledBy ?? null,
      cancellation_reason: order.cancellationReason ?? null,
      created_at: order.createdAt, updated_at: order.updatedAt, position,
      data: without(order, ["reviewData", "readyBy", "readyAt", "cancelledAt", "cancelledBy", "cancellationReason", "id", "clientId", "supplierId", "riderId", "productId", "state", "zone", "supplierSubtotalMinor", "subtotalMinor", "serviceFeeRateBps", "serviceFeeMinor", "deliveryFeeMinor", "riderCommissionBps", "riderPayoutMinor", "platformDeliveryShareMinor", "totalMinor", "fulfillmentMode", "paymentPlan", "quoteVersion", "supplierDownpaymentRateBps", "onlineDueMinor", "directStoreDueMinor", "supplierPlatformPayoutMinor", "commercialCommittedAt", "moneyModelVersion", "payoutPlanVersion", "payoutHold", "pickup", "dropoff", "issueWindowOpenedAt", "issueWindowExpiresAt", "createdAt", "updatedAt", "payments", "paymentAllocations", "revenueAdjustments", "payoutMilestones"]),
    });
    for (const [paymentPosition, code] of ["initial", "final_online"].entries()) {
      const payment = order.payments?.[code];
      if (!payment) continue;
      rows.order_payments.push({ order_id: order.id, code, amount_minor: money(payment.amountMinor, `payment.${code}.amountMinor`), method: payment.method, status: payment.status, position: paymentPosition, data: without(payment, ["amountMinor", "method", "status"]) });
    }
    for (const allocation of (order.paymentAllocations || [])) {
      rows.order_payment_allocations.push({
        order_id: order.id,
        payment_code: allocation.paymentCode,
        component: allocation.component,
        amount_minor: money(allocation.amountMinor, "paymentAllocation.amountMinor"),
        gridgo_funded_minor: money(allocation.gridgoFundedMinor || 0, "paymentAllocation.gridgoFundedMinor"),
      });
    }
    for (const adjustment of (order.revenueAdjustments || [])) {
      rows.platform_revenue_adjustments.push({
        id: adjustment.id,
        order_id: order.id,
        kind: adjustment.kind,
        amount_minor: money(adjustment.amountMinor, "revenueAdjustment.amountMinor"),
        reason: adjustment.reason,
        created_by: adjustment.createdBy ?? null,
        created_at: adjustment.createdAt,
      });
    }
    for (const [milestonePosition, milestone] of (order.payoutMilestones || []).entries()) {
      rows.payout_milestones.push({ order_id: order.id, code: milestone.code, share_percent: milestone.sharePercent, amount_minor: money(milestone.amountMinor, "payoutMilestone.amountMinor"), production_deduction_minor: money(milestone.productionDeductionMinor || 0, "productionDeductionMinor"), status: milestone.status, position: milestonePosition, data: without(milestone, ["code", "sharePercent", "amountMinor", "productionDeductionMinor", "status"]) });
    }
  }
  for (const lapse of store.productionLapses || []) rows.production_lapses.push({
    id: lapse.id, order_id: lapse.orderId, supplier_id: lapse.supplierId, tier: lapse.tier,
    deadline_at: lapse.deadlineAt, detected_at: lapse.detectedAt, rate_bps: lapse.rateBps,
    deduction_minor: money(lapse.deductionMinor, "deductionMinor"), remaining_balance_minor: money(lapse.remainingBalanceMinor, "remainingBalanceMinor"),
    applied_at: lapse.appliedAt, data: without(lapse, ["id", "orderId", "supplierId", "tier", "deadlineAt", "detectedAt", "rateBps", "deductionMinor", "remainingBalanceMinor", "appliedAt"]),
  });
  for (const cart of (store.carts || [])) {
    rows.client_carts.push({
      id: cart.id,
      client_id: cart.clientId,
      state: cart.state || "draft",
      version: cart.version || 1,
      service_level: cart.serviceLevel || "standard",
      scheduled_for: cart.scheduledFor ?? null,
      fulfillment_mode: cart.fulfillmentMode || "delivery",
      default_dropoff_lat: cart.defaultDropoff?.lat ?? null,
      default_dropoff_lng: cart.defaultDropoff?.lng ?? null,
      default_dropoff_label: cart.defaultDropoff?.label ?? null,
      checked_out_order_id: cart.checkedOutOrderId ?? null,
      created_at: cart.createdAt,
      updated_at: cart.updatedAt,
      checked_out_at: cart.checkedOutAt ?? null,
      deadline: cart.deadline ?? null,
      request_fulfillment: cart.requestFulfillment ?? null,
      order_type: cart.orderType ?? null,
      express_location: cart.expressLocation ?? null,
      member_perk_choice: cart.memberPerkChoice ?? null,
    });
  }
  for (const line of (store.cartLines || [])) {
    rows.client_cart_lines.push({
      id: line.id,
      cart_id: line.cartId,
      supplier_id: line.supplierId,
      catalog_item_id: line.catalogItemId,
      option_ids: line.optionIds || [],
      speed_tier_id: line.speedTierId ?? null,
      service_fee_snapshot: line.serviceFeeSnapshot ?? null,
      quantity: line.quantity,
      structured_spec: line.structuredSpec || {},
      artwork_file_id: line.artworkFileId ?? null,
      artwork_links: JSON.stringify(line.artworkLinks || []),
      artwork_attachments: line.artworkAttachments == null ? null : JSON.stringify(line.artworkAttachments),
      print_layout: line.printLayout ?? null,
      quantity_mode: line.quantityMode ?? null,
      color_targets: line.colorTargets?.length ? JSON.stringify(line.colorTargets) : null,
      cover_spine: line.coverSpine == null ? null : JSON.stringify(line.coverSpine),
      artwork_warning_acceptances: line.artworkWarningAcceptances == null ? null : JSON.stringify(line.artworkWarningAcceptances),
      special_instructions: line.specialInstructions || "",
      document_pages: line.documentPages ?? null,
      express_print: line.expressPrint ?? null,
      match_deadline: line.matchDeadline ?? null,
      deadline: line.deadline ?? null,
      delivery_key: line.deliveryKey ?? null,
      sample: line.sample ?? null,
      sample_batch_draft_id: line.sampleBatchDraftId ?? null,
      sample_batch_pricing: line.sampleBatchDraftId ? (line.sampleBatchPricing || "held") : null,
      mockup_file_id: line.mockupFileId ?? null,
      dropoff_lat: line.dropoff?.lat ?? null,
      dropoff_lng: line.dropoff?.lng ?? null,
      dropoff_label: line.dropoff?.label ?? null,
      ...measurementColumns(line.measurement),
      sort_order: line.sortOrder,
      created_at: line.createdAt,
      updated_at: line.updatedAt,
    });
  }
  for (const job of (store.orderJobs || [])) {
    rows.order_jobs.push({
      id: job.id,
      order_id: job.orderId,
      supplier_id: job.supplierId,
      rider_id: job.riderId ?? null,
      state: job.state,
      fulfillment_mode: job.fulfillmentMode,
      pickup_lat: job.pickup?.lat,
      pickup_lng: job.pickup?.lng,
      pickup_label: job.pickup?.label,
      dropoff_lat: job.dropoff?.lat ?? null,
      dropoff_lng: job.dropoff?.lng ?? null,
      dropoff_label: job.dropoff?.label ?? null,
      supplier_subtotal_minor: money(job.supplierSubtotalMinor, "orderJob.supplierSubtotalMinor"),
      delivery_distance_meters: job.deliveryDistanceMeters ?? 0,
      rider_commission_bps: job.riderCommissionBps ?? 10_000,
      delivery_fee_minor: money(job.deliveryFeeMinor, "orderJob.deliveryFeeMinor"),
      estimated_hours: Math.ceil(job.estimatedHours),
      estimated_production_minutes: job.estimatedProductionMinutes ?? null,
      scheduled_for: job.scheduledFor ?? null,
      deadline: job.deadline ?? null,
      created_at: job.createdAt,
      updated_at: job.updatedAt,
    });
  }
  for (const invoice of (store.orderInvoices || [])) {
    rows.order_invoices.push({
      order_id: invoice.orderId,
      invoice_number: invoice.invoiceNumber,
      issued_at: invoice.issuedAt,
      snapshot: invoice.snapshot,
    });
  }
  for (const line of (store.orderLineItems || [])) {
    rows.order_line_items.push({
      id: line.id, order_id: line.orderId, job_id: line.jobId ?? null,
      source_catalog_item_id: line.sourceCatalogItemId ?? null,
      source_supplier_service_id: line.sourceSupplierServiceId ?? null,
      item_name_snapshot: line.itemNameSnapshot, description_snapshot: line.descriptionSnapshot || "",
      pricing_basis_snapshot: line.pricingBasisSnapshot,
      pricing_unit_snapshot: line.pricingUnitSnapshot || "per_unit",
      package_qty_snapshot: line.packageQtySnapshot ?? null,
      turnaround_hours_snapshot: line.turnaroundHoursSnapshot == null ? null : Math.ceil(line.turnaroundHoursSnapshot),
      turnaround_days_snapshot: line.turnaroundDaysSnapshot ?? null,
      speed_tier_snapshot: line.speedTierSnapshot ?? null,
      turnaround_minutes_snapshot: line.turnaroundMinutesSnapshot ?? null,
      production_day_minutes_snapshot: line.productionDayMinutesSnapshot ?? null,
      base_unit_price_minor: money(line.baseUnitPriceMinor, "orderLine.baseUnitPriceMinor"),
      effective_unit_price_minor: money(line.effectiveUnitPriceMinor, "orderLine.effectiveUnitPriceMinor"),
      quantity: line.quantity, line_subtotal_minor: money(line.lineSubtotalMinor, "orderLine.lineSubtotalMinor"),
      accepted_format_codes_snapshot: line.acceptedFormatCodesSnapshot || [],
      structured_spec_snapshot: line.structuredSpecSnapshot || {},
      artwork_file_id: line.artworkFileId ?? null,
      artwork_links: JSON.stringify(line.artworkLinks || []),
      artwork_attachments: line.artworkAttachments == null ? null : JSON.stringify(line.artworkAttachments),
      print_layout: line.printLayout == null ? null : JSON.stringify(line.printLayout),
      quantity_mode: line.quantityMode ?? null, colour_pricing: line.colourPricing ?? null,
      color_targets: line.colorTargets == null ? null : JSON.stringify(line.colorTargets),
      cover_spine: line.coverSpine == null ? null : JSON.stringify(line.coverSpine),
      artwork_guidance: line.artworkGuidance ?? null,
      special_instructions: line.specialInstructions || "",
      document_pages: line.documentPages ?? null,
      express_print: line.expressPrint ?? null,
      express_original_file_id: line.expressOriginalFileId ?? null,
      express_original_guidance: line.expressOriginalGuidance ?? null,
      mockup_file_id: line.mockupFileId ?? null,
      dropoff_lat: line.dropoff?.lat ?? null,
      dropoff_lng: line.dropoff?.lng ?? null,
      dropoff_label: line.dropoff?.label ?? null,
      ...measurementColumns(line.measurement),
      sort_order: line.sortOrder, snapshot_finalized: line.snapshotFinalized !== false, created_at: line.createdAt,
    });
  }
  for (const option of (store.orderLineItemOptions || [])) {
    rows.order_line_item_options.push({
      id: option.id, order_line_item_id: option.orderLineItemId,
      source_option_group_id: option.sourceOptionGroupId ?? null,
      source_option_id: option.sourceOptionId ?? null,
      group_name_snapshot: option.groupNameSnapshot,
      group_kind_snapshot: option.groupKindSnapshot || "spec",
      option_label_snapshot: option.optionLabelSnapshot,
      price_modifier_minor: money(option.priceModifierMinor, "orderLineOption.priceModifierMinor"),
      sort_order: option.sortOrder,
    });
  }
  for (const [position, file] of (store.files || []).entries()) {
    rows.files.push(fileRow(file, position));
    for (const [referencePosition, reference] of (file.references || []).entries()) {
      rows.file_references.push({ file_id: file.fileId, reference_type: reference.type, reference_id: reference.id, field: reference.field, position: referencePosition, data: without(reference, ["type", "id", "field"]) });
    }
  }
  for (const photo of (store.catalogItemPhotos || [])) {
    rows.supplier_catalog_item_photos.push({
      catalog_item_id: photo.catalogItemId, file_id: photo.fileId, sort_order: photo.sortOrder,
      alt_text: photo.altText ?? null, created_at: photo.createdAt,
    });
  }
  for (const media of (store.supplierShopMedia || [])) {
    rows.supplier_shop_media.push({
      supplier_id: media.supplierId, slot: media.slot, file_id: media.fileId, updated_at: media.updatedAt,
    });
  }
  for (const account of (store.supplierPayoutAccounts || [])) {
    rows.supplier_payout_accounts.push({
      supplier_id: account.supplierId, provider: account.provider, account_name: account.accountName,
      account_number: account.accountNumber ?? null, institution: account.institution ?? null,
      qr_file_id: account.qrFileId ?? null, version: account.version || 1, updated_at: account.updatedAt,
    });
  }
  for (const document of (store.riderDocuments || [])) {
    rows.rider_documents.push({ id: document.id, rider_id: document.riderId, kind: document.kind, file_id: document.fileId, expires_on: document.expiresOn ?? null, is_current: document.isCurrent !== false, uploaded_at: document.uploadedAt, description: document.description ?? null, reupload_reason: document.reuploadReason ?? null, replaced_at: document.replacedAt ?? null });
  }
  for (const [userId, account] of Object.entries(store.credits || {})) {
    rows.credit_accounts.push({ user_id: userId, balance_minor: money(account.balanceMinor, "credits.balanceMinor"), data: without(account, ["balanceMinor", "ledger"]) });
    for (const [position, entry] of (account.ledger || []).entries()) {
      rows.credit_ledger.push({ id: entry.id, user_id: userId, amount_minor: money(entry.amountMinor, "creditLedger.amountMinor"), balance_after_minor: money(entry.balanceAfterMinor, "creditLedger.balanceAfterMinor"), created_at: entry.at, position, data: without(entry, ["id", "amountMinor", "balanceAfterMinor", "at"]) });
    }
  }
  for (const [position, claim] of (store.claims || []).entries()) rows.claims.push({ id: claim.id, order_id: claim.orderId, status: claim.status, created_at: claim.createdAt, updated_at: claim.updatedAt, position, data: without(claim, ["id", "orderId", "status", "createdAt", "updatedAt"]) });
  for (const [position, issue] of (store.issues || []).entries()) rows.issues.push({ id: issue.id, order_id: issue.orderId, client_id: issue.clientId, claim_id: issue.claimId ?? null, kind: issue.kind, status: issue.status, created_at: issue.createdAt, updated_at: issue.updatedAt, position, data: without(issue, ["id", "orderId", "clientId", "claimId", "kind", "status", "createdAt", "updatedAt"]) });
  for (const [position, entry] of (store.auditLog || []).entries()) rows.audit_log.push({ id: entry.id, at: entry.at, actor_id: entry.actorId ?? null, actor_role: entry.actorRole ?? null, action: entry.action, entity_type: entry.entityType ?? null, entity_id: entry.entityId ?? null, order_id: entry.orderId ?? null, position, data: without(entry, ["id", "at", "actorId", "actorRole", "action", "entityType", "entityId", "orderId"]) });
  for (const [position, item] of (store.notifications || []).entries()) rows.notifications.push({ id: item.id, user_id: item.userId, type: item.type || "general", order_id: item.orderId ?? null, created_at: item.at || item.createdAt, read_at: item.readAt ?? (item.read ? (item.at || item.createdAt) : null), deleted_at: item.deletedAt ?? null, position, data: without(item, ["id", "userId", "type", "orderId", "at", "createdAt", "read", "readAt", "deletedAt"]) });
  for (const [position, ping] of (store.locationPings || []).entries()) rows.location_pings.push({ id: ping.id, order_id: ping.orderId, rider_id: ping.riderId, lat: ping.lat, lng: ping.lng, accuracy_meters: ping.accuracy ?? null, at: ping.at, position, data: without(ping, ["id", "orderId", "riderId", "lat", "lng", "accuracy", "at"]) });
  for (const [position, item] of (store.escalations || []).entries()) rows.escalations.push({ id: item.id, order_id: item.orderId, rider_id: item.riderId ?? null, status: item.status, created_at: item.createdAt, updated_at: item.updatedAt || item.createdAt, position, data: without(item, ["id", "orderId", "riderId", "status", "createdAt", "updatedAt"]) });
  for (const [position, item] of (store.deviceTokens || []).entries()) rows.device_tokens.push(deviceTokenRow(item, position));
  writeRefundRows(store, rows);
  for (const basket of store.baskets || []) {
    rows.order_baskets.push({ id: basket.id, client_id: basket.clientId, receipt_order_id: basket.receiptOrderId,
      total_minor: money(basket.totalMinor, "basket.totalMinor"), pickup_fee_minor: basket.pickupFeeMinor == null ? null : money(basket.pickupFeeMinor, "basket.pickupFeeMinor"), deadline: basket.deadline,
      fulfillment_mode: basket.fulfillmentMode, payment: basket.payment, created_at: basket.createdAt, updated_at: basket.updatedAt });
    basket.orderIds.forEach((orderId, position) => rows.order_basket_groups.push({ basket_id: basket.id, order_id: orderId, position }));
  }
  for (const table of ['supplier_services', 'supplier_catalog_items', 'supplier_catalog_speed_tiers', 'listing_starters']) {
    for (const row of rows[table]) for (const key of Object.keys(row)) {
      if (key.endsWith('turnaround_hours') && row[key] != null) row[key] = Math.ceil(row[key]);
    }
  }
  return rows;
}

function fileRow(file, position) {
  return {
    file_id: file.fileId, owner_id: file.ownerId, purpose: file.purpose,
    original_filename: file.originalFilename, declared_content_type: file.declaredContentType,
    detected_content_type: file.detectedContentType ?? null, size_bytes: file.size ?? null,
    state: file.state, object_key: file.objectKey, created_at: file.createdAt, position,
    data: without(file, ['fileId', 'ownerId', 'purpose', 'originalFilename', 'declaredContentType',
      'detectedContentType', 'size', 'state', 'objectKey', 'createdAt', 'references']),
  };
}

function fileFromRow(row, references = []) {
  return {
    ...row.data, fileId: row.file_id, ownerId: row.owner_id, purpose: row.purpose,
    originalFilename: row.original_filename, declaredContentType: row.declared_content_type,
    detectedContentType: row.detected_content_type, size: row.size_bytes, state: row.state,
    objectKey: row.object_key, references, createdAt: row.created_at,
  };
}

const DEVICE_TOKENS_TABLE = TABLES.find((table) => table.name === "device_tokens");

function deviceTokenRow(item, position) {
  return { id: item.id, user_id: item.userId ?? null, token: item.token, platform: item.platform, capabilities: item.capabilities ?? [], created_at: item.createdAt, updated_at: item.updatedAt, position, data: without(item, ["id", "userId", "token", "platform", "capabilities", "createdAt", "updatedAt"]) };
}

function deviceTokenItem(row) {
  // Keep legacy rows identical on a round trip. Only the column may grant a capability.
  return { ...without(row.data, ["capabilities"]), id: row.id, userId: row.user_id, token: row.token, platform: row.platform,
    ...(row.capabilities?.length ? { capabilities: row.capabilities } : {}), createdAt: row.created_at, updatedAt: row.updated_at };
}

const domainBaselines = new WeakMap();
export function originalDomainStore(store) { return domainBaselines.get(store); }
function attachBaseline(store, rows) {
  domainBaselines.set(store, structuredClone(store));
  Object.defineProperty(store, BASELINE, { value: structuredClone(rows), writable: true, enumerable: false });
  return store;
}

/** A cached complete load's baselines, shared read-only (see completeRowCache). */
function shareBaseline(store, baseline) {
  domainBaselines.set(store, baseline.store);
  Object.defineProperty(store, BASELINE, { value: baseline.rows, writable: true, enumerable: false });
  return store;
}

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Reflect.ownKeys(value)) deepFreeze(value[key]);
    if (value instanceof Map) for (const [key, entry] of value) { deepFreeze(key); deepFreeze(entry); }
    if (value instanceof Set) for (const entry of value) deepFreeze(entry);
  }
  return value;
}

function ordered(rows) {
  return [...rows].sort((a, b) => a.position - b.position);
}

/**
 * A measurement as four columns.
 *
 * Split rather than stored as JSON so the check constraints hold: a width with
 * no height is not an area, and the database is where that stays true.
 */
function measurementColumns(measurement) {
  return {
    measure_pages: measurement?.pages ?? null,
    measure_width_milli: measurement?.width ?? null,
    measure_height_milli: measurement?.height ?? null,
    measure_length_milli: measurement?.length ?? null,
  };
}

/** The same four columns as the shape `src/pricing.js` bills from, or null. */
function readMeasurement(row) {
  const measurement = {};
  if (row.measure_pages != null) measurement.pages = row.measure_pages;
  if (row.measure_width_milli != null) measurement.width = row.measure_width_milli;
  if (row.measure_height_milli != null) measurement.height = row.measure_height_milli;
  if (row.measure_length_milli != null) measurement.length = row.measure_length_milli;
  return Object.keys(measurement).length ? measurement : null;
}

function orderedBy(rows, ...columns) {
  return [...rows].sort((a, b) => {
    for (const column of columns) {
      const comparison = String(a[column] ?? "").localeCompare(String(b[column] ?? ""));
      if (comparison) return comparison;
    }
    return 0;
  });
}

export async function loadStore(database) {
  if (!database.inTransaction()) return database.snapshot(() => loadStore(database));
  return loadCompleteStore(database, false);
}

/**
 * The same complete graph as loadStore without the write baseline (two deep
 * copies of the whole store) that only save() consumes. saveStore refuses such
 * a store, so a read that later tries to write fails loudly.
 */
export async function loadReadOnlyStore(database) {
  if (!database.inTransaction()) return database.snapshot(() => loadReadOnlyStore(database));
  return loadCompleteStore(database, true);
}

/*
 * Complete-store row cache, one entry per database handle.
 *
 * A complete load reads every table (about 140 queries) and decodes them, then
 * deep-copies the result twice for save()'s baseline. In production that costs
 * about a second of single-threaded CPU, and concurrent requests queue behind
 * it. Writes are rare by comparison, so most loads read data that has not
 * changed since the previous one.
 *
 * The entry is keyed by PostgreSQL's own MVCC snapshot. Two snapshots with the
 * same xmin:xmax:xip list see the same committed transactions, so for ordinary
 * row changes (INSERT, UPDATE, DELETE) from any connection, every table row the
 * loader would read is identical; any commit or rollback changes the key, and
 * nothing has to remember to invalidate.
 *
 * Only the application's own read-only REPEATABLE READ snapshots
 * (database.snapshot) serve or fill the cache. They see one state for the whole
 * transaction, exactly as the cached rows do. A domain write transaction runs
 * READ COMMITTED: each statement may see a later commit by a connection outside
 * the domain lock, and save() must diff against what the transaction actually
 * read, so it always loads live. A SERIALIZABLE transaction must run its reads
 * for PostgreSQL to track their dependencies, so it loads live too.
 *
 * TRUNCATE and table-rewriting ALTER TABLE are not MVCC-safe: a snapshot taken
 * before such a commit can read the table empty once it commits, while the
 * cache still holds that snapshot's rows. New snapshots see the commit and miss.
 * For such maintenance on a live API, set GRIDGO_COMPLETE_STORE_CACHE=off or
 * restart the API after it (docs/DEPLOYMENT.md).
 *
 * The legal gate compares effective_at with now(), so it and the other launch
 * facts are read live on every load, as before. Each load decodes its own
 * mutable store from a private copy of the cached rows. A writable load shares
 * one deep-frozen copy of the save baselines, which save() and its consumers
 * only read: a mutation would throw rather than corrupt a later diff.
 */
const completeRowCache = new WeakMap();

/** The cache key, or null when this transaction must load live (see above). */
async function completeLoadSnapshot(database) {
  if (process.env.GRIDGO_COMPLETE_STORE_CACHE === 'off') return null;
  if (!database.inTransaction() || database.inWriteTransaction()) return null;
  const { rows: [row] } = await database.query(`SELECT pg_current_snapshot()::text AS snapshot,
    pg_current_xact_id_if_assigned() IS NULL AS unwritten,
    current_setting('transaction_isolation') AS isolation,
    current_setting('transaction_read_only') AS read_only,
    current_database() AS name, pg_postmaster_start_time()::text AS started`);
  if (!row.unwritten || row.isolation !== 'repeatable read' || row.read_only !== 'on') return null;
  return { key: `${row.name}|${row.started}|${row.snapshot}` };
}

/** True when JSON.parse(JSON.stringify(value)) rebuilds value exactly. */
function jsonExact(value) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value) && !Object.is(value, -0);
  if (typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++) {
      if (!(index in value) || !jsonExact(value[index])) return false;
    }
    return Object.getPrototypeOf(value) === Array.prototype;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return false;
  if (Object.getOwnPropertySymbols(value).length) return false;
  for (const key in value) if (!jsonExact(value[key])) return false;
  return true;
}

/** Rows that survive JSON exactly are kept as JSON: parsing is the cheapest deep copy. */
function cacheableRows(loaded) {
  return jsonExact(loaded) ? { json: JSON.stringify(loaded) } : { rows: deepFreeze(structuredClone(loaded)) };
}

function cachedRows(entry) {
  return entry.json ? JSON.parse(entry.json) : structuredClone(entry.rows);
}

const completeRowFills = new WeakMap();
function pendingCompleteRows(database) {
  if (!completeRowFills.has(database)) completeRowFills.set(database, new Map());
  return completeRowFills.get(database);
}

export function loadPaymentQrStore(database) {
  return database.snapshot(async () => {
    const graph = readGraph(database);
    await graph.read('platform_settings', 'WHERE singleton');
    await graph.read('files', "WHERE file_id=$1", [graph.loaded.platform_settings[0]?.settings?.paymentQrFileId || null]);
    return graph.finish();
  });
}

// Preserve the ordinary order save boundary, including the global payment
// reference checks, dispatch, shop liabilities, budget and referral rules.
// Only partial positioned tables need ordinal repair in saveStore.
const orderWriteScopes = new WeakMap();
export async function loadOrderMutationStore(database, subject, pathname, body) {
  if (!database.inWriteTransaction()) throw new Error('Order mutation requires the domain write transaction');
  const actor = (await database.query('SELECT id FROM users WHERE clerk_user_id=$1', [subject])).rows[0]?.id;
  if (!actor) return loadStore(database);
  const orderId = pathname.startsWith('/orders/') ? pathname.split('/')[2] : null;
  const owner = orderId && (await database.query('SELECT client_id FROM orders WHERE id=$1', [orderId])).rows[0]?.client_id;
  const people = [...new Set([actor, owner].filter(Boolean))];
  const loaded = Object.fromEntries(TABLES.map(table => [table.name, []]));
  const read = async (name, filter = '', values = []) => {
    const table = TABLES.find(row => row.name === name);
    loaded[name] = (await database.query(orderReadQuery(table, filter), values)).rows;
  };
  const partial = new Set(['audit_log', 'notifications', 'location_pings', 'files', 'file_references']);
  const excluded = new Set(['device_tokens','approval_case_events','staff_invites','shop_invites',
    'refund_commands','voucher_email_outbox','order_share_taps',
    'listing_starter_groups','listing_starter_options',
    'organization_email_challenges','product_setup_requests','product_type_requests']);
  for (const { name } of TABLES) {
    if (partial.has(name) || excluded.has(name)) continue;
    // Checkout honors the cart's held projection until the matching token expires.
    if (['client_saved_addresses','client_match_preferences','client_carts','client_match_selections'].includes(name)) {
      await read(name, 'WHERE client_id=ANY($1::text[])', [people]);
    } else if (name === 'order_actions' || name === 'shop_file_accesses') {
      await read(name, 'WHERE order_id=$1', [orderId]);
    } else if (['client_cart_lines','checkout_visits','checkout_exit_prompts'].includes(name)) {
      await read(name, 'WHERE cart_id=ANY($1::text[])', [loaded.client_carts.map(row => row.id)]);
    } else await read(name);
  }
  await read('audit_log', "WHERE action='staff.sign_in' AND actor_id=$1", [actor]);
  await read('notifications', `WHERE order_id=$1 OR type IN ('order_call_incoming','order_ready_for_pickup')
    OR data ?| ARRAY['occurrenceKey','domainEventKey']`, [orderId]);
  // Files supplied with this request or the cart, rendered output, current
  // evidence and members of shared orders. Exclude other personal libraries.
  const ids = new Set();
  const pending = [body, loaded.client_cart_lines, loaded.orders.find(row => row.id === orderId)];
  while (pending.length) {
    const value = pending.pop();
    if (typeof value === 'string' && !value.includes('\0')) ids.add(value);
    else if (value && typeof value === 'object') for (const child of Object.values(value)) pending.push(child);
  }
  await read('files', `WHERE purpose NOT IN ('artwork','mockup','payment_proof')
    OR owner_id=ANY($1::text[]) OR file_id=ANY($2::text[])
    OR owner_id IN (SELECT id FROM users WHERE account_status='removed')
    OR file_id IN (SELECT file_id FROM file_references WHERE reference_type='order' AND reference_id=$3)`,
  [people, [...ids], orderId]);
  await read('file_references', 'WHERE file_id=ANY($1::text[])', [loaded.files.map(row => row.file_id)]);
  const store = storeFromRows(loaded, { legalPenaltyGate: await loadLegalPenaltyGate(database),
    supplierPerformanceLaunchedAt: (await database.query('SELECT launched_at FROM supplier_performance_launch WHERE singleton')).rows[0]?.launched_at || null,
    surveyLaunchedAt: (await database.query('SELECT launched_at FROM survey_launch WHERE singleton')).rows[0]?.launched_at || null });
  await attachOrderRemovalContext(database, store, { retention: true });
  orderWriteScopes.set(store, { partial, allowOrderAppend: true, allowFileAppend: true, rawRows: loaded,
    normalizationToken: database.writeTransactionToken() });
  return store;
}

// Order handlers do not operate on devices. Resolve destinations only once
// the transaction knows the recipients (including team and staff copies).
export async function orderPushStore(database, store, notices) {
  if (!orderWriteScopes.has(store) || !notices.length) return store;
  const owners = [...new Set(notices.map(row => row.userId))];
  const { rows } = await database.query(`SELECT ${DEVICE_TOKENS_TABLE.columns.join(', ')}
    FROM device_tokens WHERE user_id=ANY($1::text[])`, [owners]);
  return { ...store, deviceTokens: ordered(rows).map(deviceTokenItem) };
}

async function readCompleteRows(database) {
  const loaded = {};
  for (const table of TABLES) {
    loaded[table.name] = (await database.query(orderReadQuery(table))).rows;
  }
  return loaded;
}

/** Test and benchmark hook: forget every cached complete load for this handle. */
export function clearCompleteStoreCache(database) {
  completeRowCache.delete(database);
}

/** Callers open the snapshot or transaction (see loadStore and loadReadOnlyStore). */
async function loadCompleteStore(database, readOnly) {
  noteCompleteStoreLoad();
  const snapshot = await completeLoadSnapshot(database);
  const facts = {
    legalPenaltyGate: await loadLegalPenaltyGate(database),
    supplierPerformanceLaunchedAt: (await database.query("SELECT launched_at FROM supplier_performance_launch WHERE singleton")).rows[0]?.launched_at || null,
    surveyLaunchedAt: (await database.query("SELECT launched_at FROM survey_launch WHERE singleton")).rows[0]?.launched_at || null,
  };
  let entry = null, loaded;
  if (!snapshot) {
    loaded = await readCompleteRows(database);
  } else {
    // Concurrent snapshots of one state share a single fill. After a failed
    // fill, one waiter claims the replacement and the rest wait for it.
    const fills = pendingCompleteRows(database);
    while (!loaded) {
      const cached = completeRowCache.get(database);
      if (cached?.key === snapshot.key) { entry = cached; break; }
      const pending = fills.get(snapshot.key);
      if (pending) { await pending.catch(() => null); continue; }
      let settle;
      const fill = new Promise((resolve, reject) => { settle = { resolve, reject }; });
      fill.catch(() => {});
      fills.set(snapshot.key, fill);
      try {
        loaded = await readCompleteRows(database);
        entry = { key: snapshot.key, ...cacheableRows(loaded), baseline: null };
        completeRowCache.set(database, entry);
        settle.resolve(entry);
      } catch (error) {
        settle.reject(error);
        throw error;
      } finally {
        if (fills.get(snapshot.key) === fill) fills.delete(snapshot.key);
      }
    }
    if (!loaded) {
      loaded = cachedRows(entry);
      noteCompleteStoreLoad({ cached: true });
    }
  }
  // Keep only the latest baseline variant: launch facts change with time alone.
  // Freezing a baseline to share it costs about as much as building one, so
  // the first writable load of a snapshot keeps its own; the second shares.
  // A request that commits after its one load (most writes) pays nothing extra.
  const factsKey = JSON.stringify(facts);
  const baseline = !readOnly && entry?.baseline?.factsKey === factsKey ? entry.baseline : null;
  const store = storeFromRows(loaded, { ...facts, writable: !readOnly, baseline });
  if (!readOnly && entry && !baseline) {
    if (entry.writableFacts === factsKey) {
      entry.baseline = { factsKey, rows: deepFreeze(store[BASELINE]), store: deepFreeze(domainBaselines.get(store)) };
    } else {
      entry.writableFacts = factsKey;
    }
  }
  if (readOnly) notificationReadStores.add(store);
  await attachOrderRemovalContext(database, store, { retention: true });
  Object.defineProperty(store, "listOwnCatalogItems", {
    value: (params) => listOwnCatalogItems(database, params),
    enumerable: false,
    writable: true,
  });
  // Remember the loading transaction without asking PostgreSQL for its xid:
  // pg_current_xact_id() would assign one, so even a mutation that wrote
  // nothing would end a transaction, and invalidate the complete row cache
  // for every later read snapshot.
  if (database.inWriteTransaction()) completeDomainTransactions.set(store, database.writeTransactionToken());
  return store;
}

/** Read-only projections share the compatibility decoder, never its write baseline. */
function readGraph(database) {
  const graph = {};
  const loaded = Object.fromEntries(TABLES.map(table => [table.name, []]));
  async function read(name, where, values = [], options = {}) {
    const table = TABLES.find(table => table.name === name);
    if (!table) throw new Error(`Unknown read graph table: ${name}`);
    if (values.length === 1 && Array.isArray(values[0]) && values[0].length === 0
      && /^WHERE\s+[a-z_]+\s*=\s*ANY\(\$1::text\[\]\)$/i.test(String(where || '').trim())) {
      loaded[name] = [];
      return;
    }
    const projection=name==='supplier_profiles'?{...options,select:[...(options.select||table.columns),`(${shopMoneyDeadlineSql}) AS shop_money_deadline_at`,
      `CASE WHEN supplier_profiles.home_printer IS NOT NULL THEN (
        SELECT jsonb_agg(DISTINCT COALESCE(f.data->>'verificationDocumentType',r.data->>'documentType'))
        FROM files f JOIN file_references r ON r.file_id=f.file_id
        WHERE f.owner_id=supplier_profiles.user_id AND f.purpose='verification_document' AND f.state='ready'
          AND f.data->>'deletedAt' IS NULL AND f.data->>'deleteRequestedAt' IS NULL
          AND r.reference_type='user' AND r.reference_id=supplier_profiles.user_id
      ) END AS home_verification_types`,
      // A loaded shop always carries the staff stops that still hold
      // (src/service-stops.js): Ask price eligibility must never read a shop
      // without it. A cleared stop is not needed here; the primary key serves
      // this lookup.
      `(SELECT to_jsonb(stop) FROM supplier_service_stops stop
        WHERE stop.supplier_id=supplier_profiles.user_id AND stop.cleared_at IS NULL) AS service_stop_fact`]}:options;
    const sql=orderReadQuery(table,where,projection);
    if(name==='supplier_profiles') {
      const rows=(await database.query(sql,values)).rows;
      const stops=new Map(loaded.supplier_service_stops.map(row=>[row.supplier_id,row]));
      loaded[name]=rows.map(({service_stop_fact:stop,...profile})=>{
        if(stop) {
          for(const key of ['stopped_at','cleared_at'])if(stop[key])stop[key]=new Date(stop[key]).toISOString();
          stops.set(stop.supplier_id,stop);
        }
        return profile;
      });
      loaded.supplier_service_stops=[...stops.values()];
      return;
    }
    if(name==='supplier_catalog_items') {
      // Tier facts share the parent read and snapshot; keep catalogue reads in
      // their fixed query budget rather than adding a round trip per request.
      // An Add products listing carries its service definition in the same read:
      // client views drop prices its current table can no longer show
      // (src/add-products-orphans.js), so they must never read one without it.
      const rows=(await database.query(`SELECT item.*,
        (SELECT jsonb_agg(to_jsonb(price)) FROM supplier_catalog_express_prices price
          WHERE price.catalog_item_id=item.id) AS express_price_facts,
        (SELECT jsonb_agg(to_jsonb(service)) FROM add_products_services service
          WHERE service.id IN (item.template_data->>'addProductsServiceId',
            item.approved_snapshot #>> '{item,templateData,addProductsServiceId}')) AS add_products_service_facts
        FROM (${sql}) item`,values)).rows;
      const ids=new Set(rows.map(row=>row.id));
      loaded.supplier_catalog_express_prices=loaded.supplier_catalog_express_prices.filter(row=>!ids.has(row.catalog_item_id));
      const services=new Set(loaded.add_products_services.map(row=>row.id));
      loaded[name]=rows.map(({express_price_facts,add_products_service_facts,...item})=>{
        loaded.supplier_catalog_express_prices.push(...(express_price_facts||[]));
        for(const service of add_products_service_facts||[])if(!services.has(service.id)) {
          services.add(service.id);
          loaded.add_products_services.push(service);
        }
        return item;
      });
      return;
    }
    if(name!=='supplier_payout_accounts') {
      loaded[name]=(await database.query(sql,values)).rows;
      return;
    }
    // Keep the existing bounded account read and query budget. Private policy
    // facts share its repeatable-read snapshot, rather than three extra reads.
    const rows=(await database.query(`SELECT account.*,
      (SELECT to_jsonb(s) FROM supplier_signups s WHERE s.supplier_id=account.supplier_id) AS signup_fact,
      (SELECT to_jsonb(p) FROM supplier_payout_policies p WHERE p.supplier_id=account.supplier_id) AS policy_fact,
      (SELECT jsonb_agg(to_jsonb(m)) FROM shop_memberships m WHERE m.shop_id=account.supplier_id AND m.role='owner' AND m.status='active') AS owner_facts
      FROM (${sql}) account`,values)).rows;
    const merge=(name,row,keys)=>{
      if(!row)return;
      for(const key of ['created_at','updated_at','last_used_at','paused_until'])if(row[key])row[key]=new Date(row[key]).toISOString();
      const index=loaded[name].findIndex(existing=>keys.every(key=>existing[key]===row[key]));
      if(index<0)loaded[name].push(row);else loaded[name][index]=row;
    };
    loaded[name]=rows.map(({signup_fact,policy_fact,owner_facts,...account})=>{
      merge('supplier_signups',signup_fact,['clerk_user_id']);
      merge('supplier_payout_policies',policy_fact,['supplier_id']);
      for(const owner of owner_facts||[])merge('shop_memberships',owner,['shop_id','user_id']);
      return account;
    });
  }
  function finish(options = {}) {
    const store = storeFromRows(loaded, { ...options, writable: false });
    if (graph.staffPage) store[STAFF_LIST_PAGE] = { ...graph.staffPage, ...(graph.rescheduleTotal == null ? {} : { totalRequests: graph.rescheduleTotal }) };
    if (graph.starterOrderFacts) store.starterOrderFacts = graph.starterOrderFacts;
    if (graph.dispatchOffersWithheld != null) store[DISPATCH_OFFERS_WITHHELD] = graph.dispatchOffersWithheld;
    notificationReadStores.add(store);
    return store;
  }
  return Object.assign(graph, { database, loaded, read, finish });
}

async function readIdentity(graph, userIds, options = {}) {
  await graph.read('users', 'WHERE id = ANY($1::text[])', [userIds]);
  await readIdentityPolicy(graph, userIds, options);
}

async function readIdentityPolicy(graph, userIds, { recoveryOnly = false } = {}) {
  await graph.read('user_role_memberships', 'WHERE user_id = ANY($1::text[])', [userIds]);
  await graph.read('approval_cases', 'WHERE user_id = ANY($1::text[])', [userIds]);
  const pendingSuppliers=graph.loaded.approval_cases.filter(row=>row.kind==='supplier'&&row.status==='pending').map(row=>row.user_id);
  if (pendingSuppliers.length) await graph.read('supplier_verification_ledger',
    `WHERE supplier_id = ANY($1::text[]) ${recoveryOnly ? "AND kind IN ('recovery_due','recovered')" : ''}`, [pendingSuppliers]);
}

async function readRiderStarterContext(database, graph, riderIds, { orderHistory = true } = {}) {
  if (!riderIds.length) return;
  const { loaded, read } = graph;
  await read('rider_profiles', 'WHERE user_id = ANY($1::text[])', [riderIds]);
  await read('rider_documents', 'WHERE rider_id = ANY($1::text[]) AND is_current', [riderIds]);
  await read('rider_payout_accounts', 'WHERE rider_id = ANY($1::text[])', [riderIds]);
  const fileIds = [...loaded.rider_documents.map(row => row.file_id), ...loaded.rider_payout_accounts.map(row => row.qr_file_id)];
  await read('files', 'WHERE file_id = ANY($1::text[])', [[...loaded.files.map(row => row.file_id), ...fileIds]]);
  if (orderHistory && loaded.approval_cases.some(row => riderIds.includes(row.user_id) && row.rider_review?.starter?.startedAt)) {
    const { rows } = await database.query(`SELECT orders.id, state, client_id, supplier_id, cancelled_by, review_data,
      data->'starterRiderAcceptances' AS acceptances, data->>'starterCancellationRole' AS cancellation_role
      FROM orders WHERE ${activeOrderSql('orders.id')} AND data ? 'starterRiderAcceptances'
        AND (data->'starterRiderAcceptances') ?| $1::text[]`, [riderIds]);
    graph.starterOrderFacts = rows.map(row => ({
      id: row.id, state: row.state, clientId: row.client_id, supplierId: row.supplier_id, cancelledBy: row.cancelled_by,
      reviewData: row.review_data, starterRiderAcceptances: row.acceptances, starterCancellationRole: row.cancellation_role,
    }));
  }
}

/** What prices a client's member perk: their memberships, those organizations' live
 * verification, and the uses that count against the member and budget caps.
 */
async function readMemberPerkContext(graph, clientId, { all = false, also: extra = [] } = {}) {
  const { loaded, read } = graph;
  await read('organization_memberships', 'WHERE client_id = $1', [clientId]);
  const organizations = [...new Set([...extra, ...loaded.organization_memberships.filter(row => row.client_id === clientId && (all || row.status === 'active')).map(row => row.organization_user_id)])];
  if (!organizations.length) return;
  // Unscoped graphs replace a table on every read; keep what is already there.
  const also = async (name, where, values) => {
    const table = TABLES.find(entry => entry.name === name), previous = loaded[name];
    await read(name, where, values);
    loaded[name] = [...new Map([...previous, ...loaded[name]].map(row => [rowKey(row, table.keys), row])).values()];
  };
  await also('users', 'WHERE id = ANY($1::text[])', [organizations]);
  for (const name of ['user_role_memberships', 'approval_cases', 'organization_accounts', 'organization_partners']) await also(name, 'WHERE user_id = ANY($1::text[])', [organizations]);
  await also('member_perk_settings', "WHERE id = 'standard' OR id = ANY($1::text[])", [organizations]);
  await also('member_perk_uses', "WHERE organization_user_id = ANY($1::text[]) AND status <> 'returned'", [organizations]);
}

async function readStarterOfferNotificationContext(database, graph) {
  const { loaded, read } = graph;
  const starterIds = new Set(loaded.approval_cases.filter(row => row.kind === 'rider' && row.status === 'pending'
    && row.rider_review?.starter?.startedAt).map(row => row.user_id));
  const offered = new Set(loaded.orders.filter(row => row.data?.dispatchOffer?.status === 'offered').map(row => row.id));
  const notifications = loaded.notifications.filter(row => row.type === 'dispatch_available' && starterIds.has(row.user_id)
    && offered.has(row.order_id));
  if (!notifications.length) return;
  await readRiderStarterContext(database, graph, [...new Set(notifications.map(row => row.user_id))]);
  await read('order_change_payments', 'WHERE order_id = ANY($1::text[])', [[...new Set(notifications.map(row => row.order_id))]]);
}

async function readNotificationContext(database, graph, { orderIds = [], caseIds = [], activeRiderIds = [] } = {}) {
  const { loaded, read } = graph;
  await read('shop_memberships', 'WHERE user_id = ANY($1::text[])', [loaded.users.map(row => row.id)]);
  await read('shop_team_member_settings', 'WHERE user_id=ANY($1::text[])',[loaded.users.map(row=>row.id)]);
  await read('shop_worker_sessions', 'WHERE user_id=ANY($1::text[])',[loaded.users.map(row=>row.id)]);
  const recipientIds = [...new Set([...loaded.users.map(row => row.id), ...(loaded.shop_memberships || []).map(row => row.shop_id)])];
  await read('user_role_memberships', 'WHERE user_id = ANY($1::text[])', [recipientIds]);
  await read('approval_cases', 'WHERE user_id = ANY($1::text[]) OR id = ANY($2::text[])', [recipientIds, caseIds]);
  // A test-operations recipient needs the case owner's review mark.
  const owners = loaded.approval_cases.map(row => row.user_id);
  await read('users', 'WHERE id = ANY($1::text[])', [[...new Set([...recipientIds, ...owners])]]);
  await read('orders', `WHERE id = ANY($1::text[]) OR (rider_id = ANY($2::text[]) AND state IN ('rider_assigned','picked_up','out_for_delivery'))`, [orderIds, activeRiderIds]);
  if (loaded.orders.length) {
    const ids = loaded.orders.map(row => row.id);
    for (const name of ['order_jobs', 'order_payments', 'refund_requests', 'refund_settlements']) {
      await read(name, 'WHERE order_id = ANY($1::text[])', [ids]);
    }
  }
  await read('platform_settings', 'WHERE singleton');
  await readStarterOfferNotificationContext(database, graph);
}

/** Only the committed notification, its recipients, and current visibility facts. */
export async function loadDeliveryStore(database, { userIds = [], notificationIds = [], subjectId = null, activeRiders = false } = {}) {
  return database.snapshot(async () => {
    const graph = readGraph(database);
    const { loaded, read } = graph;
    await readIdentity(graph, userIds);
    await read('notifications', 'WHERE id = ANY($1::text[])', [notificationIds]);
    const orderIds = loaded.notifications.map(row => row.order_id).filter(Boolean);
    const caseIds = loaded.notifications.map(row => row.data?.approvalCaseId).filter(Boolean);
    if (subjectId) {
      // Refetch ids can name any of these governed subjects. Resolve their parent
      // order/owner for test-operations, call-party and location authorization.
      for (const name of ['order_jobs', 'claims', 'issues', 'escalations', 'refund_requests', 'approval_cases', 'supplier_catalog_items', 'supplier_services']) {
        await read(name, 'WHERE id = $1', [subjectId]);
        orderIds.push(...loaded[name].map(row => row.order_id).filter(Boolean));
      }
      caseIds.push(...loaded.approval_cases.map(row => row.id));
      orderIds.push(subjectId);
      await read('order_baskets', 'WHERE id = $1', [subjectId]);
      await read('order_basket_groups', 'WHERE basket_id = $1', [subjectId]);
      orderIds.push(...loaded.order_basket_groups.map(row => row.order_id));
    }
    const knockNotes = loaded.notifications.filter(row => row.type === 'express_knock');
    const knockShopIds = [...new Set(knockNotes.map(row => row.data?.shopId || row.user_id).filter(Boolean))];
    if (knockShopIds.length) {
      await readIdentity(graph, [...new Set([...userIds, ...knockShopIds])]);
    }
    await readNotificationContext(database, graph, { orderIds, caseIds, activeRiderIds: activeRiders ? userIds : [] });
    const ownerIds = [...new Set([...loaded.users.map(row => row.id), ...loaded.supplier_catalog_items.map(row => row.supplier_id), ...loaded.supplier_services.map(row => row.supplier_id)])];
    await read('users', 'WHERE id = ANY($1::text[])', [ownerIds]);
    const demandShops = loaded.notifications.filter(row => row.type === 'printer_demand' || row.type === 'clients_waiting_recap').map(row => row.data?.shopId || row.user_id);
    const pendingDemandShops=demandShops.filter(id=>loaded.approval_cases.some(c=>c.user_id===id&&c.kind==='supplier'&&c.status==='pending'));
    if(pendingDemandShops.length)await readCatalogueGraph(graph,ownerIds,{supplierIds:pendingDemandShops,ratings:false});
    const profileShops = [...new Set([...demandShops, ...knockShopIds])];
    if (profileShops.length) await read('supplier_profiles', 'WHERE user_id = ANY($1::text[])', [profileShops]);
    const seasonIds = loaded.notifications.map(row => row.data?.seasonWindowId).filter(Boolean);
    if (seasonIds.length) await read('season_windows', 'WHERE id = ANY($1::text[])', [seasonIds]);
    const store = graph.finish();
    if (subjectId) await attachOrderRemovalContext(database, store, { subjectId });
    return store;
  });
}

/** Call policy only: order assignment/window, current accounts and memberships.
 * Never writable; transitions still reload the complete graph under the domain lock.
 */
export async function loadCallPolicyStore(database, calls) {
  return database.snapshot(async () => {
    const graph = readGraph(database), { loaded, read } = graph;
    const orderIds = [...new Set(calls.map(call => call.order_id))];
    await read('orders', 'WHERE id = ANY($1::text[])', [orderIds]);
    await read('order_jobs', 'WHERE order_id = ANY($1::text[])', [orderIds]);
    const partyIds = [...new Set(calls.flatMap(call => [call.caller_id, call.callee_id])
      .concat(loaded.orders.flatMap(order => [order.client_id, order.supplier_id, order.rider_id])).filter(Boolean))];
    await read('shop_memberships', 'WHERE user_id = ANY($1::text[])', [partyIds]);
    const userIds = [...new Set([...partyIds, ...loaded.shop_memberships.map(row => row.shop_id)])];
    await read('users', 'WHERE id = ANY($1::text[])', [userIds]);
    await read('user_role_memberships', 'WHERE user_id = ANY($1::text[])', [userIds]);
    await read('approval_cases', 'WHERE user_id = ANY($1::text[])', [userIds]);
    return graph.finish();
  });
}

const ORDER_CALLS_LIST = /^\/orders\/([^/]+)\/calls$/;
export const isOrderCallsListPath = pathname => ORDER_CALLS_LIST.test(pathname);
const ORDER_CALLS_READ = Symbol('orderCallsRead');
/** The facts a lock-free GET /orders/:id/calls answered from, or null. */
export const orderCallsRead = store => store?.[ORDER_CALLS_READ] || null;

/** GET /orders/:id/calls without the domain lock or the complete graph.
 *
 * One repeatable-read snapshot holds the caller's identity, the order, the
 * caller's calls on it and every fact callParty needs for each call party
 * (loadCallPolicyStore's tables), plus `sweepProbe`: the call timer's own
 * probe, run in that snapshot. The locked route ends due calls before it
 * answers. The result says `fallback`, and the request runs the locked route,
 * when the probe finds a call due at `at`, or the caller is not plain: a team
 * member, a bound device, review data or any Operations/Super Admin
 * membership (review-only views). `due` lets the handler repeat the probe at
 * its own decision time.
 */
export async function loadOrderCallsReadStore(database, clerkSubject, pathname, { at, sessionHash = null, sweepProbe }) {
  return database.snapshot(async () => {
    const graph = readGraph(database), { loaded, read } = graph;
    await read('users', 'WHERE clerk_user_id = $1', [clerkSubject]);
    const ids = loaded.users.map(row => row.id);
    if (!ids.length) return { fallback: true };
    const { rows: [team] } = await database.query(`SELECT
      EXISTS (SELECT 1 FROM shop_memberships WHERE user_id = ANY($1::text[])
        AND (shop_id<>user_id OR status<>'active' OR role<>'owner')) AS team,
      EXISTS (SELECT 1 FROM shop_worker_sessions WHERE user_id = ANY($1::text[])
        AND session_hash=$2 AND expires_at IS NOT NULL) AS bound,
      EXISTS (SELECT 1 FROM user_role_memberships WHERE user_id = ANY($1::text[])
        AND role IN ('ops_admin','super_admin')) AS staff`, [ids, sessionHash || '']);
    if (team.team || team.bound || team.staff || loaded.users.some(row => row.review_data)) return { fallback: true };
    const due = await sweepProbe();
    if (due(at)) return { fallback: true };
    const [, orderId] = ORDER_CALLS_LIST.exec(pathname);
    await read('orders', 'WHERE id = $1', [orderId]);
    await read('order_jobs', 'WHERE order_id = ANY($1::text[])', [loaded.orders.map(row => row.id)]);
    // The route's own query, for the identity the route answers as.
    const calls = (await database.query(`SELECT * FROM order_calls WHERE order_id = $1
      AND (caller_id = $2 OR callee_id = $2)
      ORDER BY (state IN ('ringing','accepted')) DESC, created_at DESC LIMIT 100`, [orderId, ids[0]])).rows;
    const people = [...new Set([...ids, ...calls.flatMap(call => [call.caller_id, call.callee_id]),
      ...loaded.orders.flatMap(order => [order.client_id, order.supplier_id, order.rider_id])].filter(Boolean))];
    await read('shop_memberships', 'WHERE user_id = ANY($1::text[])', [people]);
    const userIds = [...new Set([...people, ...loaded.shop_memberships.map(row => row.shop_id)])];
    await readIdentity(graph, userIds);
    await read('supplier_profiles', 'WHERE user_id = ANY($1::text[])', [userIds]);
    await read('platform_settings', 'WHERE singleton');
    const store = graph.finish();
    store[ORDER_CALLS_READ] = { due, userId: ids[0], calls };
    return store;
  });
}

/** Group timer policy only. All selections inherit the compatibility decoder's
 * removed-order/basket visibility. Terminal groups can still have order-state,
 * replacement, refund or push work, so they are not filtered by group state.
 */
export async function loadExpressGroupSweepStore(database, cursor = null) {
  return database.snapshot(async () => {
    const graph = readGraph(database), { loaded, read } = graph;
    const after = column => cursor === null ? '' : `AND ${column} > $1`;
    const values = cursor === null ? [] : [cursor];
    await read('express_groups', `WHERE id IN (
      SELECT id FROM express_groups WHERE state IN ('open','checkout_open') ${after('id')}
      UNION SELECT group_id FROM express_group_members
        WHERE jsonb_array_length(COALESCE(data->'pushPending','[]'))>0 ${after('group_id')}
      UNION SELECT g.id FROM express_groups g JOIN orders o ON o.id=g.data->>'orderId'
        WHERE g.data->>'orderId' IS NOT NULL ${after('g.id')} AND (
          o.state IS DISTINCT FROM g.data->>'lastOrderState'
          OR o.data#>>'{groupOrder,shopDecision,status}'='pending'
          OR o.state='cancelled')
      ) ORDER BY id LIMIT 200`, values);
    if (!loaded.express_groups.length) return graph.finish();
    const groups = loaded.express_groups, groupIds = groups.map(row => row.id);
    const memberTable = TABLES.find(table => table.name === 'express_group_members');
    const readMembers = async (column, ids) => (await database.query(
      `SELECT ${memberTable.columns.join(', ')} FROM express_group_members WHERE ${column}=ANY($1::text[])`, [ids])).rows;
    const members = await readMembers('group_id', groupIds);
    // Cooldowns are per user across all groups, including inactive memberships.
    // Context members outside this batch influence the clock but have no parent
    // group here, so flushGroupPushes cannot produce work for them in this batch.
    loaded.express_group_members = members;
    const userIds = [...new Set(members.filter(row => row.data?.pushPending?.length).map(row => row.user_id))];
    // Apply the same visibility policy through selected parent IDs. The generic
    // member anti-join can choose a scan of every retained group even when its
    // user filter selects only a few memberships. Parents exist by the member FK.
    if (userIds.length) {
      const contextMembers = await readMembers('user_id', userIds);
      await read('express_groups', 'WHERE id=ANY($1::text[])', [[...new Set(contextMembers.map(row => row.group_id))]], { select: ['id'] });
      const visible = new Set(loaded.express_groups.map(row => row.id));
      loaded.express_group_members = [...new Map([...members, ...contextMembers.filter(row => visible.has(row.group_id))]
        .map(row => [rowKey(row, memberTable.keys), row])).values()];
      loaded.express_groups = groups;
    }
    const orderIds = [...new Set(groups.map(row => row.data?.orderId).filter(Boolean))];
    await read('orders', 'WHERE id=ANY($1::text[])', [orderIds]);
    for (const name of ['order_payments', 'order_payment_allocations', 'order_change_payments', 'refund_requests', 'refund_settlements']) {
      await read(name, 'WHERE order_id=ANY($1::text[])', [orderIds]);
    }
    await read('platform_settings', 'WHERE singleton');
    return graph.finish();
  });
}

// A provider collapse key alone cannot stop a late retry replacing a newer
// alert. Check across lease batches, including notifications already sent.
// The sequence breaks ties when two requests share a clock tick.
async function currentShopAlerts(database, notifications) {
  const ids = notifications.filter(n => n.type === 'express_knock'
    || (n.type === 'printer_demand' && n.demandVersion === 3)).map(n => n.id);
  if (!ids.length) return notifications;
  const { rows } = await database.query(`SELECT n.id FROM notifications n
    WHERE n.id = ANY($1::text[]) AND EXISTS (
      SELECT 1 FROM notifications newer
      WHERE newer.user_id = n.user_id AND newer.deleted_at IS NULL AND newer.sequence > n.sequence
        AND newer.type = n.type AND newer.data->>'shopId' = n.data->>'shopId'
        AND (n.type = 'express_knock' OR newer.data->>'demandVersion' = '3')
    )`, [ids]);
  const superseded = new Set(rows.map(row => row.id));
  return notifications.filter(n => !superseded.has(n.id));
}

/** Bounded outbox batch; token ownership is rechecked after the lease claim. */
export async function loadPushDeliveryStore(database, rows) {
  return database.snapshot(async () => {
    const store = await loadDeliveryStore(database, {
      userIds: [...new Set(rows.map(row => row.user_id))],
      notificationIds: rows.map(row => row.notification_id), activeRiders: true,
    });
    store.notifications = await currentShopAlerts(database, store.notifications);
    const waiting = store.notifications.filter(n => n.type === 'printer_demand'
      && n.demandVersion === 3 && n.demandProducts?.length);
    if (waiting.length) {
      const waitingShops = [...new Set(waiting.map(n => n.shopId))];
      // Keep this queue separate from orders governing other pushes in the batch.
      store.waitingMarket = await readWaitingMarket(database, readGraph(database), waitingShops);
      // Recheck the original look window, excluding orders sent since the
      // match. No client identifiers, files or coordinates enter this graph.
      const { rows: counts } = await database.query(`SELECT n.id, count(*)::int AS total, min(e.expires_at) AS first_expiry
        FROM notifications n JOIN express_demand_events e ON e.expires_at > n.created_at
          AND e.evaluated_at <= n.created_at AND (n.data->>'shopId') = ANY(e.matched_shop_ids)
          AND (n.data->'demandProducts') ? e.product_type
        WHERE n.id = ANY($1::text[])
          AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.client_id=e.client_id AND o.created_at >= e.created_at)
        GROUP BY n.id`, [waiting.map(n => n.id)]);
      store.waitingCounts = new Map(counts.map(row => [row.id, row]));
    }
    const knocks = store.notifications.filter(n => n.type === 'express_knock');
    if (knocks.length) {
      const ids = [...new Set(knocks.flatMap(n => n.knockIds || [n.knockId]))];
      store.expressKnocks = (await database.query(`SELECT id, supplier_id AS "supplierId", status,
        expires_at AS "expiresAt", facts, distance_meters AS "distanceMeters"
        FROM express_knocks WHERE id = ANY($1::text[]) AND status = 'waiting'`, [ids])).rows;
      store.addProductsServices = store.waitingMarket?.addProductsServices ?? (await database.query(
        `SELECT subcategory_code AS "subcategoryCode", data->>'express' AS express, data->>'status' AS status
          FROM add_products_services WHERE active`)).rows;
    }
    const table = DEVICE_TOKENS_TABLE;
    store.deviceTokens = (await database.query(`SELECT ${table.columns.join(', ')} FROM device_tokens WHERE id = ANY($1::text[])`, [rows.map(row => row.device_id).filter(Boolean)])).rows.map(deviceTokenItem);
    return store;
  });
}

const PRODUCTION_WATCHED_STATES = ['payment_authorized', 'production', 'supplier_self_qc'];

/** Read-only decision graph for the production lifecycle sweeps.
 * `syncSupplierPerformance`, `assessProductionLapses` and `applyProductionNudges`
 * decide each order from that order's own facts, so a superset of the orders
 * they can change, with every fact those decisions read, gives the same
 * answer as the complete store. The caller still takes the domain lock and
 * the complete writable graph before it changes anything.
 */
export async function loadProductionSweepStore(database) {
  return database.snapshot(async () => {
    const graph = readGraph(database), { loaded, read } = graph;
    await read('platform_settings', 'WHERE singleton');
    // Nudges: a shop job in a watched state. Performance and lapses: committed
    // shop work with a ready-by date, plus any recorded shop failure or
    // arrived-packed event, whatever the order's current shop.
    await read('orders', `WHERE (supplier_id IS NOT NULL AND (state = ANY($1::text[])
        OR (commercial_committed_at IS NOT NULL AND (ready_by IS NOT NULL OR data ? 'readyBy'))))
      OR (jsonb_typeof(data->'shopFailureEvents') = 'array' AND jsonb_array_length(data->'shopFailureEvents') > 0)
      OR (jsonb_typeof(data#>'{shopHandover,arrivedPacked}') = 'array' AND jsonb_array_length(data#>'{shopHandover,arrivedPacked}') > 0)`,
    [PRODUCTION_WATCHED_STATES]);
    const orderIds = loaded.orders.map(row => row.id);
    for (const name of ['order_line_items', 'payout_milestones', 'production_lapses', 'supplier_performance_events',
      'claims', 'refund_requests', 'refund_settlements']) {
      await read(name, 'WHERE order_id = ANY($1::text[])', [orderIds]);
    }
    const watched = loaded.orders.filter(row => row.supplier_id && PRODUCTION_WATCHED_STATES.includes(row.state));
    const watchedIds = watched.map(row => row.id);
    const suppliers = [...new Set(loaded.orders.map(row => row.supplier_id).filter(Boolean))];
    await read('notifications', "WHERE order_id = ANY($1::text[]) AND type = 'shop_production_inactive'", [watchedIds]);
    // A shop's proof upload resets its silence clock.
    await read('files', `WHERE purpose = 'fulfilment_proof' AND owner_id = ANY($1::text[])
      AND file_id IN (SELECT file_id FROM file_references WHERE reference_id = ANY($2::text[]))`,
    [[...new Set(watched.map(row => row.supplier_id))], watchedIds]);
    await read('file_references', 'WHERE file_id = ANY($1::text[])', [loaded.files.map(row => row.file_id)]);
    await read('supplier_profiles', 'WHERE user_id = ANY($1::text[])', [suppliers]);
  await read('supplier_payout_accounts', 'WHERE supplier_id = ANY($1::text[])', [suppliers]);
    await read('user_role_memberships', "WHERE role IN ('ops_admin', 'super_admin')");
    return graph.finish({
      legalPenaltyGate: await loadLegalPenaltyGate(database),
      supplierPerformanceLaunchedAt: (await database.query('SELECT launched_at FROM supplier_performance_launch WHERE singleton')).rows[0]?.launched_at || null,
    });
  });
}

async function readCatalogReviewPage(graph, { ids, after, status }) {
  const { loaded, read } = graph;
  const reviewOnly = isTestOperationsUser(graph.finish(), ids[0]);
  await read('supplier_catalog_items', `WHERE id > $1 COLLATE "C" AND COALESCE(review_status, 'approved') = $2
    ${reviewOnly ? 'AND supplier_id IN (SELECT id FROM users WHERE review_data)' : ''}
    ORDER BY id COLLATE "en-x-icu" LIMIT 51`, [after, status || 'pending']);
  await readCatalogItemContext(graph, ids);
}

async function readCatalogItemContext(graph, ids) {
  const { loaded, read } = graph;
  const items = loaded.supplier_catalog_items.map(row => row.id);
  const owners = [...new Set([...ids, ...loaded.supplier_catalog_items.map(row => row.supplier_id)])];
  await read('users', 'WHERE id = ANY($1::text[])', [owners]);
  await read('supplier_profiles', 'WHERE user_id = ANY($1::text[])', [owners]);
  await read('supplier_services', 'WHERE id = ANY($1::text[])', [loaded.supplier_catalog_items.map(row => row.supplier_service_id)]);
  await read('supplier_service_file_formats', 'WHERE supplier_service_id = ANY($1::text[])', [loaded.supplier_services.map(row => row.id)]);
  for (const name of ['supplier_catalog_option_groups', 'supplier_catalog_item_photos', 'supplier_catalog_price_tiers', 'supplier_catalog_speed_tiers', 'supplier_catalog_item_file_formats', 'supplier_catalog_prep_steps', 'supplier_catalog_colour_sizes', 'supplier_catalog_colour_prices']) {
    await read(name, 'WHERE catalog_item_id = ANY($1::text[])', [items]);
  }
  await read('supplier_catalog_options', 'WHERE option_group_id = ANY($1::text[])', [loaded.supplier_catalog_option_groups.map(row => row.id)]);
  await read('files', 'WHERE file_id = ANY($1::text[])', [loaded.supplier_catalog_item_photos.map(row => row.file_id)]);
  for (const name of ['taxonomy_categories', 'taxonomy_category_aliases', 'taxonomy_subcategories', 'accepted_file_formats']) await read(name, '');
  await read('platform_settings', 'WHERE singleton');
}

// Keep route matching exact: write-capable preview resolution is not a read.
const CATALOG_READ = /^\/(?:catalog|ops\/catalog)\/(?:shops(?:\/[^/]+)?|items\/[^/]+|media\/[^/]+)$/;
function isCatalogReadPath(pathname) {
  return CATALOG_READ.test(pathname) || ['/accepted-file-formats', '/me/catalog-preview'].includes(pathname);
}

const OWN_CATALOG_PATHS = new Set(['/listing-starters', '/me/supplier-readiness', '/me/supplier-profile',
  '/me/shop-hours', '/me/supplier-payment-terms', '/me/supplier-services', '/me/catalog-items']);
const OWN_SERVICE_READ = /^\/me\/supplier-services\/[^/]+(?:\/pricing)?$/;
const OWN_ITEM_READ = /^\/me\/catalog-items\/[^/]+(?:\/(?:prep-steps|production-time-preview))?$/;
function isOwnCatalogReadPath(pathname) {
  return OWN_CATALOG_PATHS.has(pathname) || OWN_SERVICE_READ.test(pathname) || OWN_ITEM_READ.test(pathname);
}

/** Management uses private drafts; only readiness also evaluates approved snapshots
 * and the shop's queue. Board search and child hydration share one snapshot.
 */
async function readOwnCatalogueRoute(database, graph, ids, pathname, searchParams, role) {
  const { loaded, read } = graph;
  if (!loaded.user_role_memberships.some(row => row.role === 'supplier') || (role && role !== 'supplier')
      || ['suspended', 'removed'].includes(loaded.users[0]?.account_status)) return graph.finish();
  if (pathname === '/listing-starters') {
    const code = sqlReadText(searchParams.get('subcategoryCode'));
    await read('taxonomy_subcategories', 'WHERE code = $1', [code]);
    await read('listing_starters', 'WHERE subcategory_code = $1', [code]);
    await read('listing_starter_groups', 'WHERE starter_id = ANY($1::text[])', [loaded.listing_starters.map(row => row.id)]);
    await read('listing_starter_options', 'WHERE starter_group_id = ANY($1::text[])', [loaded.listing_starter_groups.map(row => row.id)]);
    return graph.finish();
  }
  if (pathname === '/me/supplier-readiness') {
    await readCatalogueGraph(graph, ids, { supplierIds: ids, ratings: false });
    await read('supplier_payment_terms', 'WHERE supplier_id = ANY($1::text[])', [ids]);
    if (['units', 'widthFeet', 'deadline'].some(key => searchParams.has(key))) await readShopWork(graph, ids);
    return graph.finish();
  }
  let id;
  try { id = decodeURIComponent(pathname.split('/')[3] || ''); } catch { return graph.finish(); }
  if (id.includes('\0')) return graph.finish();
  if (pathname === '/me/catalog-items' || OWN_ITEM_READ.test(pathname)) {
    let listed;
    if (pathname === '/me/catalog-items') {
      let params;
      // Route authorization must precede query-validation errors. The unchanged
      // handler will validate again after authenticating/selecting the actor.
      try { params = parseCatalogListQuery({ searchParams }); } catch { return graph.finish(); }
      listed = await listOwnCatalogItems(database, { supplierId: ids[0] || null, ...params });
    }
    await readCatalogueGraph(graph, ids, { itemIds: listed ? listed.items.map(item => item.id) : [id], ratings: false });
    if (pathname.endsWith('/production-time-preview')) await readShopWork(graph, loaded.supplier_profiles.map(row => row.user_id));
    const store = graph.finish();
    if (listed) Object.defineProperty(store, 'listOwnCatalogItems', { value: async () => listed });
    return store;
  }
  const serviceDetail = OWN_SERVICE_READ.test(pathname);
  if (pathname === '/me/supplier-services' || serviceDetail) {
    await read('supplier_services', serviceDetail ? 'WHERE id = $1' : 'WHERE supplier_id = ANY($1::text[])', [serviceDetail ? id : ids]);
    for (const name of ['supplier_service_file_formats', 'supplier_service_price_tiers']) {
      await read(name, 'WHERE supplier_service_id = ANY($1::text[])', [loaded.supplier_services.map(row => row.id)]);
    }
  }
  await read('supplier_profiles', 'WHERE user_id = ANY($1::text[])', [[...ids, ...loaded.supplier_services.map(row => row.supplier_id)]]);
  await read('platform_settings', 'WHERE singleton');
  if (pathname === '/me/supplier-profile') await read('supplier_shop_media', 'WHERE supplier_id = ANY($1::text[])', [ids]);
  if (pathname === '/me/supplier-payment-terms') await read('supplier_payment_terms', 'WHERE supplier_id = ANY($1::text[])', [ids]);
  return graph.finish();
}

const normalizeJsonTimestamps = (rows, keys) => {
  for (const row of rows) for (const key of keys) if (row[key]) row[key] = new Date(row[key]).toISOString();
  return rows;
};

async function readCatalogueSummaryChildren(database, loaded, serviceIds, itemIds, supplierIds) {
  const { rows: [children] } = await database.query(`SELECT
    COALESCE((SELECT json_agg(t) FROM supplier_service_file_formats t WHERE t.supplier_service_id = ANY($1::text[])), '[]'::json) AS supplier_service_file_formats,
    COALESCE((SELECT json_agg(t) FROM supplier_catalog_option_groups t WHERE t.catalog_item_id = ANY($2::text[])), '[]'::json) AS supplier_catalog_option_groups,
    COALESCE((SELECT json_agg(t) FROM supplier_catalog_options t WHERE t.option_group_id IN (SELECT id FROM supplier_catalog_option_groups WHERE catalog_item_id = ANY($2::text[]))), '[]'::json) AS supplier_catalog_options,
    COALESCE((SELECT json_agg(t) FROM supplier_catalog_item_photos t WHERE t.catalog_item_id = ANY($2::text[])), '[]'::json) AS supplier_catalog_item_photos,
    COALESCE((SELECT json_agg(t) FROM supplier_catalog_price_tiers t WHERE t.catalog_item_id = ANY($2::text[])), '[]'::json) AS supplier_catalog_price_tiers,
    COALESCE((SELECT json_agg(t) FROM supplier_catalog_speed_tiers t WHERE t.catalog_item_id = ANY($2::text[])), '[]'::json) AS supplier_catalog_speed_tiers,
    COALESCE((SELECT json_agg(t) FROM supplier_catalog_item_file_formats t WHERE t.catalog_item_id = ANY($2::text[])), '[]'::json) AS supplier_catalog_item_file_formats,
    COALESCE((SELECT json_agg(t) FROM supplier_shop_media t WHERE t.supplier_id = ANY($3::text[])), '[]'::json) AS supplier_shop_media`,
    [serviceIds, itemIds, supplierIds]);
  loaded.supplier_service_file_formats = children.supplier_service_file_formats;
  loaded.supplier_catalog_option_groups = normalizeJsonTimestamps(children.supplier_catalog_option_groups, ['created_at', 'updated_at']);
  loaded.supplier_catalog_options = normalizeJsonTimestamps(children.supplier_catalog_options, ['created_at', 'updated_at']);
  loaded.supplier_catalog_item_photos = normalizeJsonTimestamps(children.supplier_catalog_item_photos, ['created_at']);
  loaded.supplier_catalog_price_tiers = normalizeJsonTimestamps(children.supplier_catalog_price_tiers, ['created_at', 'updated_at']);
  loaded.supplier_catalog_speed_tiers = normalizeJsonTimestamps(children.supplier_catalog_speed_tiers, ['created_at', 'updated_at']);
  loaded.supplier_catalog_item_file_formats = children.supplier_catalog_item_file_formats;
  loaded.supplier_shop_media = normalizeJsonTimestamps(children.supplier_shop_media, ['updated_at']);
}

async function readTaxonomyReference(database, loaded) {
  const { rows: [ref] } = await database.query(`SELECT
    COALESCE((SELECT json_agg(t ORDER BY position, id) FROM taxonomy_categories t), '[]'::json) AS taxonomy_categories,
    COALESCE((SELECT json_agg(t ORDER BY position, code) FROM taxonomy_category_aliases t), '[]'::json) AS taxonomy_category_aliases,
    COALESCE((SELECT json_agg(t ORDER BY position, id) FROM taxonomy_subcategories t), '[]'::json) AS taxonomy_subcategories,
    COALESCE((SELECT json_agg(t ORDER BY position, id) FROM taxonomy_materials t), '[]'::json) AS taxonomy_materials,
    COALESCE((SELECT json_agg(t ORDER BY position, id) FROM taxonomy_finishes t), '[]'::json) AS taxonomy_finishes,
    COALESCE((SELECT json_agg(t ORDER BY code) FROM accepted_file_formats t), '[]'::json) AS accepted_file_formats`, []);
  Object.assign(loaded, ref);
}

/** Only catalogue composites and their eligibility, rating and photo facts.
 * Approved snapshots can retain photos and a service absent from the draft.
 * Keep JS visibility/cursor policy authoritative, including review-only shops.
 */
async function readCatalogueGraph(graph, actorIds, {
  supplierIds = null, listingSupplierIds = supplierIds, itemIds = null, fileId = null, subcategoryCode = null,
  ratings = true, listingOnly = false, recoveryOnly = false, pendingDocumentItems = false, callerUsers, summaryOnly = false, publishedOnly = false,
  includeShopMedia = !listingOnly,
} = {}) {
  const { loaded, read } = graph;
  if (fileId) {
    await read('supplier_catalog_item_photos', 'WHERE file_id = $1', [fileId]);
    await read('supplier_shop_media', 'WHERE file_id = $1', [fileId]);
    // An approved photo may have been removed from the draft photo table.
    await read('supplier_catalog_items', `WHERE id = ANY($1::text[])
      OR approved_snapshot @> $2::jsonb
      OR supplier_id = ANY($3::text[])`, [loaded.supplier_catalog_item_photos.map(row => row.catalog_item_id),
      JSON.stringify({ catalogItemPhotos: [{ fileId }] }), [...(supplierIds || []), ...loaded.supplier_shop_media.map(row => row.supplier_id)]]);
  } else if (subcategoryCode || itemIds) {
    const matches = alias => subcategoryCode
      ? `(${alias}subcategory_code=$1 OR ${alias}approved_snapshot #>> '{item,subcategoryCode}'=$1)`
      : `${alias}id = ANY($1::text[])`;
    const pendingDocuments = pendingDocumentItems ? `OR (
      (subcategory_code='document_printing' OR approved_snapshot #>> '{item,subcategoryCode}'='document_printing')
      AND supplier_id IN (SELECT item.supplier_id FROM supplier_catalog_items item WHERE ${matches('item.')}
        AND NOT EXISTS (SELECT 1 FROM approval_cases approval WHERE approval.user_id=item.supplier_id
          AND approval.kind='supplier' AND approval.status='approved')))` : '';
    await read('supplier_catalog_items', `WHERE ${matches('')} ${pendingDocuments}`, [subcategoryCode || itemIds]);
  } else if (listingSupplierIds) await read('supplier_catalog_items', `WHERE supplier_id = ANY($1::text[])
    ${publishedOnly ? "AND active AND (review_status='approved' OR approved_snapshot IS NOT NULL)" : ''}`, [listingSupplierIds]);
  else await read('supplier_catalog_items', '');
  const suppliers = [...new Set([...(supplierIds || []), ...loaded.supplier_catalog_items.map(row => row.supplier_id),
    ...loaded.supplier_shop_media.map(row => row.supplier_id)])];
  const owners = [...new Set([...actorIds, ...suppliers])];
  const snapshotServices = loaded.supplier_catalog_items.map(row => row.approved_snapshot?.item?.supplierServiceId).filter(Boolean);
  await read('supplier_profiles', 'WHERE user_id = ANY($1::text[])', [suppliers]);
  if (listingOnly) await read('supplier_services', 'WHERE id = ANY($1::text[])',
    [[...new Set([...loaded.supplier_catalog_items.map(row => row.supplier_service_id), ...snapshotServices])]]);
  else await read('supplier_services', 'WHERE supplier_id = ANY($1::text[]) OR id = ANY($2::text[])', [suppliers, snapshotServices]);
  const items = loaded.supplier_catalog_items.map(row => row.id);
  const hasColourPriced = loaded.supplier_catalog_items.some(row => row.priced_by_colour || row.approved_snapshot?.item?.pricedByColour);
  if (summaryOnly && !hasColourPriced && includeShopMedia && !publishedOnly) {
    await readCatalogueSummaryChildren(graph.database, loaded, loaded.supplier_services.map(row => row.id), items, suppliers);
    if (ratings) {
      await read('shop_reviews', 'WHERE supplier_id = ANY($1::text[])', [suppliers]);
      if (loaded.shop_reviews.length) {
        await read('orders', 'WHERE id = ANY($1::text[])', [loaded.shop_reviews.map(row => row.order_id)]);
      }
    }
  } else {
    await read('supplier_service_file_formats', 'WHERE supplier_service_id = ANY($1::text[])', [loaded.supplier_services.map(row => row.id)]);
    for (const name of ['supplier_catalog_option_groups', 'supplier_catalog_item_photos', 'supplier_catalog_price_tiers',
      'supplier_catalog_speed_tiers', 'supplier_catalog_item_file_formats', ...(summaryOnly ? [] : ['supplier_catalog_prep_steps']),
      ...(hasColourPriced ? ['supplier_catalog_colour_sizes', 'supplier_catalog_colour_prices'] : [])]) {
      await read(name, 'WHERE catalog_item_id = ANY($1::text[])', [items]);
    }
    if (loaded.supplier_catalog_option_groups.length) await read('supplier_catalog_options', 'WHERE option_group_id = ANY($1::text[])', [loaded.supplier_catalog_option_groups.map(row => row.id)]);
    if (includeShopMedia && !publishedOnly) await read('supplier_shop_media', 'WHERE supplier_id = ANY($1::text[])', [suppliers]);
    if (ratings) {
      await read('shop_reviews', 'WHERE supplier_id = ANY($1::text[])', [suppliers]);
      if (loaded.shop_reviews.length) await read('orders', 'WHERE id = ANY($1::text[])', [loaded.shop_reviews.map(row => row.order_id)]);
    }
  }
  const photos = loaded.supplier_catalog_items.flatMap(row => row.approved_snapshot?.catalogItemPhotos || []).map(row => row.fileId);
  const people = [...new Set([...owners, ...loaded.shop_reviews.map(row => row.client_id)])];
  if (callerUsers) {
    // The caller was mapped by Clerk subject in this snapshot. Fetch the other
    // people once, then resolve the membership and approval facts as one set.
    const others = people.filter(id => !actorIds.includes(id));
    if (others.length) {
      await read('users', 'WHERE id = ANY($1::text[])', [others]);
      loaded.users = [...callerUsers, ...loaded.users];
    }
    await readIdentityPolicy(graph, people, { recoveryOnly });
  } else await readIdentity(graph, people, { recoveryOnly });
  const pendingSuppliers=loaded.approval_cases.filter(row=>row.kind==='supplier'&&row.status==='pending'&&suppliers.includes(row.user_id)).map(row=>row.user_id);
  if(pendingSuppliers.length)await read('supplier_payout_accounts', 'WHERE supplier_id = ANY($1::text[])', [pendingSuppliers]);
  await read('files', 'WHERE file_id = ANY($1::text[])', [[...photos, ...loaded.supplier_catalog_item_photos.map(row => row.file_id),
    ...loaded.supplier_shop_media.map(row => row.file_id), ...loaded.supplier_payout_accounts.map(row => row.qr_file_id), ...(fileId ? [fileId] : [])]]);
  await readTaxonomyReference(graph.database, loaded);
  if (!loaded.platform_settings.length) await read('platform_settings', 'WHERE singleton');
  await read('file_references', 'WHERE file_id = ANY($1::text[])', [loaded.files.map(row => row.file_id)]);
}

/** Shops whose night queue the rider map loads: an Express listing as Express
 * reads see it, so a switched-off Add products table loads no queue. */
export function riderExpressOwners(rows, settings) {
  return new Set(rows.filter(row => expressFlag(settings, { express: row.express, templateData: row.template_data }))
    .map(row => row.supplier_id));
}

// Page by a persistent random key so even an empty window can advance without
// disclosing an excluded supplier's ID. Hydrate at most one window per request.
export async function readRiderPickupPage(database, rider, cursor, at) {
  const pageSize = 20;
  return database.snapshot(async () => {
    const { rows } = await database.query(`SELECT p.rider_map_key,
        CASE WHEN u.account_status='active' AND u.review_data=$2
          AND EXISTS (SELECT 1 FROM approval_cases a WHERE a.user_id=p.user_id AND a.kind='supplier' AND a.status='approved')
          AND EXISTS (SELECT 1 FROM supplier_catalog_items i WHERE i.supplier_id=p.user_id AND i.active
            AND (i.review_status='approved' OR i.approved_snapshot IS NOT NULL))
        THEN p.user_id END AS supplier_id
      FROM (
        SELECT rider_map_key, user_id FROM supplier_profiles
        WHERE home_printer IS NULL AND visible_to_riders AND NOT is_closed
          AND rider_map_key > $1::uuid
        ORDER BY rider_map_key LIMIT $3
      ) p JOIN users u ON u.id=p.user_id ORDER BY p.rider_map_key`,
      [cursor ?? '00000000-0000-0000-0000-000000000000', rider.reviewData === true, pageSize + 1]);
    const batch = rows.slice(0, pageSize);
    const nextCursor = rows.length > pageSize ? batch.at(-1).rider_map_key : null;
    const ids = batch.map(row => row.supplier_id).filter(Boolean);
    if (!ids.length) return { shops: [], nextCursor };
    const graph = readGraph(database);
    // An Express listing can depend on document capabilities declared on a sibling service.
    await readCatalogueGraph(graph, [], { supplierIds: ids, ratings: false, publishedOnly: true });
    const expressOwners = riderExpressOwners(graph.loaded.supplier_catalog_items, graph.loaded.platform_settings[0]?.settings);
    const nightShops = graph.loaded.supplier_profiles
      .filter(profile => profile.express_enabled && expressOwners.has(profile.user_id) && nightWindow(profile, at))
      .map(profile => profile.user_id);
    if (nightShops.length) await readExpressQueue(database, graph, nightShops);
    const visible = shopMapCatalogView(reviewCatalogView(graph.finish(), rider), rider);
    const pins = new Map(riderPickupShops(visible, at).map(shop => [shop.supplierId, shop]));
    return { shops: ids.map(id => pins.get(id)).filter(Boolean), nextCursor };
  });
}

async function readCatalogueRoute(database, graph, ids, pathname, searchParams) {
  const callerUsers = graph.loaded.users;
  const identityOnly = async () => {
    await readIdentityPolicy(graph, ids);
    return graph.finish();
  };
  if (pathname === '/accepted-file-formats') {
    await graph.read('accepted_file_formats', '');
    return identityOnly();
  }
  const path = pathname.replace(/^\/ops/, '');
  const parts = path.split('/');
  let id = null;
  try { id = parts[3] ? decodeURIComponent(parts[3]) : null; } catch { return identityOnly(); }
  if (id?.includes('\0')) return identityOnly();
  const summaryOnly = path === '/catalog/shops' && searchParams.get('includeBoards') !== 'true';
  if (pathname === '/catalog/shops' && searchParams.get('view') === 'rider-map') {
    // The authenticated handler reads the requested page after role selection.
    return identityOnly();
  }
  const category = pathname === '/catalog/shops' && searchParams.get('categoryCode')?.trim();
  if (category && !category.includes('\0')) {
    // Keep every shop's identity and home-privacy facts. Only hydrate listing
    // children for shops that could appear in this category, including aliases.
    // The public projection still enforces active taxonomy and review policy.
    const { rows } = await database.query(`WITH requested(code) AS (
      SELECT $1::text UNION SELECT category_code FROM taxonomy_category_aliases WHERE code=$1
    ), matching AS (
      SELECT DISTINCT supplier_id FROM supplier_services WHERE state='live' AND category_code IN (
        SELECT code FROM requested UNION SELECT a.code FROM taxonomy_category_aliases a JOIN requested r ON r.code=a.category_code)
    ) SELECT owners.supplier_id, m.supplier_id IS NOT NULL AS candidate
      FROM (SELECT DISTINCT supplier_id FROM supplier_catalog_items) owners LEFT JOIN matching m USING(supplier_id)`, [category]);
    await readCatalogueGraph(graph, ids, { callerUsers, summaryOnly, supplierIds: rows.map(row => row.supplier_id),
      listingSupplierIds: rows.filter(row => row.candidate).map(row => row.supplier_id) });
    return graph.finish();
  }
  await readCatalogueGraph(graph, ids, {
    callerUsers, summaryOnly: summaryOnly || parts[2] === 'media',
    ratings: parts[2] !== 'media',
    supplierIds: pathname === '/me/catalog-preview' ? ids : parts[2] === 'shops' && id ? [id] : null,
    itemIds: parts[2] === 'items' ? [id] : null,
    fileId: parts[2] === 'media' ? id : null,
  });
  return graph.finish();
}

const CART_READ = /^\/me\/carts\/[^/]+(?:\/(?:quote|voucher|groups\/[^/]+\/listings))?$/;
function isCartReadPath(pathname) {
  return CART_READ.test(pathname) || ['/me/preferences', '/me/addresses'].includes(pathname);
}

const unfinishedOrder = "state NOT IN ('picked_up','out_for_delivery','delivered','issue_window_open','completed','cancelled','payout_released')";

/** Keep cancelled assignments on current parents for queue de-duplication.
 * Calendars use historical lines only to classify their quality incidents.
 * Other cart/checkout consumers retain their complete supplier work context.
 */
async function readShopWork(graph, supplierIds, { calendarAt } = {}) {
  const { loaded, read } = graph;
  const ratingOrders = loaded.orders.map(row => row.id);
  if (calendarAt) {
    // The handler evaluates the rolling window after this snapshot. Keep its
    // lower boundary inclusive and let the original policy check the end.
    const since = new Date(Date.parse(calendarAt) - 30 * 86400000).toISOString();
    await read('production_lapses', 'WHERE supplier_id=ANY($1::text[]) AND deadline_at >= $2', [supplierIds, since]);
    // A finish supersedes a legacy lapse, and a no-fault decision exempts
    // either one regardless of the decision's own date.
    await read('supplier_performance_events', `WHERE supplier_id=ANY($1::text[])
      AND kind IN ('late_finish','on_time_finish','no_fault') AND (order_id=ANY($2::text[])
        OR order_id IN (SELECT order_id FROM supplier_performance_events
          WHERE supplier_id=ANY($1::text[]) AND kind='late_finish' AND occurred_at >= $3))`,
    [supplierIds, loaded.production_lapses.map(row => row.order_id), since]);
  } else {
    await read('production_lapses', 'WHERE supplier_id = ANY($1::text[])', [supplierIds]);
    await read('supplier_performance_events', 'WHERE supplier_id = ANY($1::text[])', [supplierIds]);
  }
  const incidents = [...new Set([...loaded.production_lapses, ...loaded.supplier_performance_events].map(row => row.order_id))];
  const currentJobs = calendarAt ? ` AND order_id IN (SELECT id FROM orders WHERE ${unfinishedOrder})` : '';
  await read('order_jobs', 'WHERE supplier_id = ANY($1::text[])' + currentJobs, [supplierIds]);
  await read('orders', `WHERE (supplier_id = ANY($1::text[]) ${calendarAt ? 'AND ' + unfinishedOrder : ''}) OR id = ANY($2::text[])`,
    [supplierIds, [...ratingOrders, ...loaded.order_jobs.map(row => row.order_id), ...incidents]]);
  await read('order_line_items', 'WHERE order_id = ANY($1::text[])', [calendarAt ? incidents : loaded.orders.map(row => row.id)]);
}

// The former full-store response masked a saved point coinciding with a
// current or historical residential pickup. Bring only matching pins into
// the existing HTTP privacy projection, including legacy unsnapshotted jobs.
async function readAddressHomePins({ read, loaded }) {
  const addresses = loaded.client_saved_addresses;
  const lat = addresses.map(row => row.lat), lng = addresses.map(row => row.lng);
  const pins = addresses.map(row => JSON.stringify([{ pin: { lat: row.lat, lng: row.lng } }]));
  // Probe the pickup and snapshot indexes separately, then fetch just the
  // matched IDs through the active-orders view. Combining these predicates
  // with OR makes the planner scan even unrelated, completed orders.
  await read('orders', `WHERE id=ANY(ARRAY(
    SELECT o.id FROM unnest($1::float8[], $2::float8[]) AS p(lat,lng)
      JOIN orders o ON o.pickup_lat=p.lat AND o.pickup_lng=p.lng
      JOIN supplier_profiles h ON h.user_id=o.supplier_id AND h.home_printer IS NOT NULL
    UNION
    SELECT o.id FROM unnest($3::jsonb[]) AS p(pin)
      JOIN orders o ON o.data ?| ARRAY['homePrinter','homePrinterHistory'] AND
        (COALESCE(o.data->'homePrinterHistory','[]'::jsonb) || COALESCE(o.data->'homePrinter','[]'::jsonb)) @> p.pin
  ))`,
  [lat, lng, pins], { select: ['id', 'supplier_id', 'position', 'pickup_lat', 'pickup_lng', 'pickup_label',
    "jsonb_strip_nulls(jsonb_build_object('homePrinter', data->'homePrinter', 'homePrinterHistory', data->'homePrinterHistory')) AS data"] });
  await read('supplier_profiles', `WHERE home_printer IS NOT NULL AND (
    (shop_lat, shop_lng) IN (SELECT * FROM unnest($1::float8[], $2::float8[])) OR user_id=ANY($3::text[]))`,
  [lat, lng, loaded.orders.map(row => row.supplier_id)]);
}

async function readCartGraph(graph, actorIds, pathname, { linkedOwner = false } = {}) {
  const { loaded, read } = graph;
  if (pathname === '/me/preferences') await read('client_match_preferences', 'WHERE client_id = ANY($1::text[])', [actorIds]);
  else if (pathname === '/me/addresses') {
    await read('client_saved_addresses', 'WHERE client_id = ANY($1::text[]) AND deleted_at IS NULL', [actorIds]);
    if (linkedOwner && loaded.client_saved_addresses.length) await readAddressHomePins(graph);
  } else {
    let cartId;
    try { cartId = pathname.endsWith('/voucher') ? pathname.split('/')[3] : decodeURIComponent(pathname.split('/')[3]); }
    catch { return graph.finish(); }
    if (cartId.includes('\0')) return graph.finish();
    // Retain the foreign parent to preserve ownCart's 403 rather than 404.
    await read('client_carts', 'WHERE id = $1', [cartId]);
    const cart = loaded.client_carts[0];
    if (!cart || !actorIds.includes(cart.client_id)) return graph.finish();
    await read('client_cart_lines', 'WHERE cart_id = $1', [cartId]);
    const suppliers = [...new Set(loaded.client_cart_lines.map(row => row.supplier_id))];
    await readCatalogueGraph(graph, actorIds, { supplierIds: suppliers });
    await readShopWork(graph, suppliers);
    await read('client_match_selections', "WHERE client_id = $1 AND selection->>'cartId' = $2", [cart.client_id, cartId]);
    // A batch line is priced from its own sample draft's held rules; other carts skip the read.
    const sampleDraftIds = loaded.client_cart_lines.map(row => row.sample_batch_draft_id).filter(Boolean);
    if (sampleDraftIds.length) await read('sample_batch_drafts', 'WHERE id = ANY($1::text[]) AND client_id = $2', [sampleDraftIds, cart.client_id]);
    await read('organization_accounts', 'WHERE user_id = $1', [cart.client_id]);
    await read('vouchers', 'WHERE client_id = $1', [cart.client_id]);
    await read('voucher_campaigns', 'WHERE id = ANY($1::text[])', [loaded.vouchers.map(row => row.campaign_id)]);
    await read('voucher_reservations', 'WHERE voucher_id = ANY($1::text[])', [loaded.vouchers.map(row => row.id)]);
    await read('voucher_cart_choices', 'WHERE id = $1', [cartId]);
    await readMemberPerkContext(graph, cart.client_id);
    await read('order_basket_groups', 'WHERE basket_id IN (SELECT basket_id FROM order_basket_groups WHERE order_id = $1)', [cart.checked_out_order_id]);
    await read('order_baskets', 'WHERE id = ANY($1::text[])', [loaded.order_basket_groups.map(row => row.basket_id)]);
    // Preserve catalogue files and references while adding every artwork/preview
    // used by guidance, layout and colour checks. Snapshots may carry old photos.
    const fileIds = new Set(loaded.files.map(row => row.file_id));
    for (const line of graph.finish().cartLines) {
      for (const fileId of artworkFileIdsFor(line)) fileIds.add(fileId);
      if (line.mockupFileId) fileIds.add(line.mockupFileId);
    }
    await read('files', 'WHERE file_id = ANY($1::text[])', [[...fileIds]]);
    await read('file_references', 'WHERE file_id = ANY($1::text[])', [[...fileIds]]);
  }
  return graph.finish();
}

const sqlReadText = value => value && !value.includes('\0') ? value : null;
const MATCH_READ_PATHS = new Set(['/me/deadline-days', '/me/print-layout-check']);
async function readMatchGraph(graph, actorIds, pathname, params, { linkedOwner, at }) {
  const { loaded, read } = graph;
  if (pathname === '/me/deadline-days') {
    const code = sqlReadText(params.get('subcategoryCode')?.trim());
    if (!code) {
      // Validation owns missing/empty input. A NUL cannot match a PostgreSQL
      // category but still returns the calendar with its configured closures.
      await read('platform_settings', 'WHERE singleton');
      return graph.finish();
    }
    // A pending shop can qualify through a separate document-printing listing.
    await readCatalogueGraph(graph, actorIds, { subcategoryCode: code, pendingDocumentItems: linkedOwner });
    await readShopWork(graph, loaded.supplier_profiles.map(row => row.user_id), { calendarAt: at });
  } else {
    await readCatalogueGraph(graph, actorIds, { itemIds: [sqlReadText(params.get('catalogItemId')?.trim())] });
    const fileIds = [...new Set([...loaded.files.map(row => row.file_id), ...params.getAll('fileIds')
      .flatMap(value => value.split(',')).map(value => sqlReadText(value.trim())).filter(Boolean)])];
    await read('files', 'WHERE file_id = ANY($1::text[])', [fileIds]);
    await read('file_references', 'WHERE file_id = ANY($1::text[])', [fileIds]);
  }
  return graph.finish();
}

const FILE_READ = /^\/files\/[^/]+(?:\/(?:download-url|content))?$/;
export function isFilePreviewReadPath(method, pathname) {
  return method === 'GET' && /^\/files\/[^/]+\/preview-url$/.test(pathname)
    || method === 'POST' && /^\/files\/[^/]+\/(preview|preview-failure)$/.test(pathname);
}

// Match Boolean(jsonValue) for the retained JSONB flags, including legacy false,
// zero and empty-string values. The route remains responsible for authorization.
const jsonTruthy = field => `(data->'${field}' IS NOT NULL AND data->'${field}' NOT IN ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '\"\"'::jsonb))`;
async function readSavedFilesGraph(database, graph, ids, searchParams) {
  const offset = Number(searchParams.get('offset') || 0);
  if (!Number.isSafeInteger(offset) || offset < 0 || !ids.length) return graph.finish();
  await graph.read('platform_settings', 'WHERE singleton');
  const saved = jsonTruthy('savedAt');
  const ownArtwork = "owner_id = $1 AND purpose IN ('artwork', 'mockup')";
  const usedBytes = await savedUploadBytes(database, ids[0]);
  await graph.read('files', `WHERE ${ownArtwork} AND state = 'ready' AND ${saved}
    ORDER BY (data->>'savedAt') COLLATE "en-x-icu" DESC, file_id COLLATE "en-x-icu" ASC LIMIT 51 OFFSET $2`, [ids[0], offset]);
  const hasMore = graph.loaded.files.length > 50;
  graph.loaded.files = graph.loaded.files.slice(0, 50);
  const store = graph.finish();
  store.savedFilesPage = { ownerId: ids[0], offset, nextOffset: hasMore ? offset + 50 : null, usedBytes };
  return store;
}

async function readLogoPartner(graph, ownerIds) {
  for (const table of ['organization_accounts', 'organization_partners']) {
    await graph.read(table, 'WHERE user_id = ANY($1::text[])', [ownerIds]);
  }
}

/** Authorize one ready file using the unchanged purpose/reference policies.
 * Chat references snapshot their orderId separately from their message id.
 * Load all references, including legacy line scope and refund ownership.
 */
async function readFileGraph(graph, actorIds, pathname, { fileLoaded = false } = {}) {
  const { loaded, read } = graph;
  const fileId = pathname.split('/')[2];
  if (!fileLoaded) await read('files', 'WHERE file_id = $1', [fileId]);
  await read('file_references', 'WHERE file_id = $1', [fileId]);
  const files = loaded.files, references = loaded.file_references;
  if (pathname.split('/').length === 3 && files.some(f => f.purpose === 'artwork')) await read('platform_settings', 'WHERE singleton');
  const referenceIds = references.map(row => row.reference_id);
  const catalogIds = references.filter(row => row.reference_type === 'supplier_catalog_item').map(row => row.reference_id);
  const shopIds = references.filter(row => row.reference_type === 'supplier_shop_media').map(row => row.reference_id);
  if (catalogIds.length || shopIds.length) {
    await read('supplier_catalog_items', 'WHERE id = ANY($1::text[])', [catalogIds]);
    await readCatalogueGraph(graph, actorIds, { fileId, supplierIds: [...shopIds, ...loaded.supplier_catalog_items.map(row => row.supplier_id)] });
  }
  const ratingOrders = loaded.orders.map(row => row.id);
  await read('orders', 'WHERE id = ANY($1::text[])', [[...referenceIds, ...ratingOrders, ...references.map(row => row.data?.orderId).filter(Boolean)]]);
  const artworkResolver = pathname.endsWith('/download-url')
    || isFilePreviewReadPath('GET', pathname) || isFilePreviewReadPath('POST', pathname);
  if (artworkResolver && files.some(file => file.purpose === 'artwork')
    && loaded.orders.some(order => order.data?.orderType === 'express')) await read('platform_settings', 'WHERE singleton');
  const orderIds = loaded.orders.map(row => row.id);
  for (const name of ['order_jobs', 'order_line_items', 'delivery_reminders']) await read(name, 'WHERE order_id = ANY($1::text[])', [orderIds]);
  await read('refund_requests', 'WHERE id = ANY($1::text[])', [referenceIds]);
  // A supplier_service reference has its own live/owner policy, independent of
  // the catalogue item's public eligibility.
  await read('supplier_services', 'WHERE id = ANY($1::text[])', [[...referenceIds, ...loaded.supplier_services.map(row => row.id)]]);
  await read('approval_cases', 'WHERE id = ANY($1::text[])', [referenceIds]);
  const userIds = new Set([...actorIds, ...loaded.users.map(row => row.id), ...files.map(row => row.owner_id),
    ...loaded.approval_cases.map(row => row.user_id),
    ...references.filter(row => row.reference_type === 'user').map(row => row.reference_id)]);
  // Review-only views filter child owners as well as the parent review mark.
  const userFields = ['userId', 'clientId', 'supplierId', 'riderId', 'ownerId', 'partyUserId', 'createdBy', 'originalSupplierId'];
  for (const rows of Object.values(graph.finish())) if (Array.isArray(rows)) for (const row of rows) {
    for (const field of userFields) if (row[field]) userIds.add(row[field]);
  }
  for (const row of references) for (const field of userFields) if (row.data?.[field]) userIds.add(row.data[field]);
  await readIdentity(graph, [...userIds].filter(Boolean));
  const logo = files.find(row => row.file_id === fileId && row.purpose === 'organization_logo');
  if (logo) await readLogoPartner(graph, [logo.owner_id]);
  // Retain supporting photos: a shop-media reference is public only when the
  // shop still has a complete listing with a ready sample photo.
  loaded.files = [...files, ...loaded.files.filter(row => row.file_id !== fileId)];
  loaded.file_references = [...references, ...loaded.file_references.filter(row => row.file_id !== fileId)];
  return graph.finish();
}

const CLIENT_HOME_READS = new Set(['/me', '/me/home-summary', '/me/promotions/home', '/featured-prints', '/me/express-guide']);
export const isClientHomeReadPath = pathname => CLIENT_HOME_READS.has(pathname);
const HOT_READ_PATHS = new Set([...CLIENT_HOME_READS, '/ops/supplier-onboarding/waiting-shops', '/orders', '/jobs', '/settings', '/taxonomy', '/zones', '/catalog', '/ops/product-type-requests', '/ops/product-setup-requests', '/ops/early-access', '/ops/catalog-reviews', '/ops/shop-failures', '/ops/colour-price-checks', '/auth/me/ops', '/auth/me/admin', '/auth/me/supplier', '/auth/me/rider', '/me/rider/payout-account', '/auth/me/client', '/auth/me', '/me/memberships', '/me/legal/pending', '/me/surveys', '/support-chat/me', '/api/support-chat/me', '/season-windows', '/devices']);
const OPS_QUEUE_READ = /^\/(claims|issues)(?:\/[^/]+)?$|^\/escalations$/;
const USER_READ = /^\/users(?:\/[^/]+(?:\/(?:verification-documents|payout-account))?)?$/;
const AUDIT_READ = /^\/audit$|^\/orders\/[^/]+\/audit$/;
const STAFF_ITEM_READ = /^\/ops\/catalog-items\/[^/]+$/;
const OWNER_READS = new Set(['/me/addresses', '/me/deadline-days', '/me/legal/pending', '/support-chat/me', '/api/support-chat/me']);
export const isOwnerOrShopRead = pathname => OWNER_READS.has(pathname) || /^\/catalog\/shops(?:\/[^/]+)?$/.test(pathname);
const ORDER_DETAIL_READ = /^\/orders\/[^/]+$/;
// These routes consume the personal client context even if that person also
// belongs to a shop. Other roles and bound devices still resolve their shop.
export const isPersonalClientReadPath = pathname => ORDER_DETAIL_READ.test(pathname)
  || OWNER_READS.has(pathname)
  || ['/orders', '/taxonomy', '/catalog', '/me/files'].includes(pathname)
  || /^\/catalog\/(?:shops(?:\/[^/]+)?|items\/[^/]+)$/.test(pathname)
  || /^\/files\/[^/]+(?:\/preview-url)?$/.test(pathname)
  || /^\/orders\/[^/]+\/(?:acknowledgement-receipt|refund-requests|survey)$/.test(pathname);
// Exact GET surfaces only; action/preview paths are excluded. The call list has
// its own lock-free reader (loadOrderCallsReadStore); call actions stay locked.
const ORDER_SUBRESOURCE_READ = /^\/orders\/([^/]+)\/(refund-requests|survey|reschedule-request|change-requests(?:\/[^/]+)?|delivery-pin|approval-proof(?:\/download)?|share|client-shop-chat|pickup-chat|delivery-chat|physical-invoice|acknowledgement-receipt(?:\/download)?|handover)$/;
export const isOrderSubresourceReadPath = pathname => ORDER_SUBRESOURCE_READ.test(pathname);
// The shop app's Home polls. Their targeted graph is readShopHomeGraph.
export const SHOP_HOME_READ_PATHS = new Set(['/me/shop-status', '/me/home-printer', '/me/shop-chats', '/me/clients-waiting']);
const TEAM_READ_PATHS = new Set(['/me/shop-memberships', '/me/shop-team', '/me/shop-team/stats', '/me/shop-team/settings', '/me/shop-team/working', '/me/shop-team/invites', '/me/shop-team/members']);
const paperPricePath = /^\/(?:me|ops\/shops\/([^/]+))\/paper-prices$/;
export const isTeamReadPath = pathname => paperPricePath.test(pathname) || TEAM_READ_PATHS.has(pathname) || /^\/ops\/shops\/[^/]+\/team$/.test(pathname);
const TRACKER_NAMED_STATES = new Set(['supplier_accepted', 'payment_authorized', 'awaiting_initial_payment', 'initial_payment_review', 'production', 'supplier_self_qc', 'ready_for_dispatch', 'awaiting_collection']);
const BASKET_READ = /^\/baskets(?:\/[^/]+(?:\/invoice)?)?$/;
const QUOTE_READ = /^\/(me|ops)\/quote-requests(?:\/([^/]+))?$/;
/** On a scoped `/dispatch/offers` store: the caller's live offers its policy withheld (request log only). */
export const DISPATCH_OFFERS_WITHHELD = Symbol('dispatchOffersWithheld');
export const isDispatchLocationRead = pathname => /^\/dispatch\/[^/]+\/location$/.test(pathname);
export function isHotReadPath(pathname) { return isDispatchLocationRead(pathname) || isPlainCallerReadPath(pathname) || EXPRESS_SHOP_ARTWORK_ROUTE.test(pathname) || ORDER_SUBRESOURCE_READ.test(pathname) || isTeamReadPath(pathname) || BASKET_READ.test(pathname) || isStaffDeskRead(pathname) || pathname === '/dispatch/offers' || OPS_QUEUE_READ.test(pathname) || USER_READ.test(pathname) || AUDIT_READ.test(pathname) || STAFF_ITEM_READ.test(pathname) || pathname === '/me/files' || HOT_READ_PATHS.has(pathname) || ORDER_DETAIL_READ.test(pathname) || isCatalogReadPath(pathname) || isOwnCatalogReadPath(pathname) || isCartReadPath(pathname) || MATCH_READ_PATHS.has(pathname) || FILE_READ.test(pathname) || isFilePreviewReadPath('GET', pathname) || QUOTE_READ.test(pathname) || isShopMapVisibilityPath(pathname) || SHOP_HOME_READ_PATHS.has(pathname); }

/** Queue SQL narrows candidates only; the existing role/review views and
 * handlers remain authoritative for visibility, ordering and errors.
 */
async function readOperationsQueue(graph, ids, pathname, params, role) {
  const { loaded, read } = graph;
  const identity = graph.finish(), raw = identity.users[0];
  if (!raw || (role && !hasRole(identity, raw.id, role))) return identity;
  const actor = selectActorRole(identity, raw, role || raw.role, { restrictMemberships: Boolean(role) });
  const staff = ['ops_admin', 'super_admin'].some(role => identityHasMembership(actor, role));
  const table = pathname.split('/')[1], detail = pathname.split('/')[2];
  if (table !== 'issues' && !staff) return identity;
  if (table === 'issues' && !detail && !staff && !['client', 'supplier'].includes(actor.role)) return identity;
  const values = [], clauses = [];
  const add = (column, value) => { values.push(sqlReadText(value)); clauses.push(`${column} = $${values.length}`); };
  if (detail) add('id', detail);
  else {
    for (const key of ['orderId', 'status']) if (params.get(key)) add(key === 'orderId' ? 'order_id' : key, params.get(key));
    if (table === 'issues' && actor.role === 'client') add('client_id', raw.id);
    if (table === 'issues' && actor.role === 'supplier') {
      values.push(raw.id);
      clauses.push(`order_id IN (SELECT id FROM orders WHERE supplier_id = $${values.length})`);
    }
    if (staff && !isTestOperationsUser(identity, raw.id) && params.get('includeReviewData') !== '1') {
      clauses.push('order_id IN (SELECT id FROM orders WHERE NOT review_data)');
    }
  }
  if (isTestOperationsUser(identity, raw.id)) clauses.push('order_id IN (SELECT id FROM orders WHERE review_data)');
  if (!detail && ['claims', 'escalations', 'issues'].includes(table) && staffPageRequested(params) && isTestOperationsUser(identity, raw.id)) {
    // The review view checks every party/creator reference on these incident
    // rows. Apply that gate before LIMIT so hidden rows cannot consume a page.
    values.push(raw.id);
    const actor = `$${values.length}`;
    const fields = ['userId','clientId','supplierId','riderId','ownerId','staffId','partyUserId','originalSupplierId','redeemedBy','createdBy']
      .filter(field => table !== 'escalations' || field !== 'riderId').map(field => `'${field}'`).join(',');
    clauses.push(`NOT EXISTS (SELECT 1 FROM jsonb_each(${table}.data) ref
      WHERE ref.key IN (${fields})
        AND ref.value NOT IN ('null'::jsonb,'false'::jsonb,'0'::jsonb,'""'::jsonb)
        AND ref.value <> to_jsonb(${actor}::text)
        AND NOT EXISTS (SELECT 1 FROM users u WHERE u.review_data AND u.id=ref.value#>>'{}'))`);
    if (table === 'escalations') clauses.push(`(rider_id IS NULL OR rider_id=${actor} OR rider_id IN (SELECT id FROM users WHERE review_data))`);
  }
  if (!detail && ['claims', 'escalations', 'issues'].includes(table)) await readStaffPage(graph, pathname, params, clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', values);
  else await read(table, clauses.length ? `WHERE ${clauses.join(' AND ')}` : '', values);
  if (table === 'issues') await read('claims', 'WHERE id = ANY($1::text[])', [loaded.issues.map(row => row.claim_id).filter(Boolean)]);
  const rows = [...loaded[table], ...loaded.claims];
  await read('orders', 'WHERE id = ANY($1::text[])', [[...new Set(rows.flatMap(row => [row.order_id, ...(row.data?.orderIds || [])]))]]);
  // Only test-operations views inspect party/creator marks on child rows.
  if (isTestOperationsUser(identity, raw.id)) {
    const userFields = ['userId', 'clientId', 'supplierId', 'riderId', 'ownerId', 'staffId', 'partyUserId', 'originalSupplierId', 'redeemedBy', 'createdBy'];
    const users = new Set(ids);
    for (const key of [table, 'claims', 'orders']) for (const row of graph.finish()[key]) {
      for (const field of userFields) if (row[field]) users.add(row[field]);
    }
    await readIdentity(graph, [...users]);
  }
  return graph.finish();
}

/** Legacy directory responses remain complete. Opt-in pages select users
 * before hydrating their role profiles and exact detail's private files.
 */
async function readUserDirectory(database, graph, ids, pathname, params, role) {
  const { loaded, read } = graph;
  const identity = graph.finish(), raw = identity.users[0];
  if (!raw || (role && !hasRole(identity, raw.id, role))) return identity;
  const actor = selectActorRole(identity, raw, role || raw.role, { restrictMemberships: Boolean(role) });
  const staff = ['ops_admin', 'super_admin'].some(role => identityHasMembership(actor, role));
  const reviewOnly = isTestOperationsUser(identity, raw.id);
  const target = pathname.split('/')[2];
  if (!staff && (!target || !/\/(verification-documents|payout-account)$/.test(pathname))) return identity;
  const directoryRole = params.get('role');
  if (target) await read('users', 'WHERE id = ANY($1::text[])', [[...ids, target]]);
  else if (staffPageRequested(params)) {
    const tester = params.get('foundingTester');
    // The published directory filter projects the selected role, or users.role
    // when no role filter is present. An award alone supplies the label.
    const testerSql = tester == null ? '' : ` AND ${directoryRole ? (directoryRole === 'client' ? 'TRUE' : 'FALSE') : "role='client'"}
      AND (EXISTS (SELECT 1 FROM founding_testers f WHERE f.client_id=users.id AND f.awarded_at IS NOT NULL)) = $2`;
    const values = tester == null ? [sqlReadText(directoryRole || null)] : [sqlReadText(directoryRole || null), tester === 'true'];
    if (reviewOnly) values.push(raw.id);
    await readStaffPage(graph, pathname, params, `WHERE ${directoryRole ? 'id IN (SELECT user_id FROM user_role_memberships WHERE role=$1)' : '$1::text IS NULL'}
      ${reviewOnly ? `AND (review_data OR id=$${values.length})` : ''}${testerSql}`, values);
    // Keep the actor available for authenticateRequest without adding it to
    // the selected directory page. staffPageBody uses only the selected IDs.
    if (directoryRole === 'rider') {
      // Status counts describe the entire filtered sign-up list.
      await read('users', `WHERE id = ANY($1::text[]) OR (
        id IN (SELECT user_id FROM user_role_memberships WHERE role='rider')
        ${reviewOnly ? 'AND review_data' : ''})`, [ids]);
    } else {
      const pageUsers = loaded.users;
      await read('users', 'WHERE id = ANY($1::text[])', [[...ids, ...pageUsers.map(row => row.id)]]);
    }
  }
  else await read('users', `WHERE (id = ANY($1::text[]) OR ${directoryRole ? 'id IN (SELECT user_id FROM user_role_memberships WHERE role = $2)' : 'TRUE'})
    ${reviewOnly ? 'AND (review_data OR id = ANY($1::text[]))' : ''}`, directoryRole ? [ids, sqlReadText(directoryRole)] : [ids]);
  const users = loaded.users.map(row => row.id);
  await readIdentity(graph, users);
  if (!target) {
    // Only the approval note needs an event read. Rejections and suspensions
    // carry their own reasons, and primary roles have legacy verification fields.
    if (directoryRole === 'supplier' || directoryRole === 'rider') {
      const secondary = new Set(loaded.users.filter(u => u.role !== directoryRole).map(u => u.id));
      const cases = loaded.approval_cases.filter(c => c.kind === directoryRole && secondary.has(c.user_id)
        && c.status === 'approved' && c.decided_at).map(c => c.id);
      if (cases.length) await read('approval_case_events', `WHERE approval_case_id = ANY($1::text[])
        AND actor_kind = 'approver' AND to_status = 'approved' AND reason IS NOT NULL
        AND EXISTS (SELECT 1 FROM approval_cases c WHERE c.id = approval_case_id
          AND c.decided_at = approval_case_events.created_at AND c.decided_by = actor_user_id)`, [cases]);
    }
    if (directoryRole === 'supplier') await read('supplier_profiles', 'WHERE user_id = ANY($1::text[])', [users]);
    if (directoryRole === 'rider') {
      const riderIds = loaded.user_role_memberships.filter(row => row.role === 'rider').map(row => row.user_id);
      await readRiderStarterContext(database, graph, riderIds);
    }
    await read('founding_testers', 'WHERE client_id = ANY($1::text[])', [users]);
  } else if (pathname.endsWith('/payout-account')) {
    await read('supplier_profiles', 'WHERE user_id = $1', [target]);
    await read('supplier_payout_accounts', 'WHERE supplier_id = $1', [target]);
    await read('files', 'WHERE file_id = ANY($1::text[])', [loaded.supplier_payout_accounts.map(row => row.qr_file_id)]);
  } else {
    const record = graph.finish().users.find(row => row.id === target);
    if (record?.role === 'supplier') {
      await read('files', 'WHERE file_id = ANY($1::text[])', [record.verificationDocumentFileIds || []]);
      await read('file_references', 'WHERE file_id = ANY($1::text[])', [loaded.files.map(row => row.file_id)]);
    }
    if (record?.role === 'client' && !pathname.endsWith('/verification-documents')) {
      await readClientHomeGraph(graph, [target]);
      if (reviewOnly) {
        // Mission progress uses approved issue decisions, whose review view
        // also depends on the linked claim and each row's party marks.
        await read('claims', 'WHERE id = ANY($1::text[])', [loaded.issues.map(row => row.claim_id).filter(Boolean)]);
        await read('orders', 'WHERE id = ANY($1::text[])', [[...new Set([...loaded.orders.map(row => row.id), ...loaded.claims.map(row => row.order_id)])]]);
        const userFields = ['userId', 'clientId', 'supplierId', 'riderId', 'ownerId', 'staffId', 'partyUserId', 'originalSupplierId', 'redeemedBy', 'createdBy'];
        const relatedUsers = new Set(users);
        for (const rows of Object.values(graph.finish())) if (Array.isArray(rows)) for (const row of rows) {
          for (const field of userFields) if (row[field]) relatedUsers.add(row[field]);
        }
        await readIdentity(graph, [...relatedUsers]);
      }
    }
  }
  return graph.finish();
}

/** Probe bounded candidate graphs using the existing policy. This also handles
 * rider holds and legacy multi-shop access without duplicating them in SQL. */
async function readVisiblePage(database, graph, path, params, where, values, visibleIds) {
  let page;
  try { page = parseStaffPage(path, params); } catch (error) { graph.staffPage = { error }; return graph.staffPage; }
  const selected = [], identity = Object.fromEntries(Object.entries(graph.loaded).map(([k,v]) => [k, [...v]]));
  let cursor = params.get('cursor'), metadata;
  while (true) {
    const probe = readGraph(database);
    Object.assign(probe.loaded, Object.fromEntries(Object.entries(identity).map(([k,v]) => [k,[...v]])));
    const query = new URLSearchParams(params);
    query.set('limit', String(Math.max(25, page.limit)));
    if (cursor != null) query.set('cursor',cursor);
    await readStaffPage(probe,path,query,where,values);
    metadata = probe.staffPage;
    if (metadata.error) { graph.staffPage=metadata; return metadata; }
    // Keep each candidate's key: the public boundary is the last returned
    // visible row, never a hidden row or the extra lookahead.
    const keys = probe.loaded[staffListPlan(path).table];
    const visible = new Set(await visibleIds(probe));
    for (const id of metadata.ids) if (visible.has(id)) selected.push(keys.find(row=>row.id===id));
    if (selected.length > page.limit || !metadata.nextCursor) break;
    cursor=metadata.nextCursor;
  }
  const rows=selected.slice(0,page.limit), last=rows.at(-1);
  graph.staffPage = { ids: rows.map(row=>row.id), nextCursor: selected.length>page.limit
    ? encodeStaffCursor(page,last.id,new Date(last.created_at).toISOString()) : null };
  return graph.staffPage;
}

/** Candidate SQL narrows ownership; the existing JS policy makes the final decision.
 * In particular, an unassigned multi-shop order and a held dispatch offer need
 * their jobs/refund facts before visibility can be decided.
 */
async function readOrderGraph(database, graph, pathname, { role, includeReviewData, candidateIds = null, reportCollection = false, searchParams = new URLSearchParams(), pageAttempt = false, pagePolicy = false, policyOnly = false }) {
  const { loaded, read } = graph;
  const identityStore = graph.finish();
  const raw = identityStore.users[0];
  if (!raw || (role && !hasRole(identityStore, raw.id, role))) return identityStore;
  const dispatch = pathname === '/dispatch/offers';
  const selected = role || (dispatch && !['ops_admin', 'super_admin'].some(role => hasRole(identityStore, raw.id, role)) && hasRole(identityStore, raw.id, 'rider') ? 'rider' : pathname === '/jobs' && hasRole(identityStore, raw.id, 'supplier') ? 'supplier' : raw.role);
  if (dispatch && (!hasRole(identityStore, raw.id, selected) || !['rider', 'ops_admin', 'super_admin'].includes(selected))) return identityStore;
  const actor = selectActorRole(identityStore, raw, selected, { restrictMemberships: Boolean(role) });
  const staff = ['ops_admin', 'super_admin'].some(role => identityHasMembership(actor, role));
  const reviewOnly = isTestOperationsUser(identityStore, raw.id);
  const detail = ORDER_DETAIL_READ.test(pathname);
  const values = [raw.id];
  let ownership = 'FALSE';
  if (hasRole(identityStore, raw.id, selected)) {
    if (dispatch) ownership = `((state = 'ready_for_dispatch' AND rider_id IS NULL AND review_data = $2)
      OR (state = 'rider_assigned' AND rider_id = $1))`;
    else if (pathname === '/jobs') ownership = selected === 'supplier' ? 'supplier_id = $1' : 'FALSE';
    else if (['ops_admin', 'super_admin'].includes(selected)) ownership = 'TRUE';
    else if (selected === 'client') ownership = 'client_id = $1';
    else if (selected === 'supplier') ownership = `(supplier_id = $1 OR (supplier_id IS NULL AND id IN
      (SELECT order_id FROM order_jobs WHERE supplier_id = $1 AND state <> 'cancelled')))`;
    else if (selected === 'rider') ownership = `(rider_id = $1 OR (state = 'ready_for_dispatch' AND rider_id IS NULL AND review_data = $2))`;
  }
  if (candidateIds && !pagePolicy) ownership = 'TRUE';
  // Keep $1 typed even on a staff/empty read, where ownership uses no parameter.
  let where = `WHERE $1::text IS NOT NULL AND (${ownership})`;
  if (dispatch || (selected === 'rider' && pathname !== '/jobs' && hasRole(identityStore, raw.id, selected))) values.push(raw.reviewData === true);
  const reviewScope = dispatch ? '' : reviewOnly ? 'AND review_data' : staff && (!detail || reportCollection) && !includeReviewData ? 'AND NOT review_data' : '';
  where += ` ${reviewScope}`;
  if (candidateIds) { values.push(candidateIds); where += ` AND id = ANY($${values.length}::text[])`; }
  if (pathname === '/orders' && searchParams?.get('paperOriginal') === 'true') {
    where += ` AND data->>'orderType' = 'scan_copy'`;
  } else if (pathname === '/orders' && searchParams?.get('paperOriginal') === 'false') {
    where += ` AND COALESCE(data->>'orderType', '') <> 'scan_copy'`;
  }
  if (detail && !candidateIds) { values.push(pathname.split('/')[2]); where += ` AND id = $${values.length}`; }
  if (pathname === '/orders' && staffPageRequested(searchParams) && !pageAttempt) {
    // Select candidates in key order, apply the unchanged access/hold policy,
    // then hydrate only a visible page. Hidden candidates never consume slots.
    const selected = await readVisiblePage(database, graph, pathname, searchParams, where, values,
      async probe => {
        const result = await readOrderGraph(database, probe, pathname, { role, includeReviewData, pageAttempt: true, candidateIds: probe.loaded.orders.map(row => row.id), pagePolicy: true, policyOnly: true });
        return result.orders.map(row => row.id);
      });
    if (selected.error) return graph.finish();
    values.push(selected.ids); where += ` AND id = ANY($${values.length}::text[])`;
  }
  if (!policyOnly) await read('orders', where, values);
  await read('platform_settings', 'WHERE singleton');
  let orderIds = loaded.orders.map(row => row.id);
  for (const name of ['order_jobs', 'refund_requests', 'refund_settlements']) {
    await read(name, 'WHERE order_id = ANY($1::text[])', [orderIds]);
  }
  if (reviewOnly) {
    await readIdentity(graph, [...new Set([raw.id, ...loaded.orders.flatMap(row => [row.client_id, row.supplier_id, row.rider_id]),
      ...loaded.order_jobs.flatMap(row => [row.supplier_id, row.rider_id]), ...loaded.refund_requests.map(row => row.client_id),
      ...loaded.refund_settlements.map(row => row.created_by)].filter(Boolean))]);
  }
  if (selected === 'rider' && starterWorkActive(identityStore, raw.id)) {
    await readRiderStarterContext(database, graph, [raw.id]);
    for (const name of ['order_payments', 'order_change_payments']) await read(name, 'WHERE order_id = ANY($1::text[])', [orderIds]);
  }
  const candidates = graph.finish();
  const policyStore = reviewOnly ? testOperationsView(candidates, actor) : candidates;
  const visible = new Set(policyStore.orders.filter(order => candidateIds && !pagePolicy ? true : dispatch
    ? (order.reviewData === (raw.reviewData === true) && availableDispatch(order, policyStore)
      && (selected !== 'rider' || riderOfferVisible(order, raw.id)))
      || (!isContainedPickup(order) && !dispatchWorkHeld(policyStore, order) && order.state === 'rider_assigned' && order.riderId === raw.id)
    : pathname === '/jobs'
    ? order.supplierId === raw.id && supplierArtworkReleased(order)
    : canAccessOrder(policyStore, raw.id, order, { role: selected, offer: true })).map(order => order.id));
  // Request log only (GET /dispatch/offers): the caller's live offers these
  // rows held but the visibility policy withheld. Counted from rows already read.
  if (dispatch) graph.dispatchOffersWithheld = policyStore.orders.filter(order => !visible.has(order.id) && riderOfferVisible(order, raw.id)).length;
  loaded.orders = loaded.orders.filter(row => visible.has(row.id));
  orderIds = [...visible];
  for (const name of ['order_jobs', 'refund_requests', 'refund_settlements']) {
    loaded[name] = loaded[name].filter(row => visible.has(row.order_id));
  }
  if (policyOnly) return graph.finish();
  if (!orderIds.length) {
    const store = graph.finish();
    // Preserve the existing 403 for a real, inaccessible detail without
    // hydrating its private graph. Test operations still sees hidden rows as 404.
    if (detail && !candidateIds) store.orderReadForbidden = (await database.query(
      `SELECT EXISTS (SELECT 1 FROM orders WHERE ${activeOrderSql('orders.id')} AND id = $1 ${reviewOnly ? 'AND review_data' : ''}) AS present`,
      [pathname.split('/')[2]],
    )).rows[0].present;
    return store;
  }
  for (const name of ['order_line_items', 'order_payments', 'order_payment_allocations', 'payout_milestones',
    'platform_revenue_adjustments', 'claims', 'order_change_requests', 'order_change_payments', 'order_change_payouts',
    'delivery_pin_payments', 'refund_supplier_payouts', 'shop_reviews', 'delivery_reminders']) {
    await read(name, 'WHERE order_id = ANY($1::text[])', [orderIds]);
  }
  // A claim can be released while its issue is still open. Only the held
  // payment projection needs issue status, never report text or evidence.
  const heldIds = loaded.orders.filter(row => row.data?.heldPaymentVersion === 1).map(row => row.id);
  if (heldIds.length) await read('issues', 'WHERE order_id = ANY($1::text[])', [heldIds],
    { select: ['id', 'order_id', 'client_id', 'status', 'position'] });
  if (selected === 'supplier') await read('shop_file_accesses', 'WHERE order_id = ANY($1::text[])', [orderIds]);
  if (selected === 'super_admin' && identityHasMembership(actor, 'super_admin')) {
    // The removal guard also sees shared payments and retained financial history.
    // Keep these facts scoped to the projected orders, including legacy credit
    // references stored inside data. Other roles do not need this private graph.
    await read('order_basket_groups', `WHERE basket_id IN
      (SELECT basket_id FROM order_basket_groups WHERE order_id = ANY($1::text[]))`, [orderIds]);
    await read('order_baskets', 'WHERE id = ANY($1::text[])', [loaded.order_basket_groups.map(row => row.basket_id)]);
    // Containment uses each history table's order_refs GIN index. Preserve
    // scalar/array references both at the snapshot root and inside legacy data.
    const references = orderIds.flatMap(orderId => [
      { orderId }, { orderIds: [orderId] }, { data: { orderId } }, { data: { orderIds: [orderId] } },
    ]).map(reference => JSON.stringify(reference));
    const linked = 'WHERE data @> ANY($1::jsonb[])';
    await read('credit_ledger', linked, [references]);
    await read('credit_accounts', 'WHERE user_id = ANY($1::text[])', [loaded.credit_ledger.map(row => row.user_id)]);
    for (const name of ['voucher_reservations', 'voucher_redemptions', 'voucher_ledger']) {
      await read(name, linked, [references]);
    }
  }
  await read('order_line_item_options', 'WHERE order_line_item_id = ANY($1::text[])', [loaded.order_line_items.map(row => row.id)]);
  if (loaded.refund_settlements.length) await read('refund_payments', 'WHERE request_id = ANY($1::text[])', [loaded.refund_settlements.map(row => row.request_id)]);
  if (staff || selected === 'supplier') await read('order_actions', 'WHERE order_id = ANY($1::text[])', [loaded.orders.map(row => row.id)]);
  const suppliers = [...new Set(loaded.orders.map(row => row.supplier_id).filter(Boolean))];
  await read('supplier_profiles', 'WHERE user_id = ANY($1::text[])', [suppliers]);
  if (selected === 'client') await read('supplier_shop_media', "WHERE supplier_id = ANY($1::text[]) AND slot = 'logo'", [
    loaded.orders.filter(row=>['express','scan_copy'].includes(row.data?.orderType)).map(row=>row.supplier_id).filter(Boolean),
  ]);
  await read('supplier_payout_accounts', 'WHERE supplier_id = ANY($1::text[])', [suppliers]);
  const zones = loaded.orders.map(row => row.zone_code).filter(Boolean);
  if (zones.length) await read('zones', 'WHERE code = ANY($1::text[])', [zones]);

  // Include both attached evidence and IDs in immutable snapshots (legacy
  // artwork, payout proof copies, QR and preview metadata can lack references).
  const strings = new Set();
  const collect = value => {
    if (typeof value === 'string') strings.add(value);
    else if (value && typeof value === 'object') for (const child of Object.values(value)) collect(child);
  };
  for (const rows of Object.values(loaded)) collect(rows);
  await read('file_references', "WHERE reference_type = 'order' AND reference_id = ANY($1::text[])", [orderIds]);
  await read('files', 'WHERE file_id = ANY($1::text[])', [[...strings, ...loaded.files.map(row => row.file_id), ...loaded.file_references.map(row => row.file_id)]]);
  await read('file_references', 'WHERE file_id = ANY($1::text[])', [loaded.files.map(row => row.file_id)]);

  // Reused legacy artwork can still point only at its earlier order. Load
  // those reference facts for the existing file policy, never into the list.
  const referenceIds = [...new Set(loaded.file_references.filter(row => row.reference_type === 'order'
    && !visible.has(row.reference_id)).map(row => row.reference_id))];
  let referenceContext;
  if (referenceIds.length) {
    const context = readGraph(database);
    await context.read('orders', 'WHERE id = ANY($1::text[])', [referenceIds]);
    await context.read('order_jobs', 'WHERE order_id = ANY($1::text[])', [referenceIds]);
    await context.read('order_line_items', 'WHERE order_id = ANY($1::text[])', [referenceIds]);
    referenceContext = context.finish();
  }

  // Review views also test the account marks of child-row owners/creators.
  const userIds = new Set([raw.id]);
  const userFields = ['userId', 'clientId', 'supplierId', 'riderId', 'ownerId', 'staffId', 'partyUserId', 'originalSupplierId', 'redeemedBy', 'createdBy'];
  for (const rows of Object.values(graph.finish())) if (Array.isArray(rows)) for (const row of rows) {
    for (const field of userFields) if (row[field]) userIds.add(row[field]);
  }
  if (referenceContext) for (const row of [...referenceContext.orders, ...referenceContext.orderJobs]) {
    for (const field of userFields) if (row[field]) userIds.add(row[field]);
  }
  // Tracker first names: who accepted, started printing and marked ready.
  for (const order of graph.finish().orders || []) {
    if (typeof order.shopAcceptance?.acceptedBy === 'string') userIds.add(order.shopAcceptance.acceptedBy);
    for (const entry of Array.isArray(order.timeline) ? order.timeline : []) {
      if (TRACKER_NAMED_STATES.has(entry?.state) && typeof entry.by === 'string') userIds.add(entry.by);
    }
  }
  await readIdentity(graph, [...userIds]);
  const store = graph.finish();
  if (referenceContext) {
    let fileStore = { ...store, orders: [...store.orders, ...referenceContext.orders],
      orderJobs: [...store.orderJobs, ...referenceContext.orderJobs], orderLineItems: [...store.orderLineItems, ...referenceContext.orderLineItems] };
    if (reviewOnly) fileStore = testOperationsView(fileStore, actor);
    else if (staff && !detail && !dispatch) fileStore = reviewReportView(fileStore, includeReviewData);
    store.orderFileReadContext = { orders: fileStore.orders, orderJobs: fileStore.orderJobs, orderLineItems: fileStore.orderLineItems };
  }
  if ((detail || dispatch || (pathname === '/orders' && staffPageRequested(searchParams))) && (['ops_admin', 'super_admin'].includes(selected) || (candidateIds && staff))) {
    // This existing staff-only field counts events across the reporting view,
    // not merely the opened order. Return only counts for the visible shops.
    const counts = await database.query(`SELECT event->'supplierId' AS supplier, count(*)::int AS count
      FROM orders CROSS JOIN LATERAL jsonb_array_elements(COALESCE(NULLIF(data#>'{shopHandover,arrivedPacked}', 'null'::jsonb), '[]'::jsonb)) event
      WHERE ${activeOrderSql('orders.id')} AND data#>'{shopHandover,arrivedPacked}' IS NOT NULL
        AND data#>'{shopHandover,arrivedPacked}' @> ANY($2::jsonb[])
        AND event->'supplierId' = ANY($1::jsonb[]) ${dispatch && reviewOnly ? 'AND review_data' : reviewScope}
      GROUP BY event->'supplierId'`, [[...new Set(loaded.orders.map(row => JSON.stringify(row.supplier_id)))],
        [...new Set(loaded.orders.map(row => JSON.stringify([{ supplierId: row.supplier_id }])))] ]);
    store.shopArrivedPackedCounts = new Map(counts.rows.map(row => [row.supplier, row.count]));
  }
  return store;
}

/** Baskets are one shared payment boundary; this is a read-only projection.
 * Each basket hydrates its own groups through the existing order decoder.
 */
async function readBasketGraph(database, graph, ids, pathname, params, options) {
  const { loaded,read }=graph,identity=graph.finish(),raw=identity.users[0];
  if (!raw || (options.role && !hasRole(identity,raw.id,options.role))) return identity;
  const actor=selectActorRole(identity,raw,options.role || raw.role,{restrictMemberships:Boolean(options.role)});
  const staff=['ops_admin','super_admin'].some(role=>identityHasMembership(actor,role));
  if (!staff && !identityHasMembership(actor,'client')) return identity;
  const id=pathname.split('/')[2],reviewOnly=isTestOperationsUser(identity,raw.id),values=[raw.id];
  let where=staff?'WHERE $1::text IS NOT NULL':'WHERE client_id=$1';
  if(id){values.push(sqlReadText(id));where+=' AND id=$2';}
  if(reviewOnly || (staff && !id && !options.includeReviewData)) where+=` AND NOT EXISTS (SELECT 1 FROM order_basket_groups g JOIN orders o ON o.id=g.order_id WHERE g.basket_id=order_baskets.id AND o.review_data=${reviewOnly?'false':'true'})`;
  if (!id) await readStaffPage(graph, pathname, params, where, values);
  else await read('order_baskets',where,values);
  const baskets=loaded.order_baskets;
  await read('order_basket_groups','WHERE basket_id = ANY($1::text[])',[baskets.map(r=>r.id)]);
  const groups=loaded.order_basket_groups;
  const store=await readOrderGraph(database,graph,'/orders/basket-read',{...options,candidateIds:groups.map(r=>r.order_id),reportCollection:!id});
  loaded.order_baskets=baskets;loaded.order_basket_groups=groups;
  await read('order_invoices','WHERE order_id = ANY($1::text[])',[baskets.map(r=>r.receipt_order_id)]);
  const projection=graph.finish();
  store.baskets=projection.baskets;store.orderInvoices=projection.orderInvoices;
  return store;
}

/** Explicit route graphs. Other routes retain the complete transactional adapter. */
/**
 * Quote requests (docs/QUOTE_REQUESTS_API.md): the caller's own requests, or
 * one bounded Operations queue page, their shop replies and the named parties.
 * Published options are snapshots on the request, so no catalogue is read.
 */
async function readQuoteGraph(graph, ids, pathname, status) {
  const { loaded, read } = graph;
  const [, scope, rawId] = QUOTE_READ.exec(pathname);
  let requestId = null;
  if (rawId) {
    try { requestId = decodeURIComponent(rawId); } catch { return graph.finish(); }
    if (requestId.includes('\0')) return graph.finish();
  }
  if (status?.includes('\0')) return graph.finish();
  const at = new Date().toISOString();
  if (requestId) await read('quote_requests', 'WHERE id = $1', [requestId]);
  else if (scope === 'me') await read('quote_requests', 'WHERE client_id = ANY($1::text[])', [ids]);
  else {
    const due = "status IN ('published','accepted') AND valid_until <= $1";
    const where = status === 'open' ? `status IN ('requested','quoting') OR (status IN ('published','accepted') AND valid_until > $1)`
      : status === 'expired' ? `status = 'expired' OR (${due})`
      : ['published', 'accepted'].includes(status) ? `status = $2 AND valid_until > $1`
      : status ? 'status = $2 AND $1::timestamptz IS NOT NULL' : '$1::timestamptz IS NOT NULL';
    const values = ['published', 'accepted'].includes(status) || (status && !['open', 'expired'].includes(status)) ? [at, status] : [at];
    // Filter before LIMIT so private product carts never displace ordinary briefs.
    const audience = `(NOT (data ? 'product') OR (data #>> '{product,selection,mode}'='ask'
      AND ${productQuoteAudienceSql('$' + (values.length + 2))}
      AND EXISTS (SELECT 1 FROM design_preview_accounts a JOIN platform_settings s ON s.singleton
        WHERE a.user_id=ANY($${values.length + 1}::text[]) AND a.enabled AND s.settings->'designPreview'->'enabled'='true'::jsonb)))`;
    await read('quote_requests', `WHERE (${where}) AND ${audience} ORDER BY created_at DESC, id DESC LIMIT 200`, [...values, ids, loaded.users[0]?.review_data === true]);
  }
  if (scope === 'ops') {
    const requestIds = loaded.quote_requests.map(row => row.id);
    await read('quote_replies', 'WHERE quote_request_id = ANY($1::text[])', [requestIds]);
    const suppliers = [...new Set([...loaded.quote_replies.map(row => row.supplier_id),
      ...loaded.quote_requests.flatMap(row => (row.data?.options || []).map(option => option.supplierId))])];
    await read('users', 'WHERE id = ANY($1::text[])', [[...new Set([...ids, ...loaded.quote_requests.map(row => row.client_id), ...suppliers])]]);
    await read('supplier_profiles', 'WHERE user_id = ANY($1::text[])', [suppliers]);
  await read('supplier_payout_accounts', 'WHERE supplier_id = ANY($1::text[])', [suppliers]);
  }
  return graph.finish();
}

/** Identity only: tester telemetry must not load orders or run lifecycle work. */
export async function loadTesterProgramIdentityStore(database, clerkSubject) {
  return database.snapshot(async () => {
    const graph = readGraph(database);
    await graph.read('users', 'WHERE clerk_user_id = $1', [clerkSubject]);
    await readIdentity(graph, graph.loaded.users.map(row => row.id));
    await graph.read('shop_memberships', 'WHERE user_id = ANY($1::text[])', [graph.loaded.users.map(row => row.id)]);
    await graph.read('shop_team_member_settings','WHERE user_id=ANY($1::text[])',[graph.loaded.users.map(row=>row.id)]);
    await graph.read('shop_worker_sessions','WHERE user_id=ANY($1::text[])',[graph.loaded.users.map(row=>row.id)]);
    return graph.finish();
  });
}

/** Re-read actor standing and worker binding in every metadata transaction. */
async function readUploadIdentity(graph, clerkSubject, context = {}) {
  const { read, loaded } = graph;
  await read('users', 'WHERE clerk_user_id=$1', [clerkSubject]);
  const ids = loaded.users.map(row => row.id);
  await read('shop_worker_sessions', 'WHERE user_id=ANY($1::text[])', [ids]);
  const personal = !context.includeTeam && loaded.users[0]?.role === 'client' && (!context.role || context.role === 'client')
    && !context.shopId && !context.hasWorkerToken && !loaded.shop_worker_sessions.some(row => row.expires_at);
  await read('platform_settings', 'WHERE singleton');
  if (personal) {
    await readIdentity(graph, ids);
    // Staff capabilities and supplier/shop selection require their own profiles.
    if (loaded.user_role_memberships.every(row => row.role === 'client')) return;
  }
  await read('shop_memberships', 'WHERE user_id=ANY($1::text[])', [ids]);
  const shops = loaded.shop_memberships.map(row => row.shop_id);
  await read('shop_team_member_settings', 'WHERE user_id=ANY($1::text[])', [ids]);
  await read('shop_pin_staff', 'WHERE shop_id=ANY($1::text[])', [shops]);
  const actors = [...new Set([...ids, ...shops])];
  await readIdentity(graph, actors);
  for (const table of ['supplier_profiles', 'staff_profiles']) await read(table, 'WHERE user_id=ANY($1::text[])', [actors]);
  await read('staff_roles', 'WHERE code IN (SELECT role_code FROM staff_profiles WHERE user_id=ANY($1::text[]))', [actors]);
}

export async function loadUploadIntakeStore(database, clerkSubject, context) {
  return database.snapshot(async () => {
    const graph = readGraph(database);
    await readUploadIdentity(graph, clerkSubject, context);
    if (context?.purpose === 'organization_logo') await readLogoPartner(graph, graph.loaded.users.map(row => row.id));
    return graph.finish();
  });
}

// Project native pg fields separately so timestamp, bigint and null decoding
// stays identical to the normal identity graph on each locked recheck.
const uploadApprovalColumns = TABLES.find(table => table.name === 'approval_cases').columns;
const uploadApprovalSelect = uploadApprovalColumns.map(name => `a.${name} AS approval_${name}`).join(', ');

export async function loadUploadMetadataStore(database, clerkSubject, context = {}) {
  if (context.shopId || context.hasWorkerToken || (context.role && context.role !== 'client')) {
    return loadUploadIntakeStore(database, clerkSubject, context);
  }
  return database.snapshot(async () => {
    const { rows } = await database.query(`SELECT u.*, m.created_at AS membership_at, m.created_by AS membership_by,
      s.version AS settings_version, s.settings, ${uploadApprovalSelect}
      FROM users u JOIN user_role_memberships m ON m.user_id=u.id AND m.role='client'
      CROSS JOIN platform_settings s LEFT JOIN approval_cases a ON a.user_id=u.id
      WHERE u.clerk_user_id=$1 AND u.role='client' AND s.singleton
      AND NOT EXISTS (SELECT 1 FROM user_role_memberships x WHERE x.user_id=u.id AND x.role<>'client')
      AND NOT EXISTS (SELECT 1 FROM shop_worker_sessions w WHERE w.user_id=u.id AND w.expires_at IS NOT NULL)
      AND NOT EXISTS (SELECT 1 FROM approval_cases c WHERE c.user_id=u.id AND c.kind='supplier' AND c.status='pending')`, [clerkSubject]);
    if (!rows.length) return loadUploadIntakeStore(database, clerkSubject, context);
    const graph = readGraph(database);
    const user = rows[0];
    graph.loaded.users = [user];
    graph.loaded.user_role_memberships = [{ user_id: user.id, role: 'client', created_at: user.membership_at, created_by: user.membership_by }];
    graph.loaded.platform_settings = [{ version: user.settings_version, settings: user.settings }];
    graph.loaded.approval_cases = rows.filter(row => row.approval_id).map(row =>
      Object.fromEntries(uploadApprovalColumns.map(name => [name, row[`approval_${name}`]])));
    if (context.purpose === 'organization_logo') await readLogoPartner(graph, [user.id]);
    return graph.finish();
  });
}

export async function readFileRecord(database, fileId, { forUpdate = false } = {}) {
  const { rows: [row] } = await database.query(`SELECT * FROM files WHERE file_id=$1${forUpdate ? ' FOR UPDATE' : ''}`, [fileId]);
  return row ? fileFromRow(row) : null;
}

export async function saveArtworkPreviewPage(database, file, page, state) {
  const result = await database.query(`UPDATE files SET data=CASE
    WHEN $3::int=1 THEN jsonb_set(data, '{preview}', $4::jsonb)
    ELSE jsonb_set(data, '{previewPages}',
      CASE WHEN jsonb_typeof(data->'previewPages')='object' THEN data->'previewPages' ELSE '{}'::jsonb END
        || jsonb_build_object($3::int::text, $4::jsonb))
    END WHERE file_id=$1 AND object_key=$2 AND state='ready'`,
  [file.fileId, file.objectKey, page, state]);
  if (!result.rowCount) throw new Error('Preview source changed inside its publication transaction');
}

export async function saveFilePhotoVariants(database, fileId, objectKey, photoVariants) {
  const result = await database.query(
    `UPDATE files
        SET data = jsonb_set(COALESCE(data, '{}'::jsonb), '{photoVariants}', $3::jsonb)
      WHERE file_id = $1 AND object_key = $2 AND state = 'ready'`,
    [fileId, objectKey, photoVariants],
  );
  return result.rowCount > 0;
}

export async function savedUploadBytes(database, ownerId) {
  const { rows: [row] } = await database.query(`SELECT COALESCE(sum(size_bytes), 0)::bigint AS bytes FROM files
    WHERE owner_id=$1 AND purpose IN ('artwork', 'mockup') AND state IN ('pending_upload', 'ready', 'delete_pending')
      AND (${jsonTruthy('savedAt')} OR ${jsonTruthy('saveToMyFilesRequestedAt')})`, [ownerId]);
  return row.bytes;
}

export async function readUploadReplay(database, ownerId, uploaderId, purpose, keyHash) {
  const { rows: [row] } = await database.query(`SELECT files.*, k.request_hash FROM file_upload_keys k
    JOIN files ON files.file_id=k.file_id
    WHERE k.owner_id=$1 AND k.uploader_id=$2 AND k.purpose=$3 AND k.key_hash=$4`,
  [ownerId, uploaderId, purpose, keyHash]);
  return row ? { file: fileFromRow(row), requestHash: row.request_hash } : null;
}

export async function recordUploadKey(database, file, keyHash, requestHash) {
  await database.query(`INSERT INTO file_upload_keys(owner_id,uploader_id,purpose,key_hash,request_hash,file_id)
    VALUES ($1,$2,$3,$4,$5,$6)
    ON CONFLICT (owner_id,uploader_id,purpose,key_hash) DO UPDATE SET file_id=EXCLUDED.file_id`,
  [file.ownerId, file.createdByUserId, file.purpose, keyHash, requestHash, file.fileId]);
}

// Uploads append outside the domain lock: the counter row lock serializes the
// position with every other files append (read committed re-reads it).
export async function insertPendingUpload(database, file) {
  const { position, ...row } = fileRow(file, null);
  const columns = Object.keys(row);
  const result = await database.query(`INSERT INTO files (${columns.join(',')},position)
    SELECT ${columns.map((_, i) => `$${i + 1}`).join(',')}, row_count
    FROM store_collection_counts WHERE name='files' FOR UPDATE`, Object.values(row));
  if (!result.rowCount) throw new Error('Missing file append position');
}

export async function finishPendingUpload(database, file) {
  const { data } = fileRow(file, null);
  const result = await database.query(`UPDATE files SET state=$2, object_key=$3, data=$4
    WHERE file_id=$1 AND state='pending_upload'`, [file.fileId, file.state, file.objectKey, data]);
  if (!result.rowCount) throw new Error('Pending file changed inside its upload transaction');
}

/**
 * Targeted commit for colour worker updates when no draft cart references the
 * source file. Updates only the source file JSONB and appends the pending
 * Express output file row (if any) without loading unrelated client tables.
 */
export async function saveColourAnalysisDirect(database, sourceFile, outputFile = null) {
  if (outputFile) await insertPendingUpload(database, outputFile);
  // Preview publication uses a separate lock and may have committed since
  // the worker read this file. Merge only the analysis and measured metadata.
  const { colourAnalyses, detected } = sourceFile;
  const result = await database.query(
    `UPDATE files SET data = data || $2::jsonb WHERE file_id = $1 AND state = 'ready' AND object_key = $3`,
    [sourceFile.fileId, { colourAnalyses, detected }, sourceFile.objectKey],
  );
  if (!result.rowCount) throw new Error('Source file changed during colour save');
}

/**
 * Targeted commit for Stage-2 Express production PDF materialization.
 * Transitions the pre-registered `pending_upload` output file to `ready`
 * (or `deleted` with a failed analysis entry on the source file), keeping
 * `data->'expressRendering'` untouched for `guard_express_rendering()`.
 */
export async function finishExpressOutputUpload(database, {
  outputFileId, size = 0, readyAt = null, failed = false, errorCode = null,
  sourceFileId = null, sourceObjectKey = null, analysisKey = null, completedAt = null,
}) {
  const outRow = (await database.query(`SELECT file_id, state, data FROM files WHERE file_id = $1`, [outputFileId])).rows[0];
  if (outRow?.state === 'ready') return { committed: false, alreadyReady: true, deleteObject: false };
  const srcRow = sourceFileId ? (await database.query(`SELECT file_id, state, object_key, data FROM files WHERE file_id = $1`, [sourceFileId])).rows[0] : null;
  const stillLive = outRow && outRow.state === 'pending_upload' && !outRow.data?.deleteRequestedAt && !outRow.data?.deletedAt
    && (!sourceFileId || (srcRow && srcRow.state === 'ready' && !srcRow.data?.deleteRequestedAt && !srcRow.data?.deletedAt
      && (!sourceObjectKey || srcRow.object_key === sourceObjectKey)));
  if (!stillLive) {
    if (outRow && outRow.state === 'pending_upload') {
      await database.query(`UPDATE files SET state = 'deleted', object_key = NULL, data = jsonb_set(data, '{deletedAt}', to_jsonb($2::text)) WHERE file_id = $1 AND state = 'pending_upload'`,
        [outputFileId, completedAt || readyAt || new Date().toISOString()]);
    }
    return { committed: false, alreadyReady: false, deleteObject: true };
  }
  if (!failed) {
    await database.query(
      `UPDATE files SET state = 'ready', size_bytes = $2, data = jsonb_set(data, '{readyAt}', to_jsonb($3::text))
       WHERE file_id = $1 AND state = 'pending_upload'`,
      [outputFileId, size, readyAt],
    );
    return { committed: true, alreadyReady: false, deleteObject: false };
  }
  await database.query(
    `UPDATE files SET state = 'deleted', object_key = NULL, data = jsonb_set(data, '{deletedAt}', to_jsonb($2::text))
     WHERE file_id = $1 AND state = 'pending_upload'`,
    [outputFileId, completedAt],
  );
  if (srcRow && analysisKey) {
    const nextData = structuredClone(srcRow.data || {});
    const job = nextData.colourAnalyses?.find(row => row.key === analysisKey && row.outputFileId === outputFileId);
    if (job) {
      Object.assign(job, {
        status: 'failed',
        error: errorCode || 'colour_detection_failed',
        outputFileId: null,
        completedAt,
        stage2FailureUnseen: true,
      });
      await database.query(`UPDATE files SET data = $2 WHERE file_id = $1`, [sourceFileId, nextData]);
    }
  }
  return { committed: false, alreadyReady: false, deleteObject: true };
}

export async function appendUploadAudit(database, store, previousFile) {
  finalizeAuditEntries(store, previousFile ? { files: [previousFile] } : null);
  for (const entry of store.auditLog) {
    const { id, at, actorId, actorRole, action, entityType, entityId, orderId, ...data } = entry;
    const result = await database.query(`INSERT INTO audit_log(id,at,actor_id,actor_role,action,entity_type,entity_id,order_id,position,data)
      SELECT $1,$2,$3,$4,$5,$6,$7,$8,row_count,$9 FROM store_collection_counts WHERE name='audit_log'`,
    [id, at, actorId, actorRole, action, entityType, entityId, orderId, data]);
    if (!result.rowCount) throw new Error('Missing audit append position');
  }
}

async function readExpressQueue(database, graph, suppliers, { includeLines = false } = {}) {
  const { loaded, read } = graph;
  // Correlate the job lookup to one active parent. An uncorrelated supplier
  // subquery builds a hash containing every historical job at that supplier.
  await read('orders', `WHERE ${unfinishedOrder}
    AND (supplier_id=ANY($1::text[]) OR (SELECT true FROM order_jobs j
      WHERE j.order_id=orders.id AND j.supplier_id=ANY($1::text[]) LIMIT 1))`, [suppliers]);
  const active = loaded.orders.map(row => row.id);
  // Each parent already passed the removal policy in this snapshot. Probe its
  // indexed children directly; even a cancelled assignment on a current parent
  // is needed to avoid counting a legacy parent twice in the queue.
  for (const name of includeLines ? ['order_jobs', 'order_line_items'] : ['order_jobs']) {
    const jobs = name === 'order_jobs';
    const { columns } = TABLES.find(table => table.name === name);
    loaded[name] = (await database.query(`SELECT child.* FROM unnest($1::text[]) active(id)
      CROSS JOIN LATERAL (SELECT ${columns.join(', ')} FROM ${name} WHERE order_id=active.id
        ${jobs ? 'AND supplier_id=ANY($2::text[])' : ''} OFFSET 0) child`, jobs ? [active, suppliers] : [active])).rows;
  }
  return active;
}

async function readWaitingMarket(database, graph, ids) {
  await graph.read('shop_memberships', 'WHERE shop_id=ANY($1::text[])', [ids]);
  await graph.read('add_products_services', 'WHERE active');
  await readCatalogueGraph(graph, ids, { supplierIds: ids, ratings: false, includeShopMedia: false });
  await readExpressQueue(database, graph, ids);
  return graph.finish();
}

/** Printer quotes reuse checkout's policy on the current catalogue and shop
 * workload. Only the file-aware read needs the client's discount/voucher facts.
 * Neither the directory nor a poll needs the platform audit/inbox histories. */
async function readPrinterMarket(database, graph, actorIds, priced, { productType, includeUnavailable, selectedSupplier, at = new Date().toISOString() } = {}) {
  const { loaded, read } = graph;
  // Ask-price can show approved physical shops without a priced listing. All
  // other directory candidates must at least publish in this product family.
  const suppliers = selectedSupplier ? [selectedSupplier] : (priced ? await database.query('SELECT user_id FROM supplier_profiles') :
    await database.query(`SELECT p.user_id FROM supplier_profiles p JOIN users u ON u.id=p.user_id
      WHERE p.visible_to_clients AND u.review_data=$1 AND (
        ($2 AND p.home_printer IS NULL AND EXISTS (SELECT 1 FROM approval_cases a
          WHERE a.user_id=p.user_id AND a.kind='supplier' AND a.status='approved'))
        OR EXISTS (SELECT 1 FROM supplier_catalog_items i WHERE i.supplier_id=p.user_id
          AND (i.subcategory_code=$3 OR i.approved_snapshot #>> '{item,subcategoryCode}'=$3)))`,
    [loaded.users[0].review_data, loaded.users[0].review_data || loaded.platform_settings[0]?.settings?.expressAskPriceVisible === true,
      productType === 'plans' ? 'blueprint_cad_plotting' : 'document_printing'])).rows.map(row => row.user_id);
  if (!priced && !suppliers.length) return new Map();
  const callerUsers = loaded.users.length === actorIds.length && actorIds.every(id => loaded.users.some(row => row.id === id))
    ? [...loaded.users] : undefined;
  await readCatalogueGraph(graph, actorIds, { supplierIds: suppliers, ratings: priced, recoveryOnly: true, summaryOnly: true, callerUsers });
  const homes = loaded.supplier_profiles.filter(row => row.home_printer).map(row => row.user_id);
  if (homes.length) {
    // An approved home may still be a Starter. Eligibility depends on its ready
    // payout QR and verification documents, including approved-snapshot views.
    const payoutOwners = [...new Set([...homes, ...loaded.supplier_payout_accounts.map(row => row.supplier_id)])];
    await read('supplier_payout_accounts', 'WHERE supplier_id=ANY($1::text[])', [payoutOwners]);
    const existingFiles = new Map(loaded.files.map(row => [row.file_id, row]));
    const missingQr = [...new Set(loaded.supplier_payout_accounts.map(row => row.qr_file_id).filter(id => id && !existingFiles.has(id)))];
    const existingIds = [...existingFiles.keys()];
    await read('files', "WHERE (file_id=ANY($1::text[]) OR (owner_id=ANY($2::text[]) AND purpose='verification_document' AND state='ready')) AND NOT (file_id=ANY($3::text[]))", [missingQr, homes, existingIds]);
    const addedFiles = loaded.files;
    for (const row of addedFiles) existingFiles.set(row.file_id, row);
    loaded.files = [...existingFiles.values()].sort((a, b) => a.position - b.position);
    if (addedFiles.length) {
      const existingRefs = loaded.file_references;
      await read('file_references', 'WHERE file_id=ANY($1::text[])', [addedFiles.map(row => row.file_id)]);
      loaded.file_references = [...existingRefs, ...loaded.file_references];
    }
  }
  // Queue calendars consult current work and all its job assignments. An old
  // job left in production on a terminal parent cannot reserve capacity.
  const ratingOrderIds = loaded.orders.map(row => row.id);
  const active = await readExpressQueue(database, graph, suppliers, { includeLines: true });
  // Acceptances can belong to a shop the order has since left. Read just the
  // seven-day facts used by homePrinterStatus, including completed parents.
  const fromWeek = new Date(Date.parse(at) - 7 * 86400000).toISOString();
  const homeEvents = homes.length ? (await database.query(`SELECT o.id FROM orders o
    WHERE o.data #> '{expressOrder,events}' @> ANY($1::jsonb[]) AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(o.data #> '{expressOrder,events}') e
      WHERE e->>'state'='accepted' AND e->>'supplierId'=ANY($2::text[])
        AND CASE WHEN pg_input_is_valid(e->>'at','timestamptz') THEN (e->>'at')::timestamptz END BETWEEN $3 AND $4)`,
  [homes.map(supplierId => JSON.stringify([{ state:'accepted', supplierId }])), homes, fromWeek, at])).rows.map(row => row.id) : [];
  const orderIds = [...active, ...homeEvents, ...ratingOrderIds];
  await Promise.all([
    ...(priced
      ? [read('orders', `WHERE id=ANY($1::text[]) OR data ?| ARRAY['homePrinter','homePrinterHistory']
          OR supplier_id=ANY($2::text[]) OR (client_id=ANY($3::text[]) AND data#>>'{cashProgress,noShowApprovedAt}' IS NOT NULL)
          OR (data#>>'{shopAcceptance,supplierId}'=ANY($4::text[]) AND CASE
            WHEN pg_input_is_valid(data#>>'{shopAcceptance,assignedAt}','timestamptz')
            THEN (data#>>'{shopAcceptance,assignedAt}')::timestamptz END BETWEEN $5 AND $6)`,
        [orderIds, homes, actorIds, suppliers, new Date(Date.parse(at) - 30 * 86400000).toISOString(), at])]
      : homeEvents.length ? [read('orders', 'WHERE id=ANY($1::text[])', [orderIds])] : []),
    read('supplier_signups', 'WHERE supplier_id=ANY($1::text[])', [suppliers]),
    // A published catalogue revision can create a view without the profile's
    // precomputed deadline map. Keep the unresolved requests for that path.
    read('shop_money_events', `WHERE supplier_id=ANY($1::text[]) AND kind='pay_request'
      AND NOT EXISTS (SELECT 1 FROM shop_money_events c WHERE c.supplier_id=shop_money_events.supplier_id
        AND c.kind IN ('pay_confirmed','pay_offset') AND c.data->>'requestId'=shop_money_events.id)`, [suppliers]),
  ]);
  if (!priced) {
    // An unrelated public shop may reuse a former home's exact pickup pin.
    // Each candidate probes the private snapshot/pickup indexes. Historical
    // orders never enter the JS graph, even for a formerly residential shop.
    const { rows } = await database.query(`SELECT p.user_id,COALESCE(p.home_printer->>'barangay','Barangay unavailable') AS barangay
      FROM supplier_profiles p WHERE p.user_id=ANY($1::text[]) AND (
        p.home_printer IS NOT NULL OR EXISTS (SELECT 1 FROM supplier_profiles h
          WHERE h.home_printer IS NOT NULL AND h.shop_lat=p.shop_lat AND h.shop_lng=p.shop_lng)
        OR EXISTS (SELECT 1 FROM orders o WHERE o.data ?| ARRAY['homePrinter','homePrinterHistory']
          AND (COALESCE(o.data->'homePrinterHistory','[]'::jsonb) || COALESCE(o.data->'homePrinter','[]'::jsonb))
              @> ANY(ARRAY[jsonb_build_array(jsonb_build_object('supplierId',p.user_id)),
                 jsonb_build_array(jsonb_build_object('pin',jsonb_build_object('lat',p.shop_lat,'lng',p.shop_lng)))]))
        OR EXISTS (SELECT 1 FROM orders o JOIN supplier_profiles h ON h.user_id=o.supplier_id
          WHERE h.home_printer IS NOT NULL AND o.pickup_lat=p.shop_lat AND o.pickup_lng=p.shop_lng))`, [suppliers]);
    return new Map(rows.map(row => [row.user_id, row.barangay]));
  }
  const knockOn = includeUnavailable && releaseSwitch(loaded.platform_settings[0]?.settings, 'knock').enabled;
  await Promise.all([
    read('client_profiles', 'WHERE user_id=ANY($1::text[])', [actorIds]),
    ...(knockOn ? [
      read('shop_memberships', 'WHERE shop_id=ANY($1::text[])', [suppliers]),
      read('shop_team_member_settings', 'WHERE shop_id=ANY($1::text[]) AND NOT job_alerts', [suppliers]),
    ] : []),
    read('shop_leaderboard_months', ''),
    read('organization_accounts', 'WHERE user_id=ANY($1::text[])', [actorIds]),
    read('vouchers', 'WHERE client_id=ANY($1::text[])', [actorIds]),
    read('voucher_cart_choices', 'WHERE id IN (SELECT id FROM client_carts WHERE client_id=ANY($1::text[]))', [actorIds]),
  ]);
  const vouchers = loaded.vouchers.map(row => row.id);
  const knockPeople = knockOn
    ? (selectedSupplier
      ? [...new Set([selectedSupplier, ...loaded.shop_memberships.filter(row => row.shop_id === selectedSupplier).map(row => row.user_id)])]
      : [...new Set([...loaded.users.map(row => row.id), ...loaded.shop_memberships.map(row => row.user_id)])])
    : [];
  const existingUsers = new Map(loaded.users.map(row => [row.id, row]));
  const missingKnockUsers = knockOn ? knockPeople.filter(id => !existingUsers.has(id)) : [];
  await Promise.all([
    ...(knockOn ? [
      ...(missingKnockUsers.length ? [read('users', 'WHERE id=ANY($1::text[])', [missingKnockUsers]).then(() => {
        for (const row of loaded.users) existingUsers.set(row.id, row);
        loaded.users = [...existingUsers.values()];
      })] : []),
      read('device_tokens', "WHERE user_id=ANY($1::text[]) AND 'express_knock'=ANY(capabilities)", [knockPeople],
        { select: ['user_id', 'capabilities', "jsonb_build_object('appRole', data->>'appRole') AS data"] }),
    ] : []),
    read('voucher_campaigns', 'WHERE id=ANY($1::text[])', [loaded.vouchers.map(row => row.campaign_id)]),
    read('voucher_reservations', 'WHERE voucher_id=ANY($1::text[])', [vouchers]),
    readMemberPerkContext(graph, actorIds[0]),
  ]);
}

export async function loadExpressReadStore(database, clerkSubject, pathname, fileInputs, context) {
  return database.snapshot(async () => {
    const graph = readGraph(database);
    const { loaded, read } = graph;
    await readUploadIdentity(graph, clerkSubject, context);
    if (!loaded.users.length) return graph.finish();
    const actorIds = loaded.users.map(row => row.id);
    const priced = pathname === '/express/shops';
    // A preview uses only the upload identity (including shop/device gates),
    // settings and requested files. Only the market needs cross-shop pricing,
    // workload and perk context. A new preparation still retries as a write.
    if (pathname !== '/express/preview') {
      if (actorIds.length !== 1 || loaded.user_role_memberships.some(row => row.role !== 'client')
          || loaded.users[0].role !== 'client' || (context?.role && context.role !== 'client')
          || loaded.shop_worker_sessions.some(row => row.expires_at) || context?.shopId || context?.hasWorkerToken) return loadStore(database);
      const privateLocations = await readPrinterMarket(database, graph, actorIds, priced, context);
      if (!priced) {
        const store = graph.finish();
        store.directoryPrivateLocations = privateLocations;
        return store;
      }
    }
    const ids = Array.isArray(fileInputs) && fileInputs.length <= 20 ? fileInputs
      .map(input => input?.fileId).filter(id => typeof id === 'string' && sqlReadText(id)) : [];
    const existingFiles = new Map(loaded.files.map(row => [row.file_id, row]));
    const missingIds = ids.filter(id => !existingFiles.has(id));
    if (missingIds.length) {
      await read('files', 'WHERE file_id=ANY($1::text[])', [missingIds]);
      for (const row of loaded.files) existingFiles.set(row.file_id, row);
    }
    const outputs = ids.flatMap(id => (existingFiles.get(id)?.data?.colourAnalyses || []).map(job => job.outputFileId).filter(Boolean));
    const missingOutputs = [...new Set(outputs.filter(id => !existingFiles.has(id)))];
    if (missingOutputs.length) {
      await read('files', 'WHERE file_id=ANY($1::text[])', [missingOutputs]);
      for (const row of loaded.files) existingFiles.set(row.file_id, row);
    }
    loaded.files = [...existingFiles.values()].sort((a, b) => a.position - b.position);
    return graph.finish();
  });
}

/**
 * Knock (src/express-knocks.js): one client's Express draft and one shop, the
 * facts its eligibility and list price read, never the whole store. The
 * shop's catalogue, standing, money pause and (for a home printer) its weekly
 * jobs and documents are read as the Express map reads them.
 */
export async function loadKnockStore(database, clientId, { cartId, supplierId, at }) {
  return database.snapshot(async () => {
    const graph = readGraph(database), { loaded, read } = graph;
    await readIdentity(graph, [clientId]);
    await read('shop_memberships', 'WHERE user_id=$1 OR shop_id=$2', [clientId, supplierId]);
    await read('shop_team_member_settings', 'WHERE shop_id=$1', [supplierId]);
    await read('client_carts', 'WHERE id=$1 AND client_id=$2', [cartId, clientId]);
    if (loaded.client_carts.length) await read('client_cart_lines', 'WHERE cart_id=$1', [cartId]);
    const artwork = loaded.client_cart_lines.map(row => row.artwork_file_id).filter(Boolean);
    await read('files', 'WHERE file_id=ANY($1::text[])', [artwork]);
    const outputs = loaded.files.flatMap(row => (row.data?.colourAnalyses || []).map(job => job.outputFileId).filter(Boolean));
    const ownFiles = [...artwork, ...outputs];
    await read('add_products_services', '');
    await readCatalogueGraph(graph, [clientId], { supplierIds: [supplierId], ratings: false, recoveryOnly: true, includeShopMedia: false });
    if (!loaded.supplier_profiles.some(row => row.user_id === supplierId)) {
      // A graph read replaces its table: read the client's files again.
      await read('files', 'WHERE file_id=ANY($1::text[])', [ownFiles]);
      return graph.finish();
    }
    const home = loaded.supplier_profiles.some(row => row.user_id === supplierId && row.home_printer);
    await read('supplier_payout_accounts', 'WHERE supplier_id=$1', [supplierId]);
    await read('supplier_signups', 'WHERE supplier_id=$1', [supplierId]);
    await read('shop_money_events', `WHERE supplier_id=$1 AND kind='pay_request'
      AND NOT EXISTS (SELECT 1 FROM shop_money_events c WHERE c.supplier_id=shop_money_events.supplier_id
        AND c.kind IN ('pay_confirmed','pay_offset') AND c.data->>'requestId'=shop_money_events.id)`, [supplierId]);
    const media = [...loaded.files.map(row => row.file_id), ...ownFiles, ...loaded.supplier_payout_accounts.map(row => row.qr_file_id)];
    if (home) {
      // A home printer's weekly cap counts the jobs it accepted in seven days.
      const from = new Date(Date.parse(at) - 7 * 86400000).toISOString();
      await read('orders', `WHERE data #> '{expressOrder,events}' @> $1::jsonb AND EXISTS (
        SELECT 1 FROM jsonb_array_elements(data #> '{expressOrder,events}') e
        WHERE e->>'state'='accepted' AND e->>'supplierId'=$2
          AND CASE WHEN pg_input_is_valid(e->>'at','timestamptz') THEN (e->>'at')::timestamptz END BETWEEN $3 AND $4)`,
      [JSON.stringify([{ state: 'accepted', supplierId }]), supplierId, from, at]);
      await read('files', `WHERE file_id=ANY($1::text[]) OR (owner_id=$2 AND purpose='verification_document' AND state='ready')`, [media, supplierId]);
    } else await read('files', 'WHERE file_id=ANY($1::text[])', [media]);
    await read('file_references', 'WHERE file_id=ANY($1::text[])', [loaded.files.map(row => row.file_id)]);
    const adminRows = (await database.query(
      `SELECT user_id FROM user_role_memberships WHERE role IN ('ops_admin','super_admin')`,
    )).rows;
    const people = [...new Set([
      ...loaded.users.map(row => row.id),
      ...loaded.shop_memberships.map(row => row.user_id),
      ...adminRows.map(row => row.user_id),
    ])];
    await readIdentity(graph, people, { recoveryOnly: true });
    const pushTargets = [...new Set([
      supplierId,
      ...loaded.shop_memberships.filter(row => row.shop_id === supplierId).map(row => row.user_id),
      ...adminRows.map(row => row.user_id),
    ])];
    await read('device_tokens', 'WHERE user_id=ANY($1::text[])', [pushTargets]);
    return graph.finish();
  });
}

/** Scoped auth and shop-team graph for /me/knocks* routes (never loads the full store). */
export async function loadShopKnockAuthStore(database, clerkSubject) {
  return database.snapshot(async () => {
    const graph = readGraph(database), { loaded, read } = graph;
    await read('platform_settings', 'WHERE singleton');
    if (!clerkSubject) return graph.finish();
    await read('users', 'WHERE clerk_user_id=$1', [clerkSubject]);
    const userId = loaded.users[0]?.id;
    if (!userId) return graph.finish();
    await read('shop_memberships', 'WHERE user_id=$1', [userId]);
    await read('shop_team_member_settings', 'WHERE user_id=$1', [userId]);
    await read('shop_worker_sessions', 'WHERE user_id=$1', [userId]);
    const pinIds = loaded.shop_worker_sessions.map(row => row.pin_staff_id).filter(Boolean);
    if (pinIds.length) await read('shop_pin_staff', 'WHERE id=ANY($1::text[])', [pinIds]);
    const shopIds = [...new Set([userId, ...loaded.shop_memberships.map(row => row.shop_id)])];
    await readIdentity(graph, shopIds, { recoveryOnly: true });
    await read('supplier_profiles', 'WHERE user_id=ANY($1::text[])', [shopIds]);
    return graph.finish();
  });
}

// Called in the authenticated inbox snapshot, only for the selected shop.
export async function loadShopChatStore(database, shopId) {
  const graph = readGraph(database);
  await readIdentityPolicy(graph, [shopId]);
  return readShopHomeGraph(database, graph, [shopId]);
}

// Saved paper prices include private edits and legacy option-based prices.
// Keep this read scoped to the selected shop, without loading orders or media.
export async function loadShopSetupRates(database, shopId) {
  const graph = readGraph(database);
  const { read, loaded } = graph;
  await read('platform_settings', 'WHERE singleton');
  await read('supplier_scan_copy_services', 'WHERE supplier_id=$1', [shopId]);
  // The first settings update after signup records the rates in force then.
  // Default inside the subquery. A settings snapshot without rates used
  // implicit defaults, while no later settings update leaves the pair null.
  await read('supplier_services', 'WHERE supplier_id=$1', [shopId, expressRates()], {
    select: ['supplier_services.*', `CASE WHEN data ? 'documentCapabilities'
      AND data #>> '{documentCapabilities,pricesMinor}' IS NULL THEN (
        SELECT COALESCE(NULLIF(a.data #> '{before,expressRates}', 'null'::jsonb),
          NULLIF(a.data #> '{detail,previous,expressRates}', 'null'::jsonb), $2::jsonb)
        FROM audit_log a WHERE a.action='settings.operational_update' AND a.at>supplier_services.created_at
        ORDER BY a.at, a.id LIMIT 1
      ) END AS signup_rates`],
  });
  await read('supplier_catalog_items', 'WHERE supplier_id=$1', [shopId]);
  const items = loaded.supplier_catalog_items.map(item => item.id);
  const colourItems = loaded.supplier_catalog_items.filter(item => item.priced_by_colour).map(item => item.id);
  for (const name of ['supplier_catalog_option_groups', 'supplier_catalog_price_tiers', 'supplier_catalog_speed_tiers']) {
    await read(name, 'WHERE catalog_item_id=ANY($1::text[])', [items]);
  }
  if (colourItems.length) {
    await read('supplier_catalog_colour_sizes', 'WHERE catalog_item_id=ANY($1::text[])', [colourItems]);
    await read('supplier_catalog_colour_prices', 'WHERE catalog_item_id=ANY($1::text[])', [colourItems]);
  }
  await read('supplier_catalog_options', 'WHERE option_group_id=ANY($1::text[])',
    [loaded.supplier_catalog_option_groups.map(group => group.id)]);
  const store = graph.finish();
  store.signupRates = new Map(loaded.supplier_services.map(row => [row.id, row.signup_rates]));
  return store;
}

// Counter signs need catalogue validity and published inclusive prices, never
// reviewer identities, private media URLs, orders, inbox history or staff data.
export async function loadShopCodeCatalogue(database, supplierIds) {
  return database.snapshot(async () => {
    const graph = readGraph(database);
    await graph.read('add_products_services', '');
    await readCatalogueGraph(graph, [], { supplierIds, ratings:false, recoveryOnly:true,
      includeShopMedia:false, publishedOnly:true });
    return graph.finish();
  });
}

/**
 * Lock-free scoped read for `GET /shops/:supplierId/profile` (gridgo-client#560):
 * loads only the calling identity, the single target shop's profile/catalogue/
 * media/reviews, and review line items — never the full domain store.
 */
export async function loadShopProfileStore(database, clerkSubject, supplierId, { at = new Date().toISOString() } = {}) {
  return database.snapshot(async () => {
    const graph = readGraph(database), { loaded, read } = graph;
    let callerUsers = [];
    if (clerkSubject) {
      await read('users', 'WHERE clerk_user_id=$1', [clerkSubject]);
      callerUsers = [...loaded.users];
    }
    const actorIds = callerUsers.map((row) => row.id);
    await read('add_products_services', '');
    await readCatalogueGraph(graph, actorIds, {
      callerUsers,
      supplierIds: [supplierId],
      ratings: true,
      recoveryOnly: true,
    });
    const reviewOrderIds = loaded.shop_reviews.map((row) => row.order_id).filter(Boolean);
    const home = loaded.supplier_profiles.some((row) => row.user_id === supplierId && row.home_printer);
    if (home) {
      const homeFrom = new Date(Date.parse(at) - 7 * 86400000).toISOString();
      await read('orders', `WHERE id=ANY($1::text[])
        OR (supplier_id=$2 AND (data ? 'homePrinter' OR data ? 'homePrinterHistory' OR pickup_label IS NOT NULL))
        OR (data #> '{expressOrder,events}' @> $3::jsonb AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(data #> '{expressOrder,events}') e
          WHERE e->>'state'='accepted' AND e->>'supplierId'=$2
            AND CASE WHEN pg_input_is_valid(e->>'at','timestamptz') THEN (e->>'at')::timestamptz END BETWEEN $4 AND $5))`,
      [reviewOrderIds, supplierId, JSON.stringify([{ state: 'accepted', supplierId }]), homeFrom, at]);
      await read('files', `WHERE file_id=ANY($1::text[]) OR (owner_id=$2 AND purpose='verification_document' AND state='ready')`,
        [loaded.files.map((row) => row.file_id), supplierId]);
    }
    if (reviewOrderIds.length) {
      await read('order_line_items', 'WHERE order_id=ANY($1::text[])', [reviewOrderIds]);
    }
    const isPending = loaded.approval_cases.some(
      (row) => row.user_id === supplierId && row.kind === 'supplier' && row.status !== 'approved',
    );
    if (isPending) {
      await read('supplier_signups', 'WHERE supplier_id=$1', [supplierId]);
    }
    return graph.finish();
  });
}

/** Scoped delivery graph for Knock notifications and the morning demand recap. */
export async function loadExpressNotificationStore(database, { clientIds = [], supplierIds = [], shopDevices = false } = {}) {
  return database.snapshot(async () => {
    const graph = readGraph(database), { loaded, read } = graph;
    await read('platform_settings', 'WHERE singleton');
    if (supplierIds.length) {
      await read('shop_memberships', 'WHERE shop_id=ANY($1::text[])', [supplierIds]);
      await read('shop_team_member_settings', 'WHERE shop_id=ANY($1::text[])', [supplierIds]);
    }
    const adminRows = (await database.query(
      `SELECT user_id FROM user_role_memberships WHERE role IN ('ops_admin','super_admin')`,
    )).rows;
    const people = [...new Set([
      ...clientIds,
      ...supplierIds,
      ...loaded.shop_memberships.map(row => row.user_id),
      ...adminRows.map(row => row.user_id),
    ].filter(Boolean))];
    if (people.length) await readIdentity(graph, people, { recoveryOnly: true });
    if (supplierIds.length) await read('supplier_profiles', 'WHERE user_id=ANY($1::text[])', [supplierIds]);
    const pushTargets = shopDevices ? people : [...new Set([...clientIds, ...adminRows.map(row => row.user_id)].filter(Boolean))];
    if (pushTargets.length) await read('device_tokens', 'WHERE user_id=ANY($1::text[])', [pushTargets]);
    return graph.finish();
  });
}

/**
 * Scoped writable graph for POST /me/knocks/:id/accept (piece S4): loads one
 * client's draft/vouchers/perks/orders, one shop's catalogue/standing/team/queue,
 * and admins — never the full domain store.
 */
export async function loadKnockAcceptStore(database, { clientId, cartId, supplierId, callerUserId, at }) {
  const graph = readGraph(database), { loaded, read } = graph;
  await read('zones', '');
  await read('add_products_services', '');
  await read('client_carts', 'WHERE client_id=$1', [clientId]);
  const cartIds = [...new Set([cartId, ...loaded.client_carts.map(row => row.id)].filter(Boolean))];
  if (cartIds.length) await read('client_cart_lines', 'WHERE cart_id=ANY($1::text[])', [cartIds]);
  await read('client_saved_addresses', 'WHERE client_id=$1', [clientId]);
  await read('client_match_preferences', 'WHERE client_id=$1', [clientId]);
  const artwork = loaded.client_cart_lines.map(row => row.artwork_file_id).filter(Boolean);
  await read('files', 'WHERE file_id=ANY($1::text[])', [artwork]);
  const outputs = loaded.files.flatMap(row => (row.data?.colourAnalyses || []).map(job => job.outputFileId).filter(Boolean));
  const ownFiles = [...new Set([...artwork, ...outputs])];

  await readCatalogueGraph(graph, [clientId], { supplierIds: [supplierId], ratings: true, recoveryOnly: true, includeShopMedia: false });
  const home = loaded.supplier_profiles.some(row => row.user_id === supplierId && row.home_printer);
  const reviewOrderIds = loaded.shop_reviews.map(row => row.order_id).filter(Boolean);
  const thirtyDaysAgo = new Date(Date.parse(at) - 30 * 86400000).toISOString();
  const homeFrom = new Date(Date.parse(at) - 7 * 86400000).toISOString();
  await read('orders', `WHERE client_id=$1
    OR id=ANY($4::text[])
    OR (supplier_id=$2 AND (
      state NOT IN ('draft','cancelled','delivered','issue_window_open','completed','payout_released')
      OR (data->>'orderType'='express' AND created_at >= $3)
    ))
    ${home ? `OR (data #> '{expressOrder,events}' @> $5::jsonb AND EXISTS (
      SELECT 1 FROM jsonb_array_elements(data #> '{expressOrder,events}') e
      WHERE e->>'state'='accepted' AND e->>'supplierId'=$2
        AND CASE WHEN pg_input_is_valid(e->>'at','timestamptz') THEN (e->>'at')::timestamptz END BETWEEN $6 AND $7))` : ''}`,
  home
    ? [clientId, supplierId, thirtyDaysAgo, reviewOrderIds, JSON.stringify([{ state: 'accepted', supplierId }]), homeFrom, at]
    : [clientId, supplierId, thirtyDaysAgo, reviewOrderIds]);

  const allOrderIds = loaded.orders.map(row => row.id);
  const ownOrders = loaded.orders.filter(row => row.client_id === clientId).map(row => row.id);
  if (allOrderIds.length) {
    await read('order_jobs', 'WHERE order_id=ANY($1::text[])', [allOrderIds]);
    await read('order_line_items', 'WHERE order_id=ANY($1::text[])', [allOrderIds]);
  }
  if (ownOrders.length) {
    for (const name of ['order_payments', 'order_payment_allocations', 'payout_milestones', 'claims', 'issues',
      'escalations', 'refund_requests', 'refund_supplier_payouts', 'refund_settlements', 'order_change_requests',
      'order_change_payments', 'order_change_payouts', 'delivery_pin_payments', 'supplier_invoices', 'order_surveys',
      // Save reconciles every client order, including finishes at earlier shops.
      'supplier_performance_events', 'production_lapses']) {
      await read(name, 'WHERE order_id=ANY($1::text[])', [ownOrders]);
    }
    const ownLineIds = loaded.order_line_items.filter(row => ownOrders.includes(row.order_id)).map(row => row.id);
    if (ownLineIds.length) await read('order_line_item_options', 'WHERE order_line_item_id=ANY($1::text[])', [ownLineIds]);
    const refundIds = loaded.refund_requests.map(row => row.id);
    if (refundIds.length) {
      for (const name of ['refund_attempts', 'refund_payments', 'refund_events']) await read(name, 'WHERE request_id=ANY($1::text[])', [refundIds]);
    }
  }
  await read('order_baskets', 'WHERE client_id=$1', [clientId]);
  if (loaded.order_baskets.length) await read('order_basket_groups', 'WHERE basket_id=ANY($1::text[])', [loaded.order_baskets.map(row => row.id)]);

  const suppliers = [...new Set([supplierId, ...loaded.orders.filter(row => row.client_id === clientId).map(row => row.supplier_id).filter(Boolean)])];
  await read('supplier_profiles', 'WHERE user_id=ANY($1::text[])', [suppliers]);
  await read('supplier_payment_terms', 'WHERE supplier_id=ANY($1::text[])', [suppliers]);
  await read('supplier_payout_accounts', 'WHERE supplier_id=$1', [supplierId]);
  await read('supplier_signups', 'WHERE supplier_id=$1', [supplierId]);
  await read('shop_money_events', "WHERE supplier_id=$1 AND kind IN ('policy','pay_request','pay_confirmed','pay_offset')", [supplierId]);

  await read('client_profiles', 'WHERE user_id=$1', [clientId]);
  await read('organization_accounts', 'WHERE user_id=$1', [clientId]);
  await read('founding_testers', 'WHERE client_id=$1', [clientId]);
  await read('tester_rewards', 'WHERE client_id=$1 OR inviter_id=$1', [clientId]);
  await read('tester_tracking', 'WHERE client_id=$1', [clientId]);
  await read('vouchers', 'WHERE client_id=$1', [clientId]);
  if (loaded.vouchers.length) await read('voucher_campaigns', 'WHERE id=ANY($1::text[])', [loaded.vouchers.map(row => row.campaign_id)]);
  await read('voucher_reservations', 'WHERE client_id=$1', [clientId]);
  await read('voucher_redemptions', 'WHERE client_id=$1', [clientId]);
  if (loaded.client_carts.length) await read('voucher_cart_choices', 'WHERE id=ANY($1::text[])', [loaded.client_carts.map(row => row.id)]);
  await readMemberPerkContext(graph, clientId);
  await read('promotion_settings', "WHERE id='launch'");
  await read('tester_invites', 'WHERE client_id=$1', [clientId]);
  await read('promotion_invites', 'WHERE client_id=$1', [clientId]);

  const adminRows = (await database.query(
    `SELECT user_id FROM user_role_memberships WHERE role IN ('ops_admin','super_admin')`,
  )).rows;
  await read('shop_memberships', 'WHERE shop_id=ANY($1::text[]) OR user_id=ANY($2::text[])', [suppliers, [clientId, callerUserId].filter(Boolean)]);
  await read('shop_team_member_settings', 'WHERE shop_id=$1', [supplierId]);
  const people = [...new Set([
    clientId,
    supplierId,
    callerUserId,
    ...suppliers,
    ...loaded.shop_memberships.map(row => row.user_id),
    ...adminRows.map(row => row.user_id),
    ...loaded.shop_reviews.map(row => row.client_id),
    ...loaded.orders.flatMap(row => [row.client_id, row.supplier_id, row.rider_id]),
  ].filter(Boolean))];
  await readIdentity(graph, people, { recoveryOnly: true });
  await read('shop_memberships', 'WHERE user_id=ANY($1::text[]) OR shop_id=ANY($1::text[])', [loaded.users.map(row => row.id)]);

  const media = [...new Set([...loaded.files.map(row => row.file_id), ...ownFiles, ...loaded.supplier_payout_accounts.map(row => row.qr_file_id)].filter(Boolean))];
  await read('files', `WHERE file_id=ANY($1::text[])
    OR (owner_id=$2 AND (data ? 'savedAt' OR data ? 'saveToMyFilesRequestedAt'))
    OR file_id IN (SELECT file_id FROM file_references WHERE reference_type='order' AND reference_id=ANY($3::text[]))
    ${home ? "OR (owner_id=$4 AND purpose='verification_document' AND state='ready')" : ''}`,
  home ? [media, clientId, ownOrders, supplierId] : [media, clientId, ownOrders]);
  await read('file_references', 'WHERE file_id=ANY($1::text[])', [loaded.files.map(row => row.file_id)]);
  if (ownOrders.length) {
    await read('notifications', "WHERE order_id=ANY($1::text[]) AND (type IN ('order_call_incoming','order_ready_for_pickup') OR data ? 'occurrenceKey')", [ownOrders]);
  }
  const pushTargets = [...new Set([
    clientId,
    supplierId,
    ...loaded.shop_memberships.filter(row => row.shop_id === supplierId).map(row => row.user_id),
    ...adminRows.map(row => row.user_id),
  ])];
  await read('device_tokens', 'WHERE user_id=ANY($1::text[])', [pushTargets]);

  const store = storeFromRows(loaded, {
    writable: true,
    surveyLaunchedAt: (await database.query('SELECT launched_at FROM survey_launch WHERE singleton')).rows[0]?.launched_at || null,
    supplierPerformanceLaunchedAt: (await database.query('SELECT launched_at FROM supplier_performance_launch WHERE singleton')).rows[0]?.launched_at || null,
  });
  // Re-attach baseline after production-hours synchronization so unchanged
  // legacy catalog rows never trigger unrelated writes in saveStore.
  const postSync = rowsFromStore(store);
  store[BASELINE] = structuredClone(postSync);
  domainBaselines.set(store, structuredClone(store));
  return bindClientSaveScope(store, { clientId, allowOrderAppend: true, rawRows: structuredClone(loaded) });
}

/** The renderer needs only its selected original's immutable source facts. */
export async function loadColourSourceStore(database, fileId) {
  const graph = readGraph(database);
  await graph.read('files', 'WHERE file_id=$1', [fileId]);
  return graph.finish();
}

/** Commit colour results through the same own maintenance/audit/outbox writer.
 * A historical foreign cart sharing this original retains the complete graph. */
export async function loadColourSaveStore(database, file, outputFileId = null) {
  const owner = (await database.query('SELECT clerk_user_id FROM users WHERE id=$1', [file.ownerId])).rows[0];
  if (!owner?.clerk_user_id) return loadStore(database);
  const foreign = await database.query(`SELECT 1 FROM client_cart_lines line
    WHERE ((artwork_attachments IS NULL AND artwork_file_id=$1) OR artwork_attachments @> $2::jsonb)
      AND cart_id IN (SELECT id FROM client_carts WHERE state='draft' AND client_id<>$3) LIMIT 1`,
  [file.fileId, JSON.stringify([{ kind: 'file', fileId: file.fileId }]), file.ownerId]);
  if (foreign.rowCount) return loadStore(database);
  // The renderer acts on the persisted file and its owning carts. It cannot
  // select a shop on behalf of the person's unrelated team membership.
  const body = outputFileId ? { fileId: file.fileId, outputFileId } : { fileId: file.fileId };
  const store = await loadClientSaveStore(database, owner.clerk_user_id, '/files', body, { colourWorker: true });
  if (!store || store.files.find(row => row.fileId === file.fileId)?.ownerId !== file.ownerId) return loadStore(database);
  return store;
}

/** Fresh link checks run after this read-only snapshot closes. The locked
 * writer still owns pricing, current artwork and the final cart verdict.
 */
export async function loadCheckoutPreflightStore(database, clerkSubject, pathname) {
  return database.snapshot(async () => {
    const graph = readGraph(database), { loaded, read } = graph;
    await read('users', 'WHERE clerk_user_id=$1', [clerkSubject]);
    const userId = loaded.users[0]?.id;
    if (!userId) return graph.finish();
    await readIdentity(graph, [userId]);
    await read('shop_worker_sessions', 'WHERE user_id=$1', [userId]);

    let cartId;
    try { cartId = sqlReadText(decodeURIComponent(pathname.split('/')[3])); } catch { return graph.finish(); }
    if (!cartId) return graph.finish();
    // The parent alone preserves 403 for another client's cart. Never load
    // its lines or listings. prepareArtworkCheckout owns the refusal order.
    await read('client_carts', 'WHERE id=$1', [cartId]);
    const cart = loaded.client_carts[0];
    if (!cart || cart.client_id !== userId || cart.state !== 'draft') return graph.finish();

    await read('client_cart_lines', 'WHERE cart_id=$1', [cartId]);
    const itemIds = [...new Set(loaded.client_cart_lines.map(line => line.catalog_item_id))];
    if (!itemIds.length) return graph.finish();
    await readCatalogueGraph(graph, [userId], { itemIds, ratings: false, pendingDocumentItems: true });

    const pending = loaded.supplier_profiles.filter(profile => !loaded.approval_cases.some(approval =>
      approval.user_id === profile.user_id && approval.kind === 'supplier' && approval.status === 'approved'));
    const policySuppliers = [...new Set([...pending, ...loaded.supplier_profiles.filter(profile => profile.home_printer)].map(row => row.user_id))];
    if (policySuppliers.length) {
      await read('supplier_verification_ledger', 'WHERE supplier_id=ANY($1::text[])', [policySuppliers]);
      await read('shop_money_events', "WHERE supplier_id=ANY($1::text[]) AND kind IN ('pay_request','pay_confirmed','pay_offset')", [policySuppliers]);
    }
    const homeSuppliers = pending.filter(profile => profile.home_printer).map(row => row.user_id);
    if (homeSuppliers.length) {
      // An accepted Express job still counts if it has since moved shops.
      const accepted = homeSuppliers.map(supplierId => JSON.stringify([{ state: 'accepted', supplierId }]));
      await read('orders', `WHERE data #> '{expressOrder,events}' IS NOT NULL
        AND data #> '{expressOrder,events}' @> ANY($1::jsonb[])`, [accepted]);
    }
    const store = graph.finish();
    // The complete path derives overdue status from the event records. Reuse
    // identical timestamp and close/offset rules for the checkout preflight.
    store.shopMoneyDeadlines.clear();
    return store;
  });
}

// A verification hold can depend on paid jobs across multiple clients.
// Probe current holds only. Use the real policy on a throwaway graph so an
// unchanged hold cannot force every client write through the full store.
async function needsCompleteSave(database) {
  const marker = (await database.query(`SELECT dirty, ARRAY(
    SELECT DISTINCT h.supplier_id FROM supplier_verification_ledger h WHERE h.kind='held'
      AND NOT EXISTS (SELECT 1 FROM supplier_verification_ledger later
        WHERE later.payout_key=h.payout_key AND later.position>h.position)
      AND (h.data->>'reason'='verification_open_jobs' OR EXISTS (
        SELECT 1 FROM approval_cases a WHERE a.user_id=h.supplier_id AND a.kind='supplier' AND a.status='approved'))
    ) AS suppliers FROM store_production_normalization WHERE singleton`)).rows[0];
  if (marker?.dirty !== false) return true;
  const { suppliers } = marker;
  if (!suppliers.length) return false;
  const { read, loaded, finish } = readGraph(database);
  for (const name of ['supplier_profiles', 'approval_cases']) await read(name, 'WHERE user_id=ANY($1::text[])', [suppliers]);
  for (const name of ['supplier_verification_ledger', 'refund_supplier_payouts', 'order_change_payouts']) {
    await read(name, 'WHERE supplier_id=ANY($1::text[])', [suppliers]);
  }
  const referenced = [...loaded.supplier_verification_ledger, ...loaded.refund_supplier_payouts, ...loaded.order_change_payouts];
  await read('orders', 'WHERE supplier_id=ANY($1::text[]) OR id=ANY($2::text[])', [suppliers, referenced.map(row => row.order_id)]);
  await read('payout_milestones', 'WHERE order_id=ANY($1::text[])', [loaded.orders.map(row => row.id)]);
  return reconcileVerificationHolds(finish(), { at: new Date().toISOString(), id: prefix => prefix + '_probe' });
}

/** A write graph for match tokens, draft lines and eligible upload/colour metadata. Checkout stays full.
 * All reads run after the same domain advisory lock as the legacy writer.
 */
export async function loadClientSavePreflightStore(database, clerkSubject, pathname, body) {
  return database.snapshot(() => loadClientSaveStore(database, clerkSubject, pathname, body, { preflight: true }));
}

export async function loadClientSaveStore(database, clerkSubject, pathname, body = {}, { preflight = false, profileActor = null, colourWorker = false, activation = null } = {}) {
  if (preflight ? !database.inTransaction() : !database.inWriteTransaction()) throw new Error('Client save graph requires an active write transaction');
  if (!preflight && await needsCompleteSave(database)) return null;
  const graph = readGraph(database), { loaded } = graph;
  // Helpers can revisit a table while adding catalogue/workload context. Keep
  // the union: a shop graph must not evict the client's own order facts.
  const replace = graph.read;
  const reads = new Set(), coverage = new Map();
  graph.read = async (name, where, values = []) => {
    // The graph only grows while this transaction owns the domain lock.
    // Repeated complete ID/owner reads and identical child reads add no facts.
    const complete = /^WHERE ([a-z_]+)\s*=\s*(ANY\(\$1::text\[\]\)|\$1)$/.exec(where);
    if (complete) {
      const coverageKey = `${name}:${complete[1]}`;
      const covered = coverage.get(coverageKey) || new Set();
      const array = complete[2].startsWith('ANY');
      const missing = (array ? values[0] : [values[0]]).filter(id => !covered.has(id));
      if (!missing.length) return;
      for (const id of missing) covered.add(id);
      coverage.set(coverageKey, covered);
      values = array ? [missing] : values;
    }
    const cacheKey = JSON.stringify([name, where, values]);
    if (reads.has(cacheKey)) return;
    reads.add(cacheKey);
    const previous = loaded[name];
    await replace(name, where, values);
    const table = TABLES.find(table => table.name === name);
    loaded[name] = [...new Map([...previous, ...loaded[name]].map(row => [rowKey(row, table.keys), row])).values()];
    if (table.keys.length === 1) {
      const key = `${name}:${table.keys[0]}`, covered = coverage.get(key) || new Set();
      for (const row of loaded[name]) covered.add(row[table.keys[0]]);
      coverage.set(key, covered);
    }
  };
  const { read } = graph;
  await read('users', 'WHERE clerk_user_id=$1', [clerkSubject]);
  const preview = pathname === '/express/preview', draft = pathname === '/express/drafts';
  const profileSave = isProfileSavePath('PATCH', pathname)
    || preview || draft || ['/auth/clerk/activate', '/devices', '/me/preferences', '/me/express-guide'].includes(pathname);
  // Reserve the new identity only as a query key. The activation handler still
  // creates it after checking the subject, email conflicts and consent.
  const signup = !loaded.users.length && activation;
  const identity = loaded.users[0] || signup;
  if (signup) {
    if (!sqlReadText(signup.email)) return null;
    await read('users', "WHERE lower(email)=$1 OR email ~ '[^!-~]'", [signup.email]);
    const code = typeof body?.inviteCode === 'string' && sqlReadText(body.inviteCode.trim().toUpperCase());
    if (code) {
      await read('tester_invite_codes', 'WHERE code=$1', [code]);
      await readIdentity(graph, loaded.tester_invite_codes.map(row => row.client_id));
    }
  }
  if (!identity) return profileSave ? graph.finish() : null;
  const supplierProfileSave = profileSave && pathname === '/me/supplier-profile';
  let clientId = identity.id;
  await readIdentity(graph, [identity.id]);
  // Shared-device authorization is needed for this write graph, not every public/read-only identity graph.
  await read('shop_worker_sessions','WHERE user_id=$1',[identity.id]);
  if (['removed','suspended'].includes(identity.account_status)) return profileSave && !activation ? graph.finish() : null;
  let profilePeople = [];
  if (profileSave) {
    await Promise.all([
      read('shop_memberships', 'WHERE user_id=$1', [identity.id]),
      read('shop_team_member_settings', 'WHERE user_id=$1', [identity.id]),
      read('shop_pin_staff', 'WHERE id=ANY($1::text[])', [loaded.shop_worker_sessions.map(row => row.pin_staff_id)]),
    ]);
    profilePeople = [...new Set([identity.id, ...loaded.shop_memberships.map(row => row.shop_id)])];
    if (profilePeople.length > 1 || profilePeople[0] !== identity.id) await readIdentity(graph, profilePeople);
    if (supplierProfileSave && profileActor) {
      const context = graph.finish();
      clientId = profileActor(context, context.users.find(user => user.id === identity.id))?.id || identity.id;
    }
    if (!preview) await read('supplier_shop_media', 'WHERE supplier_id=$1', [clientId]);
  }
  // Retain established nonclient/multirole policy on the legacy cart path.
  if (!profileSave && !loaded.user_role_memberships.some(row => row.user_id === clientId && row.role === 'client')) return null;
  const actor = signup || loaded.users.find(row => row.id === clientId);
  if (pathname === '/me/preferences') await read('client_match_preferences', 'WHERE client_id=$1', [clientId]);
  if (pathname === '/devices' && typeof body?.token === 'string') {
    // Include a token even if another account (or no account) owns it.
    await read('device_tokens', 'WHERE token=$1', [sqlReadText(body.token.trim())]);
  }
  if (pathname === '/files' && (actor.role !== 'client' || loaded.user_role_memberships.some(row => row.user_id === clientId && row.role !== 'client'))) return null;
  if (preview && !preflight && !loaded.shop_memberships.length && !loaded.shop_worker_sessions.length) {
    const actorEmail = String(actor.email || '').trim().toLowerCase();
    const { rows: [probe] } = await database.query(`SELECT (
      EXISTS (SELECT 1 FROM orders WHERE client_id=$1 AND (
        state IN ('issue_window_open', 'awaiting_collection')
        OR (state IN ('completed','payout_released')
          AND (SELECT launched_at FROM survey_launch WHERE singleton) IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM order_surveys s WHERE s.order_id = orders.id))
        OR (supplier_id IS NOT NULL AND commercial_committed_at IS NOT NULL AND ready_by IS NOT NULL
          AND state <> 'cancelled'
          AND commercial_committed_at >= (SELECT launched_at FROM supplier_performance_launch WHERE singleton)
          AND COALESCE(data->'performanceClock'->>'supplierId', '') <> supplier_id)
      ))
      OR EXISTS (SELECT 1 FROM supplier_verification_ledger l JOIN orders o ON o.id=l.order_id
        WHERE o.client_id=$1 AND l.kind='held'
          AND NOT EXISTS (SELECT 1 FROM supplier_verification_ledger r WHERE r.order_id=l.order_id AND r.payout_key=l.payout_key AND r.kind<>'held'))
      OR EXISTS (SELECT 1 FROM voucher_reservations WHERE client_id=$1 AND status='reserved')
      OR EXISTS (SELECT 1 FROM member_perk_uses WHERE client_id=$1 AND status='reserved')
      OR EXISTS (SELECT 1 FROM client_carts WHERE client_id=$1 AND state='draft')
      OR EXISTS (SELECT 1 FROM tester_invites WHERE (client_id=$1 OR email=$2) AND completed_at IS NULL)
      OR EXISTS (SELECT 1 FROM promotion_invites WHERE (client_id=$1 OR email=$2) AND status = 'invited')
      OR EXISTS (SELECT 1 FROM vouchers WHERE client_id=$1 AND status='available' AND expires_at <= now() + interval '24 hours')
      OR EXISTS (SELECT 1 FROM supplier_profiles WHERE user_id=$1)
    ) AS busy,
    (SELECT launched_at FROM survey_launch WHERE singleton) AS survey_launched_at,
    (SELECT launched_at FROM supplier_performance_launch WHERE singleton) AS perf_launched_at`, [clientId, actorEmail]);
    if (!probe?.busy) {
      const ids = Array.isArray(body?.files) && body.files.length <= 20
        ? body.files.map(input => input?.fileId).filter(id => typeof id === 'string' && sqlReadText(id)) : [];
      await Promise.all([
        read('platform_settings', 'WHERE singleton'),
        read('files', 'WHERE file_id=ANY($1::text[])', [ids]),
      ]);
      const outputs = loaded.files.flatMap(row => (row.data?.colourAnalyses || []).map(job => job.outputFileId).filter(Boolean));
      if (outputs.length) await read('files', 'WHERE file_id=ANY($1::text[])', [outputs]);
      await read('file_references', 'WHERE file_id=ANY($1::text[])', [loaded.files.map(row => row.file_id)]);
      const store = storeFromRows(loaded, { writable: true,
        surveyLaunchedAt: probe?.survey_launched_at || null,
        supplierPerformanceLaunchedAt: probe?.perf_launched_at || null,
      });
      if (stable(store[BASELINE]) === stable(rowsFromStore(store))) {
        return bindClientSaveScope(store, { clientId, supplierProfileSave: false, signupId: undefined,
          registeringDevice: false, allowFileAppend: false, rawRows: structuredClone(loaded) });
      }
      return null;
    }
  }
  await readClientHomeGraph(graph, [clientId]);
  const ownOrders = loaded.orders.map(row => row.id);
  if (draft) {
    // Automatic selection compares every printer. An explicit selection
    // checks just that printer with the same market and workload policies.
    const selectedSupplier = typeof body?.supplierId === 'string' && sqlReadText(body.supplierId);
    await readPrinterMarket(database, graph, [clientId], true, {
      selectedSupplier, includeUnavailable: Boolean(selectedSupplier && body.knock === true),
    });
    await read('client_saved_addresses', 'WHERE client_id=$1', [clientId]);
    await read('client_match_preferences', 'WHERE client_id=$1', [clientId]);
  }
  if (!profileSave) {
    let cartId = pathname.startsWith('/me/carts/') ? pathname.split('/')[3] : body?.cartId == null ? null : String(body.cartId);
    try { if (pathname.startsWith('/me/carts/')) cartId = decodeURIComponent(cartId); } catch { cartId = null; }
    if (cartId && !cartId.includes('\0')) {
      await read('client_carts', 'WHERE id=$1', [cartId]);
      if (loaded.client_carts.some(row => row.id === cartId && row.client_id === clientId)) await read('client_cart_lines', 'WHERE cart_id=$1', [cartId]);
    }
    await read('client_match_preferences', 'WHERE client_id=$1', [clientId]);
    await read('client_saved_addresses', 'WHERE client_id=$1', [clientId]);
    const token = pathname.startsWith('/me/carts/') && typeof body?.selectToken === 'string'
      ? createHash('sha256').update(body.selectToken).digest('hex') : null;
    await read('client_match_selections', 'WHERE client_id=$1 OR token_hash=$2', [clientId, token]);
    const selectedItemId = loaded.client_match_selections.find(row => row.token_hash === token)?.selection?.catalogItemId;
    const itemIds = [...new Set([...loaded.client_cart_lines.map(row => row.catalog_item_id),
      ...(typeof selectedItemId === 'string' ? [selectedItemId] : []),
      ...(typeof body?.catalogItemId === 'string' && !body.catalogItemId.includes('\0') ? [body.catalogItemId.trim()] : [])])];
    const code = pathname.startsWith('/me/matches') ? sqlReadText(String(body?.subcategoryCode || '').trim()) : null;
    await readCatalogueGraph(graph, [clientId], code ? { subcategoryCode: code } : { itemIds });
    if (code && itemIds.length) await readCatalogueGraph(graph, [clientId], { itemIds });
  }
  const suppliers = [...new Set([...loaded.supplier_profiles.map(row => row.user_id),
    ...loaded.orders.flatMap(row => [row.supplier_id,
      ...(row.data?.shopFailureEvents || []).map(event => event.supplierId),
      ...(row.data?.shopHandover?.arrivedPacked || []).map(event => event.supplierId)]).filter(Boolean)])];
  const profileIds = [...new Set([...suppliers, ...profilePeople])];
  await Promise.all([
    read('supplier_profiles', 'WHERE user_id=ANY($1::text[])', [profileIds]),
    read('supplier_payment_terms', 'WHERE supplier_id=ANY($1::text[])', [profileIds]),
  ]);
  if (suppliers.length) {
    await readShopWork(graph, suppliers);
    // A moved/failed shop can have an unmaterialized incident even when neither
    // the current order nor its current job is assigned to that shop anymore.
    // Existing partial/GIN indexes bound these historical incident parents.
    await read('orders', `WHERE (jsonb_array_length(CASE WHEN jsonb_typeof(data->'shopFailureEvents')='array'
        THEN data->'shopFailureEvents' ELSE '[]'::jsonb END)>0 AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(data->'shopFailureEvents')='array'
            THEN data->'shopFailureEvents' ELSE '[]'::jsonb END) e WHERE e->>'supplierId'=ANY($1::text[])))
      OR (data#>'{shopHandover,arrivedPacked}' IS NOT NULL AND data#>'{shopHandover,arrivedPacked}' @> ANY($2::jsonb[]))`,
    [suppliers, suppliers.map(supplierId => JSON.stringify([{ supplierId }]))]);
  }
  await read('order_line_items', 'WHERE order_id=ANY($1::text[])', [loaded.orders.map(row => row.id)]);
  // Complete own order/hold/maintenance facts; workload parents stay context.
  const orderChildTables = ['order_jobs', 'order_line_item_options', 'order_payment_allocations', 'payout_milestones',
    'claims', 'escalations', 'refund_requests', 'refund_supplier_payouts', 'order_change_requests',
    'order_change_payments', 'order_change_payouts', 'delivery_pin_payments', 'supplier_invoices'];
  const email = String(actor.email || '').trim().toLowerCase();
  await Promise.all([
    ...orderChildTables.map(name => name === 'order_line_item_options'
      ? read(name, 'WHERE order_line_item_id=ANY($1::text[])', [loaded.order_line_items.map(row => row.id)])
      : read(name, 'WHERE order_id=ANY($1::text[])', [ownOrders])),
    read('order_basket_groups', 'WHERE basket_id IN (SELECT id FROM order_baskets WHERE client_id=$1)', [clientId]),
    read('order_baskets', 'WHERE client_id=$1', [clientId]),
    read('organization_accounts', 'WHERE user_id=$1', [clientId]),
    read('sample_batch_drafts', 'WHERE client_id=$1', [clientId]),
    read('vouchers', 'WHERE client_id=$1', [clientId]),
    read('voucher_reservations', 'WHERE client_id=$1', [clientId]),
    read('voucher_redemptions', 'WHERE client_id=$1', [clientId]),
    read('voucher_cart_choices', 'WHERE id=ANY($1::text[])', [loaded.client_carts.map(row => row.id)]),
    read('promotion_settings', "WHERE id='launch'"),
    read('tester_invites', 'WHERE client_id=$1 OR email=$2', [clientId, email]),
    read('promotion_invites', 'WHERE client_id=$1 OR email=$2', [clientId, email]),
  ]);
  await Promise.all([
    ...['refund_attempts', 'refund_payments', 'refund_events'].map(name => read(name, 'WHERE request_id=ANY($1::text[])', [loaded.refund_requests.map(row => row.id)])),
    read('voucher_campaigns', 'WHERE id=ANY($1::text[])', [loaded.vouchers.map(row => row.campaign_id)]),
    readMemberPerkContext(graph, clientId),
  ]);
  const inviteEmails = [...new Set([...loaded.tester_invites, ...loaded.promotion_invites].map(row => row.email))];
  const related = [...new Set([...loaded.users.map(row => row.id), ...suppliers, ...loaded.orders.flatMap(row => [row.client_id, row.supplier_id, row.rider_id]),
    ...loaded.tester_invites.map(row => row.inviter_id), ...loaded.promotion_invites.map(row => row.founder_id)].filter(Boolean))];
  await read('users', `WHERE id=ANY($1::text[]) OR lower(btrim(email))=ANY($2::text[]) OR email ~ '[^!-~]'
    OR id IN (SELECT user_id FROM user_role_memberships WHERE role IN ('ops_admin','super_admin','rider'))`, [related, inviteEmails]);
  await readIdentity(graph, loaded.users.map(row => row.id));
  // Preserve current shop access for the actor and existing Owner rows for
  // supplier context; a partial save must never synthesize over a removed row.
  await read('shop_memberships', 'WHERE user_id=ANY($1::text[]) OR shop_id=ANY($1::text[])', [loaded.users.map(row => row.id)]);
  if (pathname === '/files' && !colourWorker && loaded.shop_memberships.some(row => row.user_id === clientId && (row.shop_id !== clientId || row.role !== 'owner' || row.status !== 'active'))) return null;
  // Attributed competitor rows are context for the existing ambiguity policy.
  for (const name of ['tester_invites', 'promotion_invites']) await read(name, 'WHERE client_id=ANY($1::text[])', [loaded.users.filter(row => inviteEmails.includes(String(row.email || '').trim().toLowerCase())).map(row => row.id)]);
  await read('vouchers', "WHERE client_id=ANY($1::text[]) AND promotion_kind IN ('founding','friend_pass')", [loaded.users.map(row => row.id)]);
  await read('voucher_campaigns', 'WHERE id=ANY($1::text[])', [loaded.vouchers.map(row => row.campaign_id)]);
  const strings = new Set(loaded.files.map(row => row.file_id));
  const collect = value => { if (typeof value === 'string' && !value.includes('\0')) strings.add(value); else if (value && typeof value === 'object') for (const child of Object.values(value)) collect(child); };
  collect(body); collect(loaded.client_cart_lines); collect(loaded.sample_batch_drafts);
  if (preview || draft) {
    await read('files', 'WHERE file_id=ANY($1::text[])', [[...strings]]);
    for (const row of loaded.files) for (const job of row.data?.colourAnalyses || []) {
      if (job.outputFileId) strings.add(job.outputFileId);
    }
  }
  await read('files', `WHERE file_id=ANY($1::text[]) OR (owner_id=$2 AND (data ? 'savedAt' OR data ? 'saveToMyFilesRequestedAt'))
    OR file_id IN (SELECT file_id FROM file_references WHERE reference_type='order' AND reference_id=ANY($3::text[]))`, [[...strings], clientId, ownOrders]);
  await read('file_references', 'WHERE file_id=ANY($1::text[])', [loaded.files.map(row => row.file_id)]);
  await read('notifications', "WHERE order_id=ANY($1::text[]) AND (type IN ('order_call_incoming','order_ready_for_pickup') OR data ? 'occurrenceKey')", [ownOrders]);
  const recipients = new Set([clientId, ...loaded.user_role_memberships
    .filter(row => ['ops_admin','super_admin','rider'].includes(row.role)).map(row => row.user_id)]);
  for (const order of loaded.orders.filter(row => row.client_id === clientId)) {
    for (const userId of [order.supplier_id, order.rider_id,
      ...(order.data?.shopFailureEvents || []).map(event => event.supplierId),
      ...(order.data?.shopHandover?.arrivedPacked || []).map(event => event.supplierId)]) if (userId) recipients.add(userId);
  }
  await read('device_tokens', 'WHERE user_id=ANY($1::text[])', [[...recipients]]);
  const store = storeFromRows(loaded, { writable: !preflight,
    surveyLaunchedAt: (await database.query('SELECT launched_at FROM survey_launch WHERE singleton')).rows[0]?.launched_at || null,
    supplierPerformanceLaunchedAt: (await database.query('SELECT launched_at FROM supplier_performance_launch WHERE singleton')).rows[0]?.launched_at || null,
  });
  if (preflight) {
    notificationReadStores.add(store);
    return store;
  }
  // Keep the pre-synchronization baseline. A normalization delta can include a
  // global positioned row, so retain exact legacy compaction rather than guess
  // its full-array index from this subset. The source marker normally catches
  // this before hydration; this check is also conservative on legacy anomalies.
  if (stable(store[BASELINE]) !== stable(rowsFromStore(store))) return null;
  // The full adapter compacts an edited row's ordinal from the complete array.
  // Preserve that legacy behaviour on anomalous layouts rather than guessing
  // a global rank from a partial graph or scanning the history on every save.
  const layouts = new Map((await database.query(`SELECT name,positions_contiguous FROM store_collection_counts
    WHERE name=ANY($1::text[])`, [['orders','files','notifications']])).rows.map(row => [row.name, row.positions_contiguous]));
  const own = store.orders.filter(order => order.clientId === clientId);
  if (hasPendingSupplierPerformanceOutside(store, own.map(order => order.id), new Date().toISOString())) return null;
  if (layouts.get('orders') === false && own.some(order => order.state === 'issue_window_open'
    || (order.state === 'awaiting_collection' && order.handover?.qrToken && !order.handover.consumedAt)
    || (store.supplierPerformanceLaunchedAt && order.supplierId && order.commercialCommittedAt && order.readyBy
      && order.state !== 'cancelled' && order.performanceClock?.supplierId !== order.supplierId))) return null;
  if (layouts.get('files') === false && (pathname.startsWith('/me/carts/') || pathname === '/files')) return null;
  if (layouts.get('notifications') === false && store.notifications.some(row => row.type === 'order_call_incoming')) {
    const active = await database.query("SELECT 1 FROM order_calls WHERE order_id=ANY($1::text[]) AND state IN ('ringing','accepted') LIMIT 1", [own.map(order => order.id)]);
    if (active.rowCount) return null;
  }
  // Reward issuance needs shared monthly/referral budgets. Keep that rare,
  // unproved money graph on the complete writer, rather than approximate it.
  const progress = testerProgress(store, clientId);
  if ((draft || pathname.endsWith('/lines')) && foundingTesterEligible(store, clientId)
    && !store.foundingTesters.find(row => row.clientId === clientId)?.awardedAt
    && !progress.missions.added && progress.completedCount === 4) return null;
  return bindClientSaveScope(store, { clientId, supplierProfileSave, signupId: signup?.id,
    registeringDevice: pathname === '/devices',
    allowFileAppend: pathname === '/files', rawRows: structuredClone(loaded) });
}

/** Missing survey/failure and unavailable-change candidates for the 1s upkeep
 * probe. Pure helpers decide whether anything actually changes before a writer
 * is loaded; active but unchanged candidates never force full-store reloads.
 */
export async function loadSaveUpkeepProbe(database) {
  return database.snapshot(async () => {
    const graph = readGraph(database), { loaded, read } = graph;
    await read('orders', `WHERE id IN (
      SELECT order_id FROM order_change_requests WHERE status IN ('pending','pending_payment')
      UNION SELECT id FROM orders WHERE data->'shopFailureEvents' @> '[{"fault":"gridgo"}]'::jsonb
        AND NOT EXISTS (SELECT 1 FROM order_surveys s WHERE s.order_id=orders.id)
      UNION SELECT order_id FROM issues WHERE data#>>'{faultDecision,status}'='approved' AND data#>>'{faultDecision,fault}'='gridgo'
        AND NOT EXISTS (SELECT 1 FROM order_surveys s WHERE s.order_id=issues.order_id))`);
    const ids = loaded.orders.map(row => row.id);
    for (const name of ['order_change_requests','issues','refund_requests','refund_settlements','order_surveys']) await read(name, 'WHERE order_id=ANY($1::text[])', [ids]);
    const clients = [...new Set(loaded.orders.map(row => row.client_id))];
    await readIdentity(graph, clients);
    await read('founding_testers', 'WHERE client_id=ANY($1::text[])', [clients]);
    await read('platform_settings', 'WHERE singleton');
    return graph.finish({ surveyLaunchedAt: (await database.query('SELECT launched_at FROM survey_launch WHERE singleton')).rows[0]?.launched_at || null });
  });
}

/** Tester administration appends evidence without running domain save hooks. */
export async function appendTesterProgramAudit(database, entry, at) {
  if (!database.inWriteTransaction()) throw new Error('Tester audit requires a write transaction');
  await appendDirectAudit(database, entry, at);
}

/** One audit row written straight to its table, for writers outside the store graph. */
export async function appendDirectAudit(database, entry, at) {
  if (!database.inWriteTransaction()) throw new Error('Audit requires a write transaction');
  const store = { users: [entry.actor], auditLog: [] };
  appendAudit(store, entry, { at });
  finalizeAuditEntries(store, null);
  const { id, at: eventAt, actorId, actorRole, action, entityType, entityId, orderId, ...data } = store.auditLog[0];
  await database.query(`INSERT INTO audit_log(id,at,actor_id,actor_role,action,entity_type,entity_id,order_id,position,data)
    SELECT $1,$2,$3,$4,$5,$6,$7,$8,COALESCE(max(position),-1)+1,$9 FROM audit_log`,
  [id, eventAt, actorId, actorRole, action, entityType, entityId, orderId, data]);
}

/** Notification rows written straight to their table, for writers outside the store graph. */
export async function appendDirectNotifications(database, notifications) {
  if (!notifications?.length) return;
  if (!database.inWriteTransaction()) throw new Error('Notifications require a write transaction');
  let nextPosition = Number((await database.query(
    "SELECT row_count FROM store_collection_counts WHERE name='notifications' FOR UPDATE",
  )).rows[0].row_count);
  // A recap pass can append one row for every shop. Keep ordinals in
  // input order and insert each batch in a single round trip.
  for (let i = 0; i < notifications.length; i += 256) {
    const values = [];
    const tuples = notifications.slice(i, i + 256).map(item => {
      const data = without(item, ['id', 'userId', 'type', 'orderId', 'at', 'createdAt', 'read', 'readAt', 'deletedAt']);
      const fields = [item.id, item.userId, item.type || 'general', item.orderId ?? null, item.at || item.createdAt,
        item.readAt ?? (item.read ? (item.at || item.createdAt) : null), item.deletedAt ?? null, nextPosition++, data];
      const start = values.length + 1;
      values.push(...fields);
      return `(${fields.map((_, index) => '$' + (start + index)).join(',')})`;
    });
    await database.query(
      `INSERT INTO notifications(id,user_id,type,order_id,created_at,read_at,deleted_at,position,data) VALUES ${tuples.join(',')}`, values);
  }
}

/** The handlers keep their own existence/party checks, including historical
 * reschedule suppliers. Do not reuse order-detail visibility filtering here:
 * an inaccessible real order must still produce its existing 403 response.
 */
async function readOrderSubresource(database, graph, ids, pathname, { searchParams, role }) {
  const { loaded, read } = graph;
  const [, orderId, resource] = ORDER_SUBRESOURCE_READ.exec(pathname);
  await read('orders', 'WHERE id = $1', [orderId]);
  const orderIds = loaded.orders.map(row => row.id);
  await read('order_jobs', 'WHERE order_id = ANY($1::text[])', [orderIds]);
  if (resource === 'refund-requests' || resource === 'survey') {
    // Empty refund lists and orders with no possible survey need only their
    // owner and standing. Reward and settlement projections keep all facts.
    if (loaded.user_role_memberships.some(row => row.role !== 'client')) return loadStore(database);
    if (resource === 'refund-requests') {
      await read('refund_requests', 'WHERE order_id=$1', [orderId]);
      if (loaded.refund_requests.length) return loadStore(database);
    } else {
      await read('order_surveys', 'WHERE order_id=$1', [orderId]);
      await read('issues', 'WHERE order_id=$1', [orderId]);
      const order = graph.finish().orders[0];
      if (loaded.order_surveys.length || loaded.issues.length || order?.shopFailureEvents?.length
          || ['delivered', 'issue_window_open', 'completed', 'payout_released'].includes(order?.state)) return loadStore(database);
    }
    return graph.finish();
  }
  if (['client-shop-chat', 'pickup-chat', 'delivery-chat'].includes(resource)) {
    // Messages/read markers stay with the existing SQL handlers. The graph
    // needs only their attachment metadata, including legacy files without a
    // reference. Per-order indexes bound this lookup; unrelated files never
    // enter the compatibility decoder.
    let messages;
    if (resource === 'client-shop-chat') {
      const actor = loaded.users.find(row => ids.includes(row.id));
      try {
        messages = (await clientShopChatPage(database, orderId, (role || actor?.role) === 'supplier' ? actor?.id : null, searchParams)).page;
      } catch (error) {
        // Preserve existence/authorization before cursor errors in the handler.
        if (error.status !== 400) throw error;
        messages = [];
      }
    } else {
      const table = resource === 'pickup-chat' ? 'pickup_chat_messages' : 'delivery_chat_messages';
      messages = (await database.query(`SELECT attachment_file_ids FROM ${table}
        WHERE order_id = $1 AND rider_id = $2 ORDER BY created_at ASC, id ASC LIMIT 200`,
      [orderId, loaded.orders[0]?.rider_id || null])).rows;
    }
    const fileIds = [...new Set(messages.flatMap(row => row.attachment_file_ids || []))];
    await read('files', 'WHERE file_id = ANY($1::text[])', [fileIds]);
    await read('file_references', 'WHERE file_id = ANY($1::text[])', [fileIds]);
    await read('platform_settings', 'WHERE singleton');
    if (isTestOperationsUser(graph.finish(), ids[0])) {
      // Review-only file visibility also accepts a reference to a different
      // marked parent, independently of the message's order or file owner.
      const refs = type => loaded.file_references.filter(row => row.reference_type === type).map(row => row.reference_id);
      await read('orders', 'WHERE id = ANY($1::text[])', [[...orderIds, ...refs('order')]]);
      await read('supplier_catalog_items', 'WHERE id = ANY($1::text[])', [refs('supplier_catalog_item')]);
      await read('supplier_services', 'WHERE id = ANY($1::text[])', [loaded.supplier_catalog_items.map(row => row.supplier_service_id)]);
    }
  }
  if (resource.startsWith('change-requests')) {
    for (const name of ['order_change_requests', 'order_change_payouts', 'refund_requests', 'refund_settlements', 'order_line_items']) {
      await read(name, 'WHERE order_id = ANY($1::text[])', [orderIds]);
    }
  }
  if (resource.startsWith('approval-proof')) {
    await read('order_line_items', 'WHERE order_id = ANY($1::text[])', [orderIds]);
    await read('order_line_item_options', 'WHERE order_line_item_id = ANY($1::text[])', [loaded.order_line_items.map(row => row.id)]);
    const snapshot = graph.finish(), fileIds = new Set(snapshot.orders.flatMap(order => [...(order.artworkFileIds || []), ...(order.proofFileIds || [])]));
    for (const line of snapshot.orderLineItems) {
      for (const fileId of artworkFileIdsFor(line)) fileIds.add(fileId);
      if (line.mockupFileId) fileIds.add(line.mockupFileId);
      if (line.coverSpine?.coverFileId) fileIds.add(line.coverSpine.coverFileId);
    }
    await read('files', 'WHERE file_id = ANY($1::text[])', [[...fileIds]]);
    await read('file_references', 'WHERE file_id = ANY($1::text[])', [loaded.files.map(row => row.file_id)]);
    if (isTestOperationsUser(graph.finish(), ids[0])) {
      // The review view accepts a file through *any* visible reference, even a
      // legacy reference to a different order. Preserve those parent facts;
      // handlers still select only the requested order and its proof snapshots.
      const refs = type => loaded.file_references.filter(row => row.reference_type === type).map(row => row.reference_id);
      await read('orders', 'WHERE id = ANY($1::text[])', [[...orderIds, ...refs('order')]]);
      await read('supplier_catalog_items', 'WHERE id = ANY($1::text[])', [refs('supplier_catalog_item')]);
      await read('supplier_services', 'WHERE id = ANY($1::text[])', [loaded.supplier_catalog_items.map(row => row.supplier_service_id)]);
    }
  }
  if (resource === 'share') {
    const clients = loaded.orders.map(row => row.client_id);
    for (const name of ['order_surveys', 'order_share_cards']) await read(name, 'WHERE order_id = ANY($1::text[])', [orderIds]);
    for (const name of ['founding_testers', 'tester_invite_codes']) await read(name, 'WHERE client_id = ANY($1::text[])', [clients]);
    await read('platform_settings', 'WHERE singleton');
  }
  // Review-only filtering checks direct child owners/creators and parent IDs.
  const people = new Set(ids);
  for (const ref of loaded.file_references) if (ref.reference_type === 'user') people.add(ref.reference_id);
  for (const rows of Object.values(graph.finish())) if (Array.isArray(rows)) for (const row of rows) {
    for (const key of ['userId', 'clientId', 'supplierId', 'riderId', 'ownerId', 'staffId', 'partyUserId', 'originalSupplierId', 'redeemedBy', 'createdBy']) {
      if (row[key]) people.add(row[key]);
    }
  }
  if (resource.endsWith('-chat') && isTestOperationsUser(graph.finish(), ids[0])) {
    // Review visibility hides an organization with any unmarked member, even
    // historical members. Follow only the relevant ownership graph before
    // filtering files.
    await read('organization_memberships', `WHERE organization_user_id IN (
      WITH RECURSIVE related(user_id) AS (
        SELECT unnest($1::text[]) UNION
        SELECT m.client_id FROM organization_memberships m JOIN related r ON m.organization_user_id=r.user_id
      ) SELECT user_id FROM related)`, [[...people]]);
    const organizations = new Set(loaded.organization_memberships.map(row => row.organization_user_id));
    if (loaded.organization_memberships.some(row => organizations.has(row.client_id))) {
      // Nested legacy memberships make the visibility loop depend on unsorted
      // iteration. Keep its original complete query instead of imposing an
      // indexed subset's order. This fallback still cannot enter save().
      const store = await loadStore(database);
      notificationReadStores.add(store);
      return store;
    }
    for (const row of loaded.organization_memberships) people.add(row.client_id);
  }
  await readIdentity(graph, [...people]);
  await read('supplier_profiles', 'WHERE user_id = ANY($1::text[])', [[...people]]);
  return graph.finish();
}

/** A caller's memberships plus their related shops, or one explicit staff desk.
 * Shared-device binding needs all sessions for this identity before selecting
 * a shop. No team action or PIN mutation is admitted to this read-only graph.
 */
/**
 * Shop app Home: /me/shop-status, /me/home-printer and /me/shop-chats for a
 * shop owner on their own device. server.js sends team members and bound
 * devices to the complete (read-only) graph instead, before this runs.
 *
 * Rows are read with the complete loader's own query and shape, filtered to:
 * the shop's profile, service stop, settings and memberships; its money
 * requests and whatever closes them (shopMoneyPaused); its ready verification
 * documents (homeVerified); and the orders those handlers count or list:
 * offers made to the shop (shopJobPerformance), orders it accepted
 * (homePrinterStatus's weekly jobs) and its sent Express orders (the chat
 * inbox), with those orders' clients and the chat attachments' files.
 */
async function readShopHomeGraph(database, graph, ids) {
  const { loaded, read } = graph;
  const rows = async (name, where, values) => {
    const table = TABLES.find(row => row.name === name);
    loaded[name] = (await database.query(orderReadQuery(table, where), values)).rows;
  };
  await read('platform_settings', 'WHERE singleton');
  await read('shop_memberships', 'WHERE user_id = ANY($1::text[]) OR shop_id = ANY($1::text[])', [ids]);
  // Not read(): its profile projection adds facts the complete graph derives itself.
  await rows('supplier_profiles', 'WHERE user_id = ANY($1::text[])', [ids]);
  await rows('supplier_service_stops', 'WHERE supplier_id = ANY($1::text[])', [ids]);
  await rows('shop_money_events', `WHERE supplier_id = ANY($1::text[]) OR (kind IN ('pay_confirmed','pay_offset')
    AND data->>'requestId' IN (SELECT id FROM shop_money_events WHERE kind = 'pay_request' AND supplier_id = ANY($1::text[])))`, [ids]);
  await rows('files', "WHERE owner_id = ANY($1::text[]) AND purpose = 'verification_document'", [ids]);
  const accepted = ids.map(supplierId => JSON.stringify([{ state: 'accepted', supplierId }]));
  // One branch per index: orders_shop_acceptance_supplier_idx,
  // orders_express_events_checkout_idx and orders_supplier_state_idx.
  await rows('orders', `WHERE id IN (
    SELECT id FROM orders WHERE data ? 'shopAcceptance' AND data #>> '{shopAcceptance,supplierId}' = ANY($1::text[])
    UNION ALL SELECT id FROM orders WHERE data #> '{expressOrder,events}' IS NOT NULL
      AND data #> '{expressOrder,events}' @> ANY($2::jsonb[])
    UNION ALL SELECT id FROM orders WHERE supplier_id = ANY($1::text[]) AND data->>'orderType' = 'express'
      AND data #> '{expressOrder,events}' @> '[{"state":"sending"}]'::jsonb)`, [ids, accepted]);
  await read('users', 'WHERE id = ANY($1::text[])', [[...new Set([...ids, ...loaded.orders.map(row => row.client_id)])]]);
  const attachments = (await database.query(`SELECT DISTINCT unnest(attachment_file_ids) AS file_id
    FROM client_shop_chat_messages WHERE supplier_id = ANY($1::text[])`, [ids])).rows.map(row => row.file_id);
  if (attachments.length) {
    const verification = loaded.files;
    await rows('files', 'WHERE file_id = ANY($1::text[])', [attachments]);
    const seen = new Set(loaded.files.map(row => row.file_id));
    loaded.files = [...verification.filter(row => !seen.has(row.file_id)), ...loaded.files];
  }
  await rows('file_references', 'WHERE file_id = ANY($1::text[])', [loaded.files.map(row => row.file_id)]);
  return graph.finish();
}

async function readTeamRoute(graph, ids, pathname) {
  const { loaded, read } = graph;
  await read('shop_memberships', 'WHERE user_id = ANY($1::text[])', [ids]);
  const explicitShop = /^\/ops\/shops\/([^/]+)\/team$/.exec(pathname)?.[1];
  const shops = [...new Set([...ids.filter(id => loaded.user_role_memberships.some(row => row.user_id === id && row.role === 'supplier')),
    ...loaded.shop_memberships.map(row => row.shop_id), ...(explicitShop ? [explicitShop] : [])])];
  await read('shop_memberships', 'WHERE user_id = ANY($1::text[]) OR shop_id = ANY($2::text[])', [ids, shops]);
  for (const name of ['shop_team_settings', 'shop_team_member_settings', 'shop_pin_staff']) await read(name, 'WHERE shop_id = ANY($1::text[])', [shops]);
  await read('shop_worker_sessions', 'WHERE user_id = ANY($1::text[]) OR shop_id = ANY($2::text[])', [ids, shops]);
  if (pathname !== '/me/shop-memberships') await read('shop_invites', 'WHERE shop_id = ANY($1::text[])', [shops]);
  if (['/me/shop-team', '/me/shop-team/stats'].includes(pathname)) {
    // teamStats needs only ownership for legacy actions that lack a shop id.
    await read('orders', 'WHERE supplier_id = ANY($1::text[])', [shops], { select: ['id', 'supplier_id', 'position'] });
    await read('order_actions', 'WHERE shop_id = ANY($1::text[]) OR order_id = ANY($2::text[])', [shops, loaded.orders.map(row => row.id)]);
  }
  const people = [...new Set([...ids, ...shops, ...loaded.shop_memberships.map(row => row.user_id)])];
  await readIdentity(graph, people);
  // A teammate may also own a home shop. The common response privacy policy
  // uses that profile to mask their shop identity even on another team's list.
  await read('supplier_profiles', 'WHERE user_id = ANY($1::text[])', [people]);
  return graph.finish();
}

// Reads answered from a scoped graph only for the plain caller each one is
// for: one identity acting in its default role, with no review data, review-only
// Operations view, shop team or device binding, or home-printer facts. Every
// other caller reads the complete read-only graph. The server's team/worker
// preflight ran before this snapshot, so all of these are rechecked inside it.
const SHOP_HISTORY_READS = new Set(['/me/shop-money', '/me/shop-failures', '/me/reschedule-requests',
  '/me/performance', '/me/production-lapses']);
const CLIENT_REWARD_READS = new Set(['/me/promotions', '/me/founding-tester', '/me/vouchers', '/me/invite-friend']);
const PLAIN_CALLER_READS = new Map([['/me/surveys', ['client']],
  ...Array.from(SHOP_HISTORY_READS, path => [path, ['supplier']]),
  ...Array.from(CLIENT_REWARD_READS, path => [path, ['client']]),
  ['/me/express-groups', ['client']],
  ['/ops/product-setup-requests', ['ops_admin', 'super_admin']], ['/ops/early-access', ['ops_admin', 'super_admin']]]);
export const isPlainCallerReadPath = pathname => PLAIN_CALLER_READS.has(pathname);
const hasHomePrinterFacts = rows => rows.some(row => row.data?.homePrinter || row.data?.homePrinterHistory?.length);

async function readClientRewards(graph, clientId, pathname) {
  const { loaded, read } = graph;
  if (pathname === '/me/founding-tester') {
    // Same missions, fault decisions and reward as Home, plus the form invites.
    await readClientHomeGraph(graph, [clientId]);
    await read('tester_invite_codes', 'WHERE client_id = $1', [clientId]);
    await read('tester_invites', 'WHERE inviter_id = $1', [clientId]);
  } else if (pathname === '/me/promotions') {
    // Slot and budget limits span all launch vouchers. Invitation matching
    // needs every potential owner of an email, including ambiguous matches.
    await read('promotion_settings', "WHERE id='launch'");
    await read('promotion_invites', 'ORDER BY ctid');
    const emails = loaded.promotion_invites.map(row => row.email);
    await read('users', `WHERE id=$1 OR id=ANY($2::text[]) OR lower(btrim(email))=ANY($3::text[])
      OR email ~ '[^!-~]'`, [clientId, loaded.promotion_invites.flatMap(row => [row.client_id, row.founder_id]).filter(Boolean), emails]);
    await readIdentityPolicy(graph, loaded.users.map(row => row.id));
    await read('vouchers', "WHERE promotion_kind IN ('founding','friend_pass') ORDER BY ctid");
    await readVoucherContext(graph);
    await read('voucher_redemptions', "WHERE voucher_id=ANY($1::text[]) AND status='consumed'", [loaded.vouchers.map(row => row.id)]);
  } else if (pathname === '/me/invite-friend') {
    await read('platform_settings', 'WHERE singleton');
    if (releaseSwitch(loaded.platform_settings[0]?.settings, 'inviteFriend').enabled) {
      await read('promotion_settings', "WHERE id = 'launch'");
      await read('tester_invite_codes', 'WHERE client_id = $1', [clientId]);
      await read('client_referrals', 'WHERE client_id = $1 OR inviter_id = $1', [clientId]);
      // Outgoing referrals contribute counts only. The incoming one shows
      // the status and dates of the friend's own voucher.
      const own = loaded.client_referrals.find(row => row.client_id === clientId);
      if (own?.voucher_id) await read('vouchers', 'WHERE id = $1', [own.voucher_id]);
    }
  } else {
    // The wallet preserves the full scan's order, even when the wallet
    // index would otherwise group rows by status and expiry.
    await read('vouchers', 'WHERE client_id = $1 ORDER BY ctid', [clientId]);
    await readVoucherContext(graph);
  }
  return graph.finish();
}

async function readShopMoney(graph, supplierId) {
  const { loaded, read } = graph;
  await read('platform_settings', 'WHERE singleton');
  await read('shop_money_ledger', 'WHERE supplier_id = $1', [supplierId]);
  // A run spans shops. Receipts and closure events follow the request id,
  // even when the event itself has no supplier. Keep ledger/event positions.
  await read('shop_money_events', `WHERE supplier_id = $1
    OR (kind = 'settlement_run' AND data->'shops' @> $2::jsonb)
    OR (kind IN ('payment_receipt','pay_confirmed','pay_offset') AND data->>'requestId' IN
      (SELECT id FROM shop_money_events WHERE supplier_id = $1 AND kind = 'pay_request'))`,
    [supplierId, JSON.stringify([{ supplierId }])]);
  // The method filter also looks up historical ledger orders after a move.
  const history = loaded.shop_money_ledger.map(row => row.order_id).filter(Boolean);
  await read('orders', 'WHERE supplier_id = $1 OR id = ANY($2::text[])', [supplierId, [...new Set(history)]]);
  if (loaded.shop_money_events.some(row => row.kind === 'pay_request')) {
    await read('supplier_verification_ledger', "WHERE supplier_id = $1 AND kind IN ('recovery_due','recovered')", [supplierId]);
  }
}

// Match the predicate of the partial shop_failures_orders_idx for both feeds.
const HAS_SHOP_FAILURES = `jsonb_array_length(CASE WHEN jsonb_typeof(data->'shopFailureEvents') = 'array'
  THEN data->'shopFailureEvents' ELSE '[]'::jsonb END) > 0`;

async function readShopHistory(database, graph, supplierId, pathname) {
  const { loaded, read } = graph;
  const options = {};
  // A reassignment changes supplier_id, not the owner of a past event.
  if (pathname === '/me/shop-money') {
    await readShopMoney(graph, supplierId);
  } else if (pathname === '/me/shop-failures') {
    await read('orders', `WHERE ${HAS_SHOP_FAILURES} AND data->'shopFailureEvents' @> $1::jsonb`, [JSON.stringify([{ supplierId }])]);
  } else if (pathname === '/me/performance' || pathname === '/me/production-lapses') {
    // Exemptions use the incident's original parent and line snapshots.
    // Express offers can count even without a performance event.
    const performance = pathname === '/me/performance';
    const table = performance ? 'supplier_performance_events' : 'production_lapses';
    await read(table, 'WHERE supplier_id = $1', [supplierId]);
    const parents = loaded[table].map(row => row.order_id);
    if (performance) {
      await read('orders', `WHERE id = ANY($1::text[]) OR (data ? 'shopAcceptance'
        AND data #>> '{shopAcceptance,supplierId}' = $2 AND data->>'orderType' = 'express')`, [parents, supplierId]);
    } else {
      // The route's stable sort preserves scan order for equal milliseconds.
      // The order-removal anti-join can reorder rows, so only in that case
      // repeat the original lapse query and filter its result in memory.
      if (new Set(loaded.production_lapses.map(row => row.detected_at)).size < parents.length) {
        await read('production_lapses', '');
        loaded.production_lapses = loaded.production_lapses.filter(row => row.supplier_id === supplierId);
      }
      await read('orders', 'WHERE id = ANY($1::text[])', [parents]);
      options.supplierPerformanceLaunchedAt = (await database.query('SELECT launched_at FROM supplier_performance_launch WHERE singleton')).rows[0]?.launched_at || null;
    }
    await read('order_line_items', 'WHERE order_id = ANY($1::text[])', [parents]);
  } else {
    // The supplier expression index covers only orders with a request.
    await read('orders', "WHERE data->'rescheduleRequest' IS NOT NULL AND data#>>'{rescheduleRequest,supplierId}' = $1", [supplierId]);
  }
  // A moved order may need another shop's home-printer privacy facts.
  const others = loaded.orders.map(row => row.supplier_id).filter(id => id && id !== supplierId);
  if (hasHomePrinterFacts(loaded.orders) || (others.length && (await database.query(
    'SELECT 1 FROM supplier_profiles WHERE user_id = ANY($1::text[]) AND home_printer IS NOT NULL LIMIT 1', [others])).rowCount)) {
    return loadReadOnlyStore(database);
  }
  if (new Set(loaded.orders.map(row => row.position)).size < loaded.orders.length) await inHeapOrder(database, 'orders', loaded.orders);
  return graph.finish(options);
}

// The complete read sorts orders by position (ordered()), so a scoped read
// matches it for distinct positions. Rows sharing a position (positions are
// not constrained unique) keep the complete read's scan order, which is heap
// order only under a sequential plan; heap order is the nearest stand-in.
// ctid is not visible through orderReadQuery's active-order view.
async function inHeapOrder(database, table, rows) {
  if (rows.length < 2) return;
  const { rows: order } = await database.query(`SELECT id FROM ${table} WHERE id = ANY($1::text[]) ORDER BY ctid`, [rows.map(row => row.id)]);
  const rank = new Map(order.map((row, n) => [row.id, n]));
  rows.sort((a, b) => rank.get(a.id) - rank.get(b.id));
}

// Keep the signed-in person's ids separate from any shops they can act for.
// The normal actor resolver still selects the shop, refuses removed members
// and locks shared devices, using the same snapshot as the Home response.
async function readHomeActor(graph, ids, sessionHash, pathname) {
  const { loaded, read } = graph;
  if (sessionHash) await read('shop_worker_sessions', 'WHERE user_id = ANY($1::text[]) AND session_hash = $2', [ids, sessionHash]);
  // Public cards authenticate the viewer and bind the device, but never select a shop.
  if (pathname === '/featured-prints') return;
  await read('shop_memberships', 'WHERE user_id = ANY($1::text[])', [ids]);
  if (loaded.shop_worker_sessions.length) {
    await read('shop_pin_staff', 'WHERE id = ANY($1::text[])', [loaded.shop_worker_sessions.map(row => row.pin_staff_id)]);
  }
  if (loaded.shop_memberships.length) {
    await read('shop_team_member_settings', 'WHERE user_id = ANY($1::text[])', [ids]);
    const shops = loaded.shop_memberships.map(row => row.shop_id).filter(id => !ids.includes(id));
    if (shops.length) await readIdentity(graph, [...ids, ...shops]);
  }
}

export async function loadHotReadStore(database, clerkSubject, pathname, { after = '', status = null, sessionHash = null, role, shopId = null, clientTeamContext = null, includeReviewData = false, searchParams = new URLSearchParams(), at = new Date().toISOString() } = {}) {
  const preview = isFilePreviewReadPath('GET', pathname) || isFilePreviewReadPath('POST', pathname);
  if (!isHotReadPath(pathname) && !preview) throw new Error('Unsupported targeted read path');
  return database.snapshot(async () => {
    const graph = readGraph(database), { loaded, read } = graph;
    const paper = paperPricePath.exec(pathname);
    if (paper) {
      await readUploadIdentity(graph, clerkSubject, { includeTeam: true });
      const actors = loaded.users.map(row => row.id);
      const caller = loaded.users.find(row => row.clerk_user_id === clerkSubject);
      if (!caller) return graph.finish();
      let shops = actors;
      if (paper[1]) {
        if (!loaded.user_role_memberships.some(row => row.user_id === caller.id && ['ops_admin','super_admin'].includes(row.role))) return graph.finish();
        try { shops = [decodeURIComponent(paper[1])]; } catch { return graph.finish(); }
        if (shops[0].includes('\0')) return graph.finish();
      }
      await readCatalogueGraph(graph,actors,{supplierIds:shops,ratings:false,includeShopMedia:false});
      await read('supplier_scan_copy_services','WHERE supplier_id=ANY($1::text[])',[shops]);
      return graph.finish();
    }
    if (isDispatchLocationRead(pathname)) {
      // Resolve the caller, shop and bound worker in this same snapshot.
      // Location never grants access through an offer or secondary job.
      await readUploadIdentity(graph, clerkSubject, { includeTeam: true });
      await read('orders', 'WHERE id=$1', [pathname.split('/')[2]]);
      const order = loaded.orders[0];
      if (order?.rider_id) {
        // Test Operations filters pings by both the parent and the rider.
        // Include the officer membership facts that can hide an organization.
        const rider = order.rider_id;
        const ids = [...new Set([...loaded.users.map(row => row.id), rider])];
        await read('organization_memberships', 'WHERE organization_user_id=ANY($1::text[])', [ids]);
        await readIdentity(graph, [...ids, ...loaded.organization_memberships.map(row => row.client_id)]);
        // Suppliers see only the pickup leg. Keep timestamp ties for the
        // existing position-based tiebreaker and apply assignment time in JS.
        await read('location_pings', `WHERE order_id=$1 AND rider_id=$2 AND at IN (
          SELECT max(at) FROM location_pings WHERE order_id=$1 AND rider_id=$2
          GROUP BY coalesce(data->>'leg'='pickup', false))`, [order.id, rider]);
      }
      return graph.finish();
    }
    await read('users', 'WHERE clerk_user_id = $1', [clerkSubject]);
    const ids = loaded.users.map(row => row.id);
    let linkedOwner = false;
    if (clientTeamContext && ids.length) {
      const { shopId, hasWorkerToken } = clientTeamContext;
      const asClient = role === 'client' || (!role && !shopId && loaded.users[0].role === 'client');
      // A personal read may ignore an independent shop membership, never a
      // bound device. Recheck both in the same snapshot as the scoped data.
      const { rows: [team] } = await database.query(`SELECT
        EXISTS (SELECT 1 FROM shop_worker_sessions
          WHERE user_id=$1 AND session_hash=$2 AND expires_at IS NOT NULL) AS bound,
        ($3::boolean AND EXISTS (SELECT 1 FROM shop_memberships WHERE user_id=$1
          AND (shop_id<>user_id OR status<>'active' OR role<>'owner'))) AS linked`,
      [ids[0], sessionHash, !asClient || OWNER_READS.has(pathname)]);
      if (team.bound || hasWorkerToken || (team.linked && !asClient)) return loadStore(database);
      linkedOwner = team.linked && OWNER_READS.has(pathname);
      if (linkedOwner && (shopId || loaded.users[0].role !== 'client')) return loadStore(database);
    }
    if (isCatalogReadPath(pathname)) return readCatalogueRoute(database, graph, ids, pathname, searchParams);
    await readIdentityPolicy(graph, ids);
    if (isClientHomeReadPath(pathname) && ids.length) await readHomeActor(graph, ids, sessionHash, pathname);
    if (pathname === '/me/promotions/home') {
      // The handler selects live rows at request time and signs ready media.
      await read('files', `WHERE file_id IN (
        SELECT unnest(ARRAY[logo_file_id, image_file_id, card_image_file_id])
        FROM home_promotions WHERE removed_at IS NULL)`);
      return graph.finish();
    }
    if (linkedOwner && loaded.user_role_memberships.some(row => row.role !== 'client')) return loadStore(database);
    const plainRoles = PLAIN_CALLER_READS.get(pathname);
    if (plainRoles && ids.length) {
      const caller = loaded.users[0];
      const { rows: [facts] } = await database.query(`SELECT
        EXISTS (SELECT 1 FROM shop_worker_sessions
          WHERE user_id = ANY($1::text[]) AND session_hash = $2 AND expires_at IS NOT NULL) AS bound,
        EXISTS (SELECT 1 FROM shop_memberships WHERE user_id = ANY($1::text[])
          AND (shop_id <> user_id OR status <> 'active' OR role <> 'owner')) AS linked,
        EXISTS (SELECT 1 FROM supplier_profiles WHERE user_id = ANY($1::text[]) AND home_printer IS NOT NULL) AS home`,
      [ids, sessionHash || '']);
      const plain = ids.length === 1 && !caller.review_data && plainRoles.includes(caller.role) && (!role || role === caller.role)
        && (!shopId || shopId === caller.id) && !facts.bound && !facts.linked && !facts.home
        && !isTestOperationsUser(graph.finish(), caller.id);
      if (!plain) return loadReadOnlyStore(database);
      // The caller's own active owner row, if any: the shop actor resolves from it.
      await read('shop_memberships', 'WHERE user_id = ANY($1::text[])', [ids]);
      if (SHOP_HISTORY_READS.has(pathname)) return readShopHistory(database, graph, caller.id, pathname);
      if (CLIENT_REWARD_READS.has(pathname)) return readClientRewards(graph, caller.id, pathname);
      if (pathname === '/me/express-groups') {
        // Only active members see groups. Keep the complete projection (and
        // its original group ordering) whenever there is anything to show.
        await read('express_group_members', 'WHERE user_id = $1 AND active LIMIT 1', [caller.id]);
        return loaded.express_group_members.length ? loadReadOnlyStore(database) : graph.finish();
      }
    }
    if (preview) {
      await read('files', 'WHERE file_id = $1', [pathname.split('/')[2]]);
      // Review-only filtering can follow nested, historical organization
      // memberships in unsorted order. Retain the complete visibility graph
      // until a bounded equivalent is proven. It remains read-only.
      // Unsupported purposes still authorize before returning their preview
      // error; their purpose-specific authorization graphs are outside this slice.
      if (isTestOperationsUser(graph.finish(), ids[0]) || loaded.files.some(file => file.purpose !== 'artwork')) {
        const store = await loadStore(database);
        notificationReadStores.add(store);
        return store;
      }
      return readFileGraph(graph, ids, pathname, { fileLoaded: true });
    }
    if (ORDER_SUBRESOURCE_READ.test(pathname)) return readOrderSubresource(database, graph, ids, pathname, { searchParams, role });
    if (isTeamReadPath(pathname)) return readTeamRoute(graph, ids, pathname);
    if (SHOP_HOME_READ_PATHS.has(pathname)) {
      // The server chose this owner graph from a team/worker preflight taken
      // before this snapshot. Recheck both here: a device bound or a team
      // membership added since then needs the complete graph, as before.
      const { rows: [team] } = await database.query(`SELECT
        EXISTS (SELECT 1 FROM shop_worker_sessions
          WHERE user_id = ANY($1::text[]) AND session_hash = $2 AND expires_at IS NOT NULL) AS bound,
        EXISTS (SELECT 1 FROM shop_memberships WHERE user_id = ANY($1::text[])
          AND (shop_id <> user_id OR status <> 'active' OR role <> 'owner')) AS linked`, [ids, sessionHash || '']);
      if (team.bound || team.linked) return loadReadOnlyStore(database);
      if (pathname === '/me/clients-waiting') {
        await read('platform_settings', 'WHERE singleton');
        if (releaseSwitch(loaded.platform_settings[0]?.settings, 'clientsWaiting').enabled) {
          return readWaitingMarket(database, graph, ids);
        }
        return graph.finish();
      }
      return readShopHomeGraph(database, graph, ids);
    }
    if (pathname === '/ops/supplier-onboarding/waiting-shops') {
      if (!loaded.user_role_memberships.some(m => ['ops_admin', 'super_admin'].includes(m.role))) return graph.finish();
      // Legacy approved shops may have no signup or listings at all.
      const { rows } = await database.query(`SELECT c.user_id, catalogue.*,
        CASE WHEN s.supplier_id IS NOT NULL AND s.steps->>'finish' IS NULL AND s.steps #>> '{prints,documents,pricesMinor}' IS NULL
          THEN EXISTS (SELECT 1 FROM supplier_catalog_items i WHERE i.supplier_id=c.user_id
            AND NOT EXISTS (SELECT 1 FROM supplier_catalog_item_photos p WHERE p.catalog_item_id=i.id))
          ELSE false END AS missing_photo
        FROM approval_cases c JOIN users u ON u.id=c.user_id
        LEFT JOIN supplier_signups s ON s.supplier_id=c.user_id
        CROSS JOIN LATERAL (SELECT count(*) AS listing_count,
          count(*) FILTER (WHERE i.review_status='pending') AS waiting,
          count(*) FILTER (WHERE i.review_status='needs_revision') AS revisions,
          array_agg(i.id) FILTER (WHERE i.subcategory_code='document_printing'
            OR i.approved_snapshot #>> '{item,subcategoryCode}'='document_printing') AS documents
          FROM supplier_catalog_items i WHERE i.supplier_id=c.user_id AND i.quote_request_id IS NULL) catalogue
        WHERE c.kind = 'supplier' AND (
          (c.status = 'approved' AND u.account_status = 'active')
          OR s.supplier_id IS NOT NULL
        )`);
      const shops = rows.map(row => row.user_id);
      if (!shops.length) return graph.finish();
      await read('supplier_signups', 'WHERE supplier_id = ANY($1::text[])', [shops]);
      await readCatalogueGraph(graph, ids, { supplierIds: shops, itemIds: rows.flatMap(row => row.documents || []),
        ratings: false, recoveryOnly: true, summaryOnly: true, includeShopMedia: false });
      // Legacy signup completion derives from owner, team and payout facts.
      await read('shop_team_settings', 'WHERE shop_id = ANY($1::text[])', [shops]);
      await read('supplier_payout_accounts', 'WHERE supplier_id = ANY($1::text[])', [shops]);
      // The manual home verification checklist reads ready documents and their user references.
      const homes = loaded.supplier_profiles.filter(row => row.home_printer).map(row => row.user_id);
      if (homes.length) {
        await read('files', "WHERE file_id = ANY($1::text[]) OR (owner_id = ANY($2::text[]) AND purpose = 'verification_document')",
          [loaded.files.map(row => row.file_id), homes]);
        await read('file_references', 'WHERE file_id = ANY($1::text[])', [loaded.files.map(row => row.file_id)]);
      }
      const store = graph.finish();
      store.waitingShopCounts = new Map(rows.map(row => [row.user_id, {
        listingCount: row.listing_count, listingsWaiting: row.waiting, listingsNeedingRevision: row.revisions,
        listingMissingPhoto: row.missing_photo,
      }]));
      return store;
    }
    if (isShopMapVisibilityPath(pathname)) {
      const staff = loaded.user_role_memberships.some(m => ['ops_admin', 'super_admin'].includes(m.role));
      if (!staff) return graph.finish();
      const reviewOnly = isTestOperationsUser(graph.finish(), ids[0]);
      const segment = pathname.split('/').length === 5 ? pathname.split('/')[3] : null;
      let supplierId = null;
      try { supplierId = segment ? sqlReadText(decodeURIComponent(segment)) : null; } catch { return graph.finish(); }
      if (segment && supplierId == null) return graph.finish();
      await read('supplier_profiles', supplierId ? 'WHERE user_id=$1' : '', supplierId ? [supplierId] : []);
      if (!supplierId) await readCatalogueGraph(graph, ids, { supplierIds: loaded.supplier_profiles.map(row => row.user_id), ratings: false });
      if (supplierId) await read('audit_log', `WHERE action='shop_map_visibility.update' AND entity_id=$1
        ${reviewOnly ? 'AND actor_id IN (SELECT id FROM users WHERE review_data OR id=ANY($2::text[]))' : ''}
        ORDER BY at DESC, position DESC LIMIT 100`, reviewOnly ? [supplierId, ids] : [supplierId]);
      if (reviewOnly) await read('users', 'WHERE id=ANY($1::text[])', [[
        ...ids, ...loaded.supplier_profiles.map(row => row.user_id), ...loaded.audit_log.map(row => row.actor_id),
      ]]);
      return graph.finish();
    }
    // These handlers query their own legal/chat rows. They need only the
    // current caller's membership context from the compatibility graph.
    if (['/me/legal/pending', '/support-chat/me', '/api/support-chat/me'].includes(pathname)) return graph.finish();
    if (pathname === '/devices') {
      await read('device_tokens', 'WHERE user_id = ANY($1::text[])', [ids]);
      return graph.finish();
    }
    if (pathname === '/me/memberships') {
      const matched = ids.length ? (await database.query("SELECT organization_user_id FROM member_list_entries WHERE matched_client_id = ANY($1::text[]) AND status = 'open'", [ids])).rows : [];
      if (ids.length) await readMemberPerkContext(graph, ids[0], { all: true, also: matched.map(row => row.organization_user_id) });
      return graph.finish();
    }
    if (pathname === '/season-windows') {
      await read('season_windows', 'WHERE end_date >= $1::date', [manilaDate(at)]);
      return graph.finish();
    }
    if (pathname === '/featured-prints') {
      await read('platform_settings', 'WHERE singleton');
      const configured = loaded.platform_settings[0]?.settings?.featuredPrints?.catalogItemIds;
      const itemIds = Array.isArray(configured) ? configured.filter(id => typeof id === 'string' && !id.includes('\0')) : [];
      // Reuse the catalogue's approved-snapshot, eligibility and photo graph;
      // unrelated listings, orders and ratings are not part of these cards.
      await readCatalogueGraph(graph, ids, { itemIds, ratings: false, listingOnly: true });
      return graph.finish();
    }
    if (BASKET_READ.test(pathname)) return readBasketGraph(database, graph, ids, pathname, searchParams, { role, includeReviewData });
    if (isStaffDeskRead(pathname)) {
      if (pathname === '/staff/me' && sessionHash) await read('audit_log', "WHERE actor_id = ANY($1::text[]) AND action = 'staff.sign_in' AND data->'detail'->>'sessionHash' = $2 LIMIT 1", [ids, sessionHash]);
      return readStaffDesk(database, graph, ids, pathname, searchParams, { role, readIdentity, readCatalogItemContext, readCatalogueGraph, parseStaffCatalogQuery, newGraph: () => readGraph(database), readRiderStarterContext });
    }
    if (OPS_QUEUE_READ.test(pathname)) return readOperationsQueue(graph, ids, pathname, searchParams, role);
    if (USER_READ.test(pathname)) return readUserDirectory(database, graph, ids, pathname, searchParams, role);
    if (AUDIT_READ.test(pathname)) {
      if (pathname !== '/audit') await read('orders', 'WHERE id = $1', [pathname.split('/')[2]]);
      return graph.finish();
    }
    if (STAFF_ITEM_READ.test(pathname)) {
      let itemId;
      try { itemId = decodeURIComponent(pathname.split('/')[3]); } catch {
        // The legacy handler decodes inside find(): an empty catalogue returns
        // 404, a populated one validates the path after staff authorization.
        await read('supplier_catalog_items', 'LIMIT 1');
        return graph.finish();
      }
      await read('supplier_catalog_items', 'WHERE id = $1', [sqlReadText(itemId)]);
      await readCatalogItemContext(graph, ids);
      // Review-only views test service and child-owner references too.
      await readIdentity(graph, loaded.users.map(row => row.id));
      return graph.finish();
    }
    if (pathname === '/me/files') return readSavedFilesGraph(database, graph, ids, searchParams);
    if (isOwnCatalogReadPath(pathname)) return readOwnCatalogueRoute(database, graph, ids, pathname, searchParams, role);
    const scopedArtwork = EXPRESS_SHOP_ARTWORK_ROUTE.exec(pathname);
    if (scopedArtwork) return readFileGraph(graph, ids, `/files/${scopedArtwork[2]}/download-url`);
    if (FILE_READ.test(pathname)) return readFileGraph(graph, ids, pathname);
    if (MATCH_READ_PATHS.has(pathname)) return readMatchGraph(graph, ids, pathname, searchParams, { linkedOwner, at });
    if (isCartReadPath(pathname)) return readCartGraph(graph, ids, pathname, { linkedOwner });
    if (QUOTE_READ.test(pathname)) return readQuoteGraph(graph, ids, pathname, status);
    if (pathname === '/dispatch/offers' || pathname === '/orders' || pathname === '/jobs' || ORDER_DETAIL_READ.test(pathname)) {
      return readOrderGraph(database, graph, pathname, { role, includeReviewData, searchParams });
    } else if (pathname === '/me/rider/payout-account') {
      if (loaded.user_role_memberships.some(row => row.role === 'rider')) {
        await readRiderStarterContext(database, graph, ids, { orderHistory: false });
      }
    } else if (pathname === '/me/home-summary' || pathname === '/me/express-guide') {
      await readClientHomeGraph(graph, ids);
    } else if (pathname === '/me/surveys') {
      // publicSurvey for each of the client's orders: the client Home facts
      // (tester missions and rewards) plus every survey row of the client and
      // its reward voucher, and the survey launch time.
      await readClientHomeGraph(graph, ids, { surveys: true });
      // The response privacy masks names around a home printshop's orders.
      const suppliers = [...new Set(loaded.orders.map(row => row.supplier_id).filter(Boolean))];
      if (hasHomePrinterFacts(loaded.orders) || (await database.query(`SELECT 1 FROM supplier_profiles
        WHERE user_id = ANY($1::text[]) AND home_printer IS NOT NULL LIMIT 1`, [suppliers])).rowCount) return loadReadOnlyStore(database);
      await inHeapOrder(database, 'orders', loaded.orders);
      return graph.finish({ surveyLaunchedAt: (await database.query('SELECT launched_at FROM survey_launch WHERE singleton')).rows[0]?.launched_at || null });
    } else if (pathname.startsWith('/auth/me') || pathname === '/me') {
      await read('platform_settings', 'WHERE singleton');
      for (const name of ['client_profiles', 'supplier_profiles', 'rider_profiles', 'organization_accounts']) await read(name, 'WHERE user_id = ANY($1::text[])', [ids]);
      if (loaded.organization_accounts.length && pathname === '/auth/me/client') await read('organization_partners', 'WHERE user_id = ANY($1::text[])', [ids]);
      if (pathname === '/auth/me/rider') await readRiderStarterContext(database, graph, ids);
      else await read('rider_documents', 'WHERE rider_id = ANY($1::text[])', [ids]);
      if (pathname === '/auth/me/supplier') {
        await readCatalogueGraph(graph, ids, { supplierIds: ids, ratings: false });
        await read('orders', 'WHERE supplier_id = ANY($1::text[])', [ids]);
        await read('payout_milestones', 'WHERE order_id = ANY($1::text[])', [loaded.orders.map(r=>r.id)]);
        await read('supplier_services', 'WHERE supplier_id = ANY($1::text[])', [ids]);
        await read('supplier_service_price_tiers', 'WHERE supplier_service_id = ANY($1::text[])', [loaded.supplier_services.map(row => row.id)]);
        await read('supplier_service_file_formats', 'WHERE supplier_service_id = ANY($1::text[])', [loaded.supplier_services.map(row => row.id)]);
        for (const name of ['taxonomy_categories', 'taxonomy_category_aliases']) await read(name, '');
      }
      if (pathname !== '/me' && sessionHash) await read('audit_log', "WHERE actor_id = ANY($1::text[]) AND action = 'staff.sign_in' AND data->'detail'->>'sessionHash' = $2 LIMIT 1", [ids, sessionHash]);
    } else if (pathname === '/ops/colour-price-checks') {
      await read('client_cart_lines', `WHERE cart_id IN (SELECT id FROM client_carts WHERE state = 'draft')
        AND catalog_item_id IN (SELECT id FROM supplier_catalog_items
          WHERE priced_by_colour OR approved_snapshot #> '{item,pricedByColour}' = 'true'::jsonb)`);
      await read('client_carts', 'WHERE id = ANY($1::text[])', [loaded.client_cart_lines.map(row => row.cart_id)]);
      await read('supplier_catalog_items', 'WHERE id = ANY($1::text[])', [loaded.client_cart_lines.map(row => row.catalog_item_id)]);
      await readCatalogItemContext(graph, [...ids, ...loaded.client_carts.map(row => row.client_id)]);
      const fileIds = graph.finish().cartLines.flatMap(artworkFileIdsFor);
      await read('files', 'WHERE file_id = ANY($1::text[])', [[...fileIds, ...loaded.supplier_catalog_item_photos.map(row => row.file_id)]]);
    } else if (pathname === '/ops/catalog-reviews') {
      await readCatalogReviewPage(graph, { ids, after, status });
    } else if (pathname === '/ops/shop-failures') {
      await read('orders', `WHERE ${HAS_SHOP_FAILURES}`);
      await read('users', 'WHERE id = ANY($1::text[])', [[...new Set([...ids, ...loaded.orders.flatMap(row => [row.client_id, row.supplier_id, row.rider_id]).filter(Boolean)])]]);
    } else if (pathname === '/settings') {
      await read('platform_settings', 'WHERE singleton');
      await read('files', 'WHERE file_id = $1', [loaded.platform_settings[0]?.settings?.paymentQrFileId || null]);
      await read('file_references', 'WHERE file_id = $1', [loaded.platform_settings[0]?.settings?.paymentQrFileId || null]);
    } else if (pathname === '/taxonomy') {
      for (const name of ['taxonomy_categories', 'taxonomy_category_aliases', 'taxonomy_subcategories', 'taxonomy_materials', 'taxonomy_finishes']) await read(name, '');
    } else if (pathname === '/zones') await read('zones', '');
    else if (pathname === '/catalog') await read('catalog_products', '');
    // /ops/early-access reads its own tables over SQL: the graph is the
    // caller's identity only. Setup requests are a small table the route
    // filters itself; review-only operators also need each supplier's row.
    else if (pathname === '/ops/product-setup-requests') {
      await read('product_setup_requests', '');
      await read('users', 'WHERE id = ANY($1::text[])', [[...new Set([...ids, ...loaded.product_setup_requests.map(row => row.supplier_id)])]]);
    }
    else if (pathname === '/ops/product-type-requests') {
      // The existing route owns validation and the public cursor contract.
      // Review-only operators filter out requests from unmarked suppliers.
      const reviewOnly = isTestOperationsUser(graph.finish(), ids[0]);
      await read('product_type_requests', `WHERE id > $1 COLLATE "C" AND ($2::text IS NULL OR status = $2) ${reviewOnly ? 'AND supplier_id IN (SELECT id FROM users WHERE review_data)' : ''} ORDER BY id COLLATE "en-x-icu" LIMIT 51`, [after, status]);
      const owners = [...new Set([...ids, ...loaded.product_type_requests.map(row => row.supplier_id)])];
      await read('users', 'WHERE id = ANY($1::text[])', [owners]);
    }
    return graph.finish();
  });
}

/** Client Home smart tile (docs/CLIENT_HOME_API.md): the caller's own orders and
 * mission facts plus the vouchers their tester rewards reference. No inbox, audit,
 * ping, push or other clients' history; constant under unrelated growth.
 */
async function readClientHomeGraph(graph, ids, { surveys = false } = {}) {
  const { loaded, read } = graph;
  await Promise.all([
    read('platform_settings', 'WHERE singleton'),
    read('client_profiles', 'WHERE user_id = ANY($1::text[])', [ids]),
    read('founding_testers', 'WHERE client_id = ANY($1::text[])', [ids]),
    read('tester_rewards', 'WHERE client_id = ANY($1::text[]) OR inviter_id = ANY($1::text[])', [ids]),
    read('tester_tracking', 'WHERE client_id = ANY($1::text[])', [ids]),
    read('orders', 'WHERE client_id = ANY($1::text[])', [ids]),
    read('client_carts', 'WHERE client_id = ANY($1::text[])', [ids]),
  ]);
  const orders = loaded.orders.map(row => row.id);
  const voucherIds = [...new Set([
    ...loaded.tester_rewards.flatMap(row => [row.voucher_id, row.inviter_voucher_id]),
    ...loaded.founding_testers.map(row => row.reward_voucher_id),
  ].filter(Boolean))];
  await Promise.all([
    ...['order_payments', 'order_line_items', 'issues', 'refund_settlements'].map(name => read(name, 'WHERE order_id = ANY($1::text[])', [orders])),
    ...(surveys ? [
      read('refund_requests', 'WHERE order_id = ANY($1::text[])', [orders]),
      read('order_surveys', 'WHERE order_id = ANY($1::text[]) OR client_id = ANY($2::text[])', [orders, ids]),
    ] : [
      read('order_surveys', 'WHERE order_id = ANY($1::text[])', [orders]),
    ]),
    read('client_cart_lines', 'WHERE cart_id = ANY($1::text[])', [loaded.client_carts.map(row => row.id)]),
  ]);
  const allVoucherIds = surveys
    ? [...new Set([...voucherIds, ...loaded.order_surveys.map(row => row.reward_voucher_id).filter(Boolean)])]
    : voucherIds;
  await read('vouchers', 'WHERE id = ANY($1::text[]) AND client_id = ANY($2::text[])', [allVoucherIds, ids]);
  await readVoucherContext(graph);
}

async function readVoucherContext({ loaded, read }) {
  await read('voucher_campaigns', 'WHERE id = ANY($1::text[])', [loaded.vouchers.map(row => row.campaign_id)]);
  await read('voucher_reservations', "WHERE voucher_id = ANY($1::text[]) AND status = 'reserved'", [loaded.vouchers.map(row => row.id)]);
}

/** Client bootstrap's read/probe facts, never a writable compatibility graph.
 * Global invitation matching is existing bootstrap behaviour: only unresolved
 * invitations and their identity/attribution facts are needed to test for work.
 */
export async function loadClientBootstrapStore(database, clientId) {
  return database.snapshot(async () => {
    const graph = readGraph(database), { loaded, read } = graph;
    await readIdentity(graph, [clientId]);
    await read('platform_settings', 'WHERE singleton');
    for (const name of ['client_profiles', 'supplier_profiles', 'rider_profiles', 'organization_accounts']) await read(name, 'WHERE user_id = $1', [clientId]);
    if (loaded.organization_accounts.length) await read('organization_partners', 'WHERE user_id = $1', [clientId]);
    await read('rider_documents', 'WHERE rider_id = $1', [clientId]);
    await read('founding_testers', 'WHERE client_id = $1', [clientId]);
    await read('tester_rewards', 'WHERE client_id = $1', [clientId]);
    await read('tester_tracking', 'WHERE client_id = $1', [clientId]);
    await read('orders', 'WHERE client_id = $1', [clientId]);
    const orders = loaded.orders.map(row => row.id);
    for (const name of ['order_payments', 'order_line_items', 'issues', 'refund_settlements', 'order_surveys']) await read(name, 'WHERE order_id = ANY($1::text[])', [orders]);
    await read('client_carts', 'WHERE client_id = $1', [clientId]);
    await read('client_cart_lines', 'WHERE cart_id = ANY($1::text[])', [loaded.client_carts.map(row => row.id)]);
    await read('tester_invites', 'WHERE client_id IS NULL OR client_id = $1', [clientId]);
    await read('promotion_invites', "WHERE status = 'invited'");
    const emails = [...new Set([...loaded.tester_invites.filter(row => !row.client_id), ...loaded.promotion_invites.filter(row => !row.client_id)].map(row => row.email))];
    const owners = [...new Set([clientId, ...loaded.tester_invites.map(row => row.inviter_id), ...loaded.promotion_invites.map(row => row.client_id)].filter(Boolean))];
    // Keep unusual Unicode/whitespace emails as candidates for the JS matching
    // policy: PostgreSQL lower/btrim need not have JavaScript's exact semantics.
    await read('users', `WHERE id = ANY($1::text[]) ${emails.length ? "OR lower(btrim(email)) = ANY($2::text[]) OR email ~ '[^!-~]'" : ''}`, emails.length ? [owners, emails] : [owners]);
    const identities = loaded.users.map(row => row.id);
    await read('user_role_memberships', 'WHERE user_id = ANY($1::text[])', [identities]);
    // Retain attributed rows too: both policies reject duplicate attribution.
    await read('tester_invites', 'WHERE client_id IS NULL OR client_id = ANY($1::text[])', [identities]);
    await read('promotion_invites', "WHERE status = 'invited' OR client_id = ANY($1::text[])", [identities]);
    const rewardVoucher = loaded.founding_testers[0]?.reward_voucher_id || null;
    await read('vouchers', `WHERE id = $1 OR (client_id = ANY($2::text[]) AND promotion_kind IN ('founding', 'friend_pass'))`, [rewardVoucher, identities]);
    await read('voucher_campaigns', 'WHERE id = ANY($1::text[])', [loaded.vouchers.map(row => row.campaign_id)]);
    await read('voucher_reservations', "WHERE voucher_id = $1 AND status = 'reserved'", [rewardVoucher]);
    await read('promotion_settings', "WHERE id = 'launch'");
    return graph.finish();
  });
}

// The shared HTTP privacy filter also masks old home names copied into notice
// text. Include only homes that a notice or its parent order can identify.
async function readInboxHomePrivacy(graph, userId) {
  const { read, loaded } = graph;
  const pageOrders = loaded.orders;
  const orderIds = pageOrders.map(row => row.id);
  const subjects = [...new Set([userId, ...loaded.notifications.map(row => row.id),
    ...loaded.orders.map(row => row.supplier_id)].filter(Boolean))];
  await read('supplier_profiles', 'WHERE user_id=ANY($1::text[])', [subjects]);
  const homes = loaded.supplier_profiles.filter(row => row.home_printer).map(row => row.user_id);
  if (homes.length) {
    await read('users', 'WHERE id=ANY($1::text[])', [[...loaded.users.map(row => row.id), ...homes]]);
  }
  const snapshots = subjects.map(supplierId => JSON.stringify([{supplierId}]));
  // Other orders contribute only historical redaction text and pickup labels.
  await read('orders', `WHERE NOT (id=ANY($1::text[])) AND (supplier_id=ANY($2::text[])
    OR (data ?| ARRAY['homePrinter','homePrinterHistory'] AND
       (COALESCE(data->'homePrinterHistory','[]'::jsonb) || COALESCE(data->'homePrinter','[]'::jsonb)) @> ANY($3::jsonb[])))`,
  [orderIds, homes, snapshots], { select: ['id', 'supplier_id', 'position', 'pickup_lat', 'pickup_lng', 'pickup_label',
    "jsonb_strip_nulls(jsonb_build_object('homePrinter', data->'homePrinter', 'homePrinterHistory', data->'homePrinterHistory')) AS data"] });
  loaded.orders = [...pageOrders, ...loaded.orders];
}

/** Fetch candidates in index order until the existing visibility policy fills a page.
 * Hidden rows never consume a public page slot. The watermark includes deleted
 * notices just as the complete-store inbox does. No audit/ping/outbox history.
 */
export async function loadInboxStore(database, clerkSubject, { limit, role, inboxContext } = {}) {
  return database.snapshot(async () => {
    const graph = readGraph(database), { loaded, read } = graph;
    await read('users', 'WHERE clerk_user_id = $1', [clerkSubject]);
    const userId = loaded.users[0]?.id;
    if (!userId) return graph.finish();
    await readIdentity(graph, [userId]);
    let personalTeamInbox = false;
    if (inboxContext) {
      // A membership at another shop does not select that shop on a personal
      // client request. Check the device binding in the same snapshot as its page.
      const { rows: [context] } = await database.query(`SELECT
        EXISTS (SELECT 1 FROM shop_memberships WHERE user_id=$1
          AND (shop_id<>user_id OR status<>'active' OR role<>'owner')) AS team,
        EXISTS (SELECT 1 FROM shop_worker_sessions WHERE user_id=$1
          AND session_hash=$2 AND expires_at IS NOT NULL) AS bound`, [userId, inboxContext.sessionHash]);
      personalTeamInbox = context.team && loaded.users[0].role === 'client' && (!role || role === 'client')
        && !inboxContext.shopId && loaded.user_role_memberships.every(row => row.role === 'client');
      if (context.bound || inboxContext.hasWorkerToken || (context.team && !personalTeamInbox)) return loadStore(database);
    }
    if (role && !loaded.user_role_memberships.some(row => row.role === role)) return graph.finish();
    const watermark = (await database.query(`SELECT id FROM notifications WHERE user_id=$1 AND ${activeOrderSql('notifications.order_id')}
      ORDER BY position DESC LIMIT 1`, [userId])).rows[0]?.id || null;
    const cap = parseNotificationListLimit(limit), candidates = [];
    let cursor = null, store;
    const columns = [...TABLES.find(table => table.name === 'notifications').columns, 'created_at::text AS cursor_time',
      "created_at <> date_trunc('milliseconds', created_at) AS submillisecond"];
    const after = '(created_at < $2 OR (created_at = $2 AND position > $3))';
    do {
      await read('notifications', `WHERE user_id = $1 AND deleted_at IS NULL
        ${cursor ? 'AND ' + after : ''} ORDER BY created_at DESC, position ASC LIMIT 100`,
      cursor ? [userId, cursor.cursor_time, cursor.position] : [userId], { select: columns });
      const page = loaded.notifications;
      const last = page.at(-1);
      // The compatibility decoder sorts millisecond timestamps, breaking ties by
      // position. Finish a split submillisecond group before choosing the page.
      if (page.length === 100 && page.some(row => row.submillisecond && row.created_at === last.created_at)) {
        await read('notifications', `WHERE user_id=$1 AND deleted_at IS NULL AND ${after}
          AND created_at >= $4 ORDER BY created_at DESC, position ASC`,
        [userId, last.cursor_time, last.position, last.created_at], { select: columns });
        for (const row of loaded.notifications) page.push(row);
      }
      candidates.push(...page);
      loaded.notifications = candidates;
      await readNotificationContext(database, graph, {
        orderIds: candidates.map(row => row.order_id).filter(Boolean),
        caseIds: candidates.map(row => row.data?.approvalCaseId).filter(Boolean),
      });
      store = graph.finish();
      if (store.notifications.filter(row => notificationVisible(store, row, userId, role)).length >= cap || page.length < 100) break;
      cursor = page.at(-1);
    } while (true);
    if (personalTeamInbox) {
      await readInboxHomePrivacy(graph, userId);
      store = graph.finish();
    }
    store.inboxSnapshot = watermark;
    return store;
  });
}

/** Caller-scoped read graph. Keep visibility policy in notifications.js, not SQL. */
export async function loadNotificationStore(database, clerkSubject, { lastEventId = null, replay = false } = {}) {
  return database.snapshot(async () => {
    const graph = readGraph(database);
    const { loaded, read } = graph;
    await read('users', 'WHERE clerk_user_id = $1', [clerkSubject]);
    if (loaded.users.length === 1) {
      const userId = loaded.users[0].id;
      // Include a foreign resume row solely to preserve the stream's 403 vs 409.
      if (replay && lastEventId) {
        const cursor = (await database.query('SELECT user_id, position FROM notifications WHERE id = $1', [lastEventId])).rows[0];
        await read('notifications', 'WHERE (user_id = $1 AND position >= $3) OR id = $2', [userId, lastEventId, cursor?.user_id === userId ? cursor.position : null]);
      } else {
        await read('notifications', 'WHERE user_id = $1 OR id = $2', [userId, lastEventId]);
      }
      const orderIds = [...new Set(loaded.notifications.map(row => row.order_id).filter(Boolean))];
      const caseIds = [...new Set(loaded.notifications.map(row => row.data?.approvalCaseId).filter(Boolean))];
      await read('shop_memberships', 'WHERE user_id = $1', [userId]);
      await read('shop_team_member_settings','WHERE user_id=$1',[userId]);
      const roleUserIds = [...new Set([userId, ...loaded.shop_memberships.map(row => row.shop_id)])];
      await read('user_role_memberships', 'WHERE user_id = ANY($1::text[])', [roleUserIds]);
      await read('approval_cases', 'WHERE user_id = ANY($1::text[]) OR id = ANY($2::text[])', [roleUserIds, caseIds]);
      if (loaded.users[0].review_data) {
        // Test operations inbox visibility checks each case owner's review mark.
        const owners = loaded.approval_cases.map(row => row.user_id).filter(id => id !== userId);
        const table = TABLES.find(table => table.name === 'users');
        loaded.users.push(...(await database.query(`SELECT ${table.columns.join(', ')} FROM users WHERE id = ANY($1::text[])`, [owners])).rows);
      }
      if (orderIds.length) {
        await read('orders', 'WHERE id = ANY($1::text[])', [orderIds]);
        for (const table of ['order_jobs', 'order_payments', 'refund_requests', 'refund_settlements']) {
          await read(table, 'WHERE order_id = ANY($1::text[])', [orderIds]);
        }
        // Dispatch offer visibility uses the current operating calendar and refund holds.
        await read('platform_settings', 'WHERE singleton');
        await readStarterOfferNotificationContext(database, graph);
      }
    }
    return graph.finish();
  });
}

function storeFromRows(loaded, { legalPenaltyGate, surveyLaunchedAt = null, supplierPerformanceLaunchedAt = null, writable = true, baseline = null } = {}) {
  const store = emptyStore();
  store.legalPenaltyGate = legalPenaltyGate;
  loadShopTeamRows(store, loaded);
  loadGroupRows(store, loaded);
  loadVerificationLedgerRows(store, loaded);
  loadShopMoneyRows(store, loaded);
  Object.defineProperty(store,'shopMoneyDeadlines',{value:new Map(loaded.supplier_profiles.filter(row=>Object.hasOwn(row,'shop_money_deadline_at'))
    .map(row=>[row.user_id,row.shop_money_deadline_at])),enumerable:false});
  store.shopFileAccesses = loadFileAccessRows(loaded.shop_file_accesses);
  loadStaffRows(store, loaded);
  loadVoucherRows(store, loaded);
  loadMemberRows(store, loaded);
  loadPerformanceRows(store, loaded);
  loadSurveyRows(store, loaded);
  loadSharingRows(store, loaded);
  loadFoundingTesterRows(store, loaded);
  loadTesterProgramRows(store, loaded);
  loadReferralRows(store, loaded);
  loadCheckoutExitRows(store, loaded);
  loadQuoteRequestRows(store, loaded);
  store.orderFlowRequests = (loaded.order_flow_requests || []).map(row => ({
    ...row.data, id: row.id, clientId: row.client_id, supplierId: row.supplier_id, version: row.version,
    status: row.status, offerMinor: row.offer_minor, unitMinor: row.unit_minor, orderId: row.order_id,
    createdAt: row.created_at, updatedAt: row.updated_at,
  }));
  loadSupplierInvoiceRows(store, loaded);
  loadSampleBatchRows(store, loaded);
  store.surveyLaunchedAt = surveyLaunchedAt;
  store.supplierPerformanceLaunchedAt = supplierPerformanceLaunchedAt;
  store.organizationAccounts = loaded.organization_accounts.map((row) => ({ ...row.data, userId: row.user_id, nameKey: row.name_key, schoolKey: row.school_key }));
  store.organizationEmailChallenges = loaded.organization_email_challenges.map((row) => ({ ...row.data, userId: row.user_id }));
  const settings = loaded.platform_settings[0];
  if (settings) { store.version = settings.version; store.settings = settings.settings; }

  store.seasonWindows = loaded.season_windows.map(row => ({
    id: row.id, name: row.name, startDate: row.start_date, endDate: row.end_date,
    demandLevel: row.demand_level, message: row.message, version: row.version,
    noticeQueuedAt: row.notice_queued_at, createdAt: row.created_at, updatedAt: row.updated_at,
  }));
  store.users = ordered(loaded.users).map((row) => {
    const item = { ...row.data, reviewData: row.review_data === true, id: row.id, clerkUserId: row.clerk_user_id, email: row.email, name: row.name, role: row.role, version: row.version || 1, createdAt: row.created_at };
    present(item, "phone", row.phone); present(item, "accountType", row.account_type); present(item, "orgName", row.org_name); present(item, "verificationStatus", row.verification_status);
    const accountStatus = row.account_status === "suspended" || row.account_status === "removed" ? row.account_status : "active";
    delete item.accountStatusReason;
    delete item.accountStatusAt;
    delete item.accountStatusBy;
    item.accountStatus = accountStatus;
    if (accountStatus !== "active") {
      present(item, "accountStatusReason", row.account_status_reason);
      present(item, "accountStatusAt", row.account_status_at);
      present(item, "accountStatusBy", row.account_status_by);
    }
    if (row.shop_lat != null) item.shop = { lat: row.shop_lat, lng: row.shop_lng, label: row.shop_label };
    delete item.lastAuthenticatedAt;
    if (row.last_authenticated_at) {
      const parsed = row.last_authenticated_at instanceof Date ? row.last_authenticated_at : new Date(row.last_authenticated_at);
      if (Number.isFinite(parsed.getTime())) item.lastAuthenticatedAt = parsed.toISOString();
    }
    return item;
  });
  store.userRoleMemberships = orderedBy(loaded.user_role_memberships, "user_id", "role").map((row) => {
    const item = { userId: row.user_id, role: row.role, createdAt: row.created_at };
    present(item, "createdBy", row.created_by);
    return item;
  });
  store.clientProfiles = orderedBy(loaded.client_profiles, "user_id").map((row) => {
    const item = { userId: row.user_id, clientKind: row.client_kind, themePreference: row.theme_preference ?? "system", updatedAt: row.updated_at };
    present(item, "businessName", row.business_name);
    present(item, "businessNature", row.business_nature);
    present(item, "signupInviterId", row.signup_inviter_id);
    return item;
  });
  store.matchSelections = orderedBy(loaded.client_match_selections, "token_hash").map((row) => ({
    tokenHash: row.token_hash, clientId: row.client_id, requestId: row.request_id,
    expiresAt: row.expires_at, selection: row.selection,
  }));
  store.clientPreferences = orderedBy(loaded.client_match_preferences, "client_id").map((row) => ({
    userId: row.client_id, ranking: row.ranking, version: row.version, updatedAt: row.updated_at,
  }));
  store.clientAddresses = orderedBy(loaded.client_saved_addresses, "client_id", "created_at", "id").map((row) => ({
    id: row.id, clientId: row.client_id, label: row.label, addressLine: row.address_line,
    point: { lat: row.lat, lng: row.lng }, isDefault: row.is_default, version: row.version,
    ...(row.deleted_at ? { deletedAt: row.deleted_at } : {}),
    createdAt: row.created_at, updatedAt: row.updated_at,
  }));
  // Keep private equipment settings out of the shared profile projections.
  store.paperPreferences = Object.fromEntries(loaded.supplier_profiles.filter(row => row.paper_preferences)
    .map(row => [row.user_id, row.paper_preferences]));
  store.supplierProfiles = orderedBy(loaded.supplier_profiles, "user_id").map((row) => {
    const item = { userId: row.user_id, shopName: row.shop_name, contactName: row.contact_name, shop: { lat: row.shop_lat, lng: row.shop_lng, label: row.shop_label }, pickupAvailable: row.pickup_available, expressEnabled: row.express_enabled !== false, version: row.version || 1, updatedAt: row.updated_at };
    if (row.map_visibility_version > 1 || row.visible_to_clients === false || row.visible_to_shops === false || row.visible_to_riders === false) item.mapVisibility = {
      clients: row.visible_to_clients, shops: row.visible_to_shops, riders: row.visible_to_riders, version: row.map_visibility_version,
    };
    if (row.home_printer) { item.homePrinter = row.home_printer; item.supplierType = 'home'; item.barangay = row.home_printer.barangay;
      if(Object.hasOwn(row,'home_verification_types'))Object.defineProperty(item,'homeVerificationTypes',{value:row.home_verification_types||[]});
    }
    if (row.is_closed) item.isClosed = true;
    if (row.availability) item.availability = row.availability;
    // Absent means the shop has not set its own hours and is scheduled against
    // the platform default -- never "open at all times".
    if (row.schedule) item.schedule = row.schedule;
    if (row.week_from_default) item.weekFromDefault = true;
    return item;
  });
  store.supplierSignups=loaded.supplier_signups.map(s=>({clerkUserId:s.clerk_user_id,supplierId:s.supplier_id,version:s.version,steps:s.steps,updatedAt:s.updated_at}));
  store.supplierPayoutPolicies=loaded.supplier_payout_policies.map(p=>({supplierId:p.supplier_id,holder:p.holder,consent:p.consent,pausedUntil:p.paused_until,updatedAt:p.updated_at}));
  store.shopLeaderboardMonths=loaded.shop_leaderboard_months.map(row=>({...row.data,month:row.month,closedAt:row.closed_at}));
  store.shopTopStickers=loaded.shop_top_stickers.map(row=>({month:row.month,supplierId:row.supplier_id,
    deliveredAt:row.delivered_at,deliveredBy:row.delivered_by}));
  store.shopReviews = orderedBy(loaded.shop_reviews, "supplier_id", "created_at", "id").map((row) => ({
    id: row.id,
    orderId: row.order_id,
    supplierId: row.supplier_id,
    clientId: row.client_id,
    qualityStars: row.quality_stars,
    speedStars: row.speed_stars,
    valueStars: row.value_stars,
    comment: row.comment,
    tags: row.tags || [],
    createdAt: row.created_at,
  }));
  store.supplierPaymentTerms = orderedBy(loaded.supplier_payment_terms, "supplier_id").map((row) => ({
    supplierId: row.supplier_id,
    deliveryDownpaymentRateBps: row.delivery_downpayment_rate_bps,
    pickupFullOnlineEnabled: row.pickup_full_online_enabled,
    pickupDownpaymentStoreEnabled: row.pickup_downpayment_store_enabled,
    pickupDownpaymentRateBps: row.pickup_downpayment_rate_bps,
    version: row.version || 1,
    updatedAt: row.updated_at,
  }));
  store.riderProfiles = orderedBy(loaded.rider_profiles, "user_id").map((row) => {
    const item = { userId: row.user_id, vehicleType: row.vehicle_type, plateNumber: row.plate_number, version: row.version || 1, updatedAt: row.updated_at };
    present(item, "licenseNumber", row.license_number);
    return item;
  });
  store.riderPayoutAccounts = loaded.rider_payout_accounts.map(row => ({
    riderId: row.rider_id, qrFileId: row.qr_file_id, accountName: row.account_name,
    holder: row.holder, consentWording: row.consent_wording, version: row.version, updatedAt: row.updated_at,
  }));
  store.approvalCases = orderedBy(loaded.approval_cases, "created_at", "id").map((row) => {
    const item = { id: row.id, userId: row.user_id, kind: row.kind, status: row.status, version: row.version, applicationRevision: row.application_revision, createdAt: row.created_at, updatedAt: row.updated_at };
    if (row.business_permit_required) item.businessPermitRequired = true;
    if (Object.keys(row.rider_review || {}).length) item.riderReview = row.rider_review;
    present(item, "submittedAt", row.submitted_at);
    present(item, "decidedAt", row.decided_at);
    present(item, "decidedBy", row.decided_by);
    present(item, "rejectionReason", row.rejection_reason);
    present(item, "suspensionReason", row.suspension_reason);
    return item;
  });
  store.approvalCaseEvents = orderedBy(loaded.approval_case_events, "created_at", "id").map((row) => {
    const item = { id: row.id, approvalCaseId: row.approval_case_id, applicationRevision: row.application_revision, toStatus: row.to_status, actorKind: row.actor_kind, requestId: row.request_id, snapshot: row.snapshot, createdAt: row.created_at };
    present(item, "fromStatus", row.from_status);
    present(item, "actorUserId", row.actor_user_id);
    present(item, "reason", row.reason);
    return item;
  });
  store.catalog = ordered(loaded.catalog_products).map((row) => ({ ...row.data, id: row.id, name: row.name, family: row.family, basePriceMinor: row.base_price_minor, unit: row.unit }));
  store.taxonomy.categories = ordered(loaded.taxonomy_categories).map((row) => ({ ...row.data, id: row.id, code: row.code, name: row.name, active: row.active, sortOrder: row.sort_order }));
  store.taxonomy.categoryAliases = ordered(loaded.taxonomy_category_aliases).map((row) => ({ ...row.data, code: row.code, categoryCode: row.category_code }));
  store.taxonomy.subcategories = ordered(loaded.taxonomy_subcategories).map((row) => ({ ...row.data, id: row.id, code: row.code, categoryCode: row.category_code, name: row.name, active: row.active, sortOrder: row.sort_order }));
  store.taxonomy.materials = ordered(loaded.taxonomy_materials).map((row) => ({ ...row.data, id: row.id, code: row.code, name: row.name, categoryCodes: row.category_codes, active: row.active }));
  store.taxonomy.finishes = ordered(loaded.taxonomy_finishes).map((row) => ({ ...row.data, id: row.id, code: row.code, name: row.name, categoryCodes: row.category_codes, active: row.active }));
  store.zones = ordered(loaded.zones).map((row) => ({ ...row.data, id: row.id, code: row.code, name: row.name, active: row.active }));
  store.supplierServices = ordered(loaded.supplier_services).map((row) => {
    const item = {
      ...row.data, id: row.id, supplierId: row.supplier_id, categoryCode: row.category_code, state: row.state,
      referenceRateMinor: row.reference_rate_minor, ...(row.turnaround_days == null ? {} : { turnaroundDays: row.turnaround_days }), ...(row.turnaround_minutes == null ? {} : { turnaroundMinutes: row.turnaround_minutes }), turnaroundHours: row.turnaround_hours,
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
    present(item, "pricingBasis", row.pricing_basis);
    present(item, "standardTurnaroundHours", row.standard_turnaround_hours);
    present(item, "standardTurnaroundDays", row.standard_turnaround_days);
    present(item, "standardTurnaroundMinutes", row.standard_turnaround_minutes);
    if (row.rush_enabled) {
      item.rushEnabled = true;
      present(item, "rushTurnaroundHours", row.rush_turnaround_hours);
      present(item, "rushTurnaroundDays", row.rush_turnaround_days);
      present(item, "rushTurnaroundMinutes", row.rush_turnaround_minutes);
      present(item, "rushPriceMinor", row.rush_price_minor);
    }
    if (row.version != null) item.version = row.version;
    return item;
  });
  store.supplierServiceStops = orderedBy(loaded.supplier_service_stops, "supplier_id").map((row) => ({
    supplierId: row.supplier_id, supplierServiceId: row.supplier_service_id ?? null, stoppedAt: row.stopped_at, stoppedBy: row.stopped_by,
    reason: row.reason, clearedAt: row.cleared_at, clearedBy: row.cleared_by,
  }));
  store.supplierServicePriceTiers = orderedBy(loaded.supplier_service_price_tiers, "supplier_service_id", "sort_order", "id").map((row) => ({
    id: row.id, supplierServiceId: row.supplier_service_id, tierCode: row.tier_code, colorTier: row.color_tier,
    minQuantity: row.min_quantity, maxQuantity: row.max_quantity, unitPriceMinor: row.unit_price_minor, sortOrder: row.sort_order,
  }));
  store.acceptedFileFormats = orderedBy(loaded.accepted_file_formats, "code").map((row) => ({
    code: row.code, displayName: row.display_name, inputKind: row.input_kind,
    extensions: row.extensions || [], mimeTypes: row.mime_types || [], active: row.active,
  }));
  store.supplierServiceFileFormats = orderedBy(loaded.supplier_service_file_formats, "supplier_service_id", "format_code").map((row) => ({
    supplierServiceId: row.supplier_service_id, formatCode: row.format_code,
  }));
  store.supplierScanCopyServices = orderedBy(loaded.supplier_scan_copy_services, "supplier_id", "supplier_service_id", "id").map((row) => ({
    id: row.id,
    supplierId: row.supplier_id,
    supplierServiceId: row.supplier_service_id,
    enabled: row.enabled === true,
    maxScanWidthMm: row.max_scan_width_mm,
    scanFeesMinor: row.scan_fees_minor || {},
    version: row.version || 1,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
  store.productTypeRequests = loaded.product_type_requests.map(row => ({ id: row.id, supplierId: row.supplier_id,
    categoryCode: row.category_code, name: row.name, description: row.description, status: row.status, reason: row.reason,
    productTypeCode: row.product_type_code, version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
    reviewedAt: row.reviewed_at, reviewedBy: row.reviewed_by }));
  store.productTemplates = loaded.product_templates.map(row => ({ ...row.data, id: row.id, subcategoryCode: row.subcategory_code, active: row.active, version: row.version }));
  store.addProductsServices = loaded.add_products_services.map(row => ({ ...row.data, id: row.id, subcategoryCode: row.subcategory_code, active: row.active, version: row.version, seededVersion: row.seeded_version ?? null }));
  store.productSetupRequests = loaded.product_setup_requests.map(row => ({ ...row.data, id: row.id, supplierId: row.supplier_id, kind: row.kind, status: row.status, version: row.version, createdAt: row.created_at, updatedAt: row.updated_at }));
  store.catalogItems = orderedBy(loaded.supplier_catalog_items, "supplier_id", "sort_order", "id").map((row) => {
    const item = {
      id: row.id, supplierId: row.supplier_id, supplierServiceId: row.supplier_service_id,
      reviewStatus: row.review_status, reviewReason: row.review_reason, reviewedAt: row.reviewed_at,
      reviewedBy: row.reviewed_by, approvedSnapshot: row.approved_snapshot,
      subcategoryCode: row.subcategory_code, name: row.name, description: row.description,
      basePriceMinor: row.base_price_minor, pricingUnit: row.pricing_unit, packageQty: row.package_qty,
      measureUnit: row.measure_unit,
      minimumWidthMilli: row.minimum_width_milli, minimumHeightMilli: row.minimum_height_milli,
      minimumLengthMilli: row.minimum_length_milli, minimumOrderQuantity: row.minimum_order_quantity,
      printerMaxWidthFeet: row.printer_max_width_feet,
      printLayouts: row.print_layouts || [],
      pricedByColour: row.priced_by_colour === true, oneColour: row.one_colour === true,
      ...(expressPricingFromRows(loaded,row.id) ? {expressPricing:expressPricingFromRows(loaded,row.id)} : {}),
      colourPricing: colourPricingFromRows(loaded,row.id),
      express: row.express === true,
      ...(row.signup_document_standard ? {signupDocumentStandard:true} : {}),
      ...(row.shop_base_price_set ? { shopBasePriceSet: true } : {}),
      sampleAvailable: row.sample_available === true,
      samplePriceMinor: row.sample_price_minor ?? null,
      productionTimeReviewReasons: row.production_time_review_reasons || [],
      turnaroundMode: row.turnaround_mode, ...(row.turnaround_days == null ? {} : { turnaroundDays: row.turnaround_days }), ...(row.turnaround_minutes == null ? {} : { turnaroundMinutes: row.turnaround_minutes }), turnaroundHours: row.turnaround_hours,
      minimumTurnaroundDays: row.minimum_turnaround_days ?? undefined, ...(row.minimum_turnaround_minutes == null ? {} : { minimumTurnaroundMinutes: row.minimum_turnaround_minutes }), minimumTurnaroundHours: row.minimum_turnaround_hours ?? null,
      fileFormatMode: row.file_format_mode, active: row.active, sortOrder: row.sort_order,
      version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
    };
    present(item, "templateData", row.template_data);
    present(item, "unitName", row.unit_name);
    present(item, "readyByClose", row.ready_by_close === true ? true : null);
    present(item, "suspendReason", row.suspend_reason);
    present(item, "suspendedAt", row.suspended_at);
    present(item, "suspendedBy", row.suspended_by);
    present(item, "quoteRequestId", row.quote_request_id);
    present(item, "quoteClientId", row.quote_client_id);
    return item;
  });
  store.catalogOptionGroups = orderedBy(loaded.supplier_catalog_option_groups, "catalog_item_id", "sort_order", "id").map((row) => ({
    id: row.id, catalogItemId: row.catalog_item_id, name: row.name, kind: row.kind, helpText: row.help_text,
    required: row.required, selectionMode: row.selection_mode, sortOrder: row.sort_order,
    version: row.version, createdAt: row.created_at, updatedAt: row.updated_at,
  }));
  store.catalogOptions = orderedBy(loaded.supplier_catalog_options, "option_group_id", "sort_order", "id").map((row) => ({
    id: row.id, optionGroupId: row.option_group_id, label: row.label,
    priceModifierMinor: row.price_modifier_minor, priceMultiplierBps: row.price_multiplier_bps,
    specBinding: row.spec_binding,
    active: row.active, sortOrder: row.sort_order, createdAt: row.created_at, updatedAt: row.updated_at,
  }));
  store.catalogPriceTiers = orderedBy(loaded.supplier_catalog_price_tiers, "catalog_item_id", "min_quantity", "id").map((row) => ({
    id: row.id, catalogItemId: row.catalog_item_id, minQuantity: row.min_quantity,
    unitPriceMinor: row.unit_price_minor, createdAt: row.created_at, updatedAt: row.updated_at,
  }));
  store.catalogSpeedTiers = orderedBy(loaded.supplier_catalog_speed_tiers, "catalog_item_id", "turnaround_hours", "id").map((row) => ({
    id: row.id, catalogItemId: row.catalog_item_id, label: row.label,
    ...(row.turnaround_days == null ? {} : { turnaroundDays: row.turnaround_days }), ...(row.turnaround_minutes == null ? {} : { turnaroundMinutes: row.turnaround_minutes }), turnaroundHours: row.turnaround_hours, priceMinor: row.price_minor, surchargeMinor: row.surcharge_minor,
    sortOrder: row.sort_order, createdAt: row.created_at, updatedAt: row.updated_at,
  }));
  store.catalogItemFileFormats = orderedBy(loaded.supplier_catalog_item_file_formats, "catalog_item_id", "format_code").map((row) => ({
    catalogItemId: row.catalog_item_id, formatCode: row.format_code,
  }));
  store.catalogPrepSteps = orderedBy(loaded.supplier_catalog_prep_steps, "catalog_item_id", "sort_order", "id").map((row) => ({
    id: row.id, catalogItemId: row.catalog_item_id, sortOrder: row.sort_order,
    title: row.title, body: row.body, createdAt: row.created_at, updatedAt: row.updated_at,
  }));
  store.listingStarters = orderedBy(loaded.listing_starters, "subcategory_code", "id").map((row) => ({
    id: row.id, subcategoryCode: row.subcategory_code, name: row.name,
    defaultPricingUnit: row.default_pricing_unit, defaultPackageQty: row.default_package_qty,
    defaultTurnaroundDays: row.default_turnaround_days ?? undefined, ...(row.default_turnaround_minutes == null ? {} : { defaultTurnaroundMinutes: row.default_turnaround_minutes }), defaultTurnaroundHours: row.default_turnaround_hours, defaultFormatCodes: row.default_format_codes || [],
  }));
  store.listingStarterGroups = orderedBy(loaded.listing_starter_groups, "starter_id", "sort_order", "id").map((row) => ({
    id: row.id, starterId: row.starter_id, name: row.name, kind: row.kind, helpText: row.help_text,
    required: row.required, sortOrder: row.sort_order,
  }));
  store.listingStarterOptions = orderedBy(loaded.listing_starter_options, "starter_group_id", "sort_order", "id").map((row) => ({
    id: row.id, starterGroupId: row.starter_group_id, label: row.label,
    priceModifierMinor: row.price_modifier_minor,
    priceMultiplierBps: row.price_multiplier_bps ?? null,
    specBinding: row.spec_binding, sortOrder: row.sort_order,
  }));
  store.baskets = loaded.order_baskets.map((row) => ({ id: row.id, clientId: row.client_id,
    receiptOrderId: row.receipt_order_id, totalMinor: row.total_minor, deadline: row.deadline,
    ...(row.pickup_fee_minor != null ? { pickupFeeMinor: row.pickup_fee_minor } : {}),
    fulfillmentMode: row.fulfillment_mode, payment: row.payment, createdAt: row.created_at, updatedAt: row.updated_at,
    orderIds: loaded.order_basket_groups.filter((group) => group.basket_id === row.id)
      .sort((a, b) => a.position - b.position).map((group) => group.order_id),
  }));
  store.carts = orderedBy(loaded.client_carts, "client_id", "created_at", "id").map((row) => {
    const item = {
      id: row.id, clientId: row.client_id, state: row.state, version: row.version,
      serviceLevel: row.service_level, fulfillmentMode: row.fulfillment_mode,
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
    present(item, "orderType", row.order_type);
    present(item, "expressLocation", row.express_location);
    present(item, "memberPerkChoice", row.member_perk_choice);
    present(item, "requestFulfillment", row.request_fulfillment);
    present(item, "scheduledFor", row.scheduled_for);
    if (row.default_dropoff_lat != null) item.defaultDropoff = { lat: row.default_dropoff_lat, lng: row.default_dropoff_lng, label: row.default_dropoff_label };
    present(item, "checkedOutOrderId", row.checked_out_order_id);
    present(item, "checkedOutAt", row.checked_out_at);
    present(item, "deadline", row.deadline);
    return item;
  });
  store.cartLines = orderedBy(loaded.client_cart_lines, "cart_id", "sort_order", "id").map((row) => {
    const item = {
      id: row.id, cartId: row.cart_id, supplierId: row.supplier_id, catalogItemId: row.catalog_item_id,
      optionIds: row.option_ids || [], quantity: row.quantity, structuredSpec: row.structured_spec || {},
      sortOrder: row.sort_order, createdAt: row.created_at, updatedAt: row.updated_at,
    };
    present(item, "serviceFeeSnapshot", row.service_fee_snapshot);
    present(item, "speedTierId", row.speed_tier_id);
    if (row.special_instructions) item.specialInstructions = row.special_instructions;
    present(item, "matchDeadline", row.match_deadline);
    present(item, "deadline", row.deadline);
    present(item, "deliveryKey", row.delivery_key);
    present(item, "sample", row.sample);
    present(item, "sampleBatchDraftId", row.sample_batch_draft_id);
    present(item, "sampleBatchPricing", row.sample_batch_pricing);
    present(item, "artworkFileId", row.artwork_file_id);
    present(item, "documentPages", row.document_pages);
    present(item, "expressPrint", row.express_print);
    if (row.artwork_links?.length) item.artworkLinks = row.artwork_links;
    present(item, "artworkAttachments", row.artwork_attachments);
    present(item, "printLayout", row.print_layout);
    present(item, "quantityMode", row.quantity_mode);
    present(item, "colorTargets", row.color_targets);
    present(item, "coverSpine", row.cover_spine);
    present(item, "artworkWarningAcceptances", row.artwork_warning_acceptances);
    present(item, "mockupFileId", row.mockup_file_id);
    present(item, "measurement", readMeasurement(row));
    if (row.dropoff_lat != null) item.dropoff = { lat: row.dropoff_lat, lng: row.dropoff_lng, label: row.dropoff_label };
    return item;
  });
  store.orderJobs = orderedBy(loaded.order_jobs, "order_id", "created_at", "id").map((row) => {
    const item = {
      id: row.id, orderId: row.order_id, supplierId: row.supplier_id, riderId: row.rider_id,
      state: row.state, fulfillmentMode: row.fulfillment_mode,
      pickup: { lat: row.pickup_lat, lng: row.pickup_lng, label: row.pickup_label },
      supplierSubtotalMinor: row.supplier_subtotal_minor,
      deliveryDistanceMeters: row.delivery_distance_meters,
      deliveryFeeMinor: row.delivery_fee_minor,
      ...(row.delivery_fee_minor == null ? {} : deliverySplit(row.delivery_fee_minor, row.rider_commission_bps)),
      estimatedHours: row.estimated_hours,
      ...(row.estimated_production_minutes == null ? {} : { estimatedProductionMinutes: row.estimated_production_minutes }),
      createdAt: row.created_at, updatedAt: row.updated_at,
    };
    if (row.dropoff_lat != null) item.dropoff = { lat: row.dropoff_lat, lng: row.dropoff_lng, label: row.dropoff_label };
    present(item, "scheduledFor", row.scheduled_for);
    present(item, "deadline", row.deadline);
    return item;
  });
  store.orderLineItems = orderedBy(loaded.order_line_items, "order_id", "sort_order", "id").map((row) => ({
    id: row.id, orderId: row.order_id, sourceCatalogItemId: row.source_catalog_item_id,
    sourceSupplierServiceId: row.source_supplier_service_id, itemNameSnapshot: row.item_name_snapshot,
    descriptionSnapshot: row.description_snapshot, pricingBasisSnapshot: row.pricing_basis_snapshot,
    pricingUnitSnapshot: row.pricing_unit_snapshot, packageQtySnapshot: row.package_qty_snapshot,
    ...(row.turnaround_days_snapshot == null ? {} : { turnaroundDaysSnapshot: row.turnaround_days_snapshot, productionDayMinutesSnapshot: row.production_day_minutes_snapshot }),
    ...(row.speed_tier_snapshot == null ? {} : { speedTierSnapshot: row.speed_tier_snapshot }),
    ...(row.turnaround_minutes_snapshot == null ? {} : { turnaroundMinutesSnapshot: row.turnaround_minutes_snapshot }), turnaroundHoursSnapshot: row.turnaround_hours_snapshot, baseUnitPriceMinor: row.base_unit_price_minor,
    effectiveUnitPriceMinor: row.effective_unit_price_minor, quantity: row.quantity,
    lineSubtotalMinor: row.line_subtotal_minor, acceptedFormatCodesSnapshot: row.accepted_format_codes_snapshot,
    ...(row.special_instructions ? { specialInstructions: row.special_instructions } : {}),
    structuredSpecSnapshot: row.structured_spec_snapshot, sortOrder: row.sort_order,
    ...(readMeasurement(row) ? { measurement: readMeasurement(row) } : {}),
    snapshotFinalized: row.snapshot_finalized, createdAt: row.created_at,
    ...(row.job_id == null ? {} : { jobId: row.job_id }),
    ...(row.artwork_file_id == null ? {} : { artworkFileId: row.artwork_file_id }),
    ...(row.artwork_links?.length ? { artworkLinks: row.artwork_links } : {}),
    ...(row.artwork_attachments == null ? {} : { artworkAttachments: row.artwork_attachments }),
    ...(row.print_layout == null ? {} : { printLayout: row.print_layout }),
    ...(row.quantity_mode == null ? {} : { quantityMode: row.quantity_mode }),
    ...(row.colour_pricing == null ? {} : { colourPricing: row.colour_pricing }),
    ...(row.color_targets == null ? {} : { colorTargets: row.color_targets }),
    ...(row.cover_spine == null ? {} : { coverSpine: row.cover_spine }),
    ...(row.artwork_guidance == null ? {} : { artworkGuidance: row.artwork_guidance }),
    ...(row.document_pages == null ? {} : { documentPages: row.document_pages }),
    ...(row.express_print == null ? {} : { expressPrint: row.express_print }),
    ...(row.express_original_file_id == null ? {} : {expressOriginalFileId:row.express_original_file_id,expressOriginalGuidance:row.express_original_guidance}),
    ...(row.mockup_file_id == null ? {} : { mockupFileId: row.mockup_file_id }),
    ...(row.dropoff_lat == null ? {} : { dropoff: { lat: row.dropoff_lat, lng: row.dropoff_lng, label: row.dropoff_label } }),
  }));
  store.orderLineItemOptions = orderedBy(loaded.order_line_item_options, "order_line_item_id", "sort_order", "id").map((row) => ({
    id: row.id, orderLineItemId: row.order_line_item_id, sourceOptionGroupId: row.source_option_group_id,
    sourceOptionId: row.source_option_id, groupNameSnapshot: row.group_name_snapshot,
    groupKindSnapshot: row.group_kind_snapshot, optionLabelSnapshot: row.option_label_snapshot,
    priceModifierMinor: row.price_modifier_minor, sortOrder: row.sort_order,
  }));
  store.orderInvoices = orderedBy(loaded.order_invoices, "issued_at", "order_id").map((row) => ({
    orderId: row.order_id, invoiceNumber: row.invoice_number, issuedAt: row.issued_at, snapshot: row.snapshot,
  }));

  const payments = new Map();
  for (const row of ordered(loaded.order_payments)) {
    if (!payments.has(row.order_id)) payments.set(row.order_id, {});
    payments.get(row.order_id)[row.code] = { ...row.data, amountMinor: row.amount_minor, method: row.method, status: row.status };
  }
  const paymentAllocations = new Map();
  for (const row of orderedBy(loaded.order_payment_allocations, "payment_code", "component")) {
    if (!paymentAllocations.has(row.order_id)) paymentAllocations.set(row.order_id, []);
    paymentAllocations.get(row.order_id).push({
      paymentCode: row.payment_code,
      component: row.component,
      amountMinor: row.amount_minor,
      ...(row.gridgo_funded_minor ? { gridgoFundedMinor: row.gridgo_funded_minor } : {}),
    });
  }
  const revenueAdjustments = new Map();
  for (const row of orderedBy(loaded.platform_revenue_adjustments, "created_at", "id")) {
    if (!revenueAdjustments.has(row.order_id)) revenueAdjustments.set(row.order_id, []);
    revenueAdjustments.get(row.order_id).push({
      id: row.id,
      kind: row.kind,
      amountMinor: row.amount_minor,
      reason: row.reason,
      createdBy: row.created_by,
      createdAt: row.created_at,
    });
  }
  const milestones = new Map();
  for (const row of ordered(loaded.payout_milestones)) {
    if (!milestones.has(row.order_id)) milestones.set(row.order_id, []);
    milestones.get(row.order_id).push({ ...row.data, code: row.code, sharePercent: row.share_percent, amountMinor: row.amount_minor, ...(row.production_deduction_minor ? { productionDeductionMinor: row.production_deduction_minor } : {}), status: row.status });
  }
  store.productionLapses = loaded.production_lapses.map((row) => ({ ...row.data, id: row.id, orderId: row.order_id, supplierId: row.supplier_id, tier: row.tier, deadlineAt: row.deadline_at, detectedAt: row.detected_at, rateBps: row.rate_bps, deductionMinor: row.deduction_minor, remainingBalanceMinor: row.remaining_balance_minor, appliedAt: row.applied_at }));
  store.orders = ordered(loaded.orders).map((row) => {
    const item = {
      ...row.data,
      reviewData: row.review_data === true,
      id: row.id,
      clientId: row.client_id,
      supplierId: row.supplier_id,
      riderId: row.rider_id,
      productId: row.product_id,
      state: row.state,
      ...(row.ready_by ? { readyBy: row.ready_by } : {}),
      ...(row.ready_at ? { readyAt: row.ready_at } : {}),
      ...(row.cancelled_at ? {
        cancelledAt: row.cancelled_at,
        cancelledBy: row.cancelled_by,
        cancellationReason: row.cancellation_reason,
      } : {}),
      zone: row.zone_code,
      supplierSubtotalMinor: row.supplier_subtotal_minor,
      subtotalMinor: row.subtotal_minor,
      serviceFeeRateBps: row.service_fee_rate_bps,
      serviceFeeMinor: row.service_fee_minor,
      deliveryFeeMinor: row.delivery_fee_minor,
      ...(row.delivery_fee_minor == null ? {} : deliverySplit(row.delivery_fee_minor, row.rider_commission_bps)),
      totalMinor: row.total_minor,
      fulfillmentMode: row.fulfillment_mode,
      paymentPlan: row.payment_plan,
      quoteVersion: row.quote_version,
      supplierDownpaymentRateBps: row.supplier_downpayment_rate_bps,
      onlineDueMinor: row.online_due_minor,
      directStoreDueMinor: row.direct_store_due_minor,
      supplierPlatformPayoutMinor: row.supplier_platform_payout_minor,
      commercialCommittedAt: row.commercial_committed_at,
      moneyModelVersion: row.money_model_version,
      payoutPlanVersion: row.payout_plan_version,
      payoutHold: row.payout_hold,
      pickup: row.pickup_lat == null ? null : { lat: row.pickup_lat, lng: row.pickup_lng, label: row.pickup_label },
      dropoff: row.dropoff_lat == null ? null : { lat: row.dropoff_lat, lng: row.dropoff_lng, label: row.dropoff_label },
      payments: payments.get(row.id) || {},
      paymentAllocations: paymentAllocations.get(row.id) || [],
      revenueAdjustments: revenueAdjustments.get(row.id) || [],
      payoutMilestones: milestones.get(row.id) || [],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    present(item, "issueWindowOpenedAt", row.issue_window_opened_at);
    present(item, "issueWindowExpiresAt", row.issue_window_expires_at);
    if (!Array.isArray(item.timeline)) item.timeline = [];
    return item;
  });

  const references = new Map();
  for (const row of ordered(loaded.file_references)) {
    if (!references.has(row.file_id)) references.set(row.file_id, []);
    references.get(row.file_id).push({ ...row.data, type: row.reference_type, id: row.reference_id, field: row.field });
  }
  store.files = ordered(loaded.files).map(row => fileFromRow(row, references.get(row.file_id)));
  store.catalogItemPhotos = orderedBy(loaded.supplier_catalog_item_photos, "catalog_item_id", "sort_order", "file_id").map((row) => ({
    catalogItemId: row.catalog_item_id, fileId: row.file_id, sortOrder: row.sort_order, altText: row.alt_text, createdAt: row.created_at,
  }));
  store.supplierShopMedia = orderedBy(loaded.supplier_shop_media, "supplier_id", "slot").map((row) => ({
    supplierId: row.supplier_id, slot: row.slot, fileId: row.file_id, updatedAt: row.updated_at,
  }));
  store.supplierPayoutAccounts = orderedBy(loaded.supplier_payout_accounts, "supplier_id").map((row) => ({
    supplierId: row.supplier_id, provider: row.provider, accountName: row.account_name,
    accountNumber: row.account_number, institution: row.institution, qrFileId: row.qr_file_id,
    version: row.version || 1, updatedAt: row.updated_at,
  }));
  store.riderDocuments = orderedBy(loaded.rider_documents, "uploaded_at", "id").map((row) => {
    const item = { id: row.id, riderId: row.rider_id, kind: row.kind, fileId: row.file_id, isCurrent: row.is_current, uploadedAt: row.uploaded_at };
    present(item, "description", row.description);
    present(item, "reuploadReason", row.reupload_reason);
    present(item, "expiresOn", row.expires_on);
    present(item, "replacedAt", row.replaced_at);
    return item;
  });

  const ledger = new Map();
  for (const row of ordered(loaded.credit_ledger)) {
    if (!ledger.has(row.user_id)) ledger.set(row.user_id, []);
    ledger.get(row.user_id).push({ ...row.data, id: row.id, amountMinor: row.amount_minor, balanceAfterMinor: row.balance_after_minor, at: row.created_at });
  }
  for (const row of loaded.credit_accounts) store.credits[row.user_id] = { ...row.data, balanceMinor: row.balance_minor, ledger: ledger.get(row.user_id) || [] };
  readRefundRows(store, loaded);
  store.claims = ordered(loaded.claims).map((row) => ({ ...row.data, id: row.id, orderId: row.order_id, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at }));
  store.issues = ordered(loaded.issues).map((row) => { const item = { ...row.data, id: row.id, orderId: row.order_id, clientId: row.client_id, kind: row.kind, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at }; present(item, "claimId", row.claim_id); return item; });
  store.auditLog = ordered(loaded.audit_log).map((row) => ({ ...row.data, id: row.id, at: row.at, actorId: row.actor_id, actorRole: row.actor_role, action: row.action, entityType: row.entity_type, entityId: row.entity_id, orderId: row.order_id }));
  store.notifications = ordered(loaded.notifications).map((row) => { const item = { ...row.data, id: row.id, userId: row.user_id, type: row.type, read: row.read_at != null, at: row.created_at }; if (row.order_id != null) item.orderId = row.order_id; if (row.deleted_at != null) item.deletedAt = row.deleted_at; return item; });
  store.locationPings = ordered(loaded.location_pings).map((row) => ({ ...row.data, id: row.id, orderId: row.order_id, riderId: row.rider_id, lat: row.lat, lng: row.lng, accuracy: row.accuracy_meters, at: row.at }));
  store.escalations = ordered(loaded.escalations).map((row) => ({ ...row.data, id: row.id, orderId: row.order_id, riderId: row.rider_id, status: row.status, createdAt: row.created_at, updatedAt: row.updated_at }));
  store.deviceTokens = ordered(loaded.device_tokens).map(deviceTokenItem);
  if (writable) {
    // rowsFromStore also hydrates the store (ensureShopOwners adds a missing
    // legacy self-owner membership). A shared baseline still needs that, and
    // still before production-hours normalization, as an uncached load.
    const rows = rowsFromStore(store);
    if (baseline) shareBaseline(store, baseline);
    else attachBaseline(store, rows);
  }
  return synchronizeProductionHours(store);
}

/**
 * Device-token-only store for routes that must not join the whole-store
 * domain transaction. The returned object works with the push.js device
 * functions and persists exclusively through saveDeviceTokenStore.
 *
 * These routes serialize under their own advisory lock, so this snapshot can
 * go stale against a claim committed under the domain lock. saveDeviceTokenStore
 * therefore guards every write on `user_id IS NULL`: a row claimed after the
 * snapshot was taken is never updated, deleted, or unclaimed by this path.
 */
export async function loadDeviceTokenStore(database) {
  if (!database.inTransaction()) throw new Error("loadDeviceTokenStore requires an active transaction");
  const rows = (await database.query(`SELECT ${DEVICE_TOKENS_TABLE.columns.join(", ")} FROM device_tokens`)).rows;
  const store = { deviceTokens: ordered(rows).map(deviceTokenItem) };
  return attachBaseline(store, { device_tokens: store.deviceTokens.map(deviceTokenRow) });
}

export async function saveDeviceTokenStore(database, store) {
  if (!database.inWriteTransaction()) throw new Error("saveDeviceTokenStore requires an active write transaction");
  const currentRows = (store.deviceTokens || []).map(deviceTokenRow);
  const before = rowMap(store[BASELINE]?.device_tokens || [], DEVICE_TOKENS_TABLE);
  const current = rowMap(currentRows, DEVICE_TOKENS_TABLE);
  const { columns } = DEVICE_TOKENS_TABLE;
  for (const [key, row] of before) {
    if (current.has(key)) continue;
    await database.query("DELETE FROM device_tokens WHERE id = $1 AND user_id IS NULL", [row.id]);
  }
  for (const [key, row] of current) {
    const prior = before.get(key);
    if (prior && (isDeepStrictEqual(prior, row) || stable(prior) === stable(row))) continue;
    if (prior) {
      const fields = columns.filter((column) => column !== "id");
      const updates = fields.map((column, index) => `${column} = $${index + 2}`).join(", ");
      await database.query(
        `UPDATE device_tokens SET ${updates} WHERE id = $1 AND user_id IS NULL`,
        [row.id, ...fields.map((column) => row[column])],
      );
    } else {
      const placeholders = columns.map((_, index) => `$${index + 1}`).join(", ");
      const updates = columns.filter((column) => column !== "token").map((column) => `${column} = EXCLUDED.${column}`).join(", ");
      await database.query(
        `INSERT INTO device_tokens (${columns.join(", ")}) VALUES (${placeholders}) ON CONFLICT (token) DO UPDATE SET ${updates} WHERE device_tokens.user_id IS NULL`,
        columns.map((column) => row[column]),
      );
    }
  }
  store[BASELINE] = { device_tokens: structuredClone(currentRows) };
}

function rowMap(rows, table) {
  return new Map(rows.map((row) => [rowKey(row, table.keys), row]));
}

async function deleteMissing(database, table, before, current) {
  for (const [key, row] of before) {
    if (current.has(key)) continue;
    if (table.appendOnly) throw new Error(`${table.name} rows are append-only`);
    const where = table.keys.map((column, index) => `${column} = $${index + 1}`).join(" AND ");
    await database.query(`DELETE FROM ${table.name} WHERE ${where}`, table.keys.map((column) => row[column]));
  }
}

async function upsertChanged(database, table, before, current) {
  for (const [key, row] of current) {
    const prior = before.get(key);
    if (prior && (isDeepStrictEqual(prior, row) || stable(prior) === stable(row))) continue;
    if (table.appendOnly && before.has(key)) throw new Error(`${table.name} rows are append-only`);
    // The Express price guard requires unrelated JSON fields to stay identical
    // during repricing. Persist only the derived bonus first in this same
    // transaction. The guarded upsert and journal must still succeed together.
    if (table.name === 'orders' && prior?.data.expressOrder?.acceptFlow === 2
        && prior.supplier_subtotal_minor !== row.supplier_subtotal_minor
        && row.data.shopLaunchBonus && !isDeepStrictEqual(prior.data.shopLaunchBonus, row.data.shopLaunchBonus)) {
      await database.query("UPDATE orders SET data=jsonb_set(data, '{shopLaunchBonus}', $2::jsonb) WHERE id=$1",
        [row.id, row.data.shopLaunchBonus]);
    }
    const placeholders = table.columns.map((_, index) => `$${index + 1}`).join(", ");
    if (table.appendOnly) {
      await database.query(
        `INSERT INTO ${table.name} (${table.columns.join(", ")}) VALUES (${placeholders})`,
        table.columns.map((column) => row[column]),
      );
      continue;
    }
    const updatable = table.columns.filter((column) => !table.keys.includes(column));
    // Junction tables are all-key rows. `DO UPDATE SET` with an empty list is
    // a syntax error, which is how creating a listing from a GRIDGO starter
    // (it writes catalog item file-format rows) answered 500.
    if (updatable.length === 0) {
      await database.query(
        `INSERT INTO ${table.name} (${table.columns.join(", ")}) VALUES (${placeholders}) ON CONFLICT (${table.keys.join(", ")}) DO NOTHING`,
        table.columns.map((column) => row[column]),
      );
      continue;
    }
    const updates = updatable.map((column) => {
      if (table.name === 'files' && column === 'data' && prior && prior.object_key === row.object_key) {
        // A dedicated preview or photo-variant transaction may have published
        // after this domain writer read the file. Preserve untouched keys.
        let data = 'EXCLUDED.data';
        for (const key of ['preview', 'previewPages', 'photoVariants']) {
          if (stable(prior.data[key]) !== stable(row.data[key])) continue;
          data = `((${data}) - '${key}') || CASE WHEN files.data ? '${key}'
            THEN jsonb_build_object('${key}', files.data->'${key}') ELSE '{}'::jsonb END`;
        }
        return `data = ${data}`;
      }
      // A later request must not lose a newer sign-in when an older store snapshot is saved.
      if (table.name === "users" && column === "last_authenticated_at") {
        return `last_authenticated_at = CASE
          WHEN users.last_authenticated_at IS NULL THEN EXCLUDED.last_authenticated_at
          WHEN EXCLUDED.last_authenticated_at IS NULL THEN users.last_authenticated_at
          ELSE GREATEST(users.last_authenticated_at, EXCLUDED.last_authenticated_at)
        END`;
      }
      return `${column} = EXCLUDED.${column}`;
    }).join(", ");
    await database.query(
      `INSERT INTO ${table.name} (${table.columns.join(", ")}) VALUES (${placeholders}) ON CONFLICT (${table.keys.join(", ")}) DO UPDATE SET ${updates}`,
      table.columns.map((column) => row[column]),
    );
  }
}

/**
 * Option labels are unique per group under an immediate expression index, so
 * relabelled rows first take a placeholder carrying their own ID (a swap of two
 * labels would otherwise collide row by row). IDs, and so cart references,
 * stay. A label the database still refuses is the validator's clean 400.
 */
async function saveCatalogOptions(database, table, before, current) {
  try {
    for (const [key, row] of current) {
      const prior = before.get(key);
      if (!prior || prior.label === row.label) continue;
      await database.query("UPDATE supplier_catalog_options SET label = $2 WHERE id = $1", [row.id, `\u2060relabel\u2060${row.id}`.slice(0, 100)]);
    }
    await upsertChanged(database, table, before, current);
  } catch (error) {
    const duplicate = error?.code === "23505" && error.constraint === "supplier_catalog_option_label_uidx";
    const invalid = error?.code === "23514" && error.table === "supplier_catalog_options";
    if (!duplicate && !invalid) throw error;
    throw new CatalogError(400, "template_option_label_invalid",
      duplicate ? "Two options would have the same name. Rename one and save again." : "An option name is empty or longer than 100 characters.",
      { reason: duplicate ? "duplicate" : "too_long" });
  }
}

/**
 * `tables`, when given, is the complete list of tables this save writes
 * directly; it issues no INSERT, UPDATE or DELETE against any other table,
 * whatever the store holds for it. The reference seed uses it so that loading
 * the whole store (which re-derives listing durations from shop hours) is
 * never persisted. It is a direct-write boundary only: database triggers and
 * foreign-key actions still run when an allowed row changes (renaming a
 * subcategory rewrites its listings' search text, and a code change can
 * cascade into them), so review those side effects before a reference update
 * changes existing rows.
 */
export async function saveStore(database, store, { tables: only, finalSave = false } = {}) {
  if (notificationReadStores.has(store)) throw new Error('Projection stores are read-only');
  const unknown = only && only.filter((name) => !TABLES.some((table) => table.name === name));
  if (unknown?.length) throw new Error(`saveStore: unknown tables ${unknown.join(', ')}`);
  const written = only ? TABLES.filter((table) => only.includes(table.name)) : TABLES;
  if (!database.inWriteTransaction()) throw new Error("saveStore requires an active write transaction");
  for(const order of store.orders||[])order.clientPayment??=clientPaymentSnapshot(order);
  enforceReviewData(store, originalDomainStore(store));
  labelReviewNotifications(store, originalDomainStore(store));
  finalizeAuditEntries(store, originalDomainStore(store));
  const currentRows = rowsFromStore(store);
  const baselineRows = store[BASELINE] || Object.fromEntries(TABLES.map(({ name }) => [name, []]));
  const PER_PARENT_POSITIONED = new Set(['order_basket_groups', 'order_payments', 'payout_milestones', 'file_references']);
  const scope = clientSaveScope(store) || orderWriteScopes.get(store);
  if (scope) {
    for (const table of TABLES) {
      if (scope.partial && !scope.partial.has(table.name)) continue;
      if (!table.columns.includes('position')) continue;
      const raw = rowMap(scope.rawRows[table.name], table);
      const before = rowMap(baselineRows[table.name], table);
      let nextPosition;
      const nextRefPositions = new Map();
      for (const row of currentRows[table.name]) {
        const key = rowKey(row, table.keys), original = raw.get(key);
        if (original) {
          // Hydration uses array indices; SQL must retain the original ordinal.
          row.position = original.position;
          if (before.has(key)) before.get(key).position = original.position;
        } else if ((table.name === 'users' && row.id === scope.signupId)
          || (table.name === 'device_tokens' && scope.registeringDevice)) {
          // Registration holds the same domain lock as the complete writer.
          nextPosition ??= Number((await database.query('SELECT count(*) FROM ' + table.name)).rows[0].count);
          row.position = nextPosition++;
        } else if (['notifications', 'audit_log'].includes(table.name)
          || (table.name === 'files' && scope.allowFileAppend)
          || (table.name === 'orders' && scope.allowOrderAppend)) {
          if (nextPosition === undefined) nextPosition = Number((await database.query(
            'SELECT row_count FROM store_collection_counts WHERE name=$1 FOR UPDATE', [table.name])).rows[0].row_count);
          row.position = nextPosition++;
        } else if (scope.allowOrderAppend && PER_PARENT_POSITIONED.has(table.name)) {
          if (table.name === 'file_references') {
            let nextRef = nextRefPositions.get(row.file_id);
            if (nextRef === undefined) {
              nextRef = (scope.rawRows.file_references || [])
                .filter(r => r.file_id === row.file_id)
                .reduce((m, r) => Math.max(m, r.position), -1) + 1;
            }
            row.position = nextRef;
            nextRefPositions.set(row.file_id, nextRef + 1);
          }
        } else if (!before.has(key)) throw new Error(`Unsupported scoped append: ${table.name}`);
      }
    }
  } else if (store[BASELINE]) {
    // Uploads append files rows outside the domain lock. A complete save that
    // appends a file (the colour worker's fallback) takes its position from
    // the same counter row lock, never from its possibly stale array index.
    const files = TABLES.find((table) => table.name === 'files');
    const before = rowMap(baselineRows.files, files);
    let nextPosition;
    for (const row of currentRows.files) {
      if (before.has(rowKey(row, files.keys))) continue;
      if (nextPosition === undefined) nextPosition = (await database.query(
        "SELECT row_count FROM store_collection_counts WHERE name='files' FOR UPDATE")).rows[0].row_count;
      row.position = nextPosition++;
    }
  }
  const maps = new Map(written.map((table) => [table.name, { before: rowMap(baselineRows[table.name] || [], table), current: rowMap(currentRows[table.name], table) }]));
  for (const table of [...written].reverse()) {
    const { before, current } = maps.get(table.name);
    await deleteMissing(database, table, before, current);
  }
  for (const table of written) {
    const { before, current } = maps.get(table.name);
    if (table.name === "order_line_items") {
      // New (or still-open) lines must land with snapshot_finalized=false, then
      // the follow-up UPDATE sets it true. Already-finalized rows are immutable:
      // flipping them false on an unrelated save (Create listing, seed, …) raises
      // `order line snapshots are immutable` and 500s the request.
      const toWrite = new Map();
      for (const [key, row] of current) {
        const prev = before.get(key);
        if (prev && (isDeepStrictEqual(prev, row) || stable(prev) === stable(row))) continue;
        if (prev?.snapshot_finalized) continue;
        toWrite.set(key, { ...row, snapshot_finalized: false });
      }
      await upsertChanged(database, table, before, toWrite);
      continue;
    }
    if (table.name === "supplier_catalog_options") {
      await saveCatalogOptions(database, table, before, current);
      continue;
    }
    await upsertChanged(database, table, before, current);
  }
  // Finalize new snapshots only after their children have been written.
  const lines = maps.get("order_line_items");
  for (const [key, row] of lines?.current || []) {
    if (row.snapshot_finalized && !lines.before.get(key)?.snapshot_finalized) {
      await database.query("UPDATE order_line_items SET snapshot_finalized = true WHERE id = $1", [row.id]);
    }
  }
  // Only a complete graph can prove that no normalization outside a request's
  // subset remains. A shop-hours mutation can leave its new duration view dirty
  // until the next full load/sweep; clearing must use the post-mutation facts.
  const completeTransaction = completeDomainTransactions.get(store);
  // The order writer includes every productionHoursSynchronized input (even
  // listing starters), but must not claim the rest of the store is complete.
  const normalizationTransaction = completeTransaction || orderWriteScopes.get(store)?.normalizationToken;
  if (!only && normalizationTransaction && normalizationTransaction === database.writeTransactionToken() && productionHoursSynchronized(store)) {
    await database.query(`UPDATE store_production_normalization SET dirty=false WHERE singleton AND dirty`);
  }
  // A terminal HTTP save still runs the entire diff and all database checks.
  // Only the response and event projections remain. Retire this graph instead
  // of deep-copying every row and domain object for a second diff.
  if (finalSave && !only && !scope && completeTransaction && completeTransaction === database.writeTransactionToken()) {
    notificationReadStores.add(store);
    domainBaselines.delete(store);
    store[BASELINE] = undefined;
    return;
  }
  if (only) {
    // What was not written still stands in the database as the baseline has it.
    for (const table of TABLES) if (!only.includes(table.name)) currentRows[table.name] = baselineRows[table.name] || [];
  }
  if (scope) scope.rawRows = structuredClone(currentRows);
  if (Object.hasOwn(store, BASELINE)) {
    store[BASELINE] = structuredClone(currentRows);
    domainBaselines.set(store, structuredClone(store));
  } else {
    attachBaseline(store, currentRows);
  }
}

export function originalNotificationIds(store) {
  return new Set((store[BASELINE]?.notifications || []).map((row) => row.id));
}

const CATALOG_LIST_SORTS = new Set(["board", "name", "price_low", "price_high", "fastest"]);
const FASTEST_HOURS_SENTINEL = 2147483647;

function catalogListError(status, code, message, details = {}) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  error.details = details;
  return error;
}

function encodeCatalogCursor(payload) {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

function nextSqlParam(values, value) {
  values.push(value);
  return `$${values.length}`;
}

function catalogOrderSql(sort, hasQuery) {
  const rank = hasQuery ? "hits.rank DESC, " : "";
  switch (sort) {
    case "name":
      return `${rank}lower(hits.name) ASC, hits.id ASC`;
    case "price_low":
      return `${rank}hits.base_price_minor ASC, hits.id ASC`;
    case "price_high":
      return `${rank}hits.base_price_minor DESC, hits.id ASC`;
    case "fastest":
      return `${rank}COALESCE(hits.effective_hours, ${FASTEST_HOURS_SENTINEL}) ASC, hits.id ASC`;
    default:
      return `${rank}hits.sort_order ASC, hits.id ASC`;
  }
}

function catalogSecondaryCursorSql(sort, cursor, values) {
  const key = Array.isArray(cursor.k) ? cursor.k[1] : cursor.k;
  const idParam = nextSqlParam(values, String(cursor.id));
  if (sort === "name") {
    const keyParam = nextSqlParam(values, String(key ?? ""));
    return `(lower(hits.name), hits.id) > (${keyParam}, ${idParam})`;
  }
  if (sort === "price_high") {
    const keyParam = nextSqlParam(values, Number(key));
    return `(hits.base_price_minor < ${keyParam} OR (hits.base_price_minor = ${keyParam} AND hits.id > ${idParam}))`;
  }
  if (sort === "price_low") {
    const keyParam = nextSqlParam(values, Number(key));
    return `(hits.base_price_minor, hits.id) > (${keyParam}, ${idParam})`;
  }
  if (sort === "fastest") {
    const keyParam = nextSqlParam(values, Number(key ?? FASTEST_HOURS_SENTINEL));
    return `(COALESCE(hits.effective_hours, ${FASTEST_HOURS_SENTINEL}), hits.id) > (${keyParam}, ${idParam})`;
  }
  const keyParam = nextSqlParam(values, Number(key ?? 0));
  return `(hits.sort_order, hits.id) > (${keyParam}, ${idParam})`;
}

function catalogCursorSql(sort, hasQuery, cursor, values) {
  if (!cursor?.id) return "";
  const secondary = catalogSecondaryCursorSql(sort, cursor, values);
  if (!hasQuery) return `AND ${secondary}`;
  const rank = Array.isArray(cursor.k) ? cursor.k[0] : cursor.k;
  if (rank == null || Number.isNaN(Number(rank))) {
    throw catalogListError(400, "invalid_cursor", "The catalog cursor is invalid. Start again without it.");
  }
  const rankParam = nextSqlParam(values, Number(rank));
  return `AND (hits.rank < ${rankParam} OR (hits.rank = ${rankParam} AND ${secondary}))`;
}

function catalogHitsCte() {
  return `
    WITH params AS (
      SELECT $1::text AS supplier_id,
             NULLIF($2::text, '') AS q,
             CASE WHEN NULLIF($2::text, '') IS NULL THEN NULL
                  ELSE websearch_to_tsquery('simple', $2)
             END AS tsq
    ),
    filtered AS (
      SELECT item.id, item.supplier_id, item.supplier_service_id, item.subcategory_code,
             item.name, item.description, item.base_price_minor, item.pricing_unit,
             item.package_qty, item.measure_unit, item.minimum_width_milli, item.minimum_height_milli,
             item.minimum_length_milli, item.minimum_order_quantity, item.priced_by_colour, item.one_colour,
             item.sample_available, item.sample_price_minor, item.turnaround_mode, item.turnaround_hours, item.turnaround_days, item.turnaround_minutes, item.minimum_turnaround_minutes, item.minimum_turnaround_days, item.minimum_turnaround_hours,
             item.file_format_mode, item.active, item.sort_order, item.version,
             item.created_at, item.updated_at, item.search_text, item.search_tsv,
             item.printer_max_width_feet, item.print_layouts, item.express, item.production_time_review_reasons, item.review_status, item.review_reason, item.reviewed_at, item.reviewed_by, item.approved_snapshot,
             item.suspend_reason, item.suspended_at, item.unit_name, item.ready_by_close,
             item.template_data, item.signup_document_standard,
             COALESCE(item.turnaround_minutes / 60.0, item.turnaround_hours, service.standard_turnaround_minutes / 60.0, service.standard_turnaround_hours, service.turnaround_minutes / 60.0, service.turnaround_hours)::double precision
               AS effective_hours
        FROM supplier_catalog_items item
        JOIN supplier_services service ON service.id = item.supplier_service_id
        CROSS JOIN params
       WHERE item.supplier_id = params.supplier_id
         AND item.quote_request_id IS NULL
         AND ($3::text IS NULL OR item.subcategory_code = $3)
         AND ($4::boolean IS NULL OR item.active = $4)
    ),
    fts AS (
      SELECT filtered.*, ts_rank_cd(filtered.search_tsv, params.tsq)::float8 AS rank
        FROM filtered
        CROSS JOIN params
       WHERE params.tsq IS NOT NULL
         AND params.tsq <> ''::tsquery
         AND filtered.search_tsv @@ params.tsq
    ),
    trgm AS (
      SELECT filtered.*, public.similarity(filtered.search_text, params.q)::float8 AS rank
        FROM filtered
        CROSS JOIN params
       WHERE params.q IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM fts WHERE fts.id = filtered.id)
         AND (
           filtered.search_text OPERATOR(public.%) params.q
           OR filtered.search_text ILIKE '%' || params.q || '%'
         )
    ),
    hits AS (
      SELECT * FROM fts
      UNION ALL
      SELECT * FROM trgm
      UNION ALL
      SELECT filtered.*, 0::float8 AS rank
        FROM filtered
        CROSS JOIN params
       WHERE params.q IS NULL
    )
  `;
}

function expressPricingFromRows(loaded,id) {
  const rows=(loaded.supplier_catalog_express_prices || []).filter(row=>row.catalog_item_id===id);
  if(!rows.length)return null;
  const pricing={};
  for(const row of rows) {
    if(row.plan_type) {
      pricing.plans ||= {};pricing.plans[row.plan_type] ||= {};pricing.plans[row.plan_type][row.paper_size] ||= {};
      pricing.plans[row.plan_type][row.paper_size][row.tier_code]=row.price_minor;
    }else {(pricing[row.paper_size] ||= {})[row.tier_code]=row.price_minor;}
  }
  return pricing;
}
function colourPricingFromRows(loaded,id) {
  const sizes = (loaded.supplier_catalog_colour_sizes || []).filter(row => row.catalog_item_id === id).map(size => ({
    paperSize:size.paper_size,widthMilli:size.width_milli,heightMilli:size.height_milli,
    pageSize:parsePaperSize(size.paper_size)?.pageSize ?? null,tierSet:size.tier_set,
    prices:Object.fromEntries((loaded.supplier_catalog_colour_prices || []).filter(row => row.catalog_item_id === id && row.size_key === size.size_key)
      .map(row => [row.tier_code,row.price_minor])),
  }));
  return sizes.length ? canonicalColourPricing({sizes}) : null;
}

function catalogItemFromListRow(row) {
  return {
    reviewStatus: row.review_status, reviewReason: row.review_reason, reviewedAt: row.reviewed_at,
    reviewedBy: row.reviewed_by, approvedSnapshot: row.approved_snapshot,
    id: row.id,
    supplierId: row.supplier_id,
    supplierServiceId: row.supplier_service_id,
    subcategoryCode: row.subcategory_code,
    name: row.name,
    description: row.description,
    basePriceMinor: row.base_price_minor,
    pricingUnit: row.pricing_unit,
    packageQty: row.package_qty,
    // The same fields the single read maps (storeFromRows): the list's blockers,
    // template and table depend on them.
    ...(row.template_data == null ? {} : { templateData: row.template_data }),
    ...(row.unit_name == null ? {} : { unitName: row.unit_name }),
    ...(row.ready_by_close === true ? { readyByClose: true } : {}),
    measureUnit: row.measure_unit ?? null,
    minimumWidthMilli: row.minimum_width_milli ?? null,
    minimumHeightMilli: row.minimum_height_milli ?? null,
    minimumLengthMilli: row.minimum_length_milli ?? null,
    minimumOrderQuantity: row.minimum_order_quantity ?? null,
    turnaroundMode: row.turnaround_mode,
    ...(row.turnaround_days == null ? {} : { turnaroundDays: row.turnaround_days }), ...(row.turnaround_minutes == null ? {} : { turnaroundMinutes: row.turnaround_minutes }), turnaroundHours: row.turnaround_hours,
    minimumTurnaroundDays: row.minimum_turnaround_days ?? null, ...(row.minimum_turnaround_minutes == null ? {} : { minimumTurnaroundMinutes: row.minimum_turnaround_minutes }), minimumTurnaroundHours: row.minimum_turnaround_hours ?? null,
    fileFormatMode: row.file_format_mode,
    active: row.active,
    suspendReason: row.suspend_reason ?? undefined,
    suspendedAt: row.suspended_at ?? undefined,
    sortOrder: row.sort_order,
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    printerMaxWidthFeet: row.printer_max_width_feet ?? null,
    printLayouts: row.print_layouts || [],
    pricedByColour: row.priced_by_colour === true, oneColour: row.one_colour === true,
    express: row.express === true,
    ...(row.signup_document_standard ? {signupDocumentStandard:true} : {}),
    // Sample First (docs/SAMPLE_FIRST_API.md): the shop's raw offer, same as the single read.
    sampleAvailable: row.sample_available === true,
    samplePriceMinor: row.sample_price_minor ?? null,
    productionTimeReviewReasons: row.production_time_review_reasons || [],
  };
}

function catalogSecondaryFromRow(row, sort) {
  switch (sort) {
    case "name":
      return String(row.name || "").toLowerCase();
    case "price_low":
    case "price_high":
      return row.base_price_minor;
    case "fastest":
      return row.effective_hours ?? FASTEST_HOURS_SENTINEL;
    default:
      return row.sort_order ?? 0;
  }
}

async function queryOwnCatalogItems(database, params) {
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
    throw catalogListError(400, "invalid_catalog_query", "sort must be board, name, price_low, price_high, or fastest.", {
      field: "sort",
    });
  }

  const hasQuery = Boolean(q);
  const cte = catalogHitsCte();
  const filterValues = [supplierId, q, subcategoryCode, active];
  const total = Number(
    (await database.query(`${cte} SELECT count(*)::int AS total FROM hits`, filterValues)).rows[0]?.total || 0,
  );

  const pageValues = [...filterValues];
  const cursorSql = catalogCursorSql(sort, hasQuery, cursor, pageValues);
  const limitParam = nextSqlParam(pageValues, limit + 1);
  const rows = (await database.query(
    `${cte}
     SELECT hits.*
       FROM hits
      WHERE TRUE ${cursorSql}
      ORDER BY ${catalogOrderSql(sort, hasQuery)}
      LIMIT ${limitParam}`,
    pageValues,
  )).rows;

  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const last = hasMore ? page[page.length - 1] : null;
  const ids = page.map(row => row.id);
  const [sizes,prices,expressPrices] = await Promise.all([
    database.query('SELECT * FROM supplier_catalog_colour_sizes WHERE catalog_item_id = ANY($1::text[])',[ids]),
    database.query('SELECT * FROM supplier_catalog_colour_prices WHERE catalog_item_id = ANY($1::text[])',[ids]),
    database.query('SELECT * FROM supplier_catalog_express_prices WHERE catalog_item_id = ANY($1::text[])',[ids]),
  ]);
  const colours = {supplier_catalog_colour_sizes:sizes.rows,supplier_catalog_colour_prices:prices.rows,supplier_catalog_express_prices:expressPrices.rows};
  return {
    items: page.map(row => ({...catalogItemFromListRow(row),colourPricing:colourPricingFromRows(colours,row.id),...(expressPricingFromRows(colours,row.id)?{expressPricing:expressPricingFromRows(colours,row.id)}:{})})),
    nextCursor: last
      ? encodeCatalogCursor({
          k: hasQuery ? [last.rank, catalogSecondaryFromRow(last, sort)] : catalogSecondaryFromRow(last, sort),
          id: last.id,
        })
      : null,
    total,
  };
}

export async function listOwnCatalogItems(database, params) {
  const run = () => queryOwnCatalogItems(database, params);
  if (!database.inTransaction()) return database.snapshot(run);
  return run();
}
