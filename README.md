# Tomato Live

Real-time food-order management, asynchronous rider dispatch, and live delivery tracking backend built with Node.js, Express, PostgreSQL, Redis, BullMQ, and Socket.IO.

---

## 1. Project Overview

Tomato Live handles the end-to-end backend lifecycle of a food delivery order: customer placement, idempotent payment webhook confirmation, restaurant preparation, asynchronous proximity-based rider dispatch with 30-second offer expiry, concurrency-safe rider acceptance, delivery tracking, and grounded order support.

## 2. Problem Statement

A single-city food delivery platform handling ~50,000 orders/day must:
- Assign nearby online riders quickly without blocking HTTP requests.
- Never assign the same order to two riders simultaneously.
- Never exceed a rider's concurrent delivery capacity.
- Automatically expire unanswered offers after 30 seconds and retry eligible riders.
- Process payment webhooks safely under retries and forged signatures.
- Stream live order status and rider GPS updates with strict authorization.

## 3. Main Features

- JWT authentication with role-based access (`customer`, `restaurant`, `rider`, `admin`).
- Idempotent order creation (`Idempotency-Key` header).
- HMAC-SHA256 signed payment webhook with timestamp tolerance and replay protection.
- Complete order lifecycle (`PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` and `CANCELLED`) with audit trail (`order_status_history`).
- Transactional outbox + BullMQ asynchronous rider dispatch using Redis `GEOSEARCH`.
- Atomic offer acceptance & rejection with 30-second expiry and automatic redispatch.
- Crash-recovery sweeper for missed expired offers and lazy pruning of stale Redis GEO entries.
- Live order tracking via **REST snapshot**, **Server-Sent Events (SSE)**, and **Socket.IO**.
- Evaluation actor creation endpoint (`POST /api/eval/actors`) guarded by `EVAL_ENABLED`.
- Data-grounded AI support endpoint (`POST /api/support/ask`) with optional Gemini API enhancement.
- Complete OpenAPI 3.0 / Swagger UI documentation at `/api-docs`.
- Integration tests (Vitest + Supertest) and load simulator (`200 orders / 100 riders`).

## 4. Technology Stack

- **Runtime**: Node.js (ESM, `>=20`, developed on Node 24+)
- **HTTP & Realtime**: Express 5, Socket.IO, SSE, Helmet, CORS, Pino HTTP logger
- **Primary Database**: PostgreSQL 16 (`pg`)
- **Geo / Cache / Queue / PubSub**: Redis 7 (`ioredis`), BullMQ
- **Validation & Security**: Zod, JWT (`jsonwebtoken`), `bcryptjs`, HMAC-SHA256 (`node:crypto`)
- **Docs & Testing**: Swagger UI (`swagger-ui-express`), Vitest, Supertest
- **Local Infrastructure**: Docker Compose

## 5. System Architecture

See [ARCHITECTURE.md](./ARCHITECTURE.md) for full Mermaid diagrams and locking details.

- **API Server** (`src/server.js` + `src/app.js`): Express REST API, Socket.IO server, SSE streams, Redis Pub/Sub subscriber.
- **Outbox Publisher** (`src/workers/outbox.publisher.js`): Polls PostgreSQL `outbox_events` and publishes dispatch jobs to BullMQ.
- **Dispatch Worker** (`src/workers/dispatch.worker.js`): Searches Redis GEO for fresh nearby riders, locks capacity in PostgreSQL, creates 30s offers, expires unanswered offers, and sweeps overdue offers.

## 6. Database Design

Tables (see `database/schema.sql`, `database/phase5-dispatch.sql`, `database/phase6-complete.sql`):
- `users`, `customers`, `restaurants`, `riders`
- `orders`, `order_items`, `order_status_history`
- `payments`, `webhook_events`
- `rider_offers`, `rider_assignments`
- `outbox_events`

Key safety constraints:
- `UNIQUE (customer_id, idempotency_key)` on `orders`
- `UNIQUE (order_id)` on `payments`
- Partial unique index: one `PENDING` offer per order (`idx_one_pending_offer_per_order`)
- Partial unique index: one active assignment per order (`idx_one_active_assignment_per_order`)
- `CHECK (current_load >= 0)` and `CHECK (current_load <= capacity)` on `riders`

## 7. Dispatch Workflow

