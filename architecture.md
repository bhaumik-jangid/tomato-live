# Tomato Live — Complete System Architecture

Tomato Live is a single-city food order dispatch and live tracking platform designed for 50,000 orders/day. One TypeScript monorepo produces a single Docker image that runs both the **API server** and the **background worker**, serving the built React web app from the same origin behind Caddy.

- **Live URL**: `https://tomato-live-bhaumik.duckdns.org`
- **API Docs**: `/docs` (OpenAPI 3.0.3 JSON at `/docs/openapi.json`)
- **Health**: `/health`

---

## 1. High-Level System Architecture

```mermaid
flowchart TB
    subgraph Clients["Clients (Browser / Scripts / Automated Tests)"]
        Web["React 19 SPA (Leaflet + OSM)"]
        Pay["Payment Webhook Caller (HMAC-SHA256)"]
        Sim["Load Simulator / Eval Scripts"]
    end

    subgraph EC2["AWS EC2 t3.small (ap-south-1, Ubuntu 24.04, 2 GB Swap)"]
        Caddy["Caddy 2.10 (TLS 80/443)<br/>flush_interval -1 on /api/orders/*/track"]

        subgraph PrivateNet["Docker Private Network (deploy_default)"]
            API["API Process (node dist/server.js)<br/>Express 5 + Helmet + Pino + Zod"]
            Worker["Worker Process (node dist/worker.js)<br/>BullMQ Workers + Sweepers"]
            Redis["Redis 7.4 Alpine<br/>AOF + noeviction (Private: 6379)"]
            Mongo["MongoDB 8.0 rs0<br/>wiredTigerCacheSizeGB 0.25 (Private: 27017)"]
        end
    end

    Gemini["Google Gemini API<br/>(gemini-3.5-flash-lite, Optional)"]

    Web -->|HTTPS + JWT / SSE| Caddy
    Pay -->|HTTPS + X-Signature| Caddy
    Sim -->|HTTPS| Caddy
    Caddy -->|HTTP / Same-Origin| API

    API -->|Transactions & CRUD| Mongo
    API -->|GEOADD / ZADD / PUBLISH / SUBSCRIBE / Enqueue| Redis
    API -->|Tool-calling support (no PII)| Gemini

    Worker -->|Transactions & Queries| Mongo
    Worker -->|GEOSEARCH / ZRANGEBYSCORE / BullMQ / SADD| Redis
```

---

## 2. Deployment Topology

Production runs via `deploy/compose.prod.yml` using a single multi-stage image built from `deploy/Dockerfile` (`node:24-alpine`, running as non-root user `node`):

| Service | Image / Entrypoint | Exposed Ports | Role |
|---|---|---|---|
| `caddy` | `caddy:2.10-alpine` | `80/tcp`, `443/tcp`, `443/udp` | Automatic HTTPS via DuckDNS, reverse proxy to `api:3000`, disables buffering on SSE routes (`flush_interval -1`). |
| `api` | `tomato-live:latest` (`node dist/server.js`) | Internal `3000/tcp` | Serves REST API, SSE streams, OpenAPI `/docs`, `/health`, and built static `web/dist` (same origin, no CORS). |
| `worker` | `tomato-live:latest` (`node dist/worker.js`) | Internal only | Runs BullMQ `dispatch` & `offer-expiry` workers, 10 s stale-rider sweeper, 5 s dispatch recovery sweeper, and startup Redis active-order rebuild. |
| `mongo` | `mongo:8.0` (`--replSet rs0 --wiredTigerCacheSizeGB 0.25`) | Internal `27017/tcp` | Single-node replica set enabling multi-document ACID transactions. Persistent volume `mongo_data`. |
| `redis` | `redis:7.4-alpine` (`--appendonly yes --maxmemory-policy noeviction`) | Internal `6379/tcp` | Hot geospatial index, online timestamps, active order sets, pub/sub fan-out, and BullMQ queues. Persistent volume `redis_data`. |

