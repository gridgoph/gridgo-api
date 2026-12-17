# Per-product big order limits and Admin big order queue

Implements the non-money-movement parts of [gridgo-api#562](https://github.com/gridgoph/gridgo-api/issues/562)
(per-product big order limits, the big-order flagging rule, the Admin big order queue,
and Shirts/Jackets catalog rows). See
[held payments and fixed-price Express](HELD_PAYMENTS_API.md) for the separate
release switches and payment workflow.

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
saved by staff). Revision 4 (decided 11 December 2026) raises only Business cards from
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

When `bigOrders.enabled` is `true`, checkout evaluates all lines in the order against the
active `add_products_services` limits:

- Express / `per_page` lines count total printed pages/sheets (`colourPricing.totalSheets`,
  or `documentPages.printed * copies`, or `measurement.pages * copies`).
- `per_package` listings multiply ordered packs by `packageQty`.
- Other listings use `line.quantity`.
- Multiple lines of the same service in one order are summed before comparison.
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
