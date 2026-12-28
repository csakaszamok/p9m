#!/usr/bin/env bash
# Integration test: the console, the apps and the Hub ask for a client certificate (docs/web-ui.md, "Certificates"), through the real Traefik:
#   - the switch goes on only where PUBLIC_URL is HTTPS, and from a browser that shows a valid certificate of the admin's own;
#   - then a session, a sign-in and a terminal count only with a certificate: not without one, nor with another user's, a
#     revoked one, one of another CA, one in a header the visitor wrote, or over another address of the same server
#     (port 80, the API's own port, another host's TLS name);
#   - so does everything else on port 443: an app, a public one too, the Hub and an address that nobody has. An app that is
#     not public takes only its own viewer's certificate, sees none, and is not woken without one. A sandbox still falls asleep;
#   - so do ADMIN_TOKEN and access tokens, at the API and at /mcp, and the registry; only a sandbox's own programs need none for it and
#     for the registry;
#   - one made for a program in a sandbox counts only with a token limited to that sandbox, and in the registry with that or the sandbox's password;
#   - an app labelled p9m.access: certificate asks for one by itself, the switch on or off: one made for its sandbox opens
#     it, asleep too, and no other address but the sandbox's public apps;
#   - a restart changes nothing, and scripts/certificates.mjs is the way back in.
# It makes one sandbox, and removes it. It starts p9m and p9m-login anew with an https:// PUBLIC_URL and a strong token; at the end they run as before, the
# switch is off and the test's certificates are revoked.
#
# Run it from the root of the checkout the stack runs from.
# Usage: P9M_TOKEN=… P9M_PASSWORD=… (ADMIN_LOGIN=on) bash tests/certificates.sh
# Env vars (optional): P9M_API (http://localhost:8081), HOST_DOMAIN (lvh.me), TRAEFIK_IP (127.0.0.1),
#   SANDBOX=off: without the sandbox's checks, on a host that can run none

set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"   # name_of, unnamed, sbx

RED='\033[0;31m'; GREEN='\033[0;32m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
# On stderr: some of its callers' output is read
fail() {
  exec >&2
  echo -e "${RED}FAIL${RESET}: $*"
  docker compose logs --no-color --tail 30 p9m p9m-login traefik 2>&1 | tail -90 || true
  exit 1
}

P9M_API="${P9M_API:-http://localhost:8081}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
UI_HOST="p9m.$HOST_DOMAIN"
IP="${TRAEFIK_IP:-127.0.0.1}"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
: "${P9M_PASSWORD:?set P9M_PASSWORD to the ADMIN_PASSWORD of the stack}"
for c in docker jq curl openssl; do command -v "$c" >/dev/null || { echo "$c is needed"; exit 1; }; done

work=$(mktemp -d)
made=()
FULL=   # the sandbox, from the create's answer
BY=     # while the switch is on: whose certificate the test's own calls show
api() { if [ -n "$BY" ]; then https "$BY" "$1" "$2" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "${@:3}"; else plain "$@"; fi; }
plain() { curl -s -m 60 -o "$work/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$P9M_API$2" "${@:3}" || true; }
# p9m is healthy a little before it listens, when its data is there already
answers() { local t; t=$(date +%s); until curl -s -m 5 -o /dev/null "$P9M_API/login"; do [ $(( $(date +%s) - t )) -lt 60 ] || { echo "p9m does not answer" >> "$work/up"; return 1; }; sleep 1; done; }
# stack [PUBLIC_URL ADMIN_TOKEN]: p9m and p9m-login with these, or as .env has it
stack() { ( [ -z "${1:-}" ] || export PUBLIC_URL="$1" ADMIN_TOKEN="$2" HUB_ENABLED=true; docker compose up -d --no-deps --wait p9m-login p9m ) > "$work/up" 2>&1 && answers; }
back_in() { docker compose exec -T p9m-executor node /app/scripts/certificates.mjs off; }
cleanup() {
  local r=$?
  set +e
  BY=
  back_in >/dev/null 2>&1 || { echo "the switch could not be turned off"; r=1; }
  [ -z "$FULL" ] || api DELETE "/sandboxes/$FULL" >/dev/null
  [ -z "${token_id:-}" ] || api DELETE "/tokens/$token_id" >/dev/null
  for c in "${made[@]}"; do api DELETE "/certificates/$c" >/dev/null; done
  stack || { echo "the stack could not be put back: $(cat "$work/up")"; r=1; }
  rm -rf "${work:?}"
  exit "$r"
}
trap cleanup EXIT

