# Any product in design preview

[Design preview](DESIGN_PREVIEW_API.md) applies on every call, including review,
quote replies and starting checkout. Use a signed-in tester in the selected role.
The resource is absent (404) outside preview, wrong roles are forbidden and a
shop can only change its own records. All reads are private. Keep normal Add
products, the paper tables and existing listings on their current routes.

## Shop and review

Use the selected supplier owner's credentials and normal shop headers.
Load `GET /me/preview-products/options` for the picker and
`GET /accepted-file-formats` for files. Create each selection separately.
A custom product can use a free name and description in an active category.
Review maps it to an eligible subcategory in that category before it can sell.
A product never creates service capability.

| Method and path | Input and result |
| --- | --- |
| GET /me/preview-products | Own board, {items} |
| GET /me/preview-products/options | {categories, productTypes, services}, see picker below |
| POST /me/preview-products/price-preview | {draft,selection?}, read-only price step, returns {item,quote?} |
| POST /me/preview-products/preview | {draft,selection?}, a completed form. Returns the client {item} and optional {quote} with both priceMinor and clientItemSubtotalMinor, without saving |
| POST /me/preview-products | {draft}, even incomplete, returns 201 {item} |
| GET /me/preview-products/:id | {item} |
| PUT /me/preview-products/:id | {expectedVersion,draft}, replace the private form, retaining any approved version |
| POST /me/preview-products/:id/submit | {expectedVersion}, validate and send the saved draft |
| POST /me/preview-products/:id/copy | {expectedVersion,name}, distinct name, returns 201 with a new independent draft |
| POST /me/preview-products/:id/visibility | {expectedVersion,paused}, immediate for approved products |
| DELETE /me/preview-products/:id | {expectedVersion}, remove from both boards, preserve orders |
| GET /ops/preview-products | Operations or Super Admin review queue, {items}, pending by default, optional status=approved or needs_revision |
| POST /ops/preview-products/:id/decision | {expectedVersion,status:"approved",photosUnbranded:true,subcategoryCode?} or {expectedVersion,status:"needs_revision",reason} |

Writes return {item} except deletion returns {ok:true}. A stale version gets
409 product_stale. Private item fields are id, supplierId, version, status
(draft, pending, needs_revision, approved), reason, paused, draft, approved
(nullable), approvedVersion and photos (signed draft images). Saving while
pending withdraws that submission. Saving a partial correction while in
`needs_revision` keeps `status:"needs_revision"` and the reviewer's `reason`
on the private draft (without requeuing it for review, changing any published
`approved` view or copying `reason` into a copy) until the shop actually
resubmits, which clears `reason` on pending submission or immediate approval.
Submit again after revision. Approval
never clears pause. Sending only a name, preparation or timing change to an
approved product can update it immediately. The client version changes only
when published content changes. Resubmitting the same normalized form advances
the private version and preserves approvedVersion, including after a reviewer
maps a custom product back to the same type. Automatic and staff approvals
both require a live service. A suspended service returns 409 service_not_live
and leaves the private draft intact. No approval or visibility fields are
writable through draft.

The shop must be active and have at least one active owner membership
whose account is active, enrolled and in the shop's review-data audience.
The supplier ID stays with the shop after a transfer. A former owner or a
registering manager cannot qualify the shop. Each owner using the board
must qualify personally.

Discovery, review, private photos, Ask and both cart types recheck this rule.
The reviewer's current audience must match the shop. A mismatch omits the
item in every status and returns 404 on decisions, even with includeReviewData=1.
Private product photos require a qualifying owner or reviewer. Photos also
attached to ordinary listings keep their independent catalogue access.

### Picker and Paper and prices

The options response contains only active taxonomy choices, three paper links
and the owner's service lines. No other shop's examples of work, file URLs,
listing rates or service rates are included. Search locally across name,
code and examples, including Shirts for custom_apparel and Mugs for drinkware.

