# Tomato Live: Master Build Prompt

For Bhaumik's AI coding agent. Version 1, 26 December 2026.

You are building Tomato Live. This document is the only spec. Read all of it before doing anything, then start Phase 0 only.

## 1. Goal and users

A food order dispatch and live tracking system for one city (design load 50,000 orders a day). When an order is READY, the nearest free rider gets an offer within seconds. No order goes to two riders, no rider exceeds capacity, and customers watch the rider move with an ETA. One codebase satisfies two assignments: a backend brief (API tested by automated scripts) and a MERN app with a React UI.

Target finish: 5 January 2027. Solo developer.

| Action | customer | restaurant | rider | admin |
| --- | --- | --- | --- | --- |
| Self-register | yes | yes | yes | no (seeded) |
| Create order | yes | no | no | no |
| View order | own | own | assigned | all |
| Accept order, mark ready | no | own | no | no |
| Mark picked up, delivered | no | no | assigned | no |
| Cancel | own, PLACED | own, PLACED | no | PLACED, ACCEPTED, READY |
| Ping location, view and accept offers | no | no | self | no |
| Track order (SSE) | own | own | assigned | all |
| Support ask | own orders | no | no | no |
| Delay dashboard | no | no | no | yes |

## 2. Scope

In scope: everything in sections 5 to 8, a simulator, race tests, rate limiting on auth and support, AWS deployment, OpenAPI docs.

OUT OF SCOPE: order batching and route optimisation, surge pricing, real payment provider, refunds execution (status flag only), menu management, password reset, email or SMS, push notifications, external routing or traffic APIs, location history, multiple cities, mobile app, Kubernetes, microservices.

## 3. Locked stack

Node.js 24 LTS, npm workspaces, TypeScript in strict mode, ESM. Save exact versions (`save-exact=true` in `.npmrc`) and commit the lockfile. No other dependency without approval.

Server runtime:

| Package | Version |
| --- | --- |
| express | 5.2.1 |
| mongoose | 9.13.4 |
| ioredis | 5.11.1 |
| bullmq | 5.81.6 |
| zod | 4.6.7 |
| @asteasolutions/zod-to-openapi | 8.5.0 |
| swagger-ui-express | 5.0.1 |
| jsonwebtoken | 9.0.3 |
| bcryptjs | 3.0.3 |
| helmet | 8.3.1 |
| express-rate-limit | 8.7.6 |
| pino | 10.4.0 |
| pino-http | 11.0.0 |
| @google/genai | 2.32.0 |

Web: react 19.3.1, react-dom 19.3.1, react-router 7.18.7, leaflet 1.9.4, react-leaflet 5.0.0, plain CSS.

Dev: typescript 5.9.3, tsx 4.23.15, vitest 4.1.12, supertest 7.3.2, vite 7.3.8, @vitejs/plugin-react 5.2.0, eslint 9.39.5, @eslint/js 9.39.5, typescript-eslint 8.75.0, prettier 3.10.2, @types/node 24.19.5, @types/express 5.0.6, @types/jsonwebtoken 9.0.10, @types/supertest 7.2.1, @types/swagger-ui-express 4.1.8, @types/react 19.3.3, @types/react-dom 19.3.0, @types/leaflet 1.9.23.

Infrastructure images: node:24-alpine, redis:7.4-alpine, caddy:2.10-alpine, mongo:8.0 (single-node replica set `rs0` locally, in tests, and in production on EC2 with `--wiredTigerCacheSizeGB 0.25`; Atlas free tier replaced after dispatch p95 measured 11 s vs 89 ms on EC2).

If an install reports a missing version or peer conflict, stop and ask. Load env files with Node's `--env-file`.

## 4. Structure and naming

```
tomato-live/
  server/src/
    config/        env.ts (zod-validated), db.ts, redis.ts, logger.ts
    middleware/    auth.ts, validate.ts, error.ts, rateLimit.ts
    modules/<name>/  <name>.routes.ts .service.ts .model.ts .schema.ts
      auth, orders, riders, dispatch, tracking, payments, support, admin, eval
    jobs/          queues.ts, dispatch.worker.ts, sweeper.ts
    app.ts         server.ts (API entry), worker.ts (worker entry)
  server/tests/    <module>.test.ts, helpers/
  web/src/         pages/, components/, api/, hooks/
  scripts/         simulate.ts, seed-admin.ts
  deploy/          Dockerfile, compose.prod.yml, Caddyfile
  docs/            CODE0.md, LIMITATIONS.md, DEPLOY.md
  compose.yml  PROGRESS.md  README.md  .env.example
```