said() { head -c 300 "$work/body"; }
expect() { [ "$2" = "$1" ] || fail "$3: $2 instead of $1: $(said)"; }
# https <certificate, or -> <METHOD> <path> [curl args]: as the browser with that certificate, at the console's HTTPS address
https() {
  local cert=()
  [ "$1" = - ] || cert=(--cert "$work/$1.pem")
  curl -sk -m 60 -D "$work/headers" -o "$work/body" -w '%{http_code}' --resolve "$UI_HOST:443:$IP" "${cert[@]}" -X "$2" \
    -H "Origin: https://$UI_HOST" "https://$UI_HOST$3" "${@:4}" || true
}
# me <certificate, or -> [curl args]: the same, who the admin's session is
me() { https "$1" GET /me -H "Cookie: $session" "${@:2}"; }
# sign_in <certificate, or -> <password>: the session's cookie, or nothing
sign_in() {
  https "$1" POST /login --data-urlencode username=admin --data-urlencode "password=$2" >/dev/null
  tr -d '\r' < "$work/headers" | sed -n 's/^[Ss]et-[Cc]ookie: \([a-zA-Z0-9_-]*p9m_session=[^;][^;]*\).*/\1/p' | head -1
}
# make <file> [owner] [sandbox] [program]: a certificate and its key in $work/<file>.pem
make() {
  local code
  code=$(api POST /certificates -d "{\"name\":\"test-$1\"${2:+,\"owner\":\"$2\"}${3:+,\"sandbox\":\"$3\"}${4:+,\"program\":true}}"); expect 201 "$code" "making the certificate $1"
  jq -r .id "$work/body" > "$work/$1.id"; made+=("$(cat "$work/$1.id")")
  jq -r .pem "$work/body" > "$work/$1.program.pem"
  jq -r .file "$work/body" | base64 -d > "$work/$1.p12"
  openssl pkcs12 -in "$work/$1.p12" -passin "pass:$(jq -r .password "$work/body")" -nodes -out "$work/$1.pem" 2>"$work/openssl" || fail "the file does not open with its password: $(cat "$work/openssl")"
}
# terminal <certificate, or ->: the answer to opening a terminal of a sandbox that is not there
terminal() {
  https "$1" GET /sandboxes/p9m-no-such-one/terminal --http1.1 -H "Cookie: $session" -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
    -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=='
}
# at <certificate, or -> <host> <path> [curl args]: any other address of this server over HTTPS
at() {
  local cert=()
  [ "$1" = - ] || cert=(--cert "$work/$1.pem")
  curl -sk -m 60 -D "$work/headers" -o "$work/body" -w '%{http_code}' --resolve "$2:443:$IP" "${cert[@]}" "https://$2$3" "${@:4}" || true
}
# becomes <status> <seconds> <what> <command...>: until the command says that status
becomes() { local t code; t=$(date +%s); until code=$("${@:4}"); [ "$code" = "$1" ]; do [ $(( $(date +%s) - t )) -lt "$2" ] || fail "$3: $code instead of $1: $(said)"; sleep 1; done; }
status() { api GET "/sandboxes/$FULL" >/dev/null; jq -r .status "$work/body"; }
switch() { https "$1" PUT /certificates/required -H "Cookie: $session" -H 'Content-Type: application/json' -d "{\"required\":$2}"; }

echo ""
echo "=== The console asks for a client certificate ==="

