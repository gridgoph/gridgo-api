# GRIDGO API

Keep the print-order lifecycle consistent across every app and role.

Infer the deliverable and observable acceptance criteria from the request. For implementation, choose reversible defaults and continue through verification without waiting for routine approval. Diagnose failures, correct them within scope and rerun checks. If a decision or missing access blocks one part, continue independent work. Preserve existing edits and respect review-only requests. Report the result, evidence and remaining gaps.

The newest request decides how a feature works. This file, the guides, comments and tests describe today's behaviour and are not a reason to keep it. Update them with the feature.

[Shared working defaults and example prompts](WORKFLOWS.md)

## Project boundaries

- Use the existing Node HTTP service and approved dependency set. Clerk verifies identity. PostgreSQL memberships, selected role, account standing and record relationships authorize access. Keep enrollment, first-admin CLI bootstrap and review-data isolation intact. Return role-safe projections and stable error codes.
- PostgreSQL 17 owns domain data. Use forward migrations, transaction-scoped locking and atomic domain, audit, notification and outbox writes. Respect scoped reads and saves. MinIO stores private bytes. Authorize uploads, attachment and downloads separately. Keep production seeding limited to reference data.
- Money is safe integer PHP centavos. Preserve frozen pricing, deadlines, installments, payout plans and holds. Use basket-level confirmation for shared receipts. Verify role visibility whenever adding a field to an order.

## Acceptance criteria

- Check affected contracts, consumers and old payloads. Test the successful action and meaningful denials. For financial or lifecycle changes cover replay, concurrency, holds and transaction integrity where applicable. Keep SQL and JavaScript invariants aligned.
- Use focused `node --test` cases and appropriate integration coverage. The suite truncates data. For integration tests, migrate a disposable PostgreSQL database whose name includes a separate `test` segment. Set `TEST_DATABASE_URL` for `npm test` and use the same isolated target as `DATABASE_URL` for direct runs. Confirm database tests actually ran. Mock external side effects.

See [engineering reference](ENGINEERING.md) for subsystem constraints, [operational model](docs/OPERATIONAL_MODEL_V2_API.md) and the relevant [feature contract](docs) for behavior, [README](README.md) for setup and [deployment](docs/DEPLOYMENT.md) for releases.
