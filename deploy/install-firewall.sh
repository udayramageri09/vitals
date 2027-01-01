#!/usr/bin/env bash
# Installs the firewall, or replaces it with a changed one:
#   sudo deploy/install-firewall.sh
#   sudo deploy/install-firewall.sh <commit>   goes back to the one of that commit
# Docker keeps running. Run it before the worker is started for the first time.
#
# Nothing on the server changes until both files are complete and checked.
source "$(dirname "$(realpath "$0")")/common.sh"
need_root

commit=${1:-}
folder=$(mktemp -d)
trap 'rm -rf "$folder"' EXIT
for file in firewall.nft docker-firewall.conf; do
  if [ -n "$commit" ]; then
    git -C "$deploy/.." show "$commit:deploy/$file" >"$folder/$file" ||
      stop "Could not read $file of $commit. Nothing was changed."
  else
    cp "$deploy/$file" "$folder/$file"
  fi
  if [ ! -s "$folder/$file" ]; then stop "$file is empty. Nothing was changed."; fi
done
if ! grep -q '^table inet vitals {' "$folder/firewall.nft"; then
  stop 'firewall.nft has no "table inet vitals". Nothing was changed.'
fi
if ! grep -qxF "ExecStartPre=/usr/sbin/nft -f $firewall" "$folder/docker-firewall.conf"; then
  stop 'docker-firewall.conf does not load the firewall. Nothing was changed.'
fi
nft --check --file "$folder/firewall.nft" ||
  stop 'firewall.nft has a mistake. Nothing was changed.'

# replace <new file> <live file>: at once, so a live file is never half written.
replace() {
  install -D -m 644 "$1" "$2.new"
  sync "$2.new"
  mv "$2.new" "$2"
}
load_firewall "$folder/firewall.nft" ||
  stop 'The rules could not be loaded. The old ones still run, and no file was changed.'
replace "$folder/firewall.nft" "$firewall"
replace "$folder/docker-firewall.conf" \
  /etc/systemd/system/docker.service.d/vitals-firewall.conf
systemctl daemon-reload
echo 'The firewall is loaded, and loads again each time before Docker starts.'
