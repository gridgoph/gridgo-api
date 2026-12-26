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
  For Admin send `target: "admin"`, `need` and `date` instead. The server
  checks the [inclusive limits](BIG_ORDERS_API.md) from the actual files and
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
