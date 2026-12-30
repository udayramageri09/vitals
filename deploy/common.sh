# Shared by the scripts in this folder, which load it with "source".
# shellcheck shell=bash
set -euo pipefail

deploy=$(dirname "$(realpath "${BASH_SOURCE[0]}")")
backups=/var/backups/vitals

stop() {
  echo "$1" >&2
  exit 1
}

need_root() {
  if [ "$(id -u)" != 0 ]; then stop 'Run this with sudo.'; fi
}

compose() { docker compose -f "$deploy/compose.yml" "$@"; }

# sql <query>: asks the live database.
sql() {
  compose exec -T postgres \
    psql -U vitals -d vitals -XqAt -v ON_ERROR_STOP=1 -c "$1" </dev/null
}

# api_address: the private address of the running API. No port is published, but
# the server itself can reach its own containers.
api_address() {
  local container address
  container=$(compose ps --quiet api) && [ -n "$container" ] || return 1
  address=$(docker inspect --format \
    '{{(index .NetworkSettings.Networks "vitals-prod_data").IPAddress}}' \
    "$container") && [ -n "$address" ] || return 1
  echo "$address:3001"
}

# need_space <folder> <MB>: a full disk would also stop Postgres.
need_space() {
  local free
  free=$(df --output=avail -BM "$1" | tail -n 1 | tr -dc 0-9)
  if [ "$free" -lt "$2" ]; then
    stop "Only $free MB are free for $1, and this needs $2 MB."
  fi
}

# Only one backup or update runs at a time; the other one waits. An update
# holds the lock for the backup that it makes itself.
take_lock() {
  if [ "${VITALS_LOCKED:-}" = yes ]; then return; fi
  exec 9>/run/lock/vitals.lock
  if ! flock --nonblock 9; then
    echo 'A backup or an update is running. Waiting for it ...'
    flock --timeout 1800 9 || stop 'It still runs after 30 minutes, so this stopped.'
  fi
  export VITALS_LOCKED=yes
}
