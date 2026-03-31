# Write-Up: Bug Analysis, Fixes & Trade-offs

## Issues Found

### 1. Double-charging under concurrency (chargeOrder — race condition)

**Root cause:** The order status check (`order.status !== "PENDING"`) and subsequent gateway call + DB writes are not atomic. Two concurrent `chargeOrder` requests can both read the order as `PENDING`, both call `paymentGateway.charge()`, both insert a payment record, and both mark the order as `PAID` — resulting in the customer being charged twice.

**Fix:** Wrapped the entire charge flow in a PostgreSQL transaction with `SELECT ... FOR UPDATE` on the order row. The first request acquires the row lock; any concurrent request blocks until the first transaction commits. Once the lock is released, the second request sees `status = 'PAID'` and rejects with 409.

**Why it's safe:** `FOR UPDATE` is a standard pessimistic row-level lock. It serializes concurrent writes to the same order without deadlock risk (we only lock one row). The lock is held for the duration of the gateway call, which adds latency but guarantees correctness.

---

### 2. Non-atomic idempotency key (chargeOrder — Redis read/write gap)

**Root cause:** The original code does `GET idem:key` → (gap) → process charge → `SET idem:key`. Two requests arriving near-simultaneously both see `null` from GET, both proceed, and the second SET overwrites the first — defeating the idempotency guarantee.

**Fix:** After checking for an existing cached result, the code uses `SET ... NX` (set-if-not-exists) to atomically claim the key with a `"processing"` placeholder before proceeding. If the SET fails (key already claimed), the request is rejected as a duplicate. On charge failure, the key is deleted so the client can retry with the same key.

**Why it's safe:** `SETNX` is atomic in Redis. Combined with the `FOR UPDATE` lock, even if two requests bypass the Redis gate (one with a key, one without), the DB lock prevents double execution.

---

### 3. No database transaction (chargeOrder — partial failure risk)

**Root cause:** `createPayment` and `markOrderAsPaid` are separate, independent queries. If the process crashes or the connection drops between them, the payment record exists but the order remains `PENDING` — an inconsistent state.

**Fix:** Both operations now execute within a single `BEGIN ... COMMIT` transaction. If any step fails, `ROLLBACK` ensures no partial state is persisted.

---

### 4. Webhook deduplication not enforced (processPaymentWebhook)

**Root cause:** No UNIQUE constraint on `payment_events.provider_event_id`. The same webhook can be delivered multiple times (standard behavior for payment providers), and each delivery creates a new event row and re-triggers the order status update.

**Fix:**
- Added `CREATE UNIQUE INDEX ... ON payment_events(provider_event_id)` to the schema.
- Changed the INSERT to use `ON CONFLICT (provider_event_id) DO NOTHING`.
- If the INSERT returns zero rows (duplicate), the webhook is acknowledged but no further processing occurs.

---

### 5. Unsafe order status transitions (processPaymentWebhook)

**Root cause:** `markOrderAsPaid` unconditionally sets `status = 'PAID'` regardless of the current state. A stale or replayed `payment_succeeded` webhook could flip a `FAILED` order to `PAID`, which is an invalid business state transition.

**Fix:** The UPDATE query now includes `WHERE status = 'PENDING'`, ensuring only valid transitions occur: `PENDING → PAID` and `PENDING → FAILED`. A `markOrderAsFailed` function was added for `payment_failed` events. If the order is already in a terminal state, the UPDATE is a no-op.

---

### 6. Webhook handler lacks input validation and transaction

**Root cause:** Missing validation on required fields, and the event insert + order update are not atomic.

**Fix:** Added input validation and wrapped the entire webhook handler in a DB transaction.

---

## Summary of Changes

| File | Change |
|------|--------|
| `src/db/schema.sql` | Added UNIQUE index on `payment_events.provider_event_id`, index on `payments.order_id` |
| `src/repositories/ordersRepository.js` | Added `getOrderByIdForUpdate()` with `FOR UPDATE`, `markOrderAsFailed()`, made `markOrderAsPaid` guard on `status = 'PENDING'`, added `client` parameter for transactions |
| `src/repositories/paymentsRepository.js` | Added `ON CONFLICT DO NOTHING` for webhook events, added `client` parameter for transactions |
| `src/services/ordersService.js` | Full rewrite of `chargeOrder` (transaction + FOR UPDATE + atomic idempotency), full rewrite of `processPaymentWebhook` (dedup + transaction + status guard) |
| `tests/` | New test suites for concurrency, idempotency, deduplication, atomicity, and API integration |

## Trade-offs & Remaining Risks

1. **Gateway call inside the DB lock:** The `FOR UPDATE` lock on the order row is held while the external payment gateway is called. This means if the gateway is slow (up to 600ms per the mock), other charge attempts for the same order are blocked. This is an intentional correctness-over-throughput trade-off. In a higher-scale system, you might move to an optimistic approach (claim via status column CAS, then call gateway, then finalize) or a state-machine with a `CHARGING` intermediate state.

2. **Gateway timeout ambiguity:** If `paymentGateway.charge()` throws a timeout error, we can't know if the charge actually went through on the provider's side. The current fix rolls back the local transaction and releases the idempotency key so the client can retry. In production, you'd want a reconciliation mechanism (polling the provider by txn reference) or rely on the webhook as the source of truth for final settlement.

3. **Redis idempotency key is a best-effort layer:** If Redis is down, the idempotency check is skipped (the `FOR UPDATE` lock still prevents double-charging). In a stricter system, you'd fail closed (reject the request if Redis is unavailable). The current approach prioritizes availability.

4. **Single-node Redis:** The `SET ... NX` approach works for a single Redis instance. In a Redis Cluster or multi-region setup, there's a small window where the NX guarantee can break during failover. Redlock or a DB-backed idempotency table would be more robust.

5. **No `CHARGING` intermediate state:** The order goes directly from `PENDING` to `PAID`. A more robust state machine would include `CHARGING` to make the in-flight state explicit and support timeout recovery.
