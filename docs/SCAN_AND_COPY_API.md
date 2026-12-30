# Scan and Copy API (`scan_copy`)

Contract for paper-original print orders (tracker item 66.0, issue `gridgoph/gridgo-client#714`).
Implementation: `src/scan-copy-settings.js`, `src/scan-copy.js`, migration `1797600000000_scan_and_copy.js`.

## Platform switch and Admin controls

Each route requires current membership for the selected role, even if an
older app omits the role header. Service configuration also checks membership
when client booking is disabled. Missing membership returns 403.

Everything client-facing sits behind `settings.scanAndCopy`:

```json
{
  "enabled": false,
  "minimumScanFeeMinor": 500
}
```

- `GET /settings` exposes `settings.scanAndCopy`.
- `PATCH /settings` (Super Admin only, with `expectedVersion` and `reason`) edits `scanAndCopy.enabled` and `scanAndCopy.minimumScanFeeMinor` (integer PHP centavos `>= 0`).
- While `scanAndCopy.enabled` is `false`, client routes (`POST /scan-copy/shops`, `POST /scan-copy/orders`) return `404 not_found`, and existing Express, regular, and Add products flows remain completely unchanged.

### Per-service Admin switch & order filter

- `GET /ops/scan-copy/services` (`ops_admin` / `super_admin`): lists `add_products_services` with `scanAndCopyEnabled`, `minimumScanFeeMinor`, and `originalSizes`.
- `PATCH /ops/scan-copy/services/:serviceId` (`ops_admin` / `super_admin`): `{ expectedVersion, scanAndCopyEnabled, reason }`.
- `GET /orders?paperOriginal=true|false`: filters visible orders by `orderType === "scan_copy"`.
- `GET /ops/scan-copy/orders?status=...`: paginated staff list of paper-original orders (excludes `reviewData` unless `includeReviewData=true`).
- `GET /ops/shops/:supplierId/scan-copy-services`: inspects a shop's configured Scan & Copy services.

## Shop Scan & Copy service settings

Stored in `supplier_scan_copy_services` (unique per `(supplier_id, supplier_service_id)`). Owner and shop managers may read/edit; staff are refused (`403 shop_owner_required`).

- `GET /me/scan-copy-services`: returns all of the shop's `supplier_services` with their Scan & Copy settings and platform `minimumScanFeeMinor`.
- `PUT /me/scan-copy-services/:supplierServiceId`:
  ```json
  {
    "enabled": true,
    "maxScanWidthMm": 610,
    "scanFeesMinor": { "a4": 1000, "a3": 1500, "a1": 4000, "20x30": 3500, "24x36": 4500 },
    "expectedVersion": 1
  }
  ```
  - Enforces `maxScanWidthMm` in `100..2000`.
  - Every configured fee must be `>= settings.scanAndCopy.minimumScanFeeMinor` (`400 scan_fee_below_minimum`) and every standard size in `scanFeesMinor` must fit within `maxScanWidthMm` (`400 scan_fee_exceeds_max_width`).
  - Supported original sizes: `a4` (210 mm), `a3` (297 mm), `20x30` (508 mm), `a1` (594 mm), `24x36` (610 mm), `other` (`null` / optional `customWidthMm`).

## Pricing formula (never Express)

All arithmetic uses integer PHP centavos checked within safe-integer range:

