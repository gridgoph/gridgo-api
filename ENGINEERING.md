# GRIDGO API engineering reference

These are topic-specific implementation notes and historical compatibility details. Search for the affected module as needed. Current code, API contracts, tests and release settings take precedence over historical examples.

## Persistence

- PostgreSQL 17 is the only domain store. `src/database.js` owns connections/transactions; `src/postgres-store.js` is the reviewable route compatibility adapter.
- Ordered forward migrations live in `migrations/` and run with `npm run migrate`. Never create or repair schema at application boot.
- Money is signed PostgreSQL `BIGINT` integer PHP minor units and must remain within JavaScript safe-integer range. Never use floats.
- Domain writes use transactions and transaction-scoped advisory locks. Preserve atomic changes to money, orders, credits, claims, issues, audit records and notifications. Specialized paths such as device and support writes use separate locks.
- MinIO owns file bytes. PostgreSQL stores metadata, private object keys, and opaque file references only.
- Fresh `npm run seed` is idempotent reference data only: catalog, taxonomy, zones, settings, formats, starters. It must never create users or operational records and has no destructive reset.
- `seed:dev` requires explicit development/test `NODE_ENV` and a development Clerk key; production compose has no development seed service. Fixed demo retirement and its operator preflight: `docs/DEMO_SHOP_RETIREMENT.md`.
- Local development uses development Clerk subjects for sample shops. Production compose runs `npm run seed` for reference data only.

## Clerk-only identity

The [design preview](docs/DESIGN_PREVIEW_API.md) is opt-in. Check the authenticated person with `designPreview` before serving trial routes, then apply the usual role and record checks. Do not cache the flag, use the selected shop's owner, or infer access from an app version.

- `src/auth.js` verifies Clerk session JWTs. `CLERK_SECRET_KEY`, `CLERK_ISSUER`, and `CLERK_AUTHORIZED_PARTIES` are mandatory; issuer must match exactly. Do not pass `authorizedParties` into `verifyToken` (Clerk rejects a missing `azp`). Present `azp` values must be on the allowlist; Expo session tokens that omit `azp` are accepted after signature/expiry/issuer checks.
- There is no `AUTH_MODE`, password login, local signup/session, or demo password. `/auth/login` and `/auth/signup` remain `404`. The local fixture shop row is `seed:dev` only and still maps a real Clerk subject.
- `POST /auth/clerk/activate` is the explicit first-use Google/public SSO path. It only creates an `individual` client or idempotently adds a personal client membership to an already-mapped identity; it never links by email or grants another role.
- `users.clerk_user_id` maps the Clerk subject. PostgreSQL membership rows are the authorization source; ignore Clerk role/status claims and metadata for authorization.
- Supplier/rider memberships come only from their fixed enrollment endpoints or an audited database role assignment; Operations and Super Admin remain assignment-only. Rider work requires Starter status or Operations/Super Admin approval; pending-shop online eligibility and verification limits follow `docs/SUPPLIER_VERIFICATION_API.md`.
- Migration `1786843800000` adds `user_role_memberships`, role profile, approval-case, and `rider_documents` tables backfilled from legacy `users` columns. Auth context resolution, the fixed `/auth/me` projections, admin bootstrap, role management, and verification-decision sync consume memberships and approval cases. Legacy `users.role` and its related columns must not be dropped, because routes, sign-in and permission checks, a credit rule and SQL queries still read them (for example `src/aggregate-read-pages.js`, `src/auth.js`, and `src/server.js`).
- First administrator bootstrap is the direct CLI `npm run bootstrap-admin -- --clerk-user-id user_...`. It works only while no ops/super row exists, writes audit plus an immutable completion marker, and then refuses permanently. Never add an HTTP bootstrap path.
- `publicUser` never exposes `clerkUserId` or verification document IDs.

