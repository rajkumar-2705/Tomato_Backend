# Tomato Live — Architecture

This document explains how **Tomato Live** is designed, why data is split across PostgreSQL and Redis, how asynchronous dispatch works reliably, and how concurrency races are prevented.

---

## 1. System Component Diagram

```mermaid
flowchart LR
    C["Customer / App"] -->|HTTPS / Socket.IO / SSE| API["Express API + Socket.IO (src/server.js)"]
    R["Restaurant"] -->|HTTPS| API
    D["Rider"] -->|HTTPS / GPS every 5s| API
    PGW["Payment Gateway"] -->|HMAC Webhook| API

    API -->|Source of Truth / ACID TX| PG[("PostgreSQL")]
    API -->|GEO + TTL + Pub/Sub| RD[("Redis")]

    OP["Outbox Publisher (src/workers/outbox.publisher.js)"] -->|FOR UPDATE SKIP LOCKED| PG
    OP -->|Enqueue jobs| Q[["BullMQ: dispatch queue"]]
    Q --> DW["Dispatch Worker (src/workers/dispatch.worker.js)"]
    DW -->|GEOSEARCH + freshness| RD
    DW -->|Create offers / Expire / Sweep| PG
    DW -->|Publish events| RD
    RD -->|Pub/Sub tomato:events| API
```

---

## 2. Why PostgreSQL and Redis Are Split

| Responsibility | Store | Reason |
| --- | --- | --- |
| Orders, items, payments, webhook events, offers, assignments, rider capacity, audit history, outbox events | **PostgreSQL** | Strong ACID transactions, row-level locking, unique partial indexes, `CHECK` constraints, exact `NUMERIC` arithmetic, authoritative clock (`NOW()`). |
| Rider live GPS coordinates (`riders:geo`), 60s location freshness TTL keys, heartbeat throttling, active-order lookup cache, realtime Pub/Sub fan-out, BullMQ queues | **Redis** | High-frequency writes (every 5s per rider) would overload PostgreSQL. `GEOSEARCH` computes nearby riders in memory in sub-millisecond time. |

---

## 3. Request & Lifecycle Flows

### A. Order Creation Flow (Idempotent)

```mermaid
sequenceDiagram
    participant C as Customer
    participant API as Express API
    participant PG as PostgreSQL

    C->>API: POST /api/orders (Idempotency-Key)
    API->>PG: BEGIN
    API->>PG: Check existing (customer_id, idempotency_key)
    alt Already exists
        PG-->>API: Existing order
        API-->>C: 200 OK (same order)
    else New order
        API->>PG: Verify restaurant is open
        API->>PG: INSERT orders (PLACED, PENDING)
        API->>PG: INSERT order_items
        API->>PG: INSERT payments (PENDING)
        API->>PG: INSERT order_status_history (PLACED)
        API->>PG: COMMIT (UNIQUE constraint backs race safety)
        API-->>C: 201 Created
    end
```

### B. Payment Webhook Flow

1. Express captures `req.rawBody` during JSON parsing.
2. `verifyWebhookSignature` parses `X-Signature: t=<unix_seconds>,v1=<hex>`, rejects timestamps older/newer than 300s, computes `HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<rawBody>")`, and compares using `crypto.timingSafeEqual`.
3. Inside a transaction:
   - `INSERT INTO webhook_events (id, event_type) ON CONFLICT (id) DO NOTHING RETURNING id`. If no row is returned, the event was already processed → return `200 OK`.
   - Lock `payments` and `orders` rows (`FOR UPDATE OF p, o`).
   - Verify exact numeric amount match in PostgreSQL (`$1::numeric = $2::numeric`).
   - Update `payments.status = 'SUCCESS'` and `orders.payment_status = 'SUCCESS'`.
   - Commit and emit `payment:updated` on Redis Pub/Sub.

### C. Transactional Outbox Flow

