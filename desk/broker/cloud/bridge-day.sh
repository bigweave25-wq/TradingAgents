#!/usr/bin/env bash
# One trading day on the server: fetch the desk's ledger from GitHub once the morning scan has uploaded it,
# then run the bridge until everything is flat. Started by systemd (ibkr-bridge.timer) each weekday morning.
# If there is no morning ledger (exit 4), no new tickets go out, but trades left open from earlier days are
# still closed: `run --manage-only` (it exits 4 at once when there are none).
set -euo pipefail
cd "$(dirname "$0")/.."            # desk/broker
source ../../.venv/bin/activate     # the virtualenv made in CLOUD.md
pulled=0
python -m ibkr_bridge pull --wait-until 09:25 || pulled=$?
if [ "$pulled" -eq 4 ]; then
  exec python -m ibkr_bridge run --send --manage-only
fi
if [ "$pulled" -ne 0 ]; then
  exit "$pulled"
fi
exec python -m ibkr_bridge run --send --repull
