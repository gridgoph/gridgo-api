# Paper and prices (R12)

The [preview product picker](PREVIEW_PRODUCTS_API.md#picker-and-paper-and-prices)
opens this same editor at `documents`, `plans` or `scanCopy`. Use the
corresponding listings or scanners below. The picker never creates a
separate preview product or price list for these services.

## Access

GET and PATCH `/me/paper-prices` use the selected supplier shop and normal shop
headers. GET and PATCH `/ops/shops/:shopId/paper-prices` require Operations or
Super Admin. These routes require [design preview](DESIGN_PREVIEW_API.md) for
the authenticated person (otherwise 404). Owners and managers can edit. Staff
with their own sign-in see and change only service switches. PIN workers cannot
use preview. The signed-in person and shop must belong to the same review
audience, including for active team members and transferred owners. A mismatch
returns 404 `shop_not_found`. Staff never receive listing prices, fees or the audit log.

## GET and successful PATCH (200)

```json
{
  "paperPrices": {
    "shopId": "shop-id",
    "version": "opaque-string",
    "canEdit": true,
    "services": { "documents": true, "plans": false, "scanCopy": false },
    "twoSided": true,
    "trueScale": true,
    "printerWidthInches": null,
    "needsPrinterWidth": false,
    "sizes": {
      "documents": { "a4": true, "short": true, "long": true, "a3": true },
      "plans": { "a2": true, "20x30": true, "a1": true, "24x36": true, "30x40": true, "a0": true, "36x42": true }
    },
    "listings": [
      {
        "itemId": "item-id", "supplierServiceId": "service-id",
        "name": "Documents", "productType": "documents", "reviewStatus": "approved",
        "editable": true, "table": false,
        "expressPricing": { "a4": { "bw": 500, "light": 750, "full": 1000 } },
        "approvedExpressPricing": { "a4": { "bw": 500, "light": 750, "full": 1000 } }
      }
    ],
    "minimumScanFeeMinor": 500,
    "scanners": [
      { "supplierServiceId": "service-id", "enabled": false, "maxScanWidthMm": null, "scanFeesMinor": {} }
    ]
  }
}
```

Without an explicit service switch, live regular Documents and Plans count
alongside Express listings. A regular Plans shop with no recorded width also
gets the width prompt. A saved switch always wins. These defaults do not
enable an Express listing or add a rate.

Staff get only the first four fields through `services`, with `canEdit:false`.
The two price objects are nullable. The first is the editable listing, the
second its approved rates. Plans use e.g.
`{"plans":{"whiteprint":{"a1":{"bw":3000,"colour":4500}},"blue_ink":{"a1":{"blue":3500}},"blue_paper":{"a1":{"blue":4000}}}}`.
Show every listing separately when they differ. Use Add products to create
missing listings or resolve a read-only table. Existing offers with no explicit
rates keep their original catalog pricing rules. Scanner settings belong to
the print service line as in [Scan and copy](SCAN_AND_COPY_API.md).

## PATCH

Send a sparse object. Only `expectedVersion` (the exact returned string) and at
least one edit are required. Staff send only `expectedVersion` and `services`.
Operations and Super Admin also send a nonblank `reason` (up to 500 characters).
Example combining several independent changes:

```json
{
  "expectedVersion": "opaque-string",
  "services": { "plans": true, "scanCopy": true },
  "printerWidthInches": 24,
  "trueScale": false,
  "twoSided": true,
  "sizes": { "documents": { "a3": false }, "plans": { "a1": true } },
  "listings": [
    { "itemId": "item-id", "expressPricing": { "a4": { "full": 1200 } } }
  ],
  "scanners": [
    { "supplierServiceId": "service-id", "enabled": true, "maxScanWidthMm": 610, "scanFeesMinor": { "a4": 500, "a1": 3000 } }
  ]
}
```

- Omitted fields, sizes, rates and tiers are preserved. Switches and size
  preferences never erase prices. A true size still needs a matching approved
  rate and equipment. Printer width is 24, 36 or 42 inches. At 24, hide
  30x40, A0 and 36x42, preserving saved choices. Null on read means unconfirmed
  and imposes no new restriction. Prompt once when `needsPrinterWidth` is true,
  and save the answer. No width is guessed from existing prices.
- Print rates are positive integer PHP centavos. Display exact existing values, even
  fractional pesos. Never round-trip unchanged prices through whole pesos.
  New print rates follow the catalog whole-peso rule (multiples of 100).
  Scan fees are integer centavos at or above `minimumScanFeeMinor`. Zero is a
  configured free scan when the minimum is zero. A missing fee never qualifies.
  Colour has two independent rates, light and full. To explicitly set both,
  send both. A null leaf clears that rate. Add products boxes stay paired
  (A2/20x30, A1/24x36, A0/36x42). Send either member or identical edits.
  A custom table grouping other sizes or sharing a price across colours
  returns `editable: false`. Change it in its original Add products table.
  A direct price edit here returns 409 `paper_listing_read_only`.
  Keep at least one rate on a listing. Use size switches to pause sizes.
  Price edits use the existing listing and review path. Pending edits never
  replace approved rates before approval. Holds and listing switches still apply.
- On a legacy Documents listing without an Express matrix, the first price
  change carries forward only rates its active options and service capabilities
  can quote. Light and full each start at the existing colour price. Paused
  sizes retain their rates. An unsupported option cannot be added by this edit.
  If one matrix cannot preserve the prices (for example fractional pesos,
  different stock or duplex charges, or a mixed file relying on another
  listing), the listing is read-only here. The original options stay intact.
  The editor also refuses a first conversion when a shop option price
  differs from the released pay-at-checkout rate or an enabled scanner's
  released output rate. A single matrix would change an untouched price.
  Use the original catalogue editor in that case. Existing matrices keep
  sparse edits. An unchanged rate alone does not create a matrix or open review.
  For a partially priced listing, a first row for one paper retires option
  pricing for that paper alone. The editor returns optional `conversionPrices`
  for representable fallback rates, separate from stored `expressPricing`.
  Only the edited paper converts on a partial matrix. A missing row in
  `readOnlySizes` with reason `legacy_option_price_conflict` cannot convert
  safely. A whole listing with this conflict returns `readOnlyReason`.
  Unsafe writes return 409 `paper_listing_read_only` with `reason` and, for
  a single row, `paper`. Clearing an existing legacy B&W or Full rate or
  the last tier for a size can revive other prices or disable prepared files
  (`legacy_fallback_change`). Pause that size instead. Operations must return
  a pending conversion for revision if fallback terms change before approval
  (`legacy_conversion_changed`). Approved prices stay in force.
- Scanner presets are A3 (297 mm), 24 in (610), 36 in (914). Fees per original
  sheet use a4, a3, a2, a1, a0, 20x30, 24x36, 30x40, 36x42 or other. Null
  removes a fee. Narrowing the scanner preserves wider fees but excludes them
  from matching. The shop switch gates all enabled scanner lines.
- Stale writes return 409 `paper_prices_stale`. Reload before editing again.
  Invalid patches return 400 `invalid_paper_prices`, protected listings 409
  `paper_listing_read_only`, and existing table validation errors still apply.
  Saves are atomic and audited as `shop.paper_prices_updated` with actor,
  selected shop, reason and changed settings. Read the normal staff audit log
  subject to its access controls.

## Client matching

On Express, Scan and copy and [regular matching and cart](ORDER_MATCH_API.md) routes send `X-GRIDGO-Paper-Preview: 1`
for the trial. Only enrolled clients with the server switch on may start a
trial request. Omit the header for released behavior. Preview discovery replies
with a shop list include `paperHidden` as an array of
`{reason, count}` for capability exclusions, without shop IDs or rates.
Count each excluded shop once. While file preparation is pending, a shop
that qualifies on a later B&W or mixed-file check is absent from the
exclusion counts even if the first colour check failed.
Reasons are `service_off`, `size_off`, `printer_width`, `two_sided`,
`true_scale`, `price_missing`, `scanner_width` or `scan_fee_missing`.
A preview directory entry or signed-in sign lookup needs at least one
usable paper and tier on the same approved listing and equipment. A saved
rate alone is insufficient. An available Light tier may qualify by itself
in the trial. Released legacy matrices still need a B&W or Full rate.
Mixed files need equipment for every ink used, even when another approved
listing on that service supplies a rate. If the selected shop switches off
the paper before a file replacement, the existing unpriced replacement
confirmation, reroute and verified payment recovery apply. Before a
replacement can be sent or a difference charged, check the proposed file
and all other effective files, including previously accepted replacements.
A blocked file anywhere in that set triggers the same unpriced recovery.
The replaced file itself no longer needs to qualify.
Repeat this check on top-up confirmation using the stored order terms.
An incompatible job enters replacement refund recovery without a shop
invitation. Keep the verified collection in the refund calculation once.
For a paid shop move that loses eligibility, hold for Operations review
with the full refund choice available. Do not start an acceptance clock.
An assigned shop waiting for a difference payment cannot see the job or
artwork. Requesting or withdrawing a refund preserves this restriction.
Release the work only once recovery is accepted.
Ask price cannot substitute for a missing preview option.
A sign identifies the shop only. Use the same preview printer and send
requests with that shop for QR orders. A sign never bypasses eligibility.

Regular catalogue orders apply the service, size, printer width, duplex
and true-scale restrictions to Documents and Plans. Declared plan layouts
must support the selected fit or actual-size mode, including at reassignment.
An approved option
binding or size label is checked even if the submitted spec omits or
contradicts it. A recognizable unbound paper label counts regardless of the
option group name, including Format. Unknown legacy dimensions do not supply a guessed width.
The exact printer width fits, including 36 inches (914.4 mm).
Regular prices still come from the listing, with no Express table required.
The order stores the requested paper facts for assignment, recovery and
acceptance even if the account later leaves preview. A new recipient also
needs a live regular listing for each paper service. Other products and
orders without those facts follow the existing rules.

Dated preview Documents and Plans keep their regular order, fee, file
review and payout rules. Checkout stores the print requirements for each
file. Reassignment and acceptance require a shop capable of the selected
size, stock, sides, layout and ink or applied tiers. This check never
recalculates the agreed charge.

An older plan file without `planType`, `orientation` or `printVersion` uses
whiteprint for the exact requested size and ink. The approved rate used to
qualify it is also the per-sheet charge. A missing rate excludes the shop.
Scan and copy uses the approved output rate from the same option selection
that qualified it, including size and colour modifiers on a legacy document
listing with no matrix. The scan fee remains separate from the print charge.

On trial legacy Documents drafts without a matrix the selected shop option
sets the rate, including for pay-at-checkout and group drafts. Knock and
rerouting keep a selected paper stock. An option with another stock or
without a stock cannot replace it. A replacement file retains its requested
stock when the original shop cannot price it and when a refund leads to
another printer search.

Released prepared files keep the existing catalogue option price when a
legacy colour listing borrows B&W from a sibling. The sibling's matrix
does not replace that option price on released requests.

In preview, prepared documents use only their applied tiers on every approved matrix.
A Light-only file needs no Full rate. Unmeasured colour still requires Full.
A legacy colour listing borrowing B&W from a compatible sibling uses the
sibling's approved B&W tier once a matrix exists, even if its base differs.
On checkout, routing and acceptance the same service must still offer B&W
for the selected stock, size, sides and layout. A changed rate never replaces
a stored page charge.

Every file must qualify, including every prepared page tier, exact plan ink
and size, both actual-size plan layouts, and both original and output for
paper copies. Eligibility is rechecked on send, routing, Knock and acceptance.
A newly incompatible offer can fail with 409 `paper_unavailable` or the
existing route's unavailable error. The server records the trial on the
order, independent of later headers or enrollment. Existing nontrial orders
and accepted terms are unchanged. There is no market price fallback in R12.

Use the header consistently on directory, quotes, drafts, cart or group
checkout, Knock, signed-in sign lookups and Express jobs in the order flows.
An Express checkout or Knock cannot switch modes on an existing draft.
Regular carts use the header on each request through checkout. File replacement,
rerouting and shop responses follow the stored order flag. A disabled switch
or withdrawn enrollment prevents new preview requests. A preview service edit
invalidates open maps for enrolled clients in the same review audience.

On preview Scan and copy searches and sends, include `trueScale: false` for
a fitted plan. Plan copies otherwise default to true scale. Where the
listing declares layouts, fitted copies require `fit_to_paper` and true-scale
copies require an actual-size layout. The order ticket and structured line
snapshot keep the exact requested layout alongside `trueScale`. Conflicting choices are invalid. The original and
output can differ. For an `other` original send `customWidthMm`. Scan and copy
uses its existing upfront payment and drop-off process. Order corrections
use the frozen preview scanner width, fees and fee minimum.

The nullable `supplier_profiles.paper_preferences` column requires migration
`1798570200000`. Only choices and their revision are stored there. Existing
orders, profiles and price rows require no backfill.

### Handoffs on stored terms

A regular Plans order also rechecks declared placement on the current
approved listing when the assigned shop accepts, including after a move.
A pending revision cannot overrule the approved version. Losing the chosen
placement returns 409 `paper_unavailable` without changing the agreed price
or recording acceptance. Older orders without paper facts remain unchanged.

When the client accepts a recovery offer, the server saves the current
compatible listing selections for the chosen shop, including for dated
and earlier preview orders with paper facts but no source line IDs.
An equivalent listing may replace the proposed listing after the same
price and timing checks. The original proposal stays in recovery history.
Acceptance checks the refreshed selection. Deadline rematches still
require the proposed selections to match.

[Paper original handoffs](SCAN_AND_COPY_API.md) recheck the scanner and
print requirements before releasing work. A paid job that loses support
goes to recovery. A held supplier cannot read either the list or a single
[change request](ORDER_CHANGES_API.md), even with its ID.
