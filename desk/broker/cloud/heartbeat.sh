#!/usr/bin/env bash
# Sends a Telegram warning if the bridge is not running during market hours on a weekday. Run by cron every
# 15 minutes (see CLOUD.md). Reads BRIDGE_TELEGRAM_BOT_TOKEN (or TELEGRAM_BOT_TOKEN) and TELEGRAM_CHAT_ID
# from the repository's .env.
set -uo pipefail
repo="$(cd "$(dirname "$0")/../../.." && pwd)"
set -a; [ -f "$repo/.env" ] && . "$repo/.env"; set +a
token="${BRIDGE_TELEGRAM_BOT_TOKEN:-${TELEGRAM_BOT_TOKEN:-}}"
[ -z "$token" ] || [ -z "${TELEGRAM_CHAT_ID:-}" ] && exit 0
now=$(TZ=America/New_York date +%H%M); dow=$(TZ=America/New_York date +%u)
[ "$dow" -gt 5 ] && exit 0
[ "$now" -lt 0935 ] || [ "$now" -gt 1530 ] && exit 0
msg=""
systemctl is-active --quiet ibkr-bridge.service || msg="the bridge is not running"
docker ps --filter name=ib-gateway --filter health=unhealthy -q | grep -q . && msg="IB Gateway is unhealthy"
docker ps --filter name=ib-gateway -q | grep -q . || msg="IB Gateway is not running"
# A day with no tickets ends early and stops the bridge on purpose: only warn when today's ledger has tickets.
if [ -n "$msg" ] && [ "$msg" = "the bridge is not running" ]; then
  journalctl -u ibkr-bridge.service --since today | grep -q "Done for today\|No tickets\|PULL FAILED" && exit 0
fi
[ -z "$msg" ] && exit 0
curl -s -o /dev/null "https://api.telegram.org/bot${token}/sendMessage" \
  --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" --data-urlencode "text=[IBKR bridge server] WARNING: ${msg}. Stops and targets stay at IBKR; check IBKR Mobile."
