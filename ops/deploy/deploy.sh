#!/usr/bin/env bash
# D-245 (OPS-04): a zero-downtime release on the app server, blue/green.
#
#   deploy.sh <release> [web-release]     deploy (images supershop-api:<release>, supershop-web:…)
#   deploy.sh --rollback                  move traffic back to the previous colour
#
# 1. checks: images present, the migration gate on the image's own migrations passes;
# 2. marks a named restore point (which also proves the database answers), then migrates and
#    seeds as the table owner (expand-only: the live colour keeps working on the new schema,
#    src/db/migration-gate.ts; the seed only adds what is missing, 03 §5);
# 3. starts the new colour next to the live one and waits until it is ready;
# 4. moves Caddy to it (in-flight requests finish on the old colour), smoke-tests through Caddy;
# 5. stops the old colour after a drain period, but keeps its containers for --rollback.
#
# Run as the deploy user (member of the docker group) from /opt/supershop.
set -euo pipefail

cd "$(dirname "$0")"
STATE=/etc/supershop
LIVE_DIR="$STATE/caddy"
DRAIN_SECONDS="${DRAIN_SECONDS:-45}"
READY_TIMEOUT_SECONDS="${READY_TIMEOUT_SECONDS:-180}"
SITE_DOMAIN="$(grep -E '^SITE_DOMAIN=' "$STATE/edge.env" | cut -d= -f2-)"

log() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
die() { log "FAILED: $*"; exit 1; }

live_color() { cat "$STATE/active-color" 2>/dev/null || echo none; }
other_color() { [[ "$1" == "blue" ]] && echo green || echo blue; }

app() { # app <color> <compose args…>
  local color="$1"; shift
  COLOR="$color" API_IMAGE="$(cat "$STATE/$color.api-image")" WEB_IMAGE="$(cat "$STATE/$color.web-image")" \
    RELEASE="$(cat "$STATE/$color.release")" \
    docker compose -p "supershop-$color" -f compose.app.yml "$@"
}

switch_to() {
  local color="$1"
  cat >"$LIVE_DIR/upstreams.caddy.new" <<CADDY
handle /api/* {
	reverse_proxy api-$color:4000 {
		health_uri /api/v1/health/ready
		health_interval 5s
		lb_try_duration 5s
	}
}
handle {
	reverse_proxy web-$color:3000
}
CADDY
  mv "$LIVE_DIR/upstreams.caddy.new" "$LIVE_DIR/upstreams.caddy"
  docker compose -p supershop-edge -f compose.edge.yml --env-file "$STATE/edge.env" \
    exec -T caddy caddy reload --config /etc/caddy/Caddyfile
  echo "$color" >"$STATE/active-color"
}

smoke() {
  for _ in $(seq 1 10); do
    if curl -fsS --max-time 5 --resolve "$SITE_DOMAIN:443:127.0.0.1" \
      "https://$SITE_DOMAIN/api/v1/health/ready" >/dev/null; then return 0; fi
    sleep 2
  done
  return 1
}

wait_ready() {
  local color="$1" waited=0
  until app "$color" exec -T api node -e \
    "fetch('http://127.0.0.1:4000/api/v1/health/ready').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))" \
    2>/dev/null; do
    waited=$((waited + 3))
    ((waited < READY_TIMEOUT_SECONDS)) || return 1
    sleep 3
  done
  until app "$color" exec -T web node -e \
    "fetch('http://127.0.0.1:3000/').then(r=>process.exit(r.status<500?0:1),()=>process.exit(1))" \
    2>/dev/null; do
    waited=$((waited + 3))
    ((waited < READY_TIMEOUT_SECONDS)) || return 1
    sleep 3
  done
}

if [[ "${1:-}" == "--rollback" ]]; then
  current="$(live_color)"
  previous="$(other_color "$current")"
  [[ -f "$STATE/$previous.api-image" ]] || die "there is no previous colour to go back to"
  log "rolling back from $current to $previous ($(cat "$STATE/$previous.release"))"
  app "$previous" up -d api worker web
  wait_ready "$previous" || die "$previous did not become ready; traffic stays on $current"
  switch_to "$previous"
  smoke || die "the smoke test failed after the rollback; check Caddy and $previous"
  sleep "$DRAIN_SECONDS"
  app "$current" stop
  log "rolled back to $previous"
  exit 0
fi

release="${1:?usage: deploy.sh <release> [web-release] | --rollback}"
web_release="${2:-$release}"
api_image="supershop-api:$release"
web_image="supershop-web:$web_release"
current="$(live_color)"
next="$(other_color "$current")"
[[ "$current" == "none" ]] && next=blue

log "release $release: live colour $current, new colour $next"
docker image inspect "$api_image" >/dev/null || die "image $api_image is not on this server"
docker image inspect "$web_image" >/dev/null || die "image $web_image is not on this server"
echo "$api_image" >"$STATE/$next.api-image"
echo "$web_image" >"$STATE/$next.web-image"
echo "$release" >"$STATE/$next.release"

app "$next" run --rm --no-deps migrate node dist/ops-cli.js check-migrations ||
  die "the migration gate refused this release's migrations; nothing was changed"

log "restore point, migrations and seed"
app "$next" run --rm --no-deps migrate node dist/ops-cli.js restore-point "before-$release" ||
  die "could not mark the restore point (is the database up?)"
app "$next" run --rm --no-deps migrate || die "migrations failed; the live colour is untouched"
app "$next" run --rm --no-deps migrate node dist/ops-cli.js seed ||
  die "the seed failed after migrating; the live colour is untouched and runs on the new schema"

log "starting $next"
app "$next" up -d --force-recreate api worker web
wait_ready "$next" || {
  app "$next" logs --tail 80 api web >&2 || true
  app "$next" stop
  die "$next did not become ready within ${READY_TIMEOUT_SECONDS}s; the live colour is untouched"
}

log "switching traffic to $next"
switch_to "$next"
if ! smoke; then
  log "smoke test failed: switching back to $current"
  [[ "$current" != "none" ]] && switch_to "$current"
  die "the new colour failed through Caddy; it is left running for inspection"
fi

if [[ "$current" != "none" ]]; then
  log "draining $current for ${DRAIN_SECONDS}s"
  sleep "$DRAIN_SECONDS"
  app "$current" stop
fi
log "release $release is live on $next (rollback: deploy.sh --rollback)"