**Security boundary**: Only ports `80` and `443` (and SSH `22` restricted to owner IP) are open in the EC2 security group. Neither MongoDB nor Redis publishes a host port.

---

## 3. Repository & Module Structure

```text
tomato/
  server/src/
    config/         env.ts (Zod-validated), db.ts, redis.ts, logger.ts, openapi.ts
    middleware/     auth.ts, validate.ts, error.ts, rateLimit.ts
    modules/
      auth/         auth.model.ts, auth.schema.ts, auth.service.ts, auth.routes.ts
      orders/       orders.stateMachine.ts, orders.model.ts, orders.schema.ts, orders.service.ts, orders.routes.ts
      payments/     payments.model.ts, payments.schema.ts, payments.service.ts, payments.routes.ts
      riders/       riders.schema.ts, riders.service.ts, riders.routes.ts
      dispatch/     dispatch.model.ts, dispatch.schema.ts, dispatch.service.ts, dispatch.routes.ts
      tracking/     tracking.schema.ts, tracking.service.ts, tracking.routes.ts
      support/      support.schema.ts, support.service.ts, support.routes.ts
      admin/        admin.schema.ts, admin.service.ts, admin.routes.ts
      eval/         eval.schema.ts, eval.service.ts, eval.routes.ts
    jobs/           queues.ts, dispatch.worker.ts, sweeper.ts
    app.ts          Express app factory (mounts raw webhook before express.json)
    server.ts       API process entry + graceful shutdown
    worker.ts       Worker process entry + graceful shutdown
  server/tests/     10 Vitest + Supertest integration suites (real Mongo rs0 + Redis)
  web/src/
    api/            types.ts, client.ts
    hooks/          useAuth.tsx, useOrderStream.ts
    components/     Layout.tsx, StateViews.tsx, TrackingMap.tsx, SupportBox.tsx
    pages/          LoginPage, RegisterPage, CustomerRestaurantsPage, CustomerOrdersPage,
                    CustomerTrackingPage, RestaurantQueuePage, RiderHomePage, AdminDashboardPage
    styles.css      Plain CSS design system
    main.tsx        React Router v7 + role-guarded routes
  scripts/          seed-admin.ts, pay.ts, simulate.ts
  deploy/           Dockerfile, compose.prod.yml, Caddyfile
  docs/             DEPLOY.md, LIMITATIONS.md, CODE0.md
```

**Layering rules**:
- Routes handle HTTP parsing, auth/role middleware, and Zod validation.
- Services contain business logic and are the only layer touching Mongoose models and Redis.
- API JSON uses `snake_case`; TypeScript and MongoDB fields use `camelCase`, mapped in one serializer per module.
- Zod schemas are the single source of truth for both runtime validation and OpenAPI 3.0.3 generation.

---

## 4. Data Architecture

### 4.1 MongoDB Collections (`tomato_live`)

All collections include `_id`, `createdAt`, and `updatedAt`. Money values are non-negative integers.

#### `users`
| Field | Type | Notes |
|---|---|---|
| `name` | `string (1..80)` | Display name |
| `email` | `string` | Lowercase, trimmed |
| `passwordHash` | `string` | `bcryptjs` cost 10 (never returned in API) |
| `role` | `enum` | `customer \| restaurant \| rider \| admin` |
| `capacity` | `int (1..5)` | Rider max concurrent load (default `2`) |
| `load` | `int (>= 0)` | Rider reserved slots: pending offers + active orders (default `0`) |
| `location` | `{ lat, lng }` | Required for `restaurant`, optional default drop for `customer` |

- Indexes: `{ email: 1 }` (**unique**), `{ role: 1 }`.

