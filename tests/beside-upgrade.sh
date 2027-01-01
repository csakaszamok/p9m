#!/usr/bin/env bash
# Integration test: the upgrade from the release OLD_TAG. A release with another gateway (images/egress/VERSION) makes each
# sandbox's gateway anew on its own image (services/egress/renew.ts), and nothing else of a sandbox. One with the same
# gateway touches nothing at all: then the gateway must be the same container too, and p9m-executor is not killed. It is
# restarted only if this checkout writes it another configuration (envoy.yaml; docs/upgrading.md says when).
# Made by that release, with its docker-compose.yml, on gVisor: one that runs behind its egress gateway, one that
# runs on a runtime of one's own (no gateway), one asleep, one in deep sleep. Each has an app that answers; each but the
# last a file outside its volumes, which is gone with its container. Then this checkout's files, docker compose up -d:
#   - p9m-executor is killed once the old gateway of the one that runs is gone, and started again: it goes on there;
#   - of those that run, the sandbox, its DNS, frps and socat are the same containers, not restarted, with that file; the
#     gateway is new, on this release's image, and lets through what the old one did, and no more; the app answers (it
#     prints how long it did not);
#   - the one asleep is asleep, with the same containers but for its gateway, the one in deep sleep has none; both work
#     after a wake with the new gateway (the one from deep sleep without that file: so it does tell a container made anew);
#   - with Docker's containerd image store, and an OLD_TAG that made containers by their images' names (before 0.29.10), the
#     one asleep gets all of its containers anew instead, in the background (services/executor/oldContainers.ts): it sleeps
#     on, last ran when it did, and has its volumes after a wake, without that file;
#   - another start of p9m-executor makes and restarts nothing.
# The stack is put back at the end, with this checkout's compose files, also when a check fails.
#
# Run it from the root of the checkout the stack runs from (its .env names the compose files, COMPOSE_FILE, with
# docker-compose.dev.yml: it puts a runtime of its own into runtimes/). EGRESS_FIREWALL on, as it is by default.
# Usage: P9M_TOKEN=... bash tests/beside-upgrade.sh
# Env vars (optional): P9M_API (http://localhost:8081), HOST_DOMAIN (lvh.me), TRAEFIK_URL (http://localhost),
#   OLD_TAG (v0.28.0: the release it comes from)

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
info() { echo -e "${YELLOW}----${RESET} $*"; }
fail() {
  echo -e "${RED}FAIL${RESET}: $*"
  docker compose ps -a 2>&1 | cut -c1-200 || true
  docker ps -a --filter label=p9m.managed=true --format '{{.Names}} {{.Status}}' || true
  docker compose logs --no-color --tail 60 p9m p9m-login p9m-login-data p9m-executor docker-filter 2>&1 | tail -200 || true
  exit 1
}

