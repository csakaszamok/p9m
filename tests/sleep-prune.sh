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

FULL= ECHO_HOST=   # from the create's answer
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
# The file in the writable layer of the stopped container made from the in-use dangling image (copied out: it never runs)
frozen_sum() { inner "rm -f /tmp/frozen-out; docker cp frozen:/frozenfile /tmp/frozen-out && md5sum < /tmp/frozen-out" | tr -d '\r'; }
last_prune_at() { api "" | jq -r '.last_prune.at // empty'; }
# Wakes it with requests to its app; waits for the app and the worker container
wake() { # $1 label
  local t; t=$(date +%s)
  until [ "$(body | head -c 5)" = "hello" ]; do
    [ $(( $(date +%s) - t )) -lt 240 ] || fail "app not back within 240s, last: $(body | head -c 200)"
    sleep 3
  done
  until [ "$(inner "docker inspect -f '{{.State.Running}}' worker" 2>/dev/null | tr -d '\r')" = true ]; do
    [ $(( $(date +%s) - t )) -lt 300 ] || fail "the worker container did not come back"
    sleep 3
  done
  pass "App back and the worker running after $(( $(date +%s) - t ))s ($1)"
}
# Everything that must survive a stop that cleans: containers, their layers, the volume, the kept images
check_kept() { # $1 label
  keepalive
  local ids_after missing
  ids_after=$(ids)
  missing=$(comm -23 <(echo "$IDS_BEFORE") <(echo "$ids_after"))
  [ -z "$missing" ] || fail "containers gone after $1: $missing"
  pass "Every container is still there ($1)"
  [ "$SUMS_BEFORE" = "$(sums)" ] || fail "checksums changed after $1: $SUMS_BEFORE vs $(sums)"
  pass "The named volume's file and the container layer's file have the same md5 ($1)"
  [ "$(inner "docker inspect -f '{{.State.Running}}' frozen" | tr -d '\r')" = false ] || fail "the stopped container frozen is gone or running ($1)"
  [ "$(inner "docker inspect -f '{{.Image}}' frozen" | tr -d '\r')" = "$IN_USE_DANGLING" ] || fail "frozen is not on the dangling image any more ($1)"
  [ "$(frozen_sum)" = "$FROZEN_SUM" ] || fail "the file in frozen's writable layer changed after $1: $(frozen_sum) vs $FROZEN_SUM"
  pass "The stopped container on the dangling image is there, still stopped, its layer's file with the same md5 ($1)"
  has_image "$IN_USE_DANGLING" || fail "the dangling image containers use was removed ($1)"
  pass "The dangling image containers use stayed ($1)"
  [ "$(inner "docker image inspect -f '{{.Id}}' tagged-unrun:1" | tr -d '\r')" = "$TAGGED_ID" ] || fail "the tagged image changed or is gone ($1)"
  inner "docker image inspect keepme:latest >/dev/null" || fail "keepme:latest is gone ($1)"
  pass "Tagged images stayed ($1)"
}

cleanup() {
  echo ""
  [ -n "$FULL" ] || return 0
  info "Cleanup: archiving $FULL"
  curl -s -m 600 -X DELETE "${AUTH[@]}" "$P9M_API/sandboxes/$FULL" >/dev/null 2>&1 || true
}
trap cleanup EXIT

echo ""
echo "=== Sleep prune integration test ==="
info "[1/9] Creating a sandbox (idle_timeout 2m)..."
CREATED=$(curl -sf -X POST -H "Content-Type: application/json" "${AUTH[@]}" \
  -d "{\"template\":\"starter\",\"idle_timeout\":\"2m\"}" \
  "$P9M_API/sandboxes") || { unnamed "create"; fail "POST /sandboxes failed"; }
FULL=$(name_of "$CREATED") || { unnamed "create"; fail "POST /sandboxes: no name in the answer"; }
ECHO_HOST="${FULL#p9m-}-inner-http-echo-port5678.$HOST_DOMAIN"
for i in $(seq 1 40); do [ "$(body | head -c 5)" = "hello" ] && break; sleep 3; done
[ "$(body | head -c 5)" = "hello" ] || fail "app never answered"
WANT_GRACE=180; is_vm "$FULL" && WANT_GRACE=240
GRACE=$(docker inspect -f '{{.Config.StopTimeout}}' "$FULL")
[ "$GRACE" = "$WANT_GRACE" ] || fail "the sandbox container's StopTimeout is $GRACE, expected $WANT_GRACE"
pass "Created $FULL, serving; its stop timeout is ${GRACE}s"

# Every request to the app restarts the 2m idle timer: one before each slow step, so Sablier does not stop it mid-test
info "[2/9] Filling its inner Docker..."
keepalive
inner "set -e
  until docker info >/dev/null 2>&1; do sleep 1; done; docker pull -q ghcr.io/csakaszamok/busybox:1.36 >/dev/null
  mkdir -p /tmp/b1 /tmp/b2 /tmp/b3
  # Built here without a tag (dangling from the start, as `docker build` without -t leaves it) and run: a dangling
  # image a container uses. A tag moved to a new build does not always leave a dangling image (the containerd image
  # store keeps it apart), so every dangling image here is made untagged
  printf 'FROM ghcr.io/csakaszamok/busybox:1.36\nRUN echo v1 > /v && head -c 200000 /dev/urandom > /blob1\nCMD [\"sleep\",\"1000000\"]\n' > /tmp/b1/Dockerfile
  docker build -q /tmp/b1 > /tmp/inuse.id
  docker run -d --name worker --restart unless-stopped -v pdata:/data \$(cat /tmp/inuse.id) >/dev/null
  docker exec worker sh -c 'head -c 300000 /dev/urandom > /data/vfile; head -c 300000 /dev/urandom > /layerfile'
  # A stopped container
  docker create --name stopped ghcr.io/csakaszamok/busybox:1.36 true >/dev/null" >/dev/null