- `services[]` has `{id,categoryCode,state,expressAskPriceOnly,usable,dayMinutes?}`.
  Use the shop's `dayMinutes` when comparing a rush time in hours with
  ordinary working days. An inconsistent schedule omits this value.
  Submission always checks the current shop schedule.
  The category is canonical, including for legacy service aliases. Usable
  means eligible for submission, excluding withdrawn and Express-only lines
  and inactive categories. Only `state:"live"` can be approved.
- `categories[]` has `{code,name,supplierServiceIds}` for custom products.
  Service IDs list usable lines in that category.
- `productTypes[]` has `{code,name,categoryCode,examples,imageUrl,usable,
  supplierServiceIds,paperDestination,starter?}`. The image URL is nullable.
  A null destination and `usable:true` allow ordinary selection. When there
  are several IDs, let the shop choose. Empty IDs mean no usable line.
  Keep matching types discoverable in search. If a line is missing, show
  the service setup action instead of adding that type to the batch.
  Declaring a service is a separate, explicit action. Approval still needs
  a live line.

For familiar types, `starter` supplies an editable example with `name`,
`description`, `groups`, `pricing`, `productionTime` and `formatCodes` in
draft format. Show the short name in the picker. Copy the example only
when creating a new draft. Identify its prices as examples the owner
can change. The numbers are shop rates in centavos. Use the price preview
route for the corresponding client amounts. Never use an example as a
fallback rate or to change an existing draft, approved product or order.
The example grants no service access and supplies no file IDs. A shop can
choose an unbranded sample illustration for a known type. Upload it as
an ordinary catalogue image and wait for a ready file ID. The same photo
review applies. A custom product needs the shop's own photo.

Older responses and types without a starter use the existing blank editor.
Never replace a type's category, service or paper routing with a template.
If a file type is no longer offered, ask the shop to choose from the
current registry. An STL request needs a link option.

Check `paperDestination` first. Show these as direct links even without a
service. Never include them in a batch or open a product draft. All use
[GET and PATCH /me/paper-prices](PAPER_PRICES_API.md) and have
`usable:false` and empty IDs.

| code | name | paperDestination |
| --- | --- | --- |
| document_printing | Documents | documents |
| blueprint_cad_plotting | Plans | plans |
| scan_copy | Scan and copy | scanCopy |

Scan and copy is a service setting. Its picker code is synthetic. Creating,
copying, saving, previewing or submitting a governed type and approving a
custom mapping to one return 409 `paper_prices_required`. This applies to
all modes, including Ask. Existing private rows expose `paperDestination`
for routing. They can still be paused or deleted. A governed approval
cannot be shown again, ordered or used to accept an old quote or check out
an old cart (409 `product_stale`). Stored versions and placed orders are
untouched. Other products in the same categories, such as booklets, remain
eligible. The ordinary Add products picker and onboarding are unchanged.

### Saved edits

Read `item.submitAction` from a successful save or board read. Saving
alone never publishes. For a draft or revision the server normalizes the
saved form, including inferred category and service, against the current
approval. Use the returned private version for the existing submit route.
The server rechecks the form and permissions on submit.

| submitAction | Editor behavior |
| --- | --- |
| immediate | Show “Save changes”. Submit publishes immediately if still eligible, preserving pause. Only name, prep and standard or rush timing can change this way. An identical form preserves the published version. |
| review | Show “Send for review”. New products and changes to price, rush fee, choices, description, files, photos, type or service need review. |
| incomplete | Complete or correct the draft first. |
| unavailable | Resolve a conflict such as an inactive service for immediate publication or a missing photo. Follow a non-null paperDestination first. |
| null | Already approved or pending. Save edits before another submission. |