P9M_API="${P9M_API:-http://localhost:8081}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"
OLD_TAG="${OLD_TAG:-v0.28.0}"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
[ -f .env ] && [ -f docker-compose.yml ] || { echo "run this from the root of the checkout the stack runs from"; exit 1; }
[[ ":$(sed -n 's/^COMPOSE_FILE=//p' .env):" == *":docker-compose.dev.yml:"* ]] || { echo "COMPOSE_FILE in .env does not name docker-compose.dev.yml"; exit 1; }
web_id=$(docker compose ps -q p9m)
[ -n "$web_id" ] || { echo "no p9m container: start the stack first"; exit 1; }
# The two images told apart by their id, the one under test kept under a tag of its own
image=$(docker inspect --format '{{.Config.Image}}' "$web_id")
new_id=$(docker inspect --format '{{.Image}}' "$web_id")
RELEASED="ghcr.io/csakaszamok/p9m:${OLD_TAG#v}"
KEEP_NEW=ghcr.io/csakaszamok/p9m:upgrade-new
KEEP_OLD=ghcr.io/csakaszamok/p9m:upgrade-old
declare -A FULL=() # their names, by number: the server gives them
GATED=1 OWN=2 ASLEEP=3 DEEP=4
RUNNING="$GATED $OWN" ALL="$GATED $OWN $ASLEEP $DEEP"
# The gateway's image in this checkout: from the image's own files, not from the code under test
GATEWAY_IMAGE="ghcr.io/csakaszamok/p9m-egress:$(tr -d '[:space:]' < images/egress/VERSION)"
# On the container's own layer: /opt, /root, /home and /srv are volumes. The one in deep sleep shows that it is
MARKER=/etc/p9m-upgrade-marker
work=$(mktemp -d)
cp .env "$work/env"
# In the checkout's root: the old file's relative paths (./data, ./opt/sandboxes) are the stack's own
OLD=.upgrade-compose.yml
OWN_RUNTIME=upgrade-own
overrides=()
git fetch -q --depth=1 origin tag "$OLD_TAG" 2>/dev/null || true
# As that release has them: Traefik's ports inside its container are others since
for f in tests/compose/hostname-not-id.yml tests/compose/loopback-443.yml; do
  [[ ":$(sed -n 's/^COMPOSE_FILE=//p' .env):" == *":$f:"* ]] || continue
  git show "$OLD_TAG:$f" > "$work/${f##*/}" || { echo "no $f at $OLD_TAG"; exit 1; }
  overrides+=(-f "$work/${f##*/}")
done
overrides+=(-f "$work/own-runtime.yml")
old() { P9M_VERSION="${KEEP_OLD##*:}" docker compose -f "$OLD" "${overrides[@]}" "$@"; }

