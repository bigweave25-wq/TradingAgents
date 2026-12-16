#!/usr/bin/env bash
# The out-by watchdog: at 15:50 ET (12:50 ET on a 1 PM early-close day; the 12:50 start does nothing on other
# days) it looks at IBKR on its own client id and warns in Telegram about any bridge ticket still open. With "watchdog": {"flatten": true} (the default) it also gets it closed.
# Started by systemd (ibkr-bridge-watchdog.timer). It does not depend on the bridge being alive.
set -euo pipefail
cd "$(dirname "$0")/.."            # desk/broker
source ../../.venv/bin/activate     # the virtualenv made in CLOUD.md
exec python -m ibkr_bridge watchdog --send
