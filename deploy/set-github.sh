#!/usr/bin/env bash
# Sets the client ID and the client secret of the GitHub app, or replaces them:
#   sudo deploy/set-github.sh
#
# It changes only these two lines of deploy/.env, then restarts the API with
# them. Until then only sign-in is off.
#
# Like make-env.sh, it never prints a value, and no command gets one as an
# argument. It doesn't show the client ID either, because someone may paste the
# secret there by mistake.

# If it was started with "bash -x", bash would print every value.
set +x
source "$(dirname "$(realpath "$0")")/common.sh"
umask 077

# Another folder is for tests. Then nothing is restarted.
folder=${1:-}
if [ -z "$folder" ]; then
  need_root
  take_lock
fi
env_file=${folder:-$deploy}/.env
if [ ! -f "$env_file" ]; then
  stop "$env_file is missing. Run deploy/make-env.sh first."
fi

id_length=20
secret_length=40

# ask <variable> <question> <length> <characters> <other name> <other length>
ask() {
  local answer
  while true; do
    IFS= read -rsp "$2: " answer || {
      echo >&2
      stop 'Stopped. Nothing was changed.'
    }
    echo >&2
    if [[ ${#answer} == "$3" && $answer =~ ^[$4]+$ ]]; then break; fi
    if [ ${#answer} = "$6" ]; then
      echo "That is as long as the $5. Did you swap the two? Try again." >&2
    elif [ ${#answer} != "$3" ]; then
      echo "That has ${#answer} characters, but it must have $3. Try again." >&2
    else
      echo 'That has a character that does not belong there. Try again.' >&2
    fi
  done
  printf -v "$1" '%s' "$answer"
}

echo 'Both are on the page of your GitHub app. What you paste is not shown.'
echo 'Press Ctrl+C to stop without a change.'
ask client_id 'Client ID' $id_length 'A-Za-z0-9.' 'client secret' $secret_length
ask client_secret 'Client secret' $secret_length 'A-Za-z0-9_' 'client ID' $id_length

# A new file that then takes the place of the old one, so .env is never half
# written. Only read and printf see its values.
new_file=$(mktemp "$env_file.XXXXXX")
trap 'rm -f "$new_file"' EXIT
while IFS= read -r line || [ -n "$line" ]; do
  case $line in
    GITHUB_CLIENT_ID=* | GITHUB_CLIENT_SECRET=*) ;;
    *) printf '%s\n' "$line" ;;
  esac
done <"$env_file" >"$new_file"
printf 'GITHUB_CLIENT_ID=%s\nGITHUB_CLIENT_SECRET=%s\n' \
  "$client_id" "$client_secret" >>"$new_file"
sync "$new_file"
mv "$new_file" "$env_file"
echo "Saved both in $env_file."

if [ -n "$folder" ]; then exit; fi
if [ -z "$(compose ps --all --quiet api)" ]; then
  echo 'The API is not installed yet. The next update starts it with them.'
  exit
fi

echo 'Restarting the API ...'
compose up --detach --no-build --no-deps --wait --quiet-pull api >/dev/null 2>&1 ||
  stop 'The API did not start. Its log: sudo docker compose -f deploy/compose.yml logs --tail 50 api'
# It should send the browser to GitHub now.
address=$(api_address) || stop 'The API is not running.'
status=$(curl --disable --silent --noproxy '*' --max-time 5 --output /dev/null \
  --write-out '%{http_code}' "http://$address/auth/github") || true
if [ "$status" != 302 ]; then
  stop "The API runs, but sign-in does not start (HTTP $status)."
fi
echo 'Sign-in is on. Whether GitHub accepts the values shows at the first sign-in.'
