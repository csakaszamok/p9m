#!/usr/bin/env bash
# Integration test: a Sablier session that covers only a part of a sandbox.
# After docker-filter restarted, Sablier may know only some of a new sandbox's containers when its session is opened; the
# others get none, so the sandbox itself would run on after its idle timeout. That takes luck to hit, so it is made here:
# Sablier drops a container from its group when Docker says that one of that name was removed, and takes it back at its
# reconciliation, every 30 s. The sandbox is woken in between.
#
# Usage: bash tests/partial-session.sh   (on the stack's host, from the checkout it runs from)
#
# Env vars (all optional): P9M_API (http://localhost:8081), P9M_TOKEN (abc123)
#   SLEEP_DEADLINE - default 320 (seconds after the wake). The session watch finds a socat stopped alone after 5 minutes,
#                    which comes to 390 s at least: later than this, so it cannot pass for what is tested here

set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"   # name_of, unnamed

P9M_API="${P9M_API:-http://localhost:8081}"
P9M_TOKEN="${P9M_TOKEN:-abc123}"
SLEEP_DEADLINE="${SLEEP_DEADLINE:-320}"
IMAGE=ghcr.io/csakaszamok/alpine:3.22

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
info() { echo -e "${YELLOW}----${RESET} $*"; }
api() { curl -sf -H "Content-Type: application/json" -H "Authorization: Bearer $P9M_TOKEN" "$@"; }
status() { api "$P9M_API/sandboxes/$FULL" 2>/dev/null | grep -o '"status":"[^"]*"' | head -1 | cut -d'"' -f4; }
sablier_log() { docker compose logs --no-color --no-log-prefix --since "$1" sablier 2>/dev/null | sed 's/\x1b\[[0-9;]*m//g'; }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
# The containers of the sandbox that have a session, on one line
sessions() {
  docker compose exec -T p9m node -e 'fetch("http://sablier:10000/metrics").then(r=>r.text()).then(t=>console.log(t.split("\n").filter(l=>l.startsWith("sablier_session_expires_at")&&l.includes(`group="${process.argv[1]}"`)).map(l=>/instance="([^"]*)"/.exec(l)[1]).sort().join(" ")))' "$FULL"
}
fail() {
  echo -e "${RED}FAIL${RESET}: $*"
  docker compose logs --no-color --no-log-prefix --tail=200 p9m 2>/dev/null | grep -F '[sleep]' | tail -10 || true
  sablier_log "$START" | grep -F "$FULL" | tail -30 || true
  exit 1
}

START=$(now); FULL=""
wait_asleep() { # <seconds>
  local t; t=$(date +%s)
  while [ "$(status)" != exited ]; do
    [ $(( $(date +%s) - t )) -lt "$1" ] || return 1
    sleep 3
  done
}
# Docker says that a container of the sandbox's name was removed: one made under it while the real one has another
forget() {
  docker rename "$FULL" "$FULL-away"
  docker create --name "$FULL" "$IMAGE" true >/dev/null && docker rm "$FULL" >/dev/null || { docker rename "$FULL-away" "$FULL"; return 1; }
  docker rename "$FULL-away" "$FULL"
}
wait_log() { # <since> <pattern> <seconds>
  for _ in $(seq 1 "$3"); do grep -q "$2" <<<"$(sablier_log "$1")" && return 0; sleep 1; done
  return 1
}

echo "=== A Sablier session for only a part of a sandbox ==="
docker pull -q "$IMAGE" >/dev/null
CREATED=$(api -X POST -d '{"template":"starter","idle_timeout":"90s"}' "$P9M_API/sandboxes") || { unnamed "create"; fail "POST /sandboxes failed"; }
FULL=$(name_of "$CREATED") || { unnamed "create"; fail "POST /sandboxes: no name in the answer"; }
trap 'api -X DELETE "$P9M_API/sandboxes/$FULL" >/dev/null 2>&1 || true' EXIT
pass "Created: $FULL"
wait_asleep 300 || fail "the new sandbox did not fall asleep"
pass "It fell asleep"

# dropped <which time>: Sablier no longer has the sandbox, since $t. Its reconciliation may run while forget() has the
# container under the other name: it then drops the sandbox by itself, takes "-away" in, and Docker's event finds
# nothing to drop. Once it has the sandbox back (its next one), again; at most three times
dropped() {
  local try
  for try in 1 2 3; do
    t=$(now); forget || fail "could not make and remove a container under the sandbox's name"
    wait_log "$t" "removed from group.*instance=$FULL .*reason=removed" 10 && return 0
    grep -q "removed from group.*instance=$FULL .*reason=reconciliation" <<<"$(sablier_log "$t")" || fail "Sablier did not drop the sandbox from its group$1"
    info "Sablier's reconciliation ran while the sandbox had another name (try $try of 3)"
    wait_log "$t" "added to group.*instance=$FULL .*reason=" 45 || fail "Sablier did not take the sandbox back after its reconciliation$1"
  done
  fail "Sablier's reconciliation came in between three times$1"
}

# Once to learn when Sablier reconciles, then again right after: nearly 30 s until it takes the sandbox back
dropped ""
wait_log "$t" "added to group.*instance=$FULL .*reason=reconciliation" 45 || fail "Sablier did not take the sandbox back"
dropped " again"

api -X POST "$P9M_API/sandboxes/$FULL/start" >/dev/null || fail "could not start the sandbox"
woken=$(date +%s)
for _ in $(seq 1 30); do s=$(sessions); [ -n "$s" ] && break; sleep 1; done
# Its companions, with the egress gateway and the DNS forwarder (gVisor, Kata) when it has them (members of its Sablier
# group, started with the others): every one of them has a session, the sandbox container itself none
want="$FULL-frps $FULL-socat"
for c in "$FULL-egress" "$FULL-dns"; do
  if docker inspect "$c" >/dev/null 2>&1; then want=$(printf '%s\n' $want "$c" | sort | paste -sd' '); fi
done
[ "$s" = "$want" ] || fail "expected a session for $want only (not for $FULL), got: ${s:-none}"
pass "The session covers its companions only ($want), not the sandbox"

wait_asleep "$SLEEP_DEADLINE" || fail "the sandbox still runs ${SLEEP_DEADLINE}s after its wake, with sessions for: $(sessions)"
pass "All of it fell asleep, $(( $(date +%s) - woken ))s after the wake"
grep -q "$FULL has a Sablier session for only a part of it" <<<"$(docker compose logs --no-color --no-log-prefix --since "$t" p9m 2>/dev/null)" || fail "Purgatorium's log does not say that the session covered only a part"
pass "Purgatorium's log says why it opened the session again"
echo "=== All checks passed ==="
