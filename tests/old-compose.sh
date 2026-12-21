#!/usr/bin/env bash
# Integration test: this release with the previous release's docker-compose.yml (no p9m-executor) still runs, with
# the executor in the web's process, and says so (decision 2 of the executor split; docs/upgrading.md):
#   - the web's log has the old-compose warning at start, and GET /me gives it to the admin (server_warnings);
#   - docker-filter serves the old p9m socket, not the executor's;
#   - a sandbox is created, stopped, started and removed through the API;
#   - check-host.sh names it as insecure;
#   - with this checkout's compose files again, p9m-executor is healthy and the web warns no more.
# The stack is put back with this checkout's compose files at the end, also when a check fails.
#
# Run it from the root of the checkout the stack runs from (its .env names the compose files, COMPOSE_FILE).
# Usage: P9M_TOKEN=… bash tests/old-compose.sh
# Env vars (optional): P9M_API (http://localhost:8081), OLD_TAG (v0.23.6: the release whose compose file is used)

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

P9M_API="${P9M_API:-http://localhost:8081}"
OLD_TAG="${OLD_TAG:-v0.23.6}"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
[ -f .env ] && [ -f docker-compose.yml ] || fail "run this from the root of the checkout the stack runs from"
[ -n "$(docker compose ps -q p9m-executor)" ] || fail "no p9m-executor: start the stack with this checkout's compose files first"

A="Authorization: Bearer $P9M_TOKEN"
work=$(mktemp -d)
# In the checkout's root: the old file's relative paths (./data, ./opt/sandboxes) are the stack's own
OLD=.old-compose.yml
NAME="old$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"
FULL="p9m-$NAME"
# The overrides the e2e stack needs that fit the old file too (a hostname, Traefik's 443 on 127.0.0.1)
overrides=()
for f in tests/compose/hostname-not-id.yml tests/compose/loopback-443.yml; do
  [[ ":$(sed -n 's/^COMPOSE_FILE=//p' .env):" == *":$f:"* ]] && overrides+=(-f "$f")
done
old() { P9M_VERSION=under-test docker compose -f "$OLD" "${overrides[@]}" "$@"; }

api() { curl -s -m 600 -o "$work/body" -w '%{http_code}' -H "$A" -H 'Content-Type: application/json' "$@" || true; }
api_up() { for _ in $(seq 1 100); do curl -sf -m 5 -H "$A" "$P9M_API/sandboxes" >/dev/null 2>&1 && return 0; sleep 3; done; return 1; }
status() { curl -s -m 30 -H "$A" "$P9M_API/sandboxes/$FULL" | grep -o '"status":"[^"]*"' | head -1 | cut -d'"' -f4 || true; }
wait_status() { for _ in $(seq 1 $2); do [ "$(status)" = "$1" ] && return 0; sleep 2; done; return 1; }

put_back() {
  set +e
  info "putting the stack back with this checkout's compose files"
  curl -s -m 600 -o /dev/null -X DELETE -H "$A" "$P9M_API/sandboxes/$FULL"
  docker compose up -d --wait --remove-orphans >/dev/null 2>&1 || docker compose up -d --wait --remove-orphans
  rm -f "$OLD"; rm -rf "$work"
}

echo ""
echo "=== This release with the docker-compose.yml of $OLD_TAG ==="

git fetch -q --depth=1 origin tag "$OLD_TAG" 2>/dev/null || true
git show "$OLD_TAG:docker-compose.yml" > "$OLD" || fail "no docker-compose.yml at $OLD_TAG"
grep -q 'p9m-executor' "$OLD" && fail "the compose file of $OLD_TAG has a p9m-executor: it is not an old one"
image=$(docker inspect --format '{{.Config.Image}}' "$(docker compose ps -q p9m)")
project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$(docker compose ps -q p9m)")
# The one volume the old file makes that this checkout's does not: taken away at the end only when this run made it
OLD_VOLUME="${project}_docker_filter_p9m"
docker volume inspect "$OLD_VOLUME" >/dev/null 2>&1 && old_volume_was_there=yes || old_volume_was_there=no
docker tag "$image" ghcr.io/csakaszamok/p9m:under-test
pass "the image under test ($image) is ghcr.io/csakaszamok/p9m:under-test, for the compose file of $OLD_TAG"
trap put_back EXIT

# The executor's container is not in the old file: taken away, as the old file's up leaves it as it is
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
old up -d --wait --remove-orphans >/dev/null 2>&1 || { old ps -a; old logs --no-color --tail=80 p9m docker-filter; fail "the stack did not come up with the compose file of $OLD_TAG"; }
api_up || { old logs --no-color --tail=80 p9m; fail "the API did not answer with the compose file of $OLD_TAG"; }
[ -z "$(docker ps -q --filter label=com.docker.compose.service=p9m-executor)" ] || fail "p9m-executor still runs"
pass "the stack is up with the compose file of $OLD_TAG, without p9m-executor"

