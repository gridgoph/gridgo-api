# Invite a friend

Server contract for api#596. A client shares their GRIDGO link; a friend who
signs up with the link's code is counted under **Downloaded**; the friend's
first confirmed, self-paid order gives **both** people one invite voucher,
valid 30 days. Installs alone earn nothing. Money is integer PHP centavos.

The client screens, the dashboard page and the link page are separate tasks
that build on this contract.

## Release switch and settings

| Setting | Default | Who writes |
| --- | --- | --- |
| `inviteFriend` | `{"enabled": false}` | Super Admin, `PATCH /settings` |
| `inviteLinkBaseUrl` | `null` | Super Admin, `PATCH /settings` |

Both use the existing `expectedVersion` and `reason` handshake and are
returned by `GET /settings` to every role.

- `inviteFriend` follows the other release switches (`src/release-switches.js`).
  Off, `GET /me/invite-friend` answers `{"serverTime":"…","enabled":false}`,
  both client `POST` routes answer `409 invite_friend_off`, and no referral is
  awarded. Existing routes, including `/me/founding-tester`, are unchanged, so
  older apps see no change. Staff can still read the list and cancel while it
  is off (for the one-time mapping review below).
- `inviteLinkBaseUrl` is the address the invite link uses: null, or an HTTPS
  address up to 2,048 characters with no credentials, no `#fragment` and no
  `code` query parameter. The link is that address with `code=<code>` added to
  its query, for example `https://<gridgo address>/invite?code=3F2A…`. While it
  is null, `link` is null and the app should disable Share and Copy link.
  Errors: `400 invalid_invite_link_base_url`, `400 invalid_invite_friend_settings`.

The release waits on the chosen GRIDGO address: set `inviteLinkBaseUrl`, review
the mapping list, then turn `inviteFriend` on. No code change is needed.

## Client routes

All need a Clerk session and a client membership (`403 forbidden` otherwise)
and answer `Cache-Control: private, no-store`.

### `GET /me/invite-friend`

```json
{
  "serverTime": "2026-12-11T00:00:00.000Z",
  "enabled": true,
  "code": "3F2A9C0B1D2E3F4A5B6C7D8E",
  "link": "https://example.test/invite?code=3F2A9C0B1D2E3F4A5B6C7D8E",
  "voucherValidityDays": 30,
  "voucherAmountMinor": 1500,
  "counts": { "downloaded": 2, "firstOrder": 1, "vouchersEarned": 1 },
  "invitedBy": null
}
```

- `code` is the caller's existing permanent personal code (the same code as
  the Founding User invite), or null until created with the route below.
- `counts.downloaded`: friends who signed up with this code and still count
  (states `counted`, `paused`, `rewarded`). `firstOrder`: of those, friends
  whose first payment is confirmed. `vouchersEarned`: rewarded referrals.
- `invitedBy` is the caller's own referral when they joined with someone
  else's code: `{"status":"counted","countedAt":"…","firstOrderAt":null,"voucher":null}`;
  `voucher` is `{id,status,issuedAt,expiresAt}` once awarded. The inviter's
  identity is never shown to the friend.

### `POST /me/invite-friend/code`

Body `{}` or `{"installationId":"<UUID v4>"}`. Creates the personal code if
missing (idempotent) and returns the `GET` body.

### `POST /me/invite-friend/claim`

Sign-up with a code, sent once right after sign-up (Clerk activation) with the
code from the link (Android install referrer, iPhone first-open paste) or the
optional Invite code field.

```json
{ "code": "3F2A9C0B1D2E3F4A5B6C7D8E", "installationId": "0b7c…-4…" }
```

