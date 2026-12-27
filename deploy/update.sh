#!/usr/bin/env bash
# Installs the newest version of main on this server:
#   sudo deploy/update.sh
#
# Order: backup, pull, build, migrate, start. It stops at the first step that
# fails, and says what is still running. Running it again is safe.
#
# Everything is in functions, so bash has read the whole file before the pull
# may change it. After the pull, the new version of this file takes over.
source "$(dirname "$(realpath "$0")")/common.sh"

step='the checks before the update'

main() {
  need_root
  cd "$deploy/.."
  # Git creates files with this. With 077, the worker couldn't read its code.
  umask 022
  export GIT_TERMINAL_PROMPT=0
  # Without this, the same code would give a new image ID at each build.
  export BUILDX_NO_DEFAULT_ATTESTATIONS=1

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
  OLD_IMAGE=$(worker_image)
  export OLD_IMAGE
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
  local works
  next 'build'
  # An image without a name is deleted when the build takes its name away, so
  # the last version that worked has its own name, "works".
  if [ -n "$OLD_IMAGE" ] && [ -z "$(image_id vitals-worker:works)" ]; then
    docker tag "$OLD_IMAGE" vitals-worker:works
  fi
  compose --profile migrate build --quiet
  # "previous" is the version to go back to. It stays the same if this build
  # changed nothing, or if you went back to it and it runs now.
  works=$(image_id vitals-worker:works)
  if [ -n "$works" ] && [ "$works" != "$(image_id vitals-worker:latest)" ] &&
    [ "$OLD_IMAGE" != "$(image_id vitals-worker:previous)" ]; then
    docker tag vitals-worker:works vitals-worker:previous
  fi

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
  if [ "$(worker_image)" != "$(image_id vitals-worker:latest)" ]; then
    stop 'The new worker was not started.'
  fi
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

# The image of the worker's container, or nothing if there is none.
worker_image() {
  local container
  container=$(compose ps --all --quiet worker)
  if [ -n "$container" ]; then docker inspect --format '{{.Image}}' "$container"; fi
}

# Runs at the end, and says what is running if something failed.
report() {
  local status=$? container state=none restarts=0
  if [ "$status" = 0 ]; then return; fi
  set +e
  {
    echo
    echo "STOPPED at: $step"
    container=$(compose ps --all --quiet worker)
    if [ -n "$container" ]; then
      read -r state restarts < <(docker inspect \
        --format '{{.State.Status}} {{.RestartCount}}' "$container")
    fi
    echo "Running now: $(compose ps --services --status running | paste -sd ' ')"
    if [ "$state" != running ]; then
      echo "The worker is NOT working (state: $state, restarts: $restarts)."
    elif [ "$restarts" != 0 ]; then
      echo "The worker is running, but it has crashed $restarts times."
    elif [ "$(worker_image)" = "${OLD_IMAGE:-}" ]; then
      echo 'The worker is still the old version, and it is running.'
    else
      echo 'The worker is the new version, and it is running.'
    fi
    echo 'Its log: sudo docker compose -f deploy/compose.yml logs --tail 50 worker'
    if [ -n "$container" ] && [ "$(worker_image)" != "${OLD_IMAGE:-}" ]; then how_to_go_back; fi
    if [ "$step" = migrate ]; then
      echo 'A migration that failed can be half done. Undo that half by hand first. Then'
      echo 'run this, with the name from the error above, or Prisma refuses all later ones:'
      echo '  sudo docker compose -f deploy/compose.yml run --rm migrate \'
      echo '    /app/node_modules/.bin/prisma migrate resolve --rolled-back <name>'
    fi
  } >&2
  exit "$status"
}

how_to_go_back() {
  local previous
  previous=$(image_id vitals-worker:previous)
  if [ -z "$previous" ] || [ "$previous" = "$(worker_image)" ]; then return; fi
  cat <<'TEXT'
To go back to the version before:
  sudo docker tag vitals-worker:previous vitals-worker:latest
  sudo docker compose -f deploy/compose.yml up -d --no-build worker
Migrations are not undone. The old worker can live with them if they only add
things. The backup from before the update is in /var/backups/vitals.
TEXT
}

main "$@"
exit
