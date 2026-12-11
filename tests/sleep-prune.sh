#!/usr/bin/env bash
# Integration test: a sandbox that falls asleep cleans its inner Docker (dangling images no container uses, the whole
# build cache) and keeps everything else: tagged images, every container with its layer, the volumes.
#
# Usage: bash tests/sleep-prune.sh   (from the repo root; the stack running on any runtime)
#
# Env vars (all optional):
#   P9M_API     - default http://localhost:8081
#   P9M_TOKEN   - default abc123
#   HOST_DOMAIN - default lvh.me
#   TRAEFIK_URL - default http://localhost

set -euo pipefail
export MSYS_NO_PATHCONV=1
. "$(dirname "$0")/sandbox-exec.sh"

P9M_API="${P9M_API:-http://localhost:8081}"
P9M_TOKEN="${P9M_TOKEN:-abc123}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

NAME="sp$(printf '%x' $((RANDOM * RANDOM)) | tail -c 6)"
FULL="p9m-$NAME"
ECHO_HOST="$NAME-inner-http-echo-port5678.$HOST_DOMAIN"
AUTH=(-H "Authorization: Bearer $P9M_TOKEN")

api() { curl -s -m 20 "${AUTH[@]}" "$P9M_API/sandboxes/$FULL$1"; }
status() { api "" | jq -r .status; }
body() { curl -s -m 10 -H "Host: $ECHO_HOST" "$TRAEFIK_URL/" | head -c 20000; }
# A request to the app, so Sablier counts the sandbox as used; a slow or failed answer is not a test failure
keepalive() { body >/dev/null || true; }
wait_status() { # $1 wanted status, $2 deadline seconds
  local t; t=$(date +%s)
  until [ "$(status)" = "$1" ]; do
    [ $(( $(date +%s) - t )) -lt "$2" ] || fail "status never became $1 (now: $(status))"
    sleep 5
  done
}
# In the sandbox's inner Docker (a shell command, so pipes and quotes work)
inner() { sbx "$FULL" sh -c "$1"; }
ids() { inner "docker ps -aq --no-trunc" | sort; }
has_image() { inner "docker image inspect $1 >/dev/null 2>&1"; }
cache_records() { inner "docker system df --format '{{.Type}}|{{.TotalCount}}'" | grep '^Build Cache' | cut -d'|' -f2 | tr -d '\r'; }
sums() { inner "docker exec worker md5sum /data/vfile /layerfile" | tr -d '\r'; }

