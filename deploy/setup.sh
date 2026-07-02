#!/usr/bin/env bash
# ============================================================================
#  first-inning-ev — one-shot cloud/Linux installer
# ============================================================================
#  Turns any always-on Ubuntu/Debian box (Oracle Cloud Free VM, a $4 VPS, a
#  Raspberry Pi, etc.) into a 24/7 home for the Discord bot + the scheduled
#  model pipeline (watcher, nightly log, autoclose, autosettle).
#
#  What it does:
#    1. installs Node.js LTS (if missing)
#    2. installs npm deps (discord.js)
#    3. sets the box's clock to America/Chicago so cron times match your setup
#    4. installs + starts a systemd service for the bot (auto-restart, auto-boot)
#    5. installs the cron jobs that replicate your Windows Task Scheduler cadence
#
#  Run it from INSIDE the project folder, as a normal (sudo-capable) user:
#      cd ~/first-inning-ev
#      chmod +x deploy/setup.sh
#      ./deploy/setup.sh
#
#  Re-runnable (idempotent): fixing something and re-running is safe.
# ============================================================================
set -euo pipefail

# --- resolve paths / identity ------------------------------------------------
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUN_USER="${SUDO_USER:-$USER}"
TZONE="America/Chicago"                 # match the Central-time Windows tasks
SERVICE_NAME="first-inning-bot"

echo "==> Project dir : $APP_DIR"
echo "==> Run as user : $RUN_USER"
echo

# --- sanity: this must look like the repo -----------------------------------
if [[ ! -f "$APP_DIR/bot.mjs" || ! -f "$APP_DIR/package.json" ]]; then
  echo "!! $APP_DIR doesn't look like the first-inning-ev repo (no bot.mjs). Aborting." >&2
  exit 1
fi

# --- .env must exist (holds your Discord token + RapidOdds key) --------------
if [[ ! -f "$APP_DIR/.env" ]]; then
  echo "!! No .env found in $APP_DIR."
  echo "   Create it first (copy .env.example to .env and fill in the values):"
  echo "       cp .env.example .env && nano .env"
  exit 1
fi

# --- 1. Node.js --------------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  echo "==> Installing Node.js LTS via NodeSource…"
  curl -fsSL https://deb.nodesource.com/setup_lts.x | sudo -E bash -
  sudo apt-get install -y nodejs
else
  echo "==> Node already present: $(node --version)"
fi
NODE_BIN="$(command -v node)"
echo "    node = $NODE_BIN"

# --- 2. dependencies ---------------------------------------------------------
echo "==> Installing npm dependencies…"
( cd "$APP_DIR" && npm install --omit=dev --no-audit --no-fund )
mkdir -p "$APP_DIR/data"

# --- 3. timezone -------------------------------------------------------------
echo "==> Setting timezone to $TZONE (so cron fires at the same clock times)…"
sudo timedatectl set-timezone "$TZONE" || echo "   (couldn't set timezone automatically — set it manually if cron times look off)"

# --- 4. systemd service for the always-on bot --------------------------------
echo "==> Installing systemd service: $SERVICE_NAME"
sudo tee "/etc/systemd/system/${SERVICE_NAME}.service" >/dev/null <<UNIT
[Unit]
Description=first-inning-ev Discord bot (MLB 1st-inning EV)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
User=${RUN_USER}
WorkingDirectory=${APP_DIR}
ExecStart=${NODE_BIN} ${APP_DIR}/bot.mjs
Restart=always
RestartSec=5
StandardOutput=append:${APP_DIR}/data/bot.out.log
StandardError=append:${APP_DIR}/data/bot.err.log

[Install]
WantedBy=multi-user.target
UNIT

sudo systemctl daemon-reload
sudo systemctl enable "$SERVICE_NAME"
sudo systemctl restart "$SERVICE_NAME"

# --- 5. cron jobs replicating the Windows Task Scheduler cadence -------------
# Times are LOCAL to the box (we set it to America/Chicago above).
echo "==> Installing cron jobs for $RUN_USER…"
CRON_TAG="# first-inning-ev (managed by deploy/setup.sh)"
CRON_BODY="$(cat <<CRON
$CRON_TAG
# Lineup watcher — single pass across the release window (11:00–19:30 CT)
0 11 * * *  cd ${APP_DIR} && ${NODE_BIN} watch.mjs --once >> data/cron.watch.log 2>&1
0 13 * * *  cd ${APP_DIR} && ${NODE_BIN} watch.mjs --once >> data/cron.watch.log 2>&1
30 15 * * * cd ${APP_DIR} && ${NODE_BIN} watch.mjs --once >> data/cron.watch.log 2>&1
30 16 * * * cd ${APP_DIR} && ${NODE_BIN} watch.mjs --once >> data/cron.watch.log 2>&1
0 18 * * *  cd ${APP_DIR} && ${NODE_BIN} watch.mjs --once >> data/cron.watch.log 2>&1
30 19 * * * cd ${APP_DIR} && ${NODE_BIN} watch.mjs --once >> data/cron.watch.log 2>&1
# Model log snapshot — 12:00 / 16:00 / 20:00 CT
0 12,16,20 * * * cd ${APP_DIR} && ${NODE_BIN} index.mjs >> data/cron.log.log 2>&1
# Autoclose (snapshot closing lines, reuses odds cache) — 12:05 / 16:05 / 20:05 CT
5 12,16,20 * * * cd ${APP_DIR} && ${NODE_BIN} backtest.mjs autoclose >> data/cron.autoclose.log 2>&1
# Autosettle (pull real 1st-inning results) — 23:50 CT
50 23 * * * cd ${APP_DIR} && ${NODE_BIN} backtest.mjs autosettle >> data/cron.autosettle.log 2>&1
CRON
)"

# Replace any previous block we installed, keep everything else the user has.
EXISTING="$(crontab -u "$RUN_USER" -l 2>/dev/null | sed "/$CRON_TAG/,\$d" || true)"
printf '%s\n%s\n' "$EXISTING" "$CRON_BODY" | sed '/^$/N;/^\n$/D' | crontab -u "$RUN_USER" -

echo
echo "============================================================"
echo " Done. Status:"
echo "   Bot service : sudo systemctl status $SERVICE_NAME"
echo "   Bot logs    : tail -f $APP_DIR/data/bot.out.log"
echo "   Cron jobs   : crontab -l"
echo "============================================================"
systemctl --no-pager --full status "$SERVICE_NAME" | head -n 12 || true
