#!/usr/bin/env bash
# Integration test: the web UI for users (docs/web-ui.md, "The console for users").
# Without USER_CONSOLE in .env a user has the console in its Advanced view: what their own token reaches, and nothing of the
# admin's. With false a user's browser session reaches no API. With true, on the console's address only, the user creates
# a sandbox, puts it to sleep, wakes it, locks and unlocks it and archives it; another user does not see it, and what the
# Simple view does not need answers 403. It sets USER_CONSOLE in .env, recreates Purgatorium, and puts .env back at the end.
#
# Usage: P9M_TOKEN=… bash tests/user-console.sh   (from the install directory: .env holds SESSION_SECRET)
#
# Env vars (optional): P9M_API (http://localhost:8081), HOST_DOMAIN (lvh.me), UI_HOST, USER_HOST

set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"   # name_of, unnamed

P9M_API="${P9M_API:-http://localhost:8081}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
UI_HOST="${UI_HOST:-p9m.$HOST_DOMAIN}"
USER_HOST="${USER_HOST:-sbx.$HOST_DOMAIN}"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
SECRET=$(grep '^SESSION_SECRET=' .env | cut -d= -f2-)
[ -n "$SECRET" ] || { echo "SESSION_SECRET is not in .env"; exit 1; }

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

NAME='' FULL=''   # from the create's answer
work=$(mktemp -d)
env_save=''

up() {
  timeout 300 docker compose up -d --wait p9m >/dev/null 2>&1 || return 1
  local i
  for i in $(seq 1 100); do
    [ "$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes" || true)" = 200 ] && return 0
    sleep 3
  done
  return 1
}
cleanup() {
  set +e
  info "Cleanup"
  # Purgatorium first: it may be down or starting when the script failed, and the delete would be lost
  if [ -n "$env_save" ]; then cp "$env_save" .env; up || echo "the stack did not come back with .env put back"; fi
  [ -z "$FULL" ] || curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL"
  rm -rf "$work"
}
trap cleanup EXIT

b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
# A user's browser session, as services/session.ts signs it (no OIDC provider is needed for it)
session() {
  local t data
  t=$(date +%s)
  data=$(printf '{"sub":"%s","role":"user","exp":%s,"seen":%s}' "$1" $((t + 3600)) "$t" | b64url)
  printf 'p9m_session=%s.%s' "$data" "$(printf '%s' "$data" | openssl dgst -sha256 -hmac "$SECRET" -binary | b64url)"
}
# as <user> <host> <method> <path> [curl args…]: prints the status; the body is in $work/body
as() {
  curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$3" -H "Host: $2" -H "Cookie: $(session "$1")" -H "Origin: http://$2" \
    -H 'Content-Type: application/json' "${@:5}" "$P9M_API$4" || true
}
expect() { # expect <status> <what> <as args…>
  local want=$1 what=$2 code
  shift 2
  code=$(as "$@")
  [ "$code" = "$want" ] || fail "$what: $code instead of $want: $(head -c 300 "$work/body")"
}
status() { as "$ANN" "$UI_HOST" GET "/sandboxes/$FULL" >/dev/null; grep -o '"status":"[^"]*"' "$work/body" | head -1 | cut -d'"' -f4 || true; }
becomes() {
  local i s=''
  for i in $(seq 1 60); do s=$(status); [ "$s" = "$1" ] && return 0; sleep 3; done
  fail "$FULL is $s, not $1, after 3 minutes"
}
ANN=ann@example.com BOB=bob@example.com

echo ""
echo "=== The console for users ==="

