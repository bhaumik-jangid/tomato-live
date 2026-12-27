# Tomato Live

Food order dispatch and live tracking system for one city (design load: 50,000 orders/day).

- **Live deployment**: [https://tomato-live-bhaumik.duckdns.org](https://tomato-live-bhaumik.duckdns.org)
- **OpenAPI / Swagger UI**: [https://tomato-live-bhaumik.duckdns.org/docs](https://tomato-live-bhaumik.duckdns.org/docs) (local: `http://localhost:3000/docs`)
- **Health check**: [https://tomato-live-bhaumik.duckdns.org/health](https://tomato-live-bhaumik.duckdns.org/health)
- **Docs**: [Deployment Guide](./docs/DEPLOY.md) · [Known Limitations](./docs/LIMITATIONS.md) · [Code0 Log](./docs/CODE0.md)

---

## Problem Solved

During peak food-delivery bursts, naive dispatch systems suffer from **double assignment** (two riders claiming the same order), **over-capacity riders**, **stale offline riders** receiving offers, and **database bottlenecks** from high-frequency GPS writes. Tomato Live solves these with:
- MongoDB replica-set transactions, reserved-slot capacity guards, conditional state updates, and partial unique indexes on offers.
- Redis-only live rider location pings (`GEOADD`, `ZADD`, pub/sub) with automatic stale-rider eviction after 60 s.
- Real-time Server-Sent Events (SSE) tracking with live Haversine ETA updates.
- Server-scoped Gemini order-support assistant with deterministic delay detection and strict fallback guardrails.

---

## Core Features

- **Auth & RBAC**: `bcryptjs` (cost 10), HS256 JWT (12 h normal, 24 h eval), role-based access (`customer`, `restaurant`, `rider`, `admin`), self-only `:id` enforcement, 10/min/IP rate limit on auth.
- **Orders & State Machine**: `PLACED → ACCEPTED → READY → PICKED_UP → DELIVERED` plus `CANCELLED`; idempotent `POST /api/orders` via `Idempotency-Key` (`422 IDEMPOTENCY_KEY_REUSED`); `409 PAYMENT_REQUIRED` before accepting unpaid orders; `REFUND_PENDING` on paid cancels.
- **Signed Payment Webhooks**: Raw-body HMAC-SHA256 verification (`timingSafeEqual`, ±300 s window), idempotent `paymentevents` deduplication, `422 AMOUNT_MISMATCH`.
- **Live Locations**: Redis-only `POST /api/riders/:id/location` (`riders:geo`, `riders:seen`, pub/sub to `order:{id}` for active orders); 10 s stale-rider sweeper in the worker process.
- **Race-Safe Dispatch**: BullMQ `dispatch` and `offer-expiry` queues with stable `dispatch-${orderId}` job IDs, `moveToDelayed` retry (10 s) with `removeOnFail: true`, 5 s reliability sweeper, startup Redis active-order rebuild, 30 s offer TTL.
- **Live Tracking (SSE) & ETA**: `GET /api/orders/:id/track` with `snapshot`, `status`, `location`, 15 s heartbeat, auto-close on terminal state, Haversine ETA at 20 km/h.
- **Support & Admin**: Deterministic delay reasons (`RESTAURANT_SLOW`, `NO_RIDER_NEARBY`, `RIDER_OFFLINE`, `RIDER_SLOW`, `UNKNOWN`); customer `POST /api/support/ask` (10/min/user) with server-scoped Gemini tool calling; admin orders & delays dashboard.
- **React Web App**: Customer, Restaurant, Rider, and Admin screens with loading, empty, error+Retry, and success states; Leaflet + OpenStreetMap map; same-origin serving from the API server.

---

## User Workflows by Role

1. **Customer**: Register/login → browse restaurants → place an order (idempotent, no in-app payment button) → pay locally via `npm run pay -- <orderId>` → track live map, status, and ETA → ask order support. May cancel own `PLACED` order.
2. **Restaurant**: Register/login (with `lat`/`lng`) → monitor incoming queue (5 s poll) → `Accept` (disabled until `PAID`) → mark `READY` (triggers dispatch). May reject own `PLACED` order.
3. **Rider**: Register/login (with `capacity 1..5`) → pick start coordinates / start simulated movement (pings every 2 s) → receive pending offers (3 s poll, 30 s countdown) → `Accept` → mark `PICKED_UP` → mark `DELIVERED`.
4. **Admin**: Seeded via `npm run seed:admin` → view `/admin` orders table (filter by status) and delayed orders table (5 s poll). May cancel `PLACED`, `ACCEPTED`, or `READY` orders.

---

## Local Setup (Fresh Clone)

### Prerequisites
- Node.js 24 LTS
- Docker Engine with Compose plugin

### Steps
```bash
git clone https://github.com/bhaumik-jangid/tomato-live tomato-live
cd tomato-live

cp .env.example .env
# Edit .env:
#   JWT_SECRET=<random string, 32+ chars — e.g. openssl rand -hex 32>
#   ADMIN_PASSWORD=<strong password, 8+ chars>
#   GEMINI_API_KEY=<optional; support falls back cleanly if empty>
#
# If port 27017 is already in use on your machine (e.g. a local system mongod),
# set MONGO_PORT=27018 in .env AND update MONGODB_URI to use port 27018:
#   MONGO_PORT=27018
#   MONGODB_URI=mongodb://localhost:27018/tomato_live?replicaSet=rs0

docker compose up -d
npm install
npm run seed:admin
```

Start the API and worker in **two separate terminals** (`npm run dev` starts only the API; the worker runs dispatch jobs and sweepers):

```bash
# Terminal 1 — API server (serves built web/dist same-origin if built)
npm run dev

# Terminal 2 — Dispatch worker & sweepers
npm run dev:worker

# Optional Terminal 3 — Vite frontend dev server with hot reload (http://localhost:5173)
npm run dev:web
```

Verify health:
```bash
curl -s http://localhost:3000/health
# {"status":"ok","mongo":"up","redis":"up"}
```

To serve the built web app same-origin from `http://localhost:3000`:
```bash
npm run build
```

---

## Running Tests & Checks

Integration tests run against the real MongoDB replica set (`rs0`) and Redis from `compose.yml`, isolated on database `tomato_live_test` and Redis DB index `1` (tests automatically read `MONGO_PORT` from `.env`).

```bash
npm run typecheck && npm run lint && npm test && npm run build
```

Run a single test file (e.g. dispatch race tests):
```bash
npx --workspace=server vitest run dispatch
```

---

## API Highlights & Test Hooks

Full interactive API docs: `/docs` (OpenAPI 3.0.3 JSON at `/docs/openapi.json`).

### 1. Live Tracking SSE Channel (`GET /api/orders/:id/track`)
- **Auth**: `Authorization: Bearer <JWT>` (customer own, restaurant own, assigned rider, or admin).
- **Events**:
  - `snapshot` (on connect): `{"status":"PICKED_UP","rider_location":{"lat":28.61,"lng":77.21},"eta_seconds":420}`
  - `status` (every status change & rider assignment): `{"status":"READY","rider_id":"<id>","eta_seconds":540}`
  - `location` (every rider ping): `{"lat":28.62,"lng":77.21,"at":"2026-12-27T12:00:00.000Z","eta_seconds":300}`
  - Heartbeat comment every 15 s: `: heartbeat`
  - Stream closes automatically after `DELIVERED` or `CANCELLED`.
- **Example**:
  ```bash
  curl -N -H "Authorization: Bearer <JWT>" "http://localhost:3000/api/orders/<ORDER_ID>/track"
  ```

### 2. Mock Payment Webhook (`POST /api/payments/webhook`)
- **Signature header**: `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(PAYMENT_WEBHOOK_SECRET, "<t>.<raw body>")>`
- Verified against the **raw request body** with `crypto.timingSafeEqual` (after length check). Rejects timestamps with `|now - t| > 300 s` (`401 STALE_SIGNATURE`).
- **Body**:
  ```json
  {
    "id": "evt_unique_id",
    "type": "payment.succeeded",
    "data": { "order_id": "<ORDER_ID>", "amount": 500 }
  }
  ```
- **Local helper script**:
  ```bash
  npm run pay -- <ORDER_ID>
  # {"received":true}
  ```

### 3. Eval Actors (`POST /api/eval/actors`)
- Active **only** when `EVAL_MODE=true` (otherwise returns `404 NOT_FOUND`). Not rate limited.
- **Request**:
  ```json
  {
    "riders": 2,
    "restaurants": 1,
    "customers": 1,
    "near": { "lat": 30.9, "lng": 75.85 },
    "rider_capacity": 2
  }
  ```
- **Response (`200`)**:
  ```json
  {
    "riders": [{ "id": "...", "token": "...", "capacity": 2 }],
    "restaurants": [{ "id": "...", "token": "..." }],
    "customers": [{ "id": "...", "token": "..." }]
  }
  ```

### 4. Load Simulator
Requires `EVAL_MODE=true` on the running API server:
```bash
# Terminal 1 (API with eval enabled)
EVAL_MODE=true npm run dev

# Terminal 2 (worker)
npm run dev:worker

# Terminal 3 (300 orders over 2 minutes with 100 riders)
npm run simulate -- --orders 300
```

---

## Architecture Q&A

- **How is double assignment prevented?**
  1. Rider capacity is **reserved at offer creation** inside a MongoDB transaction (`$expr: { $lt: ['$load', '$capacity'] }` with `$inc: { load: 1 }`).
  2. Two distinct partial unique indexes on `offers` (`offers_order_pending_unique` where `status: 'PENDING'`, and `offers_order_accepted_unique` where `status: 'ACCEPTED'`) guarantee at most one active offer and one accepted offer per order at the database level.
  3. Accepting an offer conditionally updates both the offer (`status: 'PENDING', expiresAt: { $gt: now }`) and the order (`status: 'READY', riderId: null`) inside one transaction.
- **What happens on a late accept?**
  The endpoint returns `409 OFFER_EXPIRED`. The expiry worker / 5 s sweeper transitions overdue `PENDING` offers to `EXPIRED`, decrements the rider's `load` (floored at `0`), and re-queues the order for the next available rider.
- **How do location writes scale?**
  Every ping (`POST /api/riders/:id/location`) writes **only** to Redis (`GEOADD riders:geo`, `ZADD riders:seen`, and `PUBLISH order:{id}` for active orders in `rider:{id}:orders`) — it never writes to MongoDB. Next scaling steps: batching/pipelining pings, sharding Redis GEO sets by city, and running multiple stateless API instances behind the proxy.

---

## Measured Load Test Results

Each run is listed separately with its exact environment:

### Run A — Local dev machine (Docker `mongo:8.0` `rs0` + `redis:7.4-alpine`, Phase 9)
- Load: `300` orders over `120 s`, `100` riders, `10` restaurants, `50` customers, capacity `2`.
- Result: `orders_created=300`, `delivered_orders=300`, `unassigned_orders=0`, `double_assignments=0`, `over_capacity=0`, `errors=0`.
- Client-side offer latency (includes 5 s rider poll interval): `p50=2665 ms`, `p95=4797 ms`, `max=5021 ms`.

### Run B — Local dev machine (Stage 1 server-side instrumentation, `feature/dispatch-latency`)
- Load: `300` orders over `120 s`, `100` riders, `10` restaurants, `50` customers, capacity `2`.
- Result: `orders_created=300`, `delivered_orders=300`, `unassigned_orders=0`, `double_assignments=0`, `over_capacity=0`, `errors=0`.
- Server-side offer latency (`min(offer.createdAt) - order.readyAt`): `p50=22 ms`, `p95=41 ms`, `max=68 ms`.
- Client-side offer latency: `p50=2597 ms`, `p95=4793 ms`, `max=4934 ms`.

### Run C — Production EC2 (`t3.small`, `ap-south-1`), MongoDB Atlas free tier (`M0`)
- Load: `300` orders, `100` riders.
- Result: safety checks passed, server-side dispatch offer latency **p95 = 11 s**.

### Run D — Production EC2 (`t3.small`, `ap-south-1`), local `mongo:8.0` `rs0` (`--wiredTigerCacheSizeGB 0.25`)
- Load: `300` orders, `100` riders (**simulator ran on the same EC2 box in production**).
- Result: `300/300` delivered, `0` double assignments, server-side dispatch offer latency **p95 = 89 ms**.

---

## Manual Web Checklist (Per Screen State)

- [ ] **Login**: blank submit shows field errors; invalid password shows API error; valid login disables submit while pending and redirects by role.
- [ ] **Register**: `restaurant` without lat/lng shows validation error; valid signup redirects by role.
- [ ] **Customer — Restaurants & New Order**: loading spinner, empty (*"No restaurants yet"* + Refresh), error + Retry, success with order ID, total, `npm run pay -- <orderId>` hint, and Track link (no payment button).
- [ ] **Customer — My Orders**: loading, empty (*"No orders yet"* + browse link), error + Retry, success with 5 s polling, Cancel on `PLACED`, and Track link.
- [ ] **Customer — Tracking**: waiting-for-rider notice, Leaflet/OSM map with labelled `Restaurant` / `Drop` / `Rider` markers & attribution, fits once on load (and once more when rider first appears), live SSE status/ETA updates, reconnect banner on disconnect, Support Q&A box with `llm`/`fallback` badge + Retry.
- [ ] **Restaurant — Queue**: loading, empty (*"No incoming orders"*), error + Retry, success with 5 s polling; `Accept` disabled until `PAID`, `Reject` on `PLACED`, `Ready` on `ACCEPTED`.
- [ ] **Rider — Home**: loading, empty (*"No offers"* / *"No assigned orders"*), error + Retry, success; 3 s offers poll with local 30 s countdown + `Accept`, 5 s orders poll with `Picked up` / `Delivered`, start/stop simulated movement (100 m per 2 s, idle holds position, restaurant dropdown offsets start ~1 km, inputs disabled while running, resumes after reload via `sessionStorage`).
- [ ] **Admin — Orders & Delays**: non-admin redirected away from `/admin`; loading, empty (*"Nothing delayed"* / *"No orders found"*), error + Retry, success with 5 s polling and status filter.
