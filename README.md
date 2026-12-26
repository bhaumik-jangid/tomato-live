# Tomato Live

Food order dispatch and live tracking system for one city (design load: 50,000 orders/day).

## Local Development

```bash
cp .env.example .env
# Edit .env and set a 32+ char JWT_SECRET and strong ADMIN_PASSWORD
docker compose up -d
npm install
npm run dev
```

Verify health:

```bash
curl -s http://localhost:3000/health
# {"status":"ok","mongo":"up","redis":"up"}
```

## Checks

```bash
npm run typecheck && npm run lint && npm test
```