Files are kebab-case or `name.type.ts`. React components are PascalCase. Variables camelCase, constants UPPER\_SNAKE. API JSON keys are snake\_case; code and database fields are camelCase, mapped in one serializer per module. Routes call services; only services touch models and Redis. API and worker are two processes from one image. The API also serves the built web app (same origin, no CORS).

## 5. Data model

All collections have `_id`, `createdAt`, `updatedAt`. Money is a non-negative integer.

**users**: name string(1..80); email string, unique, lowercase; passwordHash string; role enum customer|restaurant|rider|admin; capacity int 1..5 default 2 (rider); load int >= 0 default 0 (rider: pending offers plus active orders); location {lat,lng} (required for restaurant, optional customer). Indexes: email unique, role.

**orders**: customerId, restaurantId ref users; riderId ref users or null; items \[{name string, qty int 1..50, price int}\] (1..50 items); total int; drop {lat,lng}; status enum PLACED|ACCEPTED|READY|PICKED\_UP|DELIVERED|CANCELLED; paymentStatus enum PENDING|PAID|REFUND\_PENDING; idempotencyKey string; requestHash string; acceptedAt, readyAt, pickedUpAt, deliveredAt, cancelledAt, promisedAt dates or null; triedRiderIds \[ObjectId\]. Indexes: {customerId,idempotencyKey} unique; {status,riderId}; {restaurantId,createdAt}; {riderId,status}.

**offers**: orderId, riderId; status enum PENDING|ACCEPTED|EXPIRED|CANCELLED; expiresAt date. Indexes: unique {orderId} with partialFilterExpression status PENDING; unique {orderId} with partialFilterExpression status ACCEPTED (give the two indexes distinct names); {riderId,status}; {status,expiresAt}.

**paymentevents**: eventId string unique; orderId; amount int; receivedAt.

**Redis**: `riders:geo` (GEO set), `riders:seen` (ZSET riderId to epoch ms), `rider:{id}:orders` (SET of active order ids), pub/sub channel `order:{id}`, BullMQ keys. Enable appendonly and `maxmemory-policy noeviction`.

## 6. API contract

All errors use `{"error":{"code":"STRING","message":"text","details":[]}}`. Auth is `Authorization: Bearer <JWT>`. Common codes: 400 VALIDATION\_ERROR, 401 UNAUTHENTICATED, 403 FORBIDDEN, 404 NOT\_FOUND, 429 RATE\_LIMITED, 500 INTERNAL.

Order JSON: `{id,status,total,payment_status,restaurant_id,customer_id,rider_id,items,drop,eta_seconds,delay_reason,created_at}`.

| Method and path | Auth | Request | Success | Extra errors |
| --- | --- | --- | --- | --- |
| POST /api/auth/register | none | name, email, password(8..72), role, location?, capacity? | 201 {token,user} | 409 EMAIL\_TAKEN |
| POST /api/auth/login | none | email, password | 200 {token,user} | 401 BAD\_CREDENTIALS |
| GET /api/restaurants | any |  | 200 {restaurants:\[{id,name,location}\]} |  |
| POST /api/orders | customer | header Idempotency-Key(1..128); {restaurant\_id,items\[{name,qty,price}\],drop?{lat,lng}} | 201 order; replay 200 same order | 422 IDEMPOTENCY\_KEY\_REUSED, DROP\_REQUIRED |
| GET /api/orders | any |  | 200 {orders} scoped by role, newest 50 |  |
| GET /api/orders/:id | scoped |  | 200 order |  |
| POST /api/orders/:id/status | by role | {status} | 200 order | 409 ILLEGAL\_TRANSITION, PAYMENT\_REQUIRED |
| GET /api/orders/:id/track | scoped |  | 200 text/event-stream |  |
| POST /api/riders/:id/location | rider self | {lat,lng} | 200 {ok:true} |  |
| GET /api/riders/:id/offers | rider self |  | 200 {offers:\[{offer\_id,order\_id}\]} pending, unexpired |  |
| POST /api/riders/:id/offers/:offerId/accept | rider self |  | 200 {offer\_id,order\_id} | 409 OFFER\_EXPIRED, OFFER\_NOT\_AVAILABLE |
| POST /api/payments/webhook | signature | see 8.5 | 200 {received:true,duplicate?} | 401 BAD\_SIGNATURE, STALE\_SIGNATURE; 422 AMOUNT\_MISMATCH |
| POST /api/support/ask | customer | {question(1..500), order\_id?} | 200 {answer,order\_id,status,delay\_reason,source} |  |
| GET /api/admin/orders | admin | ?status | 200 {orders} |  |
| GET /api/admin/delays | admin |  | 200 {delays:\[{order\_id,status,reason,minutes\_late}\]} |  |
| POST /api/eval/actors | none, only if EVAL\_MODE=true else 404 | {riders,restaurants,customers (each 0..500), near{lat,lng}, rider\_capacity} | 200 {riders:\[{id,token,capacity}\],restaurants:\[{id,token}\],customers:\[{id,token}\]} |  |
| GET /docs, GET /health | none |  | OpenAPI UI; {status,mongo,redis} |  |

