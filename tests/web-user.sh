#!/usr/bin/env bash
# Integration test: the web service runs without root, on one stack:
#   1. it runs as 10001, makes a sandbox, reads it and its own files, and writes;
#   2. the same over files as a release whose web was root left them (root's, the sandbox's folder 0700), with no step
#      by hand;
#   3. a certificate in a certs/ closed to others (a foreign group, a key only root reads): p9m-gateway serves it, nothing in
#      certs/ changed; removed again, both run without one;
#   4. another start with nothing changed changes no file's owner;
#   5. WEB_USER=0:0, which 0.25 knew, stops the start before a file is touched, and the log says which line to remove.
# It changes .env and puts a certificate in certs/ (there must be none), and puts both back at the end.
#
# Run it from the stack's folder. Usage: P9M_TOKEN=... P9M_PASSWORD=... (ADMIN_LOGIN=on) bash tests/web-user.sh
# Env vars (optional): P9M_API (http://localhost:8081)

set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"   # name_of, unnamed

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; docker compose logs --no-color --tail 30 p9m p9m-login p9m-login-data p9m-web-data p9m-executor p9m-inner p9m-gateway 2>&1 | tail -60 || true; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

P9M_API="${P9M_API:-http://localhost:8081}"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
: "${P9M_PASSWORD:?set P9M_PASSWORD to the ADMIN_PASSWORD of the stack}"
TAG="web$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"   # this run's tokens
FULL=''   # from the create's answer
work=$(mktemp -d)
cp .env "$work/env"
mkdir -p certs
[ -z "$(ls -A certs)" ] || fail "certs/ is not empty: this test puts its own certificate there"
certs_were=$(stat -c '%u:%g %a' certs)