Private `item.priceComparison` contains `approved` (old published terms,
even when paused) and `draft` (new saved terms). Each is null without
pricing, otherwise `{mode,rates,rushFeeMinor}`. Rates are shop amounts
`{label,priceMinor}` with `minQty` for each or `cellId` for table. Use
each side's own labels, including pack count, units, quantity thresholds,
size and material. Compare by threshold or cell ID within the same mode,
never by array position. Ask has no rates. Rush fee is nullable. Compare
options, measurement limits and other edits from approved and draft.
These owner and reviewer fields never appear in buyer responses.

### Example draft in integer PHP centavos

```json
{
  "name":"Cut vinyl", "description":"Printed and trimmed", "custom":true,
  "categoryCode":"marketing_collateral", "supplierServiceId":"svc_...",
  "pricing":{"mode":"each","tiers":[{"minQty":1,"priceMinor":4500},{"minQty":20,"priceMinor":3900}]},
  "groups":[{"name":"Finish","kind":"spec","options":[{"id":"plain","name":"Plain","extraMinor":0,"active":true}]}],
  "photoFileIds":["file_..."], "formatCodes":["pdf","canva_link"], "prep":"Include bleed",
  "productionTime":{"mode":"days","minDays":1,"maxDays":1},
  "rush":{"productionTime":{"mode":"same_day","hours":2},"feeMinor":5000}
}
```

For known types send subcategoryCode. Choose a shop service in the same
category. Omit supplierServiceId when only one fits. For a custom product
without a subcategory the reviewer supplies it. Use POST /files with
purpose catalog_item_photo, then pass 1–8 own ready IDs in cover-first order.
The shop owner must be enrolled for client visibility. Shop writes use the
owner account. Choose active registry codes. If any selected file type cannot be
uploaded, also choose an active link format. This applies even when the list
includes an uploadable type such as PDF. Drafts may be incomplete. Submission
and approval both check the complete list. Use the existing productionTime choices. Rush is optional, faster,
charged once and unavailable for ask. Give each option a stable, unique
string ID. Use 1–6 groups, each with 1–20 choices, at least one active.
Pick exactly one active option from each spec group, and any active extras
from addon groups. Include at least one spec group.

| pricing.mode | Other pricing fields |
| --- | --- |
| each | tiers, 1–20 ascending minQty and priceMinor pairs |
| table | cells of {id,size,material,priceMinor}, 6 sizes by 4 materials maximum, omit unavailable cells |
| pack | priceMinor per pack and packQty (2–10000) |
| area | priceMinor per square foot, printerMaxWidthFeet (1–20), minWidthMilli and minHeightMilli in thousandths of a foot |
| length | priceMinor, unit (metre or foot), minLengthMilli |
| unit | priceMinor, unit (free text). Counts 1 each toward big order limits, whatever the text says. Use pack for a fixed count such as a box of 100 |
| job | priceMinor, quantity must be 1. Counts 1 toward big order limits |
| ask | No base price, the shop reply includes the requested extras |

New each, pack and table base prices for custom_apparel, flyers, business_cards,
brochures, id_photos and stickers_packaging_labels must be whole pesos.
Tarpaulins require pricing.printerMaxWidthFeet (area or ask). Custom products use
the same rules once mapped. Existing catalogue rates are untouched.

### Checking prices as the owner

POST `/me/preview-products/price-preview` while editing. Send a pricing
mode and any valid rates so far. Omit blank prices or unfilled tier/cell
rows. Include the known subcategoryCode for its whole-peso rules, groups
for active required choices and extras, and optional rush.feeMinor. No
name, description, service, photos, file formats or timing are needed.
Unrelated fields are ignored. This call does not save, sign files, validate
publication or start an order.

```json
{
  "draft": {
    "subcategoryCode": "drinkware",
    "pricing": {"mode": "each", "tiers": [{"minQty": 1, "priceMinor": 12000}]},
    "groups": [{"kind": "spec", "options": [{"id": "blue", "extraMinor": 250}]}]
  },
  "selection": {"quantity": 3, "optionIds": ["blue"]}
}
```