The eval and webhook shapes come from the brief and must match exactly. Zod schemas are the single source for validation and OpenAPI.

## 7. Screens

Every screen handles: loading (spinner or skeleton), empty (message and next action), error (API message and Retry), success. Forms disable submit while pending and show field errors.

| Screen | Empty | Success |
| --- | --- | --- |
| Login and register | blank form | redirect by role |
| Customer: restaurants and new order | no restaurants yet | order created, show id and total |
| Customer: my orders | no orders, link to order | list with status |
| Customer: tracking | waiting for rider | map, rider marker, status, ETA, reconnect notice, support box |
| Restaurant: queue | no incoming orders | Accept (disabled until PAID), Ready, Reject |
| Rider: home | no offers | offers with countdown, Accept, Picked up, Delivered, start and stop simulated movement |
| Admin: orders and delays | nothing delayed | tables with status filter |

Use Leaflet with OpenStreetMap tiles and visible attribution. Poll lists every 5 s (offers every 3 s). Track with `fetch` streaming so the token stays in the header. Customers have no payment button: README shows how to send a signed mock webhook with `npm run pay -- <orderId>`.

## 8. Feature specs

### 8.1 Auth

bcryptjs cost 10. JWT HS256, 12 h, claims sub and role. A rider may only use their own `:id`. Accept: each role can do only what section 1 allows, proven by 401 and 403 tests.

### 8.2 Orders and state machine

Transitions: PLACED to ACCEPTED (restaurant, requires PAID), ACCEPTED to READY (restaurant), READY to PICKED\_UP (assigned rider), PICKED\_UP to DELIVERED (assigned rider), and cancellation per section 1. Everything else, including repeating the current status, is 409. Every transition is a conditional update on the current status. Total is computed by the server. Missing drop uses the customer's stored location. Cancelling a PAID order sets REFUND\_PENDING. Cancel and delivery release the rider slot (load minus 1, never below 0) and cancel pending offers in the same transaction. Accept: 20 parallel creates with one key make exactly 1 order; every illegal pair is rejected.

### 8.3 Locations

A ping writes only to Redis (GEOADD, ZADD) and, if the rider has active orders, publishes to each order channel. It never writes MongoDB. A rider is online if seen within 60 s. A sweeper removes stale riders from `riders:geo` every 10 s. An offline rider keeps an already accepted order. Accept: a silent rider gets no offers after 60 s.

### 8.4 Dispatch

The HTTP handler only commits READY and enqueues. The worker:

1. Loads the order; stops unless READY with no rider and no PENDING offer.
2. GEOSEARCH 5 km from the restaurant, nearest first; drops offline riders, full riders and `triedRiderIds`.
3. In one `session.withTransaction`: increment the rider's load only if load < capacity, insert the offer (expiresAt = now + 30 s), add the rider to triedRiderIds. On failure try the next rider.
4. Schedules a delayed expiry job.

No candidate: clear triedRiderIds and retry in 10 s. After 5 minutes unassigned, delay reason is NO\_RIDER\_NEARBY.

Accept is one transaction: offer PENDING, owned by rider and expiresAt > now becomes ACCEPTED; order READY with riderId null gets this rider. Load is unchanged because the offer reserved the slot. Then add to `rider:{id}:orders`. Late accept returns 409 OFFER\_EXPIRED. Accepting an already accepted own offer returns 200.

Expiry is one transaction: PENDING becomes EXPIRED, load minus 1, then requeue. Reliability: the sweeper (every 5 s) expires overdue offers, requeues READY orders with no rider and no pending offer (covers lost jobs and Redis outages), and rebuilds `rider:{id}:orders` from MongoDB at startup. BullMQ job ids must not contain `:`; remove completed jobs.

