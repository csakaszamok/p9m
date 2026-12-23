#!/usr/bin/env bash
# Integration test: this release with a docker-compose.yml from before the executor (0.23.9's) is refused, and nothing
# is lost by it (docs/upgrading.md):
#   - p9m stops with a sentence that says what to do, as its log's last line, and starts again no more than once a minute;
#   - nothing in data/ is written meanwhile, and no Docker work is done by the web;
#   - docker-filter is healthy (else compose would start neither Traefik and Sablier nor p9m), Traefik and Sablier run;
#   - a running sandbox with a Sablier session keeps running until that ends, its containers neither restarted nor made
#     anew by the change of files (which restarts Sablier: at its start it stops what it has no session for);
#   - check-host.sh names the file as insecure;
#   - with this checkout's compose files again Purgatorium starts, with the same data and the same sandbox.
# Then the same with 0.25.0's, which has the executor but no login service: docker compose up -d fails, both one-shots say
# what to do, nothing in data/ changes, the running sandbox is not touched and its app answers (Traefik is started before
# the refusal ends the start), check-host.sh names the file, and with this checkout's files all is back, access tokens
# included.
# The stack is put back with this checkout's compose files at the end, also when a check fails.
#
# Run it from the root of the checkout the stack runs from (its .env names the compose files, COMPOSE_FILE).
# Usage: P9M_TOKEN=… bash tests/old-compose.sh
# Env vars (optional): P9M_API (http://localhost:8081), OLD_TAG (v0.23.9: the release whose compose file is used),
#   OLD_LOGIN_TAG (v0.25.0: the same for the second part), HOST_DOMAIN (lvh.me), TRAEFIK_URL (http://localhost)

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

P9M_API="${P9M_API:-http://localhost:8081}"
OLD_TAG="${OLD_TAG:-v0.23.9}"
OLD_LOGIN_TAG="${OLD_LOGIN_TAG:-v0.25.0}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
[ -f .env ] && [ -f docker-compose.yml ] || fail "run this from the root of the checkout the stack runs from"
[ -n "$(docker compose ps -q p9m-executor)" ] || fail "no p9m-executor: start the stack with this checkout's compose files first"

A="Authorization: Bearer $P9M_TOKEN"
SENTENCE='this docker-compose.yml is from before 0.24.0: it has no p9m-executor'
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
app() { curl -s -m 10 -H "Host: $NAME-inner-http-echo-port5678.$HOST_DOMAIN" "$TRAEFIK_URL/" 2>/dev/null | head -c 5 || true; }
wait_app() { local t; t=$(date +%s); until [ "$(app)" = hello ]; do [ $(( $(date +%s) - t )) -lt "$1" ] || return 1; sleep 2; done; }
# All of data/: names, kinds, owners, modes, and what is in the files
data_sum() { sudo sh -c 'cd data && { find . -printf "%p %y %U:%G %m %l\n" | LC_ALL=C sort; find . -type f -print0 | LC_ALL=C sort -z | xargs -0 -r sha256sum; }'; }
weblog() { old logs --no-color --no-log-prefix --since "$since" p9m 2>/dev/null; }
said() { weblog | grep -cF "$SENTENCE" || true; }