1. Restaurant marks order `READY` (`POST /api/orders/:id/status`).
2. Status update + `outbox_events` row commit atomically.
3. Outbox publisher enqueues a BullMQ `dispatch-order` job.
4. Dispatch worker finds nearby fresh riders in Redis GEO, locks the nearest eligible rider (`current_load + pending_offers < capacity`), creates a 30s offer, and schedules `expire-offer` after commit.
5. Rider accepts (`POST /api/riders/:id/offers/:offerId/accept`) or rejects (`.../reject`). If unanswered for 30s, the offer expires and the order is redispatched automatically.

## 8. Transactional Outbox Explanation

Writing the `ORDER_READY` event to `outbox_events` inside the same PostgreSQL transaction as the order status change eliminates dual-write inconsistency between PostgreSQL and Redis/BullMQ. Publishers claim rows safely using `FOR UPDATE SKIP LOCKED`.

## 9. Redis Geospatial Location Handling

- Riders post GPS updates every ~5s to `POST /api/riders/:id/location`.
- Coordinates are stored in `riders:geo` (`GEOADD`) with a separate freshness key `rider:location:<riderId>:updatedAt` expiring after `RIDER_OFFLINE_SECONDS` (default 60s).
- PostgreSQL `last_seen_at` writes are throttled to once per minute per rider using `SET rider:heartbeat:<riderId> 1 EX 60 NX`.
- Stale riders missing their freshness key are lazily pruned from `riders:geo` during dispatch searches.

## 10. BullMQ Worker Explanation

The `dispatch` queue runs two job types:
- `dispatch-order`: finds the nearest eligible rider and issues an offer, or retries with exponential backoff (cycle-scoped `jobId` avoids collisions with retained completed jobs).
- `expire-offer`: expires a `PENDING` offer using PostgreSQL `NOW()` and immediately enqueues redispatch.

A 5-second database sweep in `dispatch.worker.js` recovers any missed expiry jobs after a crash or Redis restart.

## 11. Payment Webhook Verification

```text
X-Signature: t=<unix_seconds>,v1=<hex_signature>
signature = HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<timestamp>.<raw_request_body>")
```

- Verified against the exact `rawBody` buffer.
- Rejects timestamps older/newer than 300 seconds.
- Compared with `crypto.timingSafeEqual`.
- Duplicate `id` values are absorbed safely via `webhook_events` primary key.
- Amounts are compared exactly using PostgreSQL `NUMERIC`.

## 12. API Endpoint List

Interactive documentation is served at **`/api-docs`** (raw JSON at `/api-docs.json`).

| Method | Path | Auth / Role | Purpose |
| --- | --- | --- | --- |
| GET | `/health` | Public | API, PostgreSQL, and Redis health check |
| POST | `/api/auth/register` | Public | Register customer and return JWT |
| POST | `/api/auth/login` | Public | Authenticate and return JWT |
| GET | `/api/auth/me` | Authenticated | Current user profile |
| POST | `/api/orders` | `customer` | Create order (`Idempotency-Key` required) |
| GET | `/api/orders/:id` | Owner / Assigned Rider / Admin | Get order, items, rider, audit history |
| POST | `/api/orders/:id/status` | Role-checked | Transition status (`ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED`) |
| GET | `/api/orders/:id/tracking` | Owner / Assigned Rider / Admin | Live tracking snapshot with approximate ETA |
| GET | `/api/orders/:id/tracking/stream` | Owner / Assigned Rider / Admin | Real-time SSE tracking stream |
| POST | `/api/payments/webhook` | HMAC `X-Signature` | Confirm payment idempotently |
| POST | `/api/riders/:id/location` | `rider` (owner) | Update GPS coordinates |
| GET | `/api/riders/:id/offers` | `rider` (owner) / `admin` | List rider offers (optional `?status=`) |
| POST | `/api/riders/:id/offers/:offerId/accept` | `rider` (owner) | Atomically accept offer & assign order |
| POST | `/api/riders/:id/offers/:offerId/reject` | `rider` (owner) | Reject offer & trigger redispatch |
| POST | `/api/eval/actors` | `EVAL_ENABLED=true` | Create test customers, restaurants, riders with JWTs |
| POST | `/api/support/ask` | Authorized user | Data-grounded status & delay explanation |

**Socket.IO Tracking**: connect with `auth: { token: "<JWT>" }`, emit `order:join` with `<orderId>`, and listen for `order:snapshot`, `order:status`, `order:assigned`, `rider:location`, and `payment:updated`.

## 13. Authentication and Roles

Pass `Authorization: Bearer <JWT>`. Supported roles:
- `customer`: places orders, tracks own orders, cancels before `READY`.
- `restaurant`: accepts paid orders, marks `READY`, cancels before `PICKED_UP`.
- `rider`: updates own GPS, views/accepts/rejects own offers, marks assigned orders `PICKED_UP` and `DELIVERED`.
- `admin`: full read access and cancellation override.

