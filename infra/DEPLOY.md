# Production Deployment (Nginx + HTTPS)

This guide deploys the Node app behind Nginx with Let's Encrypt certificates.

## 1. Prerequisites

- Linux server with Docker + Docker Compose
- Domain DNS record pointing to the server (for example `example.com`)
- Ports `80` and `443` open

## 2. Prepare environment

At project root:

`cp .env.example .env`

Edit `.env`:

```bash
SERVER_HOST=0.0.0.0
SERVER_PORT=8000
DATABASE_URL=
PGHOST=postgres
PGPORT=5432
PGDATABASE=tictactoe
PGUSER=postgres
PGPASSWORD=change_me
PGSSL=0
POSTGRES_DB=tictactoe
POSTGRES_USER=postgres
POSTGRES_PASSWORD=change_me
WECHAT_APP_ID=your_app_id
WECHAT_APP_SECRET=your_app_secret
WECHAT_REDIRECT_URI=https://example.com/api/auth/wechat/callback
APP_LOGIN_SUCCESS_URL=https://example.com/index.html
ALLOW_MOCK_LOGIN=0
SESSION_TTL_MS=86400000
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX=180
MOVE_TURN_TIMEOUT_MS=45000
TURN_TIMEOUT_CHECK_INTERVAL_MS=2000
WS_HEARTBEAT_INTERVAL_MS=15000
WS_CLIENT_IDLE_TIMEOUT_MS=45000
```

## 3. Set domain in Nginx config

Edit:

- `infra/nginx/conf.d/tictactoe.conf`

Replace every `example.com` with your real domain.

## 4. Start database + app + Nginx first

```bash
docker compose -f infra/docker-compose.prod.yml up -d postgres app nginx
```

## 5. Issue certificate (first time only)

```bash
docker compose -f infra/docker-compose.prod.yml run --rm certbot certonly \
  --webroot -w /var/www/certbot \
  -d example.com \
  --email you@example.com \
  --agree-tos --no-eff-email
```

Then reload Nginx:

```bash
docker compose -f infra/docker-compose.prod.yml restart nginx
```

## 6. Start auto-renew

```bash
docker compose -f infra/docker-compose.prod.yml up -d certbot
```

## 7. Verify

- Open `https://example.com`
- Check API health: `https://example.com/api/health`
- Optional metrics: `https://example.com/api/metrics`
- Complete WeChat login and ensure callback URL matches `.env`

Notes:

- This deployment runs the Node backend as the primary app service (HTTP + WebSocket in one process).