1. `totalPrints = sheets * copies`
2. `scanTotalMinor = scanFeePerSheetMinor * sheets`
3. `printTotalMinor = printUnitPriceMinor * totalPrints`
4. `supplierSubtotalMinor = scanTotalMinor + printTotalMinor`
5. `serviceFeeMinor = serviceFeeMoney(supplierSubtotalMinor, feeSchedule(settings, at))` (GRIDGO's usual bracket/flat schedule, minus organization discount if applicable; **never** Express schedule v3)
6. `totalMinor = supplierSubtotalMinor + serviceFeeMinor + deliveryFeeMinor`

Client projections receive fee-inclusive totals (`clientItemSubtotalMinor`, `totalMinor`) and never raw shop payouts or fee breakdowns.

## Client discovery and booking

- `POST /scan-copy/shops` (client, requires `scanAndCopy.enabled === true`):
  - Filters to eligible non-home partner shops with Scan & Copy enabled, Admin service enabled, `maxScanWidthMm` fitting the original, and a valid scan fee `>= minimumScanFeeMinor` plus live print pricing.
- `POST /scan-copy/orders` (client, requires `scanAndCopy.enabled === true`):
  - Creates a `scan_copy` order (never Express, payout plan v2, 100% upfront online QR payment; cash refused with `409 scan_copy_online_payment_required`).
  - A receipt used on another order returns `409 payment_proof_already_used` or `409 payment_reference_already_used` ([one receipt proves one payment](ORDER_MATCH_API.md#one-receipt-proves-one-payment)).
  - Supports `Idempotency-Key` header and `expectedTotalMinor` price-lock check (`409 scan_copy_price_changed`).
  - Supports `timingMode: "asap"` (shop sets same-day ready time after drop-off) or `scheduledDate: "YYYY-MM-DD"` (from "Plan it for later"; the day stays).

## Drop-off, counter correction, handover and lifecycle

1. **Payment confirmation** (`POST /orders/:id/payments/initial/confirm`):
   - Mints a shop-unique 4-digit `dropOffCode` (visible to owning client and Operations/Super Admin; **withheld** from the shop).
   - Skips digital artwork QA (`order.state = "payment_authorized"`, `scanCopy.status = "awaiting_dropoff"`).
   - Starts the 3-day `dropOffDeadlineAt`.
2. **Original received** (`POST /orders/:id/scan-copy/original-received`, supplier owner/manager/staff or ops):
   - Verifies 4-digit `dropOffCode` in constant time (5 wrong attempts lock for 15 minutes, `429 scan_copy_dropoff_code_locked`).
   - Starts the ready time from drop-off (`readyAt`, `readyInMinutes`, or default turnaround; keeps `scheduledDate` when planned) and transitions to `production`.
3. **Counter size/sheet correction**:
   - Shop proposes via `POST /orders/:id/scan-copy/correction` (`{ dropOffCode?, originalSize, sheets, reason }`). Scanning/printing is blocked while pending (`409 scan_copy_correction_pending`).
   - Client responds via `POST /orders/:id/scan-copy/correction/respond` (`{ correctionId, expectedVersion, decision: "approve" | "decline", destination? }`):
     - **Price up**: creates an `order_changes` top-up (`pending_payment`); scanning starts once the client submits proof and Operations confirms.
     - **Price down**: applies immediately, lowers unpaid shop payout stages, and reserves a non-stopping `kind: "scan_copy_correction"`, `disposition: "price_adjustment"` refund credit for Operations manual transfer.
     - **Decline**: restores prior state without altering the order.
4. **Ready & Handover (`Original returned` required)**:
   - Shop marks ready via `POST /orders/:id/scan-copy/ready` (or `POST /orders/:id/transition` to `ready_for_dispatch`), opening the 30-day unclaimed-original tracking window for pickup orders.
   - **Pickup**: `POST /orders/:id/scan-copy/handover` requires `{ originalReturned: true }` (`409 scan_copy_original_return_required` otherwise).
   - **Delivery**: the original returns in the same package; `POST /dispatch/:id/delivery` requires `originalReturned: true` (`409 scan_copy_original_return_required` otherwise).
5. **Shop scan deletion on close**:
   - Whenever the order reaches `completed`, `payout_released`, or `cancelled`, `scanCopy.scanDeletedAt` is stamped, any attached `scan_copy_scan` files are marked `delete_pending`, the shop is notified (`scan_copy_delete_scan`), and the event is audited. Shops may also record explicit local deletion via `POST /orders/:id/scan-copy/confirm-scan-deleted`.
6. **Automated lifecycle sweeps**:
   - **No drop-off (3 days from `paidAt`)**: reminders on day 1 and day 2; day 3 auto-cancels the order and opens a non-rejectable, full-collection pre-production refund request (`shopEntitlementMinor = 0`, `riderEntitlementMinor = 0`).
   - **Unclaimed originals (30 days from `readyAt`)**: client reminders on day 7 and day 21; day 30 notifies client, shop, and Operations without forfeiting the order.

## Paper and prices preview

The [Paper and prices preview](PAPER_PRICES_API.md) shares service-line scanner rows with these routes. The preview adds A2, A0, 30x40 and 36x42 originals and checks the requested output against approved rates and equipment. Older scanner editors preserve the extra fees.

In preview, discovery, booking and assignment use the same approved output
selection. For Plans with declared layouts, a fitted copy requires
`fit_to_paper` and a true-scale copy needs an actual-size layout. A conflict
between `trueScale` and `layout` returns 400 `invalid_scan_copy_request`.
Older listings with no layout declaration keep their existing eligibility.
For documents with no Express matrix, the print unit price includes the
selected catalogue option modifiers. A zero scan fee is valid when the
minimum is zero. Removing a fee makes that original unavailable. These
checks leave the frozen print price and scan fees of existing orders intact.

A preview Plans order with a chosen layout returns that exact value in
`scanCopy.layout` and the line's `structuredSpecSnapshot.layout`, alongside
`trueScale`. Keep `actual_size_centered`, `actual_size_original_position`
and `fit_to_paper` distinct when printing. A scale-only choice and earlier
orders have no inferred placement.

### Preview handoff checks

A stored `scanCopy.paperPreview` requires a current approved scanner and
matching print capability at the booked shop when Operations confirms
payment, when the original is received, and before a correction releases
printing. This includes the precise placement, original width and output
size. The server checks the corrected original where applicable. A price
change never recalculates a booked charge. Turning off design preview or
removing enrollment leaves these checks in place for stored preview jobs.

If support is lost, confirmation still records the verified amount once.
Before production the order enters shop failure recovery with
`scanCopy.status: "ops_review"` and `shopRecovery.holdReason: "paper_unavailable"`.
The server clears the drop-off code and deadline, stops the no-show
timer and withholds the job and production instructions. A real collection
enters the existing full refund process, including any verified correction
difference. Operations must still reconcile and record the refund. Test
orders stay simulated. A shop or Operations handoff that detects the loss
returns 409 `paper_unavailable` after recording the hold. Invalid code
attempts do not trigger recovery. A correction that cannot be approved
when the booked job has also lost support is archived as `unavailable`.
A pending change to work already in
production requires Operations review and preserves recorded custody.
Orders without stored preview terms keep the existing handoff rules.

### Unavailable counter corrections and custody

When a proposed correction is unavailable, the server also checks the
booked original. Losing support for both records the same hold as a failed
handoff and returns 409 `paper_unavailable`. Losing only the proposed
option leaves the booking in place. A client decline records the answer
and checks the booked original before restoring work. An incompatible
booking returns the same 409 with the hold saved. Invalid codes, stale
answers and unauthorized attempts cannot start recovery.

During a preview paper hold, the assigned shop's active owner receives
the `scan_copy_paper_unavailable` stop-printing warning while the shop
still has the original. The recipient is the owner account in the active
membership, even if a manager registered the shop under a different ID.
Inbox and push delivery recheck that same account's current ownership and
custody. Transferring ownership does not forward an earlier notice.
Inbox and stream return only fixed safety copy and notice metadata. Push retains its private presentation. Neither
includes an order link, order details, customer information or money.
The warning requires current shop owner access in the correct shop and
role. It grants no rights to jobs, orders, changes or files. Staff and
shared PIN sessions do not inherit the owner's notice. Returning the
original, closing the order, changing the assigned shop or losing access
ends visibility. A refund request or its withdrawal leaves custody with
the same shop. Withdrawal returns the held copy to Operations review.
