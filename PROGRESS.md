# Tomato Live — Progress

## Done

- **Phase 0 (`feature/foundation`)**: npm workspaces (`server`, `web`), strict TypeScript ESM config, `.npmrc` (`save-exact=true`), `compose.yml` (`mongo:8.0` single-node `rs0` + `redis:7.4-alpine` with AOF & `noeviction`), Zod env loader, Pino logger with redaction, standardized error middleware, Helmet (CSP allowing OpenStreetMap tiles), `GET /health`, worker entry stub, health/404 Vitest tests, GitHub Actions CI workflow.
- **Phase 1 (`feature/auth`)**: `users` Mongoose model & indexes, `bcryptjs` (cost 10) + HS256 JWT (12h normal / 24h eval), `requireAuth`/`requireRole`/`requireSelfParam`, Zod `validate` middleware, `createAuthRateLimiter` (10/min/IP), `/api/auth/register`, `/api/auth/login`, `/api/restaurants`, `/api/eval/actors` (gated by `EVAL_MODE=true`), Zod-to-OpenAPI docs at `/docs` & `/docs/openapi.json`, idempotent `scripts/seed-admin.ts`, integration tests (`auth.test.ts`, `eval.test.ts`).
- **Phase 2 (`feature/orders`)**: SPEC-aligned `orders` model (`PLACED | ACCEPTED | READY | PICKED_UP | DELIVERED | CANCELLED`, `paymentStatus`, timestamps, `triedRiderIds`, exact §5 indexes) + minimal `offers` model with distinct partial unique indexes; `POST /api/orders` (required `Idempotency-Key`, SHA-256 request hash, `201`/`200` replay, `422 IDEMPOTENCY_KEY_REUSED`, customer `location` fallback / `422 DROP_REQUIRED`), `GET /api/orders` (newest 50 role-scoped), `GET /api/orders/:id`, `POST /api/orders/:id/status` (`409 ILLEGAL_TRANSITION`, `409 PAYMENT_REQUIRED`, transactional `REFUND_PENDING`, rider `load` release floor 0, pending offer cancel); OpenAPI registration; full 6×6×4 transition matrix & 20-parallel idempotency tests (`orders.test.ts`).
- **Phase 3 (`feature/payments`)**: `paymentevents` model with unique `eventId` index; raw-body `POST /api/payments/webhook` mounted before `express.json()` with `timingSafeEqual` HMAC-SHA256 verification (`401 BAD_SIGNATURE`, `401 STALE_SIGNATURE`), transactional `PAID` / `REFUND_PENDING` updates, `422 AMOUNT_MISMATCH`, duplicate replay `200 {received:true,duplicate:true}`, unknown event type no-op, OpenAPI docs, `npm run pay -- <orderId>` script (`scripts/pay.ts`), and full integration/concurrency tests (`payments.test.ts`).
- **Phase 4 (`feature/locations`)**: Redis-only `POST /api/riders/:id/location` (`GEOADD riders:geo`, `ZADD riders:seen`, pub/sub to `order:{id}` for active orders in `rider:{id}:orders`, never writes MongoDB), `isRiderOnline` (60 s window), `sweepStaleRiders` + 10 s interval `startStaleRiderSweeper` in `server/src/worker.ts` (run separately via `npm run dev:worker`), OpenAPI docs, and tests (`locations.test.ts`).
- **Phase 5 (`feature/dispatch`)**: BullMQ `dispatch` & `offer-expiry` queues (no `:` in job IDs, `removeOnComplete: true`), worker (`dispatch.worker.ts`), 5 s dispatch sweeper + startup `rebuildRiderOrderSets()` (`sweeper.ts`); transactional `dispatchOrder`, `acceptOffer`, `expireOffer` (`dispatch.service.ts`) with reserved-slot capacity guard (`$expr: { $lt: ['$load', '$capacity'] }`) and partial unique offer indexes; `GET /api/riders/:id/offers`, `POST /api/riders/:id/offers/:offerId/accept` (`dispatch.routes.ts`); `READY` enqueue & `CANCELLED`/`DELIVERED` Redis `SREM` hooks in `orders.service.ts`; race tests passing 10/10 consecutive runs (`dispatch.test.ts`).
- **Phase 6 (`feature/tracking`)**: Haversine ETA calculator at 20 km/h for every status (`PLACED`/`CANCELLED` `null`, `ACCEPTED` remaining prep + travel, `READY` unassigned/assigned, `PICKED_UP` rider→drop, `DELIVERED` `0`); Redis pub/sub status & location fan-out across `orders.service.ts`, `dispatch.service.ts` (`acceptOffer`), and `riders.service.ts`; scoped `GET /api/orders/:id/track` SSE stream (`snapshot`, `status`, `location`, 15 s heartbeat, auto-close on `DELIVERED`/`CANCELLED`); OpenAPI docs and tests (`tracking.test.ts`).
- **Phase 7 (`feature/support`)**: Deterministic `computePromisedAt` (`orders.service.ts` on `ACCEPTED`) and `computeDelayInfo` (`RESTAURANT_SLOW`, `NO_RIDER_NEARBY`, `RIDER_OFFLINE`, `RIDER_SLOW`, `UNKNOWN`); `POST /api/support/ask` (customer only, 10/min/user rate limit, server-scoped Gemini tool calls with preserved thought signatures, 3 rounds, 8 s timeout, zero PII, fallback on missing key/error/timeout/no tool call/wrong status); `GET /api/admin/orders` & `GET /api/admin/delays`; OpenAPI docs; stubbed Gemini & admin tests (`support.test.ts`, `admin.test.ts`).

## Pending

- Phase 8: `feature/web`
- Phase 9: `feature/simulator`
- Phase 10: `feature/deploy`
- Phase 11: `feature/submission`

## Decisions

- Local dev uses `tsx watch --env-file=../.env src/server.ts` so env files are loaded via Node's `--env-file`.
- `compose.yml` initializes MongoDB 8.0 as a single-node replica set (`rs0`) via its healthcheck so transactions work locally and in tests without an extra sidecar container.
- Tests use `tomato_live_test` on MongoDB and DB index `1` on Redis to stay isolated from dev data.
- `fileParallelism: false` in `server/vitest.config.ts` so integration tests share the test DB cleanly without race interference across files.