When a restaurant marks an order `READY`:
1. In **one** PostgreSQL transaction, the API updates `orders.status = 'READY'`, writes an `order_status_history` row, and inserts `outbox_events` with `event_key = 'ORDER_READY:<orderId>'` (`ON CONFLICT DO NOTHING`).
2. Either both commit or neither commits — an order can never be stuck `READY` without a dispatch event.
3. The independent `outbox.publisher.js` polls unprocessed rows using `SELECT ... WHERE processed_at IS NULL ORDER BY created_at LIMIT 20 FOR UPDATE SKIP LOCKED`, allowing multiple publisher instances to scale horizontally without double-publishing.
4. For each event, it enqueues a BullMQ job with deterministic `jobId: dispatch-${event.id}` and `removeOnComplete: false`, then sets `processed_at = NOW()`.

### D. Dispatch Worker Flow

1. Worker reads `order` and restaurant `(lat, lng)` from PostgreSQL and confirms `status = 'READY'`.
2. Worker queries Redis `GEOSEARCH riders:geo FROMLONLAT <lng> <lat> BYRADIUS <radius> km ASC WITHDIST COUNT 250`.
3. Worker batches freshness checks via `MGET rider:location:<id>:updatedAt`. Any rider missing a freshness key is lazily pruned from `riders:geo` with `ZREM` so offline riders cannot crowd out online riders.
4. Inside a PostgreSQL transaction (canonical lock order `orders → riders → rider_offers`):
   - Locks `orders` (`FOR UPDATE`) and confirms `status = 'READY'`.
   - Exits if an active assignment already exists in `rider_assignments` (`released_at IS NULL`).
   - Checks for an existing `PENDING` offer. If it already expired in DB (`expires_at <= NOW()`), marks it `EXPIRED` and continues.
   - Loops over nearby fresh riders using `FOR UPDATE OF r SKIP LOCKED`, selecting the nearest rider with `is_available = TRUE`, `current_load + pending_unexpired_offers < capacity`, and no prior offer for this order.
   - Inserts `rider_offers` with `expires_at = NOW() + (<OFFER_TIMEOUT_SECONDS> * INTERVAL '1 second')`.
   - Commits.
5. **After** commit, schedules delayed `expire-offer` job for `OFFER_TIMEOUT_SECONDS`.
6. Emits `offer:created` over Redis Pub/Sub.
7. If no eligible rider is found, schedules a delayed retry job with exponential backoff (5s → 60s max) using a **cycle-scoped `jobId`** (`dispatch-retry-<orderId>-<cycleId>-<attempt>`) so retained completed jobs from earlier cycles never suppress future retries.

### E. Offer Acceptance Flow

1. Validates rider ownership and performs a non-locking lookup on `rider_offers` to obtain `order_id`.
2. Begins transaction and acquires locks in **canonical deadlock-free order**:
   `orders` (`FOR UPDATE`) → `riders` (`FOR UPDATE`) → `rider_offers` (`FOR UPDATE`).
3. Evaluates expiry strictly against PostgreSQL `NOW()`:
   - If expired, updates offer to `EXPIRED`, commits, schedules redispatch after commit, and returns `410 GONE` (`OFFER_EXPIRED`).
4. Verifies `order.status = 'READY'`, no active assignment exists, and `rider.current_load < rider.capacity`.
5. Updates offer to `ACCEPTED`, defensively cancels any other `PENDING` offers for the order, inserts into `rider_assignments`, increments `riders.current_load`, recalculates `is_available = (current_load < capacity)`, writes `order_status_history`, and commits.
6. Database `23505` / `23514` constraint errors are mapped cleanly to `409 ORDER_ALREADY_ASSIGNED` / `409 RIDER_CAPACITY_EXCEEDED`.
7. Clears Redis cache `rider:activeOrders:<riderId>` and publishes `order:assigned`.

### F. Offer Expiration & Recovery Flow

- **Primary path**: Delayed BullMQ job `expire-offer` runs after 30 seconds, locks the offer row, checks `expires_at - NOW()` in PostgreSQL, marks `EXPIRED` if due, and enqueues `redispatch-<offerId>`.
- **Crash-recovery sweep**: Every 5 seconds, `dispatch.worker.js` sweeps up to 50 `PENDING` offers where `expires_at <= NOW()` using `FOR UPDATE SKIP LOCKED`, marks them `EXPIRED`, and enqueues `redispatch-<offerId>`. Even if Redis lost delayed jobs or a worker died between commit and enqueue, offers still expire and redispatch automatically.

