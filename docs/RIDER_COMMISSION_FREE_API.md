# Rider commission-free period

Source: report `0B4E7B07`. This is an API contract; companion rider and Admin screens ship separately.

## Release control

`riderCommissionFreeEnabled` is a Super Admin setting, changed through the existing
`PATCH /settings` with `expectedVersion` and `reason`. Operations cannot change it.
It defaults **off in production** (also when `NODE_ENV` is unset), and **on only
with explicit `NODE_ENV=development` or `test`**. A saved boolean overrides that
default. Enabling the production benefit requires the release owner's approval
to give up GRIDGO's delivery commission. This change does not enable cash checkout.

Dates are recorded on the first successful delivery even when the benefit is off.
Enabling or disabling the setting never resets, pauses or extends those dates,
and never changes an already completed delivery's payout.

## Signed-out Welcome screen

`GET /rider-commission-free` requires no session and returns only the effective
release switch, with `Cache-Control: no-store`:

```json
{ "riderCommissionFreeEnabled": false }
```

The rider app's Welcome screen should read `riderCommissionFreeEnabled` from
this route and show the first-delivery benefit copy only when it is `true`.
On a failed request or an older API without this route, hide the offer. The
switch uses the same saved value and environment defaults as authenticated
commission-free state. It is read on every request, so Super Admin changes take
effect without an API restart. Missing settings default off in production or
when `NODE_ENV` is unset. This read never creates settings or starts a period.

The seven-day display length is fixed by the existing period policy, not a
setting. This public response contains no other settings, rider dates, identity,
rates or money. `GET /settings` stays authenticated; writes stay Super Admin only.
After sign-in, continue using the private routes below for each rider's state.

## Dates and identity

Sign-up, document submission and approval do not start the period. The first
successful `POST /dispatch/:id/delivery` starts it, including a rider's completed
trip to the pickup hub. A failed or retried handover cannot consume another period.
Riders approved through document review qualify on the same terms as other riders.
Review-data deliveries do not consume or earn the real incentive.

`commissionFreeStartDate` is the Manila date of that first completion.
`commissionFreeEndDate` is an ISO timestamp for the end of the date seven days
later: a November 27 start ends December 4 at `23:59:59.999+08:00`
(`2026-12-04T15:59:59.999Z`). Completion at the next Manila midnight is outside
the period. The first date and the final date are both included. The display day
starts at 1, changes at Manila midnight and is capped at 7 on the final date.

One permanent database row is keyed by a SHA-256 digest of the verified Clerk
subject, independent of rider profiles, approval cases and memberships. Removing
and enrolling the rider role again with the same Clerk identity cannot restart
it. There is no extension/reset endpoint and dates are immutable in PostgreSQL.
This does not identify two different Clerk accounts as the same person or link
identities by email or document details.

Migration `1795812000000_rider_commission_free` backfills the earliest retained
historical delivery date for each identity, so existing riders do not receive a
fresh period merely by upgrading. It does not rewrite historical payout amounts.

## Completion snapshots

Checkout and dispatch continue to snapshot the configured `riderCommissionBps`
as the normal rate, including cash checkouts. No 80/20 cash rate is forced.
On successful completion while the setting is enabled and the period is active,
the order and its jobs receive a one-time `riderCommissionBps: 10000` uplift.
The owning rider and Operations/Super Admin can read `riderCommissionFree`:

```json
{
  "version": 1,
  "completedAt": "2026-11-27T01:00:00.000Z",
  "previousRateBps": 8700,
  "commissionFreeStartDate": "2026-11-27",
  "commissionFreeEndDate": "2026-12-04T15:59:59.999Z"
}
```

Clients and shops receive neither that snapshot nor the rider split. The client
fare and supplier principal do not change. Applied delivery-pin fare adjustments
also pay 100% to the rider. A paid redelivery uses its separate leg snapshot and
does not rewrite the original delivery's earnings.

