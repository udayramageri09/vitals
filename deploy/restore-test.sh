#!/usr/bin/env bash
# Restores a backup into a throwaway Postgres and checks it:
#   sudo deploy/restore-test.sh          the newest backup
#   sudo deploy/restore-test.sh <file>
#
# It never connects to the live database. The throwaway container has no
# network, and is deleted at the end with its data.
source "$(dirname "$(realpath "$0")")/common.sh"
need_root

file=${1:-$(find "$backups" -maxdepth 1 -name 'vitals-*.dump' | sort | tail -n 1)}
if [ -z "$file" ] || [ ! -f "$file" ]; then stop 'There is no backup to test.'; fi
need_space /var/lib/docker 2048

name=vitals-restore-test
cleanup() { docker rm --force --volumes "$name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
trap 'exit 1' INT TERM HUP
cleanup

echo "Restoring $file ..."
image=$(compose config --images postgres)
# "trust" is fine here: without a network, only this script can connect.
docker run --detach --name "$name" --network none --memory 1g \
  --env POSTGRES_USER=vitals --env POSTGRES_DB=vitals \
  --env POSTGRES_HOST_AUTH_METHOD=trust "$image" >/dev/null
# Over TCP, because the first-time setup answers only on the Unix socket.
for _ in $(seq 60); do
  if docker exec "$name" pg_isready -q -h 127.0.0.1 -U vitals; then break; fi
  sleep 1
done
docker exec -i "$name" pg_restore -U vitals -d vitals --exit-on-error <"$file" ||
  stop 'FAIL  The backup can not be restored.'
echo 'ok    all of it was restored without an error'

failed=0
query() {
  docker exec "$name" psql -U vitals -d vitals -XqAt -v ON_ERROR_STOP=1 -c "$1"
}
# check <text> <query>: the query must return t.
check() {
  local answer
  answer=$(query "$2" 2>&1) || true
  if [ "$answer" = t ]; then
    echo "ok    $1"
  else
    echo "FAIL  $1: $answer"
    failed=1
  fi
}
# refuses <text> <error code> <statements>: Postgres must refuse them. This
# tries the rule instead of only looking for its name.
refuses() {
  local answer
  answer=$(query "DO \$\$ BEGIN $3 RAISE EXCEPTION 'nothing was refused';
    EXCEPTION WHEN SQLSTATE '$2' THEN RAISE NOTICE 'refused'; END \$\$" 2>&1) || true
  if [ "$answer" = 'NOTICE:  refused' ]; then
    echo "ok    $1"
  else
    echo "FAIL  $1: $answer"
    failed=1
  fi
}

# The day of the backup, from its name or else from its date.
day=$(grep -oE '[0-9]{4}-[0-9]{2}-[0-9]{2}' <<<"$(basename "$file")" | head -n 1) ||
  day=$(date -u -r "$file" +%Y-%m-%d)
partitions="SELECT count(*) FROM pg_inherits WHERE inhparent = 'check_results'::regclass"
check "check_results has its partitions, also for $day and the day after" \
  "SELECT count(*) = 2 FROM pg_inherits
   WHERE inhparent = 'check_results'::regclass AND inhrelid::regclass::text IN
     ('check_results_' || to_char(date '$day', 'YYYYMMDD'),
      'check_results_' || to_char(date '$day' + 1, 'YYYYMMDD'))"
check 'every migration is finished' \
  "SELECT count(*) > 0 AND bool_and(finished_at IS NOT NULL OR rolled_back_at IS NOT NULL)
   FROM _prisma_migrations"

# The new server needs the table, but not who was signed in.
if [ "$(query "SELECT count(*) FROM _prisma_migrations WHERE migration_name LIKE '%_add_sessions'")" = 0 ]; then
  echo 'skip  sessions: the backup is from before that table'
else
  check 'the table sessions is there and empty' 'SELECT count(*) = 0 FROM sessions'
fi

add_user="INSERT INTO users (github_id, login) VALUES (-1, 'restore-test');"
add_monitors="INSERT INTO monitors (user_id, name, type, target)
  SELECT u.id, 'x', 'http', 'https://example.com' FROM users u,"
refuses 'the monitor limit works: a 21st monitor is refused' VT001 \
  "$add_user $add_monitors generate_series(1, 21) WHERE u.github_id = -1;"
refuses 'a second open incident for one monitor is refused' 23505 \
  "$add_user $add_monitors generate_series(1, 1) WHERE u.github_id = -1;
   INSERT INTO incidents (monitor_id, opened_at, cause)
   SELECT m.id, now(), 'x' FROM monitors m JOIN users u ON u.id = m.user_id,
     generate_series(1, 2) WHERE u.github_id = -1;"
check 'the index for one open incident is there' \
  "SELECT indisunique AND indisvalid AND pg_get_expr(indpred, indrelid) = '(closed_at IS NULL)'
   FROM pg_index WHERE indexrelid = 'incidents_one_open_key'::regclass"

echo "      users: $(query 'SELECT count(*) FROM users')," \
  "monitors: $(query 'SELECT count(*) FROM monitors')," \
  "incidents: $(query 'SELECT count(*) FROM incidents')," \
  "results: $(query 'SELECT count(*) FROM check_results')," \
  "partitions: $(query "$partitions")"
echo "      newest result: $(query "SELECT coalesce(max(started_at)::text, 'none') FROM check_results")"

if [ "$failed" = 1 ]; then stop 'The restore test FAILED.'; fi
echo 'The restore test passed.'
