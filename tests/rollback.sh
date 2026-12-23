#!/usr/bin/env bash
# Integration test: the upgrade from 0.25.1, the way back to it as docs/upgrading.md says it, and forward again.
# The upgrade: a token, an SSH key and a browser session made under 0.25.1 work under this release, which moves the two
# lists out of data/ (.moved); with a damaged list it does not start, says which, and changes neither.
# Then, with a sandbox that runs:
#   - with 0.25.1's docker-compose.yml and its released image the web answers, sign-in and the settings made by this
#     release are there, and settings can be changed; the access tokens and the users' SSH keys once the lists were copied
#     back, by the command of docs/upgrading.md;
#   - what 0.25.1 does with data/login, which it does not know: its web can read and write it, as root and as 10001;
#   - the running sandbox runs on, its app answers; it falls asleep when idle, wakes at a visit, and comes back from
#     deep sleep (its containers and network made by 0.25.1);
#   - no file is refused to 0.25.1's web, no Docker call to its services;
#   - with this checkout's files again data/login is closed again and the lists are its own: a token revoked under 0.25.1
#     works, one made there does not, and the log names the command (take-lists) after which it is the other way round;
#     the settings changed meanwhile are there, the sandbox runs on, its generated SSH key is closed again.
# The released image is pulled, and both images are told apart by their id, not by their name: until a release's own
# commit the image built here has the name of the last release (docker-compose.yml's default version).
# The stack is put back at the end, with this checkout's compose files, also when a check fails.
#
# Run it from the root of the checkout the stack runs from (its .env names the compose files, COMPOSE_FILE).
# Usage: P9M_TOKEN=... P9M_PASSWORD=... (ADMIN_LOGIN=on) bash tests/rollback.sh
# Env vars (optional): P9M_API (http://localhost:8081), HOST_DOMAIN (lvh.me), TRAEFIK_URL (http://localhost),
#   OLD_TAG (v0.25.1: the release it goes back to)

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
info() { echo -e "${YELLOW}----${RESET} $*"; }
fail() {
  echo -e "${RED}FAIL${RESET}: $*"
  docker compose ps -a 2>&1 | cut -c1-200 || true
  docker compose logs --no-color --tail 40 p9m p9m-login p9m-login-data p9m-executor p9m-inner docker-filter sablier 2>&1 | tail -150 || true
  exit 1
}

P9M_API="${P9M_API:-http://localhost:8081}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"
OLD_TAG="${OLD_TAG:-v0.25.1}"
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
# The lists' leftovers in data/ stop nothing, but would be taken for this run's
for f in access-tokens.json ssh-keys.json; do ! sudo test -e "data/$f" || { echo "data/$f is there: an older release's, or left by a run that was killed"; exit 1; }; done
# The way back deletes them, and with an upgraded server's they are its last copy of the old lists
for f in access-tokens.json.moved ssh-keys.json.moved; do ! sudo test -e "data/$f" || { echo "data/$f is there, and this test would delete it: move it away first"; exit 1; }; done