put_back() {
  set +e
  info "putting the stack back with this checkout's compose files"
  docker compose up -d --wait --remove-orphans >/dev/null 2>&1 || docker compose up -d --wait --remove-orphans
  rm -f "$OLD"
}
cleanup() {
  put_back
  api_up
  curl -s -m 600 -o /dev/null -X DELETE -H "$A" "$P9M_API/sandboxes/$FULL"
  rm -rf "$work"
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
trap cleanup EXIT

code=$(api -X POST "$P9M_API/sandboxes" -d "{\"name\":\"$NAME\",\"template\":\"starter\",\"idle_timeout\":\"2h\"}")
case "$code" in 2*) ;; *) fail "POST /sandboxes: $code $(head -c 300 "$work/body")";; esac
wait_status running 90 || fail "$FULL is not running: $(status)"
wait_app 180 || fail "the app of $FULL never answered"
code=$(api -X POST "$P9M_API/tokens" -d "{\"name\":\"$NAME\"}"); [ "$code" = 201 ] || fail "POST /tokens: $code $(head -c 300 "$work/body")"
token=$(jq -r .token "$work/body")
token_works() { [ "$(curl -s -m 30 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $token" "$P9M_API/sandboxes/$FULL" || true)" = 200 ]; }
token_works || fail "the token just made does not work"
wait_sessions
before=$(containers)
pass "a sandbox runs ($(wc -l <<<"$before") containers), each with a Sablier session"

# ── The old file ─────────────────────────────────────────────────────────────
# The executor's container is not in the old file: taken away. Not --wait: p9m is not to come up
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
old up -d --remove-orphans > "$work/up" 2>&1 || { info "docker compose up -d says:"; tail -5 "$work/up"; }
for _ in $(seq 1 60); do [ "$(said)" -ge 1 ] && break; sleep 2; done
[ "$(said)" -ge 1 ] || { cat "$work/up"; old ps -a; old logs --no-color --tail=60 p9m docker-filter; fail "p9m's log does not say what to do"; }
last=$(weblog | grep -v '^[[:space:]]*$' | tail -1)
[[ "$last" == *"$SENTENCE"*"docker-compose.yml, then docker compose up -d (docs: Upgrading)"* ]] || { weblog | tail -20; fail "the sentence is not the last line of p9m's log: $last"; }
pass "p9m says what to do, and its log ends with it"
[ -z "$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=p9m-executor)" ] || fail "p9m-executor still runs"
curl -s -m 5 -o /dev/null "$P9M_API/" && fail "the web answers with the compose file of $OLD_TAG"
pass "the web does not answer"

for _ in $(seq 1 40); do [ "$(docker inspect --format '{{.State.Health.Status}}' "$(old ps -q docker-filter)")" = healthy ] && break; sleep 2; done
[ "$(docker inspect --format '{{.State.Health.Status}}' "$(old ps -q docker-filter)")" = healthy ] || { old logs --no-color --tail=30 docker-filter; fail "docker-filter is not healthy"; }
line=$(old logs --no-color --no-log-prefix --since "$since" docker-filter 2>/dev/null | grep 'listening for' | tail -1)
[[ "$line" == *traefik* && "$line" == *sablier* && "$line" != *p9m* && "$line" != *executor* ]] || fail "docker-filter does not serve Traefik and Sablier alone: $line"
for s in traefik sablier; do
  [ "$(docker inspect --format '{{.State.Status}}' "$(old ps -aq "$s")")" = running ] || { cat "$work/up"; fail "$s does not run"; }
done
pass "docker-filter is healthy and serves Traefik and Sablier only; both run"

# ── It starts again and again: slowly, and writes nothing ────────────────────
started=$(docker inspect --format '{{.State.StartedAt}}' "$(old ps -aq p9m)")
info "waiting 100 s: p9m starts again meanwhile"
sleep 100
n=$(said)
[ "$n" -ge 2 ] && [ "$n" -le 4 ] || { weblog | tail -40; fail "p9m said it $n times in about 100 s (2 to 4 expected)"; }
lines=$(weblog | wc -l)
[ "$lines" -le 100 ] || { weblog | tail -40; fail "p9m wrote $lines lines meanwhile"; }
pass "p9m stopped and started again, $n times in all, $lines lines in its log"
written=$(sudo find data -type f -newermt "$started")
[ -z "$written" ] || fail "written in data/ although p9m refused to start: $written"
pass "nothing in data/ was written"
[ "$(containers)" = "$before" ] || { echo "before:"; echo "$before"; echo "now:"; containers; old logs --no-color --no-log-prefix --since "$since" sablier 2>/dev/null | grep -F "$FULL" | tail -10 || true; fail "the running sandbox's containers changed"; }
pass "the sandbox runs on in its session, its containers untouched"

# ── check-host.sh ────────────────────────────────────────────────────────────
out=$(sudo -E bash check-host.sh 2>&1 || true)
grep -q 'docker-compose.yml without p9m-executor: .*does not start with it' <<<"$out" \
  && pass "check-host.sh names it as insecure" || { tail -40 <<<"$out"; fail "check-host.sh does not name the compose file without p9m-executor"; }

# ── Back with this checkout's compose files ──────────────────────────────────
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
put_back
set -e
[ "$(docker inspect --format '{{.State.Health.Status}}' "$(docker compose ps -q p9m-executor)" 2>/dev/null)" = healthy ] \
  || fail "p9m-executor is not healthy after the stack is back"
api_up || { docker compose logs --no-color --tail=40 p9m; fail "the API did not come back"; }
log=$(docker compose logs --no-color --no-log-prefix --since "$since" p9m 2>/dev/null)
if grep -qF "$SENTENCE" <<<"$log"; then
  fail "the web still refuses after the stack is back"
fi
wait_status running 30 || fail "$FULL is not running after the stack is back: '$(status)'"
pass "with this checkout's compose files Purgatorium starts again, with the same data: it knows $FULL, which runs"
token_works || fail "the access token of before does not work"

# ── 0.25.0's file: an executor, but no login service ─────────────────────────
echo ""
echo "=== This release with the docker-compose.yml of $OLD_LOGIN_TAG ==="
git fetch -q --depth=1 origin tag "$OLD_LOGIN_TAG" 2>/dev/null || true
git show "$OLD_LOGIN_TAG:docker-compose.yml" > "$OLD" || fail "no docker-compose.yml at $OLD_LOGIN_TAG"
grep -q 'p9m-executor-data' "$OLD" && ! grep -q 'p9m-login' "$OLD" || fail "the compose file of $OLD_LOGIN_TAG is not one with p9m-executor-data and without p9m-login"
NO_LOGIN='this docker-compose.yml is from before 0.26.0: it has no p9m-login'
wait_app 120 || fail "the app of $FULL does not answer once the stack is back"
wait_sessions; before=$(containers)
# Who writes data/ is stopped first: what changes from here on, the refused start changed
docker compose stop p9m p9m-login p9m-executor >/dev/null 2>&1 || fail "docker compose stop"
data_sum > "$work/data-before"
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
if old up -d --remove-orphans > "$work/up" 2>&1; then cat "$work/up"; fail "docker compose up -d goes through with the compose file of $OLD_LOGIN_TAG"; fi
for s in p9m-web-data p9m-executor-data; do
  log=$(old logs --no-color --no-log-prefix --since "$since" "$s" 2>/dev/null)
  grep -qF "$NO_LOGIN" <<<"$log" || { cat "$work/up"; old ps -a; fail "$s does not say what to do: $(tail -5 <<<"$log")"; }
done
pass "docker compose up -d fails, and both one-shots say what to do"
for s in p9m p9m-executor p9m-login; do
  [ -z "$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$s")" ] || fail "$s runs with the compose file of $OLD_LOGIN_TAG"
done
curl -s -m 5 -o /dev/null "$P9M_API/" && fail "the web answers with the compose file of $OLD_LOGIN_TAG"
data_sum > "$work/data-after"
cmp -s "$work/data-before" "$work/data-after" || fail "data/ changed although the start was refused: $(diff "$work/data-before" "$work/data-after" | head -20)"
pass "Purgatorium does not run, and nothing in data/ changed: no name, owner, mode or content"
wait_app 30 || { cat "$work/up"; old ps -a; fail "the running sandbox's app does not answer: '$(app)'"; }
[ "$(containers)" = "$before" ] || { echo "before:"; echo "$before"; echo "now:"; containers; fail "the running sandbox's containers changed"; }
pass "the sandbox runs on, its containers untouched, and its app answers"
out=$(sudo -E bash check-host.sh 2>&1 || true)
grep -q 'docker-compose.yml without p9m-login: .*does not start with it' <<<"$out" \
  && pass "check-host.sh names it as insecure" || { tail -40 <<<"$out"; fail "check-host.sh does not name the compose file without p9m-login"; }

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
if [ "$old_volume_was_there" = no ] && docker volume inspect "$OLD_VOLUME" >/dev/null 2>&1; then
  owner=$(docker volume inspect --format '{{index .Labels "com.docker.compose.project"}}' "$OLD_VOLUME")
  if [ "$owner" = "$project" ]; then
    docker volume rm "$OLD_VOLUME" >/dev/null && info "the old file's volume $OLD_VOLUME taken away" || fail "the old file's volume $OLD_VOLUME could not be taken away"
  else info "left $OLD_VOLUME alone: it is project ${owner:-none}'s, not $project's"; fi
fi

echo ""
echo -e "${GREEN}All old-compose checks passed${RESET}"
