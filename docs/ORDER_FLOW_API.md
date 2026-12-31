# Category orders

Companion to [the client flow](https://github.com/gridgoph/gridgo-client/pull/639).
Apply migration `1797308000000` before deploying the API. The release switch
`settings.newOrderFlow.enabled` defaults to false. Leave it off: on
16 December 2026 the [one order flow](ONE_ORDER_FLOW_API.md) was chosen to
replace this one. Super Admin can change it with the usual version and
reason on `PATCH /settings`. Missing or false returns 404 on these routes and
hides request entries from the queue. The exception is large orders sent to
Admin, which stay open while `oneOrderFlow` and `bigOrders` are both on. See
[Admin intake switches](ONE_ORDER_FLOW_API.md#admin-intake-switches). Existing orders keep their payment,
handover, payout and refund rules.

All routes require the corresponding Clerk membership and return private,
uncached data. Send a new `Idempotency-Key` for every request creation, reply
and checkout. A retry with the same input returns the same request's current
view or the original checkout result. Reusing a key for different input,
a stale version, an ended request or a changed agreement returns 409.
Reread before proceeding. Versions are per request, separate from queue versions.

For selected design preview accounts, [the preview big order contract](BIG_ORDERS_API.md#design-preview-r11)
also opens Admin intake and the supporting services read. It keeps the
original limit through checkout and restricts large deals to online payment.
Include top-level `specialInstructions` and, on `ap_shirts`, `sizeCounts`
when handing off a job to Admin. Instructions are masked and limited to 300
characters. S, M, L and XL counts must be nonnegative integers totaling the
requested quantity. The saved job and production items retain those details
through offer and checkout. Riders do not receive the counts.

## Client

All paths in this section start with `/me/order-flow`.

- `GET /requests` returns all this client's open requests in one call.
  Declined, expired, replaced and checked-out requests are excluded. Admin
  intake also requires the big orders switch.

  ```json
  {"requests":[{"id":"ofr_a","version":2,"categoryCode":"marketing_collateral","summary":"Flyers · 200","status":"discussing","actionBy":"client","expiresAt":"2026-12-22T04:00:00.000Z"}]}
  ```

  Status is `waiting`, `discussing` or `agreed`. The `client` answers an open
  offer or pays an agreement. Otherwise `supplier` or `admin` acts next.
  A message leaves the turn unchanged. Use `expiresAt` for the countdown.
- `GET /services?categoryCode=…` returns `{ services, requests }`. Rates are
  anonymous fee-inclusive minima per full pricing unit. A service without a
  public table is Soon. Use the control keys and option IDs as returned.
  The `box` control represents a complete filled table combination. Request
  summaries have the same fields as above, filtered by category.
  Each box option can include `minimumOrderPieces`, the lowest minimum
  at an eligible open shop for that option, in the quantity the client
  enters. Two packs of 100 give 200. No shop is identified. Omit the field
  when there is no minimum or no open listing. Express page counts do not
  imply a copy minimum. Shirt listings specify style and print sides only.
  Documents rates add `perPageMinor` and the same public `gridgoFeeRule`
  as Express. The existing `clientBasePriceMinor` includes the fee for one
  page. For multiple pages the fee applies once to the printing subtotal.
  Use the actual quote at checkout. An example with default settings follows.

  ```json
  {"unit":"per page","clientBasePriceMinor":800,"perPageMinor":300,"gridgoFeeRule":{"rateBasisPoints":2000,"minimumMinor":500,"roundTotalUpToMinor":50}}
  ```
- `POST /shops` accepts `{ serviceId, fileIds, artworkLinks, specs, quantity, origin }`.
  Use pieces for packs, copies for Documents and Plans. An uploaded file is
  required. Origin is a coordinate pair or null. The distance fallback is
  GRIDGO Office. The nearest-first `shops` list contains estimates for pickup
  when available or delivery to the origin. A saved destination is required
  to send for delivery. The service must cover the exact options, all files and
  links, whole packs and the minimum quantity. A 202 response with
  `previewPending: true` means retry this read after Express print preparation.
  Measured Documents use the actual tiers of the prepared pages. The same
  approved listing must cover every required tier on the selected paper.
- `POST /requests` sends the job without origin. Include `target: "shop"`,
  `supplierId`, Manila calendar `date` and `addressId` (null for pickup).
  Regular pickup is at GRIDGO Office. Express pickup uses an eligible printer.
  For Admin send `target: "admin"`, `need` and `date` instead. Admin requests
  also accept an optional `structuredSpec` object with any of `size`,
  `material`, `sides` and `finish` (trimmed strings up to 80 characters; unknown
  keys or invalid values return `400 invalid_order_specs`). Validated
  `structuredSpec` values are preserved on the request (`request.job.structuredSpec`
  and `GET /ops/big-orders/:id` `request.structuredSpec`), the deal and offer
  events (`deal.structuredSpec`, `events[].structuredSpec`), and the checked-out
  order and shop job (`order.size`, `order.material`, `order.finish`,
  `productionItems[].structuredSpec`, and matched `productionItems[].options`).
  When Operations offers a shop listing that cannot match every requested
  `structuredSpec` field, the server returns `409 quote_required` with
  `unmatchedSpecs` so Operations creates a custom quote instead of dropping the
  agreed specification.
  An enrolled client sends `product` instead of a service for
  [a shop's own product](BIG_ORDERS_API.md#a-shops-own-product).
  Admin requests opened from a draft cart may also pass an optional
  `sourceCart: { cartId, lineId, cartVersion }` (single line) or
  `sourceCart: { cartId, lineIds: [...], cartVersion }` (multiple matching
  lines, up to 50). The server checks client ownership
  (`404 source_cart_not_found`, `404 source_cart_line_not_found`), draft state
  and version (`409 source_cart_stale`, `400 invalid_source_cart`), snapshots
  each line's content fingerprint, and derives any missing `structuredSpec`
  (`size`, `material`, `sides`, `finish`) from the source line when
  `structuredSpec` is omitted. Every linked line must be the job in the
  request, because checkout removes it. Otherwise the server returns
  `409 source_cart_lines_incompatible` with a `reason` and saves nothing:

  | `reason` | The line and the request differ in |
  |---|---|
  | `product_mismatch` | Product, or the listing is no longer available |
  | `artwork_mismatch` | The exact files or design links |
  | `option_mismatch` | The shop table choice (`specs.box`, for example `a6.one_side`), or a measured listing's product and `option_…` choices. Also returned when a line's choice cannot be proven: a listing not made from the Add products table, or a table listing whose choice cannot be read. For a standard service, listing names, option labels and the shop's own size values are never proof |
  | `express_print_mismatch` | Express colour mode, plan type or ink, paper, sides or layout. `bw` rows mean all black and white, `light` rows automatic colour and `full` rows whole-file colour. Chosen colour pages, a fixed orientation or a paper stock missing from `structuredSpec.material` cannot be sent |
  | `measurement_mismatch` | Width, height or unit, or the pages printed per copy. Send a file with only the wanted pages in place of a page range |
  | `unpreserved_options` | An option or saved detail the request drops or contradicts, including `structuredSpec: null`. Also an option with no field of its own; see below |
  | `variant_mismatch` | Print layout, shirt size counts or special instructions |
  | `unsupported_line_variant` | Samples, `coverSpine`, `colorTargets`, a fixed shop product selection or `quantityMode: "document_sets"` |
  | `spec_mismatch` | Specs between several lines, including different kinds of choice such as `Lamination: Matte` and `Coating: Matte`, or an option on only one of the lines. Also returned for any one non-Express line whose saved `structuredSpec` size, material, sides or finish contradicts its selected option, for example `Matte` saved with a Glossy option. This happens when `optionIds` is changed without `structuredSpec`; update both, or leave the field empty |
  | `deadline_mismatch`, `fulfillment_mismatch`, `quantity_mismatch` | Several lines only: deadline, drop-off or speed tier between lines, or their total against `quantity` |

  Each chosen option of a table listing is carried by exactly one field, the
  same whatever the order of groups or `optionIds`. A governed `specBinding`
  decides first, then the group name. `material` counts only when the name says
  nothing more specific, so `Paper finish` is `finish` and `Paper size` is
  `size`. The link is refused with `unpreserved_options`, and the cart stays
  as it is, when:

  - two options need one field, for example `Paper finish: Matte` with
    `Fold: Half fold`, even when both say the same words;
  - the name fits no field or several, for example `Extras`, `Paper colour` or
    `Lamination sides`;
  - another option of that listing, in any group, offers the same words for the
    same field;
  - the label is longer than 80 characters.

  Send these without `sourceCart` and describe the options in `need`. Say
  every one of them there. Without a cart line, `need` is part of what makes
  it the [same job](#client), so another option gets its own request.

  A linked request also stores the kind of each option, privately on the
  request. The kind is what the group name says beyond plain words such as
  `Paper`, `Material`, `Size` or `Finish`. So `Paper` and `Material` are the
  same kind, and `Lamination` is not the same as `Coating` or a plain `Finish`,
  bound or not. The offered listing must have exactly one option of the same
  field, kind and words for each of them. That option and its price go on the
  order. A table choice called `Matte / One side` never stands in for
  `Lamination: Matte`. Otherwise the offer returns `409 quote_required` with
  `unmatchedSpecs` and `unmatchedOptions` (for example `["Lamination: Matte"]`),
  and the cart stays as it is. A saved detail without an option of its own may
  still be met by the table choice, or by the one option of that field.

  Requests stored before these details existed, and requests without
  `sourceCart`, keep the looser matching by field and words. At checkout, a
  linked line of an older request is removed only when the order has each of its
  options. Otherwise the order is placed as agreed, the line stays in the cart
  and `removedAt` is not set. An older offer whose options would now be matched
  differently returns `order_flow_changed` on accept or checkout. Offer again;
  an agreed request must be cancelled and sent again.

  A line from a listing outside the Add products table cannot be linked to a
  standard service, alone or with others. Send the request without
  `sourceCart`; the line stays in the cart. Express lines and `listing_…`
  services are compared by their own settings and stay linkable.

  One linked line, sent as `lineId` or a single `lineIds` entry, may differ
  in quantity, with `sizeCounts` for the new quantity. Its deadline, drop-off
  and speed tier are not compared, because the request sets its own date and
  delivery is agreed in the deal. Several lines can be at different shops. Two lines of 5 packs of 100 at two shops make one
  request for 1,000 pieces. The request's own specs are never changed to fit
  the lines. Special instructions left out of the body come from the lines.
  To send a request that differs from the cart, omit `sourceCart`; the cart
  then stays as it is. On successful deal checkout, the server removes
  only the unchanged linked lines whose options the order has from the source
  cart in the same transaction
  and bumps `cart.version` once; edited lines and other designs in the cart are
  preserved, and carts without `sourceCart` are never modified automatically.
  Client `GET /requests/:id?include=request` includes `request.sourceCart`
  (`{ cartId, lineId, cartVersion, removedAt? }` for single-line links, or
  `{ cartId, lineIds, cartVersion, removedLineIds?, removedAt? }` for
  multi-line links) when linked.

  In the tester trial, sending the same job again returns the active request,
  also with a fresh key. Its date, need, options, cart link and any agreed price
  stay as they were. The same job means the same service, quantity, `specs`,
  files, artwork links, measurement, size counts, confirmed file sizes,
  `structuredSpec` and special instructions. Order, letter case and spacing of
  spec values, `null`, and zero size counts make no difference.
  - Any other value is another job. It gets its own request, or the refusal a
    first send would get. So `Lamination: Glossy` never returns the request
    for `Lamination: Matte`, and neither does `Coating: Matte` from a linked line.
  - A different `date` alone does not make another job.
  - A different `need` makes another job, because options that cannot be linked
    are described only there. Letter case and spacing make no difference. `need`
    is ignored only when the earlier request and the repeat both have a
    `sourceCart` and the lines prove the same job. For a table request stored
    before its options were, only its own unchanged lines prove that.
  - With the same `need`, `sourceCart` may be left out or added. It may be
    changed with any `need`. Each line sent must be the
    requested job as it is in the cart now. Its quantity, deadline and delivery
    are not compared, and it can be at another shop. A line that differs is
    handled as a first send, with the same refusals.
  - A repeat with the same `need` and no `sourceCart` may also leave out the `structuredSpec` and
    special instructions of a linked request. Send `structuredSpec: null` for a
    job without them. If several active requests fit, the answer is
    `409 order_flow_request_ambiguous` and nothing changes. Send the print
    details or the cart line, or open the request from the list.

  The server checks the [inclusive limits](BIG_ORDERS_API.md) from the actual files and
  quantities. At the limit with big orders enabled, only Admin intake is valid.
  No order or payment exists at intake. To replace an editable request, include
  `replaces` and its `expectedVersion`. The old offers and recipient access end
  in the same transaction.
- `GET /requests/:id` returns `{ deal }`. Add `?include=request` to restore
  `request.job` and `request.selection`. Admin selection stays null.
- `POST /requests/:id/reply` takes `expectedVersion` with `action: "message"`
  and `text`, `action: "accept"` and `offerId`, or `action: "counter"` with
  `offerId`, `totalMinor` and `date`. A counter supersedes the current offer.
  The shop can accept it directly. The client must still check out the
  agreement. Read the final total from `deal.payment`.
- `POST /requests/:id/checkout` takes `expectedVersion` and
  `payment: { method: "qr" | "cash" }` and returns `{ orderId, express }`.
  Only the owning client can check out a current, checked agreement once.
  The server rechecks the source listing, files, public links, destination,
  deadline, eligibility, discounts, exact price and payment method. Optional
  artwork rights and approval evidence use the existing checkout formats.
  When approval proof is required, it must be supplied here.

## Shop and Operations

`GET /supplier/order-flow/requests` lists current requests addressed to the
shop. Read one at `GET /supplier/order-flow/requests/:id`. For Admin intake,
use the existing `GET /ops/big-orders` list, filters and pagination. An intake
row has `requestId`, `requestVersion` and null `orderId`. Pass the request ID
to the existing queue detail, assign, notes and status routes. Read the deal
at `GET /ops/order-flow/requests/:id`. Authorized recipients can read signed
files and links while the request is live. Each
`request.job.files[].file.downloadUrl` is a signed URL string. Fetch a fresh
detail before opening it. Client resume omits the link. Customer contact information and
internal coordination notes stay in the Admin queue. List and detail return
`orderState: "expired"` when the deal expires. The queue's coordination
status remains independent.

Artwork on a live request is in use. Early deletion returns `409 file_in_use`
for its owner. Expiry, replacement, decline or checkout ends that request's
hold. Saved files, other live requests, orders and open cases retain their
usual protections.

Append `/reply` to either deal URL for POST. Send the deal's `expectedVersion`.
Actions are `check` to confirm file review, `decline`, `message` with text,
`offer` or `schedule`. File review can accompany a response as
`fileChecked: true`. For a binding offer send `readyAt` with a timezone and
optionally `unitMinor`, the shop's confirmed cost per listed unit, pack or
printed page in integer PHP minor units. Omit it for listed pricing.
Schedule responses retain the last shop rate. An optional `note` is client
visible. An Admin offer requires the assigned operator, `shopConfirmed: true`,
`supplierId` and `addressId` (null for supported pickup). The assigned operator can select an owning-client address by ID and label
from `request.destinations` on the live request. The Admin offer includes
`deliveryAddress` or `pickup` for the client to verify before acceptance.
Only the server calculates a payable total. Checkout transfers the queue record, including
its notes and history, to the order without opening another entry.

Normal Express takes only the listed price. The shop sends `action: "accept"`
with file review during the configured acceptance window. The existing Express
Pay window starts then. Big Express uses the Admin conversation and starts Pay
on the client's acceptance. Other requests use the platform quote validity.
The acceptance update goes out when Pay opens.
It creates no second offer and contributes no new offer to shop rankings.

### Shop pay and counters

Only the supplier deal includes `shopPayMinor`, the shop subtotal in centavos
at the listed price, then at the last offer or agreement. Price, schedule and
priced counter events each carry their own `shopPayMinor`. A missing amount
means unavailable. The supplier does not receive the client's fee breakdown,
perks or memberships. Existing request permissions still apply.

On a regular shop request the client counter is a maximum total. The server
keeps the previous offer's Manila time on the proposed date. It finds the
highest whole-centavo unit rate within the budget using checkout quantities,
fees, fulfillment and discounts. Rounding across packs can leave a few
centavos unused. The counter stays a message with `counterMinor` and `date`.
An actionable counter also shows `readyAt` and its ID matches
`deal.currentCounterId`. Unfillable proposals and Admin discussions remain
messages only. An intervening offer or schedule supersedes a counter.

Send the current ID to `POST /supplier/order-flow/requests/:id/reply`.

```json
{"action":"accept_counter","expectedVersion":3,"counterId":"msg_b"}
```

The server rechecks the file review, availability, destination and price
before returning an agreed deal. Retry the same body with the same key.
Another writer, an old version, a superseded counter or changed terms returns
409. Refresh before trying again.

### Alerts

Inbox entries use `order_flow_update` and `orderFlowRequestId`. Big order
intake keeps `ops_big_order_queued`. The push points to the inbox by
`notificationId`. Shop owners get new requests (including the Express answer
window), counters and client acceptance. GRIDGO handles Admin requests
instead, with replies going to the assigned operator. Clients get offers
with the total, declines and a ready-to-pay notice. Messages go to the other
side. Both sides learn about expiry once, on the next lifecycle pass.
Checking files and checking out do not repeat the request alert.

## Payment handoff and client integration

Checkout records the agreed `readyAt` as both the shop deadline `readyBy`
and client promise `promiseBy`, including Admin orders. Subsequent approved
schedule changes and recovery still update the effective dates.

Regular QR checkout creates an unpaid order. Submit payment through the
existing initial installment route. Operations artwork review remains required.
Eligible delivery cash uses the existing cash checkout. Choosing a method
does not prove that GRIDGO is holding money.

Express still requires explicit preview approval. Read
`deal.payment.expressConfirmation`, review the print settings and send it back
as `expressConfirmation` with `looksRight: true` at checkout. Use the existing
Express Pay route for QR receipts. Express cash is counter cash only and
requires any configured file replacement acknowledgment. The client must
support those fields, approval evidence when required and pending-preview
retries before rollout. The server never supplies consent on the client's behalf.

Express cash pickup automatically uses [the pickup PIN](EXPRESS_API.md#on-my-way-and-pickup-pin).
Once ready the client posts to `/orders/:id/express/on-my-way`. The shop
posts the six-digit `code` and `cashReceived: true` together to
`/orders/:id/express/pickup`. QR and existing order handovers are unchanged.

Independently of category ordering, staff and manager order views include
`heldPayment: { "status": "held" }` only while GRIDGO holds payment. This
adds no amounts or release details. The owner view is unchanged.

## Market prices preview

[Paper and prices](PAPER_PRICES_API.md#gridgo-market-prices-supplier-460) governs trial Express document rates, source tags and map highlights. Regular pricing and stored orders are unchanged.