wait_api() { for _ in $(seq 1 90); do curl -sf -m 5 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes" && return 0; sleep 2; done; return 1; }
# What data/login was before this test, which starts from a stack that has none
KEPT=.rollback-login
kept_back() {
  sudo test -e "$KEPT" || return 0
  docker compose rm -sf p9m p9m-login p9m-login-data >/dev/null 2>&1
  sudo sh -c "rm -rf data/login data/access-tokens.json data/ssh-keys.json data/access-tokens.json.moved data/ssh-keys.json.moved data/.ssh-keys-right.json && mv '$KEPT' data/login"
}
cleanup() {
  local r=$?
  set +e
  info "putting the stack back with this checkout's compose files and .env"
  # The pull may have ended this script before the name was given back
  if docker image inspect "$KEEP_NEW" >/dev/null 2>&1; then docker tag "$KEEP_NEW" "$image" || r=1; fi
  cp "$work/env" .env
  kept_back || r=1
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
may='' deep=''
# change <who>: a setting of Purgatorium's (data/) and one of the sandbox's (its folder)
change() {
  signin
  browser GET /egress/settings
  [ "$(jq -r .owners_may_monitor "$work/body")" = true ] && may=false || may=true
  jq -c --argjson may "$may" '{base, never, new_mode, owners_may_monitor: $may}' "$work/body" > "$work/settings"
  browser PUT /egress/settings --data-binary "@$work/settings"
  [ "$deep" = 9d ] && deep=8d || deep=9d
  api 200 PATCH "/sandboxes/$FULL" -d "{\"deep_sleep_after\":\"$deep\"}"
  has_all "$1, right after the change"
}
# has_all <who>: the settings are as they were set last, the web reads the sandbox's files, the audit log holds
has_all() {
  signin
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
# The two lists: what each token and SSH key is, by the name it has here
declare -A TOKEN=() TOKEN_ID=() KEY_ID=()
make_token() { # make_token <name>
  api 201 POST /tokens -d "{\"name\":\"$NAME-$1\"}"
  TOKEN[$1]=$(jq -r .token "$work/body"); TOKEN_ID[$1]=$(jq -r .id "$work/body")
}
add_key() { # add_key <name>
  ssh-keygen -q -t ed25519 -N '' -C "$NAME-$1" -f "$work/$1" < /dev/null
  api 201 POST /ssh-keys -d "$(jq -nc --arg k "$(cat "$work/$1.pub")" --arg n "$NAME-$1" '{key: $k, name: $n}')"
  KEY_ID[$1]=$(jq -r .id "$work/body")
}
# lists <who> <tokens that work> <tokens that do not> <SSH keys that are there> <that are not>, each apart by spaces
lists() {
  local n code
  for n in $2; do code=$(answer_to "$n"); [ "$code" = 200 ] || fail "$1: the token $n does not work: $code"; done
  for n in $3; do code=$(answer_to "$n"); [ "$code" = 401 ] || fail "$1: the token $n answers $code instead of 401"; done
  api 200 GET /ssh-keys
  for n in $4; do grep -q "\"$NAME-$n\"" "$work/body" || fail "$1: the SSH key $n is not in the list"; done
  for n in $5; do if grep -q "\"$NAME-$n\"" "$work/body"; then fail "$1: the SSH key $n is in the list"; fi; done
}
answer_to() { curl -s -m 30 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer ${TOKEN[$1]}" "$P9M_API/sandboxes" || true; }
# Of the host's files, with root: owner and mode
owned() { sudo stat -c '%u:%g %a' "$@"; }
key_mode() { sudo find opt/sandboxes -maxdepth 3 -path "*/$FULL/ssh-key" -printf '%m'; }
hash_mode() { sudo find opt/sandboxes -maxdepth 3 -path "*/$FULL/registry.hash" -printf '%m'; }
# The registry takes a token this release signs: each has a key pair of its own
registry_takes() { # registry_takes <who>
  local token code
  token=$(curl -s -m 30 -G -u "admin:$P9M_TOKEN" --data-urlencode "service=registry.$HOST_DOMAIN" --data-urlencode 'scope=registry:catalog:*' "$P9M_API/v2/auth" | jq -r .token || true)
  code=$(curl -s -m 30 -o "$work/body" -w '%{http_code}' -H "Host: registry.$HOST_DOMAIN" -H "Authorization: Bearer $token" "$TRAEFIK_URL/v2/_catalog" || true)
  [ "$code" = 200 ] || fail "$1: the registry does not take the admin's token: $code $(head -c 300 "$work/body")"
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
  registry_takes "$1"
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
# runs_image <id> <whose> [service]: Purgatorium's services run on that image
runs_image() {
  local s id is
  for s in p9m p9m-executor docker-filter "${@:3}"; do
    id=$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$s")
    [ -n "$id" ] || fail "$s does not run"
    is=$(docker inspect --format '{{.Image}}' "$id")
    [ "$is" = "$1" ] || fail "$s does not run $2 ($1) but $is"
  done
}
new_up() { # this checkout's files
  docker compose up -d --wait --remove-orphans > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d with this release's file"; }
  wait_api || fail "the web does not answer with this release's file"
  runs_image "$new_id" "the image under test" p9m-login p9m-inner
  [ "$(docker compose exec -T p9m id -u | tr -d '[:space:]')" = 10001 ] || fail "the web is not uid 10001"
}
old_up() { # docs/upgrading.md: the old docker-compose.yml (and P9M_VERSION), then docker compose up -d --remove-orphans
  local s
  old up -d --wait --remove-orphans > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d with the file of $OLD_TAG"; }
  wait_api || fail "the web of $OLD_TAG does not answer"
  [ "$old_id" != "$new_id" ] || fail "the image of $OLD_TAG is the image under test"
  runs_image "$old_id" "the released image of $OLD_TAG"
  for s in p9m-login p9m-login-data p9m-inner; do
    [ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$s")" ] || fail "$s is left over"
  done
}

# opened <who>: what 0.25 leaves open, which docs/upgrading.md says: its web reaches the lists in data/login
opened() {
  old exec -T p9m sh -c 'test -r data/login/access-tokens.json && test -w data/login/access-tokens.json && test -w data/login' \
    || fail "$1: its web cannot read and write data/login: docs/upgrading.md says it can"
}
me_with() { curl -s -m 30 -o /dev/null -w '%{http_code}' -H "Cookie: $1" "$P9M_API/me" || true; }
# The upgrade itself: 0.25.1 with lists of its own and no data/login, then this release
upgrade() {
  local since log f old_cookie
  old_up
  docker compose rm -sf p9m-login p9m-login-data >/dev/null 2>&1 || true
  sudo mv data/login "$KEPT" || fail "data/login could not be moved away"
  make_token one
  add_key first
  signin; old_cookie=$cookie
  [ "$(me_with "$old_cookie")" = 200 ] || fail "$OLD_TAG: its session does not work"
  for f in access-tokens.json ssh-keys.json; do sudo test -s "data/$f" || fail "$OLD_TAG keeps no data/$f"; done
  old stop p9m p9m-executor >/dev/null 2>&1 || fail "docker compose stop"
  # As on a server that never had this release: 0.25.0 records no version, and is known without
  sudo rm -f data/executor/version.json

  # A list that cannot be read: no start, and the other one stays where it is too
  sudo cp -p data/ssh-keys.json data/.ssh-keys-right.json
  echo '[{"id":' | sudo tee data/ssh-keys.json >/dev/null
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  if docker compose up -d --remove-orphans > "$work/up" 2>&1; then fail "the upgrade goes through with a damaged list"; fi
  log=$(docker compose logs --no-color --no-log-prefix --since "$since" p9m-login-data 2>/dev/null)
  grep -q 'ssh-keys.json cannot be taken (not JSON); no list was changed' <<<"$log" || { cat "$work/up"; fail "p9m-login-data does not name the damaged list: $(tail -5 <<<"$log")"; }
  sudo test -s data/access-tokens.json && ! sudo test -e data/access-tokens.json.moved && ! sudo test -e data/login/access-tokens.json || fail "the good list was moved although the start was refused"
  sudo mv data/.ssh-keys-right.json data/ssh-keys.json
  pass "with a damaged list the upgrade stops, names it, and moves neither"

  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  new_up
  lists "after the upgrade" "one" "" "first" ""
  [ "$(me_with "$old_cookie")" = 200 ] || fail "after the upgrade the session made under $OLD_TAG answers $(me_with "$old_cookie")"
  for f in access-tokens.json ssh-keys.json; do ! sudo test -e "data/$f" && sudo test -s "data/$f.moved" && sudo test -s "data/login/$f" || fail "data/$f was not moved"; done
  log=$(docker compose logs --no-color --no-log-prefix --since "$since" p9m-login-data 2>/dev/null)
  grep -q 'moved into .*access-tokens.json.*ssh-keys.json' <<<"$log" || fail "p9m-login-data does not say that it moved the lists: $(tail -5 <<<"$log")"
  # Written once the start's migrations are through
  for _ in $(seq 1 60); do sudo test -s data/executor/version.json && break; sleep 2; done
  [ "$(sudo jq -r .version data/executor/version.json)" = "$(jq -r .version package.json)" ] || fail "after the upgrade data/executor/version.json does not name this release's version"
  pass "the upgrade from $OLD_TAG: its token, SSH key and session work, the lists are moved, and the log says so"
}
there_and_back() {
  local who="$OLD_TAG" since log code f
  old_up
  runs_on "$who"
  has_all "$who"
  pass "$who: the web answers; sign-in, settings and the sandbox, which ran on, are there"
  # "one" and "first" are from before the upgrade: the upgrade took their lists away too
  lists "$who, before the lists are copied back" "" "one two" "" "first"
  opened "$who"
  info "$who: a session signed out under this release answers $(me_with "$out_cookie") there (200: it counts again)"
  # The command of docs/upgrading.md
  old exec -T p9m cp data/login/access-tokens.json data/login/ssh-keys.json data/ || fail "$who: the lists cannot be copied back"
  lists "$who, the lists copied back" "one two" "" "first" ""
  pass "$who: no token works until the lists are copied back; then all do, and the SSH keys are there"
  api 200 DELETE "/tokens/${TOKEN_ID[two]}"
  make_token three
  api 200 DELETE "/ssh-keys/${KEY_ID[first]}"
  add_key second
  lists "$who, the lists changed" "one three" "two" "second" "first"
  change "$who"
  pass "$who: one token is revoked and one made, one SSH key removed and one added, two settings are changed"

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

  info "$who: the sandbox's generated SSH key has the mode $(key_mode)"
  who="$OLD_TAG without root"
  WEB_USER=10001:10001 old_up
  [ "$(old exec -T p9m id -u | tr -d '[:space:]')" = 10001 ] || fail "$who: the web is not uid 10001"
  opened "$who"
  info "$who: data/login is $(owned data/login)"
  lists "$who" "one three" "two" "second" "first"
  nothing_refused "$who"
  pass "$who: the web answers with the same lists"

  wait_sessions; before=$(machine)
  who="this release again"
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  new_up
  runs_on "$who"
  has_all "$who"
  lists "$who" "one two" "three" "first" "second"
  [ "$(me_with "$out_cookie")" = 401 ] || fail "$who: the session signed out before the way back answers $(me_with "$out_cookie")"
  log=$(docker compose logs --no-color --no-log-prefix --since "$since" p9m-login-data 2>/dev/null)
  grep -q 'not used: .*access-tokens.json.*ssh-keys.json.*take-lists' <<<"$log" || fail "$who: p9m-login-data's log does not name what to do: $(tail -5 <<<"$log")"
  pass "$who: the lists are its own, not the ones 0.25 changed: the revoked token works, the new one does not; the log names take-lists"
  [ "$(owned data/login)" = "10002:10002 700" ] || fail "$who: data/login is $(owned data/login)"
  for f in access-tokens.json ssh-keys.json; do [ "$(owned "data/login/$f")" = "10002:10002 600" ] || fail "$who: data/login/$f is $(owned "data/login/$f")"; done
  [ -z "$(docker compose exec -T p9m ls -A data/login)" ] || fail "$who: the web sees data/login"
  [ "$(key_mode)" = 600 ] || fail "$who: the sandbox's generated SSH key has the mode $(key_mode)"
  [ "$(hash_mode)" = 600 ] || fail "$who: the sandbox's registry.hash has the mode $(hash_mode)"
  for f in key crt; do ! sudo test -e "data/registry-auth.$f" || fail "$who: data/registry-auth.$f of $OLD_TAG is still there"; done
  pass "$who: data/login and the sandbox's generated SSH key are closed again"

  if docker compose run --rm -T p9m-login-data take-lists > "$work/take" 2>&1; then fail "$who: take-lists goes on while p9m-login runs"; fi
  grep -q 'nothing taken' "$work/take" || fail "$who: take-lists says no reason while p9m-login runs: $(tail -5 "$work/take")"
  lists "$who, take-lists refused" "one two" "three" "first" "second"
  docker compose stop p9m-login >/dev/null 2>&1 || fail "$who: docker compose stop p9m-login"
  docker compose run --rm -T p9m-login-data take-lists > "$work/take" 2>&1 || fail "$who: take-lists: $(tail -5 "$work/take")"
  new_up
  lists "$who, after take-lists" "one three" "two" "second" "first"
  sudo sh -c 'ls data/login/access-tokens.json.before-* data/login/ssh-keys.json.before-*' >/dev/null || fail "$who: take-lists kept no copy of the lists of before"
  for f in access-tokens.json ssh-keys.json; do ! sudo test -e "data/$f" && sudo test -e "data/$f.moved" || fail "$who: data/$f was not set aside"; done
  pass "$who: take-lists waits for p9m-login to stop; after it the lists are the ones 0.25 changed"

  runs_on "$who"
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
if grep -q 'p9m-login' "$OLD"; then fail "the compose file of $OLD_TAG has a p9m-login: it is not one from before 0.26"; fi
two_images
pass "the released image of $OLD_TAG ($old_id) and the image under test ($new_id) are two"
# The scripts before it in its job: the filter's log goes with its container
log=$(docker compose logs --no-color --no-log-prefix docker-filter 2>&1 | grep ' refused ' || true)
[ -z "$log" ] || { echo "$log" | tail -20; fail "docker-filter refused calls before this test"; }

upgrade
api 201 POST /sandboxes -d "{\"name\":\"$NAME\",\"template\":\"starter\",\"idle_timeout\":\"2h\"}"
wait_app 180 || fail "the app of $FULL never answered"
# The create made it
api 200 GET "/sandboxes/$FULL/ssh-key"
grep -q 'PRIVATE KEY' "$work/body" || fail "the sandbox has no generated SSH key"
make_token two
change "this release"
# A session of its own, signed out
signin; out_cookie=$cookie
curl -s -m 30 -o /dev/null -X POST -H "Cookie: $out_cookie" -H "Origin: $P9M_API" "$P9M_API/logout"
[ "$(me_with "$out_cookie")" = 401 ] || fail "the session was not signed out"
lists "this release" "one two" "" "first" ""
nothing_refused "this release"
pass "this release: a sandbox runs, with a token, an SSH key and two settings of its own beside the ones of $OLD_TAG"

wait_sessions; before=$(machine)
there_and_back

# The setting of Purgatorium's as it was: until here it was changed three times
change "this release, at the end"
for n in one three; do api 200 DELETE "/tokens/${TOKEN_ID[$n]}"; done
api 200 DELETE "/ssh-keys/${KEY_ID[second]}"
echo ""
echo -e "${GREEN}The way back to $OLD_TAG and forward again: passed${RESET}"