#### `orders`
| Field | Type | Notes |
|---|---|---|
| `customerId`, `restaurantId` | `ObjectId` | Refs `users` |
| `riderId` | `ObjectId \| null` | Assigned rider |
| `items` | `[{ name, qty (1..50), price (>= 0) }]` | 1–50 items |
| `total` | `int (>= 0)` | Server-computed sum of `qty * price` |
| `drop` | `{ lat, lng }` | Request `drop` or customer stored `location` |
| `status` | `enum` | `PLACED \| ACCEPTED \| READY \| PICKED_UP \| DELIVERED \| CANCELLED` |
| `paymentStatus` | `enum` | `PENDING \| PAID \| REFUND_PENDING` |
| `idempotencyKey` | `string (1..128)` | Required header on `POST /api/orders` |
| `requestHash` | `string` | SHA-256 of canonical `{ restaurant_id, items, drop }` |
| `acceptedAt`, `readyAt`, `pickedUpAt`, `deliveredAt`, `cancelledAt`, `promisedAt` | `Date \| null` | Lifecycle timestamps |
| `triedRiderIds` | `ObjectId[]` | Riders already offered this order in current cycle |

- Indexes:
  - `{ customerId: 1, idempotencyKey: 1 }` (**unique**)
  - `{ status: 1, riderId: 1 }`
  - `{ restaurantId: 1, createdAt: -1 }`
  - `{ riderId: 1, status: 1 }`

#### `offers`
| Field | Type | Notes |
|---|---|---|
| `orderId` | `ObjectId` | Ref `orders` |
| `riderId` | `ObjectId` | Ref `users` |
| `status` | `enum` | `PENDING \| ACCEPTED \| EXPIRED \| CANCELLED` |
| `expiresAt` | `Date` | `createdAt + 30 s` |

- Indexes:
  - `{ orderId: 1 }` (**unique**, `partialFilterExpression: { status: 'PENDING' }`, name `offers_order_pending_unique`)
  - `{ orderId: 1 }` (**unique**, `partialFilterExpression: { status: 'ACCEPTED' }`, name `offers_order_accepted_unique`)
  - `{ riderId: 1, status: 1 }`
  - `{ status: 1, expiresAt: 1 }`

#### `paymentevents`
| Field | Type | Notes |
|---|---|---|
| `eventId` | `string` | External webhook event ID |
| `orderId` | `ObjectId` | Ref `orders` |
| `amount` | `int (>= 0)` | Verified equal to `order.total` |
| `receivedAt` | `Date` | Ingestion timestamp |

- Indexes: `{ eventId: 1 }` (**unique**).

### 4.2 Redis Keyspace

| Key / Channel | Redis Type | Purpose |
|---|---|---|
| `riders:geo` | `GEO` (Sorted Set) | Latest rider coordinates (`lng`, `lat`). Updated on ping; stale entries removed by 10 s sweeper. |
| `riders:seen` | `ZSET` | Maps `riderId → lastPingEpochMs`. Rider is online iff `now - score <= 60_000`. |
| `rider:{id}:orders` | `SET` | Active order IDs assigned to rider. Added on offer accept, removed on `DELIVERED`/`CANCELLED`, rebuilt from MongoDB at worker startup. |
| `order:{id}` | `PUB/SUB` channel | Fans out `{ type: 'location', lat, lng, at }` and `{ type: 'status', status, rider_id }` events to all SSE subscribers. |
| `bull:dispatch:*` | BullMQ | Dispatch job queue (stable job ID `dispatch-${orderId}`, no colons, `removeOnComplete: true`, `removeOnFail: true`). |
| `bull:offer-expiry:*` | BullMQ | Delayed offer expiry queue (job ID `expire-${offerId}`, 30 s delay, `removeOnComplete: true`). |

---

## 5. Order State Machine

```mermaid
stateDiagram-v2
    [*] --> PLACED: Customer creates order (PENDING payment)
    PLACED --> ACCEPTED: Restaurant (requires PAID)
    PLACED --> CANCELLED: Customer / Restaurant / Admin
    ACCEPTED --> READY: Restaurant (enqueues dispatch)
    ACCEPTED --> CANCELLED: Admin
    READY --> PICKED_UP: Assigned Rider
    READY --> CANCELLED: Admin
    PICKED_UP --> DELIVERED: Assigned Rider
    DELIVERED --> [*]
    CANCELLED --> [*]
```

