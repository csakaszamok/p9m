#!/usr/bin/env bash
# Integration test: a running sandbox on an older foxglove image moves to the runtime's image at Purgatorium's start,
# and its app comes back (on sysbox: the sandbox's dockerd and its data move to a new Docker). Made as before the
# egress firewall (no gateway, no egress.json), it is put behind its gateway in the same step, in monitor mode with
# private addresses open (services/egress/migration.ts).
#
# Usage: bash tests/image-migration.sh
#
# Env vars (all optional):
#   P9M_API     - default http://localhost:8081
#   P9M_TOKEN   - default abc123
#   HOST_DOMAIN - default lvh.me
#   TRAEFIK_URL - default http://localhost  (requests are sent here with a Host header)
#   OLD_TAG     - default 0.11.0  (the foxglove version the sandbox is put back on)
#   DEADLINE    - default 180  (seconds for each wait)

set -euo pipefail

P9M_API="${P9M_API:-http://localhost:8081}"
P9M_TOKEN="${P9M_TOKEN:-abc123}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"
OLD_TAG="${OLD_TAG:-0.11.0}"
DEADLINE="${DEADLINE:-180}"

pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; exit 1; }

NAME="im$(printf '%x' $((RANDOM * RANDOM)) | tail -c 6)"
ECHO_HOST="$NAME-inner-http-echo-port5678.$HOST_DOMAIN"
FULL=""
cleanup() { [ -z "$FULL" ] || curl -sf -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL" >/dev/null || true; }
trap cleanup EXIT

# Waits until the command succeeds; $1 says what for
wait_for() {
  local what=$1; shift
  local end=$((SECONDS + DEADLINE))
  until "$@"; do
    [ "$SECONDS" -lt "$end" ] || fail "$what: not within ${DEADLINE}s"
    sleep 3
  done
  pass "$what"
}
app_answers() { curl -s -m 5 -H "Host: $ECHO_HOST" "$TRAEFIK_URL/" | grep -q hello; }
image() { docker inspect -f '{{.Config.Image}}' "$FULL" 2>/dev/null; }
api_up() { curl -sf -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes"; }
on_old_image() { [[ "$(image)" == *":$OLD_TAG-"* ]]; }
moved() { local i; i=$(image); [[ "$i" == *"/foxglove:"* && "$i" != *":$OLD_TAG-"* ]]; }

FULL=$(curl -sf -X POST -H "Content-Type: application/json" -H "Authorization: Bearer $P9M_TOKEN" \
  -d "{\"name\":\"$NAME\",\"template\":\"starter\"}" "$P9M_API/sandboxes" | jq -r .name)
[ -n "$FULL" ] && [ "$FULL" != null ] || fail "POST /sandboxes"
NEW_IMAGE=$(image)
wait_for "the app answers on $NEW_IMAGE" app_answers

# As a sandbox made by an older Purgatorium: no egress gateway and no egress.json (taken off with Purgatorium's own
# code), the older image, no stop grace period, no SLEEP_PRUNE. Taken down first, as the migration does: its network
# goes from the gateway's internal macvlan back to a bridge, which compose does not change in place
docker compose exec -T p9m-executor node_modules/.bin/tsx -e "(async () => {
  const fs = await import('node:fs'), yaml = (await import('js-yaml')).default
  const { sandboxDir } = await import('./services/sandboxPaths'), { withoutGateway } = await import('./services/egress/compose')
  const dir = sandboxDir('$FULL'), f = dir + '/docker-compose.yml', doc = yaml.load(fs.readFileSync(f, 'utf8'))
  withoutGateway(doc, '$FULL'); fs.writeFileSync(f, yaml.dump(doc, { lineWidth: -1 })); fs.rmSync(dir + '/egress.json', { force: true })
})().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1) })" || fail "taking its gateway off"
docker compose exec -T p9m-executor sh -c "f=\$(ls -d /opt/sandboxes/*/$FULL)/docker-compose.yml
  sed -i -E 's|(/foxglove:)[0-9.]+-|\1$OLD_TAG-|; /^ *stop_grace_period:/d; /^ *SLEEP_PRUNE:/d' \"\$f\" && docker compose -f \"\$f\" down --remove-orphans && docker compose -f \"\$f\" up -d --pull missing"
[ -z "$(docker ps -aq --filter "name=^$FULL-egress\$")" ] || fail "its gateway container is still there"
pass "made as before the egress firewall: no gateway, no egress.json"
wait_for "the sandbox runs the older image" on_old_image
wait_for "the app answers on the older image" app_answers

docker compose restart p9m-executor p9m
wait_for "Purgatorium is back" api_up
wait_for "the sandbox moved to a newer image" moved
[ "$(image)" = "$NEW_IMAGE" ] || fail "moved to $(image), not $NEW_IMAGE"
wait_for "the app answers after the move" app_answers
# The move also gave the container the stop time and the setting the inner Docker's cleaning needs
WANT_GRACE=180; [[ "$NEW_IMAGE" == *-qemu ]] && WANT_GRACE=240
GRACE=$(docker inspect -f '{{.Config.StopTimeout}}' "$FULL")
[ "$GRACE" = "$WANT_GRACE" ] || fail "the sandbox container's StopTimeout is $GRACE after the move, expected $WANT_GRACE"
PRUNE_ENV=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$FULL" | grep -xE 'SLEEP_PRUNE=(on|off)' || true)
[ -n "$PRUNE_ENV" ] || fail "no SLEEP_PRUNE in the sandbox container's environment after the move"
pass "stop timeout ${GRACE}s and $PRUNE_ENV after the move"
docker exec "$FULL" docker ps --format '{{.Names}} {{.Status}}'
# sed reads all of it: head ends at the first line, and this script with it when runc writes the next (pipefail)
docker exec "$FULL" runc --version | sed -n 1p
# Behind its gateway, in the same step: the rules of a sandbox moved, so that nothing it reached before stops working
[ "$(docker inspect -f '{{.State.Status}}' "$FULL-egress" 2>&1)" = running ] || fail "no running gateway after the move: $(docker inspect -f '{{.State.Status}}' "$FULL-egress" 2>&1)"
RULES=$(docker compose exec -T p9m-executor sh -c "cat \$(ls -d /opt/sandboxes/*/$FULL)/egress.json" | jq -c '{mode, privateOpen, baseList, gateway}')
[ "$RULES" = '{"mode":"monitor","privateOpen":true,"baseList":true,"gateway":true}' ] || fail "egress.json after the move: $RULES"
FILTERED=$(curl -sf -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL/egress" | jq -r .filtered)
[ "$FILTERED" = yes ] || fail "GET egress says filtered: $FILTERED"
pass "behind its gateway, in monitor mode with private addresses open"
pass "moved from $OLD_TAG to $NEW_IMAGE"