### G. GPS Location Update Flow

1. Authenticated rider posts `{ latitude, longitude }` to `POST /api/riders/:id/location`.
2. Ownership is verified (`riders.user_id = req.user.id`).
3. Single Redis pipeline executes:
   - `GEOADD riders:geo <lng> <lat> <riderId>`
   - `SET rider:location:<riderId>:updatedAt <ms> EX <RIDER_OFFLINE_SECONDS>`
   - `SET rider:heartbeat:<riderId> 1 EX 60 NX`
4. PostgreSQL `riders.last_seen_at` is only updated when the 60s `NX` lock is acquired (cutting DB writes by ~12× for 5-second pings).
5. Active order IDs for the rider are cached in Redis (`rider:activeOrders:<riderId>`, 15s TTL with empty sentinel) and invalidated on assignment/release. For each active order, an approximate ETA estimate is computed and `rider:location` is published to Redis Pub/Sub.

### H. Live Tracking Flow

- Clients subscribe via **Socket.IO** (`order:join`), **SSE** (`GET /api/orders/:id/tracking/stream`), or poll **REST** (`GET /api/orders/:id/tracking`).
- Authorization checks run against PostgreSQL before any client can join a room or read a snapshot.
- Every API instance subscribes to Redis Pub/Sub channel `tomato:events` and broadcasts matching events to local Socket.IO rooms and SSE clients.

---

## 4. Database Relationships

```mermaid
erDiagram
    users ||--o| customers : "profile"
    users ||--o| restaurants : "profile"
    users ||--o| riders : "profile"
    customers ||--o{ orders : "places"
    restaurants ||--o{ orders : "receives"
    orders ||--o{ order_items : "contains"
    orders ||--|| payments : "has"
    orders ||--o{ rider_offers : "dispatches"
    riders ||--o{ rider_offers : "receives"
    orders ||--o{ rider_assignments : "assigned via"
    riders ||--o{ rider_assignments : "delivers"
    orders ||--o{ order_status_history : "audits"
```

---

## 5. Concurrency & Locking Strategy

1. **Canonical lock ordering**: All multi-table mutating transactions (`dispatchOrder`, `acceptRiderOffer`, `updateOrderStatus`) lock rows in the order **`orders` → `riders` → `rider_offers`** to prevent deadlocks.
2. **Database constraints as final line of defense**:
   - `UNIQUE (customer_id, idempotency_key)` on `orders`
   - `UNIQUE (order_id)` on `payments`
   - Partial unique index `idx_one_pending_offer_per_order` on `rider_offers (order_id) WHERE status = 'PENDING'`
   - Partial unique index `idx_one_active_assignment_per_order` on `rider_assignments (order_id) WHERE released_at IS NULL`
   - `CHECK (current_load >= 0)` and `CHECK (current_load <= capacity)` on `riders`
   - `PRIMARY KEY (id)` on `webhook_events`
   - `UNIQUE (event_key)` on `outbox_events`
3. **Authoritative clock**: Offer expiry always compares against PostgreSQL `NOW()`, never Node.js wall-clock time.

---

## 6. Retry & Failure Recovery Strategy

- **Worker crashes**: BullMQ retains unacknowledged jobs and stalls-checks them; the periodic DB sweeper recovers any missed offer expirations.
- **Duplicate queue jobs**: Outbox jobs use deterministic `dispatch-${event.id}` (`removeOnComplete: false`); DB uniqueness checks guarantee idempotency even if a job executes twice.
- **Redis retry collisions**: Retries after offer expiry/rejection use cycle-scoped `jobId`s so retained completed jobs cannot suppress new retry chains.
- **Stale rider locations**: 60s Redis TTL keys plus lazy `ZREM` cleanup in `dispatch.worker.js`.
- **PostgreSQL transient failures**: Rollbacks release pooled clients cleanly; heartbeat `NX` Redis keys are deleted on DB write failure so the next ping retries the heartbeat.
- **Graceful shutdown**: API server, outbox publisher, and dispatch worker all handle `SIGINT`/`SIGTERM`, closing HTTP/Socket.IO/Worker/Queue/Redis/Pool cleanly.