- Omit selection for rates alone. `item.pricing` mirrors the mode, with
  `clientPriceMinor` and `serviceFeeMinor` on each priced tier, cell or
  single rate. `item.requiredExtraMinor` is the sum of minimum active spec
  extras before fees, included in those client rates. Missing rates and
  Ask give null `clientFromPriceMinor` when no price is available.
  `item.groups` and optional `item.rush` use the client amounts below.
- To try an order, send all pricing inputs for the mode and a selection
  as for the client quote below, omitting expectedVersion. Use
  `optionIds:[]` before there are choices. Send explicit quantity, choices,
  cell, measurements and rush when applicable. Unknown or inactive
  selections and missing required inputs return 400 `invalid_product`.
- Both this endpoint and the existing completed `/preview` return
  `quote:{status:"priced",priceMinor,serviceFeeMinor,clientItemSubtotalMinor}`
  for priced samples. Ask returns `{status:"ask",priceMinor:null,
  clientItemSubtotalMinor:null,extrasMinor,clientExtrasMinor}` until a
  shop quotes. The completed preview also validates the full form and adds
  signed photos to item and productionTime to quote.
- Show the shop amount and client subtotal from quote. The server uses
  the same selection, rounding, active fee brackets and effective date
  as the buyer quote. Never multiply displayed client rates or sum rounded
  extras to compute a total. Ignore late replies for earlier inputs.
  Client-supplied totals, fee schedules and selection prices cannot override
  calculations. A preview does not lock fees. Recheck before ordering.

## Client

GET /preview/products?supplierId=... returns {items}. GET /preview/products/:id
returns {item}. Only approved visible products from eligible shops in the same
review-data audience appear. Client items flatten the approved form, add id,
version, supplierId, photos and clientFromPriceMinor (null for ask). Rates
use clientPriceMinor, options clientExtraMinor and rush clientFeeMinor.
Rates include the cheapest active required choices. Required option extras
are differences from that minimum. Display amounts include the current fee
before account discounts, perks and vouchers. Those discounts apply at cart. Never add them up to price an order.

POST /preview/products/:id/quote with a selection returns {quote} with
clientItemSubtotalMinor, productionTime and status priced or ask. A selection
has expectedVersion (the client item version), quantity (1–100000), optionIds,
optional rush (boolean), cellId for table, widthMilli and heightMilli for
area or lengthMilli for length. The minimum billable area or length applies
before quantity. Prices include chosen extras per billable unit and one rush
charge. A changed approved version requires a fresh choice.

For priced products POST /preview/products/:id/cart with the same selection,
expectedClientItemSubtotalMinor and the [quote fulfillment](QUOTE_REQUESTS_API.md)
fields returns 201 {cart}. The server recomputes the total. Use existing cart
artwork, checkout, approval and payment calls. The configured price and choices
are locked in a private whole-job line. Attach artwork with PATCH
/me/carts/:id/lines/:lineId. For binding_hardbound use the normal coverSpine
fields. Pausing, removal, withdrawal of preview access or a newer approval
blocks placing a stale cart. A fixed cart inherits quote validity and never
appears as a brief in the queue. Start a new cart for a changed selection.