cleanup() {
  echo ""
  info "Cleanup: archiving $FULL"
  curl -s -m 600 -X DELETE "${AUTH[@]}" "$P9M_API/sandboxes/$FULL" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo ""
echo "=== Sleep prune integration test ==="
info "[1/8] Creating $FULL (idle_timeout 2m)..."
curl -sf -X POST -H "Content-Type: application/json" "${AUTH[@]}" \
  -d "{\"name\":\"$NAME\",\"template\":\"starter\",\"idle_timeout\":\"2m\"}" \
  "$P9M_API/sandboxes" >/dev/null || fail "POST /sandboxes failed"
for i in $(seq 1 40); do [ "$(body | head -c 5)" = "hello" ] && break; sleep 3; done
[ "$(body | head -c 5)" = "hello" ] || fail "app never answered"
WANT_GRACE=120; is_vm "$FULL" && WANT_GRACE=180
GRACE=$(docker inspect -f '{{.Config.StopTimeout}}' "$FULL")
[ "$GRACE" = "$WANT_GRACE" ] || fail "the sandbox container's StopTimeout is $GRACE, expected $WANT_GRACE"
pass "Created and serving; its stop timeout is ${GRACE}s"

# Every request to the app restarts the 2m idle timer: one before each slow step, so Sablier does not stop it mid-test
info "[2/8] Filling its inner Docker..."
keepalive
inner "set -e
  until docker info >/dev/null 2>&1; do sleep 1; done; docker pull -q busybox:1.36 >/dev/null
  mkdir -p /tmp/b1 /tmp/b2 /tmp/b3
  # Built here, tagged keepme, and run: its first build becomes dangling below while this container still uses it
  printf 'FROM busybox:1.36\nRUN echo v1 > /v && head -c 200000 /dev/urandom > /blob1\nCMD [\"sleep\",\"1000000\"]\n' > /tmp/b1/Dockerfile
  docker build -q -t keepme:latest /tmp/b1 >/dev/null
  docker run -d --name worker --restart unless-stopped -v pdata:/data keepme:latest >/dev/null
  docker exec worker sh -c 'head -c 300000 /dev/urandom > /data/vfile; head -c 300000 /dev/urandom > /layerfile'
  # A stopped container
  docker create --name stopped busybox:1.36 true >/dev/null" >/dev/null
keepalive
IN_USE_DANGLING=$(inner "docker inspect -f '{{.Image}}' worker" | tr -d '\r')
[ -n "$IN_USE_DANGLING" ] || fail "no image ID for the worker"
keepalive
inner "set -e
  printf 'FROM busybox:1.36\nRUN echo v2 > /v && head -c 200000 /dev/urandom > /blob2\nCMD [\"sleep\",\"1000000\"]\n' > /tmp/b1/Dockerfile
  docker build -q -t keepme:latest /tmp/b1 >/dev/null
  # An image no container uses that goes dangling: built, then its tag moved to a changed build
  printf 'FROM busybox:1.36\nRUN echo u1 > /u && head -c 200000 /dev/urandom > /blob3\n' > /tmp/b2/Dockerfile
  docker build -q -t unused:1 /tmp/b2 >/dev/null" >/dev/null
UNUSED_DANGLING=$(inner "docker image inspect -f '{{.Id}}' unused:1" | tr -d '\r')
keepalive
inner "set -e
  printf 'FROM busybox:1.36\nRUN echo u2 > /u && head -c 200000 /dev/urandom > /blob4\n' > /tmp/b2/Dockerfile
  docker build -q -t unused:1 /tmp/b2 >/dev/null
  # Tagged, built and never run
  printf 'FROM busybox:1.36\nRUN echo t > /t && head -c 200000 /dev/urandom > /blob5\n' > /tmp/b3/Dockerfile
  docker build -q -t tagged-unrun:1 /tmp/b3 >/dev/null" >/dev/null
TAGGED_ID=$(inner "docker image inspect -f '{{.Id}}' tagged-unrun:1" | tr -d '\r')
DANGLING_NOW=$(inner "docker image ls -f dangling=true -q --no-trunc" | tr -d '\r')
echo "$DANGLING_NOW" | grep -qF "$IN_USE_DANGLING" || fail "the worker's image is not dangling ($DANGLING_NOW)"
echo "$DANGLING_NOW" | grep -qF "$UNUSED_DANGLING" || fail "the unused image is not dangling ($DANGLING_NOW)"
[ "$(cache_records)" -gt 0 ] || fail "no build cache to clean"
SUMS_BEFORE=$(sums); IDS_BEFORE=$(ids)
# The last request: the idle time of step 3 counts from here
keepalive
[ "$(echo "$SUMS_BEFORE" | wc -l)" -eq 2 ] || fail "checksums: $SUMS_BEFORE"
pass "Filled: $(echo "$IDS_BEFORE" | wc -l) containers, 2 dangling images (one in use), a tagged image, $(cache_records) build cache records"

info "[3/8] Waiting for Sablier to stop it (idle), cleaning as it stops..."
wait_status exited 420
pass "Asleep (exited)"

info "[4/8] The log line and last_prune..."
LINE=$(docker logs "$FULL" 2>&1 | grep -F '[p9m-prune] freed ' | tail -1 || true)
[ -n "$LINE" ] || fail "no '[p9m-prune] freed ' line in the container's log: $(docker logs "$FULL" 2>&1 | grep -F p9m-prune | tail -3)"
echo "$LINE" | grep -q 'images .*build cache' || fail "unexpected line: $LINE"
LP=$(api "" | jq -r '.last_prune.line // empty')
echo "$LP" | grep -qF '[p9m-prune] freed ' || fail "last_prune: $(api "" | jq -c .last_prune)"
pass "Logged and shown: $LP"

info "[5/8] Waking it with a request to its app..."
T=$(date +%s)
until [ "$(body | head -c 5)" = "hello" ]; do
  [ $(( $(date +%s) - T )) -lt 180 ] || fail "app not back within 180s, last: $(body | head -c 200)"
  sleep 3
done
until [ "$(inner "docker inspect -f '{{.State.Running}}' worker" 2>/dev/null | tr -d '\r')" = true ]; do
  [ $(( $(date +%s) - T )) -lt 240 ] || fail "the worker container did not come back"
  sleep 3
done
pass "App back and the worker running after $(( $(date +%s) - T ))s"

info "[6/8] What stayed and what went..."
keepalive
IDS_AFTER=$(ids)
MISSING=$(comm -23 <(echo "$IDS_BEFORE") <(echo "$IDS_AFTER"))
[ -z "$MISSING" ] || fail "containers gone after the wake: $MISSING"
pass "Every container is still there"
SUMS_AFTER=$(sums)
[ "$SUMS_BEFORE" = "$SUMS_AFTER" ] || fail "checksums changed: $SUMS_BEFORE vs $SUMS_AFTER"
pass "The named volume's file and the container layer's file have the same md5"
has_image "$IN_USE_DANGLING" || fail "the dangling image a container uses was removed"
pass "The dangling image a container uses stayed"
has_image "$UNUSED_DANGLING" && fail "the dangling image no container uses is still there"
pass "The dangling image no container uses is gone"
[ "$(inner "docker image inspect -f '{{.Id}}' tagged-unrun:1" | tr -d '\r')" = "$TAGGED_ID" ] || fail "the tagged image changed or is gone"
inner "docker image inspect keepme:latest >/dev/null" || fail "keepme:latest is gone"
pass "Tagged images stayed"
[ "$(cache_records)" = 0 ] || fail "build cache left: $(inner 'docker buildx du 2>&1 | tail -5')"
pass "The build cache is gone"

info "[7/8] Deep sleep..."
curl -sf -m 600 -X POST "${AUTH[@]}" "$P9M_API/sandboxes/$FULL/deep-sleep" >/dev/null || fail "POST deep-sleep failed"
wait_status deep_sleep 300
pass "In deep sleep"

info "[8/8] last_prune after deep sleep..."
LP=$(api "" | jq -r '.last_prune.line // empty')
echo "$LP" | grep -qF '[p9m-prune] freed ' || fail "last_prune after deep sleep: $(api "" | jq -c .last_prune)"
pass "Still given: $LP"

echo ""
echo "=== All checks passed ==="
