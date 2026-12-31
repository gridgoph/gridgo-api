# Supplier catalog API

See [client catalogue privacy](CLIENT_CATALOG_PRIVACY.md) for additive GRIDGO
price fields, signed-in `/ops/catalog/*` and `/me/catalog-preview` reads, and the
staged removal of legacy public shop prices/identity. Phase 1 keeps existing
responses compatible; new clients should use the client fields and quotes.

Supplier catalog items are shop-owned listings under one taxonomy-governed service line. They do not replace `GET /catalog` platform products or make a non-live service matchable. Prices and modifiers are safe integer PHP minor units.

Effective unit price is `max(0, basePriceMinor + selected modifiers)`. Matching stays on the service line.

The `/supplier-services` directory supports optional
[`limit`/`cursor` pages](STAFF_LIST_PAGINATION_API.md) within its existing staff/supplier scope.
Unpaged callers keep their complete response and ordering.

## Public browse

Signed-in optional, same as `GET /catalog`. Invalid bearer tokens still return `401`.

- `GET /accepted-file-formats?q=` returns the platform registry a listing may tick (`code`, `displayName`, `inputKind`, `extensions`, `mimeTypes`, `aliases`, `uploadable`). `uploadable` is true only for file types `POST /files` purpose=artwork can sniff (JPEG, PNG, WebP, PDF, Photoshop). 3MF/STL stay in the registry with `uploadable: false`. Optional `q` (1–40 characters) adds `resolution`: `matched` ticks that code, `link_only` / `unknown` tell the shop to tick Any other https link. A shop cannot invent a code.
- `GET /catalog/shops?categoryCode=&cursor=` feeds the shop maps with approved shops that currently have at least one complete active item under a live service. The [map visibility switch](SHOP_MAP_VISIBILITY_API.md) for the app's role applies to this index.
- Add `includeBoards=true` to the shop index to receive the same public `services[].items` as the individual boards, with prices and photo URLs. This mode returns up to four shops per page. Follow `nextCursor` for the remaining shops. The default page contains up to twenty summaries.
- `GET /catalog/shops/:supplierId` returns the shop, live service lines, and complete active items.
- `GET /catalog/items/:itemId?optionIds=` returns one public item. `fromPriceMinor` is `basePriceMinor` plus the cheapest active option in each **required spec** group. Add-on groups are not included until selected via `optionIds`. `optionIds` (repeat or comma-separated) computes `effectivePriceMinor` as `max(0, base + selected modifiers)`. `fromPriceMinor` / `effectivePriceMinor` stay the shop amounts. Client-facing GRIDGO amounts (shop + live `serviceFeeRateBps`) are additive: `clientFromPriceMinor`, `clientEffectivePriceMinor`. Supplier `/me/catalog-items` is unchanged. Accepted formats include `inputKind` (`file` or `url`). `prepSteps` is the ordered before-they-order guide.
- `GET /catalog/media/:fileId` returns metadata for a photo or shop image that is already public. For optional public image bytes and mandatory revalidation, see [Storage](STORAGE_API.md#revalidated-public-catalogue-photos).

A listing is public only when the owner has a current `supplier` membership, the supplier case is approved or meets the [complete pending-shop verification policy](SUPPLIER_VERIFICATION_API.md), the service is `live`, the item has an approved version and is active, it has a ready photo, every option group has an active option, the effective accepted-format set is nonempty, and a `tarpaulins_outdoor_banners` listing has `printerMaxWidthFeet`.

## Shop self-service

Requires a database `supplier` membership. Pending and rejected suppliers may edit. Nothing is public until approval + live service + complete active item.

Listings may offer a paid sample (`sampleAvailable`, `samplePriceMinor`, live without review); see [SAMPLE_FIRST_API.md](SAMPLE_FIRST_API.md).

```text
GET                    /accepted-file-formats?q=
GET                    /listing-starters?subcategoryCode=
GET, PATCH             /me/supplier-profile
GET, PATCH             /me/supplier-payment-terms
GET, POST              /me/supplier-services
GET, PATCH, DELETE     /me/supplier-services/:id
PUT                    /me/supplier-services/:id/file-formats
GET, PUT               /me/supplier-services/:id/pricing
GET, POST              /me/catalog-items
GET, PATCH, DELETE     /me/catalog-items/:id
PUT                    /me/catalog-items/:id/file-formats
POST                   /me/catalog-items/:id/option-groups
PATCH, DELETE          /me/catalog-items/:id/option-groups/:groupId
POST                   /me/catalog-option-groups/:groupId/options
PATCH, DELETE          /me/catalog-option-groups/:groupId/options/:optionId
POST                   /me/catalog-items/:id/photos/reorder
GET, POST              /me/catalog-items/:id/prep-steps
PATCH, DELETE          /me/catalog-items/:id/prep-steps/:stepId
POST                   /me/catalog-items/:id/prep-steps/reorder
GET                    /me/supplier-readiness
POST /files            purpose=catalog_item_photo | supplier_shop_image
POST /files/:fileId/attach
```

`GET /me/supplier-profile` returns `{ profile }` with `userId`, `shopName`, `contactName`, `shop`, `pickupAvailable`, `phone`, `email`, `version`, `updatedAt`, and `media[]`. `phone` and `email` are the signed-in account's, not the shop record's; `phone` is `null` until a number is stored.

`PATCH /me/supplier-profile` accepts `shopName`, `contactName`, `shop`, `pickupAvailable`, and `phone`, and answers with the same shape as the read. Saving `shopName` also writes `users.supplierName`, which is the field `GET /auth/me` → `publicUser` already exposes to Account. A shop-name-only or phone-only edit still bumps `version` and `updatedAt`. Phone accepts `09XXXXXXXXX`, `639XXXXXXXXX`, and `+639XXXXXXXXX`, tolerating spaces, dashes, and parentheses, and is stored canonically as `+639XXXXXXXXX`. Anything else, including a blank number, is `400 invalid_supplier_profile` with `field: "phone"` and persists nothing. Numbers captured at enrollment are left exactly as they were stored. Email belongs to the GRIDGO sign-in, so sending `email` is `400 email_not_editable`. Clerk identity copy may refresh the account email from Clerk's primary address and will not steal an address already on another GRIDGO user.

`GET /me/catalog-items` lists **this shop’s** listings only. Hunt does not make a listing matchable and does not change `GET /catalog` or `GET /catalog/shops`. Matching stays on the live service line.

Query params:

| Param | Meaning |
|---|---|
| `q` | Optional hunt string. Trimmed; blank/whitespace is the same as omitting it. 1–80 characters. Longer values or a NUL byte are `400 invalid_catalog_query`. |
| `subcategoryCode` | Standing kind-of-work filter. Intersects `q`. |
| `active` | `true` or `false`. On-the-board vs hidden. Intersects `q`. Other values are `400 invalid_catalog_item`. |
| `sort` | `board` (default, `sort_order, id`), `name` (`lower(name), id`), `price_low`, `price_high`, `fastest` (override hours then inherited service hours). Invalid `sort` is `400 invalid_catalog_query`. With `q`, rank is applied first, then this sort, then `id`. |
| `limit` | Page size. Default 20, max 50. |
| `cursor` | Opaque `base64url(JSON.stringify({ k, id }))` from a previous `nextCursor`. Invalid cursors are `400 invalid_cursor`. |

`q` is ranked in PostgreSQL (`websearch_to_tsquery('simple')` on `search_tsv`, then `pg_trgm` / `ILIKE` fallback for prefixes such as `tarp`). The search document is the listing name, description, subcategory label, option labels, and prep-step titles. It is shop-scoped: another shop’s listings never appear.

Response (additive):

```json
{
  "items": [ /* privateCatalogItem[] */ ],
  "nextCursor": "… omitted when this is the last page",
  "total": 12
}
```

`total` is the filtered count (same predicates as the page, no rank). `GET /catalog/shops` does not accept `q` in this slice.

`POST /me/catalog-items` accepts `starterId?`, `subcategoryCode`, `pricingUnit` (`per_unit` | `per_package`), `packageQty?`, `turnaroundMode` (`inherit` | `override`), `turnaroundHours?`, `minimumTurnaroundHours?`, `printerMaxWidthFeet?`, `printLayouts?` (layouts the shop prints; [print layout](PRINT_LAYOUT_API.md#shop-marking-layouts-on-a-listing)). A starter is copied into catalog rows at create time and is never referenced after. `minimumTurnaroundHours` is the soonest the listing can be ready; `turnaroundHours` is the promised ready-in. On inherit both are null. A soonest later than the promise is `400 invalid_catalog_item`.

Create and PATCH also accept `express` (boolean, default `false`): the shop's same-day switch, applied at once without listing review. Contract: [Express listings](EXPRESS_API.md).

`POST /me/catalog-items/:id/photos/reorder` takes `fileIds` of the samples that stay, in board order. A shorter list drops the missing photos from the draft. Files still used by its approved version stay referenced until replacement approval. Every sent id must already be on the listing; an unknown id is `409 catalog_item_stale`.

### Printer max width (`printerMaxWidthFeet`)

Integer feet, 1–20 inclusive. SQL column `printer_max_width_feet` on `supplier_catalog_items`. This is the shop's printing-machine cap, not `minimumWidthMilli` (the smallest billable size).

- Required on create, and on any mutation that would put a `tarpaulins_outdoor_banners` listing on the board. Missing, null, non-integer, or out of range is `400 printer_cap_required` with `field: "printerMaxWidthFeet"`.
- On every other subcategory the field must be `null`. Sending a non-null value is `400 printer_cap_not_applicable`.
- Private and public listing projections include `printerMaxWidthFeet` (`null` when the listing is not tarpaulin).
- A tarpaulin listing is not complete and not public without it.
- Matching and cart: if the request or line has a width in feet (structured spec, selected size option, measurement, or an existing size field already on the line), the listing is ineligible when requested width > `printerMaxWidthFeet`. If no width is present, the line is not newly failed.

Existing-record mutations require `expectedVersion` or `If-Match`. DELETE may send `If-Match` with no JSON body. Caps: 8 photos, 6 option groups, 20 options per group, 8 prep steps. Option groups have `kind` `spec` | `addon` and optional `helpText`. A group may be created with zero options; it cannot go on the board until it has an active option. Addon groups are optional. Options use integer `priceModifierMinor` and optional `specBinding` to governed fields only; a custom label with no binding is valid. Deleting an item referenced by an order snapshot archives it (`active=false`); a never-ordered item is removed.

`GET /me/catalog-items/:id` always returns `{ item }` with `item.id` and `photos[]` of `{ fileId, sortOrder, altText }` (private photos may also include a short-lived `downloadUrl`). `prepSteps` is `[{ id, sortOrder, title, body }]`.

## Supplier readiness diagnostics

`GET /me/supplier-readiness` is supplier-only and reads the caller's shop. It does not change approval, listing publication or matching eligibility. The original `readyForApproval`, string `missing[]`, and `publishableServiceIds` fields retain their exact setup-check semantics. `/auth/me/supplier` and Operations approval readiness are unchanged.

Use **`operational.ready`** for whether at least one listing passes the shop and public-listing gates. Use each `operational.listings[].ready` for that listing's standing. Do not label a matchable shop “Not ready” using `readyForApproval` or `profileCompletion.complete`: setup requirements include a shop image and service-default formats, while matching permits listing-format overrides and does not require a shop image.

```json
{
  "readyForApproval": false,
  "missing": ["review_ready_service_line", "shop_identity_image"],
  "publishableServiceIds": [],
  "operational": {
    "ready": true,
    "missing": [],
    "listings": [{ "catalogItemId": "item_example", "ready": true, "missing": [] }]
  },
  "profileCompletion": {
    "complete": false,
    "missing": [
      { "code": "review_ready_service_line", "message": "Complete at least one live or submitted service line with pricing, turnaround and default artwork formats.", "action": "edit_services" },
      { "code": "shop_identity_image", "message": "Upload a shop identity image to complete your shop setup.", "action": "upload_shop_image" }
    ],
    "services": [{ "supplierServiceId": "service_example", "missing": [
      { "code": "service_default_formats", "message": "Choose default artwork formats for this service line to complete setup. Listings may use their own formats for matching.", "action": "edit_service_formats" }
    ] }]
  },
  "requestEligibility": { "evaluated": false, "input": null, "listings": [] }
}
```

All new `missing[]` entries have `{code,message,action}`. Render every entry; `action` is a stable app navigation/action key, not an API URL. An `option_group` entry also has `optionGroupId`. Listing entries include shop blockers as well as their own blockers. The shop-level list includes `no_matchable_listing` if no listing passes; inspect the listing entries for all concrete fixes. An empty board also returns this code. Other incomplete/hidden listings do not block a shop with at least one eligible listing. `profileCompletion.services[]` explains every service's setup gaps, including optional unfinished lines even when another line already satisfies the setup checklist.

### Request-specific checks

Optional query parameters: `deadline` (ISO date/time with offset), `units` (positive safe integer), `widthFeet` (positive finite number). For example:

```text
GET /me/supplier-readiness?deadline=2026-11-10T15:59:59Z&units=100&widthFeet=6
```

With any of these supplied, `requestEligibility` has `evaluated:true`, normalized `input`, and one result per owned listing. Operationally blocked listings have `{catalogItemId,evaluated:false,eligible:null,missing:[]}`; their blockers remain in `operational`. Checked listings have `{catalogItemId,evaluated:true,eligible,missing}` and, when scheduling succeeds, `projection:{startsAt,readyBy,limitedBy,capacityDays,jobsAhead}`. `readyBy` is the shop's own ready time; the padded client promise is never returned to the supplier. `limitedBy` is `capacity | turnaround`.

Request checks reuse matching's printer-width and queue/calendar projection, including default opening hours, closures, live-service daily capacity, turnaround and platform allowance. A missed deadline is a request failure, never a setup failure. Quantity capacity can delay a promise; it is not a new standalone maximum-quantity gate. A bounded calendar that cannot fit the work returns `shop_never_open` on that listing, without hiding diagnostics for other listings. Without a deadline there is no deadline filter; without a width there is no width filter.

This is a supplier diagnostic preview, not a match or reservation. `operational.ready` means the static shop/public-listing gates pass, not that every request will match. The client's selected active subcategory, width (including structured specs/options), deadline, exclusions, and ranking still determine actual results. Zone remains a ranking/pricing input, not a new readiness gate. Neither endpoint writes state. Invalid numeric input returns `400 invalid_readiness_request` with `field`; invalid deadline returns `400 invalid_deadline`. Existing authentication/account holds still apply before the route.

### Missing-step codes

The following is the complete new structured-code vocabulary. The legacy top-level `missing` remains strings.

| Code | Plain-English message | Action |
|---|---|---|
| `account_inactive` | Your account is not active. | `contact_operations` |
| `supplier_profile` | Complete your shop profile. | `edit_profile` |
| `shop_name` | Add your shop name. | `edit_profile` |
| `contact_name` | Add your shop contact name. | `edit_profile` |
| `shop_location` | Set your shop pickup location. | `edit_profile` |
| `shop_closed` | Your shop is marked closed for new work. | `open_shop` |
| `supplier_membership` | This account has no supplier membership. | `contact_operations` |
| `supplier_not_approved` | Your shop needs Operations approval before clients can match with it. | `view_approval` |
| `no_matchable_listing` | No listing is eligible for matching. Complete the steps listed for your listings, or add a listing. | `edit_listings` |
| `owning_service` | This listing needs a service line belonging to your shop. | `edit_listing` |
| `name` | Add a listing name. | `edit_listing` |
| `base_price` | Set a valid non-negative listing price. | `edit_listing` |
| `subcategory` | Choose a listing subcategory. | `edit_listing` |
| `printer_max_width_feet` | Set the printer maximum width to a whole number from 1 to 20 feet. | `edit_listing` |
| `accepted_file_formats` | Choose accepted artwork formats on this listing or its service line. | `edit_listing_formats` |
| `photo` | Attach at least one fully uploaded listing photo. | `upload_listing_photo` |
| `option_group` | Add or enable at least one option in this option group, or remove the group. | `edit_listing_options` |
| `template_price_required` | Every option on this listing needs a price above ₱0. Enter one, or remove the option. | `edit_listing` |
| `shop_confirmation_required` | Confirm the prices the GRIDGO team prepared for this listing. | `edit_listing` |
| `express_only` | This listing takes Express jobs only and is not on Express right now. Open it and save its Express prices; if they are already saved, message GRIDGO Operations. | `edit_listing` |
| `home_documents_only` | Home printers take Short, A4 and Long document printing only, so clients are not offered this listing. | `edit_listing` |
| `quote_only` | This listing is a price for one client's request, so other clients are not offered it. | `edit_listing` |
| `item_inactive` | This listing is hidden. Make it active to offer it to clients. | `activate_listing` |
| `service_not_live` | The parent service line is not live. Operations must approve or restore it before this listing can match. | `view_service` |
| `pickup_payment_terms` | Enable an available pickup payment option. | `edit_payment_terms` |
| `review_ready_service_line` | Complete at least one live or submitted service line with pricing, turnaround and default artwork formats. | `edit_services` |
| `complete_catalog_item` | Complete and activate at least one listing. | `edit_listings` |
| `shop_identity_image` | Upload a shop identity image to complete your shop setup. | `upload_shop_image` |
| `service_not_submitted` | Submit this service line for review or ask Operations about its status. | `view_service` |
| `pricing_basis` | Set the pricing basis for this service line. | `edit_service` |
| `turnaround` | Set a positive whole-number turnaround for this service line. | `edit_service` |
| `service_default_formats` | Choose default artwork formats for this service line to complete setup. Listings may use their own formats for matching. | `edit_service_formats` |
| `printer_capacity_exceeded` | The requested width exceeds this listing's printer maximum width. | `choose_smaller_width` |
| `deadline_not_met` | This listing cannot meet the selected deadline with the current queue, opening hours, turnaround and quantity capacity. | `choose_later_deadline` |
| `shop_never_open` | The schedule cannot fit this work within the scheduling horizon. Review opening hours, closures and requested quantity. | `review_schedule` |

A listing that sells on Express (`listingExpress`) is judged with the Express gates, so an Add products Documents or Plans table that is on Express reads ready; `express_only` names one that is not on Express right now (prices not saved since the Express release, or the Add products switch is off). `shop_missed_jobs` (New jobs are paused because your shop missed jobs in a row. Resume from the Home screen of the GRIDGO shop app, or message GRIDGO Operations. / `contact_operations`) is a shop gate; only the shop app's Home screen can resume it. A code without a step here never fails the route: it is logged once as `readiness_step_unknown` and answered as a generic step with action `contact_operations`. `tests/supplier-readiness-steps.test.js` fails when a readiness source can emit a code without a step.

Pending-shop gates additionally use `document_service`, `payout_qr`, `verification_deadline` and `verification_recovery` ([contract](SUPPLIER_VERIFICATION_API.md)). Shop gates use `account_inactive`, `supplier_profile`, `shop_location`, `shop_closed`, `supplier_membership`, `supplier_not_approved`, and the aggregate `no_matchable_listing`. Listing gates use `owning_service` through `service_not_live` in the table, plus inherited shop gates. Profile completion uses the legacy setup codes plus `shop_name`, `contact_name`, and `shop_location`; per-service setup uses `service_not_submitted`, `pricing_basis`, `turnaround`, and `service_default_formats`. Only request results use `printer_capacity_exceeded`, `deadline_not_met`, and `shop_never_open`.

## Formats and snapshots

Seeded file codes: `pdf`, `png`, `jpeg`, `webp`, `psd`, `3mf`, `stl` (`inputKind: "file"`). Seeded URL codes: `canva_link`, `google_drive`, `dropbox`, `we_transfer`, `other_link` (`inputKind: "url"`). Service formats are defaults. Item `fileFormatMode=inherit` stores no item-format rows; `override` stores at least one active format. A plus-finder query resolves against this registry and its aliases; it never stores a shop-invented type.

`src/supplier-catalog.js` exports `createOrderLineSnapshot` and `appendOrderLineSnapshot`. They write the immutable line/option snapshot shape, including pricing unit, package qty, ready-in hours, and group kind. Checkout is not wired in this slice.

## Listing review and product-type picker

Migration `1791417600000_listing_reviews` runs after the current development
migrations. Existing active listings under live services are grandfathered as
`approved`; existing hidden/draft-service listings become `pending`. New listings
are always `pending`, including requests from released supplier builds. There is
no client-controlled approval field.

The existing create, PATCH, option-group/option, format, photo upload/attach,
reorder, and delete endpoints retain their request and response shapes. Suppliers
can save an incomplete listing incrementally. Creation and changes to price
(including pricing shape/tiers), product type, specs/variants, artwork formats or
photos automatically enter review. Name, description, prep text, ordering,
turnaround, Express, and active/hidden changes apply immediately. A submitted draft cannot
be approved until it meets the completeness checks below.

For an approved listing, review-sensitive edits retain an approved composite
snapshot. Public catalogue, public media, matching, readiness, cart pricing and
checkout use that version until Operations approves the replacement. The shop's
GET/list/edit responses show its current draft. Text edits remain immediate even
while a revision is pending. `needs_revision` also retains the approved version.
Versions protect reviewer decisions from concurrent supplier edits. Approving a
replacement changes the public listing version, so existing selection-token/cart
staleness checks still apply.

Private listing projections add:

- `reviewStatus`: `pending | approved | needs_revision`.
- `reviewReason`: a trimmed, shop-visible reason or null.
- `reviewedAt`: decision timestamp or null.
- `hasApprovedVersion`: whether an approved version exists, independently of
  service/account/visibility gates.

| Endpoint | Actor | Contract |
| --- | --- | --- |
| `GET /me/product-types?q=` | Supplier | `{productTypes}` for every active subcategory under an active category; case-insensitive name/code/examples search, max 120 characters. Each entry has `code`, `name`, `categoryCode`, `imageUrl` (nullable governed image), `photos` (at most one approved listing sample, with signed URLs), and `starters`. An empty photo set needs the app's placeholder. Choosing types never creates or expands service capability. Create one listing per selected type using the existing endpoint. |
| `POST /me/catalog-items/:id/submit` | Owning supplier | `{expectedVersion}` (or `If-Match`); validates completeness and submits/resubmits a draft. Returns `{item}`. New clients call this for **Submit for Review**. Released clients continue saving through existing endpoints, which enter review automatically. |
| `GET /ops/catalog-reviews?status=pending&after=` | Operations/Super Admin | `{items,nextCursor}`; status also accepts `approved` and `needs_revision`. Up to 50 items, cursor is the final item ID. Each draft includes `reviewBlockers`. |
| `GET /ops/catalog/items/:id` | Operations/Super Admin | Read the [approved listing](CLIENT_CATALOG_PRIVACY.md#signed-in-catalogue-reads) to compare with the draft. `item.expressPricing` contains the live rates in the same shape as the draft, including for Express-only Ask for price listings. It is `null` when the approved version has no rates, even if the draft adds its first rates. Only older servers omit the field on this route. |
| `POST /ops/catalog-reviews/:id/decision` | Operations/Super Admin | `{expectedVersion,status:"approved",photosUnbranded:true}` or `{expectedVersion,status:"needs_revision",reason}`. Returns `{item}`. Reason is required, trimmed, 1–2,000 characters. Approval requires an explicit human attestation that **every photo has no watermark, logo or shop branding**. A signup-generated standard document listing with no photos may be approved with `photosUnbranded` absent or false. |
| `POST /me/product-type-requests` | Supplier | `{categoryCode,name,description}`; active canonical category required; name 1–120 and description 1–2,000 trimmed characters. Returns `201 {request}` with `status:pending`. Does not create taxonomy or a listing. |
| `GET /me/product-type-requests?status=&after=` | Owning supplier | `{requests,nextCursor}`, at most 50, only the caller's requests. |
| `GET /ops/product-type-requests?status=&after=` | Operations/Super Admin | Same pagination across shops; optional review-state filter. |
| `POST /ops/product-type-requests/:id/decision` | Operations/Super Admin | `{expectedVersion,status:"approved",code}` creates an active governed subcategory with the requested name/category. `code` is a unique lowercase identifier (`[a-z][a-z0-9_]*`, max 100). Or `{expectedVersion,status:"needs_revision",reason}` sends back the request; the shop may file a corrected request. Returns `{request}`. Neither action grants a supplier service line or approves a listing. |

Submission and approval require all existing completeness rules plus at least one
required `spec` option group with a nonblank active variant. Every group must have
an active option, and the listing must have a ready photo and accepted artwork
formats. Use existing starter groups or the existing option-group endpoints;
there is no second free-text specs format. An incomplete submission/approval is
`409 listing_incomplete` with `blockers` (including `specs_required`). Incomplete
new listings can remain in the pending queue so released builds keep working.

Other errors include `400 photo_review_required`, `400 reason_required`,
`400 invalid_review_status`, `400 expected_version_required`,
`409 catalog_item_stale`, `409 listing_not_pending`,
`409 listing_already_approved`, `409 product_type_request_stale`, and
`409 product_type_exists`. Wrong roles receive `403`; unauthenticated requests
receive `401`. Supplier reads/submissions never reveal another supplier's draft.
Readiness adds `listing_not_approved` / `view_listing_review` for a new listing;
an approved version under revision remains operational if its other gates pass.

Review state is independent of `active`, account/service holds, and the listing
take-down fields from PR #153. Decisions never clear a suspension, change active
visibility, or restore a service. Restoring a taken-down listing still leaves it
hidden until the supplier republishes it. Photos used by the approved snapshot
retain private file references even after draft replacement/removal; approval
releases references to superseded samples. Pending photos never become public
media merely because another version of the listing is approved.

All writes use the existing domain transaction/lock and save/outbox boundary.
Submission/review/type-request events persist supplier and current Operations
and Super Admin inbox rows and queue catalogue invalidation. Audit records retain
the decision, reason, reviewed version, photo IDs and unbranded-photo attestation.
The migration refuses rollback while review state or type requests would be lost.

## Staff listing index and take-down

`GET /ops/catalog-items` and `GET /ops/catalog-items/:id` are readable only by Operations and Super Admin. The index returns `{ items: [{ shop: { supplierId, shopName }, item }], shops, total, nextCursor? }`; the detail returns `{ shop, item }`. Each private item includes prices and units, specs, photos, the shop's `active` switch, version and timestamps. These staff projections are never exposed to clients.

The index accepts `q` (trimmed, at most 80 characters), `subcategoryCode`, `supplierId`, `minPriceMinor`, `maxPriceMinor`, `limit` (1–50, default 50) and an opaque `cursor`. Prices are integer PHP minor units; invalid filters return `400 invalid_catalog_query`. Missing detail items return `404 catalog_item_not_found`. Photos use the same signed download decoration as the supplier catalogue.

Only Super Admin may call either action; Operations, suppliers, riders and clients receive `403 forbidden`:

- `POST /catalog-items/:id/suspend` with `{ "reason": "Correct the listing sample" }` takes one listing off the client board. The trimmed reason is required (`400 reason_required`) and capped at 2,000 characters (`400 reason_too_long`). It sets `active=false`, records the reason, timestamp and actor, and bumps the version. Repeating a take-down returns `409 listing_suspended` without replacing the reason, changing the version, or sending another notice. Sibling listings and the service line are unchanged.
- `POST /catalog-items/:id/restore` clears the take-down fields and bumps the version, but **leaves `active=false`**. The shop decides when to put it back on the board using its ordinary versioned `PATCH /me/catalog-items/:id`. A listing without a take-down returns `409 listing_not_suspended`.

Private listing detail, the staff index, and `GET /me/catalog-items` (including PostgreSQL search and pagination) carry `suspendReason` and `suspendedAt`, both null when there is no take-down. While a reason is set, the shop cannot PATCH `active=true`: the API returns `409 listing_suspended` with the reason. Taken-down listings cannot appear on the client board or in matching.

Each successful action commits the item, audit (`catalog_item.suspend` or `catalog_item.restore`, entity type `supplier_catalog_item`) and shop inbox notice together. `listing_suspended` tells the owning shop the reason. `listing_restored` tells it the take-down is lifted and the listing remains hidden until the shop turns it on. Both notices carry `catalogItemId`, use the supplier role, and invalidate the shop's notifications and catalogue after commit. Push data retains its existing privacy allowlist.

## Shop hours

Supplier hours/closures, temporary closure, same-day extensions, staff reads and audited changes are defined in [Shop hours](SHOP_HOURS_API.md). Base open days must have equal daily totals for this release; extensions do not change the working-day divisor.

## Production time in working days

A production day is one shop working day's open time, using its configured
schedule. The fallback is Monday–Saturday, 08:00–18:00 (600 minutes). Closed
weekdays, dated closures and split-shift breaks consume no production time.
Schedules without a positive, consistent daily length refuse duration writes
(`production_day_length_unavailable`). A same-day duration means less than a
working day of effort, **not a guarantee of calendar-day completion**: queue,
review, capacity and closing time still govern the server's ready/promise dates.

The release-2 single-choice editor uses
[`productionTime`](SCHEDULING_API.md#release-2-one-production-time-question):
exact hours or a minimum/maximum working-day range. Its `same_day` mode also
accepts longer legacy exact-hour values so a returned choice can be saved
without rounding. This mode name does not override scheduling's definition of
same-day effort or guarantee today's completion.

The earlier **Hours / Working days** picker and its legacy fields remain supported
with their existing validation:

- Hours sends integer `turnaroundMinutes` (for example 1 hour = 60, 1¼ hours =
  75), between 1 and `productionDayMinutes - 1`. Working days sends whole
  `turnaroundDays >= 1`. Send only the selected duration field in a PATCH.
- Listing ranges use the same choices for nullable `minimumTurnaroundMinutes`
  or `minimumTurnaroundDays`; the minimum cannot exceed the maximum in minutes.
  `turnaroundMode: "inherit"` clears all listing duration overrides.
- Services accept `turnaroundMinutes` / `turnaroundDays` and
  `rushTurnaroundMinutes` / `rushTurnaroundDays`. Standard reads also expose
  `standardTurnaroundMinutes` and `standardTurnaroundDays`.
- Speed tiers use `turnaroundMinutes` / `turnaroundDays`; starters expose
  `defaultTurnaroundMinutes` / `defaultTurnaroundDays` and are copied at create.
- Non-null explicit days take precedence if multiple representations are sent;
  otherwise minutes take precedence over legacy hours. A minute/hour write
  clears the corresponding days value. An explicit null clears an optional
  duration; required service/listing/tier durations cannot be cleared.

Responses include exact integer minutes and compatible hours (`minutes / 60`).
Days are null for exact minute/hour durations, and retained for day-based work.
`productionDayMinutes` identifies the shop divisor (null if its calendar cannot
be displayed). Day-based durations continue to follow the shop calendar before
checkout. Accepted order promises and duration snapshots never follow later
calendar changes. Public catalogue, match and cart listings expose the effective
inherited duration; private listing responses expose their overrides.

Older applications can keep writing `turnaroundHours` and the other `*Hours`
fields. **Hour-only writes now pass through exactly**, including longer legacy
values that are not whole working days: 48 hours is 2,880 minutes, not 50 hours.
The result must fit positive integer minutes (maximum 2,147,483,647). This legacy
compatibility path does not change the new picker's multi-day whole-days choice.
A 2-day write in the default calendar still returns 2 days / 1,200 minutes /
20 hours. Use the server's ready/promise timestamps for “Ready today” copy;
never derive a date by dividing duration by 24.

Migration `1791981000000` adds exact minute columns to listings, services, speed
tiers and starters, preserving the already-converted day durations. It also adds
immutable `turnaroundMinutesSnapshot` for new order lines. Historical snapshots
remain untouched. `productionItems` expose minute/day durations; checkout jobs
expose `estimatedProductionMinutes` and compatible `estimatedHours`.
`estimatedDays` is null when a job contains exact-duration lines or a reviewed
historical correction. Legacy integer hour columns retain rounded storage only;
API responses, checkout and queues recover exact hours from canonical minutes.

The published `1791936000000` migration is unchanged. It rounded source times
and overwrote old hour columns; the new migration cannot guess those original
values. [The reviewed recovery procedure](PRODUCTION_TIME_CORRECTION.md) handles
report 39853344 separately and is dry-run by default. New deployments never
execute the recovery script automatically.

## Paper and prices preview

[Paper and prices](PAPER_PRICES_API.md) edits the same listing Express rates. Add products tables keep their option IDs, paired plan sizes and review policy. Service and size switches leave the rates intact.

## Design preview products

The [tester product editor](PREVIEW_PRODUCTS_API.md) uses this service and format registry. Its drafts and approvals do not enter the regular listing index.

## Market prices preview

[Paper and prices](PAPER_PRICES_API.md#gridgo-market-prices-supplier-460) governs trial Express document rates, source tags and map highlights. Regular pricing and stored orders are unchanged.
