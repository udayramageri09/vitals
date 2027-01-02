# The part of check-image.sh for Caddy, which loads it with "source".
# shellcheck shell=bash disable=SC2154
deploy=$(dirname "$(realpath "${BASH_SOURCE[0]}")")
site=vitals.finsphere.site
name=vitals-check-$$
folder=$(mktemp -d)
trap 'docker rm -fv "$name" "$name-plain" "$name-other" "$name-api" >/dev/null 2>&1
  docker network rm "$name" >/dev/null 2>&1
  rm -rf "$folder"' EXIT
chmod 755 "$folder"

expect() { # <what> <found> <expected>
  if [ "$2" = "$3" ]; then pass "$1"; else fail "$1. Found: '$2', expected: '$3'"; fi
}

expect 'has the Caddyfile of this folder' \
  "$(docker run --rm --network none "$image" cat /etc/caddy/Caddyfile | sha256sum)" \
  "$(sha256sum <"$deploy/Caddyfile")"
expect 'has the Caddy version of the Dockerfile' \
  "$(docker run --rm --network none "$image" caddy version | sed 's/^v\([0-9.]*\) .*/\1/')" \
  "$(sed -n 's/^FROM caddy:\([0-9.]*\)-alpine AS caddy$/\1/p' "$deploy/../Dockerfile")"
expect_none 'no code, notes or .env file' \
  "$(grep -E '^/app(/|$)|/\.env[^/]*$|/CLAUDE\.md$|/\.git(/|$)' <<<"$all" || true)"
expect_none 'no email address or IP in the settings' \
  "$({ cat "$deploy/Caddyfile"
    docker image inspect "$image" --format '{{json .Config}}'; } |
    grep -oE '[^ "]+@[^ "]+\.[a-z]+|([0-9]{1,3}\.){3}[0-9]{1,3}' || true)"
expect 'has only the settings of Caddy itself' \
  "$(docker image inspect "$image" --format '{{range .Config.Env}}{{println .}}{{end}}' |
    sed '/^$/d; s/=.*//' | sort | paste -sd ' ')" \
  'CADDY_VERSION PATH XDG_CONFIG_HOME XDG_DATA_HOME'
check_user
expect 'can not change its own settings' \
  "$(docker run --rm --network none "$image" \
    sh -c '[ -w /etc/caddy/Caddyfile ] || [ -w /etc/caddy ] && echo can || echo no')" no

