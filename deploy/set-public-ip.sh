#!/usr/bin/env bash
# Tells Vitals the public IPv4 address of this server, so that no check can
# connect to it. A VM behind NAT, as at Azure, can't find it out by itself:
#   sudo deploy/set-public-ip.sh
#
# It is saved in two places, which are not in git and only root can read:
#   deploy/.env                      for the guard of the worker
#   /etc/vitals/own-addresses.nft    for the firewall
# Run it again if the address changes.
#
# It never prints the address, and no command gets it as an argument.

# If it was started with "bash -x", bash would print it.
set +x
source "$(dirname "$(realpath "$0")")/common.sh"
umask 077

# Another folder is for tests. Then nothing is loaded or restarted.
folder=${1:-}
if [ -z "$folder" ]; then
  need_root
  take_lock
  if ! grep -q 'set own4 {' "$firewall" 2>/dev/null; then
    stop 'The installed firewall is too old. Run deploy/install-firewall.sh first.'
  fi
else
  own_file=$folder/own-addresses.nft
fi
env_file=${folder:-$deploy}/.env
if [ ! -f "$env_file" ]; then
  stop "$env_file is missing. Run deploy/make-env.sh first."
fi

echo 'What you type or paste is not shown. Press Ctrl+C to stop without a change.'
while true; do
  IFS= read -rsp 'Public IPv4 address of this server: ' address || {
    echo >&2
    stop 'Stopped. Nothing was changed.'
  }
  echo >&2
  problem=$(own_address_problem "$address")
  if [ -z "$problem" ]; then break; fi
  echo "That $problem. Try again." >&2
done
if [ -z "$folder" ]; then
  { cat "$firewall" && own_rule "$address"; } | nft --check --file - 2>/dev/null ||
    stop 'The firewall refuses this address. Nothing was changed.'
fi

# Until everything works, the old files stay next to the new ones, and any other
# end of this script puts them back.
old_env=''
old_own=''
finish() {
  local status=$?
  trap '' INT TERM HUP
  set +e
  rm -f "$new_file"
  if [ -z "$old_env" ]; then
    if [ -n "$old_own" ]; then rm -f "$old_own"; fi
  else
    mv "$old_env" "$env_file"
    if [ -n "$old_own" ]; then mv "$old_own" "$own_file"; else rm -f "$own_file"; fi
    if [ -z "$folder" ]; then
      load_firewall
      compose up --detach --no-build --no-deps worker >/dev/null 2>&1
    fi
    echo 'The old settings are back.' >&2
  fi
  exit "$status"
}
trap finish EXIT
trap 'exit 1' INT TERM HUP

if [ -e "$own_file" ]; then
  copy=$(mktemp "$own_file.XXXXXX")
  cat "$own_file" >"$copy"
  old_own=$copy
fi
copy=$(mktemp "$env_file.XXXXXX")
cat "$env_file" >"$copy"
old_env=$copy

new_file=$(mktemp "$own_file.XXXXXX")
own_rule "$address" >"$new_file"
sync "$new_file"
mv "$new_file" "$own_file"
replace_in_env "$env_file" "OWN_ADDRESSES=$address"

if [ -z "$folder" ]; then
  load_firewall
  own_address_loaded "$address" || stop 'The firewall did not take the address.'
  if [ -n "$(compose ps --all --quiet worker)" ]; then
    echo 'Restarting the worker ...'
    compose up --detach --no-build --no-deps worker >/dev/null 2>&1 ||
      stop 'The worker could not be started.'
    # A worker that ends at its start is started again and again by Docker.
    state() {
      docker inspect --format '{{.State.Status}} {{.RestartCount}}' \
        "$(compose ps --all --quiet worker)"
    }
    before=$(state)
    for _ in $(seq 10); do
      sleep 1
      if [[ $before != running* || $(state) != "$before" ]]; then
        stop 'The worker does not start. Its log: sudo docker compose -f deploy/compose.yml logs --tail 50 worker'
      fi
    done
  fi
fi

rm -f "$old_env" ${old_own:+"$old_own"}
old_env=''
echo 'Saved. No check can connect to this server now.'
if [ -z "$folder" ]; then echo 'Test it with: sudo deploy/check-firewall.sh'; fi
