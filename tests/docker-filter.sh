#!/usr/bin/env bash
# Integration test: Traefik and Sablier reach Docker only through docker-filter.
#   - neither mounts the Docker socket;
#   - what the scripts before this one did (create, sleep, wake...) needed no call the filter refuses;
#   - through Traefik's socket, creating a container, reading its files or its logs is refused, and a container's
#     details come without its environment (Purgatorium's holds ADMIN_TOKEN);
#   - an exec's command line is not in the event stream;
#   - with the filter recreated under them, Traefik and Sablier carry on: a sandbox sleeps and wakes (sablier-wake.sh).
#
# Run it from the stack's folder (where docker compose finds the stack), after the other scripts.
# Usage: bash tests/docker-filter.sh
#
# Env vars (optional):
#   FILTER_RESTART - 1 (default): also recreate the filter and run tests/sablier-wake.sh; 0: skip that part

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

here=$(cd "$(dirname "$0")" && pwd)
p9m_id=$(docker compose ps -q p9m)
[ -n "$p9m_id" ] || fail "no p9m container: run this where docker compose finds the stack"
image=$(docker inspect --format '{{.Config.Image}}' "$p9m_id")
project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$p9m_id")
filter_log() { docker compose logs --no-color --no-log-prefix docker-filter 2>/dev/null; }
# has <text> <pattern>: the text in a variable, never a pipe into grep -q (it leaves at the first match, and with
# pipefail the writer's broken pipe would fail the check)
has() { grep -q -- "$2" <<<"$1"; }

# via <traefik|sablier> <METHOD> <path>: the call as that client would make it, from a throw-away container with no
# network that mounts only that client's socket folder. Prints the status, then the body.
via() {
  docker run --rm --network none -v "${project}_docker_filter_$1:/f:ro" --entrypoint node "$image" -e '
    const http = require("http")
    const [method, path] = process.argv.slice(1)
    const req = http.request({ socketPath: "/f/docker.sock", method, path }, res => {
      let body = ""
      res.on("data", c => { body += c })
      res.on("end", () => { console.log(res.statusCode); console.log(body) })
    })
    req.on("error", e => { console.log("ERR " + e.message) })
    req.end()' "$2" "$3"
}
status_of() { head -1 <<<"$1"; }
refused() { # refused <client> <METHOD> <path> <what>
  local out; out=$(via "$1" "$2" "$3")
  [ "$(status_of "$out")" = 403 ] && pass "$1: $4 is refused" || fail "$1: $4 was not refused: ${out:0:300}"
}

echo ""
echo "=== Docker filter integration test ==="

# ── 1. No socket in Traefik and Sablier ──────────────────────────────────────
for svc in traefik sablier; do
  id=$(docker compose ps -q "$svc")
  [ -n "$id" ] || fail "no $svc container"
  mounts=$(docker inspect --format '{{range .Mounts}}{{println .Source}}{{end}}' "$id")
  if has "$mounts" 'docker\.sock$'; then fail "$svc mounts the Docker socket"; fi
  pass "$svc does not mount the Docker socket"
done
[ "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$(docker compose ps -q docker-filter)")" = none ] \
  && pass "docker-filter has no network" || fail "docker-filter has a network"

# ── 2. Nothing they needed was refused ───────────────────────────────────────
log=$(filter_log)
if has "$log" ' refused '; then
  grep ' refused ' <<<"$log" | sort | uniq -c
  fail "the filter refused calls of Traefik or Sablier (above): a rule is missing in services/dockerFilter/rules.ts, or they call more than they should"
fi
pass "the filter refused nothing so far"

# ── 3. The calls each client really makes (for the record) ───────────────────
info "calls seen so far:"
grep ' first ' <<<"$log" | sed 's/^/     /' || true

# ── 4. What Traefik's socket does not give ───────────────────────────────────
refused traefik POST /containers/create "creating a container"
refused traefik GET "/containers/$p9m_id/archive?path=/app/data" "downloading a container's files"
refused traefik GET "/containers/$p9m_id/logs?stdout=1" "reading a container's logs"
refused traefik POST "/containers/$p9m_id/exec" "running a command in a container"
refused traefik GET /images/json "listing images"
refused traefik POST "/containers/$p9m_id/stop" "stopping a container"
refused traefik GET "/containers/$p9m_id/../../images/json" "a path that climbs out"
refused sablier POST /containers/create "creating a container"
refused sablier GET "/containers/$p9m_id/archive?path=/app/data" "downloading a container's files"

# ── 5. A container's details, without its secrets ────────────────────────────
out=$(via traefik GET "/containers/$p9m_id/json")
[ "$(status_of "$out")" = 200 ] || fail "Traefik cannot read a container's details: ${out:0:300}"
has "$out" 'com.docker.compose.service' && pass "Traefik reads a container's labels" || fail "no labels in the details"
if has "$out" '"Env"\|ADMIN_TOKEN\|"Cmd"\|"Mounts"\|"Binds"'; then fail "a container's details still hold its environment, command or mounts"; fi
own=$(docker inspect "$p9m_id")
has "$own" 'ADMIN_TOKEN' || fail "the test proves nothing: Docker's own answer has no ADMIN_TOKEN"
pass "the details hold no environment, command or mounts (Docker's own answer has ADMIN_TOKEN)"
out=$(via traefik GET "/containers/json")
[ "$(status_of "$out")" = 200 ] || fail "Traefik cannot list the containers"
if has "$out" '"Command"\|"Mounts"'; then fail "the list still holds commands or mounts"; fi
pass "the list holds no command or mounts"

# ── 6. No exec in the event stream ───────────────────────────────────────────
probe="filter-probe-$$-$RANDOM"
since=$(date +%s)
docker compose exec -T p9m sh -c "true $probe" >/dev/null
sleep 2
now=$(date +%s)
own=$(docker events --since "$since" --until "$now")
has "$own" "$probe" || fail "the test proves nothing: Docker's own events hold no exec with $probe"
out=$(via traefik GET "/events?since=$since&until=$now")
[ "$(status_of "$out")" = 200 ] || fail "Traefik cannot read the events: ${out:0:300}"
if has "$out" "$probe\|exec_"; then fail "an exec's command line is in the event stream"; fi
pass "an exec's command line is not in the event stream (it is in Docker's own)"

# ── 7. The filter recreated under Traefik and Sablier ────────────────────────
if [ "${FILTER_RESTART:-1}" = 1 ]; then
  info "recreating docker-filter"
  docker compose up -d --force-recreate --no-deps --wait docker-filter >/dev/null 2>&1 \
    || { docker compose logs --no-color --tail=50 docker-filter; fail "docker-filter did not come back healthy"; }
  pass "docker-filter is healthy again"
  # A route for a new sandbox (Traefik), a stop when idle and a wake on a request (Sablier), all through the new sockets
  bash "$here/sablier-wake.sh"
  log=$(filter_log)
  if has "$log" ' refused '; then grep ' refused ' <<<"$log"; fail "the filter refused calls after it was recreated"; fi
  pass "a sandbox got its route, fell asleep and woke after the filter was recreated"
fi

echo ""
echo -e "${GREEN}=== Docker filter test passed ===${RESET}"
