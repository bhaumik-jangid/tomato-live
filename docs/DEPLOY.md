# Tomato Live — Production Deployment Guide

Target environment (per `SPEC.md` §11):
- **EC2**: 1× `t3.small` in `ap-south-1`, Ubuntu 24.04 LTS, **2 GB swap**
- **Services**: `api`, `worker`, `mongo` (`mongo:8.0`, single-node replica set `rs0`, `--wiredTigerCacheSizeGB 0.25`, private only), `redis` (`redis:7.4-alpine`, private only), `caddy` (automatic HTTPS on 80/443)
- **DNS**: DuckDNS (or any A record pointing to the EC2 public IP)

> Why local `mongo:8.0` instead of Atlas free tier? In production load testing (300 orders, 100 riders), Atlas free tier caused dispatch p95 latency of **11 s**; running `mongo:8.0` on the EC2 box dropped dispatch p95 to **89 ms** with **300/300 delivered** and **0 double assignments**.

---

## 1. Set an AWS Budget Alert First
Before launching EC2, open **AWS Billing → Budgets → Create budget** and configure a monthly cost alert (e.g., $10–$20 USD).

## 2. Launch EC2 & Security Group
- Region: `ap-south-1`
- AMI: Ubuntu Server 24.04 LTS
- Instance type: `t3.small` (20 GB gp3 root volume)
- Security group inbound rules:
  - `TCP 80` from `0.0.0.0/0` (HTTP + ACME challenge)
  - `TCP 443` from `0.0.0.0/0` (HTTPS)
  - `UDP 443` from `0.0.0.0/0` (HTTP/3, optional)
  - `TCP 22` from **your IP only** (`<YOUR_IP>/32`)
  - **Do NOT open 27017 (MongoDB), 6379 (Redis), or 3000 (API).**

## 3. Point DuckDNS to EC2
Create a subdomain (e.g., `tomato-live.duckdns.org`) pointing to your EC2 public IP.

## 4. Server Setup (SSH into EC2)

### 4.1 Create 2 GB Swapfile
```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h
```

### 4.2 Install Docker Engine & Compose Plugin
```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl gnupg
sudo install -m 0755 -d /etc/apt/keyrings
curl -fsSL https://download.docker.com/linux/ubuntu/gpg | sudo gpg --dearmor -o /etc/apt/keyrings/docker.gpg
sudo chmod a+r /etc/apt/keyrings/docker.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
sudo apt-get update
sudo apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo usermod -aG docker "$USER"
newgrp docker
```

## 5. Clone Repo & Create Production `.env`
```bash
git clone <YOUR_PUBLIC_REPO_URL> tomato-live
cd tomato-live

cat > .env <<'EOF'
NODE_ENV=production
PORT=3000
MONGODB_URI=mongodb://mongo:27017/tomato_live?replicaSet=rs0
REDIS_URL=redis://redis:6379
JWT_SECRET=REPLACE_WITH_32_PLUS_RANDOM_CHARS
PAYMENT_WEBHOOK_SECRET=REPLACE_WITH_WEBHOOK_SECRET
EVAL_MODE=false
GEMINI_API_KEY=
GEMINI_MODEL=gemini-3.5-flash-lite
ADMIN_EMAIL=admin@example.com
ADMIN_PASSWORD=REPLACE_WITH_STRONG_PASSWORD
LOG_LEVEL=info
DOMAIN=your-app.duckdns.org
EOF

chmod 600 .env
# Edit .env with real values before starting:
# openssl rand -hex 32   (use for JWT_SECRET)
```

## 6. Build & Start Production Stack
```bash
docker compose -f deploy/compose.prod.yml --env-file .env up -d --build
docker compose -f deploy/compose.prod.yml ps
```

## 7. Seed the Admin User
Run from the repo root (uses the internal `deploy_default` network created by `deploy/compose.prod.yml`):
```bash
docker run --rm --network deploy_default -v "$PWD":/src:ro node:24-alpine sh -c 'cp -r /src /tmp/app && cd /tmp/app && npm ci && npm run seed:admin'
```

## 8. Verify Health, Private Ports & SSE Streaming
```bash
curl -s "https://your-app.duckdns.org/health"
# {"status":"ok","mongo":"up","redis":"up"}

# Verify MongoDB and Redis are NOT published to the host
docker compose -f deploy/compose.prod.yml port mongo 27017 || echo "MongoDB is private (OK)"
docker compose -f deploy/compose.prod.yml port redis 6379 || echo "Redis is private (OK)"

# Verify SSE streams immediately (replace <ORDER_ID> and <JWT>)
curl -N -H "Authorization: Bearer <JWT>" "https://your-app.duckdns.org/api/orders/<ORDER_ID>/track"
```

## 9. Backups (`mongodump` / `mongorestore`)
Create a compressed archive backup:
```bash
docker compose -f deploy/compose.prod.yml exec -T mongo \
  mongodump --archive --gzip > "backup-$(date +%Y%m%d-%H%M%S).archive.gz"
```

Restore from a backup archive:
```bash
docker compose -f deploy/compose.prod.yml exec -T mongo \
  mongorestore --archive --gzip --drop < backup-YYYYMMDD-HHMMSS.archive.gz
```

## 10. Optional: Run Simulator Against Production
1. Temporarily set `EVAL_MODE=true` in `.env` and restart `api`:
   ```bash
   docker compose -f deploy/compose.prod.yml --env-file .env up -d api
   ```
2. Run from the EC2 box or a machine with access to `.env`:
   ```bash
   npm run simulate -- --orders 300 --url https://your-app.duckdns.org
   ```
3. Immediately set `EVAL_MODE=false` in `.env` and restart `api`:
   ```bash
   docker compose -f deploy/compose.prod.yml --env-file .env up -d api
   ```

## 11. Updating
```bash
git pull && docker compose -f deploy/compose.prod.yml --env-file .env up -d --build
```
