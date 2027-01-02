#!/usr/bin/env bash
# Installs the newest version of main on this server:
#   sudo deploy/update.sh
#
# Order: backup, pull, build, migrate, start. It stops at the first step that
# fails, and says what is still running. Running it again is safe.
#
# Everything is in functions, so bash has read the whole file before the pull
# may change it. After the pull, the new version of this file takes over.
# If it was started with "bash -x", bash would print the server's address.
set +x
source "$(dirname "$(realpath "$0")")/common.sh"

step='the checks before the update'
# The apps with an image of our own that keep running.
apps=(worker api)

main() {
  need_root
  cd "$deploy/.."
  # Git creates files with this. With 077, the worker couldn't read its code.
  umask 022
  export GIT_TERMINAL_PROMPT=0

  case "$*" in
    '')
      take_lock
      trap report EXIT
      before_pull
      # The lock and the variables stay.
      exec "$deploy/update.sh" --after-pull
      ;;
    --after-pull)
      if [ "${VITALS_LOCKED:-}" != yes ]; then stop 'Run it without --after-pull.'; fi
      trap report EXIT
      after_pull
      ;;
    *) stop 'Usage: sudo deploy/update.sh' ;;
  esac
}

next() {
  step=$1
  echo "== $step"
}

before_pull() {
  # The version of this file from before the API knows only OLD_IMAGE.
  OLD_IMAGE=$(running_image worker)
  OLD_API_IMAGE=$(running_image api)
  export OLD_IMAGE OLD_API_IMAGE
  if [ "$(git branch --show-current)" != main ]; then stop 'This is not the branch main.'; fi
  if [ -n "$(git status --porcelain)" ]; then
    git status --short
    stop 'There are local changes, so nothing was updated.'
  fi
  need_space /var/lib/docker 4096

  next 'backup'
  "$deploy/backup.sh" update

  next 'pull'
  git pull --quiet --ff-only origin main
  # A commit that was made here would pass the pull.
  if [ "$(git rev-parse HEAD)" != "$(git rev-parse FETCH_HEAD)" ]; then
    stop 'This server has commits that are not on main.'
  fi
  git log -1 --format='Now at %h: %s'
}

after_pull() {
  local app works problem
  # The worker refuses to start with a wrong one, so stop before that.
  read_own_address "$deploy/.env"
  if [ -n "$own_address" ]; then
    problem=$(own_address_problem "$own_address")
    if [ -n "$problem" ]; then
      stop "OWN_ADDRESSES in deploy/.env $problem. Run sudo deploy/set-public-ip.sh"
    fi
  fi
  check_proxy_range
  next 'build'
  # An image without a name is deleted when the build takes its name away, so
  # the last version that worked has its own name, "works".
  for app in "${apps[@]}"; do
    if [ -n "$(old_image "$app")" ] && [ -z "$(image_id "vitals-$app:works")" ]; then
      docker tag "$(old_image "$app")" "vitals-$app:works"
    fi
  done
  compose --profile migrate build --quiet
  # "previous" is the version to go back to. It stays the same if this build
  # changed nothing, or if you went back to it and it runs now.
  for app in "${apps[@]}"; do
    works=$(image_id "vitals-$app:works")
    if [ -n "$works" ] && [ "$works" != "$(image_id "vitals-$app:latest")" ] &&
      [ "$(old_image "$app")" != "$(image_id "vitals-$app:previous")" ]; then
      docker tag "vitals-$app:works" "vitals-$app:previous"
    fi
  done

  next 'migrate'
  compose run --rm migrate </dev/null

  next 'firewall'
  if cmp -s "$deploy/firewall.nft" /etc/vitals/firewall.nft &&
    cmp -s "$deploy/docker-firewall.conf" \
      /etc/systemd/system/docker.service.d/vitals-firewall.conf; then
    echo 'It has not changed.'
  else
    "$deploy/install-firewall.sh"
  fi

  next 'start'
  compose up --detach --no-build --wait --quiet-pull 2>&1 |
    { grep -v ' Waiting\| Healthy' || true; }
  for app in "${apps[@]}"; do
    if [ "$(running_image "$app")" != "$(image_id "vitals-$app:latest")" ]; then
      stop "The new $app was not started."
    fi
  done
  # The API is healthy by now, or the start would have failed.
  docker tag vitals-api:latest vitals-api:works
  # Only if it was installed before. Changes made there by hand are lost.
  if [ -e /etc/cron.d/vitals ] && ! cmp -s "$deploy/vitals-cron" /etc/cron.d/vitals; then
    install -m 644 "$deploy/vitals-cron" /etc/cron.d/vitals
    echo 'The cron jobs were replaced.'
  fi

  next 'waiting for a new check'
  wait_for_check
  docker tag vitals-worker:latest vitals-worker:works

  next 'cleaning up'
  # Only images without a name, and the build cache above 2 GB. Never use
  # "docker system prune" or anything with volumes here: they hold the database.
  docker image prune --force | tail -n 1
  docker buildx prune --force --max-used-space 2gb | tail -n 1

  echo
  echo "Updated to $(git log -1 --format='%h: %s')."
  how_to_go_back
}

