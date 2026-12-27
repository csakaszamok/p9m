#!/usr/bin/env bash
# Integration test: a stop of the whole server that wakes the same sandboxes afterwards (scripts/pause.mjs).
# Three sandboxes run, one of them never sleeping, and a fourth was put to sleep by hand. pause.mjs stop puts the three
# to sleep and nothing wakes them while the services are still up, the session watch neither; then docker compose stop
# and up -d. The same three run again by themselves, the fourth sleeps, and the list of them is gone.
# Then once more, but p9m-executor is killed while one of them is on its way down: an app in it does not end when asked
# to, so its stop takes most of a minute, and Docker goes on with it without the executor. The next start of the
# executor has to end that stop first: all three run again, and are still up a while later.
# It stops the whole stack: for a throw-away server only. Sandboxes of others that run there are stopped and woken too.
#
# Usage: P9M_TOKEN=… bash tests/pause.sh   (in the folder of the stack's docker-compose.yml)
#
# Env vars (optional): P9M_API (http://localhost:8081), WAKE_DEADLINE (300: after up -d, until all three run),
#   STAY_UP (60: seconds they are watched after the crash)

set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"   # name_of, unnamed

P9M_API="${P9M_API:-http://localhost:8081}"
WAKE_DEADLINE="${WAKE_DEADLINE:-300}"
STAY_UP="${STAY_UP:-60}"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

MADE=() down=''   # the sandboxes of this test, from the creates' answers; whether the stack is stopped
work=$(mktemp -d)

cleanup() {
  set +e
  [ -z "$down" ] || docker compose up -d --wait >/dev/null 2>&1 || echo "WARN: Purgatorium did not come back"
  for n in "${MADE[@]}"; do
    info "Cleanup: deleting $n"
    curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$n"
  done
  rm -rf "$work"
}
trap cleanup EXIT

# Prints the status (000: no answer); the body is in $work/body
token() { curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "${@:3}" "$P9M_API$2" || true; }
status() { curl -s -m 30 -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$1" | grep -o '"status":"[^"]*"' | head -1 | cut -d'"' -f4 || true; }
script() { docker compose exec -T p9m-executor node "/app/scripts/$1" "${@:2}"; }
# What Docker says, also while no web answers
runs() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null || true)" = true ]; }
# service_runs SANDBOX SERVICE: whether that container of it runs
service_runs() { [ -n "$(docker ps -q --filter "label=com.docker.compose.project=$1" --filter "label=com.docker.compose.service=$2")" ]; }
started_at() { docker inspect -f '{{.State.StartedAt}}' "$1" 2>/dev/null || true; }
# all_three_run: until Purgatorium says so, or WAKE_DEADLINE
all_three_run() {
  local n deadline=$(( $(date +%s) + WAKE_DEADLINE ))
  for n in "${RAN[@]}"; do
    until [ "$(status "$n")" = running ]; do
      [ "$(date +%s)" -lt "$deadline" ] || fail "$n does not run $WAKE_DEADLINE s after the start: $(status "$n")"
      sleep 3
    done
  done
}
listed() { docker compose exec -T p9m-executor test -e /app/data/executor/paused.json; }

echo ""
echo "=== Stop of the whole server: integration test ==="

for idle in 30m 30m off 30m; do
  code=$(token POST /sandboxes -d "{\"template\":\"starter\",\"idle_timeout\":\"$idle\"}")
  case "$code" in 2*) ;; *) unnamed "create ($code)"; fail "POST /sandboxes answered $code: $(head -c 300 "$work/body")";; esac
  n=$(name_of "$(cat "$work/body")") || { unnamed "create"; fail "POST /sandboxes: no name in the answer"; }
  MADE+=("$n")
done
RAN=("${MADE[@]:0:3}") NEVER="${MADE[2]}" BY_HAND="${MADE[3]}"
code=$(token POST "/sandboxes/$BY_HAND/stop"); [ "$code" = 200 ] || fail "stop $BY_HAND: $code"
for n in "${RAN[@]}"; do [ "$(status "$n")" = running ] || fail "$n does not run: $(status "$n")"; done
pass "three run (${RAN[*]}; $NEVER never sleeps), $BY_HAND was put to sleep by hand"

# ── Only for the scripts ─────────────────────────────────────────────────────
for r in pause resume; do code=$(token POST "/$r"); [ "$code" = 403 ] || fail "ADMIN_TOKEN may POST /$r: $code (403 expected)"; done
for n in "${RAN[@]}"; do runs "$n" || fail "$n was stopped by a refused request"; done
pass "over HTTP the admin is refused too"

