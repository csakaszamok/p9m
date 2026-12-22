#!/usr/bin/env bash
# Integration test: the way back to 0.24.2 as docs/upgrading.md says it, and forward again, with a sandbox that runs and
# the web service without root (WEB_USER=10001:10001) before it. Twice: once with the step before it (WEB_USER=0:0 and
# docker compose up -d, which takes the copy of the certificate out of the volume p9m_certs), once without it. Each time
#   - with 0.24.2's docker-compose.yml and its released image the web answers, sign-in, a token and the settings made by
#     this release are there, and settings can be changed;
#   - the running sandbox runs on, its app answers; it falls asleep when idle, wakes at a visit, and comes back from
#     deep sleep (its containers and network made by 0.24.2);
#   - no file is refused to 0.24.2's web, no Docker call to its services;
#   - with this checkout's files again the web runs without root and has what was changed meanwhile, the sandbox runs on.
# The released image is pulled, and both images are told apart by their id, not by their name: until a release's own
# commit the image built here has the name of the last release (docker-compose.yml's default version).
# It changes WEB_USER in .env and puts it back at the end, with this checkout's compose files, also when a check fails.
#
# Run it from the root of the checkout the stack runs from (its .env names the compose files, COMPOSE_FILE).
# Usage: P9M_TOKEN=... P9M_PASSWORD=... (ADMIN_LOGIN=on) bash tests/rollback.sh
# Env vars (optional): P9M_API (http://localhost:8081), HOST_DOMAIN (lvh.me), TRAEFIK_URL (http://localhost),
#   OLD_TAG (v0.24.2: the release it goes back to)

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
info() { echo -e "${YELLOW}----${RESET} $*"; }
fail() {
  echo -e "${RED}FAIL${RESET}: $*"
  docker compose ps -a 2>&1 | cut -c1-200 || true
  docker compose logs --no-color --tail 40 p9m p9m-executor docker-filter sablier 2>&1 | tail -150 || true
  exit 1
}

P9M_API="${P9M_API:-http://localhost:8081}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"
OLD_TAG="${OLD_TAG:-v0.24.2}"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
: "${P9M_PASSWORD:?set P9M_PASSWORD to the ADMIN_PASSWORD of the stack}"
[ -f .env ] && [ -f docker-compose.yml ] || { echo "run this from the root of the checkout the stack runs from"; exit 1; }
web_id=$(docker compose ps -q p9m)
[ -n "$web_id" ] || { echo "no p9m container: start the stack first"; exit 1; }
image=$(docker inspect --format '{{.Config.Image}}' "$web_id")
# The id a container on the image under test has, and a tag that keeps the image when the pull takes its name
new_id=$(docker inspect --format '{{.Image}}' "$web_id")
RELEASED="ghcr.io/csakaszamok/p9m:${OLD_TAG#v}"
# The repository stays the release's: only the tag is this test's
KEEP_NEW=ghcr.io/csakaszamok/p9m:rollback-new
KEEP_OLD=ghcr.io/csakaszamok/p9m:rollback-old
old_id=''
project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$web_id")
NAME="rb$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"
FULL="p9m-$NAME"
work=$(mktemp -d)
cp .env "$work/env"
# In the checkout's root: the old file's relative paths (./data, ./opt/sandboxes) are the stack's own
OLD=.rollback-compose.yml
# The overrides the e2e stack needs that fit the old file too (a hostname, Traefik's 443 on 127.0.0.1)
overrides=()
for f in tests/compose/hostname-not-id.yml tests/compose/loopback-443.yml; do
  [[ ":$(sed -n 's/^COMPOSE_FILE=//p' .env):" == *":$f:"* ]] && overrides+=(-f "$f")
done
old() { P9M_VERSION="${KEEP_OLD##*:}" docker compose -f "$OLD" "${overrides[@]}" "$@"; }

