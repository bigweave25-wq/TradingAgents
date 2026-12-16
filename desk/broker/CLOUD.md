# Running the bridge on a cloud server (no PC needed)

Until your MacBook arrives, or for good, a small Linux server can run IB Gateway and the bridge every
trading day on its own. You watch from your phone: Telegram for the bridge's messages and commands, IBKR
Mobile for positions.

```text
GitHub Actions (the desk, as today)          the server (new)                          IBKR
scan, Risk Desk, Ivan, Telegram alerts  -->  pull today's ledger  --> bridge  -->  IB Gateway (Docker)  -->  paper account
uploads an encrypted ledger backup           systemd timer, heartbeat, /stop from your phone
```

The desk keeps running on GitHub exactly as now, and stays the only thing that sends alerts. The server only
trades: each weekday at 8:20 AM ET it downloads that morning's encrypted ledger backup, which the desk already
uploads after its morning scan. Then it places the tickets and runs until everything is flat.

## What it costs

A server with 2 vCPUs and 4 GB of memory, Ubuntu 24.04, in a US East region (New York or Virginia: IBKR's
servers are near New York). DigitalOcean, Vultr, Hetzner and AWS Lightsail all sell one for roughly $10 to
$25 a month. Check current prices. IB Gateway is Java and needs about 1 to 2 GB of memory.

## One-time setup (about 45 minutes)

You type these on the server over SSH. On a phone, Termius or Blink work as SSH apps; a laptop is easier.

**1. Make the server.** Create an Ubuntu 24.04 server with your SSH key (no password login). Then, as root:

```bash
adduser --disabled-password --gecos "" trader && usermod -aG sudo trader
rsync -a ~/.ssh /home/trader/ && chown -R trader:trader /home/trader/.ssh
ufw allow OpenSSH && ufw --force enable          # only SSH is reachable from the internet
apt-get update && apt-get install -y git python3-venv openssl curl unattended-upgrades
curl -fsSL https://get.docker.com | sh && usermod -aG docker trader
echo "trader ALL=(root) NOPASSWD: /usr/bin/systemctl start ibkr-bridge.service" > /etc/sudoers.d/trader-bridge
```

Docker's published ports skip ufw, which is why `docker-compose.yml` binds every port to 127.0.0.1 only.
Don't change that.

**2. Get the code and Python packages.** Log in again as `trader`:

```bash
git clone https://github.com/bigweave25-wq/tradingagents.git ~/TradingAgents
cd ~/TradingAgents
python3 -m venv .venv && . .venv/bin/activate
pip install -r desk/broker/requirements.txt
cp desk/broker/settings.example.json desk/broker/settings.json
```

In `desk/broker/settings.json`, set `"port": 4002` (IB Gateway paper; 4001 is live).

**3. Start IB Gateway.** Use your IBKR **paper** username: paper accounts have their own, shown in Client
Portal under Settings, Paper Trading Account.

```bash
cd ~/TradingAgents/desk/broker/cloud
cp .env.example .env && nano .env                 # TWS_USERID=your paper username
printf '%s' 'your-paper-password' > tws_password.txt && chmod 600 tws_password.txt .env
docker compose up -d
docker compose logs -f ib-gateway                 # wait for the login to finish, then Ctrl-C
```

**4. Give the bridge its keys.** Put these in `~/TradingAgents/.env` and run `chmod 600 ~/TradingAgents/.env`.