The [preview big order policy](docs/BIG_ORDERS_API.md#design-preview-r11) is separate from live catalogue edits. Use the saved `bigOrderDecision` for Pay and Refund, including when it says false. Check for legacy orders without a decision. The only preview editor is an enrolled Super Admin explicitly designated by the server.

## Operational model

Settings writes are Super Admin only, except Operations may edit only `riderOfferTimeoutSeconds` with `expectedVersion` and a reason. Operations audit reads are limited to workspace correction/deletion scopes; account standing changes cannot target privileged memberships. Contracts: `docs/OPERATIONAL_MODEL_V2_API.md#audit-access` and its account/settings sections.

The exact contract is `docs/OPERATIONAL_MODEL_V2_API.md`.

Production deadline requests, client consent, replacement/refund holds and applied-deduction escalation: `docs/ORDER_RESCHEDULE_API.md`. The single request stays in `orders.data`; preserve its immutable original facts and role-safe projection.

Shop acceptance, cancellation and client-approved recovery follow `docs/SHOP_RECOVERY_API.md`; `shopRecovery` is an independent work/payout hold. Never reassign automatically after any shop payout release.

Client refunds follow `docs/REFUNDS_API.md` (available-funds policy, private QR/transfer evidence, reserved manual attempts). `src/refund-policy.js` owns independent work/payout holds; never let claim release bypass them. Settlements preserve original money/stage snapshots, supersede unpaid stages, and pay any agreed shop remainder through the separate settlement item.

Client catalogue privacy is staged: `docs/CLIENT_CATALOG_PRIVACY.md` defines client quotes, authenticated catalogue reads, deprecated fields and release gates. Keep legacy public fields until the compatible client release and old-build update coverage are confirmed; quotes use checkout arithmetic, never sums of marked-up display components.

Client preference ranking, shop matching, carts, multi-supplier jobs, QR checkout, QA, and invoices are defined in `docs/ORDER_MATCH_API.md`.

Basket payment/receipt and independent group order contracts: `docs/MULTI_SHOP_CHECKOUT_API.md` and `docs/PER_LINE_DEADLINES_API.md`. Group by shop delivery (due by its earliest line deadline; the client may split a shop into separate deliveries, `docs/SHOP_DELIVERIES_API.md`); multiple groups (even at one shop) pay 100% upfront. `src/baskets.js` owns the shared payment boundary; never confirm one group through the order payment routes.

- New requests opt into pre-match delivery/hub pickup via `fulfillmentMode`; token selection locks the cart choice. Hub hours/fees are Super Admin settings; pickup fee defaults to zero and occupies the existing fulfillment charge slot. Contract and released-build compatibility: `docs/ORDER_MATCH_API.md#fulfillment-before-matching`.
- Match priority, reason badges, anonymous alternatives, and expiring selection-token/cart-deadline semantics are defined in `docs/ORDER_MATCH_API.md`. Matching ranks deadline-capable listings.
- Match and cart responses must run through `decorateCatalogPhotoUrls` (`src/catalog-photo-urls.js`) the same way catalog does. `publicPhotos` only sets metadata `url` (`/catalog/media/:fileId`); the client needs signed `downloadUrl` on `body.listings` and `body.cart.lines[].listing`. Skipping the decorator is the empty match thumbnail. `POST`/`PATCH`/`DELETE` `/me/carts/:id/lines` return compact listing stubs without photos so add/save does not wait on MinIO signing; `GET /me/carts/:id` stays the full projection.
- Delivery zones, inclusive bounds, Out of Zone pricing, and settings migration: `docs/OPERATIONAL_MODEL_V2_API.md#delivery-distance-zones`. Match/listing distance and rating projections: `docs/ORDER_MATCH_API.md#distance-and-rating-fields`. Use the shared band lookup; never recalculate an existing order fee from current settings.
- The client service fee uses progressive 45%/25%/15% brackets at PHP 2,000/20,000 per shop delivery group; `docs/SERVICE_FEE_API.md` defines schedule locks and preview. Accept-first Express alone uses schedule version 3 (minimum-or-rate, total rounded up to PHP 0.50 by default; `docs/EXPRESS_API.md#accept-first-express-send-accept-then-pay`). Accepted quotes snapshot the schedule, amount, fulfillment, and generalized online/direct allocation plan; legacy flat-rate snapshots remain unchanged. Cash delivery is off by default. Supplier-proof approval states are retired.
- Checkout is 100% up front by default: the setting `downpaymentPercent` (100 or 75) is snapshotted per order, like the rider split. A zero balance stays in the installment list as `final_online` with status `not_required`; balance gates must use `paymentSettled` (`src/operational-model.js`), never `status === "confirmed"`. The legacy `order_match_qr_75_25` plan without a split snapshot falls back to 75/25. Contract: `docs/OPERATIONAL_MODEL_V2_API.md#upfront-checkout`.
- Supplier payout stages are snapshotted per order as `payoutPlanVersion` (1 = legacy 50/15/25/10, 2 = regular escrow 40/35/25, 3 = frozen rider-paid cash, 4 = new Express 100% after handover). Shares live only in `src/payout-plan.js`, mirrored per version by SQL `validate_order_payout_stages`; a new split is a new version plus a forward migration, never an edit to a published plan. Only Operations/Super Admin release plan-2 stages; the client's confirm only closes the window. Contract: `docs/OPERATIONAL_MODEL_V2_API.md#supplier-payout-milestones`.
- Clients receive the item subtotal, service fee, delivery pass-through, total, and their payment plan, but never supplier payout or milestone amounts. All order responses go through the role-aware projection in `src/operational-model.js`. `publicOrderFor` is a deny-list, so any new field on `orders.data` is visible to every party until it is stripped there — `physicalInvoiceRequest` is owning-client and ops/super only.
- Rider delivery split settings, immutable order/job snapshots, legacy pass-through preservation, and earnings fields: `docs/OPERATIONAL_MODEL_V2_API.md#rider-delivery-split`.
- Regular version-2 handovers require finished unpacked photos and GRIDGO QA before readiness (Express document shop readiness skips those gates; `docs/EXPRESS_API.md`), then rider inspection, packing photo and signed pickup. Plan-1 and already-ready jobs keep the legacy flow; receipt scans stay optional unless the Super Admin `shopReceiptScanRequired` switch is on (`docs/SHOP_RECEIPT_SCAN_API.md`). All staff production corrections require a listed reason plus note. Contract: `docs/SHOP_HANDOVER_API.md`; signed galleries retain role-scoped privacy.
- Claims/issue holds block payout. Confirmed supplier-principal collection caps automatic supplier payout. Rider pickup requires per-line counter counts plus the six-check gate (contract: `docs/OPERATIONAL_MODEL_V2_API.md#counter-count`); a count mismatch escalates and pays nobody. Six passes move nothing on their own: legacy `POST /dispatch/:id/pickup-checklist` requires the rider-attached `signature.fileId`; version-2 checklists record inspection only, and `/pickup-confirm` requires an inspection-bound packed photo and signature. Contract, refusal codes and projection rules: `docs/OPERATIONAL_MODEL_V2_API.md#supplier-handoff-signature`. New purposes and order fields ride in `files.purpose` (free text) and `orders.data` jsonb, so this needed no migration.
- Any path that suspends supplier lines with the account must tag each line `approvalSuspensionCaseId`/`approvalSuspensionPreviousState` (jsonb `data`); `suspendedWithAccount` in `src/approval-cases.js` decides what `POST /approval-cases/:id/restore` `restoreServiceIds` may bring back. Contract: `docs/OPERATIONAL_MODEL_V2_API.md#approval-queue-and-decisions`.
- Client `accountType` is `individual | business | organization`; activation defaults to `individual`. Never infer it from `orgName`; non-client roles omit it. `POST /me/business-application` (and legacy `POST /me/business-apply`) opens a pending `business_client` case — do not flip `accountType` until Super Admin approves it. A pending application lives on its approval-case snapshot, never on the profile: `client_profiles_check` forbids business fields on a personal row and stays, because nothing clears them on reject.
- Business/organization checklists, email codes, officer history/handover, quarterly confirmation and staff notices: `docs/ORGANIZATION_ACCOUNTS_API.md`. Officer snapshots belong to orders/invoices; handovers retain the current officer until approval. Client verification files are staff-read-only.

Late-production warnings, the Super Admin deductions gate (off by default), net payout adjustments, and recent-lapse matching weight: `docs/PRODUCTION_PENALTIES_API.md`. Published payout shares remain gross; stage `amountMinor` is net of `productionDeductionMinor`.

Hub QR claims, invited `staff` memberships/configurable role profiles, handout logs, delivery OTPs, unclaimed reminders and private supplier invoice scans: `docs/HUB_HANDOVER_API.md`. Never bypass a governed handover through the legacy collection or transition routes; issued credentials are immutable and ordinary order projections must omit them.
Organization discounts and non-tax statements: `docs/ORGANIZATION_MONEY_API.md`. Discounts reduce only each shop group's service fee; order discount snapshots are immutable.

## Permanent shop codes

The [counter sign contract](docs/SHOP_CODES_API.md) covers the separate
permanent registry, sign downloads and scan counts. Approval assigns the
code by trigger. Keep sign data outside whole-store saves. Public lookups
only use the approved client catalogue and require their own switch.
Check the authenticated [design preview](docs/DESIGN_PREVIEW_API.md) on
every sign management action, even for staff and signed-in shop owners.

## Geography

Orders snapshot `pickup` and `dropoff`; supplier users may have a shop point. Existing order pickup/money never changes when a shop moves. Rider pings are authorized to the assigned/related parties. Rider location and Operations map contracts: `docs/OPERATIONAL_MODEL_V2_API.md#rider-location`.

Coordinates use constrained latitude/longitude columns. Current database queries select an order point or the latest ping by order/time, so PostGIS is not installed.

## Taxonomy and supplier services

`docs/TAXONOMY_API.md` is authoritative. The store is flat: references hold category codes and `categoryTree` is derived per request. Retired input aliases still resolve, but supplier service records are not silently rewritten.

A category or subcategory can be deleted (`DELETE /taxonomy/{categories,subcategories}/:idOrCode`, `src/taxonomy-delete.js`) only when nothing stands on it and the build does not seed it; everything else is a `409` with a usage breakdown, never a cascade. The seed appends missing taxonomy rows, so a shipped entry is retired with `active: false`, never deleted.

Supplier service states are `draft | pending_verification | live | suspended | withdrawn`. Supplier matching requires eligible live services plus approved or complete pending-shop eligibility under `docs/SUPPLIER_VERIFICATION_API.md`; assignment remains manual.

Artwork design links are cart-line `artworkLinks`, snapshotted immutably at checkout and projected with scoped `productionItems`; `POST /artwork/link-check` is an anonymous-provider probe for signed-in clients, never proof of edit permission. Contract: `docs/ORDER_MATCH_API.md#artwork-design-links`.
Checkout enforces fresh link probes and server upload verdicts; supplier access/inbox/realtime stay held until Operations passes `order.fileCheck` (accept-first Express passes it automatically at send). See `docs/ORDER_MATCH_API.md#artwork-checkout-gate-and-operations-handoff` and shared gates in `src/artwork-gates.js`.

Supplier readiness separates legacy setup checks, operational listing eligibility, and request-specific capacity/deadline diagnostics; see `docs/SUPPLIER_CATALOG_API.md#supplier-readiness-diagnostics`. Matching and readiness share shop gates in `src/supplier-eligibility.js`.

[Preview products](docs/PREVIEW_PRODUCTS_API.md) live in preview_products under the domain lock. A private draft and an approved form share a pause flag. Keep preview photos on private signed URLs and retain both forms' file references. The server turns each selection into a client-only whole-job quote listing. The pcart_ namespace enforces tester checks even on scoped reads without quote rows. Recheck the approved version on checkout. Advance it only for a changed published form, and require a live service on every approval. Use `previewShopSql` to check an active enrolled owner in the shop’s audience before discovery, queue limits, file access, quote actions and cart projection. The supplier ID can belong to a former owner or manager. Preserve the order snapshot after placement. Riders get only `confirmedProduct: true` on a product line, never the selection, and no field on other lines; `whole_job` alone does not mean a preview product. Never expose these rows through Add products or ordinary catalogue reads. A big order of one is priced in `src/order-flow-products.js` on scratch tables. Its listing and closed quote request are stored only at checkout. An Ask brief saves its own big order decision when sent, and `agreedAskDecision` lets checkout use it only for the exact option Operations published. An Ask product cart is paid online at any quantity (`askProductCart` in `src/preview-pay.js`).

The preview editor's owner-only options resolve service aliases and route
Documents, Plans and Scan and copy to [Paper and prices](docs/PAPER_PRICES_API.md).
Known types can include editable examples from `preview-product-starters.js`.
These populate new drafts only. They grant no service access and never
price a cart. Keep custom products and saved versions independent of them.
Enforce the same boundary on custom review mappings and old cart acceptance.
Price-step samples use the buyer selection and fee functions. Keep submission
hints and comparisons private and compare against the published form.

Listing approval, grandfathered live rows, private revisions, required specs, and product-type requests follow `docs/SUPPLIER_CATALOG_API.md#listing-review-and-product-type-picker`. Client pricing and matching must use `approvedCatalogView`; review decisions never clear visibility or take-down holds.

Super Admin listing take-downs and shop-controlled republication follow `docs/SUPPLIER_CATALOG_API.md#staff-listing-index-and-take-down`.

Production durations use exact minutes for same-day work and whole shop working days for multi-day work; legacy hour-only writes stay exact; conversion, release-gap fields, and calendar refusal rules: `docs/SUPPLIER_CATALOG_API.md#production-time-in-working-days`, `src/production-days.js`. Order duration snapshots stay immutable; historical promise corrections require reviewed recovery.

Shop listings live under a service line (`docs/SUPPLIER_CATALOG_API.md`). They never create matchable capability. Additive fields are `subcategoryCode`, `pricingUnit`, `packageQty`, and inherit/override turnaround. Tarpaulin listings (`tarpaulins_outdoor_banners`) require integer `printerMaxWidthFeet` (1–20); other families store null. Starters are copied at create time. Shop-board hunt is `GET /me/catalog-items?q=` (PostgreSQL `search_tsv` + `pg_trgm` on `supplier_catalog_items`); it does not affect matching.

Season awareness windows and Super Admin-only rollout controls are defined in `docs/SEASON_WINDOWS_API.md`. Scheduled season pushes default off; `noticeQueuedAt` is immutable and never reset by edits.

## Files and push

`docs/STORAGE_API.md` is authoritative. File states are `pending_upload | ready | delete_pending | deleted`. Supplier and rider verification documents stay private to their respective owner and ops/super.

- `save()` is the notification/outbox and realtime enqueue boundary; delivery occurs after commit. Do not send at individual notification append sites. Queue invalidates with `queueInvalidate` / `queueOrderInvalidate` before `save()`; delivery contract: `docs/REALTIME_EVENTS.md`.
- Artwork/mockup lists and signed reads share `src/order-file-access.js`; job scope, single-shop legacy fallback, and unattributed multi-shop denial are defined in `docs/STORAGE_API.md#get-filesfileid--metadata`.
- Push failure must never fail its trigger. FCM v1 stays on `node:crypto` + `fetch`; do not add `firebase-admin`.
- `save()` kicks the single-flight outbox drain after commit (`kickPushDrain`); the lifecycle tick is only the retry backstop. Reach/delivery aggregates, `/health.push` since-boot fields, and the hourly `validate_only` stale-token sweep (`src/push-token-validation.js`, `device_token_checks`): `docs/OPERATIONAL_MODEL_V2_API.md#get-opspushstats`.
- One token belongs to one `user.id`. Anonymous registration is hostile input and exposes only a fixed `{ok:true}` body.
- Unclaimed handsets receive `everyone` announcements or app-scoped releases when their retained `appRole` matches; `data` stays exactly `{type:"announcement"}`, plus the fixed `releaseChannel`/`releaseTrack`/`storeTarget` on a release notice. Release routes, deduplication and rollout: `docs/RELEASE_ANNOUNCEMENTS_API.md`.
- Prune `INVALID_ARGUMENT` only when the violation identifies `message.token`.
- Application push data is allowlisted to `notificationId`, `type`, `orderId`, and `at` (plus `releaseChannel`/`releaseTrack`/`storeTarget` on release notices and `demandVersion` on version 3 `printer_demand`). Android Express offers, knocks and counted Clients waiting alerts wrap that data in Expo's fixed presentation envelope for category actions; see `docs/EXPRESS_API.md#supplier-offer-push`.
- Every implemented domain event writes a durable inbox row to each current `ops_admin` and `super_admin` membership (`privilegedAdminMemberships` in `src/notifications.js`). Super Admin is never invalidate-only. Contract: `docs/REALTIME_EVENTS.md`.

- File retention and audited early deletion: `docs/STORAGE_API.md#retention-and-daily-cleanup`, `src/file-retention-policy.js`, and `src/file-retention.js`. Automatic deletion ships OFF; review production dry-run counts before enabling `GRIDGO_FILE_RETENTION_DELETE_ENABLED`. All deletion paths, including retries, must preserve open-case holds.

## Deployment

`deploy/docker-compose.yml` is the server copy but CI never installs it. PostgreSQL uses named volume `gridgo_postgres_data` and private network `gridgo-api-storage`; it has no production host port. API and MinIO container names are proxy addresses and must remain stable.

Every merge to the default branch builds/tests/publishes and invokes the restricted deploy command. CI must keep proving the named PostgreSQL volume survives both API replacement and database-container recreation.

MinIO and `mc` are GRIDGO-built from pinned upstream source (upstream withdrew its images) and published by `.github/workflows/minio-images.yml` as `ghcr.io/gridgoph/{minio,mc}`; compose and CI smoke pin them by tag and digest. Never re-push an existing tag. Details: `docs/STORAGE_API.md#minio-images`.

Uploads spool to `$PWD/.tmp/uploads`; the image must keep it writable by uid 1001. `/health` reports database, storage, push, `commit`, and `builtAt`.

## Constraints

- Plain `node:http`; approved direct dependencies are `pg`, `node-pg-migrate`, `minio`, `@clerk/backend`, `nodemailer`, `web-push` (shop and client browser push), and `sharp` (small photo copies).
- Authorization on every non-public route; errors use `{ error: "snake_case" }`.
- Public landing support tickets live in `support_admins` / `support_tickets` (`src/support-desk.js`). They use `DATABASE_URL` through `database.query` / transactions, not a second Pool. Desk access (tickets and `/issue-reports`) is a Clerk session whose verified primary email is on `SUPPORT_DESK_ALLOWED_EMAILS` (`deskOperatorFromRequest`); `POST /admin/login` is retired and the landing origin must be a Clerk authorized party. Gmail replies are optional via `EMAIL_USER` / `EMAIL_PASSWORD`.
- The Super Admin Tracker (`src/tracker.js`, contract `docs/TRACKER_API.md`) reads and writes GitHub issues labelled `tracker` over plain `fetch` with the server-only `GITHUB_TRACKER_TOKEN`; GitHub stays the status source of truth, PostgreSQL keeps only `tracker_decisions`. Unset token = `503 tracker_not_configured`; unset `FIRSTMATE_TRACKER_TOKEN` = firstmate routes `404`. Its writes hold the `gridgo-tracker` lock during GitHub calls and take the domain lock only for the final audit commit. Tests mock GitHub via `GITHUB_TRACKER_API_URL`; never call the real API.
- Public issue reports from the landing `/report` page live in `issue_reports` / `issue_report_screenshots` (`src/issue-reports.js`, contract `docs/ISSUE_REPORTS_API.md`). Filing is public; reading and marking use the Clerk support desk gate (`/issue-reports`) or an Operations / Super Admin Clerk session (`/ops/issue-reports`, the dashboard); firstmate uses `/firstmate/issue-reports` with the `FIRSTMATE_TRACKER_TOKEN` bearer to mark reports `tracked` with a `trackerIssueUrl` (it files the GitHub issue itself).
- Do not add JSON persistence, a JSON importer, local auth fallback, seeded users, or file blobs in PostgreSQL.
- For local live-data experiments, use an isolated database and free high API port. Never target another lane or use broad process-kill commands.

## Paper and prices preview

[Contract](docs/PAPER_PRICES_API.md). The sparse editor in
`src/paper-prices.js` delegates table edits to Add products. Capability
switches and width live separately from rates. For a new matching path, call
`paperRestriction` before pricing and `paperEligibility` on each approved
listing and prepared print. Market rates require explicit paperMarketOptIn,
approved equipment and preview enrollment. See src/market-prices.js. The paper-express module adapts directory, scanner and
order checks. Only an authenticated preview request can set the in-memory
symbol. Later order actions derive the decision from stored server terms.

Check legacy option prices separately on each first paper row, including
on partial matrices. Review must compare pending conversions against the
current fallback terms before replacing an approved snapshot. A confirmed
top-up is a collection even when the shop can no longer print the job.
Recheck stored terms before dispatch and use the existing refund or
Operations hold. Scan tickets preserve placement as well as scale.

## Shop team messages

[Team chats](docs/TEAM_CHATS_API.md) use a selected supplier session, the
signed-in person's preview enrollment, a current enrolled owner and actual
memberships in an approved shop. The original business ID can outlive
ownership. PIN sessions and unrelated roles have no access. Recheck every
participant on each request. GET uses one repeatable-read snapshot. POST
uses the domain transaction. Keep content and activity out of the domain
serializer, assignment records, support tools, notifications and push.

Use the delivery rows for history, unread counts and cursor checks. They
record the audience at send time. A direct thread ID is only a lookup key.
Only its current pair can use it. Presence is a shop-specific foreground
heartbeat, never the general sign-in timestamp. Client rows share the
existing shop inbox query and projection before merging and paging.
