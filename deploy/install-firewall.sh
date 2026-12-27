#!/usr/bin/env bash
# Installs the firewall, or replaces it with a changed one:
#   sudo deploy/install-firewall.sh
# Docker keeps running. Run it before the worker is started for the first time.
set -euo pipefail
cd "$(dirname "$(realpath "$0")")"

if [ "$(id -u)" != 0 ]; then
  echo 'Run this with sudo.' >&2
  exit 1
fi

# Only checks the file. If it has a mistake, the script stops here and the old
# rules stay.
nft --check --file firewall.nft

install -D -m 644 firewall.nft /etc/vitals/firewall.nft
install -D -m 644 docker-firewall.conf \
  /etc/systemd/system/docker.service.d/vitals-firewall.conf
systemctl daemon-reload
nft --file /etc/vitals/firewall.nft
echo 'The firewall is loaded, and loads again each time before Docker starts.'