answers || fail "p9m does not answer"
if [ "${SANDBOX:-}" != off ]; then
  code=$(api POST /sandboxes -d '{"template":"empty","idle_timeout":"1m"}')
  FULL=$(name_of "$(cat "$work/body")") || { unnamed "create"; fail "create a sandbox: $code $(said)"; }
  for _ in $(seq 60); do sbx "$FULL" docker info >/dev/null 2>&1 && break; sleep 2; done
  app() { printf '  %s:\n    image: ghcr.io/traefik/whoami:latest\n    ports: ["%s:80"]\n    labels: { p9m.subdomain: %s, p9m.access: %s }\n    restart: unless-stopped\n' "$1" "$2" "$1" "$3"; }
  printf 'services:\n%s\n%s\n%s\n' "$(app pub 8081 public)" "$(app own 8082 owner)" "$(app cust 8083 certificate)" |
    sbx -i "$FULL" sh -c 'mkdir -p /root/apps && cd /root/apps && cat > docker-compose.yml && docker compose up -d' > "$work/apps" 2>&1 || fail "the apps do not start: $(tail -5 "$work/apps")"
  PUB="${FULL#p9m-}-pub.$HOST_DOMAIN"; OWN="${FULL#p9m-}-own.$HOST_DOMAIN"; CUST="${FULL#p9m-}-cust.$HOST_DOMAIN"
  becomes 200 90 "the public app before the switch" at - "$PUB" /
  becomes 302 30 "the owner's app before the switch" at - "$OWN" /
  becomes 403 30 "the app that asks for a certificate, without one" at - "$CUST" /
  grep -q 'This app asks for a certificate' "$work/body" || fail "the refusal does not say what the app asks for: $(said)"
  pass "$FULL runs a public app, one for its owner and one that asks for a certificate"

  # Traefik's 80 and 443, where the sandboxes come in, are not published. A caller's address gets through them to the app,
  # and nobody outside can claim another one the way Traefik passes it on there
  published=$(docker inspect -f '{{range $p, $to := .HostConfig.PortBindings}}{{$p}} {{end}}' "$(docker compose ps -q traefik)")
  expect "8080/tcp 8443/tcp " "$published" "the ports of Traefik's container that are published"
  caller() { tr -d '\r' < "$work/body" | sed -n 's/^X-Real-Ip: //p'; }
  its=$(docker inspect -f '{{(index .NetworkSettings.Networks "traefik-net").IPAddress}}' "$FULL-socat")
  for scheme in http https; do
    sbx "$FULL" curl -sk -m 30 "$scheme://$PUB/" > "$work/body" || fail "an app's address from inside a sandbox, over $scheme"
    expect "$its" "$(caller)" "who the app sees when a sandbox calls it over $scheme"
    curl -sk -m 30 -o "$work/body" --haproxy-clientip 203.0.113.9 --resolve "$PUB:80:$IP" --resolve "$PUB:443:$IP" "$scheme://$PUB/" || fail "$scheme with a PROXY header from outside"
    [ -n "$(caller)" ] && [ "$(caller)" != 203.0.113.9 ] || fail "over $scheme the address in a visitor's PROXY header counts: $(said)"
  done
  pass "a sandbox gets to an app through Traefik's inner entrances, with its own address"
fi
session=$(sign_in - "$P9M_PASSWORD"); [ -n "$session" ] || fail "the admin's password does not sign in over HTTPS: $(said)"
code=$(me -); expect 200 "$code" "the admin's session before the switch"
make admin; make second; make user "someone@example.com"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/O=Purgatorium/CN=admin" -keyout "$work/other.key" -out "$work/other.crt" 2>"$work/openssl" || fail "$(cat "$work/openssl")"
cat "$work/other.key" "$work/other.crt" > "$work/other.pem"
# As Traefik writes it: the DER in base64, without a line break
header="X-Forwarded-Tls-Client-Cert: $(openssl x509 -in "$work/admin.pem" -outform DER | base64 | tr -d '\n')"

shown() { local code; code=$(https "$1" GET /certificates/required -H "Cookie: $session" "${@:2}"); expect 200 "$code" "GET /certificates/required"; jq -r .shown "$work/body"; }
t=$(date +%s)
until [ "$(shown admin)" = true ]; do [ $(( $(date +%s) - t )) -lt 30 ] || fail "Traefik does not pass the browser's certificate on: $(docker compose exec -T p9m cat /app/traefik-dynamic/console.yml 2>&1 | head -40)"; sleep 1; done
[ "$(jq -r .certificate.name "$work/body")" = test-admin ] || fail "the console does not say which certificate the browser came with"
for c in - user other; do [ "$(shown "$c")" = false ] || fail "the certificate '$c' counts as the admin's"; done
[ "$(shown - -H "$header")" = false ] || fail "a certificate in a header of the visitor's own counts"
pass "Traefik asks for a certificate and passes on the browser's, never a visitor's header"
# A browser's open connection to one address serves the others of the same server certificate too: never 421 Misdirected Request
code=$(at - "p9m-nobody.$HOST_DOMAIN" /login -H "Host: $UI_HOST"); expect 200 "$code" "the console over a connection to another address"
code=$(https - GET / -H "Host: p9m-nobody.$HOST_DOMAIN"); expect 404 "$code" "another address over a connection to the console"
pass "a connection to one address serves the others too"

