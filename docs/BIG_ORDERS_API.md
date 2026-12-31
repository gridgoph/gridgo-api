# Per-product big order limits and Admin big order queue

Implements the non-money-movement parts of [gridgo-api#562](https://github.com/gridgoph/gridgo-api/issues/562)
(per-product big order limits, the big-order flagging rule, the Admin big order queue,
and Shirts/Jackets catalog rows). See
[held payments and fixed-price Express](HELD_PAYMENTS_API.md) for the separate
release switches and payment workflow.

## Design preview (R11)

[Design preview](DESIGN_PREVIEW_API.md) accounts use the following contract
on the same URLs, even with `bigOrders`, `oneOrderFlow` and `newOrderFlow`
off. Only Admin intake opens in that case. A build number or a request
header cannot opt in or out. All other accounts retain the release contract
below. Preview queue entries require a preview Operations or Super Admin
account and keep review-data isolation. No switch is enabled by migration.

- `GET /me/big-order-limits` returns `{limits}`. Each row has `serviceId`,
  `name`, `subcategoryCode`, `express`, `version` and `bigOrderLimit`
  (`quantity`, `unit`). The seven starting limits are the table below
  **except Business cards start at 500 pcs**. Preview uses its own policy.
  Editing a legacy service or reseeding the catalogue cannot change it.
- `POST /me/big-order-limits/check` accepts the identifiers and items below.
  Quantity is pieces or total printed units. Alternatively send `quantity`
  as copies with positive integer `pages` per copy for documents or plans.
  Returns `{isBigOrder, products, triggers}`. Each product is
  `{serviceId, serviceName, subcategoryCode, express, orderedQuantity,
  limitQuantity, limitUnit, version}`. Products with no limit are omitted.
  Triggers are the inclusive subset. This check is advisory.
- At or above a limit, keep the job intact when offering to lower quantity.
  Send the [category job](ORDER_FLOW_API.md#client) with `target:"admin"`,
  `need` (job summary), `date` (today or later, YYYY-MM-DD Manila),
  and an Idempotency-Key to `POST /me/order-flow/requests`. Use the
  approved `specs`, owned `fileIds`, `serviceId` and `quantity` (pieces
  or copies). `GET /me/order-flow/services?categoryCode=…` supplies the
  supported options. Page counts come from the files. A repeat of the
  [same job](ORDER_FLOW_API.md#client) resumes the active request, even with a
  fresh key, another date or a changed/omitted `sourceCart`. Its date,
  options and original `sourceCart` stay unchanged. Another table choice, print
  detail, note, size, link or file is another job with its own request. So is
  another `need`, unless cart lines on both sends prove the same job.
  When handing off a split draft cart, pass `sourceCart: { cartId, lineIds, cartVersion }`
  only for matching lines of the same product, exact file set, table choice,
  options/specs, deadline and fulfillment whose quantities sum to `quantity`.
  The lines may be at different shops, so 500 of one product at each of two
  shops count as 1,000. Lines that differ from each other or from the request
  are refused with `409 source_cart_lines_incompatible`, and so are lines
  whose listing has no Add products table choice to compare. Send those
  without `sourceCart`; the cart stays as it is. They still count towards the
  checkout limit. A single linked line may differ in quantity. See the [reasons](ORDER_FLOW_API.md#client).
  The response is `201 {deal}`. List, resume, reply and checkout use
  [the existing deal routes](ORDER_FLOW_API.md). List entries and deals
  include `date` and `bigOrderDecision`. Detail with `?include=request`
  includes `request.date` and `request.need`. Use the deal status and
  order ID for the four steps (send, quote, agree and pay, fulfillment).
- Direct sends including older cart and Express checkouts sum multiple lines
  of the same product across the entire checkout — including when split across
  different shops or separate deliveries — before creating any group order,
  matching `POST /me/big-order-limits/check` (unrelated products are counted
  independently). Hitting any product threshold refuses checkout with
  `409 big_order_request_required`, `target:"admin"` and `triggers` before
  writing any group order, leaving the draft cart intact. When the checkout
  stays below all limits, the same cart-wide `bigOrderDecision` is snapshotted
  onto every order in the basket. [Group Express](GROUP_EXPRESS_API.md#design-preview-page-limit)
  instead returns `target:"group"` to keep member files private.
  A large deal offers only `qr` and refuses cash with
  `409 payment_method_not_allowed`. Express printer cards for a big order omit
  `cash`, Express counter cash stays unavailable on the resulting order, and
  rerouting or file-replacement moves preserve the order's Admin queue entry
  (`bigOrder`) alongside `bigOrderDecision`. Regular (non-preview) checkouts retain per-order
  evaluation below with either value of `bigOrders.enabled`. No change to
  installments, payout stages, held-payment switches, automatic remedies or
  existing orders.
  An order without a saved big decision keeps the release rule: each move is
  checked against the live limits again and never copies an old queue entry.
- A knock counts the draft's selected pages times copies, including older
  document drafts with no product type. Shop acceptance inherits that check.
  For configured [pack products](PREVIEW_PRODUCTS_API.md), checkout counts
  packs times pieces per pack from the accepted quote. The listing keeps
  its whole-job price.
- A sent job freezes `bigOrderDecision` as the check result plus `checkedAt`.
  The accepted order inherits it, including a negative result. Read this
  field on the owning client and enrolled Operations order detail for Pay
  and Refund. Ordinary orders, jobs and baskets remain accessible under
  the usual role checks. Staff without current preview access receive
  neither preview decisions nor preview queue records on those reads.
  The owning client retains the saved decision even after switch-off.
  An absent decision means legacy terms. Never re-evaluate a stored decision
  against current limits.
- `GET /ops/big-order-limits` adds `canEdit`. Only the single active preview
  Super Admin whose GRIDGO user ID is explicitly configured server-side in
  `GRIDGO_CEO_USER_ID` can change a preview quantity. Unset means nobody.
  Use `PATCH /ops/big-order-limits/:serviceId/preview` so a revoked session
  cannot accidentally update the live policy.
  Send `{expectedVersion, reason, bigOrderLimit:{quantity,unit}}` with the
  same unit and an integer from 1 to 1000000. Stale writes return
  `409 big_order_limit_stale`. Successful writes return `{limit}` and audit
  the previous and current limit, version, actor and reason. Migration
  `1798570600000` creates an empty override table, with no data changes.
- Use `GET /ops/big-orders?tab=requests|in_progress|done` for the other
  tabs. `tabs` gives counts. Closed, declined, expired, completed, cancelled
  and payout-released entries go to Done. Of the rest, pending review goes
  to Requests and the remainder to In progress. Use the
  existing detail, assignment, notes, status and offer routes below.

## Release switch

Stored on `platform_settings.settings.bigOrders` as `{ "enabled": false }` (defaults off;
absent on older databases means off).

- `GET /settings` projects `settings.bigOrders` (`{ enabled }`) for every signed-in role.
- `PATCH /settings` (Super Admin only, with `expectedVersion` and `reason`) toggles
  `bigOrders.enabled` (`400 invalid_big_orders_settings` on any other shape or value) and
  writes an extra `settings.big_orders_update` audit row alongside `settings.operational_update`.
- While `bigOrders.enabled` is `false`:
  - No order is marked as a big order at checkout and no `bigOrder` field is added to any
    order projection. Older apps see zero change.
  - Client limit endpoints (`/me/big-order-limits*`) and Admin big order queue endpoints
    (`/ops/big-orders*`) return `404 not_found`.
  - Staff limit configuration endpoints (`/ops/big-order-limits` and
    `PATCH /ops/big-order-limits/:serviceId`) remain accessible so Admin can review and
    adjust per-product limits before enabling the switch.

## Per-product big order limits

Limits live on `add_products_services.data.bigOrderLimit` as `null | { quantity, unit }`.
Catalogue revision 3 seeds the starting values from issue #562 (preserving any service
saved by staff). Revision 4 raises only Business cards from
`500 pcs` to `1,000 pcs` (500 is a standard box): `npm run seed` rewrites a Business cards
row only while it still equals a seeded definition and no staff save touched it, so an
Admin-edited limit is kept. Every other product is unchanged:

| Service | Subcategory | Starting limit |
| --- | --- | --- |
| Document printing (`ap_document_printing`) | `document_printing` | `1,000 pages` |
| Plans (`ap_plans`) | `blueprint_cad_plotting` | `100 sheets` |
| Flyers (`ap_flyers`) | `flyers` | `1,000 pcs` |
| Brochures (`ap_brochures`) | `brochures` | `1,000 pcs` |
| Stickers & labels (`ap_stickers`) | `stickers_packaging_labels` | `1,000 pcs` |
| Business cards (`ap_business_cards`) | `business_cards` | `1,000 pcs` |
| Shirts (`ap_shirts`) | `custom_apparel` | `50 pcs` |

Other services (including ID photos and `soon` services such as Jackets) start with `null`.

### Staff limit endpoints (Operations and Super Admin)

- `GET /ops/big-order-limits` → `200 { enabled, limits }`
- `PATCH /ops/big-order-limits/:serviceId` with `{ expectedVersion, reason, bigOrderLimit }`
  - `bigOrderLimit` is `null` (clear limit) or `{ quantity: 1..1000000, unit: 1..20 chars }`
    (`400 invalid_big_order_limit` with `field`).
  - `reason` is required (`400 reason_required`).
  - Stale `expectedVersion` returns `409 add_products_service_stale`.
  - Clears `seededVersion` so later `npm run seed` runs never overwrite staff edits.
  - Audits `add_products_service.big_order_limit_update`, notifies Operations/Super Admin
    (`big_order_limit_updated`), and invalidates `catalog`.

### Client limit endpoints (gated by `bigOrders.enabled`)

- `GET /me/big-order-limits` → `200 { limits }` (active services with a configured limit).
- `POST /me/big-order-limits/check` (client or staff) with `{ serviceId?, subcategoryCode?, express?, quantity }`
  or `{ items: [...] }` → `200 { isBigOrder, triggers }`.

## Big-order flagging rule

When `bigOrders.enabled` is `true`, non-preview checkout evaluates all lines in each
order against the active `add_products_services` limits:

- Express / `per_page` lines count total printed pages/sheets (`colourPricing.totalSheets`,
  or `documentPages.printed * copies`, or `measurement.pages * copies`).
- `per_package` listings multiply ordered packs by `packageQty`.
- Other listings use `line.quantity`.
- Multiple lines of the same service in one order are summed before comparison.
  Cart-wide summing across shops or separate deliveries applies only to Design preview
  trial checkouts above; regular customers retain per-order evaluation with either value
  of `bigOrders.enabled`.
- A product triggers when its ordered quantity is at or above the limit
  (`orderedQuantity >= bigOrderLimit.quantity`).

When one or more products trigger, checkout snapshots `order.bigOrder` onto `orders.data`:
`{ version: 1, flaggedAt, status: "pending_review", triggers, assignedAdminId: null, assignedAt: null, notes: [], shopNotes: null, decision: null, history: [], updatedAt }`.
Later limit edits never retroactively alter an existing order's snapshot. Checkout writes
`order.big_order_flagged` to `audit_log` and sends `ops_big_order_queued` to every active
`ops_admin` and `super_admin` membership.

### Role-safe projection (`publicOrderFor`)

- Normal orders without `order.bigOrder` omit `bigOrder` completely.
- Operations and Super Admin receive the full `order.bigOrder` record.
- Owning clients and assigned suppliers receive only `{ isBigOrder: true, status, flaggedAt, triggers }`
  (no internal notes, assignee, shop coordination notes, decision, or history).
- Riders never receive `bigOrder`.

## Admin big order queue (gated by `bigOrders.enabled`)

All routes require an `ops_admin` or `super_admin` membership (`401` / `403` otherwise) and
return `Cache-Control: private, no-store`. None of these actions alter order money,
payments, payout stages, payout holds, or refunds.

With [category orders](ORDER_FLOW_API.md) or the
[one order flow](ONE_ORDER_FLOW_API.md#admin-intake-switches) enabled, the
queue also includes pre-checkout requests. Use their `requestId` in place of `orderId` (null until
checkout) for detail, assignment, notes and status. The deal uses
`requestVersion` separately from the queue version. Checkout transfers the same
entry and staff history to the new order.

- `GET /ops/big-orders?status=&serviceId=&subcategoryCode=&assignedTo=&q=&limit=&after=`
  - `status`: `open` (default: `pending_review`, `in_review`, `coordinating`), `all`, or a
    single status (`pending_review | in_review | coordinating | ready_for_standard_flow | closed`).
  - `assignedTo`: `me`, `unassigned`, or an admin user ID.
  - Returns `{ items, counts, nextCursor }`, newest `flaggedAt` first.
  - Scoped by review-data / test-operations isolation like other staff collection reads.
- `GET /ops/big-orders/:orderId` → `200 { bigOrder }` (`404 big_order_not_found`).
- `POST /ops/big-orders/:orderId/assign` with `{ assigneeId?, expectedVersion? }`
  - Claims (default `user.id`), assigns an active Operations/Super Admin member, or unassigns (`null`).
  - Assigning from `pending_review` advances status to `in_review`.
  - Audited as `order.big_order_assign`; notifies Operations/Super Admin.
- `POST /ops/big-orders/:orderId/notes` with `{ note?, shopNotes?, expectedVersion? }`
  - Appends an internal note (up to 100 per order) and/or updates `shopNotes`.
  - Audited as `order.big_order_note`; notifies Operations/Super Admin.
- `POST /ops/big-orders/:orderId/status` with `{ status, reason?, shopNotes?, expectedVersion? }`
  - Advances non-money queue status. Moving to `ready_for_standard_flow`, `closed`, or
    re-opening from `ready_for_standard_flow` requires a non-empty `reason`.
  - `closed` is terminal (`409 big_order_closed`).
  - Audited as `order.big_order_status_update`; notifies Operations/Super Admin.

## Database migration

Migration `1796610000000_big_orders_index.js` adds one partial concurrent index
`orders_big_order_idx` on `orders ((data->'bigOrder'->>'status'), created_at DESC, id DESC) WHERE data ? 'bigOrder'`.
Purely additive; rewrites no rows.
