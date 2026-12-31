# Express API

Group document ordering and companion client/rider calls: [Group Express API](GROUP_EXPRESS_API.md).

Express is an order type on the existing checkout, payment, refund, production,
artwork review and payout model. Express document production skips finished photos
and product QA; regular orders retain their evidence gates. It is not the legacy scheduling override represented by a
listing's `express` flag. Existing orders and custom checkout remain unchanged.

The client pays GRIDGO using the existing QR,
cash-delivery (when enabled and eligible), or voucher paths. Printing includes
the existing service fee. There is no Express fee, direct shop payment, load
wallet, or starter load. **Spending Credits, refunds to Credits, and the Credits
toggle are deferred until the kiosk resumes.** The existing Pilot Credits ledger
is untouched. Mission rewards remain the existing vouchers.

All money fields use integer PHP centavos. Express client responses contain
peso amounts, with no service-fee rate, schedule, percentage or separate fee line.
The exception is [accept-first Express](#accept-first-express-send-accept-then-pay),
which shows the shop's printing price and the GRIDGO fee as separate lines.
All routes require a Clerk session and the appropriate PostgreSQL membership.
Mutations use the normal domain transaction, lock, audit/inbox and after-commit
push boundary. No endpoint transfers money externally.

## Rates and Pay shops

Super Admin uses the existing `GET /settings`, then:

```json
PATCH /settings
{
  "expectedVersion": 42,
  "reason": "Updated Express page prices",
  "expressRates": { "bwMinor": 300, "colourMinor": 500 }
}
```

Both rates must be positive safe integers; the object replaces both rates.
Defaults are PHP 3.00 B&W and PHP 5.00 colour **shop principal per printed page**.
Stale versions return `409 settings_version_conflict`; missing reason and invalid
rates return `400`. Operations cannot edit these rates. Client settings omit them.
The draft locks these rates and the same service-fee schedule as ordinary cart
checkout. Later settings edits do not reprice that draft or an accepted order.
Print principal = selected pages × copies × page rate. Duplex changes the sheet
layout, not the page count: two printed sides are two pages.

`GET /express/shops?lat=7.06&lng=125.60&sort=nearest` is client-only.
Sort is `nearest | top_rated | fewest_jobs`. Response:

```json
{
  "shops": [{
    "supplierId": "shop_1", "catalogItemIds": ["item_1"],
    "name": "Example Print", "address": "Davao",
    "location": { "lat": 7.06, "lng": 125.60, "label": "Davao" },
    "distanceMeters": 250, "rating": { "average": 4.8, "count": 12 },
    "jobsAhead": 3, "readyAt": "2026-12-01T03:00:00.000Z",
    "isNew": false, "busy": true
  }]
}
```

Active Verified shops and eligible Starter shops use the existing supplier
verification gates. Open shops follow their shop calendar.
They must have a public, approved `document_printing`, `per_page` listing with
`express: true` and at least one supported print layout. The shop-wide
`expressEnabled` must not be false.
The listing switch remains its individual opt-in; staff
visibility/approval holds still apply. Shop setup must offer the print layouts
and option selections it accepts. Busy means at least three assigned/accepted/
printing jobs. New means less than seven elapsed days since supplier approval
(falling back to account creation for legacy rows). New/Busy are informational
badges; the printer-choice sorts below determine the displayed order.
Rating uses the existing public rating threshold; it is null below that threshold.
Ready time uses the existing queue/calendar projection, not an invented rush SLA.

**Accept-first ready time.** An accept-first send (`acceptFirst: true` on
`POST /express/shops`, `POST /express/drafts` and the `GET /express/shops`
opt-in) has no manual file check: its files pass the automatic check at send.
It still cannot start printing at once. Production may start only after:
- the shop accepts (`shopMoney.acceptanceSeconds`, or a price discussion of up
  to 5 minutes);
- the client pays within the 5-minute pay window;
- above the instant QR limit, GRIDGO checks the receipt (`manualQrReviewMinutes`).

The projection therefore starts production after an **accept-and-pay
allowance**, counted as **elapsed time from the send** rather than on GRIDGO's
Monday-to-Saturday 08:00-17:00 calendar. The allowance is the larger of:
- the review duration the reviewed projection already used
  (`operatingHours.sameDayReviewMinutes`, 30; `artworkReviewMinutes` for
  multi-day work); and
- every bounded step at its configured limit: the shop's accept window (the
  longer of `shopMoney.acceptanceSeconds` and the 60-second Ask price window),
  a 5-minute price discussion, the 5-minute pay window and
  `manualQrReviewMinutes`.

At the defaults that is the larger of 30 and 14 minutes, so 30. If shops are
given longer to accept, the allowance grows with it: at the 3,600-second maximum
it is 73 minutes. No new setting is involved. Production plus the shop's queue
is then counted in the shop's own open hours with its capacity
(`shopFinishProjector` with `acceptFirst`; `acceptFirstAcceptAndPayAllowanceMs`
in `src/express-checkout-rules.js`).
- For pickup and delivery, the client's card `readyAt`, draft `shop.readyAt`,
  and order `promiseBy` all show the shop's finish, which is also the order
  `readyBy` for the shop and rider. The projection skips GRIDGO's promise
  allowance and 16:00 dispatch cutoff.
- At the default settings, a 30-minute job sent Friday at 14:00 finishes at
  15:00. A two-hour job sent Monday at 16:45 at a shop open all evening
  finishes at 19:15. A delivery ready after rider hours follows the existing
  dispatch schedule and waits for the next rider opening.
- The supplier listing editor's “Dates clients will see” uses the same
  finish rule when previewing a production time on a listing enabled for
  Documents or Plans Express.
- **Not covered:** the allowance covers accept, a full price discussion, the
  pay window and the receipt check, each run to its configured limit. At the
  default settings that is 14 minutes; it grows with a longer accept window. As
  before this change, it does not cover a manual receipt check running past its
  target so that the total exceeds the allowance, or a rejected receipt that
  reopens the pay window.
- A read or draft without `acceptFirst` (the manually reviewed A3/legacy
  path) and regular orders keep the manual review calendar and platform
  promise allowance. Night windows and Same day on Plans keep their
  specific rules. Orders already placed keep their stored `readyBy` and
  `promiseBy`.

Review-data suppliers never mix with ordinary clients.

### Who prints it? (B26328C8)

After Preview, call **`POST /express/shops`** with the same `location`,
`fulfillmentMode`, delivery `dropoff`, and `files` body used by `/express/drafts`,
omitting `supplierId`. This is an authenticated client read: it persists no draft,
mission progress, voucher reservation or notification. File ownership, detected
page counts, approved listings, supported settings and actual job readiness are
checked with the same draft/checkout builders. Each selectable card adds its
exact `quote` and `paymentTiming`. Do not add display prices to estimate checkout.

Optional fields:

- `sort`: `nearest` (default), `nearby`, `all_davao`, `fastest`,
  `ready_soonest`, `top_rated`, `cheapest`, `lowest_price`, or the retained
  `fewest_jobs`. `ready_soonest` orders by `readyAt` (the same order as
  `fastest`). `cheapest` orders by the card's `price.totalMinor`, so delivery is
  included on Deliver; it is available for every paper and product type.
  Nearest lists eligible printers in every zone by distance, with selectable
  printers first. Only an explicit Nearby sort applies zone expansion.
- `shopsOnly`, `verifiedOnly`: booleans, default false. Filtering precedes
  expansion. `lowest_price` compares the complete printing subtotal and is
  available for A3 and plans.
- `productType`: `documents` (default) or `plans`. Plans use approved Express
  `blueprint_cad_plotting` listings priced `per_unit` (one sheet) or `per_page`.
  Supported plan papers are `a4 | a3 | a2 | a1 | a0 | 30x40`; the listing's size
  and standard stock options must support the choice. A readable uploaded page
  count times copies determines sheets. Per-unit order/invoice quantities record
  sheets, while `expressOrder.printSettings[].copies` retains the original copies.
  Area/length/colour-coverage/custom quoted listings stay
  in ordinary ordering. Plans use daytime scheduling.

The response is `{shops,sort,expanded,expandedZones,expansionReason,fareBands,
walkingEstimateSource}`. Explicit Nearby starts with zone A, adds B if fewer than three
selectable printers remain, then C if still fewer than three. It never fabricates
three printers or expands beyond C. `expandedZones` contains the added letters;
`expansionReason:"fewer_than_three_open_printers"` supports the widening notice.
Closed cards stay visible after open choices, with `selectable:false`,
`isOpenNow:false`, `openStatus:"closed"`, and no current quote/readiness promise.
An open shop outside rider hours may have `isOpenNow:true` but `selectable:false`
for delivery. Never enable its select button from the open label alone.

Cards add `printerType:"shop"|"home"`, `verificationLevel:"verified"|"starter"`,
`isOpenNow`, `selectable`, `openStatus:"open"|"night"|"closed"`, `readyAt`,
`zone:{code:"A"|"B"|"C"|null,key,label}`, and `deliveryFeeMinor` (null for pickup).
Pickup cards use `walkingTimeMinutes`, a straight-line estimate at 80 metres per
minute, identified by `walkingEstimateSource`; this is not a routed walking ETA.
`deliveryFareMinor` on quoted cards is the prospective delivery fare used for
the fare-limit choice even for pickup. Display walking time for pickup.
Home cards expose `barangay` as their name/address, `location:null`, rounded-up
500 m distance estimates and `distanceApproximate:true`. Shop cards retain their
public location. This release supplies the discriminator/privacy projection;
home-printer enrollment, persistence and operational rules are defined in
[Home printers](HOME_PRINTERS_API.md). Its profile adapter supplies
`supplierType:"home"` and `barangay`; public responses never expose its pin.

#### Map pins, card facts and filters (1A336F51)

Every POST card that has a current quote adds
`price:{totalMinor,printedPages,perPageMinor,perPageMixed}`:

- `totalMinor` is that card's `quote.totalMinor`: the checkout quote of a
  preview draft built by the same draft and checkout code for this printer, so
  it includes printing, the GRIDGO fee, delivery on Deliver and any automatic
  discount. It always equals the draft quote and the placed order total for the
  same inputs. Show it on the pin; never add display prices to make a total.
- `printedPages` is selected pages × copies across files (printed units for plans).
- `perPageMinor` is the printer's own page rate (per printed unit for plans) for this order.
  When files carry different rates (for example B&W and colour), it is printing
  ÷ printed pages rounded up to the centavo and `perPageMixed` is `true`.

Closed or unquoted cards omit `price`. All cards (POST and GET) also carry:

- `logo`: `{fileId,url}` for the shop's ready logo image, else `null`. The
  response signs it like catalogue photos (`downloadUrl`,
  `downloadUrlExpiresAt`, and the small-copy `thumbUrl`/`thumbCacheKey`
  fields of `docs/STORAGE_API.md#photo-fields-on-catalogue-reads`). Home
  printers always return `null`; show initials.
- `services`: any of `stapling | binding | lamination | rush`, from live
  document finishing capabilities, public listings and rush-enabled services.
- `paymentMethods`: `["qr_ph"]` or `["cash","qr_ph"]`. Cash is listed only when
  checkout would accept it for this client and printer: cash switched on,
  individual client, not a review account or barred client, Deliver, verified
  shop and, on quoted cards, printing plus fee under the cash limit. Home
  printers are QR only.
- `topShop`: whether this printer holds the current monthly Top Shop award.
- `topShopBadge`: `{type:"top_shop",month:"YYYY-MM",validFrom,validUntil}` or
  `null`. The month is the earned month; the badge is valid during the following
  Manila calendar month. Explicit Nearby and the legacy file-free GET Nearest
  list retain the monthly placement boost. See [Shop leaderboards](SHOP_LEADERBOARDS_API.md).
  No ranks, scores or score parts appear on client printer cards.
- Existing `rating` (`{average,count}` or `null`), `jobsAhead`, `readyAt`,
  `verified`, `isOpenNow` and the home-printer privacy fields are unchanged.

The response adds `filterData` for the Filters panel. It counts the printers in
the same zones as the list but **before** `shopsOnly`/`verifiedOnly`, so the
panel can show every choice and compute its live “Show N printers” count from
the cards:

```json
{
  "printers": 6, "verified": 4, "openNow": 5, "topShops": 1,
  "printerType": { "shop": 5, "home": 1 },
  "services": { "stapling": 2, "binding": 1, "lamination": 0, "rush": 1 },
  "paymentMethods": { "cash": 0, "qr_ph": 6 },
  "price": {
    "total": { "minMinor": 2900, "maxMinor": 18300,
      "buckets": [{ "fromMinor": 2900, "toMinor": 4440, "count": 3 },
        { "fromMinor": 4441, "toMinor": 5981, "count": 0 }] },
    "perPage": { "minMinor": 300, "maxMinor": 300,
      "buckets": [{ "fromMinor": 300, "toMinor": 300, "count": 6 }] }
  }
}
```

`price` is `null` when no card is quoted. Each histogram has at most ten
contiguous, inclusive integer buckets of equal width,
`ceil((maxMinor - minMinor + 1) / 10)`, from `minMinor` to `maxMinor` (the example
is truncated); bucket counts add up to the quoted cards.

The order a sort produces is exported as `expressPrinterOrder(store, location,
sort)` (`src/express-printers.js`) so automatic rerouting after a decline can
follow the client's chosen sort. The retained GET has no files to quote, so it
returns `400 express_shop_pricing_required` for `cheapest` and `filterData`
without prices for its non-legacy sorts.

The existing shared `settings.deliveryFeeBands` remains the only fare source.
Zone A maps to `nearby`, B to `away`, C to `long_distance`; bounds are inclusive.
Current repository defaults already match 5/10/15 km and PHP 89/149/229. Existing
saved settings are preserved. Beyond C is `out_of_zone` (null letter), using the
existing editable `baseFeeMinor + perKmMinor × ceil(distanceMeters/1000)` formula.
Super Admin reads `GET /settings` and patches the complete `deliveryFeeBands`
array with `expectedVersion` and `reason`; no new fee table, seed or migration is
needed. Nearest, All Davao and Any can show that out-of-zone charge.

For **Just print it**, call **`POST /express/drafts`** with that same preview body,
`selection:"just_print_it"` and a required `fareLimit`, omitting `supplierId`:

- `nearby`: zone A only, using the saved band limit;
- `up_to_149`: the live prospective delivery fare must be at most 14,900 centavos;
- `any`: any quoted, open, eligible printer, including Out of Zone.

Optional shop/verification filters apply. The server chooses the earliest actual
job `readyAt`, then nearest on a tie, and returns the normal draft/quote. Missing
or invalid limits return `400 invalid_express_fare_limit`; no candidate returns
`409 express_shop_unavailable`. A3/plans return `409
express_manual_selection_required`: the client must choose each shop's price.
For a manual choice, use the existing `POST /express/drafts` with `supplierId`.
Draft creation and checkout independently recheck current eligibility. Automatic
drafts persist the client's fare permission with their print snapshot and refuse
checkout if a later settings change takes the printer above that permission.

The retained `GET /express/shops?lat=...&lng=...&fulfillmentMode=...` preserves
its default `nearest` and legacy `top_rated | fewest_jobs` open-only list with
additive card metadata. Those legacy sorts keep their existing ranking behavior.
Explicit new sorts (`nearby | all_davao | fastest | ready_soonest`) opt into the new card policy;
query booleans `shopsOnly=true|false`, `verifiedOnly=true|false` are supported.
It cannot quote `lowest_price`. The new screen should use the POST read with its
files to avoid counting printers that cannot accept that Preview.

The Clients switch filters map responses from `GET /express/shops` and
`POST /express/shops`. Express drafts, checkout and reroutes use ordinary
ordering eligibility. See
[Shop map visibility](SHOP_MAP_VISIBILITY_API.md).

### Printer locations before upload

An authenticated client can prefetch `GET /express/shops/locations?productType=documents&paper=a4&fulfillmentMode=pickup` when entering Express. The file-free directory accepts `productType` (default `documents`), optional `paper` and `fulfillmentMode` (`pickup` by default or `delivery`). It requires neither a device location nor an upload.

```json
{"shops":[{"supplierId":"shop_example","name":"Example Print Shop","printerType":"shop","barangay":null,"location":{"lat":7.07,"lng":125.61,"label":"Shop counter"},"availability":"closed_now"}]}
```

Each row represents a shop visible to this client in the chosen product family. `availability` is `open`, `closed_now` (or `closed_hours` / `on_hold` when the Super Admin `closedShopPrice` release switch is on), `express_off`, or `product_not_offered` when the available listing cannot supply the requested paper or fulfillment option. A shop that can only receive a price inquiry also carries this last status until a price is available. The app may show grey pins for unavailable shops. A home printer carries its barangay display name and `location: null`. The directory enforces review-data scope, client map visibility, account standing and catalogue approval on each fetch. The response is private and contains no price or promise for a particular file.

With `closedShopPrice` on, the directory checks the requested paper against the same approved listings for open and after-hours shops. A shop that cannot supply the paper reads `product_not_offered` even outside its hours. A hold still reads `on_hold` regardless of paper support.

Prefetch for the current client and product/fulfillment selection. Use `supplierId` to reconcile the directory with `POST /express/shops` as files and settings become available. Only that quote establishes file eligibility, sorting, a selectable offer and price. Clear prefetched data on account or role change.

### Unavailable shops on the Express map

Send `includeUnavailable: true` to the file-aware POST or
`includeUnavailable=true` on GET with `files`. The opted-in response appends
approved shops with a live, public listing in the requested product family
after the Express choices. Send `productType: "plans"` for Plans and
`productType: "documents"` for document printing, including A3. Documents are
the default. The client map switch and review-data scope also apply to these
shops. Older requests receive the existing response.

Appended cards carry `expressAvailable: false`, `selectable: false`, and one
`unavailableReason` value. While the Super Admin `closedShopPrice` release
switch is off (the default), every appended card has an empty `catalogItemIds`
array, no price or quote, and uses `closed_now` for closed and on-hold shops.

| Reason | Meaning |
| --- | --- |
| `express_off` | The shop or the relevant listing has Express switched off. |
| `express_night_capacity` | The shop opened temporarily but the queue and job cannot fit before `openUntil`. This is an unpriced, unselectable pin. Released clients show “Can't take this Express order right now”. |
| `product_not_offered` | The shop lists the product family, but cannot take these print settings or this fulfillment choice through Express. |
| `closed_now` | Switch off (`closedShopPrice.enabled === false`): the shop or requested service is temporarily unavailable. |
| `closed_hours` | Switch on (`closedShopPrice.enabled === true`): the shop is closed only by its weekly hours or a closed day and prices this job like an open shop (`closedPrice: true`, `selectable: false`, `expressAvailable: false`, non-empty `catalogItemIds`, `quote`, `price`, `paymentTiming`, `deliveryMinimumMet`, `paymentMethods`, `deliveryFareMinor`, `nextOpeningAt`, and `hours` for physical shops; home printers omit `hours` and keep barangay/approximate distance privacy). A closed-by-hours shop that cannot price the requested files falls back to `product_not_offered` without `closedPrice`. |
| `on_hold` | Switch on (`closedShopPrice.enabled === true`): manual temporary close, owner pause, missed-jobs pause, overdue fees, any other standing gate, or a shop/home printer unavailable for delivery outside GRIDGO rider hours. Always returns the minimal unpriced shape (`catalogItemIds: []`, no `quote`, `price`, `closedPrice`, `nextOpeningAt`, or `hours`) and never reveals which hold applies. |
| `too_far_for_delivery` | The shop is outside the priced zones of an explicit Nearby delivery read. File-aware Nearest still includes eligible Out of Zone shops. |