env_save="$work/env"
cp .env "$env_save"
# console [<value>]: Purgatorium with USER_CONSOLE=<value>, or without that line in .env
console() {
  { grep -v '^USER_CONSOLE=' "$env_save" || true; [ $# = 0 ] || echo "USER_CONSOLE=$1"; } > .env
  up || fail "the stack did not come back with USER_CONSOLE '${1:-}'"
  [ "$(docker compose exec -T p9m printenv USER_CONSOLE || true)" = "${1:-advanced}" ] || fail "docker-compose.yml does not pass USER_CONSOLE to Purgatorium"
}

console
expect 200 "the console" "$ANN" "$UI_HOST" GET /
grep -q 'data-mode="advanced" data-role="user"' "$work/body" || fail "without USER_CONSOLE the console is not the Advanced view of a user"
for p in /sandboxes /tokens /ssh-keys /overview; do expect 200 "without USER_CONSOLE, GET $p" "$ANN" "$UI_HOST" GET "$p"; done
expect 403 "the admin's audit log" "$ANN" "$UI_HOST" GET /audit
expect 200 "the users' address" "$ANN" "$USER_HOST" GET /
grep -q '>the console</a>' "$work/body" || fail "the users' address does not say where the console is"
expect 401 "the API on the users' address" "$ANN" "$USER_HOST" GET /tokens
pass "without USER_CONSOLE in .env a user has the console in its Advanced view, and nothing of the admin's"

console false
expect 401 "with USER_CONSOLE=false, the API" "$ANN" "$UI_HOST" GET /sandboxes
pass "with USER_CONSOLE=false a user's browser session reaches no API"

console true

expect 200 "the console" "$ANN" "$UI_HOST" GET /
grep -q 'data-mode="simple" data-role="user"' "$work/body" || fail "the console is not the Simple view of a user"
expect 200 "the users' address" "$ANN" "$USER_HOST" GET /
grep -q '/p9m:init' "$work/body" || fail "the users' address is not the page that points to Claude Code any more"
expect 401 "the API on the users' address" "$ANN" "$USER_HOST" GET /sandboxes
pass "the console is the Simple view; the users' address is as before, with no API"

code=$(as "$ANN" "$UI_HOST" POST /sandboxes -d '{"template":"starter"}' || true)
case "$code" in 201|4*) ;; *) unnamed "create ($code)";; esac
[ "$code" = 201 ] || fail "creating a sandbox: $code instead of 201: $(head -c 300 "$work/body")"
FULL=$(name_of "$(cat "$work/body")") || { FULL=''; unnamed "create"; fail "creating a sandbox: no name in the answer"; }
NAME=${FULL#p9m-}
expect 200 "the list" "$ANN" "$UI_HOST" GET /sandboxes
grep -q "\"$FULL\"" "$work/body" || fail "the new sandbox is not in its owner's list"
becomes running
expect 200 "another user's list" "$BOB" "$UI_HOST" GET /sandboxes
! grep -q "$FULL" "$work/body" || fail "another user sees it"
expect 404 "another user opening it" "$BOB" "$UI_HOST" GET "/sandboxes/$FULL"
pass "a user creates a sandbox in the console, and only they see it"

for p in /tokens /ssh-keys "/sandboxes/$FULL/files?path=/root" "/sandboxes/$FULL/containers" "/sandboxes/$FULL/logs/stream" "/sandboxes/$FULL?include_keys=true"; do
  expect 403 "GET $p" "$ANN" "$UI_HOST" GET "$p"
done
code=$(curl -s -m 60 -o "$work/body" -w '%{http_code}' -X POST -H "Host: $UI_HOST" -H "Cookie: $(session "$ANN")" -H "Origin: http://$NAME-web.$HOST_DOMAIN" "$P9M_API/sandboxes/$FULL/stop")
[ "$code" = 403 ] || fail "a change asked for by a sandbox's app answered $code"
# A target the router and the check would read differently (curl never sends a #)
api_host=${P9M_API#http://}
raw=$(exec 3<>"/dev/tcp/${api_host%%:*}/${api_host##*:}"; printf 'GET /sandboxes/%s#/ssh-key HTTP/1.1\r\nHost: %s\r\nCookie: %s\r\nConnection: close\r\n\r\n' "$FULL" "$UI_HOST" "$(session "$ANN")" >&3; head -1 <&3)
grep -q ' 400 ' <<<"$raw" || fail "a path with a # in it answered: $raw"
pass "what the Simple view does not need, and a change asked for by another page, answer 403"

expect 200 "sleep" "$ANN" "$UI_HOST" POST "/sandboxes/$FULL/stop"
becomes exited
expect 200 "lock" "$ANN" "$UI_HOST" POST "/sandboxes/$FULL/lock"
expect 423 "wake while locked" "$ANN" "$UI_HOST" POST "/sandboxes/$FULL/start"
expect 200 "unlock" "$ANN" "$UI_HOST" DELETE "/sandboxes/$FULL/lock"
expect 200 "wake" "$ANN" "$UI_HOST" POST "/sandboxes/$FULL/start"
becomes running
pass "it sleeps, stays locked until unlocked, and wakes"

expect 200 "the zip for an agent" "$ANN" "$UI_HOST" POST "/sandboxes/$FULL/export" -d '{"docker":false}'
[ "$(head -c 2 "$work/body")" = PK ] || fail "the export is not a zip"
pass "Let your agent deploy: the zip"

expect 200 "archive" "$ANN" "$UI_HOST" DELETE "/sandboxes/$FULL"
pass "it is archived"

echo ""
echo -e "${GREEN}=== The console for users: passed ===${RESET}"
