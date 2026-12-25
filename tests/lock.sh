#!/usr/bin/env bash
# Integration test: a locked sandbox stays asleep (docs/sleep-wake.md, "Locking a sandbox").
# Locked while it runs, it works on and restarts. Put to sleep under a stream of requests (Sablier can start it by itself
# while Traefik still has its router), it ends up without containers and stays so; visitors read that it is locked, the
# API answers 423, no token unlocks it, and the refused wakes are in the audit log. Unlocked, a request wakes it.
#
# Usage: P9M_TOKEN=… P9M_PASSWORD=… (ADMIN_LOGIN=on) bash tests/lock.sh
#
# Env vars (optional): P9M_API (http://localhost:8081), HOST_DOMAIN (lvh.me), TRAEFIK_URL (http://localhost),
#   WAKE_DEADLINE (240: the wake after unlocking makes its containers anew)

set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"   # name_of, unnamed

P9M_API="${P9M_API:-http://localhost:8081}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"
WAKE_DEADLINE="${WAKE_DEADLINE:-240}"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
: "${P9M_PASSWORD:?set P9M_PASSWORD to the ADMIN_PASSWORD of the stack}"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

FULL='' APP_HOST=''   # from the create's answer
work=$(mktemp -d)
cookie='' visits=''

cleanup() {
  set +e
  [ -z "$visits" ] || kill "$visits" 2>/dev/null
  if [ -n "$FULL" ]; then
    info "Cleanup: deleting $FULL"
    curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL"
  fi
  rm -rf "$work"
}
trap cleanup EXIT

# As a token, and as the admin's browser: prints the status (000: no answer); the body is in $work/body
token() { curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "${@:3}" "$P9M_API$2" || true; }
browser() { curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$1" -H "Cookie: $cookie" -H "Origin: $P9M_API" "$P9M_API$2" || true; }
error() { grep -o '"error":"[^"]*"' "$work/body" | head -1 || true; }
# A visit: prints "<code> <body…>"
visit() {
  local out
  out=$(curl -s -m 10 -w '\n%{http_code}' -H "Host: $APP_HOST" "$TRAEFIK_URL/" 2>/dev/null || true)
  echo "$(tail -1 <<<"$out") $(sed '$d' <<<"$out" | head -c 60000 | tr '\n' ' ')"
}
status() { curl -s -m 30 -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL" | grep -o '"status":"[^"]*"' | head -1 | cut -d'"' -f4 || true; }
answers() {
  local deadline=$(( $(date +%s) + $1 )) r=''
  while [ "$(date +%s)" -lt "$deadline" ]; do
    r=$(visit); case "$r" in "200 hello"*) return 0;; esac
    sleep 2
  done
  fail "the app does not answer within $1 s $2, last: $(head -c 200 <<<"$r")"
}

echo ""
echo "=== Locked sandbox integration test ==="

code=$(token POST /sandboxes -d '{"template":"starter","idle_timeout":"30m"}')
case "$code" in 2*) ;; 4*) fail "POST /sandboxes answered $code: $(error)";; *) unnamed "create ($code)"; fail "POST /sandboxes answered $code: $(error)";; esac
FULL=$(name_of "$(cat "$work/body")") || { FULL=''; unnamed "create"; fail "POST /sandboxes: no name in the answer"; }
APP_HOST="${FULL#p9m-}-inner-http-echo-port5678.$HOST_DOMAIN"
answers 180 "after the create"
pass "created $FULL, its app answers"

cookie=$(curl -s -m 30 -D - -o /dev/null -H "Origin: $P9M_API" --data-urlencode "username=admin" --data-urlencode "password=$P9M_PASSWORD" "$P9M_API/login" \
  | tr -d '\r' | sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*p9m_session=[^;]*\).*/\1/p' | head -1)
[ -n "$cookie" ] || fail "no session from POST /login (ADMIN_LOGIN=on, P9M_PASSWORD?)"

