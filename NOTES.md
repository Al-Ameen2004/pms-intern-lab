# Implementation notes (draft; verification pending)

## Concurrency guarantees

- Booking creation, front-desk transitions, maintenance creation and webhook ingestion take the same PostgreSQL transaction-scoped advisory lock before reading inventory. This serializes cooperating writers across processes, including the last-room case. The trade-off is reduced throughput. Writers bypassing this lock can break cross-table guarantees.
- Half-open date ranges permit same-day turnover. Calendar validation uses the property's timezone and shared stay/horizon constants.
- Guest lookup by email or phone and idempotency-key lookup occur under the same lock as creation. Repeated successful keys return the saved response. This assumes keys are scoped to this single-property booking endpoint; different payloads using the same key are not distinguished.
- Channel event IDs are unique per channel. Ingestion and replay run in one transaction. Early cancellations are parked and replayed before creation returns. Terminal bookings are not resurrected. Active modifications reallocate inventory under the same lock, excluding the booking being modified from conflict checks, and append an audit event.
- Maintenance and booking creation check both inventory tables while holding the lock. Availability reads use the same lock for a consistent view of cooperating writers; availability is not a promise that a later request will succeed.
- State transitions and expiration write audit rows in the same transaction as the state change.

## Required questions

1. SELECT FOR UPDATE on existing bookings cannot lock a missing booking row. Two requests can both see an empty interval. Locking a stable inventory resource before checking, or using the shared advisory lock here, avoids that race among cooperating writers.
2. Booking and audit inserts are in one transaction. A crash before commit rolls back both; after commit both persist. This would fail if either insert used an independent connection outside the transaction.
3. Creation, maintenance, webhook ingestion and front-desk actions lazily cancel expired holds and append audit events. Availability ignores expired holds even before cleanup. A failed transaction may roll back cleanup, so the next successful inventory operation retries it. No cron is required for allocation.
4. The exclusion constraint is a database-level backstop against overlapping bookings even if an application check is stale or bypassed. It cannot alone enforce booking-versus-maintenance conflicts across separate tables; the shared locking protocol is required for those.

## Verification status

The initial implementation passed all six existing tests and all six workspace typechecks on local PostgreSQL. Manual webhook scenarios exercised creation, deduplication, early cancellation responses, stale modification, conflicts, same-day stays, invalid dates and signatures. The final active-modification change still requires a fresh typecheck and tests. The original demo was not reproduced before edits. Hidden acceptance tests are unavailable. Exact raw-body verification in test harnesses without rawBody enabled remains a limitation.
