# GRIDGO API — Product Requirements

> The exact mobile/API state contract is `docs/OPERATIONAL_MODEL_V2_API.md`. File and taxonomy contracts are `docs/STORAGE_API.md` and `docs/TAXONOMY_API.md`.

## Purpose

GRIDGO is a centralized Davao printing platform connecting clients, accredited print suppliers, riders, Operations, and Super Admin. The API supports the Order → Print → Deliver lifecycle while keeping platform governance and money movement under server control.

## Platform foundations

- PostgreSQL 17 is the only domain persistence system. MinIO stores private file bytes; PostgreSQL stores metadata only.
- Clerk is the only identity/session provider, including Google sign-in. GRIDGO roles remain authoritative in PostgreSQL.
- Money uses integer PHP minor units. A client service fee is added to the supplier subtotal and collected in the initial online installment; later online/direct-at-store amounts follow the accepted payment plan. Cash delivery is off by default; its wallet, custody and remedy contract is `docs/CASH_ON_DELIVERY_API.md`.
- Fresh seed creates catalog, taxonomy, zones, and settings only. It creates no accounts or operational data.

## Roles and onboarding

| Role | Provisioning | Operational gate |
|---|---|---|
| client | Clerk sign-in then `POST /auth/clerk/activate`; optional fixed business application | personal access is immediate; business capabilities require approval |
| supplier | Clerk sign-in then fixed supplier enrollment; an existing identity keeps its other memberships | Live service review remains required; complete pending shops may match online under verification limits |
| rider | Clerk sign-in then fixed rider enrollment, document intake, and explicit submit | Starter dispatch after required evidence, then unlimited dispatch after approval |
| ops_admin | Super Admin role assignment | database role is authoritative |
| super_admin | one-time CLI bootstrap for the first admin; later audited role assignment | database role is authoritative |

The API stores no passwords and issues no sessions. `/auth/login` and `/auth/signup` are removed. Client-settable Clerk metadata never grants a GRIDGO role.

Client users have explicit `accountType: individual | business | organization`. Activation defaults to `individual`; a business application explicitly creates the business profile, and the type is never inferred from `orgName`. Non-client roles omit the field.

## Product and supplier catalogue

The platform-governed taxonomy contains five categories and twenty-two subcategories. Materials and finishes reference flat category codes. `GET /taxonomy` derives `categoryTree` per response and never persists it.

Supplier service states are `draft | pending_verification | live | suspended | withdrawn`. Operations/Super Admin verifies live capability. Matching remains explainable and manual: an eligible supplier (approved or within the pending-shop verification policy) needs at least one live service covering product family, material, quantity, and zone.

## Orders, money, and fulfilment

- Orders snapshot client dropoff, assigned supplier pickup, distance band, delivery fee, and accepted price.
- The service fee uses progressive 45%/25%/15% brackets at PHP 2,000/20,000 of shop principal, snapshotted per shop/deadline group (legacy quotes retain their flat rate; see `docs/SERVICE_FEE_API.md`); delivery is a separate charge split between the rider and GRIDGO at the snapshotted rider rate.
- Generalized online installments, component allocations, and supplier payout milestones have independent relational records.
- Supplier payout never exceeds confirmed supplier-principal collection. Regular online jobs are paid across proof-gated stages of the shop's own cost, snapshotted per order: start of production 40%, delivered 35%, issue window closed 25% (orders placed before 25 Sep 2026 keep printing 50%, packaging 15%, delivered 25%, retention 10%). Only Operations or Super Admin release a stage, after reviewing its proof; nothing releases on a state change, the window timer, or the client's confirmation.
- Version-2 handovers require finished, unpacked product photos and GRIDGO QA before rider readiness. The rider checks the unpacked products, photographs packing at the counter, and records the supplier signature before pickup. Legacy payout-plan-1 and already-ready jobs keep their handover. Staff corrections require a listed reason plus a note and append-only audit. See `docs/SHOP_HANDOVER_API.md`.
- Claims hold payout. Client issues during the global issue window create an automatic claim hold.
- Rider pickup requires exact counter counts against ordered pieces and all six checks; failures create an Operations escalation and tell the shop what to fix.
- Delivery requires file-backed photo or signature evidence and opens the issue window.
- Order/payment/payout/credit/claim/issue changes commit atomically with audit and notification records.

Clients receive item subtotal, service fee, delivery, total, and their accepted installment plan, but never supplier payout or milestone amounts. Use the role-aware projection in `src/operational-model.js` for every order response.

## Geography

Orders carry `pickup` and `dropoff` map points; suppliers carry a shop point; rider pings retain timestamped coordinates. Current queries retrieve a point or the latest ping for one order, so constrained latitude/longitude columns are sufficient. Introduce PostGIS only when SQL radius or nearest-neighbor matching becomes a real query.

## Files and notifications

Artwork, fulfilment proof, delivery evidence, supplier images, and verification documents remain private MinIO objects. API records use opaque file IDs and authorize short-lived signed downloads.

Notifications are durable, caller-scoped PostgreSQL inbox rows. Event coverage, silent refresh, push privacy, and delivery guarantees are defined in [Realtime events](docs/REALTIME_EVENTS.md).

## Non-goals

- live PayMongo/card collection, provider sub-accounts, or automated wallet top-ups;
- automatic supplier assignment;
- runtime geocoding;
- PostGIS before spatial database queries exist;
- storing file blobs in PostgreSQL;
- local passwords, demo users, JSON persistence, or data import from the retired store.

## Acceptance

- Real PostgreSQL constraints, foreign keys, indexes, ordered migrations, and transactional multi-row mutations.
- Clerk JWT verification with exact issuer and authorized-party checks; unauthenticated and wrong-role requests fail closed.
- Complete v2 lifecycle for order, QR payment, collection-capped payout, dispatch, issue, claim, audit, and notification behavior.
- Compose starts PostgreSQL, migrates, seeds reference data, initializes MinIO, and serves healthy API responses.
- CI tests against PostgreSQL 17 and proves the named database volume survives API replacement and PostgreSQL container recreation.
- Deployment requirements and first-administrator bootstrap are unambiguous in `docs/DEPLOYMENT.md`.
