#!/usr/bin/env bash
# One-time setup of בית 16 on a fresh Ubuntu 22.04+/Debian 12 server.
# Run from the cloned project folder:   sudo bash scripts/server-setup.sh
# It installs Docker, writes .env (secrets generated here, never printed), starts Postgres + web +
# worker + Caddy (automatic HTTPS), creates the first admin, and schedules nightly backups.
# Safe to re-run: an existing .env is kept.
set -euo pipefail
cd "$(dirname "$0")/.."
PROJECT_DIR="$(pwd)"

[ "$(id -u)" = "0" ] || { echo "Please run with sudo: sudo bash scripts/server-setup.sh"; exit 1; }
. /etc/os-release
case "$ID" in ubuntu|debian) ;; *) echo "This script supports Ubuntu/Debian only (found: $ID)."; exit 1;; esac

ask() { local prompt="$1" def="${2:-}" v; read -r -p "$prompt${def:+ [$def]}: " v; echo "${v:-$def}"; }

echo "== 1/6 Installing Docker (official convenience script from get.docker.com) =="
if ! command -v docker >/dev/null 2>&1; then
  apt-get update -y && apt-get install -y ca-certificates curl
  curl -fsSL https://get.docker.com | sh
fi
docker compose version >/dev/null

echo "== 2/6 Configuration =="
if [ -f .env ]; then
  echo ".env already exists – keeping it (delete it to reconfigure)."
else
  DOMAIN=$(ask "Domain name for the site (its DNS A record must point to this server), e.g. bayit16.example.org")
  DOMAIN=$(printf '%s' "$DOMAIN" | sed -E 's#^[a-zA-Z]+://##; s#/.*$##' | tr 'A-Z' 'a-z')   # accept "http://name/" too
  [ -n "$DOMAIN" ] || { echo "A domain is required for HTTPS."; exit 1; }
  printf '%s' "$DOMAIN" | grep -Eq '^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$' \
    || { echo "'$DOMAIN' is not a valid host name (example: bayit16.203.0.113.25.sslip.io)."; exit 1; }
  echo "Using domain: $DOMAIN"
  echo "Mode: 'demo' = fictional data for review (no real email is sent); 'production' = real use."
  MODE=$(ask "Mode (demo/production)" "demo")
  SMTP_URL=""; MAIL_FROM=""; MAIL_MODE="devbox"
  if [ "$MODE" = "production" ]; then
    MAIL_MODE="smtp"
    echo "SMTP connection string, e.g. smtps://user:app-password@smtp.example.com:465 (input hidden)"
    read -r -s -p "SMTP_URL: " SMTP_URL; echo
    [ -n "$SMTP_URL" ] || { echo "Production needs SMTP for sign-in links and reminders."; exit 1; }
    MAIL_FROM=$(ask "Sender address, e.g. ועד בית 16 <committee@example.org>")
  else
    MODE="demo"
  fi
  umask 077
  cat > .env <<ENV
APP_MODE=$MODE
DOMAIN=$DOMAIN
BASE_URL=https://$DOMAIN
POSTGRES_PASSWORD=$(openssl rand -hex 24)
MAIL_MODE=$MAIL_MODE
SMTP_URL=$SMTP_URL
MAIL_FROM="$MAIL_FROM"
MAIL_MAX_PER_MINUTE=20
MAX_UPLOAD_MB=10
ENV
  echo ".env written (permissions 600)."
fi
set -a; . ./.env; set +a

# Reverse proxy: reuse an existing nginx (other sites keep working), else use the bundled Caddy.
port_owner() { ss -ltnpH "( sport = :$1 )" 2>/dev/null | grep -o '(("[^"]*"' | head -1 | tr -d '("'; }
OWNER80=$(port_owner 80)
if [ -z "${PROXY:-}" ]; then
  if [ "$OWNER80" = "nginx" ]; then PROXY=nginx
  elif [ -z "$OWNER80" ] && [ -z "$(port_owner 443)" ]; then PROXY=caddy
  else echo "Port 80/443 is used by '$OWNER80'. Stop it, or put this site behind it manually (see deploy/nginx-site.conf.template)."; exit 1; fi
  echo "PROXY=$PROXY" >> .env
fi
if [ -z "${WEB_PORT:-}" ]; then
  WEB_PORT=3016; while [ -n "$(port_owner $WEB_PORT)" ]; do WEB_PORT=$((WEB_PORT+1)); done
  echo "WEB_PORT=$WEB_PORT" >> .env
