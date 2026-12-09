#!/usr/bin/env bash
# D-245 (ADM-04, OPS-07): the monthly restore drill. Runs as postgres on the isolated drill
# server, which has PostgreSQL 17, pgBackRest with READ-ONLY keys to the off-site repository
# (repo2), and no network path to production. It restores the database to a point in time,
# starts it, checks it, measures how long that took (RTO) and how recent the restored data is
# (RPO), reports the result to the health page, and wipes the copy.
#
#   restore-drill.sh [--target "2026-12-09 14:00:00+06"] [--repo 2]
#
# Without --target it restores to ten minutes ago, the case a real incident needs.
set -euo pipefail

STANZA=supershop
REPO=2
TARGET=""
DRILL_DATA="${DRILL_DATA:-/srv/drill/data}"
DRILL_PORT="${DRILL_PORT:-5499}"
PG_BIN="${PG_BIN:-/usr/lib/postgresql/17/bin}"
REPORT_TARGET="${REPORT_TARGET:-supershop-report@10.10.0.10}"
REPORT_KEY="${REPORT_KEY:-/etc/supershop/report_key}"
LOG_DIR="${LOG_DIR:-/var/log/supershop}"
# OPS-07 objectives.
RTO_LIMIT_SECONDS=$((4 * 3600))

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) TARGET="$2"; shift 2 ;;
    --repo) REPO="$2"; shift 2 ;;
    *) echo "usage: restore-drill.sh [--target time] [--repo n]" >&2; exit 2 ;;
  esac
done
[[ -n "$TARGET" ]] || TARGET="$(date -u -d '10 minutes ago' '+%Y-%m-%d %H:%M:%S+00')"

mkdir -p "$LOG_DIR"
log="$LOG_DIR/restore-drill-$(date -u +%Y%m%dT%H%M%SZ).log"
started="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
start_s="$(date +%s)"

finish() {
  local status="$1" note="$2"
  jq -n --arg status "$status" --arg started "$started" \
    --arg finished "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --arg note "$note" \
    --arg destination "drill server from pgbackrest repo$REPO" \
    '{kind: "restore_test", status: $status, startedAt: $started, finishedAt: $finished,
      destination: $destination, note: $note}' |
    ssh -i "$REPORT_KEY" -o BatchMode=yes -o ConnectTimeout=20 "$REPORT_TARGET" record-backup ||
    echo "could not report the drill to the app server" >&2
  echo "$status: $note"
}

cleanup() {
  "$PG_BIN/pg_ctl" -D "$DRILL_DATA" -m fast stop >/dev/null 2>&1 || true
  rm -rf "$DRILL_DATA"
}
trap cleanup EXIT

cleanup
mkdir -p "$DRILL_DATA"
chmod 700 "$DRILL_DATA"

# --archive-mode=off: the restored copy must never push WAL into the production repository.
if ! pgbackrest --stanza="$STANZA" --repo="$REPO" --pg1-path="$DRILL_DATA" \
  --type=time --target="$TARGET" --target-action=promote --archive-mode=off \
  restore >>"$log" 2>&1; then
  finish failed "pgbackrest restore to $TARGET failed; see $log"
  exit 1
fi

# Debian-style servers keep postgresql.conf and pg_hba.conf outside the data directory, so the
# backup has none: the copy gets a minimal pair (localhost only, local superuser only).
[[ -f "$DRILL_DATA/postgresql.conf" ]] || echo "listen_addresses = 'localhost'" >"$DRILL_DATA/postgresql.conf"
[[ -f "$DRILL_DATA/pg_hba.conf" ]] || echo "local all postgres peer" >"$DRILL_DATA/pg_hba.conf"

# The copy listens on localhost only.
if ! "$PG_BIN/pg_ctl" -D "$DRILL_DATA" -w -t 14400 -l "$log.pg" \
  -o "-p $DRILL_PORT -c listen_addresses=localhost -c archive_mode=off" start >>"$log" 2>&1; then
  finish failed "the restored database did not start; see $log.pg"
  exit 1
fi
until [[ "$(psql -p "$DRILL_PORT" -d supershop -Atc 'select pg_is_in_recovery()')" == "f" ]]; do
  if (($(date +%s) - start_s > RTO_LIMIT_SECONDS)); then
    finish failed "recovery to $TARGET did not finish within the 4 h RTO"
    exit 1
  fi
  sleep 5
done
rto=$(($(date +%s) - start_s))

# Checks: the schema is complete and the audit chain is intact. The newest audit entry shows how
# close to the target the copy reaches; on a quiet night it is old with nothing lost, so it is
# reported, not judged. RPO itself is watched live: a failing WAL archive is a critical problem
# on the health page (wal_archiving_failed) and in backup.sh's pgbackrest check.
q() { psql -p "$DRILL_PORT" -d supershop -v ON_ERROR_STOP=1 -Atc "$1"; }
migrations="$(q 'select count(*) from drizzle.__drizzle_migrations')"
tables="$(q "select count(*) from pg_tables where schemaname = 'public'")"
chain_gaps="$(q 'select count(*) from (select seq - lag(seq) over (order by seq) as step from audit_log) s where step <> 1')"
lag="$(q "select coalesce(extract(epoch from (timestamptz '$TARGET' - max(at)))::int, -1) from audit_log")"

note="restored to $TARGET in $((rto / 60)) min (RTO limit 240); $migrations migrations, $tables tables"
last_tx="$(grep -o 'last completed transaction was at log time .*' "$log.pg" | tail -1 | sed 's/.*log time //' || true)"
[[ "$lag" == "-1" ]] && newest="no audit entries" || newest="newest audit entry ${lag}s before the target"
note="$note; last restored transaction at ${last_tx:-unknown}; $newest; audit gaps: $chain_gaps"
if ((rto > RTO_LIMIT_SECONDS)) || [[ "$chain_gaps" != "0" ]] || [[ "$migrations" == "0" ]]; then
  finish failed "$note"
  exit 1
fi
finish succeeded "$note"
