#!/usr/bin/env bash
# Integration test: the console asks for a client certificate (docs/web-ui.md, "Certificates"), through the real Traefik:
#   - the switch goes on only where PUBLIC_URL is HTTPS, and from a browser that shows a valid certificate of the admin's own;
#   - then a session, a sign-in and a terminal count only with a certificate: not without one, nor with another user's, a
#     revoked one, one of another CA, one in a header the visitor wrote, or over another address of the same server
#     (port 80, the API's own port, another host's TLS name);
#   - ADMIN_TOKEN goes on without one, a restart changes nothing, and scripts/certificates.mjs is the way back in.
# It makes no sandbox. It starts p9m and p9m-login anew with an https:// PUBLIC_URL and a strong token; at the end they run as before, the
# switch is off and the test's certificates are revoked.
#
# Run it from the root of the checkout the stack runs from.
# Usage: P9M_TOKEN=… P9M_PASSWORD=… (ADMIN_LOGIN=on) bash tests/certificates.sh
# Env vars (optional): P9M_API (http://localhost:8081), HOST_DOMAIN (lvh.me), TRAEFIK_IP (127.0.0.1)

set -euo pipefail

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
api() { curl -s -m 60 -o "$work/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$P9M_API$2" "${@:3}" || true; }
# p9m is healthy a little before it listens, when its data is there already
answers() { local t; t=$(date +%s); until curl -s -m 5 -o /dev/null "$P9M_API/login"; do [ $(( $(date +%s) - t )) -lt 60 ] || { echo "p9m does not answer" >> "$work/up"; return 1; }; sleep 1; done; }
# stack [PUBLIC_URL ADMIN_TOKEN]: p9m and p9m-login with these, or as .env has it
stack() { ( [ -z "${1:-}" ] || export PUBLIC_URL="$1" ADMIN_TOKEN="$2"; docker compose up -d --no-deps --wait p9m-login p9m ) > "$work/up" 2>&1 && answers; }
back_in() { docker compose exec -T p9m-executor node /app/scripts/certificates.mjs off; }
cleanup() {
  local r=$?
  set +e
  back_in >/dev/null 2>&1 || { echo "the switch could not be turned off"; r=1; }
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
# make <file> [owner]: a certificate and its key in $work/<file>.pem
make() {
  local code
  code=$(api POST /certificates -d "{\"name\":\"test-$1\"${2:+,\"owner\":\"$2\"}}"); expect 201 "$code" "making the certificate $1"
  jq -r .id "$work/body" > "$work/$1.id"; made+=("$(cat "$work/$1.id")")
  jq -r .file "$work/body" | base64 -d > "$work/$1.p12"
  openssl pkcs12 -in "$work/$1.p12" -passin "pass:$(jq -r .password "$work/body")" -nodes -out "$work/$1.pem" 2>"$work/openssl" || fail "the file does not open with its password: $(cat "$work/openssl")"
}
# terminal <certificate, or ->: the answer to opening a terminal of a sandbox that is not there
terminal() {
  https "$1" GET /sandboxes/p9m-no-such-one/terminal --http1.1 -H "Cookie: $session" -H 'Connection: Upgrade' -H 'Upgrade: websocket' \
    -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ=='
}
switch() { https "$1" PUT /certificates/required -H "Cookie: $session" -H 'Content-Type: application/json' -d "{\"required\":$2}"; }

echo ""
echo "=== The console asks for a client certificate ==="

answers || fail "p9m does not answer"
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
for c in - user other; do [ "$(shown "$c")" = false ] || fail "the certificate '$c' counts as the admin's"; done
[ "$(shown - -H "$header")" = false ] || fail "a certificate in a header of the visitor's own counts"
pass "Traefik asks for a certificate and passes on the browser's, never a visitor's header"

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
code=$(switch admin true); expect 200 "$code" "the switch on"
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
# The TLS name of an app, whose connection asks for no certificate, and the console's Host in it
code=$(curl -sk -m 30 -o "$work/body" -w '%{http_code}' --resolve "x-app.$HOST_DOMAIN:443:$IP" --cert "$work/admin.pem" -H "Host: $UI_HOST" -H "Cookie: $session" -H "$header" "https://x-app.$HOST_DOMAIN/me" || true)
[[ "$code" =~ ^4(01|21)$ ]] || fail "the console over another host's connection: $code: $(said)"
pass "a session and a terminal count only with the certificate of the same user"

code=$(https - GET /login); expect 200 "$code" "the sign-in page"
grep -q 'This server asks for a certificate' "$work/body" || fail "the sign-in page does not say that a certificate is needed"
[ -z "$(sign_in - "$P9M_PASSWORD")" ] || fail "the password alone signs in"
[ -z "$(sign_in user "$P9M_PASSWORD")" ] || fail "the password signs in with another user's certificate"
[ -z "$(sign_in admin "not-$P9M_PASSWORD")" ] || fail "a wrong password signs in"
[ -n "$(sign_in admin "$P9M_PASSWORD")" ] || fail "the password does not sign in with the admin's certificate"
pass "the password alone signs nobody in"

code=$(api GET /sandboxes); expect 200 "$code" "ADMIN_TOKEN on the API's own port"
code=$(https - GET /sandboxes -H "Authorization: Bearer $P9M_TOKEN"); expect 200 "$code" "ADMIN_TOKEN over HTTPS"
pass "ADMIN_TOKEN goes on without a certificate"

code=$(https second DELETE "/certificates/$(cat "$work/admin.id")" -H "Cookie: $session"); expect 200 "$code" "revoking a certificate"
code=$(me admin); expect 401 "$code" "the session with the revoked certificate"
code=$(me second); expect 200 "$code" "the session with the other certificate"
docker compose restart p9m-login > "$work/restart" 2>&1 || fail "restarting p9m-login: $(cat "$work/restart")"
t=$(date +%s)
until [ "$(me second)" = 200 ]; do [ $(( $(date +%s) - t )) -lt 60 ] || fail "the session with its certificate after a restart of p9m-login: $(me second) $(said)"; sleep 1; done
code=$(me -); expect 401 "$code" "the session without one, after the restart"
code=$(me admin); expect 401 "$code" "the revoked certificate after the restart"
pass "a revoked certificate counts no more, at once and after a restart"

back_in > "$work/out" 2>&1 || fail "scripts/certificates.mjs off: $(cat "$work/out")"
code=$(me -); expect 200 "$code" "the session after the switch is off again"
[ -n "$(sign_in - "$P9M_PASSWORD")" ] || fail "the password does not sign in after the switch is off again"
pass "certificates.mjs off is the way back in"

echo ""
echo "=== All checks passed ==="