fi
COMPOSE="docker compose"; [ "$PROXY" = "caddy" ] && COMPOSE="docker compose --profile caddy"
echo "Reverse proxy: $PROXY · app on 127.0.0.1:$WEB_PORT"

echo "== 3/6 Firewall =="
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then ufw allow 80/tcp >/dev/null; ufw allow 443/tcp >/dev/null; echo "ufw: 80, 443 allowed (existing rules untouched)";
elif command -v ufw >/dev/null 2>&1; then echo "ufw is installed but inactive – not enabling it automatically on a server that already hosts other services."; else echo "ufw not installed – make sure only ports 22, 80, 443 are open."; fi

echo "== 4/6 Building and starting (first build takes a few minutes) =="
[ "$PROXY" = "nginx" ] && docker compose rm -sf caddy >/dev/null 2>&1 || true
$COMPOSE up -d --build
for i in $(seq 1 60); do docker compose exec -T web node -e "fetch('http://localhost:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" 2>/dev/null && break; sleep 3; done
docker compose exec -T web node -e "fetch('http://localhost:3000/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" || { echo "The web container did not become healthy. See: docker compose logs web"; exit 1; }
echo "web is up."

if [ "$PROXY" = "nginx" ]; then
  echo "== nginx site for $DOMAIN =="
  SITE=/etc/nginx/sites-available/bayit16
  sed -e "s/__DOMAIN__/$DOMAIN/g" -e "s/__WEB_PORT__/$WEB_PORT/g" deploy/nginx-site.conf.template > "$SITE.new"
  if [ -f "$SITE" ] && grep -q "ssl_certificate" "$SITE"; then
    echo "existing nginx site already has HTTPS – leaving it as is"; rm -f "$SITE.new"
  else
    mv "$SITE.new" "$SITE"
    ln -sf "$SITE" /etc/nginx/sites-enabled/bayit16
    if ! nginx -t 2>/dev/null; then rm -f /etc/nginx/sites-enabled/bayit16; nginx -t; echo "nginx config test failed – site removed, nothing reloaded"; exit 1; fi
    systemctl reload nginx
  fi
  # certbot may already be installed (for other sites) without its nginx plugin
  if ! command -v certbot >/dev/null 2>&1 || ! certbot plugins 2>/dev/null | grep -q '^\* nginx'; then
    case "$(readlink -f "$(command -v certbot 2>/dev/null || echo none)")" in
      /snap/*) echo "certbot comes from snap; its nginx plugin should be built in – run: snap refresh certbot";;
      *) apt-get update -y && apt-get install -y certbot python3-certbot-nginx;;
    esac
  fi
  certbot plugins 2>/dev/null | grep -q '^\* nginx' || { echo "certbot's nginx plugin is still missing. Output of 'certbot plugins':"; certbot plugins || true; exit 1; }
  certbot --nginx -d "$DOMAIN" --non-interactive --agree-tos --register-unsafely-without-email --redirect --keep-until-expiring \
    || { echo "Certificate request failed. Details: /var/log/letsencrypt/letsencrypt.log. Check that $DOMAIN resolves to this server and port 80 is open in the provider firewall."; exit 1; }
fi

echo "== 5/6 Data and first admin =="
if [ "$APP_MODE" = "demo" ]; then
  docker compose exec -T web node dist/src/cli.js seed-demo || echo "(demo data already present)"
  docker compose exec -T web node dist/src/cli.js demo-admin
else
  echo "Create the committee admin account (password at least 12 characters; typed text is visible – make sure nobody is watching):"
  docker compose exec web node dist/src/cli.js create-admin
fi

echo "== 6/6 Nightly backup at 02:30 =="
cat > /etc/cron.d/bayit16-backup <<CRON
30 2 * * * root cd $PROJECT_DIR && bash scripts/docker-backup.sh /var/backups/bayit16 >> /var/log/bayit16-backup.log 2>&1
CRON
chmod 644 /etc/cron.d/bayit16-backup
bash scripts/docker-backup.sh /var/backups/bayit16 >/dev/null && echo "first backup done in /var/backups/bayit16"

echo
echo "Done. Open https://$DOMAIN  (admin: https://$DOMAIN/admin/login)"
[ "$APP_MODE" = "demo" ] && echo "Demo mode: admin login a0533185626@gmail.com / 12345678 (change with DEMO_ADMIN_EMAIL / DEMO_ADMIN_PASSWORD in .env). Sign-in links appear at /admin/dev-mailbox."
echo "Useful: $COMPOSE ps | docker compose logs -f web | docker compose pull && docker compose up -d --build (after git pull)"
