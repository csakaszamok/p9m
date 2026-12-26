#!/usr/bin/env bash
# Integration test: this release with 0.25.1's docker-compose.yml, which has no login service, is refused, and nothing is
# lost by it (docs/upgrading.md):
#   - docker compose up -d fails, the one-shots' log says what to do, and Purgatorium does not run;
#   - nothing in data/ changes, and a running sandbox is not touched;
#   - its app does not answer meanwhile: Traefik has who may open it from the web, and does not open it without;
#   - check-host.sh names the file as insecure;
#   - data of a version more than one minor older is refused by this release's own files the same way: by its record, and
#     without one (from before 0.25.0), with nothing changed, and so is a newer version's; with data/executor as a link to elsewhere it is not;
#   - on a Docker that says it is 25.0.5 (a stub before docker-filter) this release's own files are refused the same way;
#   - 0.26.1's docker-compose.yml, which does not say that some services are root, is refused the same way;
#   - with this checkout's compose files again all is back: the sandbox, its app, the access tokens.
# The stack is put back with this checkout's compose files at the end, also when a check fails.
#
# Run it from the root of the checkout the stack runs from (its .env names the compose files, COMPOSE_FILE).
# Usage: P9M_TOKEN=… bash tests/old-compose.sh
# Env vars (optional): P9M_API (http://localhost:8081), OLD_TAG (v0.25.1: the release whose compose file is used),
#   HOST_DOMAIN (lvh.me), TRAEFIK_URL (http://localhost)

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

P9M_API="${P9M_API:-http://localhost:8081}"
OLD_TAG="${OLD_TAG:-v0.25.1}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
[ -f .env ] && [ -f docker-compose.yml ] || fail "run this from the root of the checkout the stack runs from"
[ -n "$(docker compose ps -q p9m-executor)" ] || fail "no p9m-executor: start the stack with this checkout's compose files first"

A="Authorization: Bearer $P9M_TOKEN"
NO_LOGIN='this docker-compose.yml is from before 0.26.0: it has no p9m-login'
# Its one-shots would run as the image's own user, and could not do their work
USERS_TAG=v0.26.1
NO_USERS='FATAL: this docker-compose.yml is from before 0.27.0: it does not say which of its services are root'
work=$(mktemp -d)
# In the checkout's root: the old file's relative paths (./data, ./opt/sandboxes) are the stack's own
OLD=.old-compose.yml
. tests/sandbox-exec.sh   # name_of, unnamed
# For what this script makes itself; the sandbox is named by the server (FULL, from the create's answer)
NAME="old$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"
FULL=''
# The overrides the e2e stack needs that fit the old file too (a hostname, Traefik's 443 on 127.0.0.1)
overrides=()
for f in tests/compose/hostname-not-id.yml tests/compose/loopback-443.yml; do
  [[ ":$(sed -n 's/^COMPOSE_FILE=//p' .env):" == *":$f:"* ]] && overrides+=(-f "$f")
done
old() { P9M_VERSION=under-test docker compose -f "$OLD" "${overrides[@]}" "$@"; }

