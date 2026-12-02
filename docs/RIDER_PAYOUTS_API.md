# Rider payouts

A successful rider handover records prepaid delivery earnings in the same
transaction as the order and its evidence. The earning uses the order's
snapshotted rider share, including applied delivery fare changes and the
[commission-free uplift](RIDER_COMMISSION_FREE_API.md) when eligible. A handover
PIN follows the same completion path as a signed handover. A rider's completed
trip to the GRIDGO hub counts at drop-off, before the client collects.
The ledger starts with deliveries completed after this API is deployed.
Cash custody continues to use its existing ledger. Zero shares create no
transfer amount.

Amounts are integer Philippine centavos. Timestamps are ISO 8601 and the
settlement date and cutoff use `Asia/Manila`. Endpoints require Clerk access and
successful reads are private and non-cacheable. Multi-role accounts can send
`X-GRIDGO-Role` with the role used by the app.

## Schedule and holds

Rider preparation runs on the same lifecycle tick as shop settlement and uses
the same `shopMoney.payoutTime` from `GET /settings` (default `16:00`). Super Admin
can update it through the existing [shop money settings](SHOP_MONEY_API.md).
Riders have a batch every Manila calendar day, including weekends and holidays.
Each day's run snapshots its cutoff. A delivery completed strictly before that
cutoff is eligible. A delivery completed at the cutoff or later waits until the
next date. A late sweep uses the scheduled cutoff, and earnings from a missed
date remain eligible on the next run.

Each run has at most one payout per rider in its scope. Missing usable QR
details create a failed attempt. Staff can also record a failed transfer when
they have confirmed that no money moved. Both failures carry those earnings
into the next eligible day's batch. An unconfirmed pending transfer stays in
its original payout until Operations records its outcome. This prevents its
deliveries from appearing in a second pending transfer.

Open `damage` and `delivery` issues place the associated rider earnings on hold
while responsibility is being reviewed. A rider-fault finding holds an open
issue of any kind. An approved finding of another party's fault clears the
rider hold. Resolution or dismissal clears it regardless of the separate shop
claim. The next eligible daily run includes a subsequently cleared unbatched
earning. If a dispute opens after preparation, the pending payout remains at
its original amount and `blockedReason` becomes `rider_dispute_open`. Operations
can record payment when the hold clears, or record failure if no transfer went
through and carry the unaffected earnings forward. The original payout stays
in history. A later dispute never reverses a paid payout.

## Operations

| Method and path | Response |
| --- | --- |
| `GET /ops/rider-payouts` | `{payouts, nextOffset, date, cutoffAt, payoutTime, timeZone, nextCutoffAt}` |
| `POST /ops/rider-payouts/run` | Send `{}`. Returns `{run}` for today's due scope, or `{run:null}` before the cutoff. A retry returns the saved run. |
| `POST /ops/rider-payouts/:id/mark-paid` | Records a manual transfer using the exact prepared amount, a reference and an uploaded receipt. |
| `POST /ops/rider-payouts/:id/mark-failed` | Records a confirmed failure with an Operations reason. |

The list accepts `status=pending|paid|failed`, `limit` (default 50, maximum 100),
and `offset` (default 0). Use `nextOffset` for the next page. Results sort by
settlement date descending, then ID descending. Each row includes:

- `id`, `status`, `date`, `cutoffAt`, `createdAt`, and `simulated`.
- `rider: {id, name}`, `deliveryCount`, `amountMinor`, and
  `orders: [{orderId, completedAt, amountMinor, commissionFree, onHold}]`.
- `payoutAccount: {accountName, holder, version, qr}` or `null`.
  Use the private `GET /files/:fileId/download-url` with `qr.fileId`.
- `blockedReason` on a pending payout when there is an open rider dispute,
  a removed order, or an unusable QR. A non-null value blocks payment.
- `paidAt`, `reference`, `receiptFileId`, `failedAt`, `failureCode`,
  `failureMessage`, `failureReason` (staff note) and `decidedBy`.

The run object has `date`, `cutoffAt`, `createdAt`, `payoutCount`, and
`simulated`. Its count includes missing-QR attempts.

For a pending live payout, Operations sends the transfer manually. Upload
the transfer proof through `POST /files` with purpose `payout_receipt`
(JPEG, PNG or WebP). Use the resulting file ID in the same operator's request.

```json
{ "amountMinor": 17800, "reference": "TRANSFER-123", "receiptFileId": "file_123" }
```

On a confirmed unsuccessful transfer, send `{"reason":"Transfer rejected"}`.
Leave an uncertain transfer pending until its outcome is known. Both commands
return `{payout, replayed}`. An exact retry returns the same outcome. Conflicting
decisions return `409 rider_payout_closed`. The API checks the amount, current hold,
receipt ownership and reference reuse before it records payment. A receipt can
only be bound once. QR and receipt evidence stay private and pinned to the
payout. Only staff and the owning rider can open its receipt. The API prepares
records and records outcomes. Operators make each real transfer outside it.

### Review accounts

Test Operations reads and writes review payouts only. Requesting live IDs
returns the usual not-found response. Normal Operations and Super Admin lists
exclude review payouts unless `includeReviewData=1`. Normal staff's manual run
prepares the live scope. Test Operations' manual run prepares the review scope.

Review rows carry `simulated: true` and require that value in both decision
commands. Use a test QR and a test proof image for the production tester flow.
The review workflow records results for testing and must be performed without
an external transfer. Review orders use the regular snapshotted share because
they do not consume or earn the real commission-free incentive.

## Rider app

- `GET /me/rider-wallet` adds `wallet.payouts` with `toBePaid`, `onHold`, `paid`
  and `failed` totals (each has `amountMinor` and `deliveryCount`), the cutoff
  fields above, and `simulated`. **To be paid includes the failed subtotal** while
  those earnings wait for retry. The summary counts the current earnings scope
  of the account. Each eligible row in the existing `deliveries` array also
  carries `payoutStatus` (`to_be_paid | on_hold | paid | failed`), `payoutId`
  (null when unbatched), and `simulated`. Those fields are omitted for older or
  cash deliveries outside this ledger.
- `GET /me/rider-payouts` lists the rider's pending, failed and paid attempts
  using the same filters and paging as Operations. Use the row's `paidAt`,
  `reference`, `receiptFileId`, and `orders` for payment history
  and its `failureCode` and `failureMessage` for a deferred payout. Staff notes
  and payout destination details are private to Operations. The rider's own
  history retains its original review/live mark.
- `GET` and `PATCH /me/rider/payout-account` use the existing
  [consent and version handshake](RIDER_ONBOARDING_API.md). The new QR applies
  to the next payout prepared. Operations receives a notice when the rider
  changes the account. A payout already prepared keeps its original QR revision.
- The paid notification says “GRIDGO paid you ₱X for Y deliveries. Ref: ____.”
  Failed attempts use “We couldn't pay you today. Check your payout QR.”
  The detailed copy is in the private inbox. Realtime invalidations use the
  existing `payouts` resource.
- The existing `settings.cash.enabled` flag still controls cash checkout and
  Wallet top-ups. Keep the top-up controls hidden while it is off.
