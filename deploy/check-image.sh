#!/usr/bin/env bash
# Checks that an image has what it needs, and no tests, secrets or packages of
# another app.
#   deploy/check-image.sh worker
#   deploy/check-image.sh api
#   deploy/check-image.sh caddy
# The last one also runs Caddy, in a network without a way to the internet.
set -euo pipefail

app=${1:-}
case $app in
  worker)
    needs=(apps/worker/src/take-due.lua apps/worker/scripts/add-site.ts
      apps/worker/scripts/link-telegram.ts packages/alerts/src/index.ts)
    foreign='apps/(api|web)/.*\.ts|node_modules/(express|zod)'
    ;;
  api)
    needs=(apps/api/src/take-token.lua apps/api/scripts/invite.ts)
    foreign='apps/(worker|web)/.*\.ts|packages/alerts/src|node_modules/bullmq'
    ;;
  caddy) ;;
  *)
    echo 'Usage: deploy/check-image.sh worker|api|caddy' >&2
    exit 1
    ;;
esac
image=vitals-$app
failed=0

pass() { echo "ok    $1"; }
fail() {
  echo "FAIL  $1"
  failed=1
}
# Fails if the list in $2 has any lines, and shows them.
expect_none() {
  if [ -z "$2" ]; then
    pass "$1"
  else
    fail "$1. Found:"
    sed 's/^/        /' <<<"$2"
  fi
}

check_user() {
  local uid
  uid=$(docker run --rm --network none --entrypoint id "$image" -u)
  if [ "$uid" != 0 ]; then
    pass "runs as user $uid, not root"
  else
    fail 'runs as root'
  fi
}
finish() {
  echo
  if [ "$failed" = 1 ]; then
    echo 'The image check FAILED.'
    exit 1
  fi
  echo 'The image check passed.'
  exit
}

# As root, so that no folder is skipped.
all=$(docker run --rm --network none --user 0 --entrypoint find "$image" \
  / -xdev -not -path '/proc/*' -not -path '/sys/*')
if [ "$app" = caddy ]; then
  # shellcheck source=deploy/check-caddy.sh
  source "$(dirname "$(realpath "$0")")/check-caddy.sh"
  finish
fi

# Our own files. Packages from npm may have test folders of their own.
ours=$(grep '^/app/' <<<"$all" | grep -v '^/app/node_modules/' || true)

echo "Image: $image"
echo "Our files in it:"
grep -E '/[^/]+\.[^/]+$' <<<"$ours" | grep -v '/generated/' | sort | sed 's/^/  /'
echo

for file in "apps/$app/src/index.ts" "${needs[@]}" \
  packages/probe/src/address.ts packages/db/src/generated/client.ts; do
  if grep -qxF "/app/$file" <<<"$all"; then
    pass "has $file"
  else
    fail "has no $file"
  fi
done

expect_none 'nothing of another app' \
  "$(grep -E "^/app/($foreign)$" <<<"$all" || true)"
expect_none 'no test folder or test file' \
  "$(grep -E '/tests?(/|$)|\.test\.ts$' <<<"$ours" || true)"
# The whole image, not only /app.
expect_none 'no .env file' "$(grep -E '/\.env[^/]*$' <<<"$all" || true)"
expect_none 'no notes, benchmarks, deploy files or git history' \
  "$(grep -E '^/app/(notes|benchmarks|deploy|\.git|CLAUDE\.md)(/|$)' <<<"$all" || true)"
expect_none 'no development tools' \
  "$(grep -E '^/app/node_modules/(prisma|vitest|eslint|typescript|react)$' <<<"$all" || true)"

names=$(docker image inspect "$image" \
  --format '{{range .Config.Env}}{{println .}}{{end}}' | cut -d= -f1)
expect_none 'no setting of ours is built in' \
  "$(grep -E 'DATABASE|REDIS|POSTGRES|TELEGRAM|GITHUB|PASSWORD|TOKEN|SECRET' <<<"$names" || true)"

check_user

# This loads all the code, then stops at the first missing setting.
output=$(docker run --rm --network none --read-only --cap-drop ALL "$image" 2>&1 || true)
if [[ $output == 'DATABASE_URL is not set.'* ]]; then
  pass 'starts, and asks for DATABASE_URL'
else
  fail "does not start as expected: $output"
fi

finish