`code` is trimmed and case-insensitive. `installationId` is the app's existing
per-installation UUID v4 ([Founding Tester](FOUNDING_TESTER_API.md#client-mutations)):
generated once per install and kept across sign-outs. It is required here. It
is stored privately and never returned. Success returns the `GET` body with
`invitedBy.status` `counted`, and pushes the inviter. A retry with the same
code returns 200 again without a second push.

| HTTP | Error | When |
| --- | --- | --- |
| 400 | `invalid_invite_code` | No such code, or its owner is not an active client. |
| 400 | `invalid_tester_installation_id` | Missing or not a UUID v4. |
| 409 | `invite_friend_off` | The switch is off. |
| 409 | `referral_own_code` | Rule 2. |
| 409 | `referral_already_claimed` | Rule 1: this account already used another code (or was counted under the form rules). |
| 409 | `referral_account_not_new` | Rule 3: the account is older than the code, more than 24 hours old, or has already paid for an order. |
| 409 | `referral_same_phone` | Rule 4. |

## Rules (enforced by the server)

1. **One invite code per new account.** One referral row per friend account
   (PostgreSQL `UNIQUE`); a friend already counted under the form rules cannot
   claim another code.
2. **No own code.**
3. **Accounts that existed before the link do not count.** The account must
   be newer than the inviter's code, the code must arrive within 24 hours of
   the account's creation, and the account must never have paid for an order
   (even one later refunded). Sign-up and the code arrive together in the app
   flow. This also refuses loops: if A invited B, A's account is older than
   B's code, so A cannot claim it.
4. **A second account on the same phone does not count.** The friend's
   installation must not have been reported by the inviter's account or by any
   client account created before the friend's. Checked at sign-up and again
   before the vouchers are issued. This uses only the installation UUID the
   app already sends; no new device identifier is collected.
5. **Installs alone earn nothing.** Nothing is awarded until the friend's
   first order has a confirmed first payment that the friend paid: an order
   settled entirely by a GRIDGO voucher does not count, nor does an order that
   is already cancelled or refunded when the award runs. Review accounts and
   orders never count. A refund after the award does not take the vouchers
   back by itself; staff cancel the referral if it broke the rules.

## Award

On the friend's first confirmed payment, both people get one voucher of
`rewards.inviteMinor` (the existing invite amount, default ₱15, unchanged),
funded by GRIDGO, valid 30 days from the award. The friend's voucher comes on
top of their own Founding User voucher. Campaign purpose `invite_friend`; it
counts against the existing monthly tester budget (`testerMonthlyBudgetMinor`)
like the referral reward it replaces, and is protected from generic campaign
edits. The inviter gets the second push.

If the month's budget cannot cover both vouchers, the referral becomes
`paused` (`reason:"monthly_budget"`) with no voucher, until a Super Admin
resumes it. Resume checks every rule and the budget again.

The award runs inside the save of the payment confirmation, and a one-second
upkeep probe catches confirmations committed by any other writer. Each friend
is awarded at most once.

A friend mapped to Invite a friend never also earns the old five-step form
referral reward.

### Pushes

| Type | To | Title | Body |
| --- | --- | --- | --- |
| `invite_friend_joined` | inviter | Invite a friend | Your friend joined GRIDGO with your link. |
| `invite_friend_rewarded` | inviter | Invite a friend | You earned an invite voucher. |

Both are push notifications through the normal outbox (data stays
`notificationId`, `type`, `at`). Both people also get the existing in-app
voucher notice (`voucher_issued`). Each event writes an inbox row (no push) to
every Operations and Super Admin membership: `referral_counted`,
`referral_rewarded`, `referral_paused`, `referral_not_counted`,
`referral_cancelled`, `referral_mapped`, plus a `referral.*` audit row.

## Referral states

`counted` → `rewarded`, `paused` (budget) → `rewarded`, `not_counted` (rule 4
or a review account found at award, terminal), `cancelled` (staff, terminal).
Rows are never deleted; identity, the first-order facts and the award are
immutable in PostgreSQL.

## Staff routes

### `GET /ops/referrals?status=&inviterId=&clientId=&offset=0&limit=100`

Operations and Super Admin. Newest first; `limit` 1–500.

```json
{
  "serverTime": "…", "enabled": true, "total": 1,
  "referrals": [{
    "id": "ref_…", "source": "link", "status": "rewarded", "reason": null,
    "inviter": { "id": "usr_a", "name": "…", "email": "…" },
    "friend": { "id": "usr_b", "name": "…", "email": "…" },
    "downloadedAt": "…", "firstOrderId": "ord_…", "firstOrderAt": "…",
    "rewardedAt": "…", "amountMinor": 1500,
    "vouchers": {
      "friend": { "id": "vch_…", "status": "available", "issuedAt": "…", "expiresAt": "…" },
      "inviter": { "id": "vch_…", "status": "used", "issuedAt": "…", "expiresAt": "…" },
      "legacyRewardId": null
    },
    "cancelledAt": null, "cancelledBy": null, "cancelReason": null
  }],
  "budget": { "month": "2026-12", "timezone": "Asia/Manila", "limitMinor": null, "usedMinor": 3000, "remainingMinor": null, "resumePolicy": "super_admin_per_reward" }
}
```

`source` is `link` or `mapped`. Voucher `status` is the wallet status
(`available`, `used`, `void`, `expired`). Errors: `400 invalid_referral_status`,
`400 invalid_pagination`.

### `POST /admin/referrals/:id/cancel` and `POST /admin/referrals/:id/resume`

Super Admin. Body `{"reason":"…"}` (1–1,000 characters, else
`400 referral_reason_required`). Returns `{referral, budget}` with the staff
row. Unknown id: `404 referral_not_found`.

- **Cancel** stops a `counted` or `paused` referral from ever awarding, or
  voids both unused vouchers of a `rewarded` one. A used voucher stays as
  history (no cash, debt or clawback) and cannot be restored by a later
  refund. A voucher held by a submitted checkout returns
  `409 voucher_payment_reconciliation_required` and changes nothing. Already
  cancelled: 200, no change. `not_counted`: `409 referral_not_cancellable`.
  Cancelling a mapped referral that stands for an earlier form-rule reward
  voids that reward. The wallet route `POST /admin/vouchers/:id/void` on an
  invite voucher cancels its referral the same way; `…/reissue` returns
  `409 referral_voucher_managed`.
- **Resume** applies only to `paused` (`409 referral_not_paused`) and needs the
  switch on (`409 invite_friend_off`).

## Mapping friends counted under today's rules

Decision 3 (8 December 2026): friends already counted under the form rules are
kept, checked against the new rules, and Admin reviews the mapped list once
before release.

```
npm run referrals:map            # dry run: prints the list, writes nothing
npm run referrals:map -- --apply # writes that list once, in one locked transaction
```

Each matched form invite is a row with `decision` `map` or `skip` and a
`reason`: `already_mapped`, `review_account`, `own_code`, `account_not_new`
(the friend's account is older than the inviter's code), `same_phone`, or
`legacy_reward_blocked`. Mapped rows become `counted`; a friend whose
form-rule reward was already issued maps as `rewarded` (linked to that
reward, no new voucher), and a voided one as `cancelled` (linked only if it
was ever issued). Mapping sends no
push. A mapped friend who already paid is awarded at the first save after the
switch is on, so the 30 days start then. Running `--apply` again maps nobody
twice. Do not run it on production before Admin has reviewed the dry-run list.

## Migration and compatibility

`1796940000000_invite_friend_referrals` adds the `client_referrals` table and
the `invite_friend` campaign purpose. It is additive and rewrites no row; it
cannot be rolled back automatically (forward-only, like the tester tables),
but with the switch off nothing writes to the table.