# ── The pause ────────────────────────────────────────────────────────────────
before=$(script pause.mjs count) || fail "pause.mjs count"
out=$(script pause.mjs stop) || fail "pause.mjs stop ended with $?"
grep -q '^PAUSED=[0-9]*$' <<<"$out" || fail "pause.mjs stop says: $out"
if grep '^FAILED=' <<<"$out"; then fail "not all could be put to sleep"; fi
[ "$(sed -n 's/^PAUSED=//p' <<<"$out")" = "$(sed -n 's/^RUNNING=//p' <<<"$before")" ] || fail "$before before it, then $out"
sleep 75 # more than a round of the session watch
for n in "${MADE[@]}"; do ! runs "$n" || fail "$n runs again while the server is being stopped"; done
[ "$(script pause.mjs count | sed -n 's/^RUNNING=//p')" = 0 ] || fail "some still run: $(script pause.mjs count)"
pass "all sleep, and stay so: the session watch leaves $NEVER alone"

# ── Stopped, and started again ───────────────────────────────────────────────
down=1
docker compose stop >/dev/null 2>&1 || fail "docker compose stop"
for n in "${MADE[@]}"; do ! runs "$n" || fail "$n runs although the server is stopped"; done
docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d"; }
down=''
all_three_run
out=$(script pause.mjs start) || fail "pause.mjs start ended with $?"
if grep '^FAILED=' <<<"$out"; then fail "not all could be woken"; fi
! listed || fail "the list of the paused sandboxes is still there"
! runs "$BY_HAND" || fail "$BY_HAND was woken, although it was put to sleep by hand"
pass "after docker compose stop and up -d the same three run, and $BY_HAND sleeps"

# ── The executor killed in the middle of a stop ──────────────────────────────
SLOW="${RAN[0]}"
for _ in $(seq 1 60); do sbx "$SLOW" docker info >/dev/null 2>&1 && break; sleep 1; done
sbx "$SLOW" docker run -d --name stubborn --stop-timeout 45 ghcr.io/csakaszamok/alpine:3.22 sh -c 'trap "" TERM; while :; do sleep 1; done' >/dev/null 2>"$work/run" \
  || fail "no app in $SLOW: $(cat "$work/run")"
before=$(started_at "$SLOW") since=$(date +%s)
# asked_to_stop: Docker has sent the sandbox's own container the signal. What its other containers do says nothing of
# that: compose stops socat beside it, and that one may take longer than the sandbox
asked_to_stop() { [ -n "$(timeout 20 docker events --since "$since" --until "$(date +%s)" --filter type=container --filter event=kill --filter "container=$SLOW" --format '{{.Action}}' || true)" ]; }
script pause.mjs stop > "$work/cut" 2>&1 &
cut=$!
asked=''
for _ in $(seq 1 240); do if asked_to_stop; then asked=1; break; fi; sleep 0.5; done
[ -n "$asked" ] || fail "$SLOW was not asked to stop within 2 minutes: $(cat "$work/cut")"
down=1
docker kill "$(docker compose ps -q p9m-executor)" >/dev/null || fail "p9m-executor could not be killed"
runs "$SLOW" || fail "$SLOW was down before p9m-executor was killed: this says nothing about a stop cut short"
wait "$cut" && fail "pause.mjs stop ended well, although p9m-executor was killed: $(cat "$work/cut")"
info "p9m-executor was killed while $SLOW was on its way down"
docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d after p9m-executor was killed"; }
down=''
# Waits for the start's own waking. Before that $SLOW may still count as running
out=$(script pause.mjs start) || fail "pause.mjs start after the crash ended with $?"
if grep '^FAILED=' <<<"$out"; then fail "not all could be woken after the crash"; fi
all_three_run
[ "$(started_at "$SLOW")" != "$before" ] || fail "$SLOW was not started again: its stop was not ended"
for _ in $(seq 1 "$((STAY_UP / 5))"); do
  for n in "${RAN[@]}"; do runs "$n" || fail "$n went down after it was woken"; done
  sleep 5
done
for n in "${RAN[@]}"; do service_runs "$n" socat || fail "$n runs, but its socat does not"; done
! listed || fail "the list of the paused sandboxes is still there after the crash"
! runs "$BY_HAND" || fail "$BY_HAND was woken after the crash, although it was put to sleep by hand"
pass "p9m-executor killed in the middle of a stop: the three run again and stay up, and $BY_HAND sleeps"

echo ""
echo "=== All checks passed ==="
