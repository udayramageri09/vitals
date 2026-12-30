#!/usr/bin/env bash
# Backs up the live database to /var/backups/vitals:
#   sudo deploy/backup.sh          the daily one, of which 7 are kept
#   sudo deploy/backup.sh update   made by update.sh, of which 3 are kept
#
# The two kinds are counted apart, so many updates on one day can't push out
# the backups of the days before.
source "$(dirname "$(realpath "$0")")/common.sh"
umask 077 # Only root can read the files.

kind=${1:-daily}
case $kind in
  daily) keep=7 ;;
  update) keep=3 ;;
  *) stop 'Usage: sudo deploy/backup.sh [daily|update]' ;;
esac
need_root
take_lock

install -d -m 700 "$backups"
rm -f "$backups"/.partial-* # Left by a run that was killed.
need_space "$backups" 1024

# It gets its real name only after the checks, so every *.dump is complete.
partial=$backups/.partial-$$
trap 'rm -f "$partial"' EXIT

# Without the rows of sessions: a backup is copied to other computers, and nobody
# needs an old session. The empty table is in it, so a restore works.
compose exec -T postgres pg_dump -U vitals -d vitals -Fc \
  --exclude-table-data=public.sessions </dev/null >"$partial" ||
  stop 'pg_dump failed. No backup was made, and the old ones are kept.'

# Reads and unpacks all of it, because the list of contents is at the start and
# would look fine in a file that was cut off.
compose exec -T postgres pg_restore -f /dev/null <"$partial" ||
  stop 'The new backup is broken. It was deleted, and the old ones are kept.'
contents=$(compose exec -T postgres pg_restore --list <"$partial") ||
  stop 'The new backup has no list of contents. The old ones are kept.'
for table in users monitors incidents notifications check_results; do
  if ! grep -qE "TABLE public $table " <<<"$contents"; then
    stop "The new backup has no table $table. It was deleted, and the old ones are kept."
  fi
done
if grep -q 'TABLE DATA public sessions ' <<<"$contents"; then
  stop 'The new backup has sessions in it. It was deleted, and the old ones are kept.'
fi

file=$backups/vitals-$(date -u +%Y-%m-%dT%H-%M-%SZ)-$kind.dump
sync "$partial"
mv "$partial" "$file"
echo "Saved $file ($(du -h "$file" | cut -f1))."

# Only now that the new one is there. The names sort by time.
find "$backups" -maxdepth 1 -name "vitals-*-$kind.dump" | sort -r |
  tail -n "+$((keep + 1))" |
  while read -r old; do
    rm -- "$old"
    echo "Deleted the old backup $old."
  done