wait_api() { for _ in $(seq 1 90); do curl -sf -m 5 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes" && return 0; sleep 2; done; return 1; }
cleanup() {
  local r=$?
  set +e
  info "putting the stack back with this checkout's compose files and .env"
  # The pull may have ended this script before the name was given back
  if docker image inspect "$KEEP_NEW" >/dev/null 2>&1; then docker tag "$KEEP_NEW" "$image" || r=1; fi
  cp "$work/env" .env
  docker compose up -d --wait --remove-orphans >/dev/null 2>&1 || docker compose up -d --wait --remove-orphans || r=1
  rm -f "$OLD"
  docker rmi "$KEEP_OLD" "$KEEP_NEW" >/dev/null 2>&1
  wait_api || r=1
  curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL"
  rm -rf "$work"
  exit "$r"
}

# ── Asking the web ───────────────────────────────────────────────────────────
# api <status> <METHOD> <path> [curl args]: the call answers that; its body is in $work/body
api() {
  local want=$1 code; shift
  code=$(curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$P9M_API$2" "${@:3}" || true)
  [ "$code" = "$want" ] || fail "$1 $2: $code instead of $want: $(head -c 300 "$work/body")"
}
# browser <METHOD> <path> [curl args]: the same as the admin's browser, 200 expected
browser() {
  local code
  code=$(curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$1" -H "Cookie: $cookie" -H "Origin: $P9M_API" -H 'Content-Type: application/json' "$P9M_API$2" "${@:3}" || true)
  [ "$code" = 200 ] || fail "$1 $2 as the admin's browser: $code: $(head -c 300 "$work/body")"
}
signin() {
  cookie=$(curl -s -m 30 -D - -o /dev/null -H "Origin: $P9M_API" --data-urlencode "username=admin" --data-urlencode "password=$P9M_PASSWORD" "$P9M_API/login" \
    | tr -d '\r' | sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*p9m_session=[^;]*\).*/\1/p' | head -1 || true)
  [ -n "$cookie" ] || fail "no session from POST /login (ADMIN_LOGIN=on, P9M_PASSWORD?)"
}
status() { curl -s -m 30 -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL" | grep -o '"status":"[^"]*"' | head -1 | cut -d'"' -f4 || true; }
wait_status() { # wait_status <status> <seconds>
  local t; t=$(date +%s)
  until [ "$(status)" = "$1" ]; do [ $(( $(date +%s) - t )) -lt "$2" ] || return 1; sleep 3; done
}
app() { curl -s -m 10 -H "Host: $NAME-inner-http-echo-port5678.$HOST_DOMAIN" "$TRAEFIK_URL/" 2>/dev/null | head -c 5 || true; }
wait_app() { # wait_app <seconds>
  local t; t=$(date +%s)
  until [ "$(app)" = hello ]; do [ $(( $(date +%s) - t )) -lt "$1" ] || return 1; sleep 3; done
}
# The containers of the sandbox that have a Sablier session, one a line (as tests/partial-session.sh)
sessions() {
  docker compose exec -T p9m node -e 'fetch("http://sablier:10000/metrics").then(r=>r.text()).then(t=>console.log(t.split("\n").filter(l=>l.startsWith("sablier_session_expires_at")&&l.includes(`group="${process.argv[1]}"`)).map(l=>/instance="([^"]*)"/.exec(l)[1]).join("\n")))' "$FULL" 2>/dev/null | sort || true
}
# As on a server in use: without a session for each container Sablier stops the sandbox when it is restarted
wait_sessions() {
  local names='' have=''
  for _ in $(seq 1 90); do
    names=$(docker ps -a --filter "label=com.docker.compose.project=$FULL" --format '{{.Names}}' | sort); have=$(sessions)
    [ -n "$names" ] && [ "$have" = "$names" ] && return 0
    sleep 2
  done
  fail "Sablier has no session for every container of $FULL after 3 minutes: has '$(tr '\n' ' ' <<<"$have")', wanted '$(tr '\n' ' ' <<<"$names")'"
}
# The sandbox's own container: the same line later says that it was neither made anew nor restarted
machine() { docker inspect --format '{{.Id}} {{.State.StartedAt}} {{.State.Status}}' "$FULL"; }

# ── What is set in one release and read in the other ─────────────────────────
TOKENS=() may='' deep=''
# change <who>: a token, a setting of Purgatorium's (data/) and one of the sandbox's (its folder)
change() {
  local made
  signin
  made="$NAME-$((${#TOKENS[@]} + 1))"
  api 201 POST /tokens -d "{\"name\":\"$made\"}"
  TOKENS+=("$made $(jq -r .token "$work/body")")
  browser GET /egress/settings
  [ "$(jq -r .owners_may_monitor "$work/body")" = true ] && may=false || may=true
  jq -c --argjson may "$may" '{base, never, new_mode, owners_may_monitor: $may}' "$work/body" > "$work/settings"
  browser PUT /egress/settings --data-binary "@$work/settings"
  [ "$deep" = 9d ] && deep=8d || deep=9d
  api 200 PATCH "/sandboxes/$FULL" -d "{\"deep_sleep_after\":\"$deep\"}"
  has_all "$1, right after the change"
}
# has_all <who>: every token of before is there and works, the settings are as they were set last
has_all() {
  local t code
  signin
  for t in "${TOKENS[@]}"; do
    api 200 GET /tokens
    grep -q "\"${t%% *}\"" "$work/body" || fail "$1: the token ${t%% *} is not in the list"
    code=$(curl -s -m 30 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${t#* }" "$P9M_API/sandboxes" || true)
    [ "$code" = 200 ] || fail "$1: the token ${t%% *} does not work: $code"
  done
  browser GET /egress/settings
  [ "$(jq -r .owners_may_monitor "$work/body")" = "$may" ] || fail "$1: owners_may_monitor is not $may: $(head -c 300 "$work/body")"
  jq -e 'has("problem") | not' "$work/body" >/dev/null || fail "$1: the settings file cannot be read: $(jq -r .problem "$work/body")"
  api 200 GET "/sandboxes/$FULL?include_keys=true"
  grep -q 'PRIVATE KEY' "$work/body" || fail "$1: the web does not read the sandbox's client key"
  if grep -q '"locked":{' "$work/body"; then fail "$1: the web takes $FULL for locked"; fi
  grep -q "deep_sleep_after: $deep" <<<"$(docker compose exec -T p9m-executor sh -c "cat /opt/sandboxes/*/$FULL/docker-compose.yml")" || fail "$1: deep_sleep_after is not $deep in the sandbox's file"
  api 200 GET /audit/verify
  [ "$(jq -r .ok "$work/body")" = true ] || fail "$1: the audit log's chain is broken: $(head -c 300 "$work/body")"
}
# Before the containers, and their logs with them, are replaced
nothing_refused() { # nothing_refused <who>
  local log
  log=$(docker compose logs --no-color --no-log-prefix p9m p9m-executor 2>&1 | grep -E 'EACCES|EPERM|FATAL' || true)
  [ -z "$log" ] || { echo "$log" | tail -20; fail "$1: a file was refused"; }
  log=$(docker compose logs --no-color --no-log-prefix docker-filter 2>&1 | grep ' refused ' || true)
  [ -z "$log" ] || { echo "$log" | tail -20; fail "$1: docker-filter refused calls"; }
}
runs_on() { # runs_on <who>: the sandbox was not touched by the change of files
  [ "$(machine)" = "$before" ] || fail "$1: the running sandbox was restarted or made anew: before '$before', now '$(machine)'"
  wait_status running 60 || fail "$1: $FULL is not running but '$(status)'"
  wait_app 120 || fail "$1: the sandbox's app does not answer: '$(app)'"
}

# ── The two releases ─────────────────────────────────────────────────────────
# id_of <image>: what a container on it has as its image's id, asked of one that is never started
id_of() {
  local c
  c=$(docker create --network none "$1") || return 1
  docker inspect --format '{{.Image}}' "$c"
  docker rm -v "$c" >/dev/null
}
# two_images: the released image pulled and under a tag of its own, the image under test under its name again
two_images() {
  docker tag "$image" "$KEEP_NEW" || fail "cannot tag the image under test ($image)"
  [ "$(id_of "$KEEP_NEW")" = "$new_id" ] || fail "the stack does not run the image that is called $image now: docker compose up -d first"
  docker pull -q "$RELEASED" >/dev/null || fail "cannot pull $RELEASED"
  docker tag "$RELEASED" "$KEEP_OLD" || fail "cannot tag $RELEASED"
  docker tag "$KEEP_NEW" "$image" || fail "cannot give the image under test its name back"
  old_id=$(id_of "$KEEP_OLD") || fail "cannot make a container on $KEEP_OLD"
  [ -n "$old_id" ] && [ "$old_id" != "$new_id" ] || fail "the image under test is the released one of $OLD_TAG: going back to it would show nothing"
  [ "$(id_of "$image")" = "$new_id" ] || fail "$image is not the image under test any more"
}
# runs_image <id> <whose>: Purgatorium's three services run on that image
runs_image() {
  local s id is
  for s in p9m p9m-executor docker-filter; do
    id=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$s")
    [ -n "$id" ] || fail "$s does not run"
    is=$(docker inspect --format '{{.Image}}' "$id")
    [ "$is" = "$1" ] || fail "$s does not run $2 ($1) but $is"
  done
}
new_up() { # new_up <WEB_USER>: this checkout's files
  { grep -v '^WEB_USER=' "$work/env" || true; echo "WEB_USER=$1"; } > .env
  docker compose up -d --wait --remove-orphans > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d with this release's file, WEB_USER=$1"; }
  wait_api || fail "the web does not answer with this release's file, WEB_USER=$1"
  runs_image "$new_id" "the image under test"
  [ "$(docker compose exec -T p9m id -u | tr -d '[:space:]')" = "${1%%:*}" ] || fail "the web is not uid ${1%%:*}"
}
old_up() { # docs/upgrading.md: the old docker-compose.yml (and P9M_VERSION), then docker compose up -d --remove-orphans
  old up -d --wait --remove-orphans > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d with the file of $OLD_TAG"; }
  wait_api || fail "the web of $OLD_TAG does not answer"
  [ "$old_id" != "$new_id" ] || fail "the image of $OLD_TAG is the image under test"
  runs_image "$old_id" "the released image of $OLD_TAG"
  [ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=p9m-web-data)" ] || fail "p9m-web-data is left over"
}
# What is in the volume with the copy of the certificate, which 0.24.2 does not use
certs_copy() { docker run --rm --network none -v "${project}_p9m_certs:/c:ro" --entrypoint ls "$image" -A /c; }

# there_and_back <what is different this time>
there_and_back() {
  local who="$OLD_TAG, $1"
  old_up
  runs_on "$who"
  has_all "$who"
  pass "$who: the web answers; sign-in, tokens, settings and the sandbox, which ran on, are there"
  change "$who"
  pass "$who: a token is made, a setting of Purgatorium's and one of the sandbox's are changed"

  api 200 PATCH "/sandboxes/$FULL" -d '{"idle_timeout":"1m"}'
  wait_app 120 || fail "$who: the app does not answer after its idle timeout was changed"
  wait_status exited 300 || fail "$who: the sandbox did not fall asleep: $(status), sessions: $(sessions | tr '\n' ' ')"
  wait_app 180 || fail "$who: the sandbox did not wake at a visit: $(status)"
  pass "$who: the sandbox falls asleep when idle and wakes at a visit"
  api 200 POST "/sandboxes/$FULL/deep-sleep"
  [ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$FULL")" ] || fail "$who: containers are left in deep sleep"
  api 200 PATCH "/sandboxes/$FULL" -d '{"idle_timeout":"2h"}'
  api 200 POST "/sandboxes/$FULL/start"
  wait_status running 180 || fail "$who: the sandbox did not come back from deep sleep: $(status)"
  wait_app 180 || fail "$who: the app does not answer after deep sleep"
  pass "$who: it comes back from deep sleep, its containers made anew"
  nothing_refused "$who"
  pass "$who: no file and no Docker call was refused"

  wait_sessions; before=$(machine)
  who="this release again, $1"
  new_up 10001:10001
  runs_on "$who"
  has_all "$who"
  change "$who"
  api 200 POST "/sandboxes/$FULL/stop"
  wait_status exited 60 || fail "$who: the sandbox does not stop: $(status)"
  api 200 POST "/sandboxes/$FULL/start"
  wait_status running 120 || fail "$who: the sandbox does not start: $(status)"
  wait_app 180 || fail "$who: the app does not answer after a start"
  nothing_refused "$who"
  pass "$who: the web runs without root, with what was changed under $OLD_TAG; the sandbox ran on, stops and starts"
}

echo ""
echo "=== Back to $OLD_TAG and forward again ==="
git fetch -q --depth=1 origin tag "$OLD_TAG" 2>/dev/null || true
git show "$OLD_TAG:docker-compose.yml" > "$OLD" || { rm -f "$OLD"; echo "no docker-compose.yml at $OLD_TAG"; exit 1; }
# Left by a run that was killed: the cleanup would take it for this run's
docker rmi "$KEEP_OLD" "$KEEP_NEW" >/dev/null 2>&1 || true
trap cleanup EXIT
if grep -q 'p9m-web-data' "$OLD"; then fail "the compose file of $OLD_TAG has a p9m-web-data: it is not one from before 0.25"; fi
two_images
pass "the released image of $OLD_TAG ($old_id) and the image under test ($new_id) are two"
# The scripts before it in its job: the filter's log goes with its container
log=$(docker compose logs --no-color --no-log-prefix docker-filter 2>&1 | grep ' refused ' || true)
[ -z "$log" ] || { echo "$log" | tail -20; fail "docker-filter refused calls before this test"; }

new_up 10001:10001
api 201 POST /sandboxes -d "{\"name\":\"$NAME\",\"template\":\"starter\",\"idle_timeout\":\"2h\"}"
wait_app 180 || fail "the app of $FULL never answered"
change "this release"
nothing_refused "this release"
pass "this release, the web without root: a sandbox runs, a token and two settings are made"

wait_sessions; before=$(machine)
[ -n "$(certs_copy)" ] || fail "p9m_certs is empty with WEB_USER=10001:10001: the step before the way back would show nothing"
new_up 0:0
[ -z "$(certs_copy)" ] || fail "WEB_USER=0:0 leaves in p9m_certs: $(certs_copy)"
pass "WEB_USER=0:0 and docker compose up -d: no copy of the certificate is left in p9m_certs"
there_and_back "after WEB_USER=0:0"

wait_sessions; before=$(machine)
there_and_back "straight from WEB_USER=10001:10001"

# The setting of Purgatorium's as it was: until here it was changed five times
change "this release, at the end"
echo ""
echo -e "${GREEN}The way back to $OLD_TAG and forward again: passed${RESET}"