Accept: race tests show zero double assignment and load never above capacity.

### 8.5 Payments

Use the raw body (mount before the JSON parser). Header `X-Signature: t=<unix seconds>,v1=<hex HMAC-SHA256(secret, "<t>.<raw body>")>`. Compare with `timingSafeEqual` after a length check. Reject if |now - t| > 300 s. Body `{id,type:"payment.succeeded",data:{order_id,amount}}`. In one transaction insert paymentevents and set PAID (REFUND\_PENDING if the order is CANCELLED). Amount must equal total. A repeated event id returns 200 `duplicate:true` with no effect. Unknown types return 200 and change nothing. Test deployment secret: `whsec_aiopen_r2_test`.

### 8.6 Tracking and ETA

SSE events: `snapshot` on connect (status, rider location, eta\_seconds), then `status`, `location` `{lat,lng,at,eta_seconds}`; comment heartbeat every 15 s; close after DELIVERED or CANCELLED. Fan out through Redis pub/sub. ETA uses straight-line distance at 20 km/h:

- PLACED: null.
- ACCEPTED: remaining prep (15 min from acceptedAt) plus restaurant to drop.
- READY without rider: restaurant to drop plus 5 min.
- READY with rider: rider to restaurant to drop.
- PICKED\_UP: rider to drop. DELIVERED: 0.

Accept: a ping reaches a subscriber within 2 s and ETA falls as the rider approaches.

### 8.7 Support and delay reasons

promisedAt = acceptedAt + 15 min + travel restaurant to drop + 5 min. A deterministic function returns the first match: RESTAURANT\_SLOW (still ACCEPTED after 15 min, or ready later than that), NO\_RIDER\_NEARBY (READY, no rider for 5 min), RIDER\_OFFLINE (assigned, not seen for 60 s), RIDER\_SLOW (past promisedAt with rider), UNKNOWN (past promisedAt, none match), otherwise null.

Model: env `GEMINI_MODEL`, default `gemini-3.5-flash-lite`, thinking level low. Tools: `get_order_status` and `get_delay_info`, scoped server-side to the caller's own orders whatever id the model passes. Without order\_id use the latest active order; if none, say so. Return the model's content parts unchanged between tool turns (thought signatures). Max 3 tool rounds, 8 s timeout. `status` and `delay_reason` in the response come from the database. On error, 429, timeout, missing key, no tool call, or an answer naming a different status, return a template answer with `source:"fallback"`. Send no names, emails or locations to the model. Accept: tests with a stubbed model cover grounded, invented-status and failure cases.

### 8.8 Eval actors

Creates real users with random emails and 24 h tokens. Restaurants are placed within 1 km of `near`, customers within 3 km, riders within 2 km and seeded into Redis as just seen. Not rate limited.

## 9. Cross-cutting rules

- Validate body, params, query and required headers with zod. JSON limit 100 kb. Validate ObjectIds.
- One error middleware; no stack traces in responses.
- helmet on. Configure its CSP to allow OpenStreetMap tile images.
- Rate limits: auth 10 per minute per IP, support 10 per minute per user. No limits on orders, status, location, offers, webhook or eval.
- pino JSON logs with request id. Never log passwords, tokens, signatures or secrets. Log each dispatch decision with order, rider, offer.
- Graceful shutdown closes server, worker, MongoDB and Redis.
- Env: NODE\_ENV, PORT, MONGODB\_URI, REDIS\_URL, JWT\_SECRET (32+ chars), PAYMENT\_WEBHOOK\_SECRET, EVAL\_MODE, GEMINI\_API\_KEY (optional), GEMINI\_MODEL, ADMIN\_EMAIL, ADMIN\_PASSWORD, LOG\_LEVEL, DOMAIN. Fail at startup on invalid values. Never commit `.env`.

## 10. Tests

Vitest and supertest against real MongoDB (replica set) and Redis from `compose.yml`, with a separate test database and Redis index. Stub only the Gemini client. Control time by setting stored timestamps, not by sleeping 30 s.

| Feature | Required tests |
| --- | --- |
| Auth | register, login, bad input, 401, 403 |
| Orders | full transition matrix, parallel idempotency, key reuse |
| Locations | ping stored, offline after 60 s, not self |
| Dispatch | 50 parallel jobs on one order give 1 offer; many orders never exceed capacity; parallel accepts give 1 winner; accept vs expiry race; late accept |
| Payments | valid, forged, stale, replay, wrong amount, parallel duplicates |
| Tracking | snapshot, location, status, authorisation |
| Support | grounded, other user's order, invented status, fallback |
| Web | manual checklist per screen state, written in README |

