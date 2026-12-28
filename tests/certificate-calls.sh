# Sourced by tests/certificates.sh and tests/certificates-strict.sh: the calls they make, with a client certificate and
# without one, and the way back. At the end of the script p9m and p9m-login run as before, the switch is off, and the
# sandbox ($FULL), the certificates and the access token ($token_id) it made are gone.

. "$(dirname "${BASH_SOURCE[0]}")/sandbox-exec.sh"   # name_of, unnamed, sbx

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
# p9m is healthy a little before it listens, when its data is there already. In its first minute it lets a page wait 5 s
# for a p9m-login that is not there
answers() { local t; t=$(date +%s); until curl -s -m 15 -o /dev/null "$P9M_API/login"; do [ $(( $(date +%s) - t )) -lt 60 ] || { echo "p9m does not answer" >> "$work/up"; return 1; }; sleep 1; done; }
# stack [PUBLIC_URL ADMIN_TOKEN]: p9m and p9m-login with these, or as .env has it
stack() { ( [ -z "${1:-}" ] || export PUBLIC_URL="$1" ADMIN_TOKEN="$2" HUB_ENABLED=true; docker compose up -d --no-deps --wait p9m-login p9m ) > "$work/up" 2>&1 && answers; }
back_in() { docker compose exec -T p9m-executor node /app/scripts/certificates.mjs off; }
# The script's own, before the rest
before_cleanup() { :; }
cleanup() {
  local r=$?
  set +e
  BY=
  before_cleanup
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
# switch <certificate> true|false [strict]
switch() { https "$1" PUT /certificates/required -H "Cookie: $session" -H 'Content-Type: application/json' -d "{\"required\":$2${3:+,\"strict\":true}}"; }
