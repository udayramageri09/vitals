#!/usr/bin/env bash
# Tests the firewall from inside the running worker and API containers, and that
# no port is published:
#   sudo deploy/check-firewall.sh
#   sudo deploy/check-firewall.sh --fake-token   (for a rehearsal)
#
# A connection that gets no answer proves little, because maybe nothing is
# there. So each blocked test also needs a drop counter that went up.
#
# It never prints a public address of the server or the bot token, so the
# output can be shown to others.

# If it was started with "bash -x", bash would print the addresses.
set +x
source "$(dirname "$(realpath "$0")")/common.sh"
cd "$deploy"

fake_token=''
case "$*" in
  '') ;;
  --fake-token) fake_token=fake-token ;;
  *)
    echo 'Usage: sudo deploy/check-firewall.sh [--fake-token]' >&2
    exit 1
    ;;
esac

failed=0
pass() { echo "ok    $1"; }
fail() {
  echo "FAIL  $1"
  failed=1
}

# container_of <service>: the ID of its running container.
container_of() {
  local id
  id=$(docker compose -f compose.yml ps -q "$1")
  if [ -z "$id" ]; then
    echo "The $1 is not running." >&2
    exit 1
  fi
  echo "$id"
}
worker=$(container_of worker)
api=$(container_of api)
if ! nft list table inet vitals >/dev/null 2>&1; then
  echo 'The firewall is not loaded.' >&2
  exit 1
fi

# Runs however the script ends, and first removes what a killed run left.
cleanup() {
  docker rm -f vitals-check >/dev/null 2>&1 || true
  docker network rm vitals-check >/dev/null 2>&1 || true
}
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
cleanup

# probe_in <container> <arguments>: runs firewall-probe.mjs in it.
probe_in() {
  docker exec -i "$1" node --input-type=module - "${@:2}" <firewall-probe.mjs
}

# ssh_from <container> <address>: the result of connecting to port 22. Errors
# are hidden, because they could show the address.
ssh_from() {
  local result
  result=$(probe_in "$1" connect "$2/22" 2>/dev/null | awk '$2 == 22 { print $3 }') || true
  echo "${result:-the test did not run}"
}

# label <interface> <address>: only a private address is shown.
label() {
  case $2 in
    10.* | 192.168.* | 172.1[6-9].* | 172.2[0-9].* | 172.3[01].* | f[cd]*:*)
      echo "$2 ($1)"
      ;;
    *:*) echo "public IPv6 ($1)" ;;
    *) echo "public IPv4 ($1)" ;;
  esac
}

# element_count <set> <range>: the packets stopped by one range.
element_count() {
  nft list set inet vitals "$1" | tr ',{}' '\n' |
    awk -v range="$2" '$1 == range { print $4 }'
}
counter_count() {
  nft list counter inet vitals "$1" | awk '$1 == "packets" { print $2 }'
}

# Without IPv6, the server gives up before the firewall sees the packet.
ipv6=''
if [ -n "$(ip -6 route show default)" ]; then ipv6=ipv6; fi

# An address in each range, and the range as nft prints it. Those of 0.0.0.0/8,
# 127.0.0.0/8 and 224.0.0.0/4 never leave the container or can't be routed.
ranges4='
10.1.2.3 10.0.0.0/8
100.100.100.200 100.64.0.0/10
168.63.129.16 168.63.129.16
169.254.169.254 169.254.0.0/16
172.31.1.2 172.16.0.0/12
192.0.0.192 192.0.0.0/24
192.0.2.1 192.0.2.0/24
192.88.99.1 192.88.99.0/24
192.168.1.1 192.168.0.0/16
198.18.0.1 198.18.0.0/15
198.51.100.1 198.51.100.0/24
203.0.113.1 203.0.113.0/24
240.0.0.1 240.0.0.0/4'
ranges6='
64:ff9b::a01:203 ::/3
4000::1 4000::/2
fd00:ec2::254 8000::/1
2001::1 2001::/23
2001:db8::1 2001:db8::/32
2002:a01:203::1 2002::/16
3fff::1 3fff::/20'

list=()
while read -r address range; do
  if [ -n "$address" ]; then list+=("blocked4 $address $range"); fi
done <<<"$ranges4"
if [ -n "$ipv6" ]; then
  while read -r address range; do
    if [ -n "$address" ]; then list+=("blocked6 $address $range"); fi
  done <<<"$ranges6"
else
  echo 'skip  the IPv6 ranges: the server has no IPv6 route'
fi

