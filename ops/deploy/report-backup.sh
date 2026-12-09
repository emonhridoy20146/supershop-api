#!/usr/bin/env bash
# D-245: the forced command of the database server's report key on the app server
# (~supershop-report/.ssh/authorized_keys):
#
#   restrict,command="/opt/supershop/report-backup.sh" ssh-ed25519 AAAA… db-server
#
# Whatever the client asks for, this records exactly one backup run from the JSON on standard
# input, through the live release's checks (node dist/ops-cli.js record-backup --stdin).
set -euo pipefail

if [[ "${SSH_ORIGINAL_COMMAND:-record-backup}" != "record-backup" ]]; then
  echo "only record-backup is allowed" >&2
  exit 2
fi
color="$(cat /etc/supershop/active-color)"
# 64 KiB is far more than one run needs.
head -c 65536 |
  docker compose -p "supershop-$color" -f /opt/supershop/compose.app.yml \
    run --rm -T --no-deps api node dist/ops-cli.js record-backup --stdin
