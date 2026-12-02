# Shop map visibility

Operations and Super Admin control whether each shop appears in discovery for
Clients, Other shops and Riders. All three switches default to shown. Shop
approval, listing approval, account standing, availability and Express
capability still determine which surfaces can show the shop.

Apply migration `1796187600000_shop_map_visibility` before serving these routes.

## Dashboard

Send the staff Clerk session for these private routes.

| Method and path | Response |
| --- | --- |
| `GET /ops/shops/map-visibility` | `{shops: [{supplierId, shopName, mapVisibility}]}` for the shops list |
| `GET /ops/shops/:supplierId/map-visibility` | `{supplierId, mapVisibility, history}` for one shop |
| `PATCH /ops/shops/:supplierId/map-visibility` | Applies the supplied switches and returns the same shape as the detail read |

`mapVisibility` is `{clients: boolean, shops: boolean, riders: boolean, version: number}`.
Use its own version for edits. For instance, send this body to hide a shop from
clients and leave its other audience switches as set.

```json
{"expectedVersion":1,"clients":false,"reason":"Map visibility review"}
```

Send at least one switch as a JSON boolean. The optional `reason` is trimmed and
can contain up to 2,000 characters. A stale version returns
`409 shop_map_visibility_stale`. Reload the detail before retrying. An edit that
matches the current values returns the existing version and history.

Each actual edit stores one audit entry and advances the version. The detail
returns the latest 100 changes, newest first, with
`{id, at, actorId, actorName, actorRole, reason, before, after}`. Both snapshots
are complete `mapVisibility` objects. Test Operations uses its review-data shop
scope and sees history from actors visible in that scope.

Unauthenticated requests return `401 unauthorized`. Other roles receive
`403 forbidden`. Missing shop profiles return `404 supplier_profile_not_found`.
Malformed bodies return `400 invalid_shop_map_visibility`.

## App behavior

- Catalogue shop lists, details, items and media use the authenticated app
  role. Anonymous catalogue requests use the Clients switch. Suppliers can
  still read their own shop. Staff catalogue views retain staff access.
- Express printer GET and POST, Featured Prints, match results and new
  catalogue selections obey the audience switches. A client working from an
  already prepared cart can complete it through the existing eligibility gates.
- Supplier leaderboard peers respect the Other shops switch.
- A rider can still accept an order already offered through dispatch. The
  pickup pin and supplier details of a hidden shop are withheld until the
  rider is assigned. Once assigned, the rider receives the order's saved
  pickup, even if the shop has since been hidden or moved.
- Existing orders and staff assignment or reassignment use their existing
  access and eligibility rules.

The API filters discovery results before pagination and filter counts. The
shop switches and staff history are available on the dashboard routes only.