## 11. Phases

Do one phase, show real command output, stop, wait for approval. Every phase must also pass `npm run typecheck && npm run lint && npm test` with exit code 0.

| Phase and branch | Deliverables | Extra verification and expected output |
| --- | --- | --- |
| 0 feature/foundation | public repo, workspaces, compose, env, logger, errors, /health, CI workflow | `docker compose up -d` then `npm run dev`; `curl -s localhost:3000/health` gives {"status":"ok","mongo":"up","redis":"up"} |
| 1 feature/auth | users, roles, JWT, admin seed, /docs, eval actors | `npx vitest run auth eval` all pass; eval curl returns the exact shape |
| 2 feature/orders | orders, state machine, idempotency | `npx vitest run orders` all pass; same curl twice gives 201 then 200 with same id |
| 3 feature/payments | webhook | `npx vitest run payments` all pass; `npm run pay -- <id>` gives {"received":true} |
| 4 feature/locations | pings, online detection | `npx vitest run locations`; `redis-cli ZCARD riders:geo` matches riders pinging |
| 5 feature/dispatch | queue, worker, offers, sweeper, race tests | `npx vitest run dispatch` passes 10 runs in a row |
| 6 feature/tracking | SSE, ETA | `curl -N` on /track prints snapshot then location events |
| 7 feature/support | support, delays, admin API, rate limits | `npx vitest run support admin`; with no API key the response has source fallback |
| 8 feature/web | all screens | `npm run build` succeeds; manual checklist done with two browsers |
| 9 feature/simulator | 200 orders, 100 moving riders, `--orders 300` option | `npm run simulate -- --orders 300` over 2 min prints double\_assignments=0, over\_capacity=0, errors=0, and offer latency p95 |
| 10 feature/deploy | Dockerfile, Caddy, prod compose, DEPLOY.md | `curl -s https://$DOMAIN/health` ok; simulator against production gives the same zeros |
| 11 feature/submission | README, LIMITATIONS.md, CODE0.md | fresh clone runs by following README only |

Deployment: one EC2 t3.small in ap-south-1, Ubuntu 24.04 LTS, 2 GB swap, Docker Compose running api, worker, redis, mongo, caddy. MongoDB (single-node replica set `rs0`, `--wiredTigerCacheSizeGB 0.25`) and Redis are not exposed publicly. Open 80 and 443; SSH only from the owner's IP. DuckDNS name, HTTPS by Caddy. Set an AWS budget alert first. Backups are manual via `mongodump` / `mongorestore`.

## 12. Git

`main` is deployable, `develop` integrates. Each phase: branch from develop, small Conventional Commits (feat, fix, test, docs, chore, ci). After approval:

```
git switch develop && git merge --no-ff feature/<name> && git push origin develop
git switch main && git merge --no-ff develop && git tag -a v0.<phase>.0 -m "phase <phase>" && git push origin main --tags
```

Never force push or commit secrets.

## 13. Builder rules

- Work on one phase only, then stop and wait for approval.
- Never guess. If the spec is silent or contradictory, ask.
- No placeholders, TODOs or mock data presented as working.
- Never claim something works without showing command output.
- Never delete or weaken a test to make it pass.
- Do not change earlier phases without explaining why first.
- Check official docs for the pinned version when unsure of an API.
- Keep PROGRESS.md updated with done, pending and decisions.
- Give terminal commands as copy-ready heredocs where files are written.
- CODE0.md records 3 to 5 activities where Code0 was actually used: task, how it helped, what the owner verified, outcome. Never invent an entry; leave verification for the owner to write.
- LIMITATIONS.md must include: item prices come from the client because there is no menu; straight-line ETA ignores traffic and other stops; one server is a single point of failure; eval endpoint is public when enabled; tokens are kept in browser session storage.

## 14. Definition of done

- All mandatory requirements M1 to M7 and both G items demonstrated.
- All tests pass locally and in CI.
- Simulator shows zero double assignment and zero capacity breaches on production.
- /docs, deployed URL, public repo, README, limitations and Code0 log are complete.
- README answers: how double assignment is prevented (reserved slot, conditional updates, transactions, unique partial indexes), what happens on late accept (409, order already re-offered), and how location writes scale (Redis only; next steps are batching, sharding by city, more API instances).