| Name                        | What it is                                                                                                                                                                                                 |
| --------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GITHUB_REPOSITORY`         | `bigweave25-wq/tradingagents`                                                                                                                                                                              |
| `GITHUB_TOKEN`              | A fine-grained token: github.com > Settings > Developer settings > Fine-grained tokens. Repository access: only this repository. Permissions: Actions, Read-only. Nothing else. Set an expiry and renew it |
| `LEDGER_BACKUP_PASSPHRASE`  | The same phrase as the repository secret of that name (the desk encrypts its backup with it)                                                                                                               |
| `TELEGRAM_CHAT_ID`          | The same chat id the desk uses                                                                                                                                                                             |
| `BRIDGE_TELEGRAM_BOT_TOKEN` | A **new** bot from @BotFather, just for the bridge. Open it in Telegram and send it any message once. It sends the bridge's notices and takes your commands                                                |

Use a new bot because the desk's taps job already reads the desk bot's messages, and Telegram gives each
bot's messages to one reader only.

**5. Test it by hand** (the first two send nothing):

```bash
cd ~/TradingAgents/desk/broker && . ../../.venv/bin/activate
python -m ibkr_bridge check            # should show your DU... paper account and its cash
python -m ibkr_bridge pull             # after the morning scan: "ledger from ..."
python -m ibkr_bridge tickets          # today's tickets and what would be sent
```

**6. Make it run itself every weekday.**

```bash
cd ~/TradingAgents/desk/broker/cloud
sudo cp ibkr-bridge.service ibkr-bridge.timer ibkr-bridge-watchdog.service ibkr-bridge-watchdog.timer /etc/systemd/system/
sudo systemctl daemon-reload && sudo systemctl enable --now ibkr-bridge.timer ibkr-bridge-watchdog.timer
systemctl list-timers 'ibkr-bridge*'              # next start 8:20 AM ET; watchdog 3:50 PM ET
( crontab -l 2>/dev/null; echo "*/15 * * * 1-5 $HOME/TradingAgents/desk/broker/cloud/heartbeat.sh" ) | crontab -
```

The watchdog is a second, separate check. At 3:50 PM ET, five minutes after the out-by time, it looks at
IBKR itself (it does not ask the bridge). If any of the bridge's trades is still open, it warns you in
Telegram and closes it: through the bridge if the bridge is still running, or on its own if the bridge
has died. To only warn and never close, set `"watchdog": {"flatten": false}` in `settings.json`. If the
desk's out-by time changes, change the time in `ibkr-bridge-watchdog.timer` too.

To start it right now instead of waiting: `sudo systemctl start ibkr-bridge.service`, then follow the log
with `journalctl -u ibkr-bridge -f`.

## Every day after that

Nothing to do. At 8:20 AM ET the bridge waits for the morning scan's ledger (until 9:25), sends the day's
tickets, and runs until flat. In the bridge's Telegram chat you get:

- "bridge started": how many tickets, which account;
- each order, fill, cancel and close;
- "done for today, flat", with the day's scorecard;
- a WARNING a few minutes after the out-by time if anything is still open;
- a WARNING from the heartbeat if the bridge or IB Gateway stops between 9:35 AM and 4:05 PM ET;
- a WATCHDOG message at 3:50 PM ET only if something was left open, and what it did about it.

Commands you can send to the bridge bot from your phone:

| Command    | Does                                                                                                |
| ---------- | --------------------------------------------------------------------------------------------------- |
| `/status`  | positions, kill switch, today's tickets and how each stands                                         |
| `/stop`    | kill switch on: unfilled entries are cancelled, nothing new is sent; stops and targets stay at IBKR |
| `/resume`  | kill switch off                                                                                     |
| `/flatten` | cancel everything the bridge sent today, close its shares at market, and turn the kill switch on    |

On the server itself, `python -m ibkr_bridge flatten --send` does the same as `/flatten`. While the bridge
is running it asks the bridge to do it (within a minute), because IBKR lets only the program that placed an
order cancel it. `check` works at any time, even while the bridge runs.

The desk's own kill switch (`npm run desk -- kill`, or the Telegram button) and the desk's drawdown halt
also stop the bridge, from the next morning's ledger. A tap during the day reaches the server only through
`/stop`.

If the morning scan fails or is late past 9:25, the bridge sends no new trades that day and tells you why.
A trade left open from an earlier day is still closed after the open that day, and the message names it. Only a
ledger from the main branch with a scan started after 7:30 AM ET that day counts, so a scan GitHub fires in
the night is never traded. If the bridge restarts later in the day and GitHub is down, it keeps using the
morning ledger it already has.

If the bridge crashes, systemd starts it again after a minute (at most 5 times in 30 minutes). A restart never
sends a ticket twice: each ticket is written down before it is sent, and IBKR is asked for the ticket's
orders and fills before any send. At startup the bridge compares IBKR with its own records. If they
disagree, it sends no new tickets that day, keeps managing what it already sent, and tells you in Telegram.

## Updating, and the weekly login

- New code: `cd ~/TradingAgents && git pull` (the bridge picks it up the next morning). To update IB Gateway:
  `cd desk/broker/cloud && docker compose pull && docker compose up -d`, outside market hours.
- IBC restarts IB Gateway each night at 11:45 PM ET without a new login. Paper accounts log back in on
  their own. A **live** account needs a full login with IBKR Mobile's 2FA about once a week: approve the
  push on your phone when it comes, usually Sunday.
- To see the gateway's screen (rarely needed): set `VNC_SERVER_PASSWORD` in `cloud/.env`, run
  `docker compose up -d`, then on your computer `ssh -L 5900:localhost:5900 trader@your-server` and connect a VNC
  viewer to `localhost:5900`.

## Going live later

Do the [staged plan in README.md](README.md#going-live-a-cash-account-in-stages): ten clean paper sessions
and ten real paper trades first. Then set `TRADING_MODE=live` and your live username in `cloud/.env`, put your live password in
`tws_password.txt`, set `"port": 4001` and the live switches in `settings.json`, and add
`IBKR_LIVE_CONFIRM=I accept real-money risk` to `~/TradingAgents/.env`.

## When the MacBook arrives

Either keep the server (simplest: nothing to keep awake), or run the same `docker compose up -d` on the Mac
with Docker Desktop, or just use TWS there as in [README.md](README.md). Run the bridge in one place only.
A lock file stops a second bridge on the same computer, and each ticket is checked against IBKR before it is
sent, but two computers each running the bridge on one account is still a bad idea.
