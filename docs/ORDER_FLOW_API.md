# Category orders

Companion to [the client flow](https://github.com/gridgoph/gridgo-client/pull/639).
Apply migration `1797308000000` before deploying the API. The release switch
`settings.newOrderFlow.enabled` defaults to false. Leave it off until all three
apps support the handoff. Super Admin can change it with the usual version and
reason on `PATCH /settings`. Missing or false returns 404 on these routes and
hides request entries from the queue. Existing orders keep their payment,
handover, payout and refund rules.

All routes require the corresponding Clerk membership and return private,
uncached data. Send a new `Idempotency-Key` for every request creation, reply
and checkout. A retry with the same input returns the same request's current
view or the original checkout result. Reusing a key for different input,
a stale version, an ended request or a changed agreement returns 409.
Reread before proceeding. Versions are per request, separate from queue versions.

## Client

All paths in this section start with `/me/order-flow`.

- `GET /services?categoryCode=…` returns `{ services, requests }`. Rates are
  anonymous fee-inclusive minima per full pricing unit. A service without a
  public table is Soon. Use the control keys and option IDs as returned.
  The `box` control represents a complete filled table combination. Each
  request summary contains an ID and a description.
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
  It is a proposal in the conversation and cannot authorize a payment.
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
files and links while the request is live. Customer contact information and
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
Checkout of an agreed Express request sends the acceptance update once.
It creates no second offer and contributes no new offer to shop rankings.

## Payment handoff and client integration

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
