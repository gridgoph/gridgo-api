# Shop balances and daily settlement

Refs gridgoph/gridgo-api#416. Issue report 4EF1D71D. This is the API contract for supplier app and dashboard follow-ups. All amounts are safe-integer PHP centavos. All supplier profiles, including home printers, use their supplier membership as the ledger counterparty. Staff and managers cannot read Money; selected-shop headers work for delegated Owners.

## Schedule and policy

Shops earn around the clock. At 16:00 Asia/Manila on a business day, the lifecycle creates one durable settlement run. Operations may also request the due run with `POST /ops/shop-money/run` and `{}`. A retry returns the same run; before the cutoff or on a non-business day the result is `run: null`. A delayed run uses the current balances. Unpaid amounts and amounts below the minimum remain in the next business day's calculation.

The run is a review list, not a receipt or a bank transfer. The team prepares a shop's current eligible items, verifies its frozen receiving QR, sends one combined transfer outside GRIDGO, then records that transfer. GRIDGO bears transfer fees; no fee is subtracted from the shop's balance. Automatic payouts remain deferred to the payment gateway work.

The additive `shopMoney.missedJobPauseEnabled` switch defaults OFF in every
environment and is included in the supplier app's `GET /settings` shop money
projection. Only Super Admin may change it; the same version, reason and audit
requirements apply. Missed offers count and notify while OFF but cannot create
a missed-job pause. See [weekly settlement and availability](SHOP_WEEKLY_SETTLEMENT_API.md#release-controls)
for its independent release controls.

Super Admin edits the existing versioned `PATCH /settings` with a reason:

```json
{
  "expectedVersion": 12,
  "reason": "Reviewed settlement policy",
  "shopMoney": {
    "payoutTime": "16:00",
    "minimumMinor": 10000,
    "payDeadline": "18:00",
    "reminderTime": "17:00",
    "bonusRateBps": 2000,
    "bonusDays": 7,
    "bonusCapMinor": 50000,
    "businessWeekdays": [1, 2, 3, 4, 5],
    "holidays": [],
    "extraBusinessDates": []
  },
  "riderCommissionBps": 8000
}
```

Times are Manila `HH:mm`; cutoff < reminder < deadline. Weekdays use Sunday=0. Calendar exceptions use real `YYYY-MM-DD` dates; an extra business date overrides a holiday. Partial money settings preserve omitted values. The migration's `launchedAt` is an immutable eligibility boundary: pre-release commitments are not retroactively awarded a launch bonus. Fresh seeded settings record their launch boundary when seeded. Operations retains only its existing permission to change the dispatch-offer timeout.

## Supplier app

- Owner `GET /me/shop-money?period=week|month` returns `balances`, `policy`, `jobs`, `history`, `earningsByDay`, `paymentMethods` and `payGridgo`. Default period is month. History additionally accepts `from` (ISO timestamp), `kind`, `orderId` and `method`. Period filters do not change the all-time balances. Payment-method charts count jobs; a mixed voucher/QR job contributes to both method categories.
- `balances.owedMinor` is **GRIDGO owes you**; `owingMinor` is **You owe GRIDGO**. `netMinor` is their difference. `paidMinor` counts actual outgoing cash, excluding recovery offsets. `nextPayoutAt` is the next business cutoff. `overdue` and `paused` describe the Pay GRIDGO new-order hold. Independent verification, standing, shop-open and service eligibility still apply.
- `jobs` supplies the order ID, creation time, shop pay, client payment methods, daily/staged tag and launch bonus. Ordinary owning-supplier order reads also expose `clientPayment` and `shopLaunchBonus`; clients and riders never receive the bonus. Staff receive their existing minimized work projection.
- `clientPayment.methods` (fixed when the client pays; an accept-first Express client chooses after the shop accepts) is an array of `in_app_qr`, `cash_to_rider`, `voucher`, `counter_cash`. It changes only when the client chose counter cash, did not pay it, and the order moved to another shop or was paid by QR. A mixed voucher/QR order has both methods. Each persisted job/order retains this fact independently of later debt repayments. `clientPayment.settlement` is `daily` for Express or `staged` for Regular.
- The bonus is 20% of the accepted shop pay for commitments strictly within seven elapsed days of that supplier's first order, with a lifetime PHP 500 cap per shop. Each job snapshots its amount/rate/window/cap; later settings do not rewrite it. Cancelled unpaid bonuses are voided. It is a separate GRIDGO-funded entitlement, payable when the principal's final stage is eligible or, for collected cash, the delivered job is clear of holds. It counts toward online verification exposure. Regular 40/35/25 shares are unchanged.
- New `bonus_award` entries record `data.shopPayMinor`. A change in accepted shop pay appends a signed `bonus_adjustment` to the same shop and order. Each entry records the resulting bonus in `data.amountMinor`. In API history these changes use the existing `bonus_award` category with `adjustment: true` so installed apps include them in earnings. Sum the signed deltas for earnings. The original rate, eligibility and cap apply, with other jobs’ allocations left intact. The job, transfer and cancellation use the latest amount. A reserved or paid bonus is frozen. Awards without the pay snapshot keep their original amount even if the order is repriced later.
- A `payGridgo` sheet contains `requestId`, `amountMinor`, unique `reference`, `deadlineAt`, `qrImageUrl`, and `confirmation: "manual"`. Show the supplied amount/reference beside GRIDGO's existing QR Ph. The platform QR is static; this API does not encode a dynamic payment instruction or claim automatic bank confirmation. A refreshed amount reflects recovery already applied from other payouts.
- Keep the receiving-QR screen on the existing `/me/payout-account` flow. A prepared daily transfer locks QR edits until paid or explicitly confirmed unsent.

Gross entitlements and actual payouts are distinct journal events. Work not yet eligible for release remains in the owed balance and does not enter the actionable daily transfer amount. Recovery is deducted before the minimum is applied. A zero-cash full recovery offset may settle without an external transfer or invented receipt. Independent holds never become a new permission to send money.

Delivery-only and cheaper-shop adjustment credits preserve unpaid shop principal. A `fulfilled_with_refund` settlement replaces the original unpaid stages with the agreed remainder; the retained accepted-job bonus becomes payable after that remainder is paid or included in the same daily transfer, subject to independent holds. Financial writes synchronize the journal; lifecycle backfill initializes historical entries separately from unrelated request maintenance.

## Dashboard

All routes below are Operations/Super Admin, except the per-shop rollout switch, which is Super Admin only.

1. `GET /ops/shop-money` reads every shop's owed/owing/net/paid/overdue/paused balances, the latest 31 runs and latest 100 prepared transfers with current status. `GET /ops/shop-money/shops/:supplierId` returns exactly the owning shop's balances/history/chart data. Ordinary private file reads remain role-scoped.
2. `POST /ops/shop-money/run` obtains the due run. Its `data.shops` lists `availableMinor`, `amountMinor`, `rolloverMinor`, eligible item keys and held reasons. Claim, refund, production proof, collection, verification cap, recovery and two-open-Regular-job rules are evaluated together. Existing unresolved preparations are excluded from another actionable list.
3. Before sending, `POST /ops/shop-money/runs/:runId/shops/:supplierId/prepare` with `{}` rechecks the selected items and minimum, freezes the current payout account, and reserves each underlying item through the existing verification ledger. The response's `transfer.id`, `data.netAmountMinor`, `data.items` and `data.payoutAccount` are the instruction to review. Only its payer receives a replay of that actionable instruction. Another operator gets `verification_payer_required`. Never send from a run preview alone.
4. After the actual combined transfer, `POST /ops/shop-money/transfers/:transferId/confirm` takes exact `amountMinor`, `fundsSentConfirmed: true`, actual ISO `paidAt`, `reference`, a ready owned `payout_receipt` `receiptFileId`, and `reason`. It records all frozen stages, supplements, settlement remainders and bonuses atomically. Positive transfers require evidence. Exact amount/reference retries return `replayed: true`; a changed completion is refused. A zero-cash offset instead requires `amountMinor: 0`, `offsetConfirmed: true`, `paidAt` and `reason`, with no receipt/reference.
5. An uncertain transfer uses `/unknown` with `reason`. It stays reserved and must never be resent. After positively checking that no money moved, `/cancel` requires `noFundsSentConfirmed: true` and `reason`. The frozen attempt is retired; its unpaid balance rolls into a later run. Payer or Super Admin may reconcile. Recording an already-sent evidenced transfer remains possible if an independent hold arose afterward; it leaves that hold in place. A zero-cash offset rechecks its release gates.

Existing individual `/orders/:id/milestones/:code/prepare`, `/release`, reservation reconciliation and refund supplier-payout routes remain compatible. Do not use them to send a second transfer for a batch's reserved items. Unknown attempts retain the same evidence/reconciliation contract as [supplier verification](SUPPLIER_VERIFICATION_API.md).

Batch preparation uses a batch-only payer identity in the canonical reservations, so a historical API cannot return an independent ready instruction for a constituent item. Database guards also prevent a historical privileged writer from partially recording or cancelling that batch. The updated daily desk authorizes its complete recording/cancellation within the existing transaction; normal unclaimed legacy payouts remain compatible.

## Pay GRIDGO and future counter cash

Counter cash remains off for every shop by default. `PATCH /ops/shop-money/shops/:supplierId/policy` takes `expectedVersion` (initially 0), `counterCashEnabled`, and `reason`. Enabling requires a verified supplier and the platform receiving QR to be configured. This preserves the existing new-cash verification boundary. This switch prepares financial collection and new-order holds; it does not add a client checkout option or change Express's existing all-online payment policy.

**Accept-first Express cash at pickup** is the first client path to `counter_cash`. It is offered only when the platform `cash.enabled` switch and this shop's `counterCashEnabled` are both on, and never for a home printer. The client chooses it after the shop accepts, before any money moves; `clientPayment` is fixed at that choice. The shop's pickup PIN entry with `cashReceived: true` confirms the cash and records the same once-only counter entry described next, keyed `counter:<orderId>`. The staff route then replays it instead of recording twice. See [Express](EXPRESS_API.md#accept-first-express-send-accept-then-pay).

### Cash the shop already has

When the client pays the shop in cash, the shop keeps its share and owes GRIDGO only the service share. GRIDGO never sends that share, whether the order is a solo or a group pickup. One rule (`shopPaidInCash` in `src/shop-payment-method.js`) decides this for balances, settlement runs and every payout route. It checks in this order:

1. A cash delivery (`cash`) is always paid in cash.
2. A confirmed first payment decides by its `confirmationSource`: only `counter_cash` is cash.
3. Before that, the method chosen last decides: `paymentMethod: "qr_manual"` is not cash. Otherwise `paymentMethod` or `clientPayment.methods` naming `counter_cash`, or an Express `paymentRelease.method` of `cash_at_pickup`, is cash.

A cash choice belongs to the shop that would have taken the cash. If the order moves to another shop before any cash was paid, the choice is cleared and the client chooses again: `paymentMethod` is absent, `clientPayment.methods` no longer names `counter_cash`, and `expressOrder.paymentRelease` is gone. A client who then pays GRIDGO by QR gets held-payment protection, the new shop is paid normally, and a receipt above the instant limit waits for Operations before printing starts. Orders saved with the older facts are read the same way and corrected when they next change.

Preparing or recording such a share returns `409 shop_paid_in_cash` with a `message` for staff:

```json
{ "error": "shop_paid_in_cash", "message": "This order is paid to the shop in cash, so the shop already keeps its share. Do not send a payout for it." }
```

This covers the milestone `prepare` and `release` routes, the change to `payout_released`, and `supplier-payout-prepare` and `supplier-payout` on a refund settlement. Show the message and do not retry.

Still allowed: the launch bonus, which is GRIDGO's own money; replaying a share already recorded as released; and `payout-reservations/reconcile` or `cancel` for a transfer prepared before this rule, so money that really moved stays on record. A zero-net offset batch prepared before this rule that holds such a share cannot be confirmed (`409 shop_paid_in_cash`), because confirming it would clear the shop's fee debt; use `/cancel`, as no money moved. The rider's own cash payment to the shop on a cash delivery is unchanged.

#### Extras the client paid online

A cash order can carry extras (`change-requests`) that the client paid online. GRIDGO holds that money, so it owes the shop the extra's `principalMinor` and keeps its `feeMinor`. The cash base never becomes part of this.

- **Owed** from the moment Operations confirms the extra's payment: `owedMinor` goes up by exactly that principal. An unpaid, unconfirmed, rejected or declined extra, and an unpaid extra on a cancelled order, is owed nothing. Extras confirmed before this rule become owed at the next balance update; no data change is needed.
- **Paid** by the normal settlement run and transfer, as item `change:<orderId>:<changeId>`. The fee debt is netted from it like any other item. `/orders/:id/milestones/:code/prepare|release` stays `409 shop_paid_in_cash`, because it would pay the base.
- **Waits** for the plan's last share: the handover (plan 4 and cash deliveries), or the closed issue window (plans 1 and 2). Until then the run lists it in `held` as `delivery_required` or `issue_window_open`. Claims, disputes, refund requests, `payoutHold` and an open cash incident hold it as `payout_held`; a supplier pause, the payout cap and review data apply as usual. On a cash delivery an onboarding shop must be verified first (`cash_supplier_verification_required`).
- **Refunds**: a settlement replaces the unpaid extra. Its shop remainder is payable only when the extra money GRIDGO still holds covers all of it: confirmed extras, less refunded principal, paid extras and other paid remainders. A remainder one centavo larger would include the cash base and stays `409 shop_paid_in_cash`.
- **Shop**: the shop named on the extra is the one owed. An order cannot move to another shop after an extra was paid. An older extra that names another shop is owed to nobody automatically; Operations decides.
- **Once only**: one `order_change_payouts` row per extra. An extra paid through an older release of the base is already settled and is not paid again.

For a future checkout that has already snapshotted `counter_cash`, staff may `POST /ops/shop-money/shops/:supplierId/counter-cash` with `orderId`, the exact sale `amountMinor`, `cashReceivedConfirmed: true` and `reason`. It records the snapshotted GRIDGO service share once in the same recovery ledger used for payout netting. During the supplier's snapshotted launch week that counter service share is waived. It cannot reclassify an online order as counter cash.

At a business cutoff a negative shop net creates one Pay GRIDGO request. The 16:00 settlement notice and 17:00 unpaid reminder use the existing durable inbox/outbox, with copies to every current Operations and Super Admin membership. Reminders and overdue events are durable and deduplicated across retries/restarts.

At the snapshotted 18:00 deadline, shared matching/checkout eligibility pauses new orders while the request is unpaid. Accepted work can finish. The team checks the actual incoming bank receipt then calls `POST /ops/shop-money/payments/:requestId/confirm` with the current exact `amountMinor`, actual bank `reference`, and `reason`. Confirmation reduces recovery debt, audits and notifies, and immediately lifts this new-order hold. Exact retries do nothing twice. An overlapping prepared recovery must be reconciled first to avoid collecting the same debt twice. Full payout recovery also closes the request. Other standing/verification/claim holds remain independent.

Disabling future counter cash preserves every issued request's original deadline and overdue hold. Confirmation or full recovery clears that hold even while counter cash is disabled; re-enabling the switch never restarts the deadline.

There is no payment gateway account, credential or webhook integration in this change. Pay GRIDGO is manually confirmed until that integration is available. Supplier app, rider app and dashboard screens remain separate releases.

## Rider app

Continue reading the existing dispatch offer/order fields `riderCommissionBps`, `riderPayoutMinor`, `platformDeliveryShareMinor` and existing rider earnings/wallet routes. New commercial commitments use the configured 8000 bps share: PHP 89 fare = PHP 71.20 rider pay. Existing accepted delivery/order/job rate snapshots remain unchanged, including legacy full pass-through and 85% terms. Cash custody and wallet offsets retain [their existing contract](CASH_ON_DELIVERY_API.md). No rider mutation or new provider is required for this rate update.
