# Design preview

GET /auth/me and GET /auth/me/{client,supplier,rider,ops,admin} add an optional
`user.designPreview` for an active selected tester. It has the shape
`{ "enabled": true, "minimumBuilds": { "android": 0, "ios": 0 } }`. Build
numbers refer to the selected app only. Zero means there is no minimum.
Never compare Android and iPhone numbers. A missing field, an old API, an
unconfirmed identity or a change of account means the ordinary experience.
Check the authenticated projection again on return to the foreground. Keep
the result in memory only and discard stale replies on account or role changes.

The database owns both the release switch and the allowlist of GRIDGO account
IDs. No email, app header, review-data bit, staff title, order history or
founding tester reward enrolls a person. The default is off, with an empty
roster. Enabling a trial does not grant membership, make a shop eligible or
allow a PIN worker to act as an owner. A PIN worker never inherits the
signed-in account's preview. Staff with their own sign-in need their own entry. The API checks the signed-in person,
including when working for a shop, on every preview action. Unavailable
preview resources answer 404. Normal role and record checks still apply.
Disabling the switch stops new trial actions. Orders keep their stored terms.

See [shop team messages](TEAM_CHATS_API.md) for gated group and private conversations and foreground presence.

Client and supplier native builds send X-GRIDGO-App in the existing rider
format, e.g. `client/1.0.123+123` or `supplier-ios/1.0.0+42`. The app compares
its own installed build with the matching positive minimum. Below the minimum
show Update now and Check again before leaving the update page. A build with
no identifiable number (including Expo Go) keeps working. Normal optional
updates and the rider's existing custody checks are independent.

## Products

See [preview products](PREVIEW_PRODUCTS_API.md) for shop drafts, review, signed photos, configured quotes and private carts.

## Controlling access

A Super Admin can send the complete `designPreview` object in PATCH /settings
with the normal expectedVersion and reason. The only required field is
`enabled`. Optional `client` and `supplier` each take an object with both
`android` and `ios` nonnegative integer build numbers. Omit the whole
designPreview field to leave it unchanged. Only Super Admin sees the policy
in GET /settings. The policy never contains the roster.

Enroll or withdraw an individual account using
`npm run design-preview:set -- <GRIDGO-user-id> --on|--off --reason <reason>`.
The operation writes one audit entry per change under the domain lock. Both
the switch and that account must be enabled. Disabling the switch leaves the
roster intact. No role, entitlement or review-data flag is changed. Migration
1798569000000 creates the empty table, with no changes to existing accounts.

See [shop setup and map photos](SHOP_SETUP_API.md) for the owner checklist,
review queue, gated upload purpose and signed-in client gallery.