wait_for_check() {
  local since crashes
  if [ "$(sql 'SELECT count(*) FROM monitors WHERE is_active')" = 0 ]; then
    echo 'There is no active site, so this can not be tested.'
    return
  fi
  since=$(sql 'SELECT now()')
  crashes=$(restarts)
  # The first check after a start comes within about a minute.
  for _ in $(seq 36); do
    sleep 5
    if [ "$(sql "SELECT EXISTS (SELECT 1 FROM check_results
      WHERE scheduled_at > '$since' AND started_at > '$since')")" = t ]; then
      echo 'The new worker has saved a check.'
      return
    fi
    if [ "$(restarts)" -ge "$((crashes + 3))" ]; then
      stop 'The new worker crashes again and again.'
    fi
  done
  stop 'No check was saved within 3 minutes.'
}

# The ID of an image, or nothing if there is none.
image_id() { docker image inspect --format '{{.Id}}' "$1" 2>/dev/null || true; }

restarts() { docker inspect --format '{{.RestartCount}}' "$(compose ps --all --quiet worker)"; }

# old_image <app>: what ran before the update, or nothing.
old_image() {
  case $1 in
    worker) echo "${OLD_IMAGE:-}" ;;
    api) echo "${OLD_API_IMAGE:-}" ;;
  esac
}

# running_image <app>: the image of its container, or nothing if there is none.
running_image() {
  local container
  container=$(compose ps --all --quiet "$1")
  if [ -n "$container" ]; then docker inspect --format '{{.Image}}' "$container"; fi
}

# Runs at the end, and says what is running if something failed.
report() {
  local status=$? app
  if [ "$status" = 0 ]; then return; fi
  set +e
  {
    echo
    echo "STOPPED at: $step"
    echo "Running now: $(compose ps --services --status running | paste -sd ' ')"
    for app in "${apps[@]}"; do describe "$app"; done
    how_to_go_back
    if [ "$step" = migrate ]; then
      echo 'A migration that failed can be half done. Undo that half by hand first. Then'
      echo 'run this, with the name from the error above, or Prisma refuses all later ones:'
      echo '  sudo docker compose -f deploy/compose.yml run --rm migrate \'
      echo '    /app/node_modules/.bin/prisma migrate resolve --rolled-back <name>'
    fi
  } >&2
  exit "$status"
}

# describe <app>: whether it works, and which version it is.
describe() {
  local container state health restarts
  container=$(compose ps --all --quiet "$1")
  if [ -z "$container" ]; then
    echo "The $1 is NOT there."
    return
  fi
  read -r state restarts health < <(docker inspect --format \
    '{{.State.Status}} {{.RestartCount}} {{if .State.Health}}{{.State.Health.Status}}{{end}}' \
    "$container")
  if [ "$state" != running ] || [ "$health" = unhealthy ]; then
    echo "The $1 is NOT working (state: $state${health:+, $health}, restarts: $restarts)."
  elif [ "$restarts" != 0 ]; then
    echo "The $1 is running, but it has crashed $restarts times."
  elif [ "$(running_image "$1")" = "$(old_image "$1")" ]; then
    echo "The $1 is still the old version, and it is running."
  else
    echo "The $1 is the new version, and it is running."
  fi
  echo "  Its log: sudo docker compose -f deploy/compose.yml logs --tail 50 $1"
}

# Only for the apps that this update changed.
how_to_go_back() {
  local app running previous new='' back=()
  for app in "${apps[@]}"; do
    running=$(running_image "$app")
    previous=$(image_id "vitals-$app:previous")
    if [ -z "$running" ] || [ "$running" = "$(old_image "$app")" ]; then continue; fi
    if [ -z "$previous" ]; then
      new+=" $app"
    elif [ "$previous" != "$running" ]; then
      back+=("$app")
    fi
  done
  if [ ${#back[@]} = 0 ]; then return; fi
  echo 'To go back to the version before:'
  for app in "${back[@]}"; do
    echo "  sudo docker tag vitals-$app:previous vitals-$app:latest"
  done
  echo "  sudo docker compose -f deploy/compose.yml up -d --no-build --no-deps ${back[*]}"
  if [ -n "$new" ]; then
    echo "There is no version before this one of:$new. So that stays as it is."
  fi
  cat <<'TEXT'
Migrations are not undone. The old version can live with them if they only add
things. The backup from before the update is in /var/backups/vitals.
TEXT
}

main "$@"
exit