# ── Locked while it runs ─────────────────────────────────────────────────────
code=$(token POST "/sandboxes/$FULL/lock"); [ "$code" = 403 ] || fail "ADMIN_TOKEN locks: $code (403 expected)"
code=$(browser POST "/sandboxes/$FULL/lock"); [ "$code" = 200 ] || fail "the admin's browser cannot lock: $code $(error)"
sleep 12 # two rounds of the watch
[ "$(status)" = running ] || fail "locking stopped it: $(status)"
answers 10 "once locked"
pass "locked while it runs: only from a browser, and it runs on"

code=$(token POST "/sandboxes/$FULL/restart"); [ "$code" = 200 ] || fail "restart while locked: $code $(error)"
answers 180 "after a restart while locked"
sleep 12
[ "$(status)" = running ] || fail "taken down after a restart: $(status)"
pass "a restart works while it is locked"

# ── Put to sleep under a stream of requests ──────────────────────────────────
# From before the stop until a minute after it: one of them reaches Sablier's router after the stop, if any can
( while :; do curl -s -m 3 -o /dev/null -H "Host: $APP_HOST" "$TRAEFIK_URL/" || true; sleep 0.2; done ) &
visits=$!
code=$(token POST "/sandboxes/$FULL/stop"); [ "$code" = 200 ] || fail "stop: $code $(error)"
sleep 60
kill "$visits"; wait "$visits" 2>/dev/null || true; visits=''
for i in $(seq 1 60); do s=$(status); [ "$s" = deep_sleep ] && break; sleep 3; done
[ "$s" = deep_sleep ] || fail "a locked sandbox put to sleep is '$s' (deep_sleep expected)"
# The take-down may still be at the others when its main container is gone
for i in $(seq 1 20); do
  left=$(docker ps -aq --filter "label=com.docker.compose.project=$FULL" | wc -l)
  [ "$left" -eq 0 ] && break; sleep 3
done
[ "$left" -eq 0 ] || fail "$left of its containers are still there: Sablier could start them"
pass "put to sleep under constant requests: its containers are gone"

r=$(visit)
case "$r" in "423 "*"This sandbox is locked"*) ;; *) fail "a visitor does not read that it is locked: $(head -c 200 <<<"$r")";; esac
code=$(token POST "/sandboxes/$FULL/start"); [ "$code" = 423 ] || fail "start answered $code (423 expected): $(error)"
grep -q '"reason":"locked"' "$work/body" || fail "start: no reason locked: $(error)"
code=$(token DELETE "/sandboxes/$FULL/lock"); [ "$code" = 403 ] || fail "ADMIN_TOKEN unlocks: $code (403 expected)"
sleep 10
[ "$(status)" = deep_sleep ] || fail "something woke it: $(status)"
pass "a visit, a start and a token's unlock are refused, and it stays asleep"

code=$(token GET "/audit?action=sandbox.wake&limit=50"); [ "$code" = 200 ] || fail "GET /audit answered $code"
node -e '
  const events = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")).events
  const denied = events.filter(e => e.target?.name === process.argv[2] && e.outcome === "denied")
  if (!denied.length) { console.log("no refused wake among " + events.length + " events"); process.exit(1) }
  if (denied[0].detail?.address !== process.argv[3]) { console.log("address " + denied[0].detail?.address); process.exit(1) }
' "$work/body" "$FULL" "$APP_HOST" || fail "the audit log does not say what tried to wake it"
pass "the refused wakes are in the audit log"

# ── Unlocked ─────────────────────────────────────────────────────────────────
code=$(browser DELETE "/sandboxes/$FULL/lock"); [ "$code" = 200 ] || fail "unlock: $code $(error)"
sleep 8
[ "$(status)" = deep_sleep ] || fail "unlocking started it: $(status)"
answers "$WAKE_DEADLINE" "after unlocking"
pass "unlocked: it sleeps on, and the next visit wakes it"

echo ""
echo "=== All checks passed ==="