wait_api() { for _ in $(seq 1 90); do curl -sf -m 5 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes" && return 0; sleep 2; done; return 1; }
watchers=()
up_pid='' up_code='' # of a docker compose up that is not waited for, and its exit code once it has ended
cleanup() {
  local r=$? n
  set +e
  [ "${#watchers[@]}" = 0 ] || kill "${watchers[@]}" 2>/dev/null
  [ -z "$up_pid" ] || { kill "$up_pid"; wait "$up_pid"; } 2>/dev/null
  info "putting the stack back with this checkout's compose files, and archiving the sandboxes"
  if docker image inspect "$KEEP_NEW" >/dev/null 2>&1; then docker tag "$KEEP_NEW" "$image" || r=1; fi
  cp "$work/env" .env
  docker compose up -d --wait --remove-orphans >/dev/null 2>&1 || docker compose up -d --wait --remove-orphans || r=1
  wait_api || r=1
  for n in "${!FULL[@]}"; do curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/${FULL[$n]}"; done
  rm -f "$OLD" "runtimes/$OWN_RUNTIME.yaml"
  docker rmi "$KEEP_OLD" "$KEEP_NEW" >/dev/null 2>&1
  rm -rf "$work"
  exit "$r"
}

# ── One sandbox, by its number ───────────────────────────────────────────────
# api <status> <METHOD> <path> [curl args]: the call answers that; its body is in $work/body
api() {
  local want=$1 code; shift
  code=$(curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$P9M_API$2" "${@:3}" || true)
  [ "$code" = "$want" ] || fail "$1 $2: $code instead of $want: $(head -c 600 "$work/body")"
}
status() { curl -s -m 30 -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/${FULL[$1]}" | jq -r '.status // empty' 2>/dev/null || true; }
wait_status() { # wait_status <number> <status> <seconds>
  local t; t=$(date +%s)
  until [ "$(status "$1")" = "$2" ]; do [ $(( $(date +%s) - t )) -lt "$3" ] || fail "${FULL[$1]} is not $2 after $3 s but '$(status "$1")'"; sleep 2; done
}
app() { curl -s -m 5 -H "Host: ${FULL[$1]#p9m-}-inner-http-echo-port5678.$HOST_DOMAIN" "$TRAEFIK_URL/" 2>/dev/null | head -c 5 | tr -d '\0\n' || true; }
wait_app() { # wait_app <number> <seconds>
  local t; t=$(date +%s)
  until [ "$(app "$1")" = hello ]; do [ $(( $(date +%s) - t )) -lt "$2" ] || fail "the app of ${FULL[$1]} does not answer after $2 s: '$(app "$1")'"; sleep 1; done
}
# Its own container: the id says whether it was made anew, the time whether it was restarted
machine() { docker inspect --format '{{.Id}} {{.State.StartedAt}}' "${FULL[$1]}" 2>/dev/null || echo none; }
id_of() { local m; m=$(machine "$1"); echo "${m%% *}"; }
containers() { docker ps -aq --no-trunc --filter "label=com.docker.compose.project=${FULL[$1]}"; }
# Every container of all of them (or of these): its id, and since when it runs
everything() { local n; for n in ${1:-$ALL}; do containers "$n"; done | sort | xargs -r docker inspect --format '{{.Name}} {{.Id}} {{.State.StartedAt}}'; }
# The configuration of the gateway of the one that runs behind it
envoy_sum() { sudo sh -c "cat opt/sandboxes/*/${FULL[$GATED]}/envoy.yaml" | sha256sum; }
# The same without since when that gateway runs
but_gateway_start() { sed -E "s|^(/${FULL[$GATED]}-egress [0-9a-f]+) .*|\1|"; }
# Those of one of them but for its gateway: what this upgrade does not touch
untouched() { containers "$1" | sort | xargs -r docker inspect --format '{{.Name}} {{.Id}} {{.State.StartedAt}}' | grep -v "^/${FULL[$1]}-egress " || true; }
# (the name: in docker-filter's label, beside the id the container is made by; an older release's has it itself)
gateway_image() { docker inspect --type container --format '{{or (index .Config.Labels "p9m.image_ref") .Config.Image}}' "${FULL[$1]}-egress" 2>/dev/null || true; } # empty: it has none
gateway_now() { # gateway_now <number> <when>
  [ "$(gateway_image "$1")" = "$GATEWAY_IMAGE" ] || fail "$2: the gateway of ${FULL[$1]} is on '$(gateway_image "$1")' instead of $GATEWAY_IMAGE"
}
# reached <number> <host>: an HTTPS answer came from it, whatever it says (wget: 8 is an answer that is an error)
reached() { local r=0; docker exec "${FULL[$1]}" timeout 30 wget -q -T 10 -t 1 --no-check-certificate -O /dev/null "https://$2/" >/dev/null 2>&1 || r=$?; [ "$r" = 0 ] || [ "$r" = 8 ]; }
# In block mode, as a new sandbox is: a name on the base list, which shows that the probe works, and one that is not
filtered() { # filtered <number> <when>
  local ok=''
  for _ in 1 2 3 4 5; do if reached "$1" github.com; then ok=1; break; fi; sleep 3; done
  [ -n "$ok" ] || fail "$2: ${FULL[$1]} does not reach github.com, which is on the base list"
  ! reached "$1" www.iana.org || fail "$2: ${FULL[$1]} reaches www.iana.org, which is on no list"
}
# Made by the image's id, which only 0.29.10 and later do (docker-filter's label): what Docker is slow to list is not
by_id() { local all; all=$(containers "$1"); [ -n "$all" ] && ! xargs docker inspect --format '{{index .Config.Labels "p9m.image_ref"}}.' <<<"$all" 2>/dev/null | grep -qx '\.'; }
last_ran() { curl -s -m 30 -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/${FULL[$1]}" | jq -r '.last_running_at // empty' 2>/dev/null || true; }
marked() { [ "$(docker exec "${FULL[$1]}" cat "$MARKER" 2>&1 || true)" = "marker-$1" ] || fail "$2: ${FULL[$1]} does not have its file outside the volumes"; }
kept() { [ "$(docker exec "${FULL[$1]}" cat /home/p9m-kept 2>&1 || true)" = "home-$1" ] || fail "$2: ${FULL[$1]} does not have its file in /home"; }
sessions() {
  docker compose exec -T p9m node -e 'fetch("http://sablier:10000/metrics").then(r=>r.text()).then(t=>console.log(t.split("\n").filter(l=>l.startsWith("sablier_session_expires_at")&&l.includes(`group="${process.argv[1]}"`)).map(l=>/instance="([^"]*)"/.exec(l)[1]).join("\n")))' "$1" 2>/dev/null | sort || true
}
# As on a server in use: without a session for each container Sablier stops the sandbox when it is restarted
wait_sessions() {
  local names='' have=''
  for _ in $(seq 1 90); do
    names=$(docker ps -a --filter "label=com.docker.compose.project=${FULL[$1]}" --format '{{.Names}}' | sort); have=$(sessions "${FULL[$1]}")
    [ -n "$names" ] && [ "$have" = "$names" ] && return 0
    sleep 2
  done
  fail "Sablier has no session for every container of ${FULL[$1]} after 3 minutes: '$(tr '\n' ' ' <<<"$have")'"
}
since=''
# The one that runs. Not from docker compose, which takes long to say it
executor_id() { docker ps -q --no-trunc --filter "label=com.docker.compose.project=$project" --filter label=com.docker.compose.service=p9m-executor; }
new_executor() { EXECUTOR=$(executor_id); [ -n "$EXECUTOR" ] && [ "$EXECUTOR" != "$OLD_EXECUTOR" ]; }
up_failed() {
  [ -n "$up_code" ] || { ! kill -0 "$up_pid" 2>/dev/null || return 1; up_code=0; wait "$up_pid" || up_code=$?; }
  [ "$up_code" != 0 ]
}
# until_true <seconds> <what> <command...>: while docker compose up goes on, or has gone well. Looked at as often as it
# goes: the moment to hit is short
until_true() {
  local t what=$2 most=$1; t=$(date +%s); shift 2
  until "$@"; do
    if up_failed; then cat "$work/up"; fail "$what: docker compose up -d ended before it, with $up_code"; fi
    [ $(( $(date +%s) - t )) -lt "$most" ] || { cat "$work/up"; fail "$what: not within $most s"; }
    sleep 0.05
  done
}
container_id() { docker inspect --type container --format '{{.Id}}' "$1" 2>/dev/null || echo none; }
gone() { ! docker inspect --type container "$1" >/dev/null 2>&1; }
# The last line of the executor's start, after all migrations
wait_round() {
  for _ in $(seq 1 150); do
    grep -q '\[version\] this version is recorded as run here\|\[version\] WARNING: ' <<<"$(docker compose logs --no-color --since "$since" p9m-executor 2>/dev/null)" && return 0
    sleep 2
  done
  fail "p9m-executor's migrations were not through after 5 minutes"
}
# silent <number>: seconds from its app's first missing answer to the first after the last missing one: Purgatorium's own
# containers, which open an app, are made anew in the upgrade too
silent() { awk '$2 != "hello" { if (!first) first = $1; back = 0; next } first && !back { back = $1 } END { printf "%.0f", first ? back - first : 0 }' "$work/probe$1"; }

echo "=== From $OLD_TAG to this checkout: each sandbox's gateway on $GATEWAY_IMAGE ==="
OLD_GATEWAY_IMAGE="ghcr.io/csakaszamok/p9m-egress:$(git show "$OLD_TAG:images/egress/VERSION" | tr -d '[:space:]')"
MOVES=1; [ "$OLD_GATEWAY_IMAGE" != "$GATEWAY_IMAGE" ] || MOVES=''
[ -n "$MOVES" ] || info "$OLD_TAG has the same gateway: this upgrade must make no container of a sandbox anew"
for f in "$OLD" "runtimes/$OWN_RUNTIME.yaml"; do [ ! -e "$f" ] || { echo "$f is there, left by a run that was killed: remove it first"; exit 1; }; done
# With another image for the sandbox itself the upgrade would make its container anew, and rightly
sandbox_image() { sed -n 's/^ *image: *\([^ ]*foxglove:[^ ]*\).*/\1/p' | head -1; }
old_runtime=$(git show "$OLD_TAG:runtimes/gvisor.yaml") || { echo "no runtimes/gvisor.yaml at $OLD_TAG"; exit 1; }
was=$(sandbox_image <<<"$old_runtime"); is=$(tr -d '\r' < runtimes/gvisor.yaml | sandbox_image)
[ -n "$was" ] && [ "$was" = "$is" ] || { echo "sandboxes of $OLD_TAG have the image '$was', this release's '$is': they move to it, so this test cannot tell whether their containers would stay"; exit 1; }
# Left by a run that was killed
docker rmi "$KEEP_OLD" "$KEEP_NEW" >/dev/null 2>&1 || true
trap cleanup EXIT
git show "$OLD_TAG:docker-compose.yml" > "$OLD" || fail "no docker-compose.yml at $OLD_TAG"
image_id() { local c; c=$(docker create --network none "$1") || return 1; docker inspect --format '{{.Image}}' "$c"; docker rm -v "$c" >/dev/null; }
docker tag "$image" "$KEEP_NEW" || fail "cannot tag the image under test ($image)"
docker pull -q "$RELEASED" >/dev/null || fail "cannot pull $RELEASED"
docker tag "$RELEASED" "$KEEP_OLD"; docker tag "$KEEP_NEW" "$image"
[ "$(image_id "$image")" = "$new_id" ] || fail "$image is not the image under test any more"
[ "$(image_id "$KEEP_OLD")" != "$new_id" ] || fail "the image under test is the released one of $OLD_TAG"

# ── [1/3] The release before, and its sandboxes ──────────────────────────────
# A runtime of one's own, as docs/runtimes-templates.md has it: gvisor without its egress block, so without a gateway
grep -q '^egress:' <<<"$old_runtime" || fail "runtimes/gvisor.yaml of $OLD_TAG has no egress block to leave out"
grep -v '^egress:' <<<"$old_runtime" > "runtimes/$OWN_RUNTIME.yaml"; chmod a+r "runtimes/$OWN_RUNTIME.yaml"
{ echo 'services:'; for s in p9m p9m-executor docker-filter; do printf '  %s:\n    volumes: ["./runtimes/%s.yaml:/app/runtimes/%s.yaml:ro"]\n' "$s" "$OWN_RUNTIME" "$OWN_RUNTIME"; done; } > "$work/own-runtime.yml"
{ grep -v '^ALLOWED_RUNTIMES=' "$work/env"; echo 'ALLOWED_RUNTIMES=all'; } > .env
# As on a server that never had this release: there is no way back to an older one
docker compose stop p9m p9m-login p9m-executor >/dev/null 2>&1 || fail "docker compose stop"
echo "{\"version\":\"${OLD_TAG#v}\"}" | sudo tee data/executor/version.json >/dev/null
old up -d --wait --remove-orphans > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d with the file of $OLD_TAG"; }
wait_api || fail "the web of $OLD_TAG does not answer"
info "[1/3] four sandboxes under $OLD_TAG"
for n in $ALL; do
  runtime=gvisor; [ "$n" != "$OWN" ] || runtime=$OWN_RUNTIME
  api 201 POST /sandboxes -d "{\"runtime\":\"$runtime\",\"template\":\"starter\",\"idle_timeout\":\"2h\"}"
  FULL[$n]=$(jq -er .name "$work/body") || fail "POST /sandboxes gave no name: $(head -c 600 "$work/body")"
done
for n in $ALL; do
  wait_app "$n" 300
  docker exec "${FULL[$n]}" sh -c "echo marker-$n > $MARKER && echo home-$n > /home/p9m-kept && sync" || fail "cannot write into ${FULL[$n]}"
  marked "$n" "$OLD_TAG"; kept "$n" "$OLD_TAG"
done
for n in "$GATED" "$ASLEEP" "$DEEP"; do
  image_then=$(gateway_image "$n")
  [ -n "$image_then" ] || fail "${FULL[$n]} has no gateway under $OLD_TAG (EGRESS_FIREWALL?)"
  [ "$image_then" = "$OLD_GATEWAY_IMAGE" ] || fail "the gateway of ${FULL[$n]} is on $image_then under $OLD_TAG instead of $OLD_GATEWAY_IMAGE"
done
! docker inspect "${FULL[$OWN]}-egress" >/dev/null 2>&1 || fail "${FULL[$OWN]}, on a runtime of one's own, has a gateway"
api 200 POST "/sandboxes/${FULL[$ASLEEP]}/stop"; wait_status "$ASLEEP" exited 240
api 200 POST "/sandboxes/${FULL[$DEEP]}/deep-sleep"; wait_status "$DEEP" deep_sleep 240
[ -z "$(containers "$DEEP")" ] || fail "${FULL[$DEEP]} has containers in deep sleep"
for n in $RUNNING; do wait_sessions "$n"; done
declare -A MACHINE=() REST=()
for n in $RUNNING "$ASLEEP"; do
  MACHINE[$n]=$(machine "$n"); REST[$n]=$(untouched "$n")
  [ "${MACHINE[$n]}" != none ] || fail "${FULL[$n]} has no container"
  # The sandbox, dns, frps and socat
  [ "$(wc -l <<<"${REST[$n]}")" = 4 ] || fail "${FULL[$n]} has other containers than its four and its gateway: ${REST[$n]}"
done
filtered "$GATED" "$OLD_TAG"
GATEWAY=$(container_id "${FULL[$GATED]}-egress")
[ "$GATEWAY" != none ] || fail "no gateway of ${FULL[$GATED]}"
# The one asleep gets new containers: Docker's own words for the store, and one made by its image's name
RENEWS=''
if docker info --format '{{json .DriverStatus}}' | grep -q 'io\.containerd\.snapshotter\.' && ! by_id "$ASLEEP"; then RENEWS=1; info "containerd image store: ${FULL[$ASLEEP]}, asleep, is to get new containers"; fi
RAN=$(last_ran "$ASLEEP"); [ -n "$RAN" ] || fail "$OLD_TAG does not say when ${FULL[$ASLEEP]} last ran"
# In the upgrade it is looked at by itself then
STAYS="$ALL"; [ -z "$RENEWS" ] || STAYS="$RUNNING $DEEP"
ALL_BEFORE=$(everything "$STAYS")
ENVOY_BEFORE=$(envoy_sum)
pass "$OLD_TAG: one runs behind its gateway, one without one, one is asleep, one in deep sleep; the gateways are on $(gateway_image "$GATED")"

# ── [2/3] The upgrade ────────────────────────────────────────────────────────
info "[2/3] docker compose up -d with this checkout's files"
for n in $RUNNING; do (while :; do t=$(date +%s.%N); a=$(app "$n"); echo "$t ${a:-none}"; sleep 0.5; done > "$work/probe$n") & watchers+=($!); done
sleep 2
project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$(docker compose ps -q p9m)")
OLD_EXECUTOR=$(executor_id); [ -n "$project" ] && [ -n "$OLD_EXECUTOR" ] || fail "no p9m-executor of $OLD_TAG runs (project '$project')"
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
if [ -n "$MOVES" ]; then
# Not waited for: p9m-executor's migrations begin meanwhile
docker compose up -d --remove-orphans > "$work/up" 2>&1 & up_pid=$!
until_true 420 "p9m-executor of this checkout runs" new_executor
until_true 420 "the old gateway of ${FULL[$GATED]} goes" gone "$GATEWAY"
docker kill "$EXECUTOR" >/dev/null || fail "p9m-executor could not be killed"
[ -n "$up_code" ] || { up_code=0; wait "$up_pid" || up_code=$?; }
up_pid=''
[ "$up_code" = 0 ] || info "docker compose up -d ended with an error, since p9m-executor was killed"
note=$(sudo sh -c "cat opt/sandboxes/*/${FULL[$GATED]}/egress-move.json" 2>/dev/null || true)
jq -e '(.renew // []) | length > 0' >/dev/null 2>&1 <<<"$note" || fail "p9m-executor was killed while it made the gateway of ${FULL[$GATED]} anew, but nothing says what is still to be made: '$(head -c 300 <<<"$note")'"
[ "$(machine "$GATED")" = "${MACHINE[$GATED]}" ] || fail "the container of ${FULL[$GATED]} was '${MACHINE[$GATED]}' and is '$(machine "$GATED")' after p9m-executor was killed"
pass "p9m-executor killed while it made the gateway of ${FULL[$GATED]} anew: still to be made: $(jq -r '.renew | join(", ")' <<<"$note")"
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
fi
docker compose up -d --wait --remove-orphans > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d with this checkout's files"; }
[ "$(docker inspect --format '{{.Image}}' "$(docker compose ps -q p9m-executor)")" = "$new_id" ] || fail "p9m-executor does not run the image under test"
wait_round
wait_api || fail "the web does not answer after the upgrade"
if [ -z "$MOVES" ]; then
  now=$(everything "$STAYS") restarted=''
  if [ "$(envoy_sum)" != "$ENVOY_BEFORE" ]; then
    [ "$now" != "$ALL_BEFORE" ] || fail "the gateway of ${FULL[$GATED]} has another configuration, but was not restarted with it"
    ALL_BEFORE=$(but_gateway_start <<<"$ALL_BEFORE"); now=$(but_gateway_start <<<"$now"); restarted=1
  fi
  [ "$now" = "$ALL_BEFORE" ] || { diff <(echo "$ALL_BEFORE") <(echo "$now") || true; fail "a container of a sandbox was made anew, started or stopped, and nothing of it had to be"; }
  pass "every container of the sandboxes${RENEWS:+ but the one asleep}, their gateways too, is the one it was${restarted:+; the gateway of the one that runs was restarted, for its new configuration}"
fi
for n in $RUNNING; do
  wait_app "$n" 120
  [ "$(untouched "$n")" = "${REST[$n]}" ] || { diff <(echo "${REST[$n]}") <(untouched "$n") || true; fail "a container of ${FULL[$n]} other than its gateway was made anew or restarted"; }
  marked "$n" "after the upgrade"; kept "$n" "after the upgrade"
done
[ -z "$(gateway_image "$OWN")" ] || fail "${FULL[$OWN]}, on a runtime of one's own, has a gateway after the upgrade"
gateway_now "$GATED" "after the upgrade"
[ "$(docker inspect --format '{{.State.Status}}' "${FULL[$GATED]}-egress")" = running ] || fail "the gateway of ${FULL[$GATED]} does not run"
sleep 3 # some more probes of each
kill "${watchers[@]}" 2>/dev/null || true; watchers=()
[ -z "$(sudo sh -c "ls opt/sandboxes/*/${FULL[$GATED]}/egress-move.json" 2>/dev/null)" ] || fail "the gateway of ${FULL[$GATED]} is made, but is still noted as to be made"
filtered "$GATED" "after the upgrade"
pass "those that run have the same containers, not restarted, with their files; the gateway is on $GATEWAY_IMAGE, and filters as before; the apps answer; the one without a gateway still has none"
if [ -n "$RENEWS" ]; then
  # In the background, once the migrations are through
  t=$(date +%s)
  until by_id "$ASLEEP" && [ "$(containers "$ASLEEP" | wc -l)" = 5 ]; do
    [ $(( $(date +%s) - t )) -lt 180 ] || { docker compose logs --no-color --since "$since" p9m-executor 2>&1 | grep -F '[containers]' || true; fail "the sleeping ${FULL[$ASLEEP]} did not get its five containers anew in 3 minutes"; }
    sleep 2
  done
  sleep 3 # none is started after it
  for id in $(awk '{ print $2 }' <<<"${REST[$ASLEEP]}"); do ! docker inspect --type container "$id" >/dev/null 2>&1 || fail "an old container of ${FULL[$ASLEEP]} is still there beside the new ones"; done
  MACHINE[$ASLEEP]=$(machine "$ASLEEP")
  docker compose logs --no-color --no-log-prefix --since "$since" p9m-executor 2>&1 | grep -F '[containers]' || true
else
  [ "$(untouched "$ASLEEP")" = "${REST[$ASLEEP]}" ] || { diff <(echo "${REST[$ASLEEP]}") <(untouched "$ASLEEP") || true; fail "a container of the sleeping ${FULL[$ASLEEP]} other than its gateway was made anew or started"; }
fi
[ "$(last_ran "$ASLEEP")" = "$RAN" ] || fail "${FULL[$ASLEEP]} last ran at $RAN, and after the upgrade at '$(last_ran "$ASLEEP")'"
s=$(status "$ASLEEP"); [[ "$s" = exited || "$s" = created ]] || fail "${FULL[$ASLEEP]} was asleep and is now '$s'"
[ -z "$(docker ps -q --filter "label=com.docker.compose.project=${FULL[$ASLEEP]}")" ] || fail "something of the sleeping ${FULL[$ASLEEP]} runs: $(docker ps --filter "label=com.docker.compose.project=${FULL[$ASLEEP]}" --format '{{.Names}}' | tr '\n' ' ')"
gateway_now "$ASLEEP" "after the upgrade, asleep"
[ "$(status "$DEEP")" = deep_sleep ] && [ -z "$(containers "$DEEP")" ] || fail "${FULL[$DEEP]} was in deep sleep and is now '$(status "$DEEP")'"
what='the same containers but for its gateway'; [ -z "$RENEWS" ] || what='new containers, made by their images'"'"' ids'
pass "the one asleep is asleep, with $what, and last ran when it did; the one in deep sleep has none"

# ── [3/3] Once only, and the wakes ───────────────────────────────────────────
info "[3/3] another start of p9m-executor, then the wakes"
before=$(everything)
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
docker compose restart p9m-executor > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose restart p9m-executor"; }
wait_round
wait_api || fail "the web does not answer after p9m-executor's restart"
[ "$(everything)" = "$before" ] || { diff <(echo "$before") <(everything) || true; fail "another start of p9m-executor made or restarted a container"; }
for n in $RUNNING; do wait_app "$n" 60; done
pass "another start of p9m-executor makes and restarts nothing"
wait_app "$ASLEEP" 180; wait_app "$DEEP" 300
[ "$(id_of "$ASLEEP")" = "${MACHINE[$ASLEEP]%% *}" ] || fail "the wake of ${FULL[$ASLEEP]} made its container anew"
[ -n "$RENEWS" ] || marked "$ASLEEP" "after its wake"
[ -z "$RENEWS" ] || docker exec "${FULL[$ASLEEP]}" test ! -e "$MARKER" || fail "${FULL[$ASLEEP]} has new containers, and $MARKER still"
docker exec "${FULL[$DEEP]}" test ! -e "$MARKER" || fail "${FULL[$DEEP]}, made anew at its wake, has $MARKER still: that file does not tell whether a container was made anew"
for n in "$ASLEEP" "$DEEP"; do kept "$n" "after its wake"; gateway_now "$n" "after its wake"; done
pass "the one asleep and the one in deep sleep wake at a visit, behind the gateway of this release"

# What it asked of Docker was never refused, and no file was
log=$(docker compose logs --no-color --no-log-prefix docker-filter 2>&1 | grep ' refused ' || true)
[ -z "$log" ] || { tail -20 <<<"$log"; fail "docker-filter refused calls"; }
log=$(docker compose logs --no-color --no-log-prefix p9m p9m-executor 2>&1 | grep -E 'EACCES|EPERM|FATAL' || true)
[ -z "$log" ] || { tail -20 <<<"$log"; fail "a file was refused"; }

echo ""
echo "Seconds without the app of each running sandbox, in the whole upgrade:"
for n in $RUNNING; do
  what="behind its gateway${MOVES:+, p9m-executor killed meanwhile}"; [ "$n" != "$OWN" ] || what="on a runtime of one's own, without a gateway"
  echo "  ${FULL[$n]}: $(silent "$n") s ($what)"
done
echo ""
echo -e "${GREEN}The upgrade from $OLD_TAG${MOVES:+, a new gateway for each sandbox}: passed${RESET}"
