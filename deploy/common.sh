# Shared by the scripts in this folder, which load it with "source".
# shellcheck shell=bash
set -euo pipefail

deploy=$(dirname "$(realpath "${BASH_SOURCE[0]}")")
backups=/var/backups/vitals
firewall=/etc/vitals/firewall.nft
# Holds the server's own public IP, and is not in git.
own_file=/etc/vitals/own-addresses.nft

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

# replace_in_env <file> <NAME=value> ...: sets these lines and keeps all others.
# A new file takes the place of the old one, so .env is never half written. Only
# read and printf see the values. The caller deletes $new_file if it stops here.
new_file=''
replace_in_env() {
  local file=$1 line setting
  shift
  new_file=$(mktemp "$file.XXXXXX")
  while IFS= read -r line || [ -n "$line" ]; do
    for setting in "$@"; do
      if [ "${line%%=*}" = "${setting%%=*}" ]; then continue 2; fi
    done
    printf '%s\n' "$line"
  done <"$file" >"$new_file"
  printf '%s\n' "$@" >>"$new_file"
  sync "$new_file"
  mv "$new_file" "$file"
}

# None of the functions below may print the server's own public IP, or give it to
# a command as an argument, because every user can see those in "ps".

# read_own_address <.env>: puts OWN_ADDRESSES into $own_address, or nothing.
read_own_address() {
  local key value
  own_address=''
  if [ ! -f "$1" ]; then return; fi
  while IFS='=' read -r key value || [ -n "$key" ]; do
    if [ "$key" = OWN_ADDRESSES ]; then own_address=$value; fi
  done <"$1"
}

ipv4='(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})\.(0|[1-9][0-9]{0,2})'

# ipv4_number <address>: puts it into $number, or fails if it is not an IPv4.
ipv4_number() {
  local part
  number=0
  if [[ ! $1 =~ ^$ipv4$ ]]; then return 1; fi
  for part in "${BASH_REMATCH[@]:1}"; do
    if [ "$part" -gt 255 ]; then return 1; fi
    number=$((number * 256 + part))
  done
}

# own_address_problem <address>: says what is wrong with it, or prints nothing.
own_address_problem() {
  local address=$1 own range
  if ! ipv4_number "$address"; then
    echo 'is not one IPv4 address'
    return
  fi
  own=$number
  # The worker needs these. A test compares them with compose.yml.
  for range in 1.1.1.1 8.8.8.8; do
    if [ "$address" = "$range" ]; then
      echo 'is a DNS server that Vitals uses'
      return
    fi
  done
  while read -r range; do
    ipv4_number "${range%/*}"
    if [ $((own >> (32 - ${range#*/}))) = $((number >> (32 - ${range#*/}))) ]; then
      echo 'is not a public address'
      return
    fi
  done < <(sed -n '/set blocked4 {/,/^  }/p' "$deploy/firewall.nft" | grep -oE '[0-9.]+/[0-9]+')
}

# own_rule <address>: the line that puts it into the firewall.
own_rule() { printf 'add element inet vitals own4 { %s }\n' "$1"; }

# own_address_loaded <address>: whether the running firewall has it.
own_address_loaded() {
  local rules
  rules=$(nft list set inet vitals own4 2>/dev/null) || return 1
  [[ $rules =~ [^0-9.]${1//./\\.}[^0-9.] ]]
}

# load_firewall [file]: replaces the running rules. nft applies all of its input
# at once or nothing, so there is no moment without rules. If only the own
# address can't be loaded, all other rules still are.
load_firewall() {
  local rules=${1:-$firewall}
  if [ -e "$own_file" ]; then
    # Its error would show the address.
    if cat "$rules" "$own_file" | nft --file - 2>/dev/null; then return; fi
    nft --file "$rules" || return 1
    echo "The server's own public address could NOT be loaded. All other rules are." >&2
    return
  fi
  nft --file "$rules"
}

# check_proxy_range: stops if the server already uses addresses from the fixed
# range in compose.yml. Docker would make the network anyway, and the server could
# then lose its way to the others. For its other networks, Docker itself chooses
# ranges that are free.
check_proxy_range() {
  local range first bits routes route target
  range=$(sed -n 's/^ *- subnet: //p' "$deploy/compose.yml")
  ipv4_number "${range%/*}" || stop 'compose.yml has no range for the network "proxy".'
  first=$number
  routes=$(ip -4 -oneline route show table all) || stop 'The networks of this server could not be read.'
  while read -r route; do
    # The network itself, if it is already there.
    if [[ $route =~ \ dev\ vitals-proxy( |$) ]]; then continue; fi
    # A line may start with a word, such as "local". "default" has no address.
    if [[ ! $route =~ ^([a-z]+ )?([0-9.]+)(/([0-9]+))?( |$) ]]; then continue; fi
    target=${BASH_REMATCH[2]}
    bits=${BASH_REMATCH[4]:-32}
    ipv4_number "$target" || continue
    # They overlap if they are the same up to the shorter of both lengths.
    if [ "${range#*/}" -lt "$bits" ]; then bits=${range#*/}; fi
    if [ $((first >> (32 - bits))) = $((number >> (32 - bits))) ]; then
      stop "The server already has a network that overlaps with $range:
  $route
Nothing was built or started. Choose another range for \"proxy\" in deploy/compose.yml."
    fi
  done <<<"$routes"
}