api() { curl -s -m 600 -o "$work/body" -w '%{http_code}' -H "$A" -H 'Content-Type: application/json' "$@" || true; }
api_up() { for _ in $(seq 1 100); do curl -sf -m 5 -H "$A" "$P9M_API/sandboxes" >/dev/null 2>&1 && return 0; sleep 3; done; return 1; }
status() { curl -s -m 30 -H "$A" "$P9M_API/sandboxes/$FULL" | grep -o '"status":"[^"]*"' | head -1 | cut -d'"' -f4 || true; }
wait_status() { for _ in $(seq 1 "$2"); do [ "$(status)" = "$1" ] && return 0; sleep 2; done; return 1; }
# The sandbox's containers: id, since when, running or not. The same line later: neither restarted nor made anew
containers() { docker ps -aq --no-trunc --filter "label=com.docker.compose.project=$FULL" | sort | xargs -r docker inspect --format '{{.Id}} {{.State.StartedAt}} {{.State.Status}}'; }
# The containers of the sandbox that have a Sablier session, one a line (as tests/partial-session.sh)
sessions() {
  docker compose exec -T p9m node -e 'fetch("http://sablier:10000/metrics").then(r=>r.text()).then(t=>console.log(t.split("\n").filter(l=>l.startsWith("sablier_session_expires_at")&&l.includes(`group="${process.argv[1]}"`)).map(l=>/instance="([^"]*)"/.exec(l)[1]).join("\n")))' "$FULL" 2>/dev/null | sort || true
}
# As on a server in use: the create answers before Purgatorium could open the session, which needs the sandbox's router.
# Without one for each container, Sablier would stop the sandbox when the old file restarts it
wait_sessions() {
  local names='' have=''
  for _ in $(seq 1 90); do
    names=$(docker ps -a --filter "label=com.docker.compose.project=$FULL" --format '{{.Names}}' | sort); have=$(sessions)
    [ -n "$names" ] && [ "$have" = "$names" ] && return 0
    sleep 2
  done
  fail "Sablier has no session for every container of $FULL after 3 minutes: has '$(tr '\n' ' ' <<<"$have")', wanted '$(tr '\n' ' ' <<<"$names")'"
}
app() { curl -s -m 10 -H "Host: ${FULL#p9m-}-inner-http-echo-port5678.$HOST_DOMAIN" "$TRAEFIK_URL/" 2>/dev/null | head -c 5 || true; }
wait_app() { local t; t=$(date +%s); until [ "$(app)" = hello ]; do [ $(( $(date +%s) - t )) -lt "$1" ] || return 1; sleep 2; done; }
# All of data/: names, kinds, owners, modes, and what is in the files
data_sum() { sudo sh -c 'cd data && { find . -printf "%p %y %U:%G %m %l\n" | LC_ALL=C sort; find . -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum; }'; }

# The record and the folder that the last part takes away
data_back() {
  [ ! -e "$work/version.json" ] || sudo cp -p "$work/version.json" data/executor/version.json
  ! sudo test -e data/executor/.copies-aside || { sudo mv data/executor/.copies-aside data/executor/copies; sudo chmod 750 data/executor; }
  ! sudo test -L data/executor || { sudo rm data/executor; sudo mv .executor-elsewhere data/executor; }
}
put_back() {
  set +e
  data_back
  [ -z "${stub:-}" ] || docker rm -f "$stub" >/dev/null 2>&1
  info "putting the stack back with this checkout's compose files"
  docker compose up -d --wait --remove-orphans >/dev/null 2>&1 || docker compose up -d --wait --remove-orphans
  rm -f "$OLD"
}
cleanup() {
  put_back
  api_up
  [ -z "$FULL" ] || curl -s -m 600 -o /dev/null -X DELETE -H "$A" "$P9M_API/sandboxes/$FULL"
  rm -rf "$work"
}

echo ""
echo "=== This release with the docker-compose.yml of $OLD_TAG ==="

git fetch -q --depth=1 origin tag "$OLD_TAG" 2>/dev/null || true
git show "$OLD_TAG:docker-compose.yml" > "$OLD" || fail "no docker-compose.yml at $OLD_TAG"
grep -q 'p9m-executor-data' "$OLD" && ! grep -q 'p9m-login' "$OLD" || fail "the compose file of $OLD_TAG is not one with p9m-executor-data and without p9m-login"
image=$(docker inspect --format '{{.Config.Image}}' "$(docker compose ps -q p9m)")
project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$(docker compose ps -q p9m)")
docker tag "$image" ghcr.io/csakaszamok/p9m:under-test
pass "the image under test ($image) is ghcr.io/csakaszamok/p9m:under-test, for the compose file of $OLD_TAG"
trap cleanup EXIT

code=$(api -X POST "$P9M_API/sandboxes" -d '{"template":"starter","idle_timeout":"2h"}')
case "$code" in 2*|4*) ;; *) unnamed "the create ($code)";; esac
case "$code" in 2*) ;; *) fail "POST /sandboxes: $code $(head -c 300 "$work/body")";; esac
FULL=$(name_of "$(cat "$work/body")") || { FULL=''; unnamed "the create"; fail "the create's answer has no name"; }
wait_status running 90 || fail "$FULL is not running: $(status)"
wait_app 180 || fail "the app of $FULL never answered"
code=$(api -X POST "$P9M_API/tokens" -d "{\"name\":\"$NAME\"}"); [ "$code" = 201 ] || fail "POST /tokens: $code $(head -c 300 "$work/body")"
token=$(jq -r .token "$work/body")
token_works() { [ "$(curl -s -m 30 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "$P9M_API/sandboxes/$FULL" || true)" = 200 ]; }
token_works || fail "the token just made does not work"
wait_sessions; before=$(containers)
pass "a sandbox runs ($(wc -l <<<"$before") containers), each with a Sablier session"

