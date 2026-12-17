# Held payments and fixed-price Express

[Issue 562](https://github.com/gridgoph/gridgo-api/issues/562) keeps supplier
settlement separate from the client's payment status. No bank transfer runs on
a timer. All amounts are integer PHP minor units.

## Release and rollback

Both switches default off, including on older databases. Each accepts
`{ "enabled": true }` or `{ "enabled": false }` through the Super Admin
`PATCH /settings` with the current `expectedVersion` and a nonempty `reason`.
Changes use the existing settings audit. `GET /settings` exposes both switches.
Older servers can omit them. Apps should treat missing switches as off, keep
existing flows for orders without the new fields, and use the order's own
fields for every order already created. Disabling either switch only changes
future orders. Keep the API serving existing orders until they finish.

- `fixedPriceExpress` controls listed-price accept-first Documents and Plans.
- `heldPayments` controls the new payment status, 24-hour window and shop
  failure refund handling on new orders, including each basket group.
- `bigOrders` independently controls the [notice, queue and product
  limits](BIG_ORDERS_API.md). Review limits in Admin before rollout. Switches
  do not change prices, fee schedules, issued deadlines or published payout plans.

Release client, shop and dashboard support before enabling live switches.
Use review-data identities to check flows without real transfers. Leave the
independent Ask price and shop price lowering switches under their own rollout
controls. See [lowering the price](EXPRESS_API.md#lowering-the-price).

## Express offer

For a new listed-price request with the switch enabled, the order carries
`expressOrder.priceMode` on client, shop (including work-only staff) and
Operations reads. The server compares the printed quantity, including copies
across files, against the same per-product limits as the big-order check.
Editing a limit later does not reprice an order.

- `fixed` means below the limit, or no limit configured. Show Accept and
  Decline with the existing `acceptBy` countdown (60 seconds by default).
  Accept opens the usual Pay window at the listed price. Hide discussion,
  offer and extras controls. Starting a discussion, raising a price, responding
  to a price card or adding extras returns `409 express_fixed_price`. Ordinary
  job chat stays available. With `expressPriceLoweringEnabled` on, the owner
  can still lower the price in the unpaid Pay window before payment starts.
- `discussion` means at or above the limit. Keep the existing offer,
  counterparty consent and payment rules. The big-order queue may be staged
  separately.
- An absent mode preserves the previous flow, including open discussions and
  the separately gated Ask price path for a shop with no listed price.

## Client and shop

On a confirmed online installment, owning client and shop and Operations order
reads include an additive `heldPayment` object. Keep using the payment plan for
any remaining balance. A pending receipt alone does not indicate verified money.
Rider cash and counter collections never appear as money held by GRIDGO.

| Field | Meaning |
| --- | --- |
| `status` | `held`, `disputed`, `released`, `refund_pending` or `refunded` |
| `releaseDueAt` | Null until actual client handover, then the UTC expiry time |
| `releasedAt` | UTC time the complaint window actually closed, otherwise null |
| `releasedBy` | `client` for Got it, `timer` for expiry, otherwise null |
| `simulated` | True on marked test orders only |

Display paid and held by GRIDGO while held. Use the existing pickup PIN, hub
handout or rider delivery proof. Rider pickup and arrival at a hub do not start
the window. For a new governed order use exactly 24 elapsed hours from client
handover. Older orders keep their configured issue window. Got it calls
`POST /orders/:id/confirm`. This and expiry close the same window once and
record the release. The shop's proof, verification, collection cap and
Operations release checks still apply.

Report a problem with [the existing issue route](REFUNDS_AND_FAULT_API.md#problem-report-and-automatic-evidence)
strictly before expiry. The open report and linked claim block Got it and the
timer, even if someone releases the claim separately. Operations resolves the
issue and any remaining holds. Settlement excludes disputed work and refuses
to repeat an outstanding transfer instruction while disputed. Never send an
earlier preparation after a report. Reconcile an evidenced transfer already
sent before the report using its original paid time. Confirm unsent transfers
as unsent before preparing again.

## Shop failure

A paid decline, shop cancellation, home-printer give-back or staff-confirmed
shop lateness opens one full cancellation refund through
[the existing manual ledger](REFUNDS_API.md).

For missed dates, Operations or Super Admin must confirm the shop was late
through `POST /orders/:id/shop-recovery/start` with `cause: "late"` and a
reason. The [existing recovery eligibility checks](SHOP_RECOVERY_API.md) apply.
Neither a deadline passing nor a production warning opens a refund. Repeating
the confirmation returns the same recovery without creating another refund.
The dashboard and client should show the server's `heldPayment.status` and
refund record. Never infer a refund or a transfer from the clock.

The shop cannot pass the paid job to a replacement. Unpaid Express refusals
retain existing routing. Operations first decides a pending instant receipt.
Rejection without other verified funds closes the unpaid job. A pending
adjustment credit must finish before the full refund can occupy the order's
single active request slot.

The client's `refund_requested` notice uses the existing `orderId` to open the
order's refund card. It asks for a receiving QR and states the verified cash
still due after adjustment credits. A zero-cash remedy or unreconciled amount
does not prompt for a QR. The stored cancellation reason stays unchanged
because installed clients use it to identify the automatic refund.

The client supplies the receiving QR. Operations verifies it, settles the
entire outstanding verified collection with zero shop and rider obligation,
reserves one payer, and records the actual transfer and evidence. The client
sees `refund_pending` through approval and reservation. Only recorded payment
or completion of the existing no-cash remedy shows `refunded`. No partial
settlement, withdrawal or rejection of an automatic full refund is allowed.
Released obligations and reserved transfers still require reconciliation.
Use the [approved shop-fault advance process](REFUNDS_AND_FAULT_API.md)
for a protected shortfall. No automatic clawback or invented collection is
permitted. Test orders simulate the refund and create no real money records.

## Dashboard

Operations and Super Admin use `GET /ops/held-payments`. Results are private,
newest first. Optional `status` filters the payment status, `limit` defaults
to 50 (1–100), and `offset` defaults to zero. Invalid pagination returns
`400 invalid_held_payment_page`. The response is `{ items, total }`. Each item
includes the payment fields above plus `orderId`, `clientId`, `supplierId`,
`createdAt`, `confirmedInstallmentsMinor`, and these lists.

- `refunds[]` contains `id`, `kind`, `status`, `updatedAt`, `approvedMinor`
  and `paidAt`. Link to the existing refund desk for decisions and evidence.
- `disputes[]` contains `id`, `status`, `createdAt` and `resolvedAt`.
  Link to the issue desk for resolution.

The list excludes review data by default. Authorized staff may request
`includeReviewData=1`. Test Operations remains limited to review orders.
When the switch is off and no governed orders are visible, the route returns
`404`. Hide the list on older servers.