# ── The warnings ─────────────────────────────────────────────────────────────
log=$(old logs --no-color --no-log-prefix --since "$since" p9m 2>/dev/null)
warned=$(grep -c "this docker-compose.yml has no p9m-executor" <<<"$log" || true)
[ "$warned" = 1 ] || { grep -i "executor\|warning" <<<"$log" | head -20; fail "the web's log has the old-compose warning $warned times at start (once expected)"; }
pass "the web warns once at start that the compose file has no p9m-executor"
code=$(api "$P9M_API/me")
[ "$code" = 200 ] || fail "GET /me: $code"
grep -q 'this docker-compose.yml has no p9m-executor' <(jq -r '.server_warnings[]?' "$work/body") || fail "GET /me has no old-compose warning: $(head -c 300 "$work/body")"
pass "GET /me gives the admin the warning (server_warnings)"
flog=$(old logs --no-color --no-log-prefix --since "$since" docker-filter 2>/dev/null)
line=$(grep 'listening for' <<<"$flog" | tail -1)
[[ "$line" == *p9m* ]] && [[ "$line" != *executor* ]] || fail "docker-filter does not serve the old p9m socket alone: $line"
pass "docker-filter serves the old p9m socket: $line"

# ── The executor in the web's process does the work ──────────────────────────
code=$(api -X POST "$P9M_API/sandboxes" -d "{\"name\":\"$NAME\"}")
case "$code" in 2*) ;; *) fail "POST /sandboxes: $code $(head -c 300 "$work/body")";; esac
wait_status running 90 || fail "$FULL is not running: $(status)"
pass "a sandbox is made and runs"
code=$(api -X POST "$P9M_API/sandboxes/$FULL/stop"); [[ "$code" == 2* ]] || fail "stop: $code $(head -c 300 "$work/body")"
for _ in $(seq 1 60); do st=$(status); [ -n "$st" ] && [ "$st" != running ] && break; sleep 2; done
[ "$(status)" != running ] || fail "$FULL did not stop: $(status)"
pass "it stops"
code=$(api -X POST "$P9M_API/sandboxes/$FULL/start"); [[ "$code" == 2* ]] || fail "start: $code $(head -c 300 "$work/body")"
wait_status running 90 || fail "$FULL did not start again: $(status)"
pass "it starts again"
code=$(api -X DELETE "$P9M_API/sandboxes/$FULL"); [[ "$code" == 2* ]] || fail "delete: $code $(head -c 300 "$work/body")"
for _ in $(seq 1 60); do [ "$(curl -s -m 30 -o /dev/null -w '%{http_code}' -H "$A" "$P9M_API/sandboxes/$FULL")" = 404 ] && break; sleep 2; done
[ "$(curl -s -m 30 -o /dev/null -w '%{http_code}' -H "$A" "$P9M_API/sandboxes/$FULL")" = 404 ] || fail "$FULL is still there"
pass "it is removed"

# ── check-host.sh ────────────────────────────────────────────────────────────
out=$(sudo -E bash check-host.sh 2>&1 || true)
grep -q 'docker-compose.yml without p9m-executor: the web service holds Docker access' <<<"$out" \
  && pass "check-host.sh names it as insecure" || { tail -40 <<<"$out"; fail "check-host.sh does not name the compose file without p9m-executor"; }

# ── Back with this checkout's compose files ──────────────────────────────────
trap - EXIT
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
put_back
[ "$(docker inspect --format '{{.State.Health.Status}}' "$(docker compose ps -q p9m-executor)" 2>/dev/null)" = healthy ] \
  || fail "p9m-executor is not healthy after the stack is back"
api_up || fail "the API did not come back"
if docker compose logs --no-color --no-log-prefix --since "$since" p9m 2>/dev/null | grep -q 'this docker-compose.yml has no p9m-executor'; then
  fail "the web still warns about the compose file after the stack is back"
fi
pass "back with this checkout's compose files: p9m-executor is healthy, the web warns no more"
if [ "$old_volume_was_there" = no ] && docker volume inspect "$OLD_VOLUME" >/dev/null 2>&1; then
  owner=$(docker volume inspect --format '{{index .Labels "com.docker.compose.project"}}' "$OLD_VOLUME")
  if [ "$owner" = "$project" ]; then
    docker volume rm "$OLD_VOLUME" >/dev/null && info "the old file's volume $OLD_VOLUME taken away" || fail "the old file's volume $OLD_VOLUME could not be taken away"
  else info "left $OLD_VOLUME alone: it is project ${owner:-none}'s, not $project's"; fi
fi

echo ""
echo -e "${GREEN}All old-compose checks passed${RESET}"