# ── The old file ─────────────────────────────────────────────────────────────
# Who writes data/ is stopped first: what changes from here on, the refused start changed
docker compose stop p9m p9m-login p9m-executor p9m-inner >/dev/null 2>&1 || fail "docker compose stop"
data_sum > "$work/data-before"
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
if old up -d --remove-orphans > "$work/up" 2>&1; then cat "$work/up"; fail "docker compose up -d goes through with the compose file of $OLD_TAG"; fi
# They start side by side, and compose ends at the first that fails: the other may still be on its way, or not started
told=''
for s in p9m-web-data p9m-executor-data; do
  for _ in $(seq 1 30); do is=$(docker inspect --format '{{.State.Status}}' "$(old ps -aq "$s")" 2>/dev/null || true); [ "$is" = running ] || break; sleep 1; done
  [ "$is" != created ] || { info "$s was not started any more"; continue; }
  log=$(old logs --no-color --no-log-prefix --since "$since" "$s" 2>/dev/null)
  grep -qF "$NO_LOGIN" <<<"$log" || { cat "$work/up"; old ps -a; fail "$s ($is) does not say what to do: $(tail -5 <<<"$log")"; }
  told="$told $s"
done
[ -n "$told" ] || { cat "$work/up"; old ps -a; fail "no one-shot ran"; }
pass "docker compose up -d fails, and the log says what to do:$told"
for s in p9m p9m-executor p9m-login p9m-inner; do
  [ -z "$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$s")" ] || fail "$s runs with the compose file of $OLD_TAG"
done
curl -s -m 5 -o /dev/null "$P9M_API/" && fail "the web answers with the compose file of $OLD_TAG"
data_sum > "$work/data-after"
cmp -s "$work/data-before" "$work/data-after" || fail "data/ changed although the start was refused: $(diff "$work/data-before" "$work/data-after" | head -20)"
pass "Purgatorium does not run, and nothing in data/ changed: no name, owner, mode or content"
[ "$(containers)" = "$before" ] || { echo "before:"; echo "$before"; echo "now:"; containers; fail "the running sandbox's containers changed"; }
[ "$(app)" != hello ] || fail "the sandbox's app is open although nothing says who may open it"
pass "the sandbox runs on, its containers untouched; its app does not answer"
out=$(sudo -E bash check-host.sh 2>&1 || true)
grep -q 'docker-compose.yml without p9m-login: .*does not start with it' <<<"$out" \
  && pass "check-host.sh names it as insecure" || { tail -40 <<<"$out"; fail "check-host.sh does not name the compose file without p9m-login"; }

# ── The file of 0.26.1 ───────────────────────────────────────────────────────
git fetch -q --depth=1 origin tag "$USERS_TAG" 2>/dev/null || true
git show "$USERS_TAG:docker-compose.yml" > "$OLD" || fail "no docker-compose.yml at $USERS_TAG"
grep -q 'P9M_COMPOSE: "0.26"' "$OLD" && ! grep -q 'user: "0:0"' "$OLD" || fail "the compose file of $USERS_TAG is not one that says 0.26 and names no root service"
data_sum > "$work/data-before"
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
if old up -d --remove-orphans > "$work/up" 2>&1; then cat "$work/up"; fail "docker compose up -d goes through with the compose file of $USERS_TAG"; fi
# The only one-shot that waits for no other
ended() { for _ in $(seq 1 30); do is=$(docker inspect --format '{{.State.Status}}' "$(old ps -aq p9m-executor-data)" 2>/dev/null || true); [ "$is" = running ] || break; sleep 1; done; }
ended
# Compose ends at the first that fails, which may be docker-filter: then it is started by itself, since no other can say it
if [ "$is" = created ]; then
  info "p9m-executor-data was not started any more: now by itself"
  old up -d --no-deps p9m-executor-data >> "$work/up" 2>&1 || true
  ended
