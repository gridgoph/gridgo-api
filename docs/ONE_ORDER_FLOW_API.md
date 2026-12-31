# One order flow

**Integration contract for the upcoming release.** [Files, Preview, Printer,
Pay](https://github.com/gridgoph/gridgo-client/issues/661) takes precedence
over the [earlier flow](https://github.com/gridgoph/gridgo-client/issues/540).
[Service previews and rush](https://github.com/gridgoph/gridgo-client/issues/660)
supply the service controls and size check. The new routes are opt-in.
Keep the switch off until the full API and companion apps are ready.

## Release and conventions

- New `oneOrderFlow` in [release switches](../src/release-switches.js).
  Read `GET /settings` → `settings.oneOrderFlow.enabled` on every app.
  Missing or false means use the installed flow. Super Admin changes it with
  `PATCH /settings` using `expectedVersion`, `reason` and
  `oneOrderFlow: {enabled: true}`. Malformed values give
  `400 invalid_one_order_flow_settings`. Default off in every environment.
- The **new** client prefix is `/me/one-order-flow`. Shop owners use
  `/supplier/one-order-flow`. Paths below are relative to those prefixes
  unless written in full. Off returns `404 not_found` on the new routes.
  Drain open requests before rollback. Existing orders stay on their own
  payment and handover routes. No change to `newOrderFlow`, the installed
  [category routes](ORDER_FLOW_API.md), Express drafts, carts or order states.
  Keep request lists, writes and expiry processing scoped to their own flow.
- Use Clerk with the appropriate membership. Responses are private and
  uncached. Apply approved catalogue, shop visibility and `review_data`
  isolation **before** calendar aggregation, map projection or recommendation.
  Recheck the same boundaries on direct reads, replies, file access and Pay.
  Test orders use simulated QR only. Never mix test and real recipients.
- Days are `YYYY-MM-DD` in Asia/Manila. Instants are ISO UTC. All money is
  safe integer PHP centavos. Only the server quotes. A price before Pay
  includes the applicable service fee and discounts and excludes fulfillment.

## Files and Preview

Reuse [artwork uploads](STORAGE_API.md) and the existing category service
shape. Client `GET /services?categoryCode=…` returns `{services,requests}`.
Use the returned `serviceId`, control keys, option IDs, formats, quantity
step and minima. Only open services with a priced, approved combination
can be ordered. Documents and Plans keep the measured preview in both modes.
A dated document follows regular fees, file review and payout stages.

Use `GET /services?q=foam%20board` for cross-category search. Add
`categoryCode` to limit it. Approved per-unit and area listings for banners,
signage and marketing can appear alongside Add products services. For
example, `listing_tarpaulin_ft` uses feet and `listing_marketing_piece`
uses a fixed product choice. Treat IDs as opaque and pass the selected
`box` and any other controls back in `specs`. Omit unselected controls with
`optional:true`. On `ap_shirts`, optional top-level `sizeCounts` maps S, M,
L and XL to nonnegative integer piece counts totaling `quantity`.

Use this job at the top level of calendar, map and send requests.

```json
{
  "serviceId": "ap_flyers",
  "fileIds": ["file_1"],
  "artworkLinks": [],
  "specs": {"box": "a6.one_side"},
  "quantity": 200,
  "specialInstructions": "Fold after printing."
}
```

Use pieces for packs and copies for per-page work. Send all required controls.
At least one owned, ready, checked artwork file is required. Page counts,
formats, printable tiers and whole packs come from server checks. Calendar
and map can return `202 {"previewPending":true}` while measured previews
prepare. Retry the same read. Never estimate missing pages. Recheck artwork
and [links](ORDER_MATCH_API.md#artwork-design-links) at send and checkout.

### Size and finishing additions

Upload and `GET /files/:fileId` already report detected thousandths of a
millimetre from PDF page boxes or image pixels with declared density
([inspection](../src/artwork-inspection.js)). New `detected.printSize` on
artwork is `{widthInches,heightInches,widthFeet,heightFeet}` or null. Divide
`widthMilli` and `heightMilli` by 25,400 or 304,800 respectively. Keep the
original measurements for comparisons. Missing density, unreadable dimensions
or mixed page sizes yield no single physical size. Never assume a DPI.

For sized work include `measurement: {width:6000,height:8000}` for 6 × 8
feet when the service returns `measureUnit:"ft"`. Use thousandths of that
unit as in [pricing](../src/pricing.js). On mismatch offer the file size or
keep the chosen size. Requote a changed measurement. For Keep include the
affected IDs in `sizeOverrideFileIds`. A new file or size needs a fresh
choice. Show enlargement or distortion as applicable. The shop receives
the selected size, override and masked `specialInstructions` (300 characters
maximum) on the job and order line. After file release, read
`productionItems[].measurement` (`widthMilli`, `heightMilli`, `unit`),
`sizeOverrideFileIds`, `sizeCounts` and selected `options` as applicable.
The override IDs and garment counts are withheld from riders. Existing
artwork warnings still apply.

Use approved [listing option groups](SUPPLIER_CATALOG_API.md) for finishes.
Shop owners use `POST /me/catalog-items/:id/option-groups` and
`POST /me/catalog-option-groups/:groupId/options` with the existing
`priceModifierMinor` per listing unit. The new service controls map common
choice IDs in `specs` to each listing's own options. A missing choice excludes
that listing. Use the full quote after selection. Never add marked-up
component prices or accept a price from the app.

On non-Express Add products listings create a separate group with
`kind:"addon"`, e.g. `name:"Fold"` and
`options:[{label:"Half fold",priceModifierMinor:500}]`. Use the listing's
`expectedVersion` on writes. The grid stays protected. Changes must pass
catalogue review. The service maps normalized group and option labels to
opaque IDs. A negotiated unit price replaces the applicable base rate for
that order only. Selected finishes and flat rush surcharges still apply.

| Service | Controls when offered |
| --- | --- |
| Tarpaulin | Dimensions, eyelets, rope, hem or frame, material |
| Flyers and brochures | Paper size, stock, sides, fold, quantity tiers |
| Apparel | Garment, method, print areas, counts by size summing to quantity |
| Stickers | Shape, size, material and cut |
| Business cards | Size, stock, sides and finish |
| Signage | Material, size, thickness, mounting and installation |
| Marketing | Board type, size, thickness, print method and extras |

Find Sintra, foam board and PVC board under Marketing. A control never
creates a shop capability or a default extra charge.

## Calendar

Client `POST /calendar` takes the job plus optional `from` (Manila day,
default today) and `days` (1–120, default 120). Optionally pass the picked
`date` (Manila day) and `verifiedOnly:true` to narrow the finishing estimates.
These two fields leave the calendar days and earliest dates unchanged.
Here is a two-day query with an optional finish.

```json
{
  "today": "2026-12-15",
  "earliestDay": "2026-12-17",
  "earliestSecuredDay": "2026-12-18",
  "expressAvailable": false,
  "finishingPrices": [{"controlKey":"option_fold","optionId":"half","fromMinor":1450}],
  "days": [
    {"day":"2026-12-17","status":"rush","reason":null,"readyBy":"2026-12-17T06:00:00.000Z","priceMinor":92000},
    {"day":"2026-12-18","status":"secured","reason":null,"readyBy":"2026-12-18T02:00:00.000Z","priceMinor":87000}
  ]
}
```

Join each `finishingPrices` entry to an optional service control by `controlKey`
and its choice by `optionId`. An empty array means there are no optional choices.
Show `fromMinor:1450` as “From +₱14.50” for the whole job. Zero is valid.
Hide the amount for `null`, including when no comparable pair exists, a day
is unavailable or the difference cannot be shown as a nonnegative surcharge.

Each comparison uses two complete client printing quotes at the same listing
and speed, with the choice and with its control omitted. All other specs stay
fixed. The server takes the smallest difference across eligible pairs, including
fees and applicable discounts. Without a date it compares ordinary speeds.
For a picked date it uses matching speeds that meet the date, preferring
ordinary work whenever that listing can do it. Refresh after each change.
Never sum these hints or use them for Pay. The best price for each finish
can come from a different printer.

Both earliest fields are nullable and independent of the display slice.
`earliestDay` is the first selectable day including priced rush. These
are the fallback for **Pick a date instead** when no shop can print now.
Keep files and specs. `expressAvailable` requires a selectable Print now
candidate today. Clients can request dated work at any hour, including
nights, Sundays and holidays. The server uses shop hours and closures to
project production. A closed shop can still offer a feasible later date.
Manual pauses, disabled shops and the normal eligibility checks still apply. Estimates reserve neither capacity nor price.

| Day status | Meaning |
| --- | --- |
| `past` | Before today, disabled with `past_date` |
| `closed` | Disabled by the calendar or cutoff, e.g. `gridgo_closed_sunday`, `gridgo_closed`, `outside_operating_hours`, `after_dispatch_cutoff` |
| `secured` | At least one ordinary maximum meets the date |
| `rush` | No secured option, a faster priced listing tier meets the date |
| `not_possible` | No qualifying quote, e.g. `no_eligible_listing`, `before_shortest_time` or `rush_price_required` |

Disabled dates have null time and price. For selectable dates show the lowest
qualifying quote and that same option's promise. Reuse [operating hours](OPERATING_HOURS_API.md),
[working days](../src/production-days.js), queues, actual quantity, capacity,
review and dispatch allowance from [scheduling](SCHEDULING_API.md).
The existing subcategory calendar already detects rush. The new calendar
checks the actual job. An ordinary minimum alone (`tight`) cannot imply a
secured date or a rush charge.

Rush uses only the selected listing's approved faster `speedTierId` and
its explicit replacement price or surcharge through [catalogue pricing](../src/pricing.js).
Preserve colour-pricing exclusions. Without a listed price there is no rush
quote or red day. A shop may propose a price in an open conversation,
subject to availability and explicit agreement. A message cannot override
capacity. Snapshot the selected tier, duration and accepted amounts once.
A flat surcharge applies once per line even when negotiating the unit rate.
Only an actual order enters performance tracking.

### Supplier request card

For `mode:"dated"`, including rush, the supplier's `GET /requests` rows and
`deal` on detail and reply include the following fields. Keep them off client
responses. These amounts describe the current shop offer. Payout timing,
collection and fees stay unchanged.

| Field | Meaning |
| --- | --- |
| `regularShopPayMinor` | For rush, the ordinary shop earnings for the same job at send. For standard work, the current shop earnings. |
| `rushShopPayMinor` | Signed difference from regular earnings, zero for standard work. A negative difference after negotiation is a reduction. |
| `shopPayMinor` | Current shop earnings in centavos, exactly `regularShopPayMinor + rushShopPayMinor`. |
| `speedTierId` | Published tier selected for rush. Omitted for standard work. |
| `usualProductionDays`, `usualProductionHours` | Ordinary listing maximum at send, before queues and closures. Use working days when published, otherwise hours (0.25 means 15 minutes). The unused field is null. Older requests can lack both durations. |
| `estimatedReadyAt` | The selected printer's estimate shown to the client at send, including the selected speed. |
| `neededBy` | Agreed client `deal.readyAt` instant, otherwise null. Before agreement the client chooses only the Manila `date`. |

For example, a 60,000 centavo ordinary quote and a 5,000 centavo rush
difference give 65,000 centavos in shop earnings. For a replacement rate
compare the two full job amounts. Never add a second surcharge. Detail
also includes `request.usualReadyAt`, the ordinary completion estimate.

## Printer map and priorities

Client `POST /shops` takes the job plus `mode:"now"` or
`mode:"dated", date:"2026-12-18"`, optional `origin:{lat,lng}` (fallback
GRIDGO Office) and `verifiedOnly` (default false). Both modes use the
[Express map](EXPRESS_API.md#unavailable-shops-on-the-express-map) conventions.
Example with a single eligible printer:

```json
{
  "ranking": ["speed","distance","quality","cost"],
  "earliestDay": "2026-12-17",
  "earliestSecuredDay": "2026-12-18",
  "pick": {"supplierId":"shop_1","factor":null,"reason":"Can meet your date","reasons":["Can meet your date"]},
  "shops": [{
    "supplierId":"shop_1","name":"Print shop","printerType":"shop","verified":true,
    "location":{"lat":7.06,"lng":125.6},"address":"Shop address",
    "distanceMeters":1200,"distanceApproximate":false,"rating":{"average":4.8,"count":12},
    "isOpenNow":false,"selectable":true,"unavailabilityReason":null,
    "acceptStartsAt":"2026-12-15T02:00:00.000Z",
    "readyAt":"2026-12-18T02:00:00.000Z","price":{"totalMinor":87000},
    "rush":false,"speedTierId":null,"selectionToken":"selection_1"
  }]
}
```

Return one coherent listing per visible printer. Use `selectable` to
enable Send. A dated pin can have `isOpenNow:false` and `selectable:true`.
On a selectable dated pin, `acceptStartsAt` previews the next opening or
the current time if open. Print now still requires an open printer.
The selection token binds the client price and listing revision. It
excludes private shop pay. Send rechecks the listing and price under lock.

A disabled pin has
`selectable:false`, a reason such as `shop_closed`, `specs_unavailable`,
`express_unavailable` or `deadline_not_met`, and no usable token. Unavailable
facts may be null. Preserve home-printer location masking, approximate
distances, rating thresholds and closed-shop price visibility. No match
returns 200 with `pick:null`. Any selectable shop can receive the request.

Reuse [preferences](ORDER_MATCH_API.md). Save with `PUT /me/preferences`
and `{"ranking":["speed","distance","quality","cost"]}`, then rerun the map.
The example is this flow's default only when there is no saved ranking
(`preferences.version === 0`). Respect existing saved orders. All four
keys occur once. Filter eligibility, deadline and Verified first. Apply
existing Top Pick restrictions, then compare in order, using earlier promise,
shorter distance, higher quality and lower actual job price respectively.
Break complete ties by stable ID. No weights. Explain the first difference
from the runner-up, e.g. “Ready sooner”. Use a factual fallback with
`factor:null` for ties, a sole candidate or a policy restriction.

Use `pick.reasons` for one to three short facts in priority order, e.g.
`["Can meet your date","Nearest","Top rated"]`. Print now uses “Can print today”.
“Nearest”, “Top rated” and “Lowest printing total” require a strict win across
all selectable pins and at least one other printer. Approximate distances
or missing public ratings rule out the corresponding comparison. Keep
`pick.reason` and `pick.factor` for the existing runner-up explanation.

## Send and respond

Use a fresh `Idempotency-Key` per send, reply and checkout. Repeat the
same path, body and key after a timeout. Return the current deal or the same
checkout result. Check replay before version and expiry. Serialize writes
under the domain lock. Only one live shop request per client in this flow.
No send, acceptance, message or expiry creates an order or collects money.

1. Client `POST /requests` sends the job, mode, date for dated work,
   `supplierId` and the selected `selectionToken`. The server verifies the
   client, specs, files, date, listing revision, tier and price again.
   Omit address, method and payment. Return `201 {deal}`.
2. Both sides `GET /requests` → `{requests:[{id,version,summary,mode,date,rush,status,actionBy,acceptStartsAt,acceptBy,expiresAt}]}`
   for live requests. `GET /requests/:id` → `{deal,request}` also restores
   `request.job`, `request.date`, `request.shop` and `request.usualReadyAt`.
   Only the selected owner gets fresh signed file reads while live.
3. Both sides `POST /requests/:id/reply` → `200 {deal}`. Include the latest
   `expectedVersion` with every action. Refetch after a conflict. Example
   client view after a shop offer:

```json
{
  "deal": {
    "id":"ofr_1","version":2,"supplierId":"shop_1","mode":"dated","date":"2026-12-18",
    "rush":false,"status":"discussing","actionBy":"client","priceMode":"negotiable",
    "acceptStartsAt":"2026-12-15T02:00:00.000Z",
    "acceptBy":"2026-12-15T02:15:00.000Z","expiresAt":"2026-12-15T02:15:00.000Z",
    "readyAt":null,"agreedMinor":null,"fileChecked":true,
    "events":[{"id":"offer_1","kind":"price","status":"open","totalMinor":86000,
               "readyAt":"2026-12-18T02:00:00.000Z","note":"Includes folding."}]
  }
}
```

| Actor | `action` and additional fields | Result |
| --- | --- | --- |
| Shop | `check` or `fileChecked:true` alongside acceptance or offer | File review required before commitment |
| Shop | `accept` | Agree to the unchanged listed terms |
| Shop | `decline`, optional `reason:"too_rush"` | End request. A rush refusal never affects performance or acceptance rate |
| Either | `message`, `text` | Masked message with `mine` and `sentAt`. Preserves the turn |
| Shop | `offer`, `unitMinor`, `readyAt`, optional `note` | A fresh binding price card supersedes earlier proposals |
| Client | `accept`, `offerId` | Agree to that open card only |
| Client | `counter`, `offerId`, `totalMinor`, `date` | Maximum print price including fee, before fulfillment. Supersedes the card |
| Shop | `accept_counter`, `counterId` | Agree to the current feasible counter only |
| Client | `cancel` | End a live request including an unpaid agreement before checkout |

Use [category counter arithmetic](ORDER_FLOW_API.md#shop-pay-and-counters)
on the pre-fulfillment amount. Only the shop sees `shopPayMinor` and
`currentCounterId`. An unfillable counter stays a message. Respect
`priceMode:"fixed"` on fixed-price Express. Never infer consent from chat,
file review, a timer or another offer. Recheck price, eligibility and
date before agreement. A changed price requires a fresh client decision.

### Preview a shop offer

Only the selected shop owner can call
`POST /supplier/one-order-flow/requests/:id/offer-preview`. Send the current
request version, proposed unit price in centavos and proposed ready instant.

```json
{"expectedVersion":1,"unitMinor":25000,"readyAt":"2026-12-18T04:00:00.000Z"}
```

The only field in a successful 200 response is the shop's earnings for
the whole job. For two packs with a 500 centavo finish per pack and one
5,000 centavo rush surcharge the response is `{"shopPayMinor":56000}`.

Preview uses the same listing, quantities, finishing, speed and deadline
checks as sending the offer. It is available only while the switch is on
and a negotiable request is `waiting` or `discussing` and unexpired.
A stale version returns `409 request_version_conflict`. A closed request
returns `409 request_closed`, and fixed Print now returns `409 express_fixed_price`.

For a proposed time before the shortest production time, both preview and
send return `409` with `{"error":"deadline_not_met","earliestReadyAt":"2026-12-18T06:30:00.000Z"}`.
Offer the returned instant or a later one on the selected day. When the
queue makes the original estimate impossible, the server adds five minutes
to the new earliest finish and rounds up to a five-minute mark to allow
time to resubmit. The shop can also send the exact `estimatedReadyAt` from the request (the map's
`readyAt` at send). Until `acceptBy`, elapsed reply time alone will not
invalidate that estimate. The server checks the current queue, hours and
speed again. The same rule applies through checkout. Pay still ends at
`expiresAt`, which can be as early as `acceptBy` for an exact estimate.

No idempotency key is needed. Preview leaves file review, messages, version,
deadline and agreement untouched. To send, use `/reply` with the same
terms and `action:"offer"`. Confirm file review there if still required.
The server checks the terms again when sending.

### Timers and retry

- Send starts `waiting` with `actionBy:"supplier"`. Both request lists and
  both sides' deals include `acceptStartsAt` and `acceptBy`. Use the values
  saved at send, even if the shop edits its schedule later. Before the timer
  starts, show the opening time in Manila on both apps. The request is live
  immediately and the shop may answer early.
- Dated work, including rush, gets 900 elapsed seconds from `acceptStartsAt`.
  If the shop is open, the timer starts at send. Otherwise it starts at that
  shop's next scheduled opening, respecting its closures and special hours.
  Once running, it continues through closing. A request sent at 17:55 to a
  shop closing at 18:00 can be accepted at 18:05. Without agreement it
  expires at 18:10. A request sent at 22:00 to a shop reopening at 08:00
  has an acceptance deadline of 08:15.
- Print now starts at send and uses the existing `shopMoney.acceptanceSeconds`
  (default 60). In both modes, `discussing` alternates between client and
  supplier. Messages, offers and counters do not reset the deadline.
- On agreement return `agreed`, `actionBy:"client"`, `readyAt` and
  `agreedMinor`. The client also gets `fulfillmentModes`, an array of
  available choices from `delivery` and `pickup`. Use `expiresAt` for the
  active deadline. Print now keeps its five-minute Pay window from
  acceptance. Checkout and payment never restart an Express clock.
- On direct dated acceptance, including rush, `readyAt` is the end of
  GRIDGO's dispatch window on the selected Manila date (the earlier of
  closing and the dispatch cutoff). The map's estimated finish may be
  earlier. A negotiated time stays as agreed.
- For dated orders `expiresAt` is the first instant checkout is too late
  for the promise or quote validity ends, whichever comes first. Validity
  runs from send for `quoteValidityDays` (default seven days). The server
  projects review, queue, shop hours, production at the selected speed
  and dispatch. Secured work stays secured. A client can pay an existing
  agreement before review opens on the due day. Pay rechecks capacity,
  prices and availability under lock. Refresh if conditions change.
- At or after `expiresAt` the request is `expired` even before the sweep.
  Other terminal outcomes are `declined`, `cancelled` and `ordered`
  (includes `orderId`). Close offers and end request file access atomically.
  For a decline or missed acceptance call `POST /shops` again with
  `previousRequestId` plus the original job and filters. Exclude attempted
  shops in that chain and return the next `pick` or null. Pass the same
  `previousRequestId` on the next send. Never send automatically.
- [Big orders](BIG_ORDERS_API.md) retain inclusive limits and assigned
  Admin review when enabled. Calendar and map return
  `{target:"admin",triggers}` instead of a shop selection. Use the existing
  [Admin intake, queue, offer and checkout contract](ORDER_FLOW_API.md#shop-and-operations)
  with `oneOrderFlow` and `bigOrders` on. `newOrderFlow` is not needed. See
  [Admin intake switches](#admin-intake-switches).
  No shop timer or direct-send bypass applies.

### Admin intake switches

With `oneOrderFlow` and `bigOrders` on and `newOrderFlow` off, only large
orders use the category routes:

- The client can list, send with `target:"admin"`, read, reply to, check out
  and cancel their own large requests under `/me/order-flow/requests`.
- Operations uses `/ops/big-orders` and `/ops/order-flow/requests/:id`.
- Expiry and notices run as usual. These notices have no `oneOrderFlow` field.
- Any other target, `/me/order-flow/services`, `/me/order-flow/shops` and all
  `/supplier/order-flow` routes return `404 not_found`. An earlier shop
  request returns `404 request_not_found` and is left out of lists.

To cancel, the client sends `{action:"cancel",expectedVersion}` to
`POST /me/order-flow/requests/:id/reply` any time before checkout. The request
becomes `declined`, its queue entry closes and Admin is notified. Cancel is
available only in this switch combination. With `newOrderFlow` on, the
category routes answer exactly as before.

**Turning a switch off midway.** If `oneOrderFlow` or `bigOrders` goes off and
`newOrderFlow` is off, open large requests are hidden, return 404 and leave the
queue. Nothing is cancelled and no notice goes out. This matches category
orders when their switch goes off. The deadline keeps running. When the
switches return, a request still in time continues at the same version, and an
overdue one expires with its usual notices. Turning `newOrderFlow` off while
the other two stay on leaves large requests open. Orders already checked out
continue in every case. Drain open requests before a planned rollback.

### Custom sizes in Admin intake

When Preview returns `target:"admin"`, send the same job to
`POST /me/order-flow/requests` with `target:"admin"`, `need` and `date`.
Keep the Preview `serviceId` and `specs`, including the chosen `box`.
The server uses the listing's subcategory to check the configured piece
limit. One request covers one product and size. For ten 4 × 6 ft banners,
send `quantity:10` and `measurement:{"width":4000,"height":6000,"unit":"ft"}`.
Both dimensions are positive safe integers in thousandths per piece. The
server fills in an omitted unit from `service.measureUnit` and rejects a
different unit with `400 invalid_measurement`. Repeat `sizeOverrideFileIds`
for any confirmed artwork mismatch or expect `409 size_confirmation_required`.
The selected printer must support the width before Operations can offer.

Read `request.job.measurement` on request detail or
`bigOrder.request.measurement` on `GET /ops/big-orders/:id` before checkout.
Both return `{width,height,unit}`. After checkout, Operations and the assigned
shop read `productionItems[].measurement` as described under
[Size and finishing additions](#size-and-finishing-additions). Normal file
access rules apply. Older requests without measurements keep their shape.

## Pay and handover

Only the agreeing client calls `POST /requests/:id/quote` with
`expectedVersion`, `fulfillmentMode:"pickup" | "delivery"` and a saved
`addressId` for delivery. Requote on every toggle or address edit.
Example delivery response:

```json
{
  "quoteId":"quote_1","expiresAt":"2026-12-18T02:00:00.000Z",
  "fulfillmentMode":"delivery","pickup":null,"deliveryAddress":"Home",
  "payment":{"clientItemSubtotalMinor":87000,"deliveryFeeMinor":6500,
             "totalMinor":93500,"dueMinor":93500,"methods":["qr","cash"],"held":false}
}
```

Only the most recently returned quote can be checked out. The server binds it to the request version, agreement, destination,
fees, discounts and methods. Show its total, never a sum of display prices.
`dueMinor` is the initial QR installment. Cash follows its own collection
point. For pickup return `pickup:{kind,name,address,distanceMeters,readyAt}`
where `kind` is `shop` or `office`. Preserve home address masking.
Show only methods returned for that destination. Preserve current rules:

| Existing checkout | QR | Cash |
| --- | --- | --- |
| Regular delivery | Initial installment | [Cash on delivery](CASH_ON_DELIVERY_API.md) when eligible |
| Regular pickup | GRIDGO Office when hub pickup is enabled, with the configured fee | Unavailable under existing delivery-only cash rules |
| Express delivery | Express QR, subject to delivery minimum | Unavailable |
| Express shop pickup | Express QR | Eligible counter cash only |

QR is the baseline method. Preserve [Express review hours and limits](EXPRESS_API.md#paying-after-acceptance-5-minutes)
including `qrOpensAt` when temporarily unavailable. Cash defaults off.
Require an individual client and strict **below** the configured limit
(default 150000). Delivery checks printing plus fee before delivery and
vouchers, verified shop and no unpaid no-show debt. Counter cash checks
the payable amount, enabled shop policy and eligible non-home pickup.

### Voucher changes at Pay

Agreement fixes the selected voucher, including a choice of none. A voucher
received later stays in the wallet. Agreement does not reserve or redeem it.
Checkout keeps the existing reservation and redemption rules.

If the agreed voucher expires, is used elsewhere or becomes unavailable,
request a fresh quote. The response includes top-level
`priceChange:{reason:"voucher_unavailable",previousPrintMinor:86500,printMinor:87000}`.
Both amounts exclude fulfillment. Show the change and the full
`payment.totalMinor` including the chosen collection or delivery fee. Ask for
a fresh yes. Only after confirmation, send that exact total as
`acceptedTotalMinor` with the new `quoteId` on checkout. Never carry consent
across quotes. The client can still cancel. The same shop price and payment
deadline apply. A stale quote or missing consent creates no order.

### Extension point for dated shop pickup

Dated pickup uses the existing collection point (GRIDGO Office) and QR
only. Print now keeps eligible Express counter cash. Render the actual
`pickup.kind`, location and `payment.methods` returned by Pay. Never present
a hub as a shop or route regular work through Express to enable cash.
Future dated shop collection would require a separate settlement decision.
Only then could the server return `kind:"shop"` with `cash` for dated pickup.

Client `POST /requests/:id/checkout` takes `expectedVersion`, `quoteId`
and `payment:{method:"qr"|"cash"}`. Include existing approval evidence
when required and, for Express, review and echo `payment.expressConfirmation`
with `looksRight:true` and any required replacement acknowledgment.
Revalidate under lock including expiry. Refuse any changed terms before
creating an order. Return `200 {orderId,express}` exactly once per agreement.

Follow [category payment handoff](ORDER_FLOW_API.md#payment-handoff-and-client-integration).
Regular QR uses `POST /orders/:id/payments/initial/submit`. Express QR uses
`POST /orders/:id/express/pay` before the original `payBy`. After checkout
the order owns all payment timeouts and cancellation. Never reroute or
recreate an order on receipt timeout. Use the order's existing scoped
pickup PIN, hub claim or delivery evidence and order status. Keep existing
[fees](SERVICE_FEE_API.md), [holds](HELD_PAYMENTS_API.md), [refunds](REFUNDS_API.md)
and payout plans. A pending receipt or cash choice never proves held funds.

### Receipt deadline for a dated QR order

After checkout use `payments.initial.submitBy` on the order. The deadline is
24 hours from placement or the first instant the agreed production window
would be missed, whichever comes first, with at least 30 minutes from
checkout to send the receipt. The shop schedule, queue and speed
are evaluated at checkout. Earlier dated orders without this field use the
agreement's `expiresAt` capped at 24 hours from placement.

GRIDGO sends one reminder if the receipt is still missing. It goes out one
hour before the deadline or halfway through a window shorter than two hours.
Keep showing `submitBy`. The first lifecycle check at least 15 minutes after
that deadline cancels the unpaid order and jobs without charge, releases any
reserved voucher under its existing validity rules and notifies both parties.
The client receives an `order_flow_update` reminder and the usual
`order_cancelled` event. The shop receives a cancellation on the original
request when order access is still awaiting artwork review.
The API accepts receipts while the order is open, including during the
grace period. If a submission and the timer overlap, the first to acquire
the order lock decides the outcome. A receipt under review or rejected for
correction stops this timer. After cancellation the API returns
`409 payment_order_cancelled`. Clients who have transferred money should
contact GRIDGO with their payment reference. Cash, Express, Admin intake
and installed flows keep their existing rules.

### One acceptance for a dated request

The shop's agreement before checkout covers the original printer. After QR
confirmation, the order waits in `needs_qa` for Operations to pass the files.
Eligible cash delivery goes to that review with collection still due.
When Operations passes the artwork for the agreed shop, the server records
`shopAcceptance.status:"accepted"` and moves the order to `payment_authorized`
in the same transaction. The shop sees it in `GET /jobs` with the agreed
deadline and can start production directly. Show no second Accept or Decline.
The client receives `order_supplier_accepted` and the shop receives
`shop_job_may_start` once. A failed review, rejected receipt or prior
cancellation cannot release the job. Existing Express, Admin intake and
replacement shop decisions retain their own acceptance steps. If QA passes
at or after `readyBy`, the shop must accept or decline the late job itself.

## Events and errors

Reuse `order_flow_update` inbox rows with `orderFlowRequestId` and add
`oneOrderFlow:true` for routing. Notify the selected shop on send, counter,
client agreement or cancellation, the client on offer, decline or agreement,
the other party on message and both once on expiry. A request queued during
closed hours gets one more shop notice at the first lifecycle pass at or after
`acceptStartsAt` while still waiting or discussing. This notice repeats the
original deadline. It leaves the version and clocks unchanged. Skip it after
agreement, cancellation, decline or expiry. Admin inboxes get a
status update within the same review audience. Preserve order events. Commit audit, inbox and invalidations together. Push after
commit carries the existing allowlist only. Refetch detail on notification,
resume and countdown expiry. A delayed push cannot extend a request.

Errors use `{"error":"snake_case"}`. No error authorizes a payment retry
with a different key until the client has checked the current request.

| HTTP | Codes and recovery |
| --- | --- |
| 400 | `invalid_request`, `invalid_order_job`, `invalid_order_specs`, `invalid_request_date`, `invalid_preference_ranking`, `invalid_reply`. Correct input |
| 400 | `invalid_shop_price`, `invalid_ready_time`. Send a positive integer unit price and a future instant with a time zone |
| 400 | `invalid_measurement`, `invalid_special_instructions`, `fulfillment_required`. Check units, text and delivery address |
| 409 | `size_confirmation_required`. Use the file size or confirm the differing files and requote |
| 409 | `price_confirmation_required`. Show the new quote and ask for explicit approval of its total |
| 409 | `fulfillment_unavailable`. Refresh the agreement and choose a supported mode |
| 401 / 403 | `unauthorized` / `forbidden`. Check session and membership |
| 404 | `not_found`, `request_not_found`, `file_not_found`. Check rollout and ownership |
| 409 | `shop_ineligible`, `deadline_not_met`, `speed_tier_unavailable`, `order_flow_target_changed`, `order_flow_changed`. Refresh calendar, map or quote |
| 409 | `request_active`, `request_closed`, `request_version_conflict`, `idempotency_key_conflict`, `offer_not_current`, `counter_not_current`. Resume the list or detail before acting |
| 409 | `file_review_required`, `express_fixed_price`, `agreement_required`, `express_preview_required`, `payment_method_not_allowed`, `payment_unavailable`. Follow the current deal and payment choices |

## Market prices preview

[Paper and prices](PAPER_PRICES_API.md#gridgo-market-prices-supplier-460) governs trial Express document rates, source tags and map highlights. Regular pricing and stored orders are unchanged.