- Every illegal transition (including repeating the current status) returns `409 ILLEGAL_TRANSITION`.
- Calling a valid transition with the wrong role or non-owner returns `403 FORBIDDEN`.
- Accepting a `PLACED` order with `paymentStatus !== 'PAID'` returns `409 PAYMENT_REQUIRED`.
- Cancelling a `PAID` order sets `paymentStatus: 'REFUND_PENDING'`.
- All transitions use atomic conditional updates (`{ _id, status: expectedStatus }`) inside a MongoDB transaction.
- `CANCELLED` and `DELIVERED` release the rider's slot (`load - 1` guarded by `load > 0`), cancel any `PENDING` offers in the same transaction, remove the order from Redis `rider:{id}:orders`, and publish the status event to `order:{id}`.

---

## 6. Core Runtime Flows

### 6.1 Race-Safe Dispatch, Accept & Expiry

```mermaid
sequenceDiagram
    participant Rest as Restaurant
    participant API as API Server
    participant Q as BullMQ (Redis)
    participant W as Worker
    participant DB as MongoDB rs0
    participant Rider as Rider Client

    Rest->>API: POST /api/orders/:id/status {READY}
    API->>DB: Conditional update -> READY, readyAt
    API->>Q: enqueueDispatch(orderId) [jobId: dispatch-${orderId}]
    API-->>Rest: 200 Order

    Q->>W: Deliver job (concurrency: 10)
    W->>DB: Load order & restaurant location
    W->>Q: GEOSEARCH riders:geo 5 km ASC
    W->>DB: Transaction:<br/>1) load < capacity -> load + 1<br/>2) insert Offer (PENDING, +30s)<br/>3) $addToSet triedRiderIds
    alt Candidate offered
        W->>Q: enqueueOfferExpiry(offerId, 30s)
    else No candidate
        W->>DB: Reset triedRiderIds = []
        W->>Q: job.moveToDelayed(+10s) + throw DelayedError
    end

    Rider->>API: POST /api/riders/:id/offers/:offerId/accept
    API->>DB: Transaction:<br/>1) Offer PENDING & unexpired -> ACCEPTED<br/>2) Order READY & riderId:null -> riderId
    API->>Q: SADD rider:{id}:orders orderId
    API->>Q: PUBLISH order:{id} {type:'status', status:'READY', rider_id}
    API-->>Rider: 200 {offer_id, order_id}
```

**How all 4 race conditions are prevented**:
1. **Parallel dispatch (50 concurrent jobs on 1 order)**: Partial unique indexes (`offers_order_pending_unique` and `offers_order_accepted_unique`) plus conditional order guard `{ _id, status: 'READY', riderId: null }` inside a transaction allow at most **1** offer; losing transactions roll back their rider `load` increment.
2. **Parallel accepts**: Conditional `Offer.findOneAndUpdate` + conditional `Order.findOneAndUpdate` + unique `ACCEPTED` index ensure exactly 1 assignment. Retrying an already-`ACCEPTED` own offer returns `200` idempotently.
3. **Accept vs. expiry**: Both run inside transactions and conditionally update the same `Offer` document requiring `status: 'PENDING'`. MongoDB serializes document writes: if accept wins, expiry is a no-op; if expiry wins, accept returns `409 OFFER_EXPIRED`.
4. **Capacity breach**: Rider slot is reserved **at offer creation** with `$expr: { $lt: ['$load', '$capacity'] }` and decremented only on expiry, cancel, or delivery (guarded by `load: { $gt: 0 }`). `0 <= load <= capacity` holds strictly at all times.

**Retry deduplication**: Every dispatch job uses the stable ID `dispatch-${orderId}`. Because BullMQ 5.81.6 silently drops a same-ID `queue.add()` while a job is `active`, `no_candidate` retries inside the worker call `job.moveToDelayed(now + 10_000, token)` and throw `DelayedError`. With `removeOnFail: true` in both `defaultJobOptions` and `enqueueDispatch`, a failed job cannot block its ID, so the 5 s `sweepDispatch` recovers lost or failed jobs without spawning duplicate retry chains.