fi
log=$(old logs --no-color --no-log-prefix --since "$since" p9m-executor-data 2>/dev/null)
grep -qF "$NO_USERS" <<<"$log" || { cat "$work/up"; old ps -a; fail "p9m-executor-data ($is) does not say what to do: $(tail -5 <<<"$log")"; }
for s in p9m p9m-executor p9m-login p9m-inner; do
  [ -z "$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$s")" ] || fail "$s runs with the compose file of $USERS_TAG"
done
data_sum > "$work/data-after"
cmp -s "$work/data-before" "$work/data-after" || fail "data/ changed although the compose file of $USERS_TAG was refused: $(diff "$work/data-before" "$work/data-after" | head -20)"
[ "$(containers)" = "$before" ] || fail "the running sandbox's containers changed with the compose file of $USERS_TAG"
pass "the docker-compose.yml of $USERS_TAG is refused: the log says what to do, nothing in data/ and no sandbox changed"

# ── Data of a version too old, or newer ────────────────────────────────────────────────
# Its record, as the executor writes it, and what 0.25 makes at each start and 0.24 did not
REC=data/executor/version.json
sudo test -s "$REC" || fail "the start before this test recorded no version in $REC"
sudo cp -p "$REC" "$work/version.json"
refused_data() { # refused_data <what> <what the log names>
  local since is log
  data_sum > "$work/data-before"
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  if docker compose up -d --remove-orphans > "$work/up" 2>&1; then cat "$work/up"; fail "docker compose up -d goes through with $1"; fi
  for _ in $(seq 1 30); do is=$(docker inspect --format '{{.State.Status}}' "$(docker compose ps -aq p9m-executor-data)" 2>/dev/null || true); [ "$is" = running ] || break; sleep 1; done
  log=$(docker compose logs --no-color --no-log-prefix --since "$since" p9m-executor-data 2>/dev/null)
  grep -q "^FATAL: data/ is from .*$2.*can simply be started again" <<<"$log" || { cat "$work/up"; docker compose ps -a; fail "$1: the log does not say what to do: $(tail -5 <<<"$log")"; }
  for s in p9m p9m-executor p9m-login; do [ -z "$(docker compose ps -q --status running "$s")" ] || fail "$s runs with $1"; done
  data_sum > "$work/data-after"
  cmp -s "$work/data-before" "$work/data-after" || fail "data/ changed although $1 was refused: $(diff "$work/data-before" "$work/data-after" | head -20)"
  [ "$(containers)" = "$before" ] || fail "the running sandbox's containers changed with $1"
  out=$(sudo -E bash check-host.sh 2>&1 || true)
  grep -q "data/ is from .*does not start with it" <<<"$out" || { tail -40 <<<"$out"; fail "check-host.sh does not name $1"; }
  pass "$1 is refused: the log and check-host.sh say so, nothing in data/ and no sandbox changed"
}
echo '{"version":"0.1.0"}' | sudo tee "$REC" >/dev/null
refused_data "data recorded as 0.1.0's" 'Purgatorium 0\.1\.0,.*newest 0\.2 '
echo '{"version":"99.0.0"}' | sudo tee "$REC" >/dev/null
refused_data "data of a newer version" 'Purgatorium 99\.0\.0, newer than this one.*no way back'
# 0700: as 0.24 leaves the folder
sudo sh -c "rm '$REC' && mv data/executor/copies data/executor/.copies-aside && chmod 700 data/executor"
refused_data "data from before 0.25.0" 'before 0\.25\.0,.*newest 0\.25 '
data_back

# On another disk: only p9m-executor-data sees it, and p9m-login-data takes its word
sudo sh -c 'mv data/executor .executor-elsewhere && ln -s "$PWD/.executor-elsewhere" data/executor'
docker compose run --rm -T p9m-login-data > "$work/up" 2>&1 || { cat "$work/up"; docker compose logs --no-color --tail 5 p9m-executor-data; fail "with data/executor as a link the one-shots refuse"; }
data_back
pass "with data/executor as a link to another folder the start is not refused"