## 14. Environment Configuration

Copy `.env.example` to `.env` and fill in secure values (never commit `.env`):
- `PORT`, `NODE_ENV`, `CORS_ORIGIN`
- `DATABASE_URL`, `REDIS_URL`
- `JWT_SECRET` (min 32 chars), `JWT_EXPIRES_IN`
- `PAYMENT_WEBHOOK_SECRET`
- `EVAL_ENABLED` (`"true"` only for evaluation/dev, `"false"` in production)
- `DISPATCH_RADIUS_KM`, `OFFER_TIMEOUT_SECONDS`, `RIDER_OFFLINE_SECONDS`
- `GEMINI_API_KEY`, `GEMINI_MODEL` (optional for AI support enhancement)

## 15. Installation Steps

```powershell
git clone <your-public-repo-url>
cd tomato-live
npm install
Copy-Item .env.example .env
# Edit .env with your secrets and DB/Redis URLs
```

## 16. Docker Setup

Start PostgreSQL (mapped to host port `5433`) and Redis (`6379`):

```powershell
docker compose up -d
docker ps
```

Run repeatable migrations (safe to re-run without deleting existing data):

```powershell
npm run migrate
```

## 17. Application Startup

```powershell
# Development (auto-reload)
npm run dev

# Production
npm start
```

Health check: `http://localhost:5000/health`  
Swagger UI: `http://localhost:5000/api-docs`

## 18. Worker Startup

Run each worker in its own terminal (independently scalable):

```powershell
# Terminal 2: Outbox publisher
npm run worker:outbox

# Terminal 3: Dispatch worker
npm run worker:dispatch
```

## 19. Testing Instructions

Ensure PostgreSQL and Redis are running, then run:

```powershell
npm test
```

The Vitest + Supertest suite covers auth, order idempotency, webhook signature/replay/amount verification, full delivery lifecycle, authorization, offer expiry, rejection, concurrent duplicate acceptance, capacity protection, cancellation cleanup, tracking authorization, eval guard, and AI support. Test records are cleaned up automatically in `afterAll`.

## 20. Load Simulation Instructions

With the API server (`EVAL_ENABLED=true`), outbox publisher, and dispatch worker running:

```powershell
npm run simulator
```

Defaults: `SIM_ORDERS=200`, `SIM_RIDERS=100`, `SIM_RIDER_CAPACITY=2`. Reports assignments, failures, duplicate assignment attempts, capacity violations, offer breakdown, expired offers, average/max dispatch latency, and API error rate.

> Note: 50,000 orders/day averages ~0.58 orders/sec (~2–5 orders/sec peak). The local simulator validates burst concurrency of 200 orders / 100 riders on a single developer machine and does **not** by itself guarantee sustained production throughput.

## 21. Deployment Instructions

This repository includes `Dockerfile` and `render.yaml` for deploying three independent processes (**API**, **Outbox Worker**, **Dispatch Worker**) plus managed **PostgreSQL** and **Redis**.

1. Push this repository to a public GitHub repo (verify `.env` is excluded).
2. Connect the repository to Render (Blueprint using `render.yaml`) or Railway/Fly.io.
3. Set `PAYMENT_WEBHOOK_SECRET`, `JWT_SECRET`, `EVAL_ENABLED` (keep `false` unless evaluation requires it), and `CORS_ORIGIN`.
4. Ensure all three services (`tomato-live-api`, `tomato-live-outbox-worker`, `tomato-live-dispatch-worker`) are running.
5. Verify `GET /health` and `GET /api-docs` on the deployed public URL.

## 22. Limitations and Future Improvements

- **Client-supplied item pricing**: `POST /api/orders` currently accepts `unit_price` from the client because no authoritative restaurant menu/pricing table exists. A production system must compute prices server-side from a menu catalog.
- **No automatic payment refunds**: Cancelling a paid order releases rider capacity and cancels pending offers, but does not trigger an external gateway refund.
- **Approximate ETA**: Distance/ETA estimates use straight-line Haversine distance at an assumed 25 km/h urban speed, not road-network routing or live traffic.
- **Evaluation endpoint**: `POST /api/eval/actors` should remain disabled (`EVAL_ENABLED=false`) in real production environments.
- **Future improvements**: Authoritative menu catalog, refund workflow, road-network ETA integration, Prometheus metrics/tracing, rate limiting, and horizontal Socket.IO Redis adapter for multi-node deployments.
