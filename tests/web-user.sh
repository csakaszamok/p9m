#!/usr/bin/env bash
# Integration test: the web service without root (WEB_USER=10001:10001, docs/configuration.md), on one stack:
#   1. switched on over files as a release before 0.25 left them (root's, the sandbox's folder 0700): the web runs as
#      10001, reads its sandbox (its lock, its keys) and its own old files, and writes new ones;
#   2. back to WEB_USER=0:0: the web runs as root, and what it wrote as 10001 is root's again;
#   3. on again: the same as 1;
#   4. another start with nothing changed changes no file's owner;
#   5. a WEB_USER it does not know stops the start, and the log says what it can be.
# It changes WEB_USER in .env, and puts .env back at the end.
#
# Run it from the stack's folder. Usage: P9M_TOKEN=... bash tests/web-user.sh
# Env vars (optional): P9M_API (http://localhost:8081)

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; docker compose logs --no-color --tail 30 p9m p9m-web-data p9m-executor 2>&1 | tail -60 || true; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

P9M_API="${P9M_API:-http://localhost:8081}"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
NAME="web$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"
FULL="p9m-$NAME"
work=$(mktemp -d)
cp .env "$work/env"

# api <status> <METHOD> <path> [curl args]: the call answers that; its body is in $work/body
api() {
  local want=$1 code; shift
  code=$(curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$P9M_API$2" "${@:3}" || true)
  [ "$code" = "$want" ] || fail "$1 $2: $code instead of $want: $(head -c 300 "$work/body")"
}
wait_api() { for _ in $(seq 1 60); do curl -sf -m 5 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes" && return 0; sleep 2; done; return 1; }
up() { # up <WEB_USER>
  { grep -v '^WEB_USER=' "$work/env" || true; echo "WEB_USER=$1"; } > .env
  docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d with WEB_USER=$1"; }
  wait_api || fail "the web does not answer with WEB_USER=$1"
}
cleanup() {
  local r=$?
  cp "$work/env" .env
  docker compose up -d --wait >/dev/null 2>&1 || docker compose up -d --wait || r=1
  wait_api || r=1
  curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL" || true
  rm -rf "$work"
  exit "$r"
}
trap cleanup EXIT
# As root on the stack's files, wherever they are: the executor's image, in a container of its own
onfiles() { docker compose run --rm --no-deps -T --entrypoint sh p9m-web-data -c "$1"; }
inexec() { docker compose exec -T p9m-executor sh -c "$1"; }
owners() { onfiles 'find /app/data /app/traefik-dynamic /run/p9m-web \( -path /app/data/executor -o -name "*errors.yml*" \) -prune -o -exec stat -c "%u:%g" {} + 2>/dev/null | sort | uniq -c' | tr -s ' \n' ' '; }

# works <uid>: the web runs as uid, reads the sandbox and its own files, and writes
works() {
  local uid=$1 out
  [ "$(docker compose exec -T p9m id -u | tr -d '[:space:]')" = "$uid" ] || fail "the web is not uid $uid"
  api 200 GET "/sandboxes/$FULL?include_keys=true"
  grep -q 'PRIVATE KEY' "$work/body" || fail "as $uid the web does not read the sandbox's client key"
  # An unreadable lock counts as an admin's: the sandbox would look locked, or not be unlockable
  if grep -q '"locked":{' "$work/body"; then fail "as $uid the web takes $FULL for locked: $(head -c 300 "$work/body")"; fi
  api 200 POST "/sandboxes/$FULL/lock"
  api 200 GET "/sandboxes/$FULL"
  grep -q '"locked":{' "$work/body" || fail "as $uid the web does not see the lock"
  api 200 DELETE "/sandboxes/$FULL/lock"
  api 200 GET /tokens
  for t in $TOKENS; do grep -q "\"$t\"" "$work/body" || fail "as $uid the token $t is not in the list"; done
  api 201 POST /tokens -d "{\"name\":\"$NAME-$((++made))\"}"
  TOKENS="$TOKENS $NAME-$made"
  api 200 GET /audit/verify
  out=$(docker compose exec -T p9m sh -c 'touch /app/traefik-dynamic/.t && rm /app/traefik-dynamic/.t && touch /app/data/.t && rm /app/data/.t' 2>&1) || fail "as $uid the web cannot write: $out"
  [ -z "$(docker compose logs --no-color p9m 2>&1 | grep -E 'EACCES|EPERM|FATAL' || true)" ] || { docker compose logs --no-color p9m | grep -E 'EACCES|EPERM|FATAL'; fail "the web was refused a file as $uid"; }
}
TOKENS='' made=0

echo ""
echo "=== The web service without root ==="
up 0:0
api 201 POST /sandboxes -d "{\"name\":\"$NAME\",\"create_inner_stack\":false}"
works 0
pass "as root: it makes a sandbox, reads it and writes its files"

info "Files as a release before 0.25 left them"
docker compose stop p9m p9m-executor >/dev/null 2>&1
DIR=$(docker compose run --rm --no-deps -T --entrypoint sh p9m-executor -c "ls -d /opt/sandboxes/*/$FULL" | tr -d '\r')
[[ "$DIR" == /opt/sandboxes/* ]] || fail "no folder of $FULL"
docker compose run --rm --no-deps -T --entrypoint sh p9m-executor -c "chown -R 0:0 '$DIR' && chmod 700 '$DIR' && chmod 600 '$DIR/certs/client/key.pem' && for f in egress.json backup.json; do [ ! -e '$DIR'/\$f ] || chmod 600 '$DIR'/\$f; done; chmod 700 /app/data/executor" || fail "could not set the old modes"

up 10001:10001
works 10001
[ "$(inexec "stat -c '%a %g' '$DIR'")" = "750 10001" ] || fail "the sandbox's folder: $(inexec "stat -c '%a %g' '$DIR'")"
[ "$(inexec "stat -c '%a' '$DIR/certs/server/key.pem'")" = 600 ] || fail "the server's key is open to the group"
o=$(owners); [[ "$o" =~ ^\ ?[0-9]+\ 10001:10001\ ?$ ]] || fail "not every file is the web's: $o"
pass "WEB_USER=10001:10001 over root's files: the web reads and writes them, with no step by hand"

up 0:0
works 0
o=$(owners); [[ "$o" != *10001* ]] || fail "back to root, some files are still 10001's: $o"
pass "back to 0:0: the web is root, its files are root's again"

up 10001:10001
works 10001
pass "on again: the same"

out=$(docker compose run --rm --no-deps -T p9m-web-data 2>&1) || fail "the one-shot fails the second time: $out"
! grep -q 'web-data' <<<"$out" || fail "it changed something, or could not, with nothing to do: $out"
pass "with nothing to change it changes nothing"

{ grep -v '^WEB_USER=' "$work/env" || true; echo 'WEB_USER=1000'; } > .env
if docker compose up -d --wait > "$work/up" 2>&1; then fail "WEB_USER=1000 was accepted"; fi
docker compose logs --no-color --tail 5 p9m-web-data 2>&1 | grep -q 'WEB_USER=1000.*10001:10001.*0:0' || fail "the log does not say what WEB_USER can be: $(docker compose logs --no-color --tail 5 p9m-web-data 2>&1)"
pass "WEB_USER=1000 stops the start, and the log says what to set"

echo ""
echo -e "${GREEN}The web service without root: passed${RESET}"
