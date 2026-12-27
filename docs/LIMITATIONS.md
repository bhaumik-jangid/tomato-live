# Known Limitations

1. **Client-supplied item prices**: There is no menu service or catalog, so order item prices come from the client request. The server validates non-negative integers and computes `total`, but does not verify prices against a menu.
2. **Straight-line ETA**: ETA uses Haversine straight-line distance at a constant 20 km/h and ignores roads, traffic, and multiple stops on batched deliveries.
3. **Single server (single point of failure)**: In production, `api`, `worker`, `mongo` (`rs0`), `redis`, and `caddy` all run on one EC2 `t3.small` instance. An instance outage takes the whole service offline.
4. **Manual backups only**: MongoDB backups are run manually with `mongodump` / `mongorestore` (see [DEPLOY.md](./DEPLOY.md)). There are no automated off-site snapshots or point-in-time recovery.
5. **Public eval endpoint when enabled**: `POST /api/eval/actors` has no authentication and no rate limit when `EVAL_MODE=true`. Keep `EVAL_MODE=false` in production outside of controlled test runs.
6. **Tokens in browser `sessionStorage`**: The web client stores JWTs in `sessionStorage`, which is accessible to any script running on the origin (XSS risk). No httpOnly refresh-cookie flow is implemented.
7. **Estimated browser offer countdown**: `GET /api/riders/:id/offers` returns `{ offer_id, order_id }` without `expires_at` per the API contract, so the rider UI shows a local 30 s countdown starting when the offer is first polled. The server remains authoritative and returns `409 OFFER_EXPIRED` for late accepts.

See also [README.md](../README.md) for architecture details and measured load test results.
