#!/usr/bin/env bash
# Runs every minute from /etc/cron.d/vitals. If everything works, it pings
# Healthchecks.io, which sends an email when the pings stop. It prints only
# problems:
#   sudo journalctl -t vitals-heartbeat
source "$(dirname "$(realpath "$0")")/common.sh"
need_root

# If the last one still runs, skip this one.
exec 8>/run/lock/vitals-heartbeat.lock
flock --nonblock 8 || stop 'No ping: the last heartbeat is still running.'

# Something like "systemctl restart nftables" deletes our rules too.
if ! nft list table inet vitals >/dev/null 2>&1; then
  nft --file /etc/vitals/firewall.nft ||
    stop 'No ping: the firewall was missing, and could NOT be loaded.'
  stop 'No ping: the firewall was missing. It is loaded again.'
fi

# There is no column for the time of saving, but that is at most a minute after
# the start. scheduled_at limits the search to the newest partitions.
export -f compose sql
export deploy
answer=$(timeout 20 bash -c 'sql "$1"' _ "
  SELECT
    EXISTS (SELECT 1 FROM check_results
      WHERE started_at > now() - interval '3 minutes'
        AND scheduled_at > now() - interval '1 hour'),
    EXISTS (SELECT 1 FROM notifications
      WHERE sent_at IS NULL AND failed_at IS NULL
        AND created_at < now() - interval '10 minutes')" 2>/dev/null) ||
  stop 'No ping: the database does not answer.'

case $answer in
  't|f') ;;
  'f|'*) stop 'No ping: no check was saved in the last 3 minutes.' ;;
  't|t') stop 'No ping: a Telegram message has waited for more than 10 minutes.' ;;
  *) stop 'No ping: the database gave an unexpected answer.' ;;
esac

api_answers() {
  local address
  # Only the first update that brings the API: until that has built it, there is
  # no container at all, and the update holds this lock.
  if [ -z "$(compose ps --all --quiet api || echo unknown)" ] &&
    ! flock --nonblock /run/lock/vitals.lock true; then
    return 0
  fi
  address=$(api_address) || return 1
  # An update replaces the container, so try for some seconds. /health also asks
  # Postgres.
  curl --disable --silent --fail --noproxy '*' --max-time 5 \
    --retry 3 --retry-delay 2 --retry-connrefused --output /dev/null \
    "http://$address/health"
}
export -f api_address api_answers
timeout 30 bash -c api_answers 2>/dev/null ||
  stop 'No ping: the API does not answer.'

"$deploy/ping.sh" HEARTBEAT_PING_URL