if [ -n "$FULL" ]; then
  # The server asks nobody yet, only this app does
  make guest "" "$FULL"
  guest="X-Forwarded-Tls-Client-Cert: $(openssl x509 -in "$work/guest.pem" -outform DER | base64 | tr -d '\n')"
  becomes 200 30 "the app that asks, with a certificate for its sandbox" at guest "$CUST" /
  grep -q '^Hostname:' "$work/body" || fail "that is not the app: $(said)"
  ! grep -qi 'tls-client-cert' "$work/body" || fail "the app sees the certificate: $(cat "$work/body")"
  code=$(at admin "$CUST" /); expect 200 "$code" "the same with its owner's"
  for c in - user other; do code=$(at "$c" "$CUST" /); expect 403 "$code" "the same with the certificate '$c'"; done
  code=$(at - "$CUST" / -H "$guest"); expect 403 "$code" "the same with one in a header"
  code=$(at - "$CUST" / -H "Cookie: $session"); expect 403 "$code" "the same with a session alone"
  code=$(at - "$PUB" /); expect 200 "$code" "the public app beside it"
  code=$(at guest "$OWN" /); expect 302 "$code" "the owner's app with the sandbox's certificate"
  [ "$(shown guest)" = false ] || fail "a certificate for a sandbox counts at the console"
  pass "an app that asks for a certificate opens with its sandbox's, and nobody else is asked"
fi

