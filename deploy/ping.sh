#!/usr/bin/env bash
# Tells Healthchecks.io that something worked:
#   deploy/ping.sh HEARTBEAT_PING_URL
#   deploy/ping.sh BACKUP_PING_URL
#
# It takes the name of the URL and reads the URL itself from .env.cron. Whoever
# knows a ping URL can fake a ping, so it is never printed, and curl gets it
# over stdin instead of as an argument, which every user could see in "ps".

# If it was started with "bash -x", bash would print the URL.
set +x
set -euo pipefail

name=${1:-}
url=''
while IFS='=' read -r key value; do
  if [ "$key" = "$name" ]; then url=$value; fi
done <"$(dirname "$(realpath "$0")")/.env.cron"

if [[ ! $url =~ ^https://[A-Za-z0-9./_-]+$ ]]; then
  echo "$name is not set in deploy/.env.cron, or is not a valid URL." >&2
  exit 1
fi

# --disable must be first. It ignores a .curlrc. Errors are hidden, because
# they could show the host.
code=0
printf 'url = "%s"\n' "$url" |
  curl --disable --silent --fail --max-time 10 --retry 2 --output /dev/null \
    --config - 2>/dev/null || code=$?
if [ "$code" != 0 ]; then
  echo "The ping for $name failed (curl error $code)." >&2
  exit 1
fi
