# Permanent shop codes

Refs gridgoph/gridgo-api#723. Every approved shop has one permanent code. The
printed link is https://gridgo.talasora.com/s/XX-0000 with the final segment
replaced by the code. No shop ID, name, coordinates, credentials or tracking
parameters go into the QR. Accept two ASCII letters and four digits with
optional hyphen or space, case insensitive. Store and display the hyphen.
The QR never changes. A fresh sign may reflect a changed display name.

## Access

All signed-in routes require the [design preview](DESIGN_PREVIEW_API.md).
Access follows the signed-in person, selected role, selected shop, account
standing and review-data boundaries. No public scan is available until the
separate public sign switch is on. Trial clients can open their own tier's
codes before that. No response grants access to files or shop contacts.

- GET /me/shop-code (supplier owner) returns `{shopCode}`. POST
  /me/shop-code/sign requests an official sign and returns the same shape.
  Repeating a request leaves its state intact.
- GET /ops/shop-codes (Operations and Super Admin) returns `{shopCodes: [...]}`.
  PATCH /ops/shop-codes/:code (Super Admin) accepts `expectedVersion`, a
  non-empty `reason` and at least one of `paused` (boolean), `targetShopId`
  (approved shop in the same tier), `signStatus`. It returns `{shopCode}`.
  Staff changes are audited and a stale version returns 409.
- Each shopCode contains `code`, `url`, `shopId`, `shopName`, `paused`,
  `version`, `signStatus` (not_ordered, requested, printing, installed),
  `stats: {scansThisWeek, orders, newUsers}`. Staff also get `targetShopId`
  and `targetShopName`. A redirect never reassigns the original code.
- GET /shop-codes/:code returns `{code, status: "open", shop}` or
  `{code, status: "unavailable", nearest: shop | null}`. An unknown code
  returns 404 `shop_code_not_found`. A disabled feature returns 404 `not_found`.
  A shop contains `supplierId`, `name`, `closesAt` (ISO time or null),
  `distanceMeters` (from the original shop, or null), `services` with
  `{serviceKey, name, fromPriceMinor, unit, packageQty}` as in the public
  shop profile. Only client-inclusive amounts appear. Home, hidden, inactive
  and suspended shops do not expose private details. POST /shop-codes/:code/scan
  records a scan and returns the same response. Use GET for retries and refresh.
- GET /me/shop-code/sign.svg or /me/shop-code/sign.pdf returns a print file.
  GET /ops/shop-codes/:code/sign.svg or /ops/shop-codes/:code/sign.pdf does
  the same for staff. GET /ops/shop-codes/signs.pdf returns all signs.
  GET /me/shop-code/qr.svg returns the bare QR. All require the matching
  authenticated access and use private no-store responses.

## Rollout and counts

Migration 1798569600000 backfills approved supplier case IDs once under the
same lock that installs the approval trigger. Repeat approvals do not change
the key. The registry has no cascading link to user profiles. A noncycling
sequence and permanent rows prevent recycling. Keep the registry on rollback.
No prices, artwork, other settings, old orders or existing sign links change.

Super Admin can separately set the boolean `shopSignPagesEnabled` in
PATCH /settings with a reason and the current settings version. Its default
is off. It allows unauthenticated non-review sign lookups only. It never
enables enrollment, order placement, app preview, management or downloads.
Invalid credentials are rejected even on a publicly accessible page.
Keep it off until the public sign pages are approved for release.

Weekly scans count successful POSTs from Monday in Manila, including an
unavailable destination. Anonymous scans store only the day, code and count.
Typed codes, retries and refreshes should use GET. A new user is attributed
once, on their first authenticated scan of an open shop in their first 24
hours with no prior orders. Signing in after installation must therefore
resolve the saved code. No client identifiers are returned to the shop.
Orders count only orders with a matching stored in-store code and supplier.
A redirect does not award the old shop another shop's orders or new users.
Official sign requests change the staff sign queue to requested once.
Only Super Admin may change the status or redirect an existing code.

Print the vector PDF or SVG at actual size. The dark QR modules span 74 mm
inside a white four-module margin. Use the bare QR SVG for comparisons.
Recheck a physical sample at 50 cm on a low-cost Android and iPhone before
a print run. A decoded raster export alone does not verify print quality.

Migration 1798569660000 keeps the review audience of each visit and daily
count at the time of the scan. A redirect credits the destination for a
first visit or an order. The printed sign keeps its scan count. An explicit
closure, timed pause or missed-job hold also blocks a temporary late opening.
