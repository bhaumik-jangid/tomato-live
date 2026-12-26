# Tomato Live — Progress

## Done

- **Phase 0 (`feature/foundation`)**: npm workspaces (`server`, `web`), strict TypeScript ESM config, `.npmrc` (`save-exact=true`), `compose.yml` (`mongo:8.0` single-node `rs0` + `redis:7.4-alpine` with AOF & `noeviction`), Zod env loader, Pino logger with redaction, standardized error middleware, Helmet (CSP allowing OpenStreetMap tiles), `GET /health`, worker entry stub, health/404 Vitest tests, GitHub Actions CI workflow.

## Pending

- Phase 1: `feature/auth` (users, roles, JWT, admin seed, `/docs`, eval actors)
- Phase 2: `feature/orders`
- Phase 3: `feature/payments`
- Phase 4: `feature/locations`
- Phase 5: `feature/dispatch`
- Phase 6: `feature/tracking`
- Phase 7: `feature/support`
- Phase 8: `feature/web`
- Phase 9: `feature/simulator`
- Phase 10: `feature/deploy`
- Phase 11: `feature/submission`

## Decisions

- Local dev uses `tsx watch --env-file=../.env src/server.ts` so env files are loaded via Node's `--env-file`.
- `compose.yml` initializes MongoDB 8.0 as a single-node replica set (`rs0`) via its healthcheck so transactions work locally and in tests without an extra sidecar container.
- Tests use `tomato_live_test` on MongoDB and DB index `1` on Redis to stay isolated from dev data.
- `fileParallelism: false` in `server/vitest.config.ts` so integration tests share the test DB cleanly without race interference across files.
