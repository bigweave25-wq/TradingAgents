#!/usr/bin/env bash
# The desk's clock. GitHub's own schedule often starts the desk hours late, so this server starts each
# timed run on the minute instead: it asks GitHub to run desk.yml on main ("workflow_dispatch") with the
# command and the slot it stands for. The desk logs how late the run is, and a second start for the same
# slot (GitHub's schedule, kept as a backup) does nothing. Run by the desk-clock-*.timer units (CLOUD.md).
#
#   desk-clock.sh scan|intraday|review|futures|crypto|check|weekly|lab
#
# "check" starts desk.yml's "telegram check" (the overnight and weekend tap check).
#
# Reads from the repository's .env: GITHUB_TOKEN_DISPATCH (a fine-grained token, this repository only,
# Actions: read and write), GITHUB_REPOSITORY, and for the warning if it fails, BRIDGE_TELEGRAM_BOT_TOKEN
# (or TELEGRAM_BOT_TOKEN) and TELEGRAM_CHAT_ID. Tokens go to curl on its standard input, never on the
# command line, and are never printed.
set -uo pipefail

command="${1:-}"
case "$command" in
  scan | intraday | review | futures | crypto | weekly | lab) ;;
  check) command="telegram check" ;;
  *)
    echo "usage: desk-clock.sh scan|intraday|review|futures|crypto|check|weekly|lab" >&2
    exit 2
    ;;
esac

repo="$(cd "$(dirname "$0")/../../.." && pwd)"
env_file="${DESK_CLOCK_ENV_FILE:-$repo/.env}"
set -a
# shellcheck disable=SC1090
[ -f "$env_file" ] && . "$env_file"
set +a

# The slot is this minute, in UTC: the timers fire on the same UTC minutes as desk.yml's schedule.
slot="$(date -u +%Y-%m-%dT%H:%M:00Z)"
wait_base="${DESK_CLOCK_WAIT:-5}"
api="${DESK_CLOCK_API:-https://api.github.com}"

warn() {
  local text="[Desk clock] $1"
  echo "$text" >&2
  local bot="${BRIDGE_TELEGRAM_BOT_TOKEN:-${TELEGRAM_BOT_TOKEN:-}}"
  if [ -z "$bot" ] || [ -z "${TELEGRAM_CHAT_ID:-}" ]; then
    echo "No bot token or chat id in .env, so no Telegram warning." >&2
    return 0
  fi
  printf 'url = "https://api.telegram.org/bot%s/sendMessage"\n' "$bot" |
    curl -K - -sS -m 20 --retry 2 -o /dev/null \
      --data-urlencode "chat_id=${TELEGRAM_CHAT_ID}" --data-urlencode "text=${text}" ||
    echo "The Telegram warning did not go through either." >&2
}

if [ -z "${GITHUB_TOKEN_DISPATCH:-}" ] || [ -z "${GITHUB_REPOSITORY:-}" ]; then
  warn "The $command run for $slot did not start: GITHUB_TOKEN_DISPATCH or GITHUB_REPOSITORY is missing from the server's .env. GitHub's own schedule is the backup, but it often runs late."
  exit 1
fi

body="{\"ref\":\"main\",\"inputs\":{\"command\":\"$command\",\"slot\":\"$slot\"}}"
out="$(mktemp)"
trap 'rm -f "$out"' EXIT
status=""
for attempt in 1 2 3 4; do
  # One try and up to three retries. The token goes in curl's config on its standard input.
  status="$(
    printf 'header = "Authorization: Bearer %s"\n' "$GITHUB_TOKEN_DISPATCH" |
      curl -K - -sS -m 30 -o "$out" -w '%{http_code}' -X POST \
        -H "Accept: application/vnd.github+json" -H "X-GitHub-Api-Version: 2022-11-28" \
        "$api/repos/$GITHUB_REPOSITORY/actions/workflows/desk.yml/dispatches" -d "$body"
  )" || status="${status:-000}"
  case "$status" in
    200 | 201 | 204)
      echo "Started $command for the $slot slot (GitHub said $status, try $attempt)."
      exit 0
      ;;
    401 | 403 | 404 | 422)
      # A wrong or expired token, a token without Actions write, or a bad input: another try won't help.
      break
      ;;
  esac
  [ "$attempt" -lt 4 ] && sleep $((wait_base * 3 ** (attempt - 1)))
done

case "$status" in
  401) why="GitHub said 401: the dispatch token is wrong or expired" ;;
  403) why="GitHub said 403: the dispatch token can't start workflows (it needs Actions: read and write on this repository)" ;;
  404) why="GitHub said 404: the repository name is wrong, or the token can't see it" ;;
  422) why="GitHub said 422: it did not accept the run (is desk.yml on main?)" ;;
  000) why="GitHub could not be reached" ;;
  *) why="GitHub said $status" ;;
esac
warn "The $command run for $slot did not start. $why. GitHub's own schedule is the backup, but it often runs late."
exit 1
