#!/usr/bin/env bash
# One trading day on the server: fetch the desk's ledger from GitHub once the morning scan has uploaded it,
# then run the bridge until everything is flat. Started by systemd (ibkr-bridge.timer) each weekday morning.
set -euo pipefail
cd "$(dirname "$0")/.."            # desk/broker
source ../../.venv/bin/activate     # the virtualenv made in CLOUD.md
python -m ibkr_bridge pull --wait-until 09:25
exec python -m ibkr_bridge run --send --repull