# check_blocked <service> <container>: it must not reach any private range.
check_blocked() {
  local entry set address range results result after text
  local -A before=()
  local targets=()
  echo
  echo "== Private and reserved ranges: the $1 must not get out"
  for entry in "${list[@]}"; do
    read -r set address range <<<"$entry"
    before[$range]=$(element_count "$set" "$range")
    targets+=("$address/80")
  done
  results=$(probe_in "$2" connect "${targets[@]}") || true
  for entry in "${list[@]}"; do
    read -r set address range <<<"$entry"
    result=$(awk -v a="$address" '$1 == a { print $3 }' <<<"$results")
    after=$(element_count "$set" "$range")
    text="$address: ${result:-the test did not run}, drops for $range ${before[$range]} -> $after"
    if [ "$result" = no-answer ] && [ "$after" -gt "${before[$range]}" ]; then
      pass "$text"
    else
      fail "$text"
    fi
  done
}
check_blocked worker "$worker"
check_blocked api "$api"

echo
echo '== The server itself, port 22: only a container outside the firewall gets in'
# The same connection from a network without our rules shows that SSH answers.
docker network create --ipv6 vitals-check >/dev/null
docker run -d --rm --name vitals-check --network vitals-check \
  --entrypoint sleep "$(docker inspect "$worker" --format '{{.Image}}')" 300 >/dev/null

while read -r interface address; do
  # The bridge of "data" is reached directly, everything else through "out".
  counter=host_from_out
  if [ "$interface" = vitals-data ]; then counter=host_from_data; fi
  outside=$(ssh_from vitals-check "$address")
  for service in worker api; do
    count=$(counter_count $counter)
    inside=$(ssh_from "${!service}" "$address")
    after=$(counter_count $counter)
    text="$(label "$interface" "$address"): outside $outside, $service $inside, $counter $count -> $after"
    if [ "$outside" = connected ] && [ "$inside" = no-answer ] &&
      [ "$after" -gt "$count" ]; then
      pass "$text"
    else
      fail "$text"
    fi
  done
done < <(ip -o addr show scope global |
  awk '$2 !~ /^(veth|br-)/ && !/ (tentative|deprecated|dadfailed)/ { sub("/.*", "", $4); print $2, $4 }')

echo
echo "== The server's own public IP"
# It is never printed. The probe gets it over stdin, in front of its own code.
own_result() {
  { printf 'globalThis.ownAddress = "%s";\n' "$own_address" && cat firewall-probe.mjs; } |
    docker exec -i "$1" node --input-type=module - own 2>/dev/null || true
}
read_own_address .env
if [ -z "$own_address" ]; then
  fail 'it is not set, so it is not blocked. Run sudo deploy/set-public-ip.sh'
elif [ -n "$(own_address_problem "$own_address")" ]; then
  fail "OWN_ADDRESSES in deploy/.env $(own_address_problem "$own_address")"
else
  if own_rule "$own_address" | cmp -s - "$own_file"; then
    pass 'it is saved for the next boot'
  else
    fail 'it is not saved for the next boot. Run sudo deploy/set-public-ip.sh'
  fi
  if own_address_loaded "$own_address"; then
    pass 'the running firewall has it'
  else
    fail 'the running firewall does not have it'
  fi
  for service in worker api; do
    count=$(counter_count own_address)
    result=$(own_result "${!service}")
    after=$(counter_count own_address)
    text="$service: ${result:-the test did not run}, drops ${count:-none} -> ${after:-none}"
    if [ "$result" = no-answer ] && [ "${after:-0}" -gt "${count:-0}" ]; then
      pass "$text"
    else
      fail "$text"
    fi
  done
  if [ "$(docker exec "$worker" sh -c 'printf %s "$OWN_ADDRESSES"')" = "$own_address" ]; then
    pass 'the guard of the worker has it'
  else
    fail 'the guard of the worker does not have it'
  fi
fi

echo
# check_allowed <service> <container> <last test> [options]: without the last
# line, the test stopped halfway.
check_allowed() {
  local output
  echo "== What the $1 needs"
  output=$(probe_in "$2" "$1" "${@:4}") || true
  echo "$output"
  if grep -q '^FAIL' <<<"$output" || ! grep -q "^ok    $3" <<<"$output"; then
    failed=1
  fi
  echo
}
check_allowed worker "$worker" Telegram $ipv6 $fake_token
check_allowed api "$api" 'GitHub API'

echo '== Nothing can be reached from outside'
# The name of each container, and the ports that it opens on the server.
ports=$(docker compose -f compose.yml ps -q | xargs docker inspect --format \
  '{{.Name}} {{.HostConfig.NetworkMode}}{{range .NetworkSettings.Ports}}{{range .}} {{.HostPort}}{{end}}{{end}}')
while read -r name mode published; do
  if [ "$mode" != host ] && [ -z "$published" ]; then
    pass "${name#/} publishes no port"
  else
    fail "${name#/} can be reached: network $mode, ports ${published:-none}"
  fi
done <<<"$ports"

echo
if [ "$failed" = 1 ]; then
  echo 'The firewall check FAILED.'
  exit 1
fi
echo 'The firewall check passed.'