At or above the big order limit a priced product goes to GRIDGO with the same
selection. See [A shop's own product](BIG_ORDERS_API.md#a-shops-own-product).
An Ask product keeps the brief below at any quantity. Its `quoteRequest` carries
`bigOrderDecision`, and every Ask order is [paid online](BIG_ORDERS_API.md#an-ask-product).

For ask, POST /preview/products/:id/request
with the selection plus the usual quote brief (use, placement, size,
referenceFileIds, fulfillment and optional notes, eventDate and budgetMinor)
returns 201 {quoteRequest}. Use the existing /me/quote-requests and
/ops/quote-requests actions. Only the selected shop and service may quote.
Preview requests carry productSelection, with the chosen labels, and Operations
also sees the target supplierId and supplierServiceId. Refresh the review and
quote queues on return. Preview actions do not broadcast to ordinary accounts.

Only the Ask submit route accepts an optional `Idempotency-Key` for a brief.
Use a fresh opaque key matching `^[a-zA-Z0-9._:-]{1,120}$` per intended
submission. Keep it and the exact product path and JSON body (including
uploaded file IDs) across timeouts, lost responses and concurrent retries.
Object member order is immaterial. Array order matters. Keys are scoped to
the signed-in client across all Ask products. A committed submission consumes
the key. Validation failures and rolled-back writes do not.

The first success returns 201. An exact retry returns 200 with the same ID
and the current client view in `{quoteRequest}`, even after cancellation.
It creates no request, file reference, audit event or notification. Current
tester, audience, shop and product checks still apply. An unavailable product
or hidden brief returns 404, and a superseded approval returns 409
`product_stale`. A failed read never authorizes another creation. A different
product or changed body with a used key returns 409 `idempotency_key_conflict`
when accessible. A malformed key returns 400 `invalid_idempotency_key`.
Omitting the header retains independent submissions. Ordinary
`POST /me/quote-requests` and priced carts are unchanged.

The current client and any reviewer must be active testers in the same
review-data audience as the shop and a qualifying owner. This applies before
listing or opening an Ask brief, signing its private reference files for staff,
editing replies, publishing, changing validity, cancelling or accepting.
A mismatch hides the brief from both queues and returns 404
quote_request_not_found by ID. Both fixed and Ask product carts return
404 cart_not_found outside the current audience.
These checks leave stored requests and carts intact. Within the audience, a
paused, removed or superseded product still returns 409 product_stale on
acceptance or checkout. Clients keep access to their own artwork. File reads
and library changes omit any Ask IDs the client can no longer open.

### Order reads (`GET /orders/:id` and order lists)

On placed preview product orders (both fixed-price cart checkout and Ask after
acceptance, including already-stored snapshots), each line in
`order.productionItems[]` carries the immutable confirmed `productSelection`
for production parties (`client`, `supplier` owner and shop staff, `ops_admin`,
`super_admin`); it is omitted for `rider` and for non-preview orders:

```json
{
  "productId": "prod_…",
  "version": 1,
  "name": "Shirts",
  "description": "Cotton tee",
  "mode": "each",
  "quantity": 1,
  "choices": [
    {"id": "size_2xl", "group": "Size", "name": "2XL"},
    {"id": "color_white", "group": "Color", "name": "White"},
    {"id": "print_back", "group": "Finishing", "name": "Back print"}
  ],
  "rush": true
}
```

Mode-specific fields are included when present on the confirmed selection:
`cellId`, `size`, `material` (`table`), `packQty` (`pack`), `widthMilli`,
`heightMilli`, `unit` (`area`), `lengthMilli`, `unit` (`length`), `unit`
(`unit`), and `rush: true` when rush was selected. No prices, payouts or
internal IDs (`supplierServiceId`, `catalogItemId`, `quoteRequestId`) appear on
`productSelection`.

For accepted Ask preview product orders, `order.productionItems[]` also carries
`agreedTerms` for the same production parties (`client`, `supplier` owner and
shop staff, `ops_admin`, `super_admin`; omitted for `rider`, fixed-price orders
without Ask terms, and non-preview orders):

```json
{
  "use": "Team event",
  "placement": "outdoor",
  "recommendedOptions": "Use tarpaulin with grommets"
}
```

Each non-empty string among `use`, `placement` and `recommendedOptions` is
included; `quoteRequestId` and `quoteOption` are omitted. On Ask lines, the
client's written size stays in `productionItems[].structuredSpec.size` (and is
echoed on order-level `size` when empty), and brief notes stay in
`productionItems[].specialInstructions`. Consuming apps should display
`agreedTerms`, `structuredSpec.size` and `specialInstructions` alongside
`productSelection` for Ask lines.

The assigned rider gets `confirmedProduct` on each `order.productionItems[]`
line that is a confirmed product, instead of the selection. No other role
receives it:

- `true`: the stored line is a `whole_job` preview product line with a valid
  confirmed `productSelection`, including accepted Ask lines and orders placed
  before this field existed.
- Absent: every other line, which keeps the shape it had before the field. That
  includes scan and copy, regular `whole_job` listings, quotes without a
  product, and lines whose stored selection is missing or malformed. A server
  that predates the field omits it too. Read absent as not a product.

The server never sends `false`.

Rider apps use product quantity labels only when the value is exactly `true`,
and keep their existing rows otherwise. Do not infer a product from
`pricingUnit: "whole_job"`. The marker says what kind of line it is, not how
many pieces to count: read those from `pickupCountItems`, which can still be
`null` on a marked order. Offers a rider has not accepted carry no
`productionItems`, so they carry no marker.

Contact details in Ask free-text fields (`agreedTerms.use`,
`agreedTerms.recommendedOptions`, `structuredSpec.size` and the order-level
`size` echo) are masked for `supplier` (owner and shop staff) and `rider`
reads, while leaving stored snapshots, `client` and Operations reads, print
dimensions and quantities intact. When no contact pattern is matched, the
original text is returned verbatim (preserving vulgar fractions such as
`3½ x 2½ ft`); when contacts are masked in mixed text, vulgar fractions remain
legible alongside `[contact hidden]`. Because masking reuses the shared
privacy-first contact filter without special-case exceptions, domain-shaped
typos without a space after a dot (for example `3x5 ft.with grommets`) are
conservatively masked on restricted reads.

Backward-compatible fields on `productionItems[]` remain populated from the
same stored snapshot so older apps can still fulfill the job without changing
billed amounts or `pricingUnit: "whole_job"`:

- `options`: `{groupName, label}[]` mapped from `productSelection.choices` when
  no catalogue option rows exist. Updated apps that render
  `productionItems[].productSelection` should treat `productSelection` as the
  source of truth and not also render `options` separately for that line.
- `packageQty`: `productSelection.packQty` in `pack` mode.
- `measurement`: `{widthMilli, heightMilli, unit: "ft"}` in `area` mode and
  `{lengthMilli, unit: "m" | "ft"}` in `length` mode.
- `structuredSpec.size` / `structuredSpec.material` (and order-level `size` /
  `material` when empty): `productSelection.size` / `productSelection.material`
  in `table` mode when not already set on the line.

Non-preview carts ignore any caller-supplied `productSelection` key in
`structuredSpec` on write and checkout.

Counter counts (`pickupCountItems` on authorized supplier, rider and Operations
order reads and `POST /orders/:id/pickup-checklist`, see
[Counter count](OPERATIONAL_MODEL_V2_API.md#counter-count)) use the immutable
`productSelection.quantity` (multiplied by `productSelection.packQty` in `pack`
mode only; never by area, length or pages), failing closed with
`pickupCountItems: null` (`409 pickup_count_unavailable`) if the stored
selection count is invalid. Dispatch offer cargo (`GET /dispatch/offers`
`cargoSummary`, see [Rider map home](RIDER_MAP_HOME_API.md)) uses the same
validated `productSelection.quantity` (pack count in `pack` mode, not expanded,
with `(packs of N)` in the description and optional structured `packageQty` on
`cargoSummary.lines[]` for valid preview `pack` and regular `per_package`
lines) and returns `null` quantities instead of falling back to `whole_job` `1`
on malformed snapshots.

## Compatibility

Migration 1798570500000 adds empty private product storage and allows
preview_product references on files to retain draft and approved photos. No backfill.
Ordinary catalogue, Add products, Express, regular orders, older Android and
iOS builds and existing stored orders retain their contracts. A preview
product does not appear in anonymous search, maps or ordinary match results.
Use the authenticated product board from the selected shop. Existing signed
image URLs expire normally. Once placed, an order follows normal party access
and its stored terms even if a tester leaves or the product is removed.