# The same settings, but Caddy makes the certificate itself instead of asking
# Let's Encrypt. The second one also logs without the filter.
sed "s#^\tacme_ca .*#\tlocal_certs\n\tskip_install_trust#" "$deploy/Caddyfile" >"$folder/test"
sed '/^\tlog {/,/^\t}/d' "$folder/test" >"$folder/plain"
chmod 644 "$folder"/*
if ! grep -q local_certs "$folder/test" || cmp -s "$folder/test" "$folder/plain"; then
  fail 'this test could not change the Caddyfile for itself'
  finish
fi
docker network create --internal "$name" >/dev/null
# run_caddy <container> <settings>: with the rights that it gets in production.
# CADDY_ADMIN must not be able to open the admin API.
run_caddy() {
  docker run --detach --name "$1" --network "$name" --network-alias "$1" \
    --read-only --cap-drop ALL --security-opt no-new-privileges \
    --sysctl net.ipv4.ip_unprivileged_port_start=80 \
    --volume /data --env CADDY_ADMIN=0.0.0.0:2019 \
    --volume "$2:/etc/caddy/Caddyfile:ro" "$image" >/dev/null
}
run_caddy "$name" "$folder/test"
run_caddy "$name-plain" "$folder/plain"
docker run --detach --name "$name-api" --network "$name" --network-alias api \
  "$image" caddy respond --listen :3001 hello >/dev/null
# Any other container in the same network.
docker run --detach --name "$name-other" --network "$name" \
  "$image" sleep 600 >/dev/null
other() { docker exec "$name-other" "$@" 2>/dev/null || true; }
# request <container> <scheme> <path> [options]
request() {
  local host=$1 url=$2://$site$3
  shift 3
  other curl --silent --insecure --max-time 5 --connect-to "$site::$host:" "$@" "$url"
}
for _ in $(seq 20); do
  if [ "$(request "$name" https /)" = hello ] &&
    [ "$(request "$name-plain" https /)" = hello ]; then break; fi
  sleep 0.5
done

expect 'passes requests on, as a read-only container without any rights' \
  "$(request "$name" https /)" hello
# The address 127.0.0.11 is the DNS server of Docker.
expect 'listens on TCP 80 and 443, and nothing else' \
  "$(docker exec "$name" netstat -lntu |
    awk '$1 ~ /^(tcp|udp)/ && $4 !~ /^127\.0\.0\.11:/ { sub(/.*:/, "", $4); print $1, $4 }' |
    sort -u | paste -sd ' ')" 'tcp 443 tcp 80'
expect 'another container can not reach the admin API' \
  "$(other sh -c "nc -z -w 2 $name 80 && echo -n '80 open, '; nc -z -w 2 $name 2019 && echo 2019 open || echo 2019 closed")" \
  '80 open, 2019 closed'
expect 'speaks HTTP/1.1' \
  "$(request "$name" https / --http1.1 --output /dev/null --write-out '%{http_version}')" 1.1
expect 'speaks HTTP/2' \
  "$(request "$name" https / --http2 --output /dev/null --write-out '%{http_version}')" 2
headers=$(request "$name" https / --head | tr -d '\r')
expect_none 'does not offer HTTP/3' "$(grep -i '^alt-svc' <<<"$headers" || true)"
expect 'asks browsers to use HTTPS, for this name only' \
  "$(grep -i '^strict-transport-security' <<<"$headers" || true)" \
  'strict-transport-security: max-age=86400'
expect 'sends HTTP on to HTTPS' \
  "$(request "$name" http '/a?b=c' --output /dev/null --write-out '%{http_code} %{redirect_url}')" \
  "308 https://$site/a?b=c"
expect 'never sends callers to another name' \
  "$(other curl --silent --max-time 5 --header 'Host: other.example' \
    --output /dev/null --write-out '%{redirect_url}' "http://$name/a?b=c")" \
  "https://$site/a?b=c"
# A caller who never ends the headers. The limit is 10 s. Without an own redirect
# in the Caddyfile, port 80 would have none.
docker exec --detach "$name-other" \
  sh -c "{ printf 'GET / HTTP/1.1\r\n'; sleep 60; } | nc $name 80"
open_connections() {
  docker exec "$name" netstat -tn | grep -cE ':80 .*ESTABLISHED' || true
}
sleep 5
before=$(open_connections)
sleep 8
expect 'ends a connection to port 80 if the request takes too long' \
  "$before after 5 s, $(open_connections) after 13 s" '1 after 5 s, 0 after 13 s'

# Without the API, Caddy logs errors. The normal log format must show the code,
# or this test would prove nothing.
docker rm -fv "$name-api" >/dev/null
for container in "$name" "$name-plain"; do
  code=$(request "$container" https '/auth/github/callback?code=the-code&state=the-state' \
    --header 'Cookie: session=the-cookie' --output /dev/null --write-out '%{http_code}')
  expect 'without the API, the answer is a 502' "$code" 502
done
# found <container> <pattern>: how many lines of its log have it.
found() { docker logs "$1" 2>&1 | grep -cE "$2" || true; }
expect 'logs the error' "$(found "$name" '"logger":"http.log.error"')" 1
expect 'logs nothing of the request' \
  "$(found "$name" '"request"|the-(code|state|cookie)|callback')" 0
expect 'the same search finds the code without the filter' \
  "$(found "$name-plain" 'the-code&state=the-state')" 1