After expiry, ordinary deliveries retain their normal configured rate snapshot.
Changing settings applies the new rate to new checkouts; it never reprices a
past payout. An offer/acceptance may precede expiry, so the incentive is decided
at successful completion rather than promised at checkout or acceptance.

## Cash custody

Commission-free means **100% of the delivery fee**. GRIDGO's delivery share is
zero. Client service fees and any shop production deduction collected on behalf
of GRIDGO remain separate custody obligations and still debit the wallet.

Cash acceptance and collection preserve their original immutable reservation and
custody journals. Successful delivery records a separate, idempotent
`commission_free_credit` for only the original delivery commission. This works
whether collection was committed earlier or recorded in the delivery transaction.
The credit, final split, period, audit, notifications and signed handover commit
atomically. A failed handover earns no credit. Cash reconciliation verifies both
the original movements and the exact offset; prior cash journals are never edited.

For a PHP 89 fare at 87% and a PHP 4.50 service fee: normal custody is PHP 16.07,
completion credits PHP 11.57, net custody is PHP 4.50, and rider fare earnings are
PHP 89. A no-show without successful delivery does not start the period or receive
this credit. Prepaid redelivery settles its own final share directly.

## Read-only state and wallet rows

| Route | Access | Result |
|---|---|---|
| `GET /me/rider-commission-free` | Rider membership, including pending approval | `{commissionFree}` |
| `GET /ops/riders/:userId/commission-free` | Operations/Super Admin | `{commissionFree}` for a rider membership |
| `GET /me/rider-wallet` | Approved rider | Existing wallet plus `wallet.commissionFree` and `deliveries` |

The new reads use private/no-store responses. There are no corresponding writes.
Missing riders return `404 rider_not_found`; other roles receive `403 forbidden`.
Clerk subjects, person digests and document IDs are never projected.

```json
{
  "enabled": true,
  "state": "active",
  "commissionFreeStartDate": "2026-11-27",
  "commissionFreeEndDate": "2026-12-04T15:59:59.999Z",
  "timeZone": "Asia/Manila",
  "totalDays": 7,
  "day": 1,
  "riderCommissionBps": 10000
}
```

`state` is `before_first_delivery`, `active`, or `ended`. Before the first
delivery, both dates are `null` and `day` is 0. `enabled` must be true before an
app advertises the benefit. When disabled or ended, `riderCommissionBps` in this
status object is the current configured normal rate, rather than a past order's
rate. Start and end remain available to Admin for view-only display.

`deliveries` contains the latest 100 completed trips, newest first. Each row has
`orderId`, `completedAt`, `deliveryFeeMinor`, `riderCommissionBps`,
`riderPayoutMinor`, `gridgoDeliveryShareMinor`, `commissionFree`,
`serviceFeeCustodyMinor` and `shopDeductionCustodyMinor`. A paid-redelivery row
also includes `redeliveryId`. All amounts are integer PHP minor units. The rider
app can show “GRIDGO share ₱0” from `gridgoDeliveryShareMinor` while listing
the other two custody amounts separately. Existing cash `activity` also includes
the positive `commission_free_credit`, with its `orderId` and normal balance deltas.

## Reminder

The lifecycle sweep queues one durable `rider_commission_free_ending` inbox event
on the Manila calendar day before the end date, plus an inbox row for every
current Operations/Super Admin membership. It uses the existing transactional
`save()`/outbox boundary and post-commit retry transport. No request sends pushes
directly, and push failure cannot fail a delivery.

The rider push uses fixed copy: “Your commission-free period ends tomorrow” and
the 11:59 PM Manila end-time explanation. Push data contains only the normal
`notificationId`, `type` and `at`; dates, identity details and money stay in the
authenticated API. The database queue marker prevents duplicate reminders across
replicas or restarts. A server offline for the entire reminder day does not send
a misleading “tomorrow” notice after that day.