keepalive
IN_USE_DANGLING=$(inner "docker inspect -f '{{.Image}}' worker" | tr -d '\r')
[ -n "$IN_USE_DANGLING" ] || fail "no image ID for the worker"
keepalive
inner "set -e
  # Tagged, built and never run (two of them)
  printf 'FROM ghcr.io/csakaszamok/busybox:1.36\nRUN echo v2 > /v && head -c 200000 /dev/urandom > /blob2\nCMD [\"sleep\",\"1000000\"]\n' > /tmp/b1/Dockerfile
  docker build -q -t keepme:latest /tmp/b1 >/dev/null
  printf 'FROM ghcr.io/csakaszamok/busybox:1.36\nRUN echo t > /t && head -c 200000 /dev/urandom > /blob5\n' > /tmp/b3/Dockerfile
  docker build -q -t tagged-unrun:1 /tmp/b3 >/dev/null
  # A dangling image no container uses: built without a tag
  printf 'FROM ghcr.io/csakaszamok/busybox:1.36\nRUN echo u1 > /u && head -c 200000 /dev/urandom > /blob3\n' > /tmp/b2/Dockerfile
  docker build -q /tmp/b2 > /tmp/unused.id" >/dev/null
UNUSED_DANGLING=$(inner "cat /tmp/unused.id" | tr -d '\r')
[ -n "$UNUSED_DANGLING" ] || fail "no image ID for the unused dangling image"
keepalive
# A stopped container made from the dangling image the worker runs, with a file of its own in its writable layer
inner "set -e
  docker create --name frozen $IN_USE_DANGLING >/dev/null
  head -c 300000 /dev/urandom > /tmp/frozenfile
  docker cp /tmp/frozenfile frozen:/frozenfile
  rm -f /tmp/frozenfile" >/dev/null
FROZEN_SUM=$(frozen_sum)
[ -n "$FROZEN_SUM" ] || fail "no checksum for the file in frozen's layer"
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

info "[3/9] Waiting for Sablier to stop it (idle), cleaning as it stops..."
wait_status exited 420
pass "Asleep (exited)"

info "[4/9] The log line and last_prune..."
LINE=$(docker logs "$FULL" 2>&1 | grep -F '[p9m-prune] freed ' | tail -1 || true)
[ -n "$LINE" ] || fail "no '[p9m-prune] freed ' line in the container's log: $(docker logs "$FULL" 2>&1 | grep -F p9m-prune | tail -3)"
echo "$LINE" | grep -q 'images .*build cache' || fail "unexpected line: $LINE"
LP=$(api "" | jq -r '.last_prune.line // empty')
echo "$LP" | grep -qF '[p9m-prune] freed ' || fail "last_prune: $(api "" | jq -c .last_prune)"
pass "Logged and shown: $LP"

info "[5/9] Waking it with a request to its app..."
wake "from sleep"

info "[6/9] What stayed and what went..."
check_kept "the sleep"
has_image "$UNUSED_DANGLING" && fail "the dangling image no container uses is still there"
pass "The dangling image no container uses is gone"
[ "$(cache_records)" = 0 ] || fail "build cache left: $(inner 'docker buildx du 2>&1 | tail -5')"
pass "The build cache is gone"

info "[7/9] Deep sleep..."
keepalive
AT_BEFORE=$(last_prune_at)
TOTAL_BEFORE=$(api "" | jq -r '.prune_total.bytes // 0')
[ -n "$AT_BEFORE" ] || fail "no last_prune.at before deep sleep: $(api "" | jq -c .last_prune)"
curl -sf -m 600 -X POST "${AUTH[@]}" "$P9M_API/sandboxes/$FULL/deep-sleep" >/dev/null || fail "POST deep-sleep failed"
wait_status deep_sleep 300
pass "In deep sleep"
TOTAL=$(api "" | jq -r '.prune_total.bytes // empty')
[ "${TOTAL:-0}" -gt 0 ] && [ "$TOTAL" -ge "$TOTAL_BEFORE" ] || fail "prune_total did not keep the first stop's: before $TOTAL_BEFORE, after ${TOTAL:-none}"
pass "The total stays through deep sleep: $TOTAL_BEFORE -> $TOTAL bytes"

info "[8/9] last_prune after deep sleep: the deep-sleep stop's own line..."
AT_AFTER=$(last_prune_at)
LP=$(api "" | jq -r '.last_prune.line // empty')
echo "$LP" | grep -qF '[p9m-prune] freed ' || fail "last_prune after deep sleep: $(api "" | jq -c .last_prune)"
[ -n "$AT_AFTER" ] && [ "$(date -d "$AT_AFTER" +%s)" -gt "$(date -d "$AT_BEFORE" +%s)" ] \
  || fail "last_prune.at did not move on with the deep-sleep stop: before $AT_BEFORE, after ${AT_AFTER:-none}"
pass "From the deep-sleep stop ($AT_BEFORE -> $AT_AFTER): $LP"

info "[9/9] Waking it from deep sleep with a request to its app..."
wake "from deep sleep"
check_kept "the deep sleep"

echo ""
echo "=== All checks passed ==="