# api <status> <METHOD> <path> [curl args]: the call answers that; its body is in $work/body
api() {
  local want=$1 code; shift
  code=$(curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$P9M_API$2" "${@:3}" || true)
  [ "$code" = "$want" ] || fail "$1 $2: $code instead of $want: $(head -c 300 "$work/body")"
}
# browser <METHOD> <path>: the same as the admin's browser, 200 expected (no token locks a sandbox)
browser() {
  local code
  code=$(curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$1" -H "Cookie: $cookie" -H "Origin: $P9M_API" "$P9M_API$2" || true)
  [ "$code" = 200 ] || fail "$1 $2 as the admin's browser: $code: $(head -c 300 "$work/body")"
}
signin() {
  cookie=$(curl -s -m 30 -D - -o /dev/null -H "Origin: $P9M_API" --data-urlencode "username=admin" --data-urlencode "password=$P9M_PASSWORD" "$P9M_API/login" \
    | tr -d '\r' | sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*p9m_session=[^;]*\).*/\1/p' | head -1 || true)
  [ -n "$cookie" ] || fail "no session from POST /login (ADMIN_LOGIN=on, P9M_PASSWORD?)"
}
# Its own Docker answers the web: its dockerd read its server key, the web its client key
docker_answers() {
  local code=''
  for _ in $(seq 1 60); do
    code=$(curl -s -m 30 -o "$work/body" -w '%{http_code}' -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL/containers" || true)
    [ "$code" = 200 ] && return 0
    sleep 3
  done
  fail "the sandbox's Docker does not answer the web $1: $code $(head -c 300 "$work/body")"
}
wait_api() { for _ in $(seq 1 60); do curl -sf -m 5 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes" && return 0; sleep 2; done; return 1; }
up() {
  cp "$work/env" .env
  docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d"; }
  wait_api || fail "the web does not answer"
}
cleanup() {
  local r=$?
  cp "$work/env" .env
  oncerts "rm -rf /c/* && chown ${certs_were% *} /c && chmod ${certs_were#* } /c" || r=1
  docker compose up -d --wait >/dev/null 2>&1 || docker compose up -d --wait || r=1
  wait_api || r=1
  [ -z "$FULL" ] || curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL" || true
  rm -rf "$work"
  exit "$r"
}
# As root in certs/, which the one-shot itself mounts read-only; /t: this test's own folder
oncerts() { docker compose run --rm --no-deps -T -v "$PWD/certs:/c" -v "$work:/t:ro" --entrypoint sh p9m-web-data -c "$1"; }
trap cleanup EXIT
# As root on the stack's files, wherever they are: the executor's image, in a container of its own
onfiles() { docker compose run --rm --no-deps -T --entrypoint sh p9m-web-data -c "$1"; }
inexec() { docker compose exec -T p9m-executor sh -c "$1"; }
owners() { onfiles 'find /app/data /app/traefik-dynamic /run/p9m-web \( -path /app/data/executor -o -path /app/data/login -o -name "*errors.yml*" -o -name "*inside.yml*" \) -prune -o -exec stat -c "%u:%g" {} + 2>/dev/null | sort | uniq -c' | tr -s ' \n' ' '; }

# works: the web runs as 10001, reads the sandbox and its own files, and writes
works() {
  local uid=10001 out
  [ "$(docker compose exec -T p9m id -u | tr -d '[:space:]')" = "$uid" ] || fail "the web is not uid $uid"
  api 200 GET "/sandboxes/$FULL?include_keys=true"
  grep -q 'PRIVATE KEY' "$work/body" || fail "as $uid the web does not read the sandbox's client key"
  # An unreadable lock counts as an admin's: the sandbox would look locked, or not be unlockable
  if grep -q '"locked":{' "$work/body"; then fail "as $uid the web takes $FULL for locked: $(head -c 300 "$work/body")"; fi
  signin
  browser POST "/sandboxes/$FULL/lock"
  api 200 GET "/sandboxes/$FULL"
  grep -q '"locked":{' "$work/body" || fail "as $uid the web does not see the lock"
  browser DELETE "/sandboxes/$FULL/lock"
  api 200 GET /tokens
  for t in $TOKENS; do grep -q "\"$t\"" "$work/body" || fail "as $uid the token $t is not in the list"; done
  api 201 POST /tokens -d "{\"name\":\"$TAG-$((++made))\"}"
  TOKENS="$TOKENS $TAG-$made"
  api 200 GET /audit/verify
  out=$(docker compose exec -T p9m sh -c 'touch /app/traefik-dynamic/.t && rm /app/traefik-dynamic/.t && touch /app/data/.t && rm /app/data/.t' 2>&1) || fail "as $uid the web cannot write: $out"
  [ -z "$(docker compose logs --no-color p9m 2>&1 | grep -E 'EACCES|EPERM|FATAL' || true)" ] || { docker compose logs --no-color p9m | grep -E 'EACCES|EPERM|FATAL'; fail "the web was refused a file as $uid"; }
}
TOKENS='' made=0 cookie=''

echo ""
echo "=== The web service without root ==="
up
code=$(curl -s -m 600 -o "$work/body" -w '%{http_code}' -X POST -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' -d '{"create_inner_stack":false}' "$P9M_API/sandboxes" || true)
case "$code" in 201|4*) ;; *) unnamed "create ($code)";; esac
[ "$code" = 201 ] || fail "POST /sandboxes: $code instead of 201: $(head -c 300 "$work/body")"
FULL=$(name_of "$(cat "$work/body")") || { FULL=''; unnamed "create"; fail "POST /sandboxes: no name in the answer"; }
works
server_key() { inexec "stat -c '%a' /opt/sandboxes/*/$FULL/certs/server/key.pem" | tr -d '[:space:]'; }
[ "$(server_key)" = 600 ] || fail "a new sandbox's server key is $(server_key), not 600"
client_key() { inexec "stat -c '%a' /opt/sandboxes/*/$FULL/certs/client /opt/sandboxes/*/$FULL/certs/client/key.pem" | tr -d '\r' | tr '\n' ' '; }
[ "$(client_key)" = "700 600 " ] || fail "a new sandbox's client keys are $(client_key), not 700 600"
docker_answers "after the create"
pass "without root it makes a sandbox, reads it and writes its files"

info "Files as a release whose web was root left them"
docker compose stop p9m p9m-executor >/dev/null 2>&1
DIR=$(docker compose run --rm --no-deps -T --entrypoint sh p9m-executor -c "ls -d /opt/sandboxes/*/$FULL" | tr -d '\r')
[[ "$DIR" == /opt/sandboxes/* ]] || fail "no folder of $FULL"
docker compose run --rm --no-deps -T --entrypoint sh p9m-executor -c "chown -R 0:0 '$DIR' && chmod 700 '$DIR' && chmod 755 '$DIR/certs/client' && chmod 644 '$DIR/certs/client/key.pem' '$DIR/certs/server/key.pem' && for f in egress.json backup.json; do [ ! -e '$DIR'/\$f ] || chmod 600 '$DIR'/\$f; done; chmod 700 /app/data/executor" || fail "could not set the old modes"
onfiles 'find /app/data /app/traefik-dynamic /run/p9m-web \( -path /app/data/executor -o -path /app/data/login \) -prune -o -exec chown -h 0:0 {} +' || fail "could not set the old owners"
o=$(owners); [[ "$o" != *10001* ]] || fail "not every file is root's: this would show nothing: $o"

up
works
[ "$(inexec "stat -c '%a %g' '$DIR'")" = "750 10001" ] || fail "the sandbox's folder: $(inexec "stat -c '%a %g' '$DIR'")"
[ "$(server_key)" = 600 ] || fail "an older sandbox's server key is $(server_key), not 600"
[ "$(client_key)" = "700 600 " ] || fail "an older sandbox's client keys are $(client_key), not 700 600"
docker compose exec -T p9m sh -c "test -r '$DIR/docker-compose.yml'" || fail "the web does not read the sandbox's folder: this would show nothing"
! docker compose exec -T p9m sh -c "ls '$DIR/certs/client' || cat '$DIR/certs/client/key.pem'" >/dev/null 2>&1 || fail "the web reads the sandbox's Docker client key"
api 200 POST "/sandboxes/$FULL/restart"
docker_answers "after a restart with its server key 0600"
o=$(owners); [[ "$o" =~ ^\ ?[0-9]+\ 10001:10001\ ?$ ]] || fail "not every file is the web's: $o"
pass "over root's files: the web reads and writes them, with no step by hand"

info "A certificate in a certs/ closed to others"
certs_state() { oncerts "find /c -exec stat -c '%n %F %u:%g %a %Y %Z' {} + | sort"; }
MSYS_NO_PATHCONV=1 openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=web-user-test" -keyout "$work/tls.key" -out "$work/tls.crt" >/dev/null 2>&1 || fail "openssl made no certificate"
# As certbot leaves it: links into a folder of root's
oncerts 'mkdir /c/live && cp /t/tls.crt /t/tls.key /c/live/ && ln -s live/tls.crt /c/tls.crt && ln -s live/tls.key /c/tls.key &&
  chown -R 0:4242 /c && chmod 644 /c/live/tls.crt && chmod 600 /c/live/tls.key && chmod 750 /c/live /c' || fail "could not set certs/ up"
before=$(certs_state)
restart() { up; docker compose restart p9m >/dev/null 2>&1; wait_api || fail "the web does not answer after a restart $1"; }
restart "with a certificate"
works
[ "$(certs_state)" = "$before" ] || fail "certs/ changed: $(diff <(echo "$before") <(certs_state) || true)"
if docker compose exec -T p9m cat /app/certs/tls.key >/dev/null 2>&1; then fail "the web reads certs/tls.key itself: this shows nothing"; fi
docker compose exec -T p9m test -f /app/traefik-dynamic/tls.yml || fail "HTTPS is off"
[ "$(docker compose exec -T p9m stat -c '%u:%g %a' /run/p9m-certs /run/p9m-certs/tls.json | tr -d '\r' | tr '\n' ' ')" = "10001:10001 700 10001:10001 400 " ] || fail "the copy: $(docker compose exec -T p9m stat -c '%n %u:%g %a' /run/p9m-certs /run/p9m-certs/tls.json 2>&1)"
want=$(openssl x509 -in "$work/tls.crt" -noout -fingerprint -sha256 | cut -d= -f2)
served() { docker compose exec -T p9m-gateway node -e 'const s = require("tls").connect({ port: 4443, host: "gateway.p9m.internal", servername: "x-tcp.test", rejectUnauthorized: false }, () => { console.log(s.getPeerCertificate().fingerprint256); process.exit(0) }); s.on("error", e => { console.log(e.message); process.exit(1) })' 2>&1 | tr -d '\r'; }
got=''
for _ in $(seq 1 15); do got=$(served || true); [ "$got" = "$want" ] && break; sleep 2; done
[ "$got" = "$want" ] || fail "the TCP addresses' certificate is $got, not $want"
pass "certs/ 0750 of a foreign group, its key 0600: p9m-gateway serves that certificate, and nothing in certs/ changed"
# Those addresses are p9m-gateway's alone, and it listens on Traefik's network with it only, not on the sandboxes'
listens() { docker compose exec -T "$1" node -e 'const s = require("net").connect(4443, process.argv[1], () => { console.log("open"); process.exit(0) }); s.on("error", e => { console.log(e.code); process.exit(0) })' "$2" | tr -d '\r'; }
[ "$(listens p9m 127.0.0.1) $(listens p9m-gateway 127.0.0.1) $(listens p9m p9m-gateway)" = "ECONNREFUSED ECONNREFUSED ECONNREFUSED" ] \
  || fail "port 4443: $(listens p9m 127.0.0.1) in the web, $(listens p9m-gateway 127.0.0.1) in p9m-gateway, $(listens p9m p9m-gateway) from the web to p9m-gateway"
pass "the web does not take the connections to the sandboxes' TCP addresses, and p9m-gateway does on its network with Traefik alone"

oncerts 'rm -rf /c/*' || fail "could not empty certs/"
restart "without a certificate"
docker compose exec -T p9m test -f /app/traefik-dynamic/tls.yml || fail "HTTPS went off, though the web cannot look into certs/"
log=$(docker compose logs --no-color p9m 2>&1)
grep -q 'HTTPS stays on.*dynamic/tls.yml' <<<"$log" || fail "the log does not say that HTTPS stays on, and what to do"
docker compose exec -T p9m rm /app/traefik-dynamic/tls.yml
docker compose restart p9m >/dev/null 2>&1; wait_api || fail "the web does not answer without a certificate"
works
if docker compose exec -T p9m test -f /app/traefik-dynamic/tls.yml; then fail "HTTPS is still on without a certificate"; fi
[ "$(docker compose exec -T p9m cat /run/p9m-certs/tls.json)" = null ] || fail "the copy is still there"
pass "the certificate removed, certs/ still closed: no copy left, HTTPS stays on until dynamic/tls.yml is deleted, then off"

out=$(docker compose run --rm --no-deps -T p9m-web-data 2>&1) || fail "the one-shot fails the second time: $out"
! grep -q '\[web-data\]' <<<"$out" || fail "it changed something, or could not, with nothing to do: $out"
pass "with nothing to change it changes nothing"

# Stopped first: a running web writes in data/ all the time
data_state() { onfiles "find /app/data -exec stat -c '%n %F %u:%g %a %Y %Z' {} + | sort"; }
docker compose stop p9m p9m-login p9m-executor p9m-inner >/dev/null 2>&1
before=$(data_state) || fail "could not list data/"
[[ "$before" == */app/data/login* ]] || fail "data/ was not listed whole: $before"
{ cat "$work/env"; echo; echo 'WEB_USER=0:0'; } > .env
if docker compose up -d --wait > "$work/up" 2>&1; then fail "WEB_USER=0:0 was accepted"; fi
log=$(docker compose logs --no-color --tail 5 p9m-login-data p9m-executor-data 2>&1)
grep -q 'WEB_USER=0:0.*[Rr]emove the WEB_USER line from .env, then docker compose up -d' <<<"$log" || fail "the log does not say what to do with WEB_USER: $log"
after=$(data_state) || fail "could not list data/"
[ "$after" = "$before" ] || fail "data/ changed although the start was refused: $(diff <(echo "$before") <(echo "$after") || true)"
up
works
pass "WEB_USER=0:0 stops the start before anything in data/ changed, and the log says which line to remove; without it all is well again"

echo ""
echo -e "${GREEN}The web service without root: passed${RESET}"
