#!/usr/bin/env bash
# D-245 (ADM-04, OPS-07): one database backup to both pgBackRest repositories, reported to the
# system health page. Runs on the database server as postgres from supershop-backup.timer
# (daily 02:30 Asia/Dhaka) to repo1 and repo2: a full backup on Fridays, a differential one on
# other days. WAL is archived continuously in between (archive_command), which is what makes
# point-in-time recovery possible. supershop-backup-monthly.timer (the 1st, 03:30) runs
# `backup.sh monthly`: a full backup to repo3, kept 12 months.
#
#   backup.sh [full|diff|incr|monthly]
#
# The result goes to the app server over a key that can only record a backup run
# (docs/10-deployment.md §5: report-backup.sh as the key's forced command). If that fails the
# health page shows the backup as stale within a day and alerts the owner anyway.
set -euo pipefail

STANZA=supershop
REPORT_TARGET="${REPORT_TARGET:-supershop-report@10.10.0.10}"
REPORT_KEY="${REPORT_KEY:-/etc/supershop/report_key}"
LOG_DIR="${LOG_DIR:-/var/log/supershop}"

type="${1:-}"
if [[ -z "$type" ]]; then
  # Friday is the start of the Bangladesh weekend: the quietest night for a full backup.
  if [[ "$(TZ=Asia/Dhaka date +%u)" == "5" ]]; then type="full"; else type="diff"; fi
fi
repos="1 2"
if [[ "$type" == "monthly" ]]; then type="full"; repos="3"; fi
case "$type" in full | diff | incr) ;; *) echo "usage: backup.sh [full|diff|incr|monthly]" >&2; exit 2 ;; esac

mkdir -p "$LOG_DIR"
log="$LOG_DIR/backup-$(date -u +%Y%m%dT%H%M%SZ).log"

now() { date -u +%Y-%m-%dT%H:%M:%SZ; }

# Sends one run as JSON; the app server checks it (backupRunInputSchema) before recording.
report() {
  local status="$1" started="$2" finished="$3" repo="$4" size="$5" note="$6"
  jq -n --arg status "$status" --arg started "$started" --arg finished "$finished" \
    --arg destination "pgbackrest repo$repo ($type)" --arg size "$size" --arg note "$note" \
    '{kind: "backup", status: $status, startedAt: $started, finishedAt: $finished,
      destination: $destination}
     + (if $size == "" then {} else {sizeBytes: ($size | tonumber)} end)
     + (if $note == "" then {} else {note: $note} end)' |
    ssh -i "$REPORT_KEY" -o BatchMode=yes -o ConnectTimeout=20 "$REPORT_TARGET" record-backup ||
    echo "could not report the run to the app server; the health page will show it as stale" >&2
}

# Archiving must work before a backup is worth anything.
started="$(now)"
if ! pgbackrest --stanza="$STANZA" check >>"$log" 2>&1; then
  report failed "$started" "$(now)" 1 "" "pgbackrest check failed: WAL archiving is broken; see $log"
  exit 1
fi

status=0
for repo in $repos; do
  started="$(now)"
  if pgbackrest --stanza="$STANZA" --repo="$repo" --type="$type" backup >>"$log" 2>&1; then
    size="$(pgbackrest --stanza="$STANZA" --repo="$repo" info --output=json |
      jq -r '.[0].backup[-1].info.repository.delta // empty')"
    report succeeded "$started" "$(now)" "$repo" "$size" ""
  else
    report failed "$started" "$(now)" "$repo" "" "pgbackrest $type backup to repo$repo failed; see $log"
    status=1
  fi
done

# Old backups and the WAL they need are expired by the retention settings (pgbackrest.conf).
pgbackrest --stanza="$STANZA" expire >>"$log" 2>&1 || status=1
find "$LOG_DIR" -name 'backup-*.log' -mtime +90 -delete
exit "$status"
