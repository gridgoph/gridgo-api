# Shop setup and map photos

Refs gridgoph/gridgo-supplier#458. These routes require the authenticated
[design preview](DESIGN_PREVIEW_API.md) on every request. Responses are
private, no-store. Missing sign-in returns 401, disabled preview or an
unenrolled account returns 404 `not_found`, and the wrong role returns 403.
Use the selected supplier role and shop for owner actions, including upload.
The signed-in owner must have an active membership and account, a pending or
approved supplier case and a storefront profile. Home printers, managers,
staff and PIN workers cannot submit shopfronts or manage setup.

## Owner checklist

GET /me/shop-setup and POST /me/shop-setup/snooze (empty JSON object) return
the same shape. Migration 1798570400000 stores only the reminder deadline.

```json
{"setup":{"shopId":"supplier","steps":[{"key":"hours","done":true},{"key":"prices","done":false},{"key":"payoutQr","done":true},{"key":"photo","done":false}],"completed":2,"total":4,"current":"prices","currentNumber":2,"complete":false,"snoozedUntil":null,"jobWaiting":false,"show":true}}
```

Steps are always in this order. Use the one-based currentNumber for the
sheet and completed for the home card. current and currentNumber are null
when complete. Refetch after saving a step, on foreground and when a job
changes. Display automatically only when show is true and the device has
no active incoming job or Express alert. Snooze ends at the next Manila
midnight, across devices. Repeating it the same day keeps the deadline.
The server also suppresses the reminder while an assignment awaits the shop,
an unexpired knock is waiting or a shop request needs a reply. This includes
the acceptance window before an order exists. A future window, an expired
request or an offer awaiting the client does not hide setup. During an Express
price discussion, only `priceDiscussion.status = discussing` before its own
`deadlineAt` hides setup. A sent price or the exact deadline ends that wait.
Snoozing never marks a step done.

- hours requires a saved weekly schedule from signup or /me/shop-hours.
  A temporary closure, reopening or same-day extension alone cannot set the
  week. Migration 1798570400003 distinguishes a default week saved during
  these changes from an explicit selection, even when the hours are the same.
  Previously saved weeks still count as their origin is unknown.
  The default-week marker stays internal when reading or editing the shop profile.
- prices checks for shop-set paper rates in the catalogue, including legacy
  document options, plans and enabled scan fees (including a saved zero).
  Generated signup defaults alone do not count, even if platform rates later
  change. The first operational settings update after signup records the
  previous settings. If they omit `expressRates`, signup used the implicit
  defaults, even when that update changed an unrelated setting. Without a
  later update, the current schedule still applies.
  A saved base or option price change and separately priced listings on that
  service count, including edits awaiting review. On regular documents, an
  active spec, a positive volume rate available at an allowed quantity or a
  speed with its own positive page rate can supply the whole price on a zero
  base. A flat rush fee, a multiplier on zero, inactive options and add-ons
  alone do not count. Renaming a spec option cannot erase its per-page rate.
  With [colour pricing](COLOUR_PRICING_API.md) enabled, only offered sheet
  rates count for regular printing, including an explicit zero. Clearing the
  last cell leaves no regular rate even if ordinary prices remain stored.
  Plan rates count by saved size and ink. An enabled paper table needs a filled price
  cell, even if it retains a derived base. Express still checks each file
  against the shop's actual options. Changing a base price
  to the other signup rate counts even after removing or renaming a colour
  option. A saved document tier, a changed paper option price, an explicit
  A3 price or an older price distinct from both signup rates still counts
  after renaming. Label edits and resaving an unchanged default alone do not
  count. Clearing tiers or removing a priced option reopens the step if no
  other shop price remains, even while the older rates are still public.
  Migration 1798570400002 records whether the shop set the listing's base
  price. Legacy signup marks explicit A3 and photo-paper bases at creation,
  even if they equal a default. For older listings, setup recognizes photo
  paper from the original Service group or its option. The finishing amount
  left on the service after listing deletion cannot complete the step.
  Setup compares other legacy bases with the original variant's signup
  rate using untouched groups or the approved snapshot.
  The server preserves that evidence before group edits, deletion or approval
  can erase it. If the original colour is already unknown and either default
  could apply, the amount alone does not prove a change. Tiers and option
  prices never set the base-price flag. No historical prices are rewritten.
  Setup leaves the approved catalogue and existing orders unchanged. The
  separate market banner can still apply to mixed prices.
- payoutQr checks the shop's ready receiving QR from /me/payout-account.
  No account details or payout authorization are returned.
- photo counts a ready shopfront submission pending review or approved,
  or the existing ready shop cover. A logo alone does not count.

This checklist is informational. It never authorizes or blocks matching,
orders, map visibility, payouts or the normal listing flow.

## Shop photos

Migration 1798570400001 stores moderated slots separately from released
logo and cover media. The [file upload](STORAGE_API.md) purpose is
`shop_photo`. Upload each JPEG, PNG or WebP (15 MiB maximum) with POST /files.
Only the sanitized, oriented, single-frame WebP up to 1200 px is retained.
Bad images return 415 or 422. Never use generic file reads or attach.
Use the signed downloadUrl until downloadUrlExpiresAt (at most five minutes).
Treat absent links, missing photos and failed images as a cue to show the
shop's initials. Never use a listing or logo as directions to a door.

GET /me/shop-photos returns `{shopId, version, photos}`. Version starts at 0.
Each photo has `slot` (front, inside or work), `fileId`, `status` (pending,
approved or rejected), `reason` (null unless rejected), `submittedAt`,
`downloadUrl` and `downloadUrlExpiresAt`. A pending or rejected replacement
can coexist with the last approved image. Use the replacement in the editor.

PATCH /me/shop-photos submits one or more changed slots in a single save.
Send only changed slots. Use null to remove a slot including its approved
image. The first submission needs a front. Removing all images is allowed.
The response matches GET. A stale version returns 409 `shop_photos_stale`.
An unknown, unavailable, wrong-purpose or foreign file returns 404
`file_not_found`. Do not reuse a file across slots.

```json
{"expectedVersion":0,"front":"file_front","inside":"file_inside","work":"file_work"}
```

GET /ops/shop-photos returns `{photos}` containing the oldest 50 pending
photos in the reviewer's data tier, with shopId, shopName and version in
addition to the owner fields. Operations and Super Admin testers check the
subject, faces and contact details before approval. PATCH
/ops/shop-photos/:fileId takes `{expectedVersion,status:"approved"}` or
`{expectedVersion,status:"rejected",reason:"..."}` (1–500 trimmed characters).
It returns `{shopId, version, photos}`. Refetch after a decision. Every
change is audited. A reviewer cannot approve their own shop's submission.

GET /shops/:supplierId/photos is for signed-in client testers opening a map
card or directions. It returns `{supplierId, initials, photos}` in front,
inside, work order. Each entry contains only slot, downloadUrl and
downloadUrlExpiresAt. No approved pictures means an empty array. Pending
and rejected images never replace an approved image for clients. The same
visibility rules as the [shop profile](SHOP_PROFILE_API.md) apply, with
home printers excluded (404 shop_not_found). This preview read is independent
of the released profile switch. It does not change public catalogue media,
anonymous sign pages, released profiles or order snapshots.