if [[ "$(docker compose exec -T p9m printenv PUBLIC_URL)" = http://* ]]; then
  code=$(switch admin true); expect 409 "$code" "the switch on without an HTTPS address"
  grep -q PUBLIC_URL "$work/body" || fail "the refusal does not name PUBLIC_URL: $(said)"
  # With such an address p9m-login refuses to start with a weak token, which the workflows' stack has
  strong=$(openssl rand -hex 24)
  stack "https://$UI_HOST" "$strong" || fail "p9m with an https:// PUBLIC_URL: $(cat "$work/up")"
  P9M_TOKEN=$strong
  t=$(date +%s)
  until session=$(sign_in - "$P9M_PASSWORD"); [ -n "$session" ] && [ "$(shown admin 2>/dev/null)" = true ]; do [ $(( $(date +%s) - t )) -lt 60 ] || fail "no sign-in at the https:// PUBLIC_URL: $(said)"; sleep 1; done
  pass "the switch does not go on without an HTTPS address"
fi
for c in - user other; do code=$(switch "$c" true); expect 409 "$code" "the switch on, with the certificate '$c'"; done
code=$(api PUT /certificates/required -d '{"required":true}'); expect 403 "$code" "the switch on with ADMIN_TOKEN"
code=$(me -); expect 200 "$code" "the session after the refused switch"
code=$(api POST /tokens -d '{"name":"test-certificates","expires_in":"30d"}'); expect 201 "$code" "an access token"
token=$(jq -r .token "$work/body"); token_id=$(jq -r .id "$work/body")
if [ -n "$FULL" ]; then
  code=$(api POST /tokens -d "{\"name\":\"test-certificates-one\",\"expires_in\":\"30d\",\"sandbox\":\"$FULL\"}"); expect 201 "$code" "a token for the sandbox"
  limited=$(jq -r .token "$work/body")
  make agent "" "$FULL" program
fi
code=$(switch admin true); expect 200 "$code" "the switch on"
BY=admin
pass "the switch goes on only with the admin's own certificate"

code=$(me admin); expect 200 "$code" "the session with its certificate"
code=$(terminal admin); [ "$code" != 401 ] && [ "$code" != 000 ] || fail "a terminal with the certificate: $code"
for c in - user other; do
  code=$(me "$c"); expect 401 "$code" "the session with the certificate '$c'"
  code=$(terminal "$c"); expect 401 "$code" "a terminal with the certificate '$c'"
done
code=$(me - -H "$header"); expect 401 "$code" "the session with the certificate in the visitor's own header"
code=$(curl -s -m 30 -o "$work/body" -w '%{http_code}' -H "Host: $UI_HOST" -H "Cookie: $session" -H "$header" "http://$IP/me" || true); expect 401 "$code" "the same on port 80"
code=$(curl -s -m 30 -o "$work/body" -w '%{http_code}' -H "Host: $UI_HOST" -H "Cookie: $session" -H "$header" "$P9M_API/me" || true); expect 401 "$code" "the same on the API's own port"
# Over a connection made to an app's address, as browsers do: the certificate of that connection counts, and a header does not
over() { at "$1" "x-app.$HOST_DOMAIN" /me -H "Host: $UI_HOST" -H "Cookie: $session" -H "$header"; }
code=$(over admin); expect 200 "$code" "the console over another address's connection"
for c in - user other; do code=$(over "$c"); expect 401 "$code" "the same with the certificate '$c' and the admin's in a header"; done
pass "a session and a terminal count only with the certificate of the same user"

# Every other address of the server. Traefik hears of it a little later than the console
nobody="no-such-app.$HOST_DOMAIN"
becomes 403 20 "an address that nobody has, without a certificate" at - "$nobody" /
grep -q 'This server asks for a certificate' "$work/body" || fail "the refusal does not say that a certificate is needed: $(said)"
becomes 404 20 "the same with one" at user "$nobody" /
for c in other - ; do code=$(at "$c" "$nobody" / -H "$([ "$c" = - ] && echo "$header" || echo 'X-None: 1')"); expect 403 "$code" "an address, with the certificate '$c' or one in a header"; done
for p in "/wake/ready?host=$nobody" "/auth/app/start?rd=https://$nobody/"; do code=$(at - "$UI_HOST" "$p"); expect 403 "$code" "the console's $p without a certificate"; done
if [ "$(docker compose exec -T p9m printenv HUB_ENABLED)" = true ]; then
  hub="hub.$HOST_DOMAIN"
  for p in / /login /feed.xml /api/hub; do code=$(at - "$hub" "$p"); expect 403 "$code" "the Hub's $p without a certificate"; done
  code=$(at user "$hub" /login); expect 200 "$code" "the Hub's sign-in with a certificate"
  # at the Hub the admin's password needs the admin's too
  hub_in() { at "$1" "$hub" /login -H "Origin: https://$hub" --data-urlencode username=admin --data-urlencode "password=$P9M_PASSWORD" >/dev/null; grep -qi '^set-cookie: [^=]*p9m_hub=[^;]' "$work/headers"; }
  ! hub_in user || fail "the password signs in at the Hub with another user's certificate"
  hub_in admin || fail "the password does not sign in at the Hub with the admin's certificate: $(said)"
fi
pass "every other address, and the Hub, open only with a certificate"

if [ -n "$FULL" ]; then
  becomes 403 20 "the public app without a certificate" at - "$PUB" /
  becomes 200 20 "the public app with one" at user "$PUB" /
  grep -q '^Hostname:' "$work/body" || fail "that is not the app: $(said)"
  ! grep -qi 'tls-client-cert\|x-p9m-own' "$work/body" || fail "the app sees the certificate: $(cat "$work/body")"
  code=$(at other "$PUB" /); expect 403 "$code" "the public app with another CA's"
  code=$(at - "$PUB" / -H "$header" -H 'X-P9m-Own: 9999999999999.x'); expect 403 "$code" "the public app with one in a header"
  code=$(curl -s -m 30 -o "$work/body" -w '%{http_code}' -H "Host: $PUB" -H "$header" "http://$IP/" || true); [[ "$code" =~ ^(403|30[1278])$ ]] || fail "the public app on port 80: $code"
  # The owner's app: the ticket and the cookie of the admin, with the admin's certificate alone
  ticket() { local code; code=$(api POST "/sandboxes/$FULL/app-ticket" -d "{\"app\":\"https://$OWN/\"}"); expect 200 "$code" "a ticket for the owner's app"; jq -r .url "$work/body" | sed 's#^https\{0,1\}://[^/]*##'; }
  cookie() { tr -d '\r' < "$work/headers" | sed -n 's/^[Ss]et-[Cc]ookie: \([^=]*p9m_app=[^;][^;]*\).*/\1/p' | head -1; }
  at user "$OWN" "$(ticket)" >/dev/null; [ -z "$(cookie)" ] || fail "a ticket counts with another user's certificate"
  at admin "$OWN" "$(ticket)" >/dev/null; seen=$(cookie); [ -n "$seen" ] || fail "the ticket gives no cookie: $(cat "$work/headers")"
  code=$(at admin "$OWN" / -H "Cookie: $seen"); expect 200 "$code" "the owner's app with the cookie and the certificate"
  code=$(at user "$OWN" / -H "Cookie: $seen"); expect 302 "$code" "the same cookie with another user's certificate"
  code=$(at - "$OWN" / -H "Cookie: $seen"); expect 403 "$code" "the same cookie without a certificate"
  pass "an app opens only with a certificate, one for its owner with the owner's"
  for a in "$CUST" "$PUB"; do code=$(at guest "$a" /); expect 200 "$code" "$a with the sandbox's certificate"; done
  for c in - user; do code=$(at "$c" "$CUST" /); expect 403 "$code" "the app that asks, with the certificate '$c'"; done
  for a in "$OWN" "$nobody" "hub.$HOST_DOMAIN" "registry.$HOST_DOMAIN"; do code=$(at guest "$a" / -H "Cookie: $seen"); expect 403 "$code" "$a with the sandbox's certificate"; done
  code=$(me guest); expect 401 "$code" "the session with the sandbox's certificate"
  code=$(https guest GET /sandboxes -H "Authorization: Bearer $P9M_TOKEN"); expect 401 "$code" "ADMIN_TOKEN with the sandbox's certificate"
  [ -z "$(sign_in guest "$P9M_PASSWORD")" ] || fail "the password signs in with the sandbox's certificate"
  pass "a certificate for a sandbox opens its public app and the one that asks, and nothing else"
  code=$(api POST "/sandboxes/$FULL/stop"); expect 200 "$code" "putting the sandbox to sleep"
  for _ in $(seq 30); do [ "$(status)" != running ] && break; sleep 2; done
  becomes 403 20 "asleep, the public app without a certificate" at - "$PUB" /
  sleep 3; [ "$(status)" != running ] || fail "a visitor without a certificate woke it"
  becomes 200 20 "asleep, the public app with one" at user "$PUB" /
  for _ in $(seq 60); do [ "$(status)" = running ] && break; sleep 2; done
  [ "$(status)" = running ] || fail "a visitor with a certificate does not wake it"
  woke=$(date +%s)
  pass "asleep: only a visitor with a certificate wakes it"
fi

# An invitation link, as the user's browser has it: no sign-in and no certificate, while everybody is asked for one
code=$(https admin POST /certificates/invitations -H "Cookie: $session" -H 'Content-Type: application/json' -d '{"name":"test-invited"}'); expect 201 "$code" "making an invitation"
link=$(jq -r .url "$work/body"); invited=$(jq -r .id "$work/body")
[[ "$link" =~ ^https://$UI_HOST/invite#[A-Za-z0-9_-]{43}$ ]] || fail "the invitation's link is not at the console's HTTPS address: ${link%%#*}"
body="{\"code\":\"${link#*#}\"}"
code=$(https - GET /invite); expect 200 "$code" "the invitation's page without a certificate"
grep -q 'data-steps="iphone"' "$work/body" || fail "the invitation's page has no steps: $(said)"
code=$(https - GET /assets/invite.js); expect 200 "$code" "the page's script without a certificate"
for _ in 1 2; do code=$(https - POST /invite/look -H 'Content-Type: application/json' -d "$body"); expect 200 "$code" "looking at the invitation"; done
code=$(https - POST /invite -H 'Content-Type: application/json' -d '{"code":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"}'); expect 410 "$code" "a code that nobody made"
code=$(https - POST /invite -H 'Content-Type: application/json' -d "$body"); expect 201 "$code" "the invitation's certificate"
jq -r .file "$work/body" | base64 -d > "$work/invited.p12"
openssl pkcs12 -in "$work/invited.p12" -passin "pass:$(jq -r .password "$work/body")" -nodes -out "$work/invited.pem" 2>"$work/openssl" || fail "the invitation's file does not open with its password: $(cat "$work/openssl")"
code=$(me invited); expect 200 "$code" "the session with the invitation's certificate"
code=$(https - POST /invite -H 'Content-Type: application/json' -d "$body"); expect 410 "$code" "the invitation a second time"
code=$(https admin DELETE "/certificates/invitations/$invited" -H "Cookie: $session"); expect 404 "$code" "cancelling the used invitation"
code=$(https admin GET /certificates -H "Cookie: $session"); expect 200 "$code" "the list of certificates"
made+=("$(jq -r '[.[] | select(.name == "test-invited")] | last | .id' "$work/body")")
pass "an invitation link gives one certificate, once, to a browser that has none"

code=$(https - GET /login); expect 200 "$code" "the sign-in page"
grep -q 'This server asks for a certificate' "$work/body" || fail "the sign-in page does not say that a certificate is needed"
[ -z "$(sign_in - "$P9M_PASSWORD")" ] || fail "the password alone signs in"
[ -z "$(sign_in user "$P9M_PASSWORD")" ] || fail "the password signs in with another user's certificate"
[ -z "$(sign_in admin "not-$P9M_PASSWORD")" ] || fail "a wrong password signs in"
[ -n "$(sign_in admin "$P9M_PASSWORD")" ] || fail "the password does not sign in with the admin's certificate"
pass "the password alone signs nobody in"

# Programs. $token is ADMIN_TOKEN's own, so the admin's: 'admin.program' is the certificate in the form programs read
mcp='{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
for t in "$P9M_TOKEN" "$token"; do
  for c in - user other; do code=$(https "$c" GET /sandboxes -H "Authorization: Bearer $t"); expect 401 "$code" "a token with the certificate '$c'"; done
  code=$(https - GET /sandboxes -H "Authorization: Bearer $t" -H "$header"); expect 401 "$code" "a token with the certificate in a header"
  grep -q 'client certificate' "$work/body" || fail "the refusal does not name the certificate: $(said)"
  code=$(curl -s -m 30 -o "$work/body" -w '%{http_code}' -H "Authorization: Bearer $t" "$P9M_API/sandboxes" || true); expect 401 "$code" "a token on the API's own port"
  code=$(https admin.program GET /sandboxes -H "Authorization: Bearer $t"); expect 200 "$code" "a token with the admin's certificate"
  for c in - admin.program; do
    code=$(https "$c" POST /mcp -H "Authorization: Bearer $t" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d "$mcp")
    expect "$([ "$c" = - ] && echo 401 || echo 200)" "$code" "/mcp with the certificate '$c'"
  done
done
pass "ADMIN_TOKEN and an access token count only with the certificate of the same user, at the API and at /mcp"

# The registry: 401 is its own answer, to whoever has not signed in
registry="registry.$HOST_DOMAIN"
becomes 403 20 "the registry without a certificate" at - "$registry" /v2/
jq -e '.errors[0].code == "DENIED"' "$work/body" >/dev/null || fail "Docker cannot read the registry's refusal: $(said)"
code=$(at other "$registry" /v2/); expect 403 "$code" "the registry with another CA's"
code=$(at - "$registry" /v2/ -H "$header"); expect 403 "$code" "the registry with one in a header"
code=$(curl -s -m 30 -o "$work/body" -w '%{http_code}' -H "Host: $registry" -H "$header" "http://$IP/v2/" || true); expect 403 "$code" "the registry on port 80"
code=$(at admin.program "$registry" /v2/); expect 401 "$code" "the registry with a certificate"
# What Docker does next, without a certificate: a token of the registry, which counts there alone
code=$(https - GET "/v2/auth?service=$registry&account=p9m" -u "p9m:$token"); expect 200 "$code" "the registry's sign-in"
signed=$(jq -r .token "$work/body")
for c in - admin.program; do code=$(at "$c" "$registry" /v2/ -H "Authorization: Bearer $signed"); expect "$([ "$c" = - ] && echo 403 || echo 200)" "$code" "signed in at the registry, with the certificate '$c'"; done
pass "the registry opens only with a certificate"

if [ -n "$FULL" ]; then
  inner() { sbx "$FULL" wget -S -O /dev/null "${@:2}" "http://$1" 2>&1 | sed -n 's#.*HTTP/1\.[01] \([0-9]*\).*#\1#p' | head -1 || true; }
  becomes 200 20 "inside the sandbox, its own token" inner "$UI_HOST/sandboxes/$FULL" --header "Authorization: Bearer $limited"
  code=$(inner "$UI_HOST/sandboxes" --header "Authorization: Bearer $token"); expect 401 "$code" "inside the sandbox, another token"
  code=$(inner "$registry/v2/"); expect 401 "$code" "inside the sandbox, the registry"
  code=$(https - GET "/sandboxes/$FULL" -H "Authorization: Bearer $limited"); expect 401 "$code" "the sandbox's token from outside"
  pass "inside a sandbox its own token and the registry need no certificate"

  # An agent on another computer: its certificate, and a token for the same sandbox
  code=$(https agent.program GET "/sandboxes/$FULL" -H "Authorization: Bearer $limited"); expect 200 "$code" "the sandbox's token with a program's certificate"
  code=$(https agent.program GET /sandboxes -H "Authorization: Bearer $token"); expect 401 "$code" "another token with a program's certificate"
  grep -q 'limited to that sandbox' "$work/body" || fail "the refusal does not say which token it needs: $(said)"
  code=$(https agent.program GET /sandboxes -H "Authorization: Bearer $P9M_TOKEN"); expect 401 "$code" "ADMIN_TOKEN with a program's certificate"
  code=$(https guest GET "/sandboxes/$FULL" -H "Authorization: Bearer $limited"); expect 401 "$code" "the sandbox's token with a guest's certificate"
  code=$(me agent); expect 401 "$code" "the session with a program's certificate"
  for a in "$nobody" "hub.$HOST_DOMAIN" "$OWN"; do code=$(at agent.program "$a" /); expect 403 "$code" "$a with a program's certificate"; done
  code=$(at agent.program "$registry" /v2/); expect 401 "$code" "the registry with a program's certificate, not signed in"
  code=$(at agent.program "$registry" /v2/ -H "Authorization: Bearer $signed"); expect 403 "$code" "signed in at the registry with another token"
  code=$(https - GET "/v2/auth?service=$registry&account=p9m&scope=repository:${FULL#p9m-}/x:pull,push" -u "p9m:$limited"); expect 200 "$code" "the registry's sign-in with the sandbox's token"
  its=$(jq -r .token "$work/body")
  code=$(at agent.program "$registry" /v2/ -H "Authorization: Bearer $its"); expect 200 "$code" "the registry with the sandbox's token"
  code=$(at agent.program "$registry" "/v2/${FULL#p9m-}/x/blobs/uploads/" -X POST -H "Authorization: Bearer $its"); expect 202 "$code" "starting a push into the sandbox's images"
  code=$(at agent.program "$registry" /v2/p9m-other/x/blobs/uploads/ -X POST -H "Authorization: Bearer $its"); expect 401 "$code" "a push to another's images"
  code=$(at guest "$registry" /v2/ -H "Authorization: Bearer $its"); expect 403 "$code" "the registry with a guest's certificate"
  pass "a program's certificate counts only with a token of its own sandbox, in the registry too"
fi
BY=second
code=$(api DELETE "/tokens/$token_id"); expect 200 "$code" "revoking the token"

code=$(https second DELETE "/certificates/$(cat "$work/admin.id")" -H "Cookie: $session"); expect 200 "$code" "revoking a certificate"
code=$(me admin); expect 401 "$code" "the session with the revoked certificate"
code=$(me second); expect 200 "$code" "the session with the other certificate"
docker compose restart p9m-login > "$work/restart" 2>&1 || fail "restarting p9m-login: $(cat "$work/restart")"
t=$(date +%s)
until [ "$(me second)" = 200 ]; do [ $(( $(date +%s) - t )) -lt 60 ] || fail "the session with its certificate after a restart of p9m-login: $(me second) $(said)"; sleep 1; done
code=$(me -); expect 401 "$code" "the session without one, after the restart"
code=$(me admin); expect 401 "$code" "the revoked certificate after the restart"
pass "a revoked certificate counts no more, at once and after a restart"

if [ -n "$FULL" ]; then
  # Nobody visits it: Purgatorium's own request to it, without a certificate, is what its idle time counts from
  until [ "$(status)" != running ]; do [ $(( $(date +%s) - woke )) -lt 240 ] || fail "the sandbox does not fall asleep by itself"; sleep 3; done
  pass "the sandbox falls asleep by itself"
fi

BY=
back_in > "$work/out" 2>&1 || fail "scripts/certificates.mjs off: $(cat "$work/out")"
code=$(me -); expect 200 "$code" "the session after the switch is off again"
[ -n "$(sign_in - "$P9M_PASSWORD")" ] || fail "the password does not sign in after the switch is off again"
becomes 404 20 "an address that nobody has, after the switch is off" at - "$nobody" /
if [ -n "$FULL" ]; then
  # It fell asleep above
  becomes 403 20 "asleep, the app that asks, without a certificate" at - "$CUST" /
  sleep 3; [ "$(status)" != running ] || fail "a visitor without a certificate woke the app that asks"
  becomes 200 30 "asleep, the app that asks, with one" at guest "$CUST" /
  t=$(date +%s)
  until grep -q '^Hostname:' "$work/body"; do [ $(( $(date +%s) - t )) -lt 120 ] || fail "the app that asks does not wake: $(said)"; sleep 2; at guest "$CUST" / >/dev/null; done
  code=$(api DELETE "/certificates/$(cat "$work/guest.id")"); expect 200 "$code" "revoking the sandbox's certificate"
  code=$(at guest "$CUST" /); expect 403 "$code" "the app that asks, with the revoked certificate"
  becomes 200 20 "the public app, after the switch is off" at - "$PUB" /
  pass "asleep: the app that asks wakes only for its certificate, and a revoked one counts no more"
fi
pass "certificates.mjs off is the way back in"

echo ""
echo "=== All checks passed ==="