# ── A Docker that is too old ─────────────────────────────────────────────────
# Docker itself stays: docker-filter gets another socket, which answers /version as 25.0.5 does and passes on the rest
stub="p9m-old-docker-$NAME"
mkdir "$work/sock"
docker run -d --name "$stub" --network none --user 0:0 -v /var/run/docker.sock:/real.sock -v "$work/sock:/sock" --entrypoint node "$image" -e '
  const http = require("http"), fs = require("fs")
  const server = http.createServer((q, r) => {
    if (/^(\/v[0-9.]+)?\/version$/.test(q.url)) { r.setHeader("content-type", "application/json"); return r.end(JSON.stringify({ Version: "25.0.5", ApiVersion: "1.44", MinAPIVersion: "1.24" })) }
    const on = http.request({ socketPath: "/real.sock", method: q.method, path: q.url, headers: q.headers, agent: false }, a => { r.writeHead(a.statusCode, a.headers); r.flushHeaders(); a.pipe(r) })
    on.on("error", () => r.destroy()); r.on("close", () => on.destroy()); q.pipe(on)
  })
  server.requestTimeout = 0
  server.listen("/sock/docker.sock", () => fs.chmodSync("/sock/docker.sock", 0o666))' >/dev/null || fail "the stub before Docker does not start"
for _ in $(seq 1 30); do [ ! -S "$work/sock/docker.sock" ] || break; sleep 1; done
[ -S "$work/sock/docker.sock" ] || { docker logs "$stub"; fail "the stub before Docker does not listen"; }
printf 'services:\n  docker-filter:\n    volumes:\n      - %s:/var/run/docker.sock\n' "$work/sock/docker.sock" > "$work/old-docker.yml"
files=$(sed -n 's/^COMPOSE_FILE=//p' .env | tail -1)
on_old_docker() { COMPOSE_FILE="${files:-docker-compose.yml}:$work/old-docker.yml" docker compose "$@"; }
docker compose stop p9m p9m-login p9m-executor >/dev/null 2>&1 || fail "docker compose stop"
data_sum > "$work/data-before"
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
if on_old_docker up -d --remove-orphans > "$work/up" 2>&1; then cat "$work/up"; fail "docker compose up -d goes through on Docker 25.0.5"; fi
log=$(on_old_docker logs --no-color --no-log-prefix --since "$since" p9m-engine 2>/dev/null)
grep -q '^FATAL: this is Docker Engine 25\.0\.5 .*nothing was changed.*then docker compose up -d' <<<"$log" || { cat "$work/up"; on_old_docker ps -a; fail "p9m-engine does not say what to do: $(tail -5 <<<"$log")"; }
for s in p9m p9m-executor p9m-login; do [ -z "$(on_old_docker ps -q --status running "$s")" ] || fail "$s runs on Docker 25.0.5"; done
data_sum > "$work/data-after"
cmp -s "$work/data-before" "$work/data-after" || fail "data/ changed although Docker 25.0.5 was refused: $(diff "$work/data-before" "$work/data-after" | head -20)"
[ "$(containers)" = "$before" ] || fail "the running sandbox's containers changed on Docker 25.0.5"
pass "Docker 25.0.5 is refused: the log says so, nothing in data/ and no sandbox changed"

put_back
set -e
api_up || { docker compose logs --no-color --tail=40 p9m p9m-login; fail "the API did not come back"; }
[ "$(containers)" = "$before" ] || fail "the running sandbox's containers changed when the stack was put back"
wait_status running 30 || fail "$FULL is not running after the stack is back: '$(status)'"
token_works || fail "the access token of before does not work"
wait_app 60 || fail "the app does not answer after the stack is back"
pass "with this checkout's compose files all is back: the sandbox, its app and the access token"

curl -s -m 30 -o /dev/null -X DELETE -H "Authorization: Bearer $token" "$P9M_API/tokens/self"
code=$(api -X DELETE "$P9M_API/sandboxes/$FULL"); [[ "$code" == 2* ]] || fail "delete: $code $(head -c 300 "$work/body")"
for _ in $(seq 1 60); do [ "$(api "$P9M_API/sandboxes/$FULL")" = 404 ] && break; sleep 2; done
[ "$(api "$P9M_API/sandboxes/$FULL")" = 404 ] || fail "$FULL is still there"
pass "it is removed"
trap - EXIT
rm -rf "$work"
echo ""
echo -e "${GREEN}All old-compose checks passed${RESET}"
