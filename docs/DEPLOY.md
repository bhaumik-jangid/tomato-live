# Tomato Live — Production Deployment Guide

Target environment (per `SPEC.md` §11):
- **EC2**: 1× `t3.small` in `ap-south-1`, Ubuntu 24.04 LTS, **2 GB swap**
- **MongoDB**: Atlas free tier (`M0`) in the nearest region, allowlisting **only** the EC2 public IP
- **Services**: `api`, `worker`, `redis` (internal only, no public port), `caddy` (automatic HTTPS on 80/443)
- **DNS**: DuckDNS (or any A record pointing to the EC2 public IP)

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
  - **Do NOT open 6379 (Redis) or 3000 (API).**

## 3. Configure MongoDB Atlas
1. Create an `M0` free cluster in `ap-south-1` (Mumbai).
2. Create a database user with read/write permissions on `tomato_live`.
3. Under **Network Access**, add **only** `<EC2_PUBLIC_IP>/32`.
4. Copy the `mongodb+srv://...` connection string (do not commit it).

## 4. Point DuckDNS to EC2
Create a subdomain (e.g., `tomato-live.duckdns.org`) pointing to your EC2 public IP.

## 5. Server Setup (SSH into EC2)

### 5.1 Create 2 GB Swapfile
```bash
sudo fallocate -l 2G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
free -h
```

### 5.2 Install Docker Engine & Compose Plugin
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

## 6. Clone Repo & Create Production `.env`
```bash
git clone <YOUR_PUBLIC_REPO_URL> tomato-live
cd tomato-live

cat > .env <<'EOF'
NODE_ENV=production
PORT=3000
MONGODB_URI=mongodb+srv://REPLACE_USER:REPLACE_PASSWORD@REPLACE_CLUSTER.mongodb.net/tomato_live?retryWrites=true&w=majority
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

## 7. Build & Start Production Stack
```bash
docker compose -f deploy/compose.prod.yml --env-file .env up -d --build
docker compose -f deploy/compose.prod.yml ps
```

## 8. Verify Health & SSE Streaming
```bash
curl -s "https://your-app.duckdns.org/health"
# {"status":"ok","mongo":"up","redis":"up"}

# Verify Redis is NOT published to the host
docker compose -f deploy/compose.prod.yml port redis 6379 || echo "Redis is private (OK)"

# Verify SSE streams immediately (replace <ORDER_ID> and <JWT>)
curl -N -H "Authorization: Bearer <JWT>" "https://your-app.duckdns.org/api/orders/<ORDER_ID>/track"
```

## 9. Optional: Run Simulator Against Production
1. Temporarily set `EVAL_MODE=true` in `.env` and restart `api`:
   ```bash
   docker compose -f deploy/compose.prod.yml --env-file .env up -d api
   ```
2. From a machine whose IP is allowlisted on Atlas (or from EC2):
   ```bash
   npm run simulate -- --orders 300 --url https://your-app.duckdns.org
   ```
3. Immediately set `EVAL_MODE=false` in `.env` and restart `api`:
   ```bash
   docker compose -f deploy/compose.prod.yml --env-file .env up -d api
   ```

## 10. Notes
- If the load test hits Atlas free-tier throughput limits, record the numbers before changing hosting.
- To update after pushing new commits:
  ```bash
  git pull && docker compose -f deploy/compose.prod.yml --env-file .env up -d --build
  ```
