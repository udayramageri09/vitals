#!/usr/bin/env bash
# Creates the files with the secrets of this server. Run it once, as root:
#   sudo deploy/make-env.sh
#
#   deploy/.env       for Compose: the database password and the bot token
#   deploy/.env.cron  for the cron jobs only: the ping URLs
#
# It never prints a secret. Secrets also never become the argument of a
# command, because every user of the server can see those in "ps". Only read
# and printf handle them, and both are part of bash itself.

# If it was started with "bash -x", bash would print every value.
set +x
set -euo pipefail
umask 077

# Another folder is for tests.
if [ $# -gt 0 ]; then
  folder=$1
elif [ "$(id -u)" = 0 ]; then
  folder=$(dirname "$(realpath "$0")")
else
  echo 'Run this with sudo, so that only root can read the files.' >&2
  exit 1
fi

env_file=$folder/.env
cron_file=$folder/.env.cron
for file in "$env_file" "$cron_file"; do
  if [ -e "$file" ]; then
    echo "$file already exists, so nothing was changed." >&2
    echo 'Postgres keeps its first password: a new one here would lock Vitals out.' >&2
    exit 1
  fi
done

# ask <variable> <question> <pattern>: reads a value without showing it.
ask() {
  local answer
  while true; do
    if ! IFS= read -rsp "$2 (Enter to leave it empty): " answer; then
      echo >&2
      echo 'Stopped. Nothing was saved.' >&2
      exit 1
    fi
    echo >&2
    if [[ -z $answer || $answer =~ $3 ]]; then break; fi
    echo 'That does not have the right format. Try again.' >&2
  done
  printf -v "$1" '%s' "$answer"
}

echo 'What you type or paste is not shown.'
url='^https://[A-Za-z0-9./_-]+$'
ask bot_token 'Token of the production bot' '^[0-9]+:[A-Za-z0-9_-]{30,}$'
ask heartbeat_url 'Healthchecks.io ping URL of the heartbeat' "$url"
ask backup_url 'Healthchecks.io ping URL of the backup' "$url"

# Only 0-9 and a-f, so it needs no escaping in the database URL.
password=$(od -An -v -N24 -tx1 /dev/urandom | tr -d ' \n')
if [ ${#password} != 48 ]; then
  echo 'Could not make a password. Nothing was saved.' >&2
  exit 1
fi

# With noclobber, bash refuses to write to a file that exists.
set -o noclobber
printf 'POSTGRES_PASSWORD=%s\nTELEGRAM_BOT_TOKEN=%s\n' \
  "$password" "$bot_token" >"$env_file"
printf 'HEARTBEAT_PING_URL=%s\nBACKUP_PING_URL=%s\n' \
  "$heartbeat_url" "$backup_url" >"$cron_file"

state() { if [ -n "$1" ]; then echo set; else echo EMPTY; fi; }
echo "Saved $env_file and $cron_file."
echo '  database password: set'
echo "  bot token: $(state "$bot_token")"
echo "  heartbeat ping URL: $(state "$heartbeat_url")"
echo "  backup ping URL: $(state "$backup_url")"