With the `knock` release switch on, priced `closed_hours` cards on either
file-aware read also carry `weeklyHours` and the reading client's `knock` state.
When `closedShopPrice` is off, only POST adds Knock fields to `closed_now` cards.
See [Knock a closed shop](#knock-a-closed-shop).

Unpriced unavailable cards (`on_hold`, `express_off`, `product_not_offered`,
`too_far_for_delivery`, and `closed_now` while the switch is off) carry no
Express quote, payment option or fare. Open Express choices still sort first
and alone decide cheapest, shortest line, Nearby expansion, `awayShopCount`, and
`filterData`. The usual home printer pin and name privacy applies. Existing
Express choices carry `expressAvailable: true` on opted-in reads, with the
existing minimum-subtotal prompt for Deliver where applicable.

### Shops while the preview is preparing

The priced read waits for every file's print preparation. To show the shops
that offer the chosen print at once, send `allowPendingPreviews: true` to the
file-aware `POST /express/shops`. The flag must be a boolean
(`400 invalid_express_filter`); only the POST takes it.

- **No flag, or `false`.** The read is unchanged: `409 express_preview_pending`
  while any file is pending. Released clients, 1.0.763 included, keep this.
- **Flag sent, nothing pending.** The response is exactly the unflagged
  response, with full quotes and none of the fields below.
- **Flag sent, a file pending.** `200` with the usual response plus:

```json
{
  "pricesPending": true,
  "pendingPreviews": [
    { "fileId": "file_document", "analysisKey": "3f2c…", "status": "pending" }
  ],
  "shops": [
    { "supplierId": "user_shop", "name": "Shop", "location": { "lat": 7.07, "lng": 125.61, "label": "Pickup" },
      "expressAvailable": true, "selectable": true, "isOpenNow": true, "openStatus": "open",
      "pricePending": true, "quote": null, "price": null, "deliveryMinimumMet": true,
      "readyAt": "2026-12-04T03:00:00.000Z", "deliveryFareMinor": 4900 }
  ]
}
```

`pendingPreviews` lists each pending file with its `analysisKey`. `status` is
`pending` (queued or converting) or `not_requested` (no preparation exists yet;
call `POST /express/preview` to queue it).

Shops that offer the print come first, as cards with `pricePending: true`:

- Each shop is checked like a priced card: product family and listing, paper or
  plan size, plan type, layout, sides, file format, opening hours, night
  capacity, home-printer limits and delivery reach. The prepared pages are
  replaced by the original file.
- A document whose colour depends on its pages (`colourMode` `auto` or
  `choose`) counts as offered if the shop prints it in black and white or in
  colour. Each file is checked on its own, so one shop can take an A4 file in
  black and white and an A3 file in colour through different listings. The
  whole order is then checked once, for the night window, the home-printer
  limit and other order-wide rules.
- `quote` and `price` are `null`.
- `readyAt` is the shop's earliest finish; the priced read gives the job's.
- `paymentMethods` is the shop's list before the order amount is known.
- `deliveryFareMinor` is the distance fare.
- `deliveryMinimumMet` is `true` for pickup and `null` for delivery until
  prices settle; `selectable` follows opening hours only.

Greyed `includeUnavailable` cards and Ask price pins are built as in the priced
read. Price sorts (`cheapest`, `lowest_price`) order pending cards by distance.

A pending card cannot be drafted: `POST /express/drafts` still answers
`409 express_preview_pending`. Keep polling `POST /express/preview`, and repeat
this read when every file is `ready` or `failed`. The settled read then returns
the same offering shops with their quotes. The one exception is a shop whose
listing lacks the colour or tier price the prepared pages turn out to need: it
leaves the priced list, or moves to Ask price. Like the priced read, this read
does not wait for the domain lock.

## Files, Preview and Pay

Upload through the existing Files API or reuse an owned ready artwork file.
The server's document metadata supplies page count; the client cannot override
PDF counts. For a Drive source, the client must download/export the document and upload its
bytes through the Files API to obtain readable page metadata. A design link is
never priced: `/artwork/link-check` does not import bytes or establish page
counts, so every Express file entry still needs its `fileId`. A link can travel
**beside** the file (see [Design links](#design-links)).

There is no cart **screen**. The app creates an internal draft with
`POST /express/drafts`:

```json
{
  "supplierId": "shop_1",
  "location": { "lat": 7.06, "lng": 125.60 },
  "fulfillmentMode": "pickup",
  "files": [{
    "fileId": "file_1", "catalogItemId": "item_1",
    "copies": 2, "pageRange": "1-3, 5", "paper": "a4",
    "colour": "bw", "sides": "two", "layout": "fit_to_paper",
    "note": "Keep each copy together",
    "acceptedWarnings": ["paper_size_mismatch"]
  }]
}
```

Use `fulfillmentMode: "delivery"` with `dropoff: {lat,lng,label}` for delivery.
Pickup is at the chosen shop, without a rider/hub fee. Cash remains delivery-only.
One to twenty file entries are allowed. Copies are positive integers. Paper is
`a4 | short | long`, colour `bw | colour`, sides `one | two`, layout
`fit_to_paper | actual_size_centered | actual_size_original_position` (top-left).
The chosen listing must support the layout. The server selects its matching
colour/size options and standard (first active) paper stock; that stock is saved
with the print settings. Custom add-ons and client-supplied `optionIds` are refused.
Unrecognized required option groups return `express_listing_configuration_required`.
Omit `pageRange` for all pages. Accepted warnings are an array of
`paper_size_mismatch | rgb_colour`. Notes use the existing masked, 300-character
special-instructions contract.

Returns `201 {cartId, confirmation, quote, shop}`. `quote` includes
`clientItemSubtotalMinor` (printing including the fee), `deliveryFeeMinor`,
`organizationDiscountMinor`, `voucherDiscountMinor`, `totalMinor`,
`downpaymentMinor`, and `balanceMinor`. Amounts come from `clientCartQuote`, the
same builder used by ordinary checkout. Use the existing cart voucher endpoints
to select/remove a voucher, and `GET /me/carts/:cartId/quote` to refresh pricing.
Only one discount wins; the existing organization/voucher comparison is retained.
No price estimate is returned before files have a readable page count. Custom
cart write routes refuse Express draft changes with `express_draft_replace_required`.

Recreate the draft after changing files, print settings, shop or fulfillment;
clear the local “Looks right” tick. Submit through the existing endpoint:

```json
POST /me/carts/:cartId/checkout
{
  "looksRight": true,
  "expressConfirmation": "confirmation from the current draft",
  "payment": {
    "method": "qr_manual", "reference": "TRANSFER-REFERENCE",
    "proofFileId": "file_payment"
  }
}
```

Include the existing artwork rights consent and approval-proof fields when their
release gates require them. Enabled cash uses the existing `payment.method:
"cash"`; a fully funded voucher uses the existing zero-cash boundary. The server
rechecks shop availability, files, metadata, price and the preview fingerprint.
A changed preview returns `409 express_preview_required`. Before the first
send, paper preview checks each applied document rate, including shop-only
files, legacy options and sibling prices. An approved change to an unused
tier leaves the preview valid. Ordinary checkout errors, payment
confirmation, file review and voucher expiry rules remain.

The result is the normal `{order, invoice}`, with `orderType: "express"` and
`expressOrder`. Stored line snapshots include the rate and print settings; client
projections omit internal pricing and pickup credentials before readiness.

### Design links

`GET /settings` returns `settings.expressDesignLinks: true` on a server that
keeps them. It is a fixed capability, not an editable setting. An older server
ignores the unknown field and would drop a link, so a client offers links only
when the flag is `true`.

Each `files[]` entry of `POST /express/drafts` may carry optional
`artworkLinks: [{formatCode, url, label?}]`, the cart line's own shape and
validation (`invalid_artwork_links`, `artwork_link_format_not_accepted`, at most
ten attachments with the file). Express document listings name file types
only, so every link format is accepted: `canva_link | google_drive | dropbox |
we_transfer | other_link`. A `canva.link` short link is resolved before the
draft is saved (`artwork_link_unresolved` when it cannot be); the printer-list
quote reads that build the same draft accept it unresolved. The link sits
beside the file: the file's pages are priced and printed, and the price is the
same with or without a link.

The links are stored on that draft line. The draft `confirmation` covers them
only when a line has any, so a draft without links keeps the confirmation it had
before. Change the links by recreating the draft.

Checkout runs the regular cart link check on them: a private or missing link is
refused with `409 artwork_link_check_failed` and the same message as an ordinary
cart line. A knock (see [Knock a closed shop](#knock-a-closed-shop)) runs the
same check when the client sends it. The order projects them as
`productionItems[].artworkLinks` (and `artworkAttachments`) to the client, the
shop and Operations, like any order. An accept-first move to another shop and a
knock the shop accepts keep the links already checked; a replacement file keeps
its line's links. Group orders and ask-price requests do not take links.

### Discard an unsubmitted Express draft

The client who created a draft with `POST /express/drafts` can call
`DELETE /express/drafts/:cartId` with an empty body. Success returns
`200 { "cartId": "...", "state": "discarded" }`. The server removes all lines
of that cart and releases its voucher reservation in the same transaction.
An owner retry returns the same response. The cart reads back with zero lines,
and checkout returns `409 cart_discarded`.

With `knock.enabled` on, discard returns `409 draft_has_waiting_knock` while
any knock on this draft is waiting or has been accepted without an order ID.
The lines and voucher reservation stay intact so the shop can accept the job.
After a send timeout, refresh the knock status before retrying. Declined,
withdrawn and expired knocks do not block discard. Expiry takes effect at
`expiresAt` even if the sweep has yet to run. An accepted knock with a linked
order adds no restriction to the existing cart state checks.

Creating a replacement still creates an independent draft. Once the client has
the new cart ID, it can explicitly discard the old ID. A file shared with
another active draft stays in use. An active member's file selection also
protects the file while an Express group is open or awaiting checkout, even
before the host prepares its cart. After its last live reference is gone,
unused originals and prepared PDFs follow normal retention. Owners can delete
saved artwork through the existing library endpoint, subject to any remaining
holds. [File deletion and retention](STORAGE_API.md#delete-mefilesfileid)

Malformed URL encoding returns `400 invalid_cart_id`. Another client receives
`403 forbidden`, and an unknown ID returns
`404 cart_not_found`. A checked-out Express cart returns `409 cart_checked_out`
even while its order awaits payment or shop acceptance. A regular cart returns
`409 express_draft_required`. Shared drafts prepared by an Express group use the
group's cancellation flow and return `409 group_checkout_required`.

## States, shop actions and five-minute timer

The existing `order.state` remains authoritative. `expressOrder.status` maps it
to `sending | accepted | printing | ready | picked_up | delivered | cancelled`.
The append-only `expressOrder.events[]` records timestamps, including `moved`,
`declined`, and `timed_out`. `expressOrder` also exposes `originalSupplierId`,
`currentSupplierId`, `declineCount`, `acceptBy`, and scoped `printSettings`.
Existing custom orders retain their previous response fields; only Express adds
`orderType: "express"`.

Sending initially includes payment confirmation and Operations artwork review.
Supplier access stays held until that review passes. The **five elapsed minutes**
start when the existing workflow assigns the released order to the shop, not
when the client uploads or submits a payment screenshot. `acceptBy` is an ISO
server timestamp. Acceptance exactly at the deadline is late.

Only the assigned, approved supplier may call:

- `POST /orders/:id/express/accept` with `{specialInstructionsRead:true}` when
  the order has notes (otherwise `{}`). Success is `200
  {orderId,state:"payment_authorized",expressOrder}`. Repeated acceptance is
  idempotent. It does not charge, release money or skip artwork/approval gates.
- `POST /orders/:id/express/decline` with `{reason:"Printer unavailable"}`.
  A decline or timeout increments the counter and chooses the nearest open,
  eligible document Express shop not already tried. The order and job assignment move
  together; original print/money snapshots remain. A delivery replacement must
  fall in the original zone and retain exactly the accepted delivery fee.
  Pickup document replacements also stay in their original distance zone.
  New orders snapshot the band limits; later settings edits cannot widen that
  accepted rerouting area or change the paid fare.
  The replacement gets a fresh five minutes.
  The old shop loses order/file access through the normal assigned-job scoping.
- **It's ready:** `POST /orders/:id/transition` with
  `{"state":"ready_for_dispatch"}` works directly from accepted
  (`payment_authorized`), `production`, or `supplier_self_qc` for document Express.
  The released supplier app's `production` then `ready_for_dispatch` chain also
  works. No production/finished/packing photo, product review or receipt-scan gate
  is required for this shop readiness action. Pickup waits for the client's code;
  delivery becomes ready for rider assignment. Ordinary orders, including the
  legacy listing `express` scheduling flag, retain all their existing gates.
  Ownership, supplier approval, checkout approval, payment, independent work
  holds and claim holds still apply. Payout amounts/releases do not change.
  Operations forced corrections still require the existing reason code and note.

**Reopened/interrupted production (Owner and Staff):** use
`order.orderType === "express"` together with
`order.transitionReadiness.ready_for_dispatch` from `GET /orders/:id` (or the
shop's order list). In `production` and `supplier_self_qc`, an unheld Express job
projects `allowed:true`, `missing:[]`, and `receiptScan.required:false`, even when
`shopHandover.finished` is absent. Offer **It's ready** and post the ordinary
ready transition; do not infer a finished-photo requirement from the empty
handover object. A false `allowed` and its `missing[]` entries still describe the
independent work/claim holds and state refusals. The write rechecks all guards.
`handoverFlow:"rider_packs"` continues to describe the rider's inspection,
packing-photo and signature contract for delivery; it does not reintroduce shop
production photos or product QA for Express. No new handover flag is needed.

At three refusals (timeouts count), or when no eligible same-price replacement
remains, the order/jobs become cancelled. No reassignment is allowed after a shop
payout release. Paid cancellations expose `refundRequired`; use the existing
`/orders/:id/refund-requests` process, including staff review, verified collection,
receiving destination and manual transfer. Cancellation never claims money has
already been returned. Voucher-only remedies use the existing no-cash settlement.
Clients can request cancellation through that same refund route before acceptance;
its hold blocks acceptance/timer work. After acceptance, today's refund and work-stop
rules continue; there is no new cancellation lock or charge.

Reassignment is automatic and notified to the client; the app can show the moved
event and the existing cancellation action. There is no extra move-approval state.
No automatic shop pausing is introduced. Delivery rider offers begin at the
existing ready-for-dispatch boundary. Pickup orders never enter rider offers.

**A3 and plans are manual choices.** They never automatically move, even when a
second shop has an equal price. A decline or shop timeout cancels that unpaid
choice and sets `expressOrder.repickRequired:true`; show the printer picker again
and create a new draft. Each price still comes from the shop's approved listing.
Checkout omits `payment`, returns `paymentTiming:"after_acceptance"`, and uses
the existing artwork review and shop acceptance. On acceptance, `expressOrder.payBy`
is five elapsed minutes later. The client submits payment evidence through
`POST /orders/:id/payments/initial/submit` strictly before that deadline; late
submissions return `409 express_payment_expired`. Timely submitted evidence keeps
the accepted price while Operations reviews it; the five minutes do not limit
Operations confirmation time. Unsubmitted payments expire to cancellation with
the same repick flag through the existing lifecycle/save boundary. Production
and readiness still require confirmed payment. Legacy accepted orders without a
`payBy` keep their existing behavior. Fully voucher-funded zero-cash checkout
retains the existing voucher settlement and requires no cash submission window.
This changes no payout shares or releases.

Client call sequence: upload/read Preview files; `POST /express/shops`;
`POST /express/drafts` (manual or Just print it); existing cart quote/voucher
calls if needed; `POST /me/carts/:cartId/checkout` with its confirmation; observe
`GET /orders/:id`/realtime for acceptance, `payBy`, moves or `repickRequired`;
submit initial payment only after acceptance for A3/plans. Standard documents
retain checkout payment. Supplier calls remain `/orders/:id/express/accept` and
`/decline`.
Enable the new screen after every API process runs this version, so older
processes cannot apply the earlier A3 reassignment/payment-window behavior.

## Shop counter code

This section is the **version 1** hand-over, used by every order placed without
`expressPickupPin` (all orders placed before this change, every released client
build, and Express groups). New client builds use
[On my way and pickup PIN](#on-my-way-and-pickup-pin) instead.

When ready, only the owning client's `expressOrder` includes `pickupCode`, a
six-character digit string (retain leading zeroes). Ordinary supplier, rider,
staff and unrelated-client projections do not reveal it.

The assigned approved shop calls
`POST /orders/:id/express/pickup` with `{ "code": "012345" }`.
This requires a ready pickup order, settled installments and no claim/refund/work
hold. Five wrong attempts impose a 15-minute retry delay. Wrong code returns
`409 express_pickup_code_mismatch`, throttling `429
express_pickup_attempts_exceeded` with `retryAfter`.

Success uses the existing handover completion function: records `pickedUpAt`,
opens the usual issue window, marks the job delivered, and leaves supplier
milestone amounts and Operations payout-release gates intact. Repeated success
is idempotent. Legacy transition routes cannot bypass the counter code.
Delivery Express orders use today's rider and delivery-proof flow. A shop-side
“Give to the rider” completion route is **not shipped**: today's version-2 flow
requires the assigned rider's six checks and exact per-line counts, an
inspection-bound rider packing photo, and the shop signature attached by that
rider through `/dispatch/:id/pickup-confirm`. A shop-only tap cannot supply or
confirm those rider-owned facts. Express skips the shop production evidence
only; replacing rider evidence/authority needs a separate handover contract.

## Voucher cash blocked

An open Express pickup order that chose cash at pickup before cash was closed for
vouchers that pay part of the shop's price (`voucherSupplierMinor` above 0) cannot be
paid in cash or handed over. While it is open and not handed over, every projection
for its client, its shop and Operations carries one field:

```json
"voucherCashBlocked": {
  "reason": "voucher_pays_shop",
  "code": "express_voucher_cash_unavailable",
  "nextStep": "wait_for_gridgo",
  "recovery": null,
  "message": "This voucher pays part of the printing, so this order cannot be paid in cash. …"
}
```

It is at `order.expressOrder.voucherCashBlocked` (order reads and the
Express responses that return `expressOrder`) and at `tracker.pickup.voucherCashBlocked` (`order.tracker` on order reads, and the tracker in the production-progress response). While it is present, `tracker.quickMessages` is empty.
The field is absent when the order is not blocked, and goes away once the order is
cancelled. `recovery` is `{ "id", "status" }` while a shop recovery the client can close
is open, otherwise `null`. `message` is ready to show as it is.

| Reader | `nextStep` | What the app shows |
| --- | --- | --- |
| Client, no recovery yet | `wait_for_gridgo` | The message. No cash, no "I'm on my way", no PIN, no counter code. |
| Client, recovery open | `client_closes_order` | The message and the recovery's refund action (`POST /orders/:id/shop-recovery/refund` with `recovery.id`). |
| Shop | `do_not_hand_over` | The message. No client on the way, no PIN entry, no amount to collect. |
| Operations, no recovery | `start_gridgo_recovery` | Start `shop-recovery/start` with `cause: "gridgo"`. |
| Operations, recovery open | `wait_for_client` | Only the client can close the order. |

For the client and the shop, nothing that asks for action is sent while the field is
present: `expressOrder.payment.method` and `payment.release` are `null` (so no "Pay at
the counter" amount), `onMyWay` is `null`, `pickupPinIssued` is `false`,
`pickupPin`, `pickupPinLocked`, `pickupPinRetryAfter`, `pickupCode` and `counterCollection`
are left out, and `tracker.pickup` has `onMyWayAvailable: false`, `onMyWayAt: null` and
`walkMinutes: null`. A PIN issued earlier is not shown and no "PIN is being reset" state
follows from it. Operations still sees the stored facts. `on-my-way`, the PIN reset
and pickup answer `409 express_voucher_cash_unavailable`. Once Operations starts the
GRIDGO recovery the shop no longer reads the order.

## On my way and pickup PIN

Version 2 hand-over (report 83C6494A). The live tracker every order now carries
is in [ORDER_TRACKING_API.md](ORDER_TRACKING_API.md).

**Opt in at checkout.** A client build that shows the new screens sends
`"expressPickupPin": "on_my_way"` in `POST /me/carts/:cartId/checkout`. For a
single-client pickup order this snapshots `expressOrder.handoverVersion: 2` and
creates **no** `pickupCode`. Any other value is `400 invalid_express_pickup_pin`.
Delivery orders and Express groups ignore the opt-in and stay on their existing
flows. The handover version is immutable (database trigger), so an order never
switches flows part way. `expressOrder.pickupHandover` tells the app which flow
an order uses: `on_my_way_pin` or `counter_code`.

**I'm on my way.** `POST /orders/:id/express/on-my-way` (owning client) with an
optional `{ "location": { "lat": 7.06, "lng": 125.61 } }` (the client's current
point; the checkout location is used without it). Allowed only while the order is
ready (`ready_for_dispatch`), otherwise `409 express_not_ready`; version 1 orders
get `409 express_on_my_way_unavailable`. The first call:

- creates the 6-digit pickup PIN (leading zeroes kept) and returns it as
  `expressOrder.pickupPin` — the only place it is ever shown, and only to the
  owning client;
- records `expressOrder.onMyWay` `{at, updatedAt, walkMinutes, walkEstimateSource,
  clientLabel}`. The walk time is straight line at 80 m a minute; a home printer's
  point is rounded to 500 m like its shop card, so the estimate never pins a home
  address. `clientLabel` is the first name and last initial ("Mara L.");
- sends the shop a `shop_client_on_the_way` push: "Mara L. is on the way",
  "About 7 min away. Ask for the 6-digit pickup PIN before you hand over."

Repeating the call keeps the same PIN and only refreshes the walk estimate; the
shop is told once. The shop, its Staff and Operations see `onMyWay`,
`pickupPinIssued`, `pickupPinLocked` and (shop/Operations) `pickupPinRetryAfter`,
never the PIN. While the client is on the way the shop and its counter Staff also
see `counterCollection.amountMinor`, the cash to take at the counter: the
accept-first cash-at-pickup amount (`0` when the client paid by QR or the payment
is already confirmed). This is the client's price, not shop earnings.

**Hand-over.** The shop (owner or Staff) calls the existing
`POST /orders/:id/express/pickup` with `{ "code": "482917" }`, plus the
accept-first `"cashReceived": true` when the client chose cash at pickup
([Accept-first Express](#accept-first-express-send-accept-then-pay)). There is
one hand-over contract; the PIN only replaces the counter code:

| Case | Response |
| --- | --- |
| Client has not tapped I'm on my way | `409 express_pickup_pin_not_issued` |
| Wrong PIN | `409 express_pickup_code_mismatch` with `attemptsLeft`; nothing is handed over |
| 5 wrong in a row | `429 express_pickup_attempts_exceeded` with `retryAfter` (15 minutes) |
| 10 wrong in total | `423 express_pickup_pin_locked`; even the right PIN waits for Operations |
| Cash at pickup without `cashReceived: true` | `409 express_cash_confirmation_required` |
| Payment not settled (and not released by accept-first) | `409 payment_required` |
| Right PIN | `200`; repeat success is idempotent |

Wrong tries are committed even though they are refusals. Payment and cash
confirmation are checked before the PIN, so they are never counted as PIN
guesses, and a wrong PIN confirms no cash. On lock, Operations and
Super Admin get `ops_express_pickup_pin_locked` and the client gets
`order_pickup_pin_locked` ("Too many wrong PINs were tried at the counter…"); the
client's PIN is hidden until reset. Operations or Super Admin unlocks with
`POST /orders/:id/express/pickup-pin/reset` and `{ "reason": "…" }` (optionally
`"pin": "rider"`): it issues a new PIN, clears the counters, audits the reason
and tells the client (`order_pickup_pin_reset`). The old PIN stops working.

For a locked **client** pickup PIN, Operations and Super Admin should send
`{ "reason": "…", "expectedUpdatedAt": "2026-10-05T00:00:30.000Z" }`.
Copy the exact `order.updatedAt` string from a fresh `GET /orders/:id` where
`order.expressOrder.pickupPinLocked` is true. The server checks the timestamp
and the active client PIN lock together in the reset transaction. An invalid
or stale timestamp, an unavailable or unlocked client PIN, or a rider target
with this field returns `409 express_pickup_pin_changed`. No PIN, order,
notification or audit entry changes on conflict. Refresh the order and
require a new decision. Do not retry automatically or omit the precondition
on retry.

Success returns `200` with `orderId`, `state` and `expressOrder`, including
`pickupPinIssued: true` and `pickupPinLocked: false`. The PIN remains private
to the client. Omitting `expectedUpdatedAt` preserves the existing authorized
reset behavior for both client and rider PINs.

Successful pickup records `expressOrder.pickedUpAt` and `expressOrder.pickupHandover`
`{at, method:"pickup_pin", byUserId, cashReceived}`, then uses the same
handover completion as version 1 (issue window, job delivered, payouts and their
Operations gates unchanged). The PIN disappears from the client view.
`handedOver` `{at, method, cashReceived}` is projected to the client, the shop
and Operations.

With `cashReceived: true` the hand-over does exactly what the accept-first
counter-code hand-over does: the payment is confirmed
(`confirmationSource: "counter_cash"`), a voucher that is still only reserved is used
(choosing cash normally used it already), and the
shop's counter debt for GRIDGO's fee is recorded once in
[Shop money](SHOP_MONEY_API.md). No second cash field or record exists.

**Home printers** use the same flow at their pickup point; nothing extra is
exposed. **Delivery** gives the PIN step to the rider (below).

### Delivery: the rider PIN step

For an Express delivery, the assigned rider calls
`POST /orders/:id/express/on-my-way` while the order is `rider_assigned`. It
returns `expressOrder.riderPin.code` to that rider only and sends the shop
`shop_rider_on_the_way`. The shop enters the rider's PIN through the same
`POST /orders/:id/express/pickup` with `{code}`, with the same retry and lock
rules. Success sets `riderPin.verifiedAt` and moves nothing: the rider's six
checks, counts, packing photo and signature still hand the package over. A
reassigned rider needs a new PIN.

When Super Admin sets `expressRiderPinRequired: true` (default `false`),
`POST /dispatch/:id/pickup-checklist` and `/pickup-confirm` refuse with
`409 express_rider_pin_required` until the current rider's PIN is confirmed.
Leave it off until rider and supplier builds with the PIN step reach coverage,
so released rider apps keep working.

### Old and new app versions

| Client build | Order flow | What it sees |
| --- | --- | --- |
| Released (no opt-in) | version 1 counter code | Unchanged: `pickupCode` when ready |
| New (opt-in) | version 2 PIN | Tracker, I'm on my way, PIN after the tap |

Orders already in progress keep their `pickupCode` and the old hand-over. A
released supplier app keeps working for both: it already sends the client's
six digits to `/express/pickup`. On a version 2 order it gets
`express_pickup_pin_not_issued` until the client taps I'm on my way.

## Supplier offer push

Released Express assignments and replacements create `shop_express_offer`
inbox rows instead of `shop_job_assigned`. The owner copy shows shop principal
(earnings), printed pages including copies, client pickup/rider delivery and
minutes left in its title/body. Staff copies omit earnings, including the
original shop account after demotion; each current recipient gets one copy.
Every Express recipient must have an active membership in the notification's own
shop, including the original account. An earnings-bearing copy additionally
requires current Owner access. This is checked both at enqueue and delivery;
access to a different shop never substitutes for membership in the offering shop.
The generic account role-change notice retains its separate delivery exception.
Accepted, expired or moved offers are suppressed again before delivery. Retry copy uses the remaining
server time, and the message expires at the acceptance deadline.

The supplier app already registers category `gridgo_express_offer`, channel
`gridgo_express`, and actions `express_accept` (Accept) / `express_see` (See job).
Accept calls the existing ownership-checked `POST /orders/:id/express/accept`;
no token, credential, or unauthenticated accept URL is sent. Notes still require
`specialInstructionsRead:true`, so the app opens the accept screen when needed.

Android Express uses a high-priority data-only FCM presentation envelope:
fixed `categoryId`, `channelId`, sound and vibration, plus title/message and a
JSON `body` containing only the existing application routing fields
`notificationId`, `type`, `orderId`, `at`, and the tray `tag`
`express-offer-<orderId>`. iOS carries the same key as `apns-collapse-id`, so a
replacement offer for the same order replaces the earlier notification instead
of stacking. This lets Expo display its category
buttons when backgrounded instead of Android displaying an actionless system
notification. iOS uses `aps.category`; its ordinary application data remains
unchanged. There are no file URLs, pickup codes, client identity or payout
stages in either payload. Channel audibility/lock-screen permission remains a
handset setting. An installed-device FCM walkthrough is still a release check.

## Shop-wide Express availability

Owners, including delegated owners/managers of the selected shop, use:

- `GET /me/express-settings` → `{expressEnabled:true, version:1}`.
- `PATCH /me/express-settings` with
  `{"expressEnabled":false,"expectedVersion":1}` → the new flag/version.

Use the normal `X-GRIDGO-Role: supplier` and selected `X-GRIDGO-Shop-Id` headers.
The shop-team model has `owner | staff`; a manager must have active `owner`
access. Ordinary Staff cannot read or write this switch. Invalid bodies return
`400 invalid_express_settings`; stale shared profile versions return
`409 shop_profile_stale`. A write audits the actual person and notifies
Operations/Super Admin. The additive `supplier_profiles.express_enabled` defaults
to true, preserving existing listing opt-ins. Off excludes the shop from new
Express drafts, checkout revalidation and automatic replacements without
rewriting any listing's `express` flag or changing an accepted order. Turning
on restores the individual listing preferences and all ordinary eligibility gates.

## Shop file access and delete reminders

`GET /jobs`, `GET /orders` and `GET /orders/:id` expose `order.fileAccesses` only
to that shop's active owners and Staff. Regular jobs omit the field until there
is an observation; Express jobs return an empty array when none exists. Each record is:

```json
{"jobId":"job_1","userId":"user_1","deviceId":"installation_1",
 "fileId":"file_1","action":"downloaded","firstAt":"2026-11-21T09:00:00.000Z",
 "lastAt":"2026-11-21T09:01:00.000Z","count":2}
```

After a full file opens or a download succeeds (including an already-signed
order attachment URL), the app/PC calls
`POST /orders/:orderId/files/:fileId/access` with
`{"jobId":"job_1","action":"opened","deviceId":"installation_1"}`.
`jobId` is optional: the server infers authorized job(s) from the file's line
assignment when omitted, since the ordinary order read need not expose internal
job IDs. Supplying it narrows the observation to that authorized job.
`action` is `opened | downloaded`. `deviceId` is a non-secret, locally persisted
installation identifier, 1–128 ASCII letters/digits/`_.:-`; never send a push
token or hardware identifier. The response is `200 {fileAccesses:[...]}`.
Repeated observations aggregate first/last time and count for each
job/shop/person/device/file/action; timestamps and person come from the server.

The route rechecks current membership, assigned job, artwork release and
job/line file authorization. Wrong scope returns `403`; missing order/file
`404`; invalid observation `400 invalid_file_access`. Logs remain scoped to the
shop that recorded them after reassignment. Clients and riders never see them.

Existing `GET /files/:id/download-url` additionally records
`action:download_authorized` for every authorized shop job. Send
`X-GRIDGO-Device-Id` to attribute that request to an installation; older apps
record `unspecified`. A signed URL issuance is not proof the bytes downloaded.
Use confirmed `opened`/`downloaded` rows for a precise delete-files reminder;
legacy apps can conservatively remind on `download_authorized`. Thumbnails and
background order-attachment signing do not record an open. No file bytes, URLs
or credentials are stored in the log, and logs do not delete files remotely.

Staff work reads also include `orderType`, scoped `expressOrder`, and the
allowlisted `paymentMethod` (`qr_manual | cash | gridgo_voucher`) plus
`paymentClassification` (`in_app | cash | voucher`) for the app's payment label.
Staff Express uses an explicit work-field/print-setting allowlist; it omits pickup
codes, free-text event history, payment amounts, references, proof and earnings.

Migration `1795270000000_express_shop_work` adds the shop availability flag and
indexed `shop_file_accesses` metadata table. Run it before API deployment.

## Guide and missions

`GET /me/express-guide` returns `{guide:{missions, popupLastShownDate,
guideSeen, guideCompleted, showPopup}}`. Missions are the existing server-derived
`added, placed, tracked, received, rated` flags; clients cannot mark operational
steps complete. Dates are server-derived Asia/Manila calendar days.

`PATCH /me/express-guide` takes one `action`:

- `popup_shown`: records today's date; `showPopup` becomes false for the day.
- `guide_seen`: Skip/seen, without completing the guide.
- `guide_completed`: permanently sets both seen and completed.
- `file_added` with `fileId`: records step one only after verifying an owned,
  ready artwork upload. Creating an Express draft also records this step.

Existing custom cart additions still complete step one. The popup stops after
that step. The guide itself creates no order and awards no reward. All other
mission rules and reward vouchers remain unchanged.

## Friend Pass

`POST /me/express-friend-pass` creates/reuses the existing tester referral code;
`GET` reads it. Both return `{friendPass:{link,signups,successful}}`. `link` uses
the existing Admin `testerSignupFormUrlTemplate` and is null until configured.
The existing referral self-invite and shared phone/device/address checks also apply.
Website signup and verified account matching reuse the existing tester invitation
endpoints; there is no email-based authentication linking.

When the referred client's first non-cancelled real order reaches `completed`
after the issue window, both parties receive one delivery reward. Each takes
5% off the delivery fee of its next eligible delivery checkout, rounded half-up
in integer centavos. It never reduces supplier principal or rider entitlement.
It competes with other discounts through the existing best-discount selection;
no stacking. Pickup cannot consume it. Reward wallets, reservations, redemption,
and no-fault restoration reuse vouchers, not Credits. These rewards use the
existing maximum 365-day voucher validity; their calculated peso value is shown
at checkout rather than as a fixed wallet face value. Existing mission/referral
voucher awards continue under their original rules.

The dedicated campaign purpose is `express_friend_pass`; its zero `valueMinor`
means variable value, never a free cash credit. The value is computed from delivery
at checkout, reserved, and snapshotted on the ordinary order. Campaign and per-client
wallet uniqueness prevent repeated completion events awarding it twice. Review
accounts never earn real rewards.

## Admin and release

`GET /ops/express/daily?date=2026-12-01` (Operations/Super Admin) returns
`{date,orderCount,cancelledCount,totalMinor,lowRatings}` for orders created on that
Manila day. `totalMinor` includes cancelled-order original totals; it is order
volume, not collected revenue. Low ratings are quality scores of one or two.
Submit ratings through the existing `POST /orders/:id/review` with whole-number
`qualityStars`, `speedStars`, `valueStars` (1–5) and optional `comment`, after the
issue window closes. A low Express rating also writes an admin inbox alert and queues
push through the normal save boundary. Review data is excluded from totals.

Run migrations before release:
`1795069000000_express_delivery_rewards` permits variable-value delivery vouchers
without changing fixed-value vouchers; `1795069100000_express_snapshots` protects
original shop, print facts and counter credential against updates. No schema work
runs at boot. Default rates require no production user or operational seed.

Main refusals beyond the existing contracts: `invalid_express_rates`,
`invalid_express_location`, `invalid_express_sort`, `invalid_express_files`,
`invalid_express_print`, `invalid_express_warnings`, `express_shop_unavailable`,
`express_listing_unavailable`, `express_preview_required`,
`express_acceptance_not_pending`, `shop_acceptance_expired`,
`express_reassignment_payout_released`, `express_pickup_required`,
`express_not_ready`, `express_pickup_code_required`, and `invalid_express_guide_action`.
Errors use `{error:"snake_case"}`. Wrong role/ownership is `403`; unknown IDs `404`;
invalid input `400`; state/timer conflicts `409`.

## Legacy listing compatibility

The prior listing/scheduling contract remains: `supplier_catalog_items.express`
is a boolean, default false, writable through `POST /me/catalog-items` or
`PATCH /me/catalog-items/:id` with `expectedVersion` (or `If-Match`). Invalid
non-booleans return `400 invalid_catalog_item`; stale versions return
`409 catalog_item_stale`. Enabling Express for a document listing or clearing
its last layout while Express is enabled returns `400 express_requires_print_layout`
with `field: "printLayouts"` and the `allowed` layout codes. A shop can save
layouts and enable Express in the same request, or turn Express off and clear
the layouts in the same request. New listings created from a document template
start with Express off.

The switch itself does not reopen review and writes the existing
`catalog_item.update` audit. Customer availability uses the approved layouts
while a revision waits for review. An enabled listing without an approved
layout cannot enter Express matching. The staff listing index and review
queue show `express: false` with
`expressUnavailableReason: "express_requires_print_layout"`. The owner sees
the same reason alongside the saved switch value.

Custom match/cart `expressPromise` remains false. Calendar `expressAvailable`
reports whether the listing has Express enabled and, for documents, has a
layout. Scheduling still
respects production time, queue, capacity, shop/GRIDGO hours and dispatch cutoff.
Historical `order.express` tags and stored promises keep their existing pilot
behavior. New document Express uses **orderType**, not that retired scheduling
tag, and receives no legacy penalty exemption. See [Scheduling](SCHEDULING_API.md).

Migration `1795069200000_express_reward_funding` retains the existing voucher
money guard and adds one narrow exception for a verified delivery-reward wallet:
exactly 5% delivery, zero service-fee/principal discount, delivery fulfillment
only. It does not loosen ordinary voucher allocation or payout rules.

## My shop status and night documents

`GET /me/shop-status` is the compact My shop/status-sheet read. Use the Clerk
bearer, `X-GRIDGO-Role: supplier` and the selected `X-GRIDGO-Shop-Id`. Active
Owners and Staff may read; **Owners alone may write in this release**. Manager
team permissions are a separate release; this does not grant a new role.

The response includes `{supplierId,shopName,version,hours,todayHours,isOpenNow,
nextOpeningAt,expressEnabled,nightJobs,nightWindow,printerDemandPings,pausedUntil}`.
`hours` is the existing shop-hours projection; `todayHours` contains today's
Manila opening-minute windows (including a dated extension). `isOpenNow` also
includes an enabled night window; a pause or temporary closure closes both.
`nextOpeningAt` is null for a manually closed shop whose reopening is unknown.
`nightWindow` is the current configured night interval `{night,startsAt,endsAt}`
or null; actual availability additionally requires Express on, no pause/closure,
approval, account standing and an eligible document listing. `pausedUntil` is null
when a pause has expired. Reads never need a timer or a write to resume a shop.

`PATCH /me/shop-status` takes `expectedVersion` plus any of:

```json
{
  "expectedVersion": 1,
  "temporarilyClosed": false,
  "expressEnabled": true,
  "nightJobs": "until_23",
  "printerDemandPings": true,
  "pause": "one_hour"
}
```

Two optional booleans appear at the top level of both status responses.
The owner may PATCH either with the current `expectedVersion`.
Each defaults to true and is independent of `nightJobs`.

| Field | Required release switch | Effect when false |
|---|---|---|
| `nightKnocks` | `knock.enabled` | Hide Knock and refuse new knocks from 9 PM Manila until the next opening |
| `clientsWaitingNight` | `clientsWaiting.enabled` | Silence live Clients waiting alerts in that same window |

With the corresponding release switch off, the field is absent and a PATCH containing it still returns `400 invalid_shop_status`.
Omitting a field preserves its value.
Staff can read both settings for their selected shop and cannot change either.
The existing `printerDemandPings` switch controls all demand alerts including the recap.
It does not control Knock.

`nightJobs` is `off` (default), `until_21`, `until_23`, or `all_night` and recurs
on scheduled shop days. Night windows begin at the final effective closing time
(after any weekday override or dated extension). They end exclusively at 21:00,
23:00, or the following day's first scheduled opening for all night (08:00 if
that following day has no scheduled opening). All night is a separate window
that can cross midnight; existing production schedules still use daytime windows.
Dated closures suppress night work on the closed date, including an overnight
spill. A closing time at or after the chosen end produces no night window.
All times use Asia/Manila. `pause` is `one_hour`, `today` (until the next Manila
midnight), or null (resume). Pause never changes the separate manual closure,
Express/listing preferences, prices, orders, or accepted promises. Pauses block
new matching and checkout; existing work can finish.

This shares the supplier-profile version with `/me/shop-hours`,
`/me/supplier-profile` and `/me/express-settings`; refresh after `409
shop_profile_stale`. Invalid fields are `400 invalid_shop_status`. The old
Express switch and temporary-closure routes remain supported and synchronized.
Changes audit the signed-in actor and enqueue durable admin notices atomically.

Night matching accepts only enabled `document_printing`, `per_page` Express
listings. It bypasses GRIDGO's daytime staff review calendar, because document
Express already uses automatic file checks and skips staff readiness review.
Queue and listing turnaround must fit in the remaining night window; oversized
work returns `409 express_night_capacity`. Accepted night promises/window facts
are snapshotted, and ordinary/custom scheduling is unchanged. The snapshot also
allows rider dispatch during that night window when a shop's daytime override
would otherwise forbid it.

`GET /express/shops?lat=...&lng=...&fulfillmentMode=pickup|delivery` adds
`nightWindow` and `deliveryAvailable` to each shop. Omitted mode defaults to
pickup for compatibility. Pickup at night goes directly to the shop, with the
existing Express pickup code. **Delivery is offered only while GRIDGO's rider
operating schedule is open**, and its estimated readiness must also fall in
that schedule. Draft creation and checkout recheck the selected mode and actual
listings' combined queue/turnaround projection, independently of the shop card's
fastest listing. Replacement selection applies the same check to listings that
actually support every accepted print setting. Dispatch still refuses new rider assignment outside that schedule; existing trips retain
their custody-completion rules. No night staff or off-duty riders are required.

### Opt-in demand pings

The client app calls `POST /express/demand` with
`{location:{lat,lng},fulfillmentMode:"pickup"}` when a signed-in client actively
looks for document printing. Default mode is pickup. It always returns
`{ok:true}` without recipient identities/counts. Suppliers cannot invoke it.
There is no scheduled broadcast and no pings from a passive catalogue GET.

Only approved, active, unpaused, open-for-night-Express shops with
`printerDemandPings:true` and an eligible document listing within **5 km** of
the requested location qualify. This includes home printers enrolled as shops;
no new account type or approval bypass is introduced. Each shop gets at most
**three pings per night**, with at most one per client per night. The night key
is the Manila date the night began, so midnight does not reset the budget. New
night = new budget; changing preferences or pausing does not reset it. Both the
current and prior Manila night histories are retained, so editing
hours across midnight and restoring them cannot reset either budget; older
histories are pruned only after they are no longer reachable.

`printer_demand` inbox rows go to current active Owners via the ordinary
notification/save/outbox service. Push carries only the existing allowlisted
notification ID/type/time, without client identity or location. Delivery rechecks
opt-in, pause/closure, night window and recipient ownership; queued retries are
suppressed after the deadline. Each send uses the earlier of the issued
deadline and the current matching night window end for mobile expiry and
browser TTL; shorter hours shorten retries, and later extensions never extend
an already-issued notice. All implemented demand events also create current Operations/Super Admin inbox rows.

With the `clientsWaiting` switch on, the demand route follows
[Clients waiting](#clients-waiting) instead. With it off, only legacy requests
without a `job` field follow [Weekly shop settlement](SHOP_WEEKLY_SETTLEMENT_API.md#missed-jobs-and-demand).

### Clients waiting

The Super Admin release switch `clientsWaiting` defaults to `{enabled:false}`.
When disabled, `GET /me/clients-waiting` returns `404`.
An authenticated client sending `POST /express/demand` with the new top-level `job` field gets `200 {ok:true}` silently.
The API still checks client membership and account standing, but takes neither the domain nor demand lock.
It writes no demand event, consumes no alert budget and sends no notification.
Requests without `job` retain the existing printer-demand behavior.
The following job validation, recording and matching rules apply when the switch is enabled.

**The look.** The client app sends, once per "Who prints it?" session when the
client has a job:

```json
{"location":{"lat":7.06,"lng":125.6},"fulfillmentMode":"pickup",
 "job":{"productType":"documents","paper":"a4","quantity":12,"colour":"bw"}}
```

- Documents: `paper` `a4|short|long|a3`, `colour` `bw|colour`, `quantity` = pages.
- Plans: `paper` one of the Plans sizes, `planType` `whiteprint|blue_ink|blue_paper`,
  `colour` `bw|colour` for Whiteprint and `blue` otherwise, `quantity` = sheets.
- `quantity` is a whole number from 1 to 100000. `fulfillmentMode` defaults to `pickup`.
- Any other key, in the body or the job, is refused: `400 invalid_express_demand`
  or `invalid_express_demand_job`. No job is `400 express_job_required`. Signed
  out is `401`; a supplier, shop context or non-client is `403 membership_required`.
- The answer is always `{ok:true}`, with no shop identity or count.

The route writes one row in `express_demand_events` under its own advisory lock
(`gridgo-express-demand`), never the domain lock or the domain store, and
answers. One client has at most one live row, so a client never counts twice.
A repeat look within `shopMoney.knockWaitMinutes` (15) of the last one changes
nothing: no update, no new match, no alert. A later look updates the job (new
facts or point are matched again; a shop's distance is kept while the point is
unchanged) but never moves the end of the wait. Past 30 looks in 10 minutes
from one client, per API process, a look is answered the same way and writes
nothing.

**How long a client waits:**
until the client sends any order, or 60 minutes after their first look
(`CLIENT_WAITING_MINUTES` in `src/clients-waiting.js`). Rows are deleted 48 hours
after they end.

**The alert.** After the look commits, a single-flight job takes the domain lock,
matches the new rows to shops and writes the alerts through `save()`, so the
push leaves at commit like every other notice. The lifecycle tick is the
backstop for rows a failed pass left pending. A shop is matched when it could
take the job on Express (the Express shop list's own eligibility for the product
and fulfilment, closed or not, and shown to clients on the map) and is within
`shopMoney.demandRadiusMeters` (5 km). Documents and Plans are both covered. A
product whose Add products services (by Express product or its subcategory) are
all shown as SOON is never matched.

For a closed physical shop, the production queue and fastest eligible listing
for the product must fit at least one available opening. The latest end is the
later of the next Manila midnight and now plus the largest configured
`shopMoney.openMinutes` duration (default choices of 60 and 180 minutes).
Once the shop opens temporarily, only the remaining time through `openUntil` counts.
An exact fit counts. The check runs before recording a match, spending a push
budget slot or counting the look toward the morning recap. Grouped alerts and
the live list recheck current capacity while keeping the original distances.
Delivery and retries suppress a stale count when a client has ordered, a
counted look has expired or changed, or an included product no longer fits.
Services marked SOON also leave the live list and subsequent grouped alerts.
A manual closure alone still allows demand alerts, as with legacy demand.

A matched shop gets a push only when all of these hold: it is closed for Express
(`shopOpenForExpress`: not open for pickup or delivery, not in its night
window, and for a home printer not online), it has not muted
`printerDemandPings`, at least one matched client has not already alerted it
today, and it has budget left from `shopMoney.demandAlertsPerDay` (default 3)
for the Manila day. One pass makes at most one push per shop, however many
clients it matched: one budget unit, one Operations event, and every newly
alerted client is recorded (`clientIds` on the history entry) so none of them
alerts that shop again that day. The budget is the same per-shop history the
previous demand alert used. Every push counts all of the shop's waiting
clients, including those beyond the budget.

The push is a `printer_demand` inbox row with `demandVersion: 3`, to the shop's
active Owners (`clientsWaitingRecipients`). The words are screen 5 of the report:

- Two or more clients: `3 clients near you want to print now` /
  `You're closed. 12 pages B&W, 2 A1 plans and 1 page colour. Nearest is 400 m away.`
  At most three jobs are named, then `and N more`.
- One client: `A client needs plans now` (or `documents`) /
  `2 sheets A1 Whiteprint, 600 m from your shop. Open now and the job can be yours.`

Express has no needed-by date yet. Both forms use `now`.
`clientsWaitingCopy` formats the jobs and names up to three.

For `printer_demand`, the inbox and stream return the stored numeric `demandVersion` when present.
Version 3 pushes carry `notificationId`, `type`, `at` and `demandVersion: "3"`.
Route these to `/clients-waiting` without matching title text.
Legacy pushes keep their original data and presentation.
Only the multi-client form has the `gridgo_clients_waiting` category for **Open for 1 hour** and **Not today**.
Android receives the Expo data envelope with `categoryId` and a JSON `body` containing the routing data.
Both native APNs and FCM for iOS set `aps.category`.
The stored `demandCount` is internal. A missing count or a single client yields an ordinary alert with no buttons.

The outbox sends only the newest counted alert for each recipient and shop
in its delivery snapshot, even when an older alert retries in another batch.
Each counted push carries the collapse key `clients-waiting-<shopId>` (Android `tag`, APNs
`apns-collapse-id`), so the newest replaces the last on the lock screen. It
expires with the latest waiting client. Delivery rechecks mute, owner
membership and expiry, and drops the push once the shop is open. Operations and
Super Admin get their `ops_printer_demand` inbox row as before.

**Night pings and morning recap.** The shop can turn off `clientsWaitingNight` through [shop status](#my-shop-status-and-night-documents).
Live pings use the [Night knocks window](#knock-a-closed-shop), including closed days and overnight opening hours.
Delivery rechecks the setting, including retries that cross 9 PM.
Muted looks stay in the list and spend no budget.
Day and night pings share `shopMoney.demandAlertsPerDay`.

At the first lifecycle tick from 07:00 Manila, the server sends each eligible shop's active owners one `clients_waiting_recap` for the previous Manila calendar day if at least one distinct client matched while the shop was closed.
The recap is separate from live pings and their budget.
It respects `clientsWaiting.enabled` and `printerDemandPings`, even at delivery.
It can arrive before the shop opens with night pings muted.
The notice says **You missed 5 clients yesterday** and **They looked for prints near you while you were closed. Turn on Open for a while next time.**
It has no action buttons or client details.
A tap on `clients_waiting_recap` should open `/clients-waiting` for the current live list and opening choices.
The recap count belongs to yesterday and can differ from the current list.
Push delivery expires at noon Manila.
Operations and Super Admin receive a grouped inbox-only event.

Migration `1797054000000_clients_waiting_recaps` adds `express_demand_events.closed_matches` to retain closed shop IDs by Manila day when matching a look, before any night or budget suppression.
The event's existing 48-hour purge removes this snapshot.
Old looks with no snapshot are excluded.
One grouped read counts each client once per shop, including across refreshed jobs.
The daily `express_demand_recap_runs` claim commits with inbox rows and the push outbox.
Failures retry during the 7 AM hour without duplicating a committed run.

**`GET /me/clients-waiting`** (shop app, screen 6). Owner and staff of the
selected shop (`x-gridgo-shop-id`); staff read only. The shop must be able to
work (`supplierCanWork`: active account, supplier membership, approval pending
or approved), the same standing the push needs; otherwise `403 forbidden`.
`closed` uses the same `shopOpenForExpress` as the push. Returns:

```json
{"count":3,"closed":true,"clients":[
  {"productType":"documents","paper":"a4","quantity":12,"colour":"bw","distanceMeters":400,"needed":"now"},
  {"productType":"plans","paper":"a1","quantity":2,"colour":"bw","planType":"whiteprint","distanceMeters":600,"needed":"now"}]}
```

Nearest first, at most 50 rows; `count` covers every waiting client matched to
the shop. Distance is rounded up to 100 m (500 m for a home printer) and fixed
when the row is matched, so a shop that moves its point cannot re-measure a
client from elsewhere. No client
name, id, point, file or time is returned. The app refetches on open and on the
`notifications` invalidate that comes with each alert.

### Knock a closed shop

Pieces S2–S4 of api#583 (client side, shop side, and Yes → 60-second accept),
behind the Super Admin release switch `knock` (`{enabled:false}` by default).
With it off, every client and shop knock route answers
`404 {"error":"not_found"}` before anything else is read, and nothing else
changes.

**`POST /express/knocks`** (client app, the closed-shop card on "Who prints it?").
A signed-in client in good standing, with the client role and no shop context:

```json
{"cartId":"cart_…","supplierId":"shop_1"}
```

`cartId` is the client's Express draft from `POST /express/drafts` (for any
shop). Returns `201`:

```json
{"knock":{"id":"knk_…","supplierId":"shop_1","shopName":"Dara Blueprint","status":"waiting",
  "job":{"productType":"plans","fulfillmentMode":"pickup","items":[{"paper":"a1","colour":"bw","planType":"whiteprint","quantity":2}]},
  "distanceMeters":8200,"createdAt":"…","expiresAt":"…","answeredAt":null},
 "nextKnockAt":"…","knocksLeftToday":2}
```

`expiresAt` is `createdAt` plus `shopMoney.knockWaitMinutes` (15). `nextKnockAt`
is when this client may knock on this shop again; `knocksLeftToday` counts the
rest of the Manila day. The app runs its "Waiting 2 of 15 min" and "again in 13
min" counters on the phone from these; it never polls. `quantity` is pages for
documents (pages × copies) and sheets for plans. A home printer's `shopName` is
its barangay.

What the knock stores: the client (for the limits and order creation only), the
shop, the draft id, the job facts above (product, size, colour, quantity,
fulfilment), the shop's own list price and per-line rate snapshot (`pricing_snapshot`)
for the job (its listings priced exactly as the draft builder prices an Express
draft, without the GRIDGO fee or delivery), the distance rounded up to 100 m
(500 m for a home printer) from the draft's point (the drop-off for delivery),
and `order_id` once accepted. Express jobs always show `"now"` as the needed-by
label (`needed: "now"`). No route returns the client's identity,
point, file or address to the shop, and the client never receives the list price.

Refusals, each `{error, message}` plus the fields named:

| Status | `error` | When |
|---|---|---|
| 400 | `invalid_knock` | Body is not exactly `{cartId, supplierId}` strings |
| 401 | `unauthorized` | Signed out |
| 403 | `membership_required` | Not a client, or a shop context / worker token |
| 403 | `account_suspended`, `account_removed` | The client's own standing |
| 404 | `cart_not_found` | Not this client's draft |
| 409 | `express_draft_required`, `cart_discarded`, `cart_checked_out`, `group_checkout_required` | Not an unsent single-client Express draft |
| 409 | `express_files_not_ready` | A draft file (or its prepared copy) is not ready |
| 409 | `express_delivery_minimum_not_met` | Delivery knock whose list price on the closed shop is below the Express delivery minimum (`"Delivery needs the minimum printing subtotal. Switch to pickup for no minimum."`) |
| 409 | `knock_too_soon` | This shop was knocked within the wait, or its knock still waits. `nextKnockAt`, `knocksLeftToday` |
| 409 | `knock_daily_limit` | `shopMoney.knocksPerClientPerDay` (3) used this Manila day. `nextKnockAt` (next Manila midnight), `knocksLeftToday: 0` |
| 404 | `shop_not_found` | No pin for this shop on this client's Express map, whatever the cause: unknown, not approved, suspended, hidden from clients, other review data, the client's own shop, or no public Express listing for the product |
| 409 | `service_coming_soon` | The product is shown as SOON in Add products (for every shop) |
| 409 | `express_off` | The shop turned Express off (its pin says so) |
| 409 | `service_not_offered` | Its pin says `product_not_offered`: pickup from a home printer that offers none, plans from a home printer, or no listing that can price this job |
| 409 | `shop_not_knockable` | Any standing the map folds into `closed_now`: the owner paused or closed the shop (a home printer offline or paused), GRIDGO paused it for missed jobs, it owes GRIDGO fees, another standing gate, or a home printer closed by GRIDGO's delivery hours rather than its own. No other field |
| 409 | `shop_open` | Open now (including its night window or Open for a while): send the job the normal way |
| 409 | `shop_app_outdated` | No active alert recipient has a claimed supplier-compatible device reporting `express_knock`. Hide Knock. |
| 409 | `night_knocks_off` | The shop's own choice: Night knocks off, and it is between 9 PM Manila and its next opening. `nextOpeningAt` |

The limits come first, then the draft, then the shop; a refusal stores nothing
and spends no knock. Only a shop closed by its weekly hours or a closed day can
be knocked; a home printer only when it is live by onboarding,
has its own weekly hours and is closed by them, as `expressAvailability` reads
it. That check is one function, `knockEligibility` in `src/express-knocks.js`,
which the closed-card facts and the shop app reuse: it follows the Express map
in its own order (`src/express-unavailable-shops.js`: the pin, Express off, the
product, the standing folded into `closed_now`, then open) and reads the shop's
hours (`addOpeningMilliseconds`), never a second reading of opening hours. It
keeps a distinct internal `reason` (`shop_suspended`, `service_not_listed`,
`shop_paused`, `shop_paused_missed_jobs`, `shop_fees_overdue`,
`shop_unavailable`, `home_not_closed_by_hours`, …) for the shop pieces and the
closed card; `KNOCK_REASONS` maps each to the client's code above, so the
client never learns more than the map already shows them. The acting client is
built with `selectActorRole(…, 'client', {restrictMemberships:true})`, so
visibility reads the client audience even for an account that began as a shop.

**Night knocks.** Each shop has `availability.nightKnocks`
beside its other alert preferences, on unless it is `false`. Off, the shop
cannot be knocked from 9 PM Manila until its next opening. A shop open at 9 PM,
or opening later that evening, is open to the end of that stretch (windows that
run on through midnight are one stretch), and the quiet lasts until the first
opening after it: a shop open 18:00-02:00 is quiet from 02:00 to 18:00. A closed
day after 9 PM the night before stays quiet all day: with Night knocks off, a
shop closed on Sunday cannot be knocked from Saturday 9 PM to its Monday
opening. Owners change `nightKnocks` through [shop status](#my-shop-status-and-night-documents).

**Limits** run in the create's transaction under the domain lock: one knock
per client per shop per `knockWaitMinutes`, `knocksPerClientPerDay` per Manila
day, and a unique index keeps one waiting knock per client and shop, so a double
tap makes one knock (the second answers `knock_too_soon`).

**`GET /express/knocks/:id`**: the client who knocked reads `{knock, nextKnockAt,
knocksLeftToday}` in the same shape (`knock.orderId` is included once accepted).
Anyone else gets `404 knock_not_found` (a shop or other role `403 membership_required`).
The read takes no lock and shows `expired` from the exact end of the wait,
before the sweep runs.

**Knock draft for a closed shop** (`POST /express/drafts` with `knock: true`).
A knock needs a draft, and a normal draft refuses a closed shop
(`409 express_shop_unavailable`), so at night or on a closed day the client asks
for a knock draft for the shop it will knock. Same body as any Express draft
(`supplierId` required, no `selection`), plus `"knock": true`:

```json
{"acceptFirst":true,"supplierId":"shop_1","location":{"lat":7.06,"lng":125.6},"fulfillmentMode":"pickup",
 "files":[{"fileId":"file_…","copies":1,"colour":"bw","paper":"a4","sides":"one","layout":"fit_to_paper","acceptedWarnings":[]}],
 "knock":true}
```

Returns `201` with the normal draft body plus `"knockDraft":true`:
`{cartId, confirmation, paymentTiming, acceptFirst, quote, shop, printPreview, knockDraft:true}`.
It is made only when this client could knock on this shop now, with the same
refusals as `POST /express/knocks`, limits first: `409 knock_too_soon` /
`409 knock_daily_limit` (`nextKnockAt`, `knocksLeftToday`), then the shop's
codes `404 shop_not_found`, `409 shop_not_knockable`, `409 shop_open`,
`409 express_off`, `409 service_not_offered`, `409 service_coming_soon`,
`409 shop_app_outdated`, or `409 night_knocks_off` (`nextOpeningAt`); a non-boolean `knock` is
`400 invalid_knock`, a draft without `supplierId` or with `selection` is
`400 invalid_knock`, and a caller acting as anything but a client is
`403 membership_required`. A refusal writes nothing. The draft is an ordinary
Express draft priced like the shop's open price; checkout and send still refuse
it with `409 express_shop_unavailable` while the shop is closed, so only
`POST /express/knocks` can use it. `knock: false` makes a normal draft. With the
switch off `knock` is ignored and the route answers exactly as before.

**Closed card facts on the map** (piece S7). With the switch on, a client's
`POST /express/shops` with `includeUnavailable: true` adds three fields to each
`closed_now` card, and to each priced `closed_hours` card when the
`closedShopPrice` switch is on (that card already has `nextOpeningAt`).
With both switches on, `GET /express/shops` with `files` and
`includeUnavailable=true` returns the same closed cards. Both methods load
shop app support in bulk and read the client's Knock history once per map.

```json
{"supplierId":"shop_1","unavailableReason":"closed_now", "…":"the existing card fields",
 "nextOpeningAt":"2026-10-06T00:00:00.000Z",
 "weeklyHours":[{"days":[1,2,3,4,5,6],"opensMinute":480,"closesMinute":1020}],
 "knock":{"canKnock":true,"reason":null,"id":null,"status":null,"expiresAt":null,"nextKnockAt":null,"knocksLeftToday":3}}
```

- `nextOpeningAt`: the next opening by the shop's weekly hours and closure
  dates, or `null` when the shop is not closed by its hours: manually closed,
  paused, missed-jobs pause, overdue fees or any other hold (the card never says
  which), or a home printer closed by GRIDGO's delivery hours.
- `weeklyHours`: the shop's weekly hours grouped, one row per distinct window
  with its `days` (0 = Sunday) and Manila minutes after midnight, so
  "Mon–Sat, 8:00 AM–5:00 PM" is one row; days in no row are closed. `null` for
  a home printer.
- `knock`: only the reading client's own knocks. `status` is their latest knock
  on this shop made this Manila day, within the wait, or still waiting
  (`waiting`, `accepted`, `declined`, `expired`, `withdrawn`; `waiting` past
  `expiresAt` reads `expired`), else `null`, with its `id` and `expiresAt`
  (`orderId` once accepted). `knocksLeftToday` is the client's knocks left this
  Manila day. `canKnock` is whether `POST /express/knocks` would take a knock now;
  otherwise `reason` is the code it would answer: `knock_too_soon`
  (`nextKnockAt` = end of the wait), `knock_daily_limit` (no knocks left;
  `nextKnockAt` = next Manila midnight, or later if this shop's wait ends later),
  `shop_not_knockable`, `night_knocks_off` (hide Knock and show "Order the
  regular way" until `nextOpeningAt`), `shop_open`, or another knock code.
  If the last capable device disappears, the card reports `canKnock: false`
  and `reason: "shop_app_outdated"`. The client may still display a current
  limit. Writes retain the existing limits-first precedence.
  When night knocks are suppressed, `knock.nightKnocksOff` is `true` even when
  `reason` reports a client limit first. Hide Knock and show "Order the regular way"
  in either case. The flag is omitted outside the quiet window and for other holds.

A card without `knock` (switch off, another reason, a non-client reader, or no
`includeUnavailable`) has no Knock button. Older apps ignore the new fields.
The read checks team and device eligibility in bulk and adds one indexed
query on `express_knocks` for the whole map. With the switch off it skips those reads.
The `on_hold`, `express_off`, `product_not_offered` and `too_far_for_delivery` cards are unchanged.

**Statuses**: `waiting`, then one of `accepted` or `declined` (the shop answered),
`expired` (no answer by `expiresAt`), `withdrawn` (the client sent an Express
job to a shop or closed their account). The accept-first sweep, which already
runs every second, ends waiting knocks at exactly `expiresAt` (at most 100 a
tick): one indexed probe while none is due. When an Express order is created for
a client, every other waiting knock of theirs becomes `withdrawn` in the same
transaction, whichever shop or draft the order came from (by
client, not by draft: a knock from a second draft ends too). With the switch off
this costs no statement; a knock left waiting then ends by the sweep. Audit rows
`express_knock.created`, `.accepted`, `.declined`, `.expired` and `.withdrawn`
never expose client identity.

**Shop alert (`express_knock`, piece S3)**

The card, knock draft and send all require at least one active recipient below
with a claimed [device](OPERATIONAL_MODEL_V2_API.md#post-devices) reporting
`express_knock` and a compatible app role (supplier or unscoped). Only those
native devices receive the mobile push. A web subscription alone cannot enable
Knock. Eligible members still receive browser pushes and can list and answer
knocks through the shop panel.
A registration refresh, sign-out, reassignment, removal or provider pruning
takes effect on the next check. The outbox also rechecks the release switch
and native device capability at delivery and retry.

When a knock is created, an inbox notice of type `express_knock` is written to the shop owner and every
active staff member (including managers) whose `jobAlerts` preference is not
`false`, plus generic `ops_express_knock` rows to `ops_admin`
and `super_admin` without client identity. All notices for one shop share the
collapse key `express-knock-<shopId>` (`android.collapse_key`, Android Expo
`data.tag`, APNs `apns-collapse-id`) so unanswered knocks replace one notice on
the lock screen:

- **One waiting knock**: title `"A client is knocking: can you take this job?"`,
  body `"<job summary> · <pick up|delivery> now · <distance> away. You're closed, so only you got this."`,
  with registered action category `gridgo_express_knock` (Android Expo
  `data.categoryId`, iOS `aps.category`).
- **Two or more waiting knocks**: title `"<N> clients are knocking"`, body
  `"<Plans|Documents|Plans and documents>, <all pick up|all delivery|pick up and delivery>. Open GRIDGO to see each job."`,
  under the same collapse key and with action buttons dropped (no `category`).

Push `data` stays strictly `{notificationId, type, at}` (never client identity,
phone, location, file, knock id or price). Before delivery or retry, the push
outbox rechecks that the knock is still `waiting` and unexpired, the recipient
is still an active member with `jobAlerts !== false`, and the shop can still
work; otherwise the push is suppressed.

For each recipient and shop, the outbox skips older Knock alerts when a newer
one exists in the delivery snapshot. It removes answered, withdrawn, expired
and SOON jobs from the grouped push and refreshes its wording and expiry.
An empty group sends nothing. A group reduced to one job still opens the list
without single-job actions because its inbox record has no individual `knockId`.
Inbox history stays unchanged. Both Knock and counted Clients waiting also use
[Web Push grouping](WEB_PUSH_API.md#delivery-and-privacy).

**Shop knock routes (pieces S3 & S4)** — available to the shop owner and active
staff/managers (allowed in `staffRouteAllowed`, `x-gridgo-role: supplier`,
optional `x-gridgo-shop-id`), all behind `knock.enabled` and all using scoped
queries without loading the complete domain store:

- **`GET /me/knocks`** (`?limit=1..100`, default 50, lock-free): returns
  `{count, knocks}` for this shop's waiting unexpired knocks, newest first. Each
  knock contains `{id, status, job, needed: "now", listPriceMinor, distanceMeters, createdAt, expiresAt, answeredAt}`
  (plus `orderId` when accepted). Both owner and staff see `listPriceMinor`.
No client name, id, phone, email, location or file details
  ever appear.
- **`GET /me/knocks/:id`** (lock-free): returns `{knock}` for this shop in any
  status (`404 knock_not_found` for another shop). When `status` is `withdrawn`,
  `knock.statusMessage` is `"This client found another shop"`.
- **`POST /me/knocks/:id/decline`** ("Not today"): ends a waiting knock as
  `declined`, writes `express_knock.declined`, notifies the client with
  `express_knock_answer` (`"<shop> can't take it today"`), charges nothing, and
  never counts as a missed job. Returns `200 {knock}`. Refusals: `404 knock_not_found`,
  `409 knock_expired`, `409 knock_withdrawn` (`statusMessage`),
  `409 knock_already_answered` (`status`, optional `orderId`).
- **`POST /me/knocks/:id/accept`** ("Yes, I'll take it", piece S4): under the
  domain lock and row `FOR UPDATE`, loads a scoped single-client + single-shop
  graph (`loadKnockAcceptStore`) and creates a normal accept-first Express order
  for **this shop only** (`routing.shopsPerRound: 1`, `expressOrder.fromKnock: true`,
  no automatic reroute), bypassing `shop_closed` for this order only while the
  shop stays closed to every other client. Pricing uses the
  knock's `list_price_minor` / `pricing_snapshot` even if the shop later edited
  its catalog prices. In paper preview, each file keeps its saved shop and
  market rates and sources through Knock acceptance and final confirmation.
  This includes shop-only files and rates from compatible sibling listings
  even if an approved edit clears a price or removes a signup surcharge.
  The shop must still support every printed tier on eligible listings with
  the selected size, stock, layout and sides. A missing or malformed
  `pricing_snapshot`, a mismatch with the draft's page choices or an
  inconsistent total returns
  `409 knock_price_changed` before an order is created. Ready time is
  counted from now (`projectKnockFinish`),
  never tomorrow's opening. Marks this knock `accepted` with `order_id`, closes
  the client's original Express draft so it cannot be checked out at another
  shop while the knock order is live, withdraws the client's other waiting
  knocks in the same transaction, sends `express_knock_answer` (`"<shop> can take it"`,
  `orderId`) to the client, and returns `201 {knock, orderId, order}`
  (role-projected via `publicOrderFor`). Two staff accepting concurrently
  serialize so only one order is created (the second gets
  `409 knock_already_answered` with `orderId`). The shop then confirms within
  the normal 60-second window via `POST /orders/:id/express/accept` while still
  closed.

**Miss or decline during the 60-second window**: if a knock
order is declined or times out during the 60-second acceptance window, it is
**never rerouted** to another shop. It closes immediately as `cancelled`
(`reroute.status: "closed"`, `reroute.reason: "knock_missed" | "knock_declined"`,
`repickRequired: true`), reopens the client's original Express draft so "Try
another shop" still works, charges nothing, sends the client `express_knock_answer`
(without a duplicate `order_cancelled` notice), and **never counts as a missed
job and never triggers the missed-job pause**. When an expiry sweep closes one
or more unanswered knocks, Operations and Super Admin receive at most one
grouped inbox-only `ops_express_knock_expired` row (`push: false`) per sweep.

**The client's answer notices** (`knockAnswerNotice`, type `express_knock_answer`):

- Accepted: title `"<shop> can take it"`, body `""`, `orderId` set.
- Declined (knock or 60s order): title `"<shop> can't take it today"`, body `""`.
- Unanswered (15-min knock expiry or 60s order miss): title `"<shop> didn't answer in time"`,
  body `"Try another shop or order the regular way. Nothing was charged."`.

Push data stays the allowlist (`notificationId`, `type`, `at`; `orderId` once an
order exists); no knock id, client, location or price.

`shopName` in a read is the shop's live name, not a snapshot: the client keeps
reading it on their own knock after the shop is later hidden or suspended.

Apply `1796590000000_express_knocks` and `1796600000000_express_knocks_accept`
before deploying: additive table and columns (`order_id`, `pricing_snapshot`),
safe while `knock.enabled` is off.

### Supplier app and supplier web calls

- My shop card/status sheet: `GET/PATCH /me/shop-status` as above. Staff get the
  read-only status; disable all edits for Staff. Refresh on stale versions.
- Hours pencil: existing `GET/PATCH /me/shop-hours`.
- Products row/search: `GET /me/catalog-items` (existing pagination/search),
  `POST /me/catalog-items` to add; `PATCH /me/catalog-items/:id` with
  `expectedVersion` and `active:false|true` to hide/show. Hiding retains prices,
  options and ready-time settings; it does not reopen price review.
- Price/ready-time edits: the same PATCH with `basePriceMinor` and the existing
  production-time fields, or the existing price-tier/option routes. Price edits
  keep the governed listing-review contract.
- Remove: `DELETE /me/catalog-items/:id` with `expectedVersion`; referenced
  listings are archived and their accepted order-line snapshots still finish.
- Team: existing `/me/shop-team` contract. This API change has no UI screens;
  supplier app/web and client demand-call releases are companion work.

Apply `1795290000000_shop_availability` before API deployment. Its nullable
JSONB column is additive; old profile upserts omit it and preserve settings and
ping budgets, without new CHECK constraints. During rolling deployment, enable
the companion night/pause controls only after every API process runs this
version: older binaries remain schema-compatible but cannot enforce new gates.
## A3 extension

Guided document shops may offer A3 at their own snapshotted page prices. A3
Express uses artwork review, then shop acceptance, then client QR payment before
work starts. Standard Express retains checkout payment. See the exact calls in
[Supplier sign-up](SUPPLIER_SIGNUP_API.md#capability-aware-matching-and-a3-express).

## Per-page preview, orientation and Plans (CEB14BA0)

Apply forward migrations `1795788000000_express_print_pricing` and
`1795788001000_express_print_sources` before this API release. Existing orders,
legacy `colour:"bw"|"colour"` requests and their prices remain unchanged. New
clients opt into this contract with `printVersion:2`, `colourMode`, `orientation`
or `planType`; omitting the legacy `colour` also selects the new contract.

### Prepare the exact print result

Signed-in clients call `POST /express/preview` with one to twenty owned, ready
artwork uploads and their settings. This queues bounded asynchronous work on the
existing colour worker. It returns `202 {files:[{fileId,analysisKey,status}]}` while
pending; repeat the same POST to read the result without adding another job.
A failed job may be retried with top-level `retry:true` after 30 seconds. No
renderer runs inside the HTTP mutation transaction.
A wake-up runs pending jobs back to back, up to 50; a wake-up that arrives while
it runs continues the same drain, so a preparation queued while another file
converts runs next. Jobs left past the 50th wait for the next lifecycle tick
(every 30 seconds by default). Preparations run before upload-time source
analyses, at most three in a row: then the oldest waiting source analysis runs,
so a stream of previews cannot starve uploads. A poll that queues nothing, and
the file-aware printer read `POST /express/shops`, read one database snapshot
without waiting for the domain lock or running request-time upkeep; a poll that
must queue runs again as a mutation.
Preparation runs in two stages: Stage 1 measures the selected pages at their
exact print measurement resolution (300 DPI for document pages, full resolution
for images, and the 1200 px colour-analysis grid for oversized Plans, reusing
upload-time 1200 px rasters for Plans when warm) and records `status: "ready"`,
page colour measurements, and the reserved `outputFileId` so `POST /express/shops`
and `POST /me/(one-)order-flow/shops` price immediately without waiting on
zlib level-6 PDF encoding and upload. Stage 2 builds and uploads the immutable
300 DPI private `outputFileId` asynchronously after Stage 1, and transparently
materializes it on demand before drafts (`POST /express/drafts`), Ask price
(`POST /express/ask-price`), Knock (`POST /express/knocks`), Order-flow
requests, checkout, downloads, or page-image previews need the PDF bytes.
Plans previously refused at the document raster limit are requeued on the
next preview request after that cooldown.

```json
{
  "productType":"documents",
  "files":[{
    "fileId":"file_document",
    "printVersion":2,
    "paper":"a4",
    "colourMode":"choose",
    "colourPages":"2, 8-9",
    "orientation":"portrait",
    "layout":"fit_to_paper",
    "sides":"one",
    "copies":2,
    "acceptedWarnings":[]
  }]
}
```

Document paper is `a4 | short | long | a3`. `colourMode` is `auto` (default),
`all_bw`, or `choose`. Choose sends `colourPages`, a range in original one-based
page numbers; an empty string selects no colour pages. `pageRange` independently
selects the pages to print; every chosen colour page must belong to that range.
Copies multiply the selected-page subtotal exactly once. No duplex discount or
extra page multiplier is applied.

Every selected page is measured on the selected paper with the selected layout
and orientation, using the existing strong-colour saturation/lightness rules.
Zero strong colour is B&W; positive coverage up to the inclusive Light threshold
is Light; coverage above it is Full. `settings.expressLightColourMaxBps` defaults
to 2500 (25%) and accepts integer 0–10000. Only Super Admin may change it through
`PATCH /settings` with `expectedVersion` and a reason; the existing audit applies.
The threshold and colour-detection settings are frozen in each rendering request.
New settings never rewrite accepted evidence.
Carry the returned `analysisKey` as `files[].previewKey` on map/draft calls to
pin that prepared specification across later settings edits. The key is resolved
only under the owning original file and must match every normalized choice;
changing paper, orientation, layout or page selection requires a new preview.
Accept-first reroutes carry this key automatically.

Auto uses the measured tier. All B&W converts every selected page to grayscale.
Choose converts unselected colour pages to grayscale; selected pages use their
measured tier. A zero-strong-colour page is converted to grayscale even if its
original contains pale colours. Ready results include `pages` with original
`page`, `outputPage`, `strongColourBps` and `printColour`. Draft `printPreview` and
cart `expressPrint` additionally expose measured/applied tiers, `youSet` and counts
without shop page prices.

Documents and Plans accept `orientation` of `auto | portrait | landscape`.
Auto follows each source page independently. Layout is `fit_to_paper | actual_size_centered |
actual_size_original_position` (Fit to page, Centred, Top-left). Measurement and
production share the same placement calculation, including margins and clipping.
The ready `outputFileId` is a private PDF containing exactly the selected pages
with colour conversion and placement already applied. The client can use its
normal authorized download and preview endpoints; the PDF contains every output
page for the viewer. Originals remain separate.

Ready `POST /express/preview` results also add `pages[].preview` with
`{page,status,downloadUrlPath,retryPath}`. `pages[].page` is still the original
source page; `preview.page` is its one-based **output** position. For example,
source range `2,4` returns source page 4 with output page 2 and
`downloadUrlPath:"/files/<outputFileId>/preview-url?page=2"`. Resolve that path
with the Clerk session, then display the returned signed `url` as the image.
The prepared file's normal metadata and order `artworkPreviews` also carry a
`pages` array of these resolvers, so the shop can open every prepared page.

Images are generated on demand by the existing private preview pipeline from
the immutable prepared PDF. They include the applied grayscale/colour, paper,
orientation, margins and clipping; blue-paper Plans use the blue preview
backdrop without adding background ink to the print file. The existing
first-page path stays compatible. Each page is cached separately in private
storage (maximum 200 output pages, 1600 pixels on the long edge, 8 MiB per PNG,
64 MiB source, bounded converter time/memory). Retry and its 30-second cooldown
are per page; cached reads only refresh the signed URL. File authorization is
rechecked before generation/signing and after conversion. Per-page reads are
for the owning client, the assigned shop under the existing file-release and
line-scope rules, and Operations/Super Admin. Other clients, other shops and
riders cannot resolve these page paths. Deletion and open-case holds apply to
every cached page, including a conversion racing deletion. No extra migration
is required; page-cache metadata uses the existing file JSONB.

### Shop identity on client orders (18CA1296)

The owning client's Express order projection (detail and list, and mutations
returning that projection) adds
`shopName` and `logo` for an ordinary shop. `shopName` is the current supplier
profile's display name, or `null` if unset; it never falls back to a person's
name. `logo` is `null` or `{fileId,url,downloadUrl,downloadUrlExpiresAt}` (plus
the small-copy fields) using the existing catalogue media/signing contract. A signing outage leaves the
metadata stub so the client can show initials. Deleted/pending logos are omitted.
This lets a rating screen identify the shop on a phone that did not select it.
Home printers receive neither field, including when an order's home snapshot
outlives a profile change. Their existing acceptance-scoped first-name and
pickup-point rules are unchanged. Other parties and regular orders keep their
existing projections.

### Shop rates and exact map totals

Shop owners set `expressPricing` on the existing catalogue create/PATCH routes.
It is reviewed with the other sensitive listing prices, and pending revisions
never change client quotes. Prices are positive safe integer PHP minor units in
whole pesos (multiples of 100). Each configured document size has all three rates:

```json
{"expressPricing":{
  "a4":{"bw":200,"light":400,"full":600},
  "long":{"bw":300,"light":500,"full":700},
  "plans":{
    "whiteprint":{"20x30":{"bw":3000,"colour":5000}},
    "blue_ink":{"24x36":{"blue":4500}},
    "blue_paper":{"24x36":{"blue":5000}}
  }
}}
```

Until a shop configures document tiers, B&W uses its approved B&W catalogue
selection price and Full uses its approved colour selection price; Light defaults
to Full. Compatible fixed-colour variants under the same shop service may supply
those two prices. There is no substitution from platform rates or area guides.
A shop missing a required compatible rate is omitted from the priced map choices.
Legacy requests and existing order snapshots keep their previous pricing.

Use the same `files` array for preview, map and draft. Both `POST /express/shops`
and `GET /express/shops?lat=...&lng=...&files=<URL-encoded JSON array>` quote through
the same draft/pricing function used by checkout. GET also accepts
`productType=documents|plans` and `acceptFirst=true|false`; for delivery, lat/lng identify the destination.
POST continues to accept the labelled `dropoff`. `cheapest` sorts by the complete
client total. Pins use `price.totalMinor`, which equals `quote.totalMinor` and the
subsequent checkout total for unchanged inputs. Mixed page rates set
`price.perPageMixed:true`; its displayed per-page rate is the rounded-up average.
Never rebuild the total from that display rate. Legacy GET without files retains
its released response and cannot quote a cheapest total.

### Express prices from an Add products table

Server part 3 of Add products (gridgo-supplier#347). A shop's v2 table save
of Document printing or Plans (`docs/PRODUCT_TEMPLATES_API.md#express-from-the-table`)
writes that listing's `expressPricing` from the boxes it filled, so the table is
the one place the shop enters those prices. Only that listing is written.

- **Documents:** B&W, Light colour and Full colour write `bw`, `light` and
  `full` for the paper of their column. Each tier is stored only where its box
  is filled; a paper with no filled box has no row and is not offered (A3 only
  when filled). A prepared file needs a box for each tier its pages print in,
  and only those: a light-only file needs only the Light colour box, Full
  colour is needed only for full-colour pages and B&W only for black-and-white
  pages. Before the pages are prepared (no ready preview: the card's pending
  read, or a failed preparation that charges the whole file at one rate) a
  colour file needs the Full colour box and a black-and-white one the B&W box,
  because that whole-file rate is what it is charged; the card and the later
  quote use the same rule. The file-less location directory offers a paper
  where any of its tiers is filled. An empty box is never priced from another
  tier, the listing's options or the platform rates.
- **Plans:** each row writes its plan type and ink, each column every size of
  its pair: A2 and `20x30`, A1 and `24x36`, `30x40`, A0 and `36x42` (the sheet
  Davao shops call A0). Both sizes of a pair quote the same price.
  `36x42` is a new exact paper for Plans requests (see Plans below).
- **Ready time:** the table's Express ready time (15/30/60/120 minutes) is the
  listing's production time; an accept-first read counts it in the shop's
  hours after the accept-and-pay allowance and shows the resulting finish on
  the map and draft (see Accept-first ready time above). Plans Same day
  follows the rule below.
- **Review:** the prices go live when Operations approves the listing, as any
  `expressPricing` change does; until then the approved prices (or nothing, for
  a new listing) keep quoting. The ready time and `express` switch apply at
  once, but a table listing is on Express only while its approved version has
  price rows. A hidden or suspended listing, a service line that is not live, or
  an account hold keeps it off Express as for every listing.
- **A box no longer on the table:** when the service's current table no longer
  has a saved box's row or column (or the service is hidden or back to SOON),
  that box's Express rows are not offered, quoted or charged; the other boxes
  keep selling, and a table with no box left is off Express. The shop's own
  reads keep the box until the shop saves again. Contract:
  `docs/PRODUCT_TEMPLATES_API.md#prices-no-longer-on-the-table`.

#### Same day on Plans

Add products server part 4 (CEO Q3: ready before the shop closes today). A
Plans table saved with Same day has `readyByClose: true` and the two-hour
production time. Express offers it only when an order accepted now would be
ready by the shop's last closing today:

- **Margin.** The existing two-hour same-day finish, counted from now in the
  shop's own schedule (closures and same-day extension included) with its
  queue and capacity, must end at or before today's closing. This projection
  (`shopFinishProjector` with `ownHours`) skips GRIDGO's manual review calendar
  (`reviewTiming`, Monday to Saturday 08:00 to 17:00) and the client promise
  allowance (`dispatchReadyAt`). Other accept-first quotes use the elapsed
  accept-and-pay allowance and show the shop's finish (Accept-first ready
  time). Two hours is the Plans Same-day production time
  the shops already chose before this release, so the rule needs no new
  number; a shop that can still finish two hours of work before closing can
  promise closing time.
- **Shown and promised.** `readyAt` on the map and card, the draft's
  `shop.readyAt`, and the order's `readyBy`, `promiseBy` and
  `scheduling.readyBy` are the closing time; `scheduling.readyByClose` is
  `true`.
- **Not offered.** Too near closing, after closing or on a closed day the shop
  is not offered for that file: no card, and a draft or send answers
  `409 express_same_day_unavailable` (a draft for a shop already off the map
  answers `409 express_shop_unavailable`). The file-less directory uses the
  shop's other listings for its ready time when the Same-day one cannot make
  it, and drops the shop when none can. Night documents never take a Same-day
  listing.
- **Hours.** The shop's own schedule, closures and extension; a shop with no
  hours of its own uses the default 08:00 to 18:00, Monday to Saturday. A
  Sunday-open shop is offered on Sunday.
- **Delivery.** Offered by day exactly as pickup: the map, the file-aware card
  and the draft agree. Riders' hours bind only a night delivery, as for every
  daytime Express listing.

**A shop that also has an older Express listing (table first, decided 6 Dec
2026).** Each file is priced by exactly one listing, and every page charge of that file comes from that listing. The table listing prices a file when its approved table covers everything the file needs (its paper and every tier actually present in the print; for Plans its type, ink and size); otherwise the shop's older listing prices the whole file if it alone can; otherwise the shop is not offered for that file. An order with several files chooses per file, as for a shop's older listings before this release, so two files of one order may come from two listings of the same shop; that is by design. The older listing is never changed.

- A `catalogItemId` sent with a file is only a hint: the rule always applies
  over the shop's listings. Naming the older listing for a file the table
  prices gives the table; naming the table for a file it cannot fully price
  gives the older listing that can (same card, ready time and charge as the
  unnamed request). One function decides it (`expressListingForFile`), for the
  map card, the quote and the draft; checkout keeps the draft's listing.
- A mixed file with a tier the table leaves empty (e.g. a light page with Light
  colour empty) is priced whole by the older listing when it can price every
  page, so the card, the stored page charges and the total all come from that
  one listing. If no listing can price the whole file, the shop is not offered
  for it.
- No borrowing across a table: a table's rows are never lent to another
  listing's quote, and a table never borrows a tier from another listing. Older
  listings of one service may still lend each other B&W or colour rates as
  before this release.
- So a paper or tier the shop left empty in its table can still be offered at
  the older listing's price, until the shop hides that listing (or the app's
  Replace step exists).
- The map lists the table listing first in `catalogItemIds`. The file-less
  map's `readyAt` uses the table's ready time; each quoted card's `readyAt`,
  night-window check and `price` are those of the listing that does the work
  for that file, which checkout then charges. A shop with only older listings
  answers exactly as before.

**Ask price.** A shop whose table for a product is genuinely approved with
Express price rows (its approved version, also while a revision is under
review) is established for every Ask price key of that product, priced or
left empty, so it is never an Ask price pin for it. A table saved before this
release (approved, `express` false, no rows) is not established.

**The switch.** `addProducts.enabled` is a true off switch for all of this.
While it is off, no table can be saved and every Express route answers as
before this release: table listings take no part in Express pricing, listing
order, ready time or Ask price (even an approved table with Express rows saved
while the switch was on), clients get the older listing's approved price, and
a shop with only a table listing is off Express; `36x42` is refused with
`400 invalid_express_plan` on preview, map, draft and Ask price. A switched-off
table reads exactly as an earlier table (saved before this release) does: an
unavailable shop row or pin says `express_off`, and the owner's Ask price form
is never prefilled from it. One predicate,
`tableListingTakesPartInExpress(settings, item)` in
`src/add-products-express.js`, is the only way an Express read learns that a
table listing is an Express listing (its flag, rows and table branches go
through `expressFlag`, `expressPricingOf` and `expressTableListing`). Nothing is
rewritten in either direction: turned on again, the table listing returns
exactly as saved and approved.

### Plans

New Plans requests use `productType:"plans"`, `planType:"whiteprint"|"blue_ink"|
"blue_paper"`, and exact paper `20x30 | 24x36 | 30x40 | a2 | a1 | a0 | 36x42`
(`36x42` inches, only while `addProducts.enabled` is on, and priced only by
shops whose Add products table fills its A0 box; migration `1796570000000`
widens the price-row check, and print preparation covers a full 36x42 sheet).
The catalogue's `expressPricing` field does not take `36x42`.
Orientation defaults to Auto, and sides must be One. Whiteprint accepts
`colour:"bw"|"colour"`; Blue ink and Blue paper require `colour:"blue"` and convert
all marks to blue ink. Blue paper uses a blue viewer backdrop; unmarked areas in
the production PDF remain transparent so the printer adds no background ink.
Signed PNG previews already simulate the paper colour. A PDF viewer should use
the returned `paperColour` as its canvas backdrop, without adding that backdrop
to the production document. They use the
shop's explicit price for that exact type, dimensions and ink; A2/A1 are never
aliases for 20×30/24×36. Unconfigured types/sizes are unavailable rather than
receiving an invented price. Plan prices are fixed per printed page, not the
three document tiers. Home printers continue to offer documents only.

Listing Size options match A-sizes case-insensitively. Inch dimensions can be
written in either order with `x`, `×` or `by` between them, and with inch marks
or `in`, `inch` or `inches` after either number. Client requests and prices
still use the exact paper keys above.

### Bounds, fallback and production privacy

Preparation accepts PDF, PNG, JPEG and WebP, up to 64 MiB and 200 PDF pages.
PDF rasterization preserves at least 300 dpi at final placement. Documents have
a 10000-pixel long-side cap and a 100 MiB decoded-page limit. Large Plans render
in strips of up to 48 MiB across a canvas up to A0 at 300 dpi. Their colour
coverage is sampled from a separate 1200-pixel render. Dense whiteprint strips
can use high-quality JPEG compression at the same resolution. The complete
private PDF is capped at 64 MiB. Jobs run in a bounded worker thread, off the
HTTP event loop, with the existing single renderer lock, restricted subprocess
environment, per-command 25-second timeout, roughly 90-second overall budget
and temporary-file cleanup.
At most 32 immutable analysis/render variants are retained per upload.

Pending preparation returns `409 express_preview_pending` from draft/map quoting;
clients poll preview before choosing a shop. On render failure, unsupported input
or exhausted variant capacity, preview exposes an explicit original-file fallback.
If deferred production-PDF materialization fails permanently after measurement
already reported `ready` (for example, an encoded output exceeding 64 MiB),
non-quote writes return `409 express_preview_required` so the client re-polls
preview and displays the fallback notice before sending. Transient storage or
download errors during materialization leave the output pending for retry rather
than failing the analysis.

Document page measurements are reused, never repeated. When an artwork PDF of
up to 40 document-sized pages is accepted by `POST /files`, the API starts
Stage 1's page reads at once for the paper the apps choose first (the file's
own paper, else A4; Auto; fit to paper), from the bytes it already holds. The
numbers stay in the measuring worker's memory, keyed by the owner, the upload's
SHA-256 and size, the paper placement and the colour thresholds; nothing is
written to PostgreSQL or storage and no output file is reserved. A later
preview reads only pages not yet measured at that placement, so a first
preview, a changed colour mode, colour pages, page range, sides or copies, and
the same bytes uploaded again by the same account settle without reading a
page twice. A different paper, layout, orientation or threshold set is measured
afresh. `EXPRESS_MEASURE_PREWARM=0` switches the upload-time start off.

`POST /express/preview` answers as soon as the preparation settles. A request
that finds a preparation still running waits for it for up to 3 seconds
(`EXPRESS_PREVIEW_HOLD_MS`, `0` to switch off, at most 6000), outside any
database transaction or connection, and then answers `200` with the settled
files; when the wait runs out it answers `202` exactly as before. Apps keep
polling on `202` unchanged; no request or response field changed.
A draft can proceed using one whole-file colour mode: B&W for All B&W, colour for
Auto/Choose, or the selected plan ink. It retains the selected page range and
charges the shop's whole-file B&W/Full or plan rate for every selected page.
`printPreview[].renderStatus:"fallback"` and `fallback` identify the reason,
original-file use and applied colour mode. Orientation/layout/colour conversion
are not baked into fallback originals; show this limitation before the client
accepts `looksRight` and the settings-bound `expressConfirmation`.

A ready order gives the shop only its prepared production PDF. Its print settings
include `outputAlreadyApplied:true` and `productionPrint` (all output pages,
actual size, Auto orientation, colours as prepared). Do not apply the original
page range, fit or grayscale conversion a second time. The original upload and
original guidance are retained as immutable Operations evidence; supplier file
reads cannot follow that original reference. Existing job/privacy gates still
apply. Per-page shop prices remain private from clients.

The accepted render identity, file choice, page prices and fallback are immutable.
Later worker completion, threshold edits or shop price changes cannot silently
switch an accepted fallback to another file or change its total. Automatic
reroutes also retain the accepted whole-file fallback mode, even when a render
has since succeeded, while using the next shop’s own whole-file rate. A fresh draft
and preview confirmation are required to adopt a later successful render.

Legacy automatic reassignment cannot transfer a version-2 shop-priced mix to a
different shop at the first shop's rates: it requires a new shop choice/quote.
Accept-first automatic reroutes reconstruct from the staff-private
`sourceFileId` (or `fileId` on original-file fallback) and preserve `printVersion`,
`colourMode`, `colourPages`, `orientation`, `planType`, the frozen preview key, paper, layout and page range.
The shop-facing `fileId` is the prepared PDF and must not be used as a new source
with the original page range or layout reapplied.

## Accept-first Express: send, accept, then pay

Accept-first is the Express flow for issue reports DCF1099B and 1A336F51. The
client sends the request, the shop has **60 seconds by default** to accept, and
the client pays only after the shop accepts. Nobody reviews Express files by hand: uploads
pass the automatic checks at upload and checkout, and the order is released to
the shop at once.

### Opting in and compatibility

The flow is opt-in per request so released apps keep working. Send
`"acceptFirst": true` to `POST /express/shops` and `POST /express/drafts`.
Without it, the existing pay-at-checkout flow (and the A3/plans
pay-after-acceptance flow below) is unchanged. The draft also records the
client's list order and filters, so a refused request moves the same way:

```json
{ "acceptFirst": true, "supplierId": "shop_1", "location": { "lat": 7.06, "lng": 125.60 },
  "fulfillmentMode": "pickup", "sort": "nearest", "shopsOnly": false, "verifiedOnly": false,
  "files": [{ "fileId": "file_1", "copies": 1, "colour": "bw", "paper": "a4", "sides": "one",
    "layout": "fit_to_paper", "acceptedWarnings": [] }] }
```

`sort` is one of `nearest` (default), `nearby`, `all_davao`, `fastest`,
`ready_soonest`, `top_rated`, `fewest_jobs`, `lowest_price` or `cheapest`.
Unknown values return `400 invalid_express_sort`. Group orders keep their own
flow; `acceptFirst` with a group returns `409 express_accept_first_unavailable`.

The draft returns `paymentTiming: "after_acceptance"` and `acceptFirst: true`.
Checkout (`POST /me/carts/:id/checkout` with `looksRight` and
`expressConfirmation`) takes **no payment**. A body with `payment` returns
`409 express_payment_after_acceptance`. The order goes straight to
`supplier_assigned` with `fileCheck.status = "passed"` and `fileCheck.automatic = true`,
and the shop receives its offer. Checkout returns `409 express_payment_unavailable`
when no payment method could be offered after acceptance (for example, a total
over the instant QR limit outside review hours while cash is switched off).

When the current amount must wait for QR payment, accept-first Express quotes
include an optional UTC timestamp such as `"qrOpensAt":"2026-12-16T00:00:00.000Z"`.
Read it on `shops[].quote` and `shops[].price` for the file-aware printer map,
`quote` for drafts and cart quotes, and `cart.clientQuote` for a draft cart.
The same field appears at the top level of the 409 response for this reason.
Home printers above their order limit omit it because reopening does not
make that order eligible.
Quotes can carry it even when counter cash is available. In that case the client
can still send the order. Recheck each new quote and discard an earlier timestamp
when the field disappears. The daily Manila window includes opening and excludes
closing. Shop hours and GRIDGO's artwork calendar do not close QR payments.
These fields expose neither the threshold nor the configured hours.

### Price: shop price plus the GRIDGO fee

Accept-first prices each page at the shop's own listing price, for documents as
well as A3 and plans. The GRIDGO fee is the **higher of a minimum and a rate of
the printing**, and printing plus fee is **rounded up to the next PHP 0.50 by
default**. The shop keeps its full price: `supplierPlatformPayoutMinor` equals the printing
subtotal. Defaults are PHP 5 (`500`) and 20% (`2000` basis points):

| Printing | GRIDGO fee | Total |
|---|---|---|
| 12 pages x PHP 3 = PHP 36 | PHP 7.50 (20%) | PHP 43.50 |
| 1 page x PHP 1 = PHP 1 | PHP 5 (minimum) | PHP 6 |
| PHP 48 | PHP 10 | PHP 58 |
| PHP 25.01 | PHP 5.49 | PHP 30.50 |

The rule is snapshotted on the order as service fee schedule version 3
(`{version:3, rule:"express_minimum_or_rate", minimumMinor, rateBps,
roundTotalUpToMinor:50}`), computed with exact integer arithmetic. When
`expressCheckout.roundTotalUpTo50Centavos` is false, new schedules use
`roundTotalUpToMinor:1`: ceil to one centavo, with no PHP 0.50 increment.
For example, PHP 36.12 plus 20% totals PHP 43.35 instead of PHP 43.50.
Existing schedules retain their stored increment, including extras accepted
later. The database function `gridgo_service_fee` and the committed-order guard use the same rule.
Delivery is added after rounding, so a delivery total may end anywhere; pickup has
no minimum order. Non-Express orders keep the progressive brackets in
[Service fees](SERVICE_FEE_API.md); the Express rule never applies to them.

### Delivery minimum and additive map fields

`GET /express/shops` (including the released file-free GET) and
`POST /express/shops` return `expressDeliveryMinimumMinor`, default `5000`
(PHP 50). New Express delivery drafts require at least this **printing
subtotal**, before GRIDGO fees, delivery charges and discounts. Pickup has no
minimum. Documents, A3, plans and group drafts use the same check. A refused
draft/checkout returns `409 express_delivery_minimum_not_met`; switch to pickup
or increase the printing subtotal. No draft is saved on refusal.

File-aware lists keep below-minimum quotes visible, with `selectable: false`,
`deliveryMinimumMet: false` and
`unavailabilityReason: "express_delivery_minimum_not_met"`. Otherwise
`deliveryMinimumMet` is true. File-free lists cannot evaluate this flag.
Each new draft locks the setting in its line `expressPrint.deliveryMinimumMinor`;
checkout rechecks that printing principal against the locked rule. Existing
drafts without the snapshot stay valid. Sent attempts keep the rule in
`expressOrder.deliveryMinimumMinor`, including reroutes; settings changes do
not rewrite an existing request.

Shop cards add `averageAnswerSeconds` (rounded integer or `null`),
`answerTimeSampleCount` and `answerTimeWindowDays: 30`. These use accept-first
offers assigned in the last 30 days with a timestamped acceptance or decline.
Timeouts, unanswered offers, missing timing evidence, removed orders and review
data are excluded. The server uses the same canonical outcomes as performance.
The selected shop's figures are snapshotted when its attempt is sent and returned
on the owning client's waiting `expressOrder`, so a tracker refresh does not
depend on loading unrelated order history. Old attempts without timing evidence
return `null` and zero samples.

Both shop-list routes also return `awayShopCount`: selectable printers in zones
B/C after the caller's type/verification filters, before nearby-list expansion.
The end-of-round option uses the request-specific `reroute.searchAway.shopCount`
described below. A printer may be a shop or a home printer; closed, incapable or
below-minimum choices do not count.

These settings are edited by **Super Admin only**, using `PATCH /settings` with
the usual `expectedVersion` and non-empty `reason`:

```json
{ "expectedVersion": 1, "reason": "Update Express display rules",
  "expressDeliveryMinimumMinor": 5000,
  "paymentGatewayDisplayName": "Payment gateway" }
```

The minimum is non-negative safe-integer minor units (`0` disables it).
The gateway label is trimmed, non-empty plain text of 1–80 characters without
control characters. Bad values return `400 invalid_express_delivery_minimum`
or `400 invalid_payment_gateway_display_name`. Other roles cannot write either
setting. Changes use the existing atomic settings audit/version boundary.
`GET /settings` exposes both values and adds
`settings.paymentQr.gatewayDisplayName` for the QR screen's “Powered by” line,
default `"Payment gateway"`. This label does not configure a gateway or change
payment confirmation. Apply migration `1796019000000_express_display_gaps`
before deploying; it preserves configured values and existing orders.

The draft quote and the client's `expressOrder.money` show the breakdown:
`printingMinor`, `gridgoFeeMinor`, `gridgoFeeRule` (`minimumMinor`,
`rateBasisPoints`, `applied: "rate" | "minimum"`, `roundTotalUpToMinor`),
`printingLines[]` (`pages`, `copies`, `unitPriceMinor`, `amountMinor`),
`deliveryFeeMinor`, `discountMinor` and `totalMinor`. Payout stages and shop
money stay hidden from the client.

`unitPriceMinor` is for display only, and it can be null. Charge and total from
`amountMinor`, never from `unitPriceMinor` × `pages` × `copies`. On a trial quote
with `priceSource` it is the price of one page only when every page of the file
costs the same. It is null when pages have different rates, for example one at
PHP 5 and one at PHP 10.01. Show that file's pages, copies and `amountMinor`
without a price per page, and never work out an average. Quotes without
`priceSource` keep the value they already had.

How the rule meets other money:

- **Vouchers, the organization discount and member perks** reduce only the
  GRIDGO fee, after rounding, exactly as they reduce the bracket fee today. A
  voucher that covers the whole order still also covers printing and delivery. A
  discounted total may therefore not end on PHP 0.50. Discounts never reduce the
  shop's price.
- **Refunds** use the existing refund workflow and the order's own snapshot. A
  refused or unanswered request is cancelled before any payment, so there is
  nothing to refund. A voucher-covered attempt that already settled keeps the
  existing outcome (cancel, `refundRequired`, choose again).
- **Group orders** are unchanged and keep the bracket fee.
- **A3 and plans** sent with `acceptFirst` use this flow and this fee. Without
  it they keep the existing A3 extension below.

### Waiting for the shop (configured accept window)

`expressOrder` adds, for the owning client and staff:

- `acceptFlow: 2`
- `acceptWindowSeconds`: the offer's snapshotted `shopAcceptance.windowSeconds` (default `60`)
- `averageAnswerSeconds`, `answerTimeSampleCount`, `answerTimeWindowDays`
- `request`: `{ requestId, attempt, previousOrderId, nextOrderId, shopInRound, shopsPerRound: 3 }`
- `reroute`, `money`, `payment` and `pickupPoint`

`shopMoney.acceptanceSeconds` configures each new offer's real deadline and
`expressOrder.acceptWindowSeconds`; both come from the same offer snapshot.
Changing settings does not change an existing deadline. Client, shop owner,
manager and staff projections all carry the configured window, including order
and job list/detail responses. Older offers without a window snapshot retain
the 60-second fallback. The server checks deadlines every second.

Shop staff and managers also receive `expressOrder.acceptFlow: 2` so their
existing permitted extras actions can distinguish accept-first work. Legacy
pay-first projections do not gain an accept-first flag; money/privacy and shop
membership permissions are unchanged.

The shop answers with the existing `POST /orders/:id/express/accept` and
`/decline` routes. A decline or a missed window gives the shop **no warning**. It
only lowers the shop's accept rate. Accept-first refusals never create
production-penalty or performance warning events.

The client may cancel at any time before paying with
`POST /orders/:id/express/cancel` (`{}`). Nothing is charged, a reserved voucher
returns without forfeit, and a member perk returns on save. A voucher that cash at
pickup already used is forfeited when the client cancels
([vouchers](VOUCHERS_API.md#confirmation-expiry-and-cancellation)).

### Reroute in the client's sort order

Each shop attempt is its own order, because committed order lines and prices are
immutable. Attempts share `expressOrder.requestId`. A refused attempt is
cancelled without charge, with `reroute: { status: "moved", nextOrderId, consent }`.
Clients follow `request.nextOrderId` to the live attempt; a moved attempt's
`expressOrder.status` is `moved`. A refusing shop loses the job and its files at
once.

After a refusal the server finds the next shop that can print this exact request
now, in the client's sort order, within the original printer's zone or closer:

- **Same or lower printing plus fee, and no higher delivery fee**: sent
  automatically (`consent: "automatic"`). The new attempt shows
  `request.shopInRound` ("Shop 2 of 3").
- **Anything higher**: the request waits with `reroute.status = "price_check"`
  and `reroute.candidate`, which holds `supplierId`, `name`, `printerType`,
  `distanceMeters`, `readyAt`, `printingMinor`, `gridgoFeeMinor`,
  `deliveryFeeMinor`, `totalMinor` and `previousTotalMinor`. When signed approval
  proof is required, every move waits here so the client can sign.
- **Configured number of shops asked in the round (default three)**: `reroute.status = "exhausted"` with
  `searchAway: { available, deliveryFeeMinor, shopCount }`. `shopCount` counts
  currently eligible, untried printers beyond this request's nearby zone, using
  the same exact-file quotes and filters as rerouting (zero when none remain).
  This is a snapshot at the decision point; availability is checked again on tap.
  The response says nothing was
  charged.

`reroute.options` lists what the client can send to
`POST /orders/:id/express/reroute`:

| `action` | When | Body | Effect |
|---|---|---|---|
| `accept` | `price_check` | `expectedTotalMinor`, optional `approval` | Sends to the candidate. A different total returns `409 express_price_changed` and changes nothing. |
| `pick` | any wait | `supplierId`, `expectedTotalMinor`, optional `approval` | Sends to a shop from `POST /express/shops` and starts a new round. A shop that already refused returns `409 express_shop_already_asked`. |
| `search_away` | `exhausted` | — | Starts a new round beyond the nearby zone. The away delivery fee shown on the button is accepted by this tap. |
| `keep_trying` | `exhausted` | — | `status: "retrying"` for the request's configured Nearby minutes (default 5, `retryUntil`), checking nearby shops every 30 seconds. Then `exhausted` again, and the client is notified. |
| `cancel` | any wait | — | Same as `/express/cancel`. |

Unanswered `price_check` and `exhausted` waits close after **10 minutes**
(`reroute.expiresAt`) with `reroute.status = "expired"`. Nothing is charged.
Errors: `409 express_reroute_not_waiting`, `400 invalid_express_reroute`,
`400 express_expected_total_required`, `409 express_shop_unavailable`.

### Price discussion

An unpaid, accept-first Express offer supports one discussion and one price
card for its assigned shop. Each reroute uses a new attempt under the same
request ID. The offer clock must still be open when the shop starts discussing.
A discussion pauses that clock and gives both parties the same five-minute
deadline. The server owns both clocks. Clients display the timestamps in the
existing Express countdown components and refresh when they pass.

| Method and path | Caller | Request and result |
|---|---|---|
| `POST /orders/:id/express/price-discussion` | Assigned shop | `{}`. Starts the discussion, posts the opening line in the existing Express chat and sends the client a notification. |
| `POST /orders/:id/express/price-offer` | Assigned shop | `{ printingMinor, reason, note?, specialInstructionsRead? }`. A price above the price in force posts the card. A lower price applies at once ([Lowering the price](#lowering-the-price)). Read and acknowledge existing special instructions when required. |
| `POST /orders/:id/express/price-offer/respond` | Owning client | `{ offerId, decision: "agree" \| "disagree" }`. Agree accepts the order and opens Pay. Disagree starts the choice flow below. |
| `GET /orders/:id/express/price-discussion` | Owning client or assigned shop | `{ orderId, state, priceDiscussion }`. Returns `null` for an attempt without a discussion. The original shop can read the result here after its work and artwork access ends. |

Each successful write returns HTTP 200 with `{ orderId, state, expressOrder }`.
The relevant fields are also on the normal order read:

```json
{
  "acceptBy": null,
  "payBy": null,
  "priceDiscussion": {
    "status": "price_sent",
    "startedAt": "2026-12-03T00:00:15.000Z",
    "deadlineAt": "2026-12-03T00:05:15.000Z",
    "listedPrintingMinor": 3600,
    "product": { "type": "documents", "code": "documents", "unit": "page", "unitCount": 12, "requiresManualSelection": false },
    "offer": {
      "id": "<chat message UUID>",
      "source": "discussion",
      "product": { "type": "documents", "code": "documents", "unit": "page", "unitCount": 12, "requiresManualSelection": false },
      "sentAt": "2026-12-03T00:01:00.000Z",
      "reason": "heavy_ink_or_photos",
      "note": "Full-page photos",
      "oldPrice": { "printingMinor": 3600, "perUnitMinor": 300, "gridgoFeeMinor": 750 },
      "newPrice": { "printingMinor": 5001, "perUnitMinor": 417, "gridgoFeeMinor": 1049 },
      "extrasMinor": 0,
      "deliveryFeeMinor": 0,
      "totalMinor": 6050
    },
    "resolvedAt": null,
    "choiceDeadlineAt": null,
    "destination": null
  }
}
```

Before the discussion, `acceptBy` is the shop offer deadline and
`priceDiscussion` is omitted from the order. During the discussion,
`shopAcceptance.status` is `discussing` and `acceptBy` is null. The discussion
starts in `discussing` with `offer: null`, then moves to `price_sent` after the
card is posted. Final statuses are `agreed`, `lowered`, `disagreed`, `timed_out`,
`declined`, `cancelled` and, for Ask price only, `pending_review`.
Only `price_sent` before `deadlineAt` lets the
owning client respond. The shop can still use the existing Express decline
route during the discussion. A manual shop decline follows the existing
decline behavior. Agree, Disagree, a lower price and discussion timeout do not affect its
accept rate or missed-offer counts.

`printingMinor` is the new printing subtotal in integer PHP minor units. A
card must exceed `listedPrintingMinor`; a lower value follows
[Lowering the price](#lowering-the-price). Reasons are `heavy_ink_or_photos`,
`special_paper`, `file_needs_fixing` and `other`. The optional note is at most
100 characters and uses the existing chat contact masking.
`expressOrder.product` is available before the discussion. The same snapshot
appears on `priceDiscussion.product`, `offer.product`, and staff report rows.
`type` is the request's Express product family and `code` identifies the
display product. Current codes are `documents`, `a3`, and `plans`. If a
document request contains any A3 pages, it uses the A3 product code. Use
`product.unit` for the per-unit label and `product.unitCount` for the billable
quantity across the selected files and copies. Documents and A3 use `page`,
and Plans use `sheet`. `perUnitMinor` divides the printing subtotal by that
quantity, rounded half-up to a centavo. The data comes from the existing
Express print selection and pricing, with the unit and manual-selection flag
defined in the shared Express product settings. `gridgoFeeMinor` uses the
order's existing fee schedule and rounding. If the shop previously entered agreed
extras, it can see them as a separate `extrasMinor` amount. The fee base
includes them under the existing extras rule and they are held fixed during
the discussion. Listed colour tiers, individual print line prices and
fulfillment charges keep their original snapshots.

Agree moves directly to `awaiting_initial_payment` and opens the existing
five-minute Pay window at `payBy`. The client still chooses a payment method
through `/express/pay`. The order, payment allocation, invoice and shop
payout use the agreed price. The invoice includes
`priceAdjustment: { source, offerId, product, oldPrintingMinor, newPrintingMinor,
increaseMinor }` alongside the original line snapshots. Current payment
eligibility applies both when the shop sends the card and when the client
agrees. For example, an above-limit home-printer total is refused, and an
above-limit delivery may lose QR availability when manual review closes.
The API returns `409 express_price_unpayable` with a displayable `message`,
`paymentReasons` and, for a capped home printer, `maximumPayableTotalMinor`.
A refused send leaves the shop able to send its one card. A refused Agree
leaves the card open for Disagree or expiry. No payment is taken by the card.

#### Lowering the price

Lowering is behind the Super Admin switch `expressPriceLoweringEnabled`. It is
seeded `false` and returned by `GET /settings` to Operations and Super Admin.
A Super Admin changes it with `PATCH /settings`, using `expectedVersion` and a
reason, and the change is audited. With the switch off, the route behaves as
before lowering existed: every value takes the card path, so a value at or
below the listed price returns `400 express_price_must_increase`. Reads of
earlier `lowered` data, `priceChanges`, `price_lowered` chat lines and the
`pay/start` call are not affected by the switch.

Turn-on order:

1. Release the client app that calls `pay/start`, sends `expectedAmountMinor`
   and reads `lowered`, `priceChanges` and `price_lowered`. Confirm that old
   builds have been updated. Production cannot count client builds, so a QR
   receipt from an older build on a lowered order goes to Operations' receipt
   check (`lowered_price_unconfirmed`) rather than releasing the shop.
2. Release the shop app that sends a lower price from the existing card. The
   shop app must allow lowering in the Pay window and show that a lower price
   applies at once.
3. Release the dashboard that reads `result: "lowered"` rows and the order
   history.
4. Then turn the switch on.

Only the shop Owner may lower a price, because only the Owner sets prices. Shop
Staff and Managers get `403 shop_owner_required`. Their work-only projections
omit `priceChanges`, `priceDiscussion.priceChanges` and the chat
`priceChange`. This includes the shared chat thread projection
(`chat.priceDiscussion`), so no part of their chat response carries the price
history. The higher-price card keeps its existing access rules.

The shop lowers the price with the same `POST /orders/:id/express/price-offer`
and the same body. The server compares `printingMinor` with the printing price
in force: the listed price, or the latest applied change. It does not compare
with a pending card, which has not been applied and may never be. A value below
the price in force is a lower price. A value at or above it is a card, under the
rules above.

A lower price applies at once, with no Agree or Disagree:

- In an open discussion (`discussing`, or `price_sent` before `deadlineAt`), it
  is also the shop's acceptance at that price. The discussion closes with the
  new final status `lowered`. The order moves to `awaiting_initial_payment` and
  opens the normal five-minute Pay window at `payBy`. The shop accept gates
  apply: the file check, paused shops, home-printer status, and special
  instructions (`specialInstructionsRead`). A pending higher card is superseded
  and can no longer be agreed (`409 express_price_discussion_closed`). An Agree
  that commits before the lower price applies the card first. The lower price
  then applies against the agreed price.
- In the unpaid Pay window (`awaiting_initial_payment`, accepted, before
  `payBy`), it lowers the amount due and restarts the Pay window: `payBy`
  becomes the time of the lower price plus the full five-minute window, so the
  client has a fair chance to pay the new amount. `payment.options.payBy`
  follows it, the expiry sweep uses the new `payBy`, and a receipt after the old
  deadline but before the new one is accepted. Each lower price restarts it
  again. The `priceChanges` row and the `express.price_lowered` audit detail
  record `previousPayBy` and `payBy`, and the order timeline gets a "Pay window
  restarted" line. This includes an order the shop accepted directly and an
  order whose card was agreed. No discussion is needed. (A lower price in an
  open discussion, or an agreed higher card, is the acceptance itself and
  already opens a fresh window at that moment.)
- A shop can lower the price any number of times. A lower price never uses the
  one card. In the Pay window there is no discussion, so a price at or above
  the price in force is refused with `409 express_price_discussion_closed`.

`reason` is optional for a lower price. When it is present it must be one of
the card reasons. `note` follows the card rules. `printingMinor` must be at
least 1. A delivery order cannot go below its Express delivery minimum
(`409 express_delivery_minimum_not_met`). The new total must stay payable
(`409 express_price_unpayable`). It must also stay above zero
(`409 express_price_below_minimum`). A voucher or Friend Pass fee credit
reserved at checkout is not re-allocated. If the reserved credit would no
longer fit inside the new fee, the API returns `409 express_price_lower_voucher`
with the message "This order uses a voucher, so its price cannot be lowered."
The shop app can show that message as it is.

The new price uses the same repricing as an agreed card: the order's frozen
fee schedule (the higher of the minimum or the rate, with its total rounding),
organization discount, member perk, voucher and delivery fee. A lowered order
has exactly the money of the same order listed at that printing price. The
order totals, `payments.initial.amountMinor`, payment allocation, Pay options
(`payment.options.amountMinor`, so the QR amount), invoice, job and shop payout
all move together. Agreed extras stay separate and unchanged. The invoice
`priceAdjustment` uses `source: "shop_lowered"`. `oldPrintingMinor` is the
original listed price and `increaseMinor` is negative when the final price is
below it. The stored invoice keeps the original line snapshots. For an agreed
or lowered price, the invoice read splits the charged printing price over the
lines in proportion to their listed amounts. The remainder centavos go to the
largest remainders first. Line `unitPriceMinor`, `amountMinor`,
`clientUnitPriceMinor` and `clientAmountMinor` therefore add up to the invoice
total, including for released apps. Where supplier amounts are visible, the
listed values remain as `listedUnitPriceMinor` and `listedAmountMinor`.

A later paid file replacement keeps the same split. An untouched file is priced
at its share of the latest lowered printing price, never at its listed amount.
The replaced file is priced fresh.

If a raise was agreed on a build before price history existed, the first lower
price recovers it from the accepted card. It adds a `direction: "raised"`,
`recovered: true` row whose `oldTotalMinor` is null, so the listed baseline
stays the real listed price.

The price is locked in both directions once payment has started. Payment starts
when the client starts paying, not when the receipt arrives, because a bank or
wallet transfer can be made before the receipt is sent. Any of these refuses a
lower price with `409 express_price_payment_started`:

- `POST /orders/:id/express/pay/start` (owning client, body `{}`)
- a QR receipt, instant or in manual review
- cash at pickup
- a submitted, confirmed or rejected installment
- any other installment amount
- any payout stage activity

`pay/start` locks the current payable amount. Call it before showing the QR. It
is idempotent: a repeat call returns the same lock. It answers
`{ orderId, state, paymentStart: { at, amountMinor, expiresAt }, expressOrder }`,
and `expiresAt` is the existing `payBy`. When Operations rejects a checked
receipt and the Pay window reopens, the lock keeps its amount and its
`expiresAt` moves to the new `payBy`. The lock also appears on the order as
`expressOrder.payment.start`. It is refused with `409 express_payment_not_due`
outside the unpaid Pay window and with `409 express_payment_expired` after
`payBy`.

`POST /orders/:id/express/pay` accepts an optional `expectedAmountMinor`: the
amount the client showed and paid. A QR receipt whose expected amount differs
from the current payable amount is never settled silently and never releases
the shop to print. The order moves to `initial_payment_review`. The installment
keeps `expectedAmountMinor`, and `expressOrder.payment.review` records
`reason: "amount_mismatch"`, `expectedAmountMinor` and `payableAmountMinor` for
Operations to resolve by hand. The expected amount belongs to one receipt: a
later receipt replaces it, or removes it when it matches. Cash at pickup with a different expected amount
is refused with `409 express_price_changed`, because nothing has been paid yet.

A QR receipt that carries no `expectedAmountMinor` on an order whose price was
lowered (`expressOrder.priceChanges` holds a `lowered` row) is never released at
once either, whatever the instant limit or confirmation mode: an older client
may still show, and the client may have paid, the price from before the lower.
The order moves to `initial_payment_review` and `expressOrder.payment.review`
records `reason: "lowered_price_unconfirmed"`, `expectedAmountMinor: null` and
`payableAmountMinor`, so Operations checks the transfer against the payable
amount by hand through the usual receipt review. As for any checked receipt,
`receiptReviewRequired` is set, so a replacement receipt is checked too. A
receipt with `expectedAmountMinor`, and every order never lowered, behaves as
before.
A started payment is never thrown away silently. While the `pay/start` lock is
live and no receipt has arrived, an unpaid file replacement (preview and submit)
and a shop `POST /orders/:id/shop-cancel` are refused with
`409 express_payment_in_progress`. The client's own cancel stays allowed. The
Pay expiry sweep still closes the attempt at `payBy`.

A QR receipt that arrives for an order whose payment was started, after the
attempt stopped being payable, is not refused. This covers an expired Pay
window, a client cancel, or an attempt replaced by a new one. The API answers
`200` and records `expressOrder.lateReceipt` as
`{ at, reference, proofFileId, lockedAmountMinor, expectedAmountMinor, reason, status: "ops_review" }`,
where `reason` is `expired`, `cancelled` or `replaced`. A receipt replacing a
rejected instant receipt takes the same path, with reason `order_closed`, once
the order is no longer open for handover (anything but `payment_authorized`,
`production`, `supplier_self_qc`, `ready_for_dispatch` or `awaiting_collection`,
for example `completed`) or with `cancelled` on a cancelled order. Without a
`pay/start` lock, `lockedAmountMinor` is the installment amount. The installment is not
settled and the shop is never released. Operations and Super Admin get an
`express_late_payment_receipt` notification and an
`express.late_payment_receipt` audit row, and reconcile the transfer by hand.
`expressOrder.payment.lateReceipt` shows it. While it waits for Operations, the
same receipt again (same reference, case and surrounding spaces ignored, and
the same proof file) returns `200` with the kept receipt unchanged. Any other
receipt is refused with `409 express_late_receipt_pending` and is not recorded. Cash at pickup has nothing to reconcile and is still refused
with `409 express_payment_not_due`.

A client that sends neither `pay/start` nor `expectedAmountMinor` keeps the
earlier behaviour, except that its QR receipt on a lowered order is checked by
Operations (`lowered_price_unconfirmed`, above) instead of releasing the shop.
This is why the switch stays off until the new client is out.

Cash at pickup leaves the installment `not_submitted`. It still counts as
started, because the order leaves `awaiting_initial_payment` and the release is
recorded. Ask price orders, baskets, group orders and rider-cash orders cannot
be lowered (`409 express_price_lower_unavailable`). Ask price stays as it is.
All Express mutations run under the domain lock. The lower price and a payment
submission therefore cannot both commit against the same price. Whichever
commits first wins, and the other sees the result. The database independently
refuses a lower price unless all of these hold:

- the initial installment is unsubmitted
- every other installment amount is zero
- no payment has started
- the change has a concrete event time, equal to the `created_at` of its
  recorded `price_lowered` chat row, and that time is before `payBy`, or
  before the discussion deadline
- the delivery minimum holds
- the route exclusions hold

Each applied change is recorded on `expressOrder.priceChanges`, oldest first.
It is also on `priceDiscussion.priceChanges` while a discussion exists. The
client, shop and staff see the order and chat projections:

```json
{
  "id": "<chat message UUID>",
  "at": "2026-12-03T00:01:00.000Z",
  "direction": "lowered",
  "oldPrintingMinor": 3600,
  "newPrintingMinor": 2400,
  "perUnitMinor": 200,
  "gridgoFeeMinor": 500,
  "extrasMinor": 0,
  "oldTotalMinor": 4350,
  "newTotalMinor": 2900,
  "reason": null,
  "note": null,
  "changedBy": { "role": "supplier", "firstName": "Ana", "shop": "Example Print Shop" },
  "approvedBy": null
}
```

An agreed card adds a `direction: "raised"` row with
`approvedBy: { role: "client" }`. Operations and Super Admin also receive
`changedBy.userId` and `approvedBy.userId`. The history is append-only in the
database. A lower price posts the chat line `systemEvent: "price_lowered"`
("The shop lowered the price.") with `priceChange` set to the row above. Show
"Shop lowered the price" with `newTotalMinor`. The client, Operations and Super
Admin receive the `express_price_lowered` notification. Shop teammates refetch
on the `jobs` invalidate. The order timeline records the old and new printing
prices. The audit log records `express.price_lowered` with the actor, the stage
(`discussion` or `payment`) and the old and new printing and total. Each lower
price is also a `result: "lowered"` row in
`GET /ops/express/price-changes`, with `source: "shop_lowered"`,
`listedPrintingMinor` set to the price it replaced, and the chat target. A
discussion closed by a lower price is listed only through that row. Lowering
does not affect the shop's accept rate, as with Agree.

Regular (non-Express) orders have no price discussion yet. This change
does not add one.

#### No deal and map handoff

For documents, Disagree and discussion expiry set
`expressOrder.reroute.status: "discussion_choice"` and
`priceDiscussion.choiceDeadlineAt`. The deadline is one minute from
Disagree or from the discussion deadline when it expires. `reroute.expiresAt`
has the same value. Send either action to the existing
`POST /orders/:id/express/reroute`:

- `{ "action": "same_price" }` sends the request to the nearest eligible
  untried shop within the existing routing scope, at the original price or
  lower. It uses one slot in the request's existing round and opens a fresh
  shop offer window. Follow the returned `orderId` or the old attempt's
  `request.nextOrderId`.
- `{ "action": "find_shop" }` opens the request's map.
- At the deadline the server attempts `same_price` automatically. It opens
  the map if a payable replacement is unavailable, the round is full, or a
  new attempt requires approval proof. Products with
  `requiresManualSelection: true`, including Plans and A3, go directly to the
  map after Disagree or expiry. These decisions never charge the client.

The map sets `reroute.status: "discussion_map"` with the existing ten-minute
manual-pick window and the request's `excludedSupplierIds`. Get file-aware
shop cards with `GET /orders/:id/express/reroute/shops`, which returns
`{ orderId, shops }` and excludes every shop already asked on this request.
Post `{ action: "pick", supplierId, expectedTotalMinor, approval? }` to
`/express/reroute` to send to an eligible map shop using the existing manual
selection flow. The map cannot reselect an excluded shop. `/express/cancel`
remains available before payment. The old shop can read its prior chat and
the discussion outcome, with `priceDiscussion.destination` set to
`another_shop` or `map` when the destination is known.

#### Chat, notifications, and staff read

The same [Express chat](ORDER_CLIENT_SHOP_CHAT_API.md#express-order-chat-and-shared-shop-inbox)
carries `systemEvent: "price_discussion_started"` and `systemEvent: "price_offer"`.
The card message adds `priceOffer` with the offer shape above. The message ID
is the offer ID. The chat projection includes `priceDiscussion` with the
current status and timers. The ordinary `accepted` system event records the
client's agreement after a successful Agree.

Use the existing `/notifications/stream`. The client receives
`express_price_discussion_started` and `express_price_offer_sent` to open the
order chat, `express_price_timed_out` on expiry, and `express_price_find_shop`
for the map fallback. The shop receives `express_price_agreed`,
`express_price_disagreed`, `express_price_timed_out`, and
`express_price_rerouted` once a no-deal attempt goes to another shop. A client
cancellation during the discussion sends `express_price_cancelled` to the
shop. A manual shop decline during the discussion sends
`express_price_declined` to the client. Ordinary Express accept, payment and
reroute notifications still apply. Open or refresh the chat using the order ID
in the notification. Parties also refetch on their existing `orders` or
`jobs` invalidates. The Operations and Super Admin inboxes receive the
discussion events, and both roles can refresh the staff list on `chat`
invalidates. Device notification data uses the existing shared allowlist.

`GET /ops/express/price-changes?limit=50&offset=0` is read-only for Operations and
Super Admin. It follows the [review-data report rules](REVIEW_DATA_API.md)
and returns `{ priceChanges, nextOffset }`, newest result first,
with `at`, `orderId`, `orderNumber`, `supplierId`, `shopName`, `source`,
`product`, `listedPrintingMinor`, `newPrintingMinor`, `reason`, `note`, `result`, and
`chat: { path, messageId }`. Results are `agreed`, `disagreed`, `timed_out`,
`lowered` and, for Ask price, `declined` or `pending_review`.
A discussion that times out before the shop sends a card returns null for
the new price, reason and note. Its chat target points to the opening line.
The list records terminal results even after the attempt moves. The audit log
records the start, offer, decision and destination with the appropriate actor.

#### Price discussion errors

- `401 unauthorized`, `403 forbidden`, `403 supplier_not_approved`,
  `404 order_not_found` use the normal access rules.
- `400 invalid_request`, `400 invalid_express_price_offer`,
  `400 express_price_must_increase`, `400 invalid_money`,
  `400 invalid_express_price_response`, and `400 invalid_express_price_page`
  cover request validation.
- `409 express_price_discussion_unavailable`, `409 express_price_discussion_used`
  and `409 shop_acceptance_expired` refuse a start outside its eligible offer.
- `409 express_price_discussion_closed`, `409 express_price_discussion_expired`,
  `409 express_price_discussion_active`, `409 express_price_offer_used`,
  and `409 express_price_offer_not_current` cover conflicting actions, stale
  cards and late requests. Use the Express routes to decline or respond.
- `409 express_price_lower_unavailable`, `409 express_price_below_minimum`,
  `409 express_price_lower_voucher`, `409 express_delivery_minimum_not_met`
  and `409 express_payment_expired` refuse a lower price outside its rules.
  `403 shop_owner_required` refuses a lower price from shop Staff or Managers.
- `409 express_payment_in_progress` refuses an unpaid file replacement or a
  shop cancel while a started payment awaits its receipt.
- `400 invalid_express_payment_amount` and `409 express_price_changed` cover
  `expectedAmountMinor` on Pay.
- `409 express_price_unpayable`, `409 express_price_payment_started`,
  `409 express_extra_discount_requote_required`, and existing artwork,
  instruction, shop and refund holds protect the payment boundary.
- `409 express_price_choice_expired` means the server owns the next move.
  Refresh the order. The existing reroute errors still apply to map picks.

### Ask price (B5D1C667, EFF9504F)

Ask price is an accept-first Express offer for a shop without a live rate for
the requested product. Its prepared artwork, offer alert, chat, reroute and
payment use the usual Express order. Read the product and its unit from
`product` on the shop pin, order, pricing form and price card. Use the existing
waiting countdown for `acceptBy` and chat countdown for
`priceDiscussion.deadlineAt`. The server controls both deadlines.

| Method and path | Caller | Contract |
|---|---|---|
| `GET /express/shops?acceptFirst=true&lat=…&lng=…` | Client | Includes Ask price pins alongside the existing pins. Pass `productType` and, for a paper-specific product, `paper`. |
| `POST /express/shops` | Client | Send the existing file-aware map request with `acceptFirst: true` for the exact print selection. The file-aware GET has the same opt-in. |
| `POST /express/ask-price` | Client | Send the usual Express draft fields (`supplierId`, `productType`, `files`, `location`, `fulfillmentMode`, `dropoff` when delivering, and sort/filters), plus `acceptFirst: true` and `looksRight: true`. Upload and prepare the files in the usual preview first. Include the normal optional pickup handover and required approval or consent fields. Returns HTTP 201 with `{ order }`. |
| `GET /orders/:id/express/ask-price` | Assigned shop Owner | Returns `{ orderId, acceptBy, product, priceGroups, printSettings }` while prices are due. |
| `POST /orders/:id/express/ask-price` | Assigned shop Owner | Saves the requested fields. Send `{ pricesMinor, specialInstructionsRead? }`. Returns `{ orderId, state, expressOrder, listingStatus, listings }`. |
| `POST /orders/:id/express/ask-price/not-now` | Assigned shop Owner | Send `{}`. Returns `{ orderId, state, expressOrder }` and immediately resolves the attempt. |
| `GET /me/express-settings` | Shop Owner | `askPrice.noPricesYet` controls the Documents banner. `askPrice.products` exposes billing units and live-price flags for each product. |
| `GET /ops/shops/map-visibility` | Operations or Super Admin | Each shop has `noPricesYet` and `expressPricing: [{ product, noPricesYet }]`. Query `product=<product.code>` to choose the product for the row flag, and `noPricesYet=true` or `false` to filter on it. The default flag is Documents. The existing Test Operations scope applies. |

An Ask price pin has `askPrice: true`, `expressAvailable: false` and
`selectable: false` for the ordinary instant-price action. Use `askPrice` to
show **Ask this shop**. The pin has the public shop name, location, open state
and distance, with no `quote` or catalogue item IDs. A shop must be approved,
visible to Clients, open for the selected fulfillment mode, and eligible for
an Express offer, and staff must not have stopped the shop. The stop is
shop-level, deliberately conservative: while a shop holds a staff stop that
staff have not cleared, or any of its service lines is `suspended`, it gets no
Ask price pin, send or answer, whatever the product, category, listings or
line moves. Its live lines keep working in the priced flow and regular
matching; only the first-use shortcut is withheld. A staff stop is the durable
record (`supplier_service_stops`, one row per shop) that any staff suspension
of one of its lines writes in the same transaction: an Operations or Super
Admin line suspension, an account suspension, or a legacy verification
suspension or rejection. A held stop keeps its first time, actor and reason.
The shop deleting, resubmitting, withdrawing or moving a line does not remove
it; those shop routes also record the stop first for a suspended line when
none is held, which catches a suspension an older server wrote without a
record. Staff making one of the shop's lines live again (verify, approval
publish) or reinstating its lines (approval restore) clears the stop; a later
staff suspension starts a new one. Shops stopped before the record existed are
backfilled; see [Deployment](DEPLOYMENT.md). A `draft`, `pending_verification`
or `withdrawn` line is the shop's own and never a stop. A refused shop is not a
pin, a send to it returns `409 express_ask_price_unavailable`, and its answer
to an ask that is already open returns `409 express_shop_unavailable` and
creates no service line or listing, whether automatic publication is on or
off. A shop with no lines and no stop stays eligible, because its
first answer creates its Express-only line. A shop uses the priced flow when its live listings cover
every requested file. Different listings can cover different files. Ask price
is all or nothing: a shop is an Ask price pin for a request only when none of
its files is quoted by one of the shop's approved public listings and none of
its products (Documents A4/Short/Long, A3, or one Plans type, size and ink) has
an established Ask price listing at the shop, in any review state (approved, a
revision waiting for review or sent back, Express off). An ever-approved Add
products table of the product (Document printing or Plans) establishes all of
that product's keys, including papers and sizes it left empty. A mixed request, partly
priced at the shop, has no Ask price pin there and its send is refused; the
client sends the unpriced part on its own. The map groups the files under the
request's product type, as the send does. Review-data clients and shops match only each
other. The send rechecks eligibility under the domain lock. A stale pin returns `409 express_ask_price_unavailable`;
refresh the map. The client may retry the same send with the same
`Idempotency-Key`.

An Ask price order has `expressOrder.askPrice: true`, `acceptBy` exactly one
minute from send, and `priceDiscussion.status: "awaiting_prices"`.
The usual new Express job notice carries the countdown and unit. The shop
uses the price form instead of ordinary Accept. The order is unpaid and its
client total is null before Agree. The delivery fare can be shown separately.
The invoice opens after Agree. The initial send requires the same owning-file
readiness, artwork and approval checks as Express checkout. Pay, vouchers
and shop extras have no entry point on the unpriced send.

Render each `priceGroups` entry with its `key`, `product`, optional
`paper`, `planType` and `ink`, and `fields: [{ key, label, unit }]`.
`valuesMinor` contains matching recorded catalogue and onboarding prices,
or null for an empty input. Conflicting recorded prices leave the field
empty. `unitCounts` counts the selected units including copies for each
field. Sum each field’s units times the entered unit rate for the shop’s
live job earnings preview. The server calculates the committed subtotal
from the immutable print settings and ignores client totals.

For example, a Documents form submits
`{ "pricesMinor": { "documents": { "bwMinor": 400, "colourMinor": 700 } } }`.
The two rates apply to A4, Short and Long. A3 has its own two per-page rates
and its own listing.
For a black-and-white whiteprint in 20×30, Plans submits
`{ "pricesMinor": { "whiteprint:20x30:bw": { "sheetMinor": 3500 } } }`.
Plans only asks for the chosen type, size and ink, and multiple selections
have separate groups. Render the returned keys and units so the screen also
supports additional product definitions. The write accepts exactly the
returned fields and positive safe-integer minor amounts in whole pesos,
consistent with Express catalogue rates.

A successful save creates or updates a product listing with Express on and
returns its `id`, `version` and `reviewStatus`. The initial send creates no
catalogue listing. An answer only ever creates a product's listing or updates
the shop's own earlier answer that was never approved (only the asked papers,
or the asked type, size and ink, change); that update stays in staff review
whatever `expressAskPriceAutoLive` says. It never writes to an established
listing: those prices change only in the shop's Catalogue through listing
review. The answer replays the send's eligibility decision, both legs, on
the selection the send checked (kept with the request). If since the send one
of the shop's approved public listings has come to quote a file, or an
established listing appeared for one of the request's products (a race, a
private Catalogue edit or a staff approval), the answer writes nothing, sends
no card and returns `listingStatus: "unchanged"` with no listings. An ask
sent before the server kept that selection cannot be replayed and expires the
same way. The resulting rates are for Express; existing general
catalogue prices and colour tiers stay intact. For a shop without a matching
service line, the saved listing has an Express-only service parent.
Document offers, quotes and checkout use the shop's declared paper, colour
and duplex capabilities, including for listings with an Express-only
parent. These listings are editable in the shop's Catalogue.

- `listingStatus: "live"` commits the listing and the standard chat
  `price_offer` in the same transaction. `priceDiscussion.status` becomes
  `price_sent`. `offer.source` is `"ask_price"`,
  `offer.oldPrice` and `offer.reason` are null. The shop clock ends and the
  five-minute price-card clock starts at save. The client uses the unchanged
  Agree/Disagree endpoint. Agree commits the price and opens the five-minute
  Pay window. The invoice records the new principal as an Ask price
  adjustment to the unpriced line snapshots.
- `listingStatus: "pending_review"` submits the listing to the normal
  Operations/Super Admin catalogue queue. The shop answered, but the price
  still needs staff approval. Both `priceDiscussion.status` and the staff
  price-change `result` are `pending_review`, with `offer: null`. This ends
  the attempt and releases the client immediately into the no-deal flow.
  The client and staff receive `express_price_pending_review`. The shop
  receives a review notification and no missed-job notice. Later approval
  publishes the listing for new requests without reopening this attempt.
- `listingStatus: "unchanged"` means nothing was written or queued and no
  price card was sent. The shop gets no missed-job notice; the client is
  released into the no-deal flow with “The shop can’t send a price yet”.
- `Not now` sets `priceDiscussion.status` to `declined`. If the shop's minute
  expires before it answers, the status is `timed_out`. Both have
  `offer: null` and use the same no-deal flow. The
  shop Owner receives `express_ask_price_missed` with the message “You missed
  a job. Set your prices so students can order from you.” A late save returns
  `409 shop_acceptance_expired` or `409 express_ask_price_closed` after the
  timeout commits.
- Products requiring manual selection, such as Plans and A3, open the map
  immediately. Other products enter `discussion_choice` with
  `samePriceAvailable: false`. An Ask price request has no agreed ceiling,
  so choosing `same_price` or reaching the choice deadline opens the map.
  `find_shop` and `cancel` continue to work. In the map, use the normal priced
  pick payload for a quoted shop or
  `{ "action": "pick", "supplierId": "…", "askPrice": true }` for another
  Ask price pin. The existing tried-shop exclusion and request ID apply.
  Ordinary price-discussion clients can add `acceptFirst=true` to the
  reroute-map GET to receive Ask price pins.

All expected validation errors retain the standard `{ error }` response.
`invalid_express_ask_price` and `invalid_express_ask_prices` cover invalid
initial or pricing requests. The usual artwork, instruction, refund, shop
setting and payment-availability checks still apply. An ineligible price,
including one below the locked delivery minimum, leaves the live-mode
offer open for correction within the original minute. Staff price-change
rows label these attempts `source: "ask_price"` and show the product and
unit. An attempt before a card has no new price or card message ID.

#### Ask price rollout controls

`GET /settings` returns `expressAskPriceVisible` and
`expressAskPriceAutoLive`. A Super Admin can patch them with
`expectedVersion` and a reason. Both default to false.

- With `expressAskPriceVisible: false`, real clients cannot see or send
  Ask price to real shops. Review-data clients can still ask review-data
  shops.
- With `expressAskPriceAutoLive: false`, all saves use catalogue review.
  With it on, only a first answer (a new listing) can publish immediately.
  With it on, review-data saves can publish immediately. Real saves can
  publish immediately only while real-client visibility is also on. The
  server reads both switches again at save, so an in-flight request can
  finish gracefully through review after rollout is disabled.

Keep both switches off on release. An isolated production acceptance run
can use review-data accounts with real-client visibility off and
temporarily enable automatic publication to prove the price-card path.

### Paying after acceptance (5 minutes)

On acceptance the order moves to `awaiting_initial_payment` with
`expressOrder.payBy` five minutes later. `expressOrder.payment.options` holds
the choices, computed at acceptance:

```json
{ "amountMinor": 4350, "payBy": "…", "defaultMethod": "cash_at_pickup",
  "methods": [
    { "method": "cash_at_pickup", "available": true, "reason": null },
    { "method": "qr_ph", "available": true, "reason": null, "confirmation": "manual",
      "shopStartsOnReceipt": true, "reviewMinutes": null, "instantMaxMinor": 30000,
      "reviewHours": { "opens": "08:00", "closes": "17:00", "timeZone": "Asia/Manila" } } ] }
```

Marked review orders, including rerouted attempts, offer simulated QR payment.
Counter cash is unavailable with reason `review_data_money_forbidden`. The same
order mark blocks cash selection and collection if an older payment window offered cash.

The client pays with `POST /orders/:id/express/pay`:

- `{ "method": "cash_at_pickup" }`. Offered, and then the default, only where
  cash payments are switched on: the platform `cash.enabled` switch **and** the
  shop's counter-cash policy. It also needs pickup, an individual client, a total
  under the cash limit, and a shop that is not a home printer. Otherwise the reason
  is one of `cash_disabled`, `shop_cash_disabled`, `cash_pickup_only`,
  `cash_individual_only`, `cash_limit_exceeded`, `home_printer_qr_only` or
  `voucher_qr_only`, and QR is the only choice. Choosing cash lets the shop start at
  once (`paymentRelease.kind = "cash_at_pickup"`, state `payment_authorized`) and
  uses a reserved voucher. The voucher is used once per order: the handover, or the
  payment to a replacement shop, does not use it again.
  - `voucher_qr_only`: the voucher pays part of the shop's own price
    (`voucherSupplierMinor` above 0). The client's cash would not cover that price and
    GRIDGO cannot pay the shop the rest. Vouchers that reduce only the GRIDGO fee keep
    cash. A Pay window saved earlier is shown and enforced the same way. An order that
    already chose cash cannot be handed over: pickup returns
    `409 express_voucher_cash_unavailable` before any cash or PIN step. Such an order
    carries `expressOrder.voucherCashBlocked`
    ([Voucher cash blocked](#voucher-cash-blocked)), and nobody is asked for cash. In
    `payment_authorized` staff may cancel the order. Once it is in `production`,
    `supplier_self_qc` or `ready_for_dispatch`, Operations starts a recovery with
    `POST /orders/:id/shop-recovery/start` `{"cause":"gridgo","reason":"…"}`, which is not
    recorded against the shop, and the client closes the order with
    `shop-recovery/refund`. Only the client can do that last step; until then the order
    stays open and the voucher stays used. The voucher then returns if it has not expired.
- `{ "method": "qr_ph", "reference": "…", "proofFileId": "…" }`. The GRIDGO QR
  receipt, uploaded as a `payment_proof` file. With confirmation `manual`:
  - A total **at or under PHP 300** releases the shop when the receipt is sent
    (`paymentRelease.kind = "receipt_under_limit"`). Operations still confirms or
    rejects it later.
  - **Over PHP 300**, the order waits in `initial_payment_review` with
    `paymentReview.dueAt`, 3 minutes later. Operations confirms with the existing
    payment route. A missed due time sends Operations an overdue notice and keeps
    the shop's slot. Outside 08:00–17:00 Manila, QR over the limit is not offered
    (`reason: "manual_review_closed"`).

The legacy installment submit route returns `409 express_pay_route_required` for
accept-first orders. Errors: `409 express_payment_not_due`,
`409 express_payment_expired`, `409 express_cash_unavailable`,
`409 express_qr_unavailable`, `400 payment_reference_required`,
`400 invalid_express_payment_method`. If no payment is chosen by `payBy`, the
attempt is cancelled and nothing is charged.

A receipt proves one payment: a proof file attached to another order returns
`409 payment_proof_already_used`, and a QR reference already used on another
order returns `409 payment_reference_already_used`.

If Operations rejects a receipt that already released the shop, work continues,
`paymentRelease.receiptRejected` is set, and handover waits. The installment is
emptied to `not_submitted` with its `rejectedAt` and `rejectionReason`, as for any
order. While the work is still open for handover, the client sends a new
receipt to `/express/pay`: QR only, with no Pay window, and again after each
rejection, one receipt pending at a time. The match needs the stored rejection
time on both the installment and `receiptRejected`; after the order closes the
receipt goes to Operations as a late receipt (below). The shop
is told "New payment receipt", not "Start printing" again. Handover still waits
until Operations confirms that new receipt, which clears `receiptRejected`.

A cash-at-pickup choice is valid only for the shop that accepted it. If that shop
is replaced before the cash is paid, the choice and its `paymentRelease` are
cleared; the client chooses again when the new shop accepts, and a QR receipt
over the limit waits for Operations like any other.

If Operations rejects a receipt over the limit, the shop was never released. The
order returns to `awaiting_initial_payment`, `paymentReview` is cleared, and a
fresh five-minute `payBy` starts at the rejection. The shop is told to hold the
slot until then and the client's rejection notice names the same time. The
client pays again through `/express/pay`. A receipt that went to review once
records `expressOrder.receiptReviewRequired`, so every replacement is checked by
hand too, whatever the instant limit or confirmation setting is when it is sent,
and cash at pickup is refused (`409 express_cash_unavailable`). A receipt that was
already in review before `receiptReviewRequired` existed gets the marker when
it is rejected. The reopened window's `payment.options` match what Pay takes:
`payBy` is the new deadline, cash is `available: false` with reason
`receipt_review_required`, `defaultMethod` is `qr_ph`, and the QR choice says
`shopStartsOnReceipt: false` with its `reviewMinutes`. If nothing is
sent by `payBy`, the attempt is cancelled as above. Only accept-first orders get
the fresh window; a legacy after-acceptance Express order (A3, Plans) keeps its
original `payBy`.

An accept-first **delivery** moves to `ready_for_dispatch` or any rider state
only once the payment is confirmed (`409 payment_required`). A receipt under the
limit lets the shop print; it does not send a rider.

**Pickup.** The shop's existing PIN step (`POST /orders/:id/express/pickup`
with `code`) completes the handover. For cash at pickup it also needs
`"cashReceived": true` (else `409 express_cash_confirmation_required`). The cash
is then confirmed (`confirmationSource: "counter_cash"`), and the shop's counter
debt for GRIDGO's share (the fee) is recorded once, as in
[Shop money](SHOP_MONEY_API.md). A receipt released under the limit may be handed
over at the counter while Operations still reviews it. GRIDGO accepts that risk
up to the limit, as the reports ask; a rejected receipt blocks handover.

### Super Admin settings

`PATCH /settings` takes `expressCheckout` (Super Admin only; partial patches keep
omitted values). Operations and Super Admin read the effective values from
`GET /settings`; other roles never receive them.

| Field | Default | Meaning |
|---|---|---|
| `feeMinimumMinor` | `500` | GRIDGO fee minimum |
| `feeRateBps` | `2000` | GRIDGO fee rate of printing (0–10000) |
| `roundTotalUpTo50Centavos` | `true` | Boolean; false ceils new fee totals to one centavo instead of PHP 0.50 |
| `shopsPerRound` | `3` | Whole number of shops to try before asking the client (1–20) |
| `keepTryingNearbyMinutes` | `5` | Whole minutes of Nearby retry (1–60) |
| `paymentConfirmation` | `manual` | `manual` or `gateway`. `gateway` returns `409 payment_gateway_not_configured` until a payment gateway is connected. |
| `manualQrInstantMaxMinor` | `30000` | QR at or under this releases the shop on the receipt; also the home-printer order cap |
| `manualQrReviewMinutes` | `3` | Review time for larger QR payments (1–60) |
| `manualQrReviewOpens` / `manualQrReviewCloses` | `08:00` / `17:00` | Manila review hours; QR over the limit is hidden outside them |

All settings writes require `expectedVersion` and a nonempty `reason`. Stale
versions return `409 settings_version_conflict`; missing reasons return
`400 settings_reason_required`. Invalid values return
`400 invalid_express_checkout_settings`. The existing
`settings.operational_update` audit/change log records actor, time, reason and
previous/current values. Partial patches keep omitted values.

New sends snapshot the fee on their order and the routing controls as
`expressOrder.routing.shopsPerRound` / `keepTryingNearbyMinutes`. All subsequent
attempts and rounds in that request preserve those routing controls; old requests
without them keep 3 shops / 5 minutes. Responses use the request snapshot for
`request.shopsPerRound`. A settings save does not rewrite orders, active timers,
prices or retry deadlines. The review threshold is separately configured through
`shopLeaderboard.minimumReviewsForStars` (default 5; integer 1–10000), documented
in [Shop leaderboards](SHOP_LEADERBOARDS_API.md).

Apply migration `1796034000000_express_configurable_rules` before this release.
It adds the four defaults without overwriting configured keys, validates their
stored types/ranges, and extends the SQL Express fee/extras guards to accept
increments 50 and 1. It rewrites no order or operational record. Omitted settings
retain today's behavior on fresh installs and old deployments.

### Home printers

Home printers take QR only (`home_printer_qr_only`) and, while QR is confirmed
by hand, orders whose total is at most `manualQrInstantMaxMinor`. A larger draft
returns `409 home_printer_order_limit`, and `POST /express/shops` leaves that
home printer out. The private pickup point is in
[Home printers](HOME_PRINTERS_API.md#pickup-point).

New home order snapshots keep the printer's first name privately. Accept-first
responses add `expressOrder.homePrinterFirstName` only for the owning client,
after this printer accepts, during the active job (pickup or delivery). It is
hidden before acceptance, after pickup/completion or cancellation, and from
other client, supplier and rider projections. Older snapshots without a first
name return `null` during the eligible window. This does not reveal a surname,
street or home pin. History keeps the barangay-only rule. Reroute candidates
are masked by their own supplier: ordinary shops keep their own name and exact
distance; home candidates keep barangay-only names and 500 m rounded distance.

### Accept rate

Supplier Performance adds `expressAcceptance`:
`{ windowDays: 30, offered, accepted, declined, timedOut, rate }`. It covers
accept-first offers whose window started in the last 30 days. Declines and missed
windows count against it. Offers the client withdrew, and offers still open, are
left out. There is no warning.


## Shop rating summaries

[Shop ratings](SHOP_RATINGS_API.md) defines structured review tags, private
comment display and `GET /shops/:supplierId/ratings` for clients choosing a shop.
Home printers use the same five-review threshold and summary without addresses.

## Weekly settlement, missed jobs and demand alerts

The additive owner Money/Jobs contract, production release controls, immutable
scheduled-payout boundary, receipt confirmation, missed-offer pause and daily
printer-demand budget are in [Weekly shop settlement](SHOP_WEEKLY_SETTLEMENT_API.md).

## File replacement (EFF9504F)

The API supports unpaid re-send, paid replacements that keep the original
charge, and verified QR top-ups for higher totals.
The Super Admin settings `expressFileReplacementEnabled`,
`expressFileReplacementScopedReadsEnabled`, and
`expressFileReplacementAcknowledgementRequired` default to `false`. Change them
through the existing versioned `PATCH /settings`. Authenticated apps read them
from `GET /settings`.

Deploy the scoped read routes to every API replica and release the companion
apps before enabling `expressFileReplacementScopedReadsEnabled`. This switches
the shop order views to guarded artwork paths, caps new direct shop links for
Express artwork at ten seconds, and sets
`expressFileReplacementDirectUrlsDrainUntil` 15 minutes ahead. Keep
`expressFileReplacementEnabled` off until that timestamp and until the
previously issued long-lived links have expired. Their configured TTL was at
most 15 minutes. Enabling replacement before scoped reads returns
`409 express_file_replacement_scoped_reads_required`. Enabling during the
drain returns `409 express_file_replacement_direct_urls_draining` with
`drainUntil`. Enable acknowledgement enforcement only after the client apps
send the new field. Disabling replacement prevents new requests. Open payment
windows, shop decisions, and refunds can still resolve. Applied replacements
remain effective.

### Acknowledge before paying

The owning client may include `"fileReplacementAcknowledged": true` in
`POST /orders/:id/express/pay`, alongside the existing payment fields. A
successful pay or top-up opening records the server timestamp once.
Acknowledgement is required before paying when both rollout settings are true. In that case,
omission without a recorded acknowledgement returns
`409 express_file_replacement_acknowledgement_required`. Released clients can
continue to omit the field with the default settings.

### Preview and send

Use the normal Express artwork upload and Prepare preview. On a single-client,
single-shop Express order, choose a line ID from `order.productionItems`.
Both owning-client routes take the line and file:

```json
{
  "lineItemId": "line_…",
  "file": {
    "fileId": "file_…", "copies": 1, "colour": "bw", "paper": "a4",
    "sides": "one", "layout": "fit_to_paper", "acceptedWarnings": [],
    "pageRange": "1-2"
  }
}
```

`file` uses the same fields as one file in `POST /express/drafts`, including
the prepared result fields when using print version 2. The replacement must
use a different, ready, client-owned upload that passes the artwork checks.
Product family, assigned shop, fulfillment and existing print notes come from
the order. An unpaid re-send may include the standard checkout `approval`
object when required by the platform approval policy. Preview and send use the current price for the new size/type at
that shop in the product's billing unit. A new size within the family may
change the product code and its manual selection policy.

- `POST /orders/:id/express/file-replacement/preview` returns
  `{preview: {orderId,lineItemId,mode,quoteStatus,product,oldUnitCount,newUnitCount,canSend}}`.
  Mode is `resend` or `paid_reaccept`. For `paid_reaccept`, it also returns
  `paidTotalMinor`, `quotedTotalMinor`, `differenceMinor` and
  `requiresPayment: true` for a positive difference. Payment unavailable
  returns `canSend: false` and `error`. If the shop has no price, the quote
  instead has `quoteStatus: "no_shop_price"`, both counts, and `canSend: false`.
  On a [Paper and prices](PAPER_PRICES_API.md) trial order this also applies
  when another effective file fails the current shop's paper checks.
  Preview and send check the whole proposed job before offering a top-up
  or resend. Untouched lines retain their agreed payment basis.
  An unpriced Ask price re-send returns `quoteStatus: "awaiting_shop"`
  with the order, line and original count. The shop prices it in the existing
  Ask price flow. Preview writes no order state and reserves no price. Send
  validates and prices again.
- `POST /orders/:id/express/file-replacement` requires an `Idempotency-Key`
  (at most 200 characters). Exact retries of a recorded send return the current
  result for that request. A different request under the same key returns
  `409 idempotency_key_conflict`. Success is
  `200 {orderId,state,expressOrder,previousOrderId?}`.
  When shown a higher total send `expectedTotalMinor` equal to
  `preview.quotedTotalMinor`. Send `confirmNoShopPrice: true` when the client
  chooses to continue to Disagree after an unpriced quote. The send reprices
  under the order lock. A mismatched expected amount or a newly priced
  `confirmNoShopPrice` request returns `409 express_file_replacement_quote_changed`.
- **Before the first payment is submitted.** For a re-send to the same shop,
  follow the returned new `orderId`.
  For a small [design preview order](BIG_ORDERS_API.md#design-preview-r11),
  preview and send count all selected pages or sheets times copies against
  the saved limit. Reaching it returns `409 big_order_request_required`
  before the current attempt is withdrawn, including Ask price and
  unpriced replacements. A smaller successor saves the new count. Moving
  an unchanged job, paid replacements and online-only orders keep their terms.
  The superseded order points to the successor in `expressOrder.request.nextOrderId`.
  The same shop receives a fresh one-minute offer and uses the existing accept
  or price discussion routes. This also applies during the original open Pay
  window after the shop accepts. If it declines or times out, the unpaid request
  uses the price discussion's Disagree choices. Products with
  `requiresManualSelection: true` go directly to the map.
  Shop owners, managers and staff see `expressOrder.fileReplacementResend: true`
  on that successor offer and `false` on every other accept-first Express
  order, including a successor at another shop after a paid replacement
  refund. Use it to show the current-file preview and the unpaid re-send
  outcome; it carries no money, proof or client contact.
- When the client confirms `no_shop_price` during the initial Pay window, the
  same `orderId` returns to `supplier_assigned`. The shop acceptance is
  withdrawn, `expressOrder.payBy` and `expressOrder.payment.options` become
  null, and the initial installment stays `not_submitted`. Follow
  `expressOrder.reroute`. Plans open `discussion_map` directly. Standard
  Documents offer `discussion_choice` while the round has another slot.
  Choose `find_shop` to open the map. Load `GET /orders/:id/express/reroute/shops`
  and send `pick` with the selected shop and quoted total to
  `POST /orders/:id/express/reroute`. Follow the returned successor order
  for the proposed file. Its Pay window opens when the new shop accepts.
  On review orders the successor's initial installment stays simulated.
- **After payment, before Printing.** For a same or lower quote, the order
  retains its paid total, fee, allocations, and shop earnings. The shop receives
  a one-minute replacement offer with no additional payment. Original invoice
  totals and billed lines stay intact. The owning client and authorized staff
  see accepted production amendments in `invoice.expressFileReplacements`,
  including old and new counts and the product unit. A higher quote opens the
  payment window below and sends the offer on verified payment.
- Each sent offer or confirmed no-price decision uses one of two slots for
  the request. Previewing, cancelling an unsubmitted top-up, or letting it
  expire uses no slot. Printing permanently locks replacement.

When there is an acknowledgement or replacement history, client and shop order
reads expose `expressOrder.fileReplacement` with `changesLeft`, `locked`,
`pending` and `latest`. The owner and staff also get `acknowledgedAt`.
`pending` includes `id`, `lineItemId`, `answerBy`, `product`, both unit
counts and `printSettings`. The shop's existing print and artwork projections
show the pending replacement during the review window. The client sees the
current production file in regular order fields and the proposed file under
`pending`. Shop owners and Operations also see `shopEarningsMinor` and
`previousShopEarningsMinor` on the pending offer. Shop staff keep their
work-only view.

### Pay the difference

An eligible higher quote opens a five-minute payment window. Read
`expressOrder.fileReplacement.payment` on the opening response or order.

- If `payment.simulated === true`, skip the platform QR. Upload a sample
  receipt and submit a sample reference. Test Operations can reject the proof
  for resubmission or confirm the exact difference. Confirmation sets
  `confirmationSource: "review_data"` and starts the shop clock. The order
  snapshot and invoice show the simulated difference. No money moves.
- For a live payment, use the platform QR from `GET /settings` and upload
  the transfer receipt.

The payment contains `id` (replacement), `changeId`, `status`, `amountMinor`,
`payBy`, `version`, `confirmedAt`, and `paymentOptions`. The options use the
same QR policy and shape as initial Express payment. Shop release always
requires verification. The cash option is omitted. The home printer cap
still applies to the resulting full order total.

1. Upload a new `payment_proof` and use the regular supplement route
   `POST /orders/:id/change-requests/:changeId/payment` with
   `{expectedVersion, reference, proofFileId}`. Send before `payBy`. The
   response contains `changeRequest`; its version advances. Use
   `GET /orders/:id/change-requests/:changeId` to refresh. Both this write
   and the staff writes take the usual supplement `Idempotency-Key`.
2. Operations verifies the live transfer or the sample proof and calls the same endpoint
   with `/confirm` appended and `{expectedVersion, amountMinor, reason}`.
   `amountMinor` must equal the difference exactly. The transfer reference
   and proof must be unique across collections. `/reject` takes
   `{expectedVersion, reason}` and returns to the same window while time
   remains. An already submitted receipt can be verified after `payBy`.
3. Confirmation records the verified difference and starts the one-minute shop
   clock in the same transaction. The shop can then review the proposed file.
   Production waits for the shop to accept it.

Shop owners, managers, and staff see `expressOrder.fileReplacement.workHold`
on the order and job list while the client’s top-up is outstanding. Its only
fields are `reason: "awaiting_client_top_up"` and `deadlineAt`. The deadline is
the ISO timestamp for submitting a receipt, or null while Operations checks a
submitted receipt. Keep Print and Ready unavailable while the hold is present,
including after the displayed deadline, until a fresh read shows the outcome.
Shop print settings, production items, and artwork reads are empty during the
hold. The shop cannot download either file through this order. The hold omits
the amount, proof, and proposed file. Confirmation replaces the hold with the
usual `fileReplacement.pending` shop offer.

Opening the window, submitting or rejecting a receipt, cancellation, expiry,
and confirmation each send identifier-only `orders` and `jobs` invalidations
to every active member of the assigned shop. A stream receives them only in
supplier context with that shop selected and while the membership is still
active. Removed members, including a removed primary shop account, receive
none. Refetch the order or job list on that event.

The client can close an unsubmitted window with
`POST /orders/:id/express/file-replacement/cancel-payment` and `{id}`.
Expiry at `payBy` closes an unsubmitted window automatically. Both clear the
hold and restore the shop's access to the current production file. A submitted
proof must receive an Operations decision before the window can close.

The original invoice and payment allocation remain the records of the
initial collection. `invoice.expressReplacementPayments` lists verified
top-ups and `invoice.totalIncludingSupplementsMinor` includes them.
Operations also sees the supplier-principal and signed fee adjustments per
top-up. The principal difference pays at the existing final supplier payout
stage. The platform ledger collects the signed fee difference. Delivery and
existing voucher funding stay fixed. A lower or equal quote after a
top-up keeps the entire amount already collected.

For pickup examples below the frozen rule is the higher of ₱5 or 20%,
rounded with the printing subtotal up to the next ₱0.50. These examples
have no discounts or delivery charge.

| Product and quote | Printing | Fee | Total | Additional payment | Shop earnings after acceptance |
|---|---:|---:|---:|---:|---:|
| Documents, 12 pages at ₱3 paid | ₱36.00 | ₱7.50 | ₱43.50 | — | ₱36.00 |
| Documents, quote for 2 pages | ₱6.00 | ₱5.00 | ₱11.00 | ₱0 | ₱36.00 |
| Documents, quote for 12 pages | ₱36.00 | ₱7.50 | ₱43.50 | ₱0 | ₱36.00 |
| Plans, 12 sheets at ₱3 paid | ₱36.00 | ₱7.50 | ₱43.50 | — | ₱36.00 |
| Plans, quote for 2 sheets | ₱6.00 | ₱5.00 | ₱11.00 | ₱0 | ₱36.00 |
| Plans, quote for 12 sheets | ₱36.00 | ₱7.50 | ₱43.50 | ₱0 | ₱36.00 |
| Plans, quote for 24 sheets | ₱72.00 | ₱14.50 | ₱86.50 | ₱43.00 | ₱72.00 |
| Documents, 11 pages at ₱0.55 paid | ₱6.05 | ₱5.45 | ₱11.50 | — | ₱6.05 |
| Documents, quote for 12 pages at ₱0.55 | ₱6.60 | ₱5.40 | ₱12.00 | ₱0.50 | ₱6.60 |

The last row books **+₱0.55** supplier principal and **−₱0.05** fee.
A refusal after the Plans top-up owes ₱86.50. An unpriced Plans replacement
with only the original collection owes ₱43.50.

### Shop response and refusal

Assigned shop accounts with work access use
`POST /orders/:id/express/file-replacement/respond` with
`{"id":"exreplace_…","decision":"accept"}` or `"decision":"decline"`.
The production transitions return `409 express_file_replacement_pending`
during the response window. Accept binds the new production file on the same
order. The server records Decline or expiry in `fileReplacement.latest`.
An unpaid refusal or confirmed missing price opens the existing Disagree
choices. A paid refusal or confirmed missing price withdraws the shop
assignment for work, revokes its artwork access, and creates a full
pre-production cancellation refund request. The client and Operations see
`fileReplacement.refund: {id, status, amountMinor}` with status `owed`.
Reroute and shop-map routes return
`409 express_file_replacement_refund_pending` until settlement and transfer
evidence are recorded.

Use the existing refund workflow for the request ID. The client supplies a
receiving QR. Operations reviews collection, verifies the destination,
approves the exact amount, reserves the transfer, and records evidence of
payment. Without a verified destination or a confirmed transfer, the amount
stays owed and visible to Operations. The full refund returns unused delivery
and every verified cash component, including earlier replacement top-ups,
with zero shop or rider obligation. The original checkout stays available as
history and any promotion remedy follows the existing refund rules.

On a marked review order, a paid refusal (including timeout or a confirmed
missing price) cancels the attempt and records a simulated refund on the order.
The client and staff see `fileReplacement.refund` with `simulated: true`,
`status: "owed"`, the replacement `id`, and the sum of the simulated initial
payment and confirmed top-ups in `amountMinor`. Operations, including Test
Operations, or Super Admin calls
`POST /orders/:id/express/file-replacement/reconcile` with that
`{id, amountMinor}`. An exact match marks it `paid`, audits the decision,
and opens the same reroute choices. Repeating it is idempotent. A mismatched
ID or amount on a review order returns
`409 express_file_replacement_reconciliation_mismatch`. This flow needs no
destination QR and creates no refund request, settlement, transfer or payout.
Every successor in the review request requires the client to still be marked, including after later shop refusals or timeouts.

Once reconciled, use the Disagree actions on the same request. The proposed
file and any earlier accepted replacements follow into the new unpaid order.
Products marked `requiresManualSelection` go straight to the map. The new
order has its own price and payment window.

### Shop artwork reads

When scoped reads are enabled, shop order views expose
`expressOrder.artworkReads: [{fileId,downloadPath,previewPath}]` for current
print files. The shop app should use these paths with its Clerk session and
selected shop context. Both are GET routes:

- `/orders/:orderId/express/artwork/:fileId/download` serves the current
  production file, including the prepared output for print version 2.
- `/orders/:orderId/express/artwork/:fileId/preview?page=N` serves preview
  page N, defaulting to page 1.

Both respond with `307` and a private, non-cacheable redirect to MinIO.
Each request rechecks the assigned shop's work authorization and the current
file. An inactive assignment or superseded file returns `403 forbidden`.
Printing locks file replacement. The assigned shop can still use the same
paths for its current file during production. The old order-scoped path
stops working as soon as the replacement commits. A MinIO URL minted before
that commit can still be used for the remainder of its at-most-ten-second
lifetime once the rollout drain is complete. The legacy shop preview resolver
and manual preview retry use that same signature limit. Copies already downloaded stay on the
receiving device. Refusal after a new paid offer withdraws both files from
that shop. Clients, Operations, Super Admin, and a shop
with an independent order for the same file retain their respective access.

Other errors include `404 express_file_replacement_disabled`,
`404 express_file_replacement_line_not_found`,
`409 express_file_replacement_limit`, `409 express_file_replacement_locked`,
`409 express_file_replacement_new_file_required`,
`409 express_file_replacement_no_shop_price`,
`409 express_file_replacement_not_available`, and
`409 express_file_replacement_not_pending`. If QR cannot be offered, the
send returns `409 express_file_replacement_payment_unavailable` and the
original order continues. Cash due, unconfirmed initial payments, group
orders, and basket orders do not enter the paid flow.

### Dashboard

`GET /ops/express/file-replacements?limit=50&offset=0` is read-only and
requires Operations or Super Admin. It returns
`{fileReplacements:[{id,orderId,orderNumber,lineItemId,at,product,oldUnitCount,
newUnitCount,differencePaidMinor,shopAnswer,answeredAt,answerBy}],nextOffset}`.
Rows are newest first and `limit` is 1–100. Unpaid re-sends link to the
successor and derive the first shop answer from that attempt. `at` is the
send time (confirmation time for a top-up) or the confirmed no-price decision
time. `differencePaidMinor` records the verified top-up even after a refund.
Unsubmitted and cancelled payment attempts are absent from the shop log.
The list uses
the standard staff review-data scope. Entries carry no file IDs or payment
proofs. The send and each paid decision also write a durable audit entry and
inbox notifications.


### Rollback

Turn `expressFileReplacementEnabled` and
`expressFileReplacementAcknowledgementRequired` off before an application
rollback. Keep the API version serving existing replacements in place while
open top-up windows, shop offers, and refunds resolve. Disable scoped reads only after companion app
compatibility has been checked. Re-enabling scoped reads starts a new legacy
URL drain.

An API version that predates the production-file overlay cannot safely serve
orders with accepted replacements or enforce their old-file access decisions.
Use a corrective API release that preserves those reads, or have Operations
reconcile those orders and access before pinning an older image.

Migrations `1796286000000_express_file_replacement`,
`1796286100000_express_replacement_sweep_read`,
`1796286200000_express_replacement_topups`, and
`1796286300000_express_replacement_refund_events` are forward-only.
An application rollback leaves them applied. Any corrective migration must
preserve signed collections, system-opened refund records, file references,
and audit history.

## Paper and prices preview

Enrolled clients can opt into the [Paper and prices checks](PAPER_PRICES_API.md) for discovery through checkout. The server stores the choice on the Express order and uses it again on reroutes, replacements, Knock and acceptance. Released requests keep the existing selection and Ask price rules.

For preview requests using the older Plans file shape (paper, colour and
sides only), the server matches whiteprint and charges the approved matrix
rate for that exact size and ink. It never substitutes the listing base or
a paired size. The file still follows the original-file production path.

When Operations verifies a preview replacement difference, the server
records the verified amount and checks all effective files again before
inviting the shop. If any file no longer qualifies, the replacement
ends with `no_shop_price` and enters `replacement_refund_pending`. The
refund covers the verified difference too. Replaying the confirmation
cannot collect it twice. The normal reconciliation and reroute rules apply.

## Market prices preview

[Paper and prices](PAPER_PRICES_API.md#gridgo-market-prices-supplier-460) governs trial Express document rates, source tags and map highlights. Regular pricing and stored orders are unchanged.