### 6.2 Raw-Body Signed Payment Webhook

- Mounted **before** `express.json()` using `express.raw({ type: '*/*', limit: '100kb' })`.
- Header: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`.
- Verifies length equality + `crypto.timingSafeEqual` (`401 BAD_SIGNATURE`), then checks `|now - t| <= 300 s` (`401 STALE_SIGNATURE`).
- Unknown event types return `200 { received: true }` with no database changes.
- In one transaction: verifies `amount === order.total` (`422 AMOUNT_MISMATCH`), inserts `paymentevents` (unique `eventId`), and sets `paymentStatus` to `PAID` (or `REFUND_PENDING` if already `CANCELLED`).
- Replayed or concurrent duplicate `eventId` returns `200 { received: true, duplicate: true }`.

### 6.3 Live Tracking (SSE) & ETA Formula

`GET /api/orders/:id/track` authenticates and authorizes **before** calling `res.flushHeaders()`:
- Emits `event: snapshot` (`{ status, rider_location, eta_seconds }`) on connect.
- Subscribes a dedicated Redis client to `order:{id}` and emits:
  - `event: status`: `{ status, rider_id, eta_seconds }` (from `POST /api/orders/:id/status` and `acceptOffer`)
  - `event: location`: `{ lat, lng, at, eta_seconds }` (from `POST /api/riders/:id/location`)
- Sends `: heartbeat` comment every `15 s`.
- Closes automatically after `DELIVERED` or `CANCELLED` (and on client disconnect cleans up timer + Redis subscriber).

**ETA formula** (Haversine straight-line distance at constant **20 km/h**):
- `PLACED`, `CANCELLED`: `null`
- `ACCEPTED`: `max(0, 15 min - elapsedSinceAccepted) + travel(restaurant → drop)`
- `READY` (unassigned): `travel(restaurant → drop) + 5 min`
- `READY` (assigned): `travel(rider → restaurant) + travel(restaurant → drop)`
- `PICKED_UP`: `travel(rider → drop)`
- `DELIVERED`: `0`

### 6.4 AI Support Assistant & Delay Engine

Deterministic `computeDelayInfo` returns the first match:
1. `RESTAURANT_SLOW` — still `ACCEPTED` after 15 min, or `readyAt - acceptedAt > 15 min`
2. `NO_RIDER_NEARBY` — `READY`, `riderId === null`, waiting > 5 min
3. `RIDER_OFFLINE` — assigned on `READY`/`PICKED_UP`, last seen > 60 s ago (or missing)
4. `RIDER_SLOW` — past `promisedAt` with assigned rider
5. `UNKNOWN` — past `promisedAt`, none of the above match
6. Otherwise `null`

`POST /api/support/ask` (customer only, 10/min/user):
- Sends **zero PII** (no names, emails, or coordinates) to Gemini (`GEMINI_MODEL`, default `gemini-3.5-flash-lite`, `ThinkingLevel.LOW`).
- Tools `get_order_status` and `get_delay_info` enforce `customerId === req.auth.userId` server-side regardless of any `order_id` the model passes.
- Preserves model content parts unchanged between tool turns (thought signatures), max **3** rounds, **8 s** timeout.
- Final `status` and `delay_reason` always come from MongoDB.
- Falls back to deterministic template text (`source: 'fallback'`) on missing API key, error/429, timeout, zero tool calls, or any answer naming a status different from MongoDB.

---

## 7. Security & Cross-Cutting Controls

- **Authentication**: `bcryptjs` (cost 10), HS256 JWT (12 h normal, 24 h eval), claims `{ sub, role }`.
- **Authorization**: `requireAuth`, `requireRole(...)`, `requireSelfParam('id')`, plus service-level order ownership checks.
- **Validation**: Zod middleware on `body`, `params`, `query`, and required `headers`; strict 24-hex ObjectId checks; `100 kb` JSON limit.
- **Headers & Logging**: `helmet` with CSP allowing OpenStreetMap tiles; `pino` JSON logs with request IDs and redaction for `authorization`, `x-signature`, `password`, `passwordHash`, `token`, and `secret`.
- **Rate Limits**: Only on auth (`10/min/IP`) and support (`10/min/user`). No limits on orders, status, location, offers, webhook, eval, tracking, or admin.
- **Error Contract**: Single error handler returning `{ error: { code, message, details } }` with zero stack traces.
- **Graceful Shutdown**: Both `server.ts` and `worker.ts` handle `SIGINT`/`SIGTERM`, closing HTTP server, sweepers, BullMQ workers/queues, MongoDB, and Redis.

---

## 8. Frontend Architecture (`web/src/`)

- **Router**: React Router v7 with role guards (`RequireRole`) redirecting unauthorized roles to their own dashboard.
- **Auth State**: React context backed by `sessionStorage` (`tomato_live_auth`).
- **Real-time Tracking**: `useOrderStream` uses `fetch` streaming so the JWT remains in the `Authorization` header (never in query strings), with automatic reconnect and a visible banner.
- **Polling**: Customer orders (5 s), Restaurant queue (5 s), Rider offers (3 s, local 30 s countdown), Rider assigned orders (5 s), Admin orders & delays (5 s).
- **Rider Simulation**: Persisted per rider in `sessionStorage`, explicit restaurant dropdown (starts ~1 km north), fixed 100 m per 2 s step, prioritizes `PICKED_UP` oldest-first then `READY` oldest-first, holds position when idle, inputs disabled while running.
- **Maps**: `react-leaflet` + OpenStreetMap tiles with visible attribution and labelled `Restaurant`, `Drop`, and `Rider` markers. Fits bounds once on initial load, and once more if the rider position first appears later.
- **Resilience**: Every screen handles loading, empty, error (API message + Retry), and success states; forms disable submit while pending.

---

## 9. Performance & Verified Load Results

| Environment | Config | Orders / Riders | Result | Server Dispatch Latency |
|---|---|---|---|---|
| Local dev (`feature/simulator`) | Docker `mongo:8.0` `rs0` + `redis:7.4-alpine` | 300 orders / 100 riders / 120 s | 300/300 delivered, 0 unassigned, 0 double, 0 over-cap, 0 errors | Client poll p50 `2665 ms`, p95 `4797 ms` |
| Local dev (`feature/dispatch-latency`) | Docker `mongo:8.0` `rs0` + `redis:7.4-alpine` | 300 orders / 100 riders / 120 s | 300/300 delivered, 0 unassigned, 0 double, 0 over-cap, 0 errors | Server p50 `22 ms`, p95 `41 ms`, max `68 ms` |
| Production EC2 `t3.small` (`ap-south-1`) | **MongoDB Atlas free tier (`M0`)** | 300 orders / 100 riders | Safety checks passed | Server **p95 = 11 s** |
| Production EC2 `t3.small` (`ap-south-1`) | **Local `mongo:8.0` `rs0` (`--wiredTigerCacheSizeGB 0.25`)** (simulator on same EC2 box) | 300 orders / 100 riders | 300/300 delivered, 0 double assignments | Server **p95 = 89 ms** |
| Fresh clone README verification | Clean clone, `MONGO_PORT=27018`, `docker compose up -d` | 300 orders / 100 riders / 120 s | 300/300 delivered, 0 unassigned, 0 double, 0 over-cap, 0 errors | Server p50 `23 ms`, p95 `46 ms`, max `101 ms` |

**Why Atlas was replaced**: Multi-document transactions and sequential candidate queries multiplied network RTT and Atlas `M0` throttling into an 11 s p95. Moving `mongo:8.0` onto the EC2 instance cut dispatch p95 from **11 s to 89 ms** (~123× faster) while preserving all transactional guarantees.
