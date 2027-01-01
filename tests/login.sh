#!/usr/bin/env bash
# Integration test: every way in, now that a service of its own says who is asking (p9m-login; docs/security.md):
#   - the admin's password, ADMIN_TOKEN, a personal token, one limited to a sandbox and the desktop app's (creator) token,
#     OIDC with a provider of this test's (tests/compose/oidc-provider.yml), docker login, MCP, the device sign-in and its
#     project link, which works once;
#   - a client certificate: made in the admin's browser session, opened with its password, of the server's own CA, revoked;
#   - a sandbox's generated SSH key is closed to the web's group at the executor's start, and its download works;
#   - signing out: a copy of the cookie is refused, another browser's is not; "Sign everyone out" ends all of them, and no
#     token;
#   - with p9m-login stopped the API and the sign-in page are a 503, while a running app answers, a sleeping one wakes and
#     an idle one falls asleep, a new app opens (the round over the apps goes on), and a project link is a 503; started
#     again, the same token and session work without a restart of the web or the executor.
# It sets the OIDC settings in .env, and puts .env back at the end.
#
# Run it from the root of the checkout the stack runs from (its .env names the compose files, COMPOSE_FILE).
# Usage: P9M_TOKEN=… P9M_PASSWORD=… (ADMIN_LOGIN=on) bash tests/login.sh
# Env vars (optional): P9M_API (http://localhost:8081), HOST_DOMAIN (lvh.me), TRAEFIK_URL (http://localhost)

set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"   # name_of, unnamed

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
info() { echo -e "${YELLOW}----${RESET} $*"; }
# On stderr: some of its callers' output is a cookie that is read
fail() {
  exec >&2
  echo -e "${RED}FAIL${RESET}: $*"
  docker compose ps -a 2>&1 | cut -c1-200 || true
  docker compose logs --no-color --tail 40 p9m p9m-login p9m-executor p9m-inner oidc-provider 2>&1 | tail -130 || true
  exit 1
}

P9M_API="${P9M_API:-http://localhost:8081}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"
UI_HOST="p9m.$HOST_DOMAIN"
USER_HOST="sbx.$HOST_DOMAIN"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
: "${P9M_PASSWORD:?set P9M_PASSWORD to the ADMIN_PASSWORD of the stack}"
[ -f .env ] && [ -f docker-compose.yml ] || { echo "run this from the root of the checkout the stack runs from"; exit 1; }

hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
id=$(hex 3)
# The user's, which runs all along; the admin's, which sleeps, wakes and falls asleep
# Their names without the prefix, set once the server has named them
RUNS= SLEEPS=
USER_MAIL="user-$id@example.com"
work=$(mktemp -d)
cp .env "$work/env"
tokens=()

api_up() { for _ in $(seq 1 90); do curl -sf -m 5 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes" && return 0; sleep 2; done; return 1; }
cleanup() {
  local r=$?
  set +e
  info "cleanup: .env put back"
  cp "$work/env" .env
  docker compose up -d --wait --remove-orphans >/dev/null 2>&1 || docker compose up -d --wait --remove-orphans || r=1
  api_up || r=1
  for t in "${tokens[@]}"; do curl -s -m 30 -o /dev/null -X DELETE -H "Authorization: Bearer $t" "$P9M_API/tokens/self"; done
  for n in $(cat "$work"/*.name 2>/dev/null); do curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$n"; done
  rm -rf "${work:?}"
  exit "$r"
}
trap cleanup EXIT

# ── Asking ───────────────────────────────────────────────────────────────────
said() { head -c 300 "$work/body"; }
# with <token> <METHOD> <path> [curl args]: the status; the body is in $work/body
with() { curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$2" -H "Authorization: Bearer $1" -H 'Content-Type: application/json' "$P9M_API$3" "${@:4}" || true; }
# browser <host> <cookie> <METHOD> <path> [curl args]: the same with a browser's cookie, on that address of Purgatorium
browser() { curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$3" -H "Host: $1" -H "Origin: http://$1" -H "Cookie: $2" "$P9M_API$4" "${@:5}" || true; }
expect() { [ "$2" = "$1" ] || fail "$3: $2 instead of $1: $(said)"; }
# cookie_of <name> <file with headers>
cookie_of() { tr -d '\r' < "$2" | sed -n "s/^[Ss]et-[Cc]ookie: \($1=[^;][^;]*\).*/\1/p" | head -1; }
location_of() { tr -d '\r' < "$1" | sed -n 's/^[Ll]ocation: //p' | head -1; }
# password_in <password>: the admin's sign-in in a new browser: its cookie, or nothing
password_in() {
  curl -s -m 30 -D "$work/headers" -o /dev/null -H "Host: $UI_HOST" -H "Origin: http://$UI_HOST" --data-urlencode "username=admin" --data-urlencode "password=$1" "$P9M_API/login"
  cookie_of p9m_session "$work/headers"
}
# user_in <e-mail> [verified]: through the provider on the users' address: the cookie, or nothing ($work/headers says why)
user_in() {
  local to flow back
  curl -s -m 30 -D "$work/headers" -o /dev/null -H "Host: $USER_HOST" "$P9M_API/auth/oidc"
  to=$(location_of "$work/headers"); flow=$(cookie_of p9m_oidc "$work/headers")
  [[ "$to" == "$ISSUER/authorize?"* ]] || fail "/auth/oidc does not send to the provider: $to"
  curl -s -m 30 -D "$work/headers" -o /dev/null --connect-to "oidc-provider:8080:$provider" "$to&as=$1&verified=${2:-true}"
  back=$(location_of "$work/headers")
  [[ "$back" == "http://$USER_HOST/auth/callback?"* ]] || fail "the test's provider does not send back: $back"
  curl -s -m 30 -D "$work/headers" -o /dev/null -H "Host: $USER_HOST" -H "Cookie: $flow" "$P9M_API/auth/callback?${back#*\?}"
  cookie_of p9m_session "$work/headers"
}
# refused_in <e-mail> <verified> <why>: that sign-in ends on the sign-in page, which says why, with no session
refused_in() {
  local got at
  # In an assignment: a fail in $(…) ends only the subshell
  got=$(user_in "$1" "$2") || exit 1
  [ -z "$got" ] || fail "$1 (verified: $2) signs in"
  at=$(location_of "$work/headers")
  [[ "$at" == "/login?error="* ]] || fail "$1 (verified: $2) is sent to '$at', not to the sign-in page"
  at=${at#*error=}; at=$(printf '%b' "${at//%/\\x}")
  [[ "$at" == *"$3"* ]] || fail "$1 (verified: $2) is refused for another reason: $at"
}
signed_in() { [ "$(browser "$1" "$2" GET /)" = 200 ]; }
# signed_out <host> <cookie> <whose>: sent to the sign-in page
signed_out() { local code; code=$(browser "$1" "$2" GET /); expect 302 "$code" "$3 after the sign-out"; }
app() { curl -s -m 10 -H "Host: $1-inner-http-echo-port5678.$HOST_DOMAIN" "$TRAEFIK_URL/" 2>/dev/null | head -c 5 || true; }
wait_app() { local t; t=$(date +%s); until [ "$(app "$1")" = hello ]; do [ $(( $(date +%s) - t )) -lt "$2" ] || return 1; sleep 2; done; }
# Of Docker, not of the API: the API is down in one part
state() { docker inspect --format '{{.State.Status}}' "p9m-$1" 2>/dev/null || true; }
wait_state() { local t; t=$(date +%s); until [ "$(state "$1")" = "$2" ]; do [ $(( $(date +%s) - t )) -lt "$3" ] || return 1; sleep 2; done; }
# The services that must not notice: which container, since when
steady() { docker inspect --format '{{.Name}} {{.Id}} {{.State.StartedAt}}' "$(docker compose ps -q p9m)" "$(docker compose ps -q p9m-executor)"; }
# approve <JSON for /device/code> <cookie>: the device sign-in as a user does it; the answer of /device/token is in $work/body
approve() {
  local dev confirm code
  dev=$(curl -s -m 30 -X POST -H 'Content-Type: application/json' -d "$1" "$P9M_API/device/code")
  code=$(browser "$USER_HOST" "$2" POST /activate --data-urlencode "code=$(jq -r .user_code <<<"$dev")" --data-urlencode decision=approve)
  confirm=$(sed -n 's/.*data-confirm>\([^<]*\)<.*/\1/p' "$work/body" | head -1)
  [ "$code" = 200 ] && [ -n "$confirm" ] || fail "approving the device code: $code $(sed 's/<[^>]*>/ /g' "$work/body" | tr -s ' \n' ' ' | head -c 300)"
  code=$(curl -s -m 60 -o "$work/body" -w '%{http_code}' -X POST -H 'Content-Type: application/json' \
    -d "$(jq -nc --arg d "$(jq -r .device_code <<<"$dev")" --arg c "$confirm" '{device_code: $d, code: $c}')" "$P9M_API/device/token")
  expect 200 "$code" "POST /device/token"
}

echo ""
echo "=== Every way in ==="

# ── The stack with a provider ────────────────────────────────────────────────
ISSUER=http://oidc-provider:8080
files=$(sed -n 's/^COMPOSE_FILE=//p' .env | tail -1)
{ grep -vE '^(COMPOSE_FILE|OIDC_[A-Z_]+)=' "$work/env" || true
  echo "COMPOSE_FILE=${files:-docker-compose.yml}:tests/compose/oidc-provider.yml"
  echo "OIDC_ISSUER=$ISSUER"
  echo "OIDC_CLIENT_ID=p9m-test"
  # The provider gets it by a name of its own: OIDC_CLIENT_SECRET is p9m-login's alone
  secret=$(hex 24); echo "OIDC_CLIENT_SECRET=$secret"; echo "TEST_PROVIDER_SECRET=$secret"
  echo "OIDC_ALLOWED_DOMAINS=example.com"
} > .env
docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d with the test's provider"; }
api_up || fail "the API does not answer"
provider=$(docker compose port oidc-provider 8080)
[ -n "$provider" ] || fail "the test's provider has no port"

# make <whose> <owner> <idle timeout>: its answer holds keys, so only a refusal's is kept; the name the server gives
# goes to $work/<whose>.name
make() {
  local code
  code=$(curl -s -m 600 -o "$work/$1.made" -w '%{http_code}' -X POST -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' \
    -d "{\"template\":\"starter\",\"owner\":\"$2\",\"idle_timeout\":\"$3\"}" "$P9M_API/sandboxes" || true)
  if [ "$code" = 201 ] && name_of "$(cat "$work/$1.made")" > "$work/$1.name"; then echo 201 > "$work/$1.made"
  else
    [ "$code" != 201 ] || : > "$work/$1.made"   # it holds keys: never printed
    echo " ($code)" >> "$work/$1.made"
    case "$code" in 4*) ;; *) unnamed "the $1 sandbox ($code)";; esac
  fi
}
make runs "$USER_MAIL" 2h & make sleeps admin 1m & wait
for n in runs sleeps; do [ "$(cat "$work/$n.made")" = 201 ] || fail "POST /sandboxes ($n): $(head -c 400 "$work/$n.made")"; done
RUNS=$(sed 's/^p9m-//' "$work/runs.name") SLEEPS=$(sed 's/^p9m-//' "$work/sleeps.name")
wait_app "$RUNS" 180 || fail "the app of $RUNS never answered"
pass "two sandboxes run, a user's and the admin's"

# ── The ways in ──────────────────────────────────────────────────────────────
[ -z "$(password_in "not-$P9M_PASSWORD")" ] || fail "a wrong password signs the admin in"
[[ "$(location_of "$work/headers")" == "/login?error="* ]] || fail "a wrong password is not answered with the sign-in page: '$(location_of "$work/headers")'"
admin_a=$(password_in "$P9M_PASSWORD"); admin_b=$(password_in "$P9M_PASSWORD")
[ -n "$admin_a" ] && [ -n "$admin_b" ] || fail "the admin's password does not sign in"
code=$(browser "$UI_HOST" "$admin_a" GET /me); expect 200 "$code" "GET /me with the admin's session"
[ "$(jq -r '.sub + " " + .role + " " + .via' "$work/body")" = "admin admin session" ] || fail "the admin's session is not the admin's: $(said)"
pass "the admin's password signs in, a wrong one does not"

code=$(with "$P9M_TOKEN" GET /me); expect 200 "$code" "GET /me with ADMIN_TOKEN"
[ "$(jq -r .via "$work/body")" = admin-token ] || fail "ADMIN_TOKEN is not known as itself: $(said)"
code=$(with "${P9M_TOKEN}x" GET /me); expect 401 "$code" "GET /me with a wrong ADMIN_TOKEN"
code=$(with "$P9M_TOKEN" POST /tokens -d "{\"name\":\"login-$id\",\"expires_in\":\"30d\"}"); expect 201 "$code" "POST /tokens"
personal=$(jq -r .token "$work/body"); tokens+=("$personal")
code=$(with "$P9M_TOKEN" POST /tokens -d "{\"name\":\"login-$id-one\",\"expires_in\":\"30d\",\"sandbox\":\"p9m-$SLEEPS\"}"); expect 201 "$code" "POST /tokens for one sandbox"
scoped=$(jq -r .token "$work/body"); tokens+=("$scoped")
code=$(with "$personal" GET "/sandboxes/p9m-$SLEEPS"); expect 200 "$code" "the personal token"
code=$(with "$scoped" GET "/sandboxes/p9m-$SLEEPS"); expect 200 "$code" "the scoped token on its sandbox"
code=$(with "$scoped" GET "/sandboxes/p9m-$RUNS"); [[ "$code" =~ ^40[34]$ ]] || fail "the scoped token reaches another sandbox: $code"
code=$(with "$scoped" POST /tokens -d '{"name":"more"}'); expect 403 "$code" "the scoped token making a token"
pass "ADMIN_TOKEN, a personal token, and one that reaches its own sandbox only"

code=$(with "$personal" POST /certificates -d '{"name":"phone"}'); expect 403 "$code" "a personal token making a client certificate"
code=$(browser "$UI_HOST" "$admin_a" POST /certificates -H 'Content-Type: application/json' -d "{\"name\":\"phone-$id\",\"owner\":\"$USER_MAIL\"}"); expect 201 "$code" "making a client certificate"
certificate=$(jq -r .id "$work/body")
jq -r .file "$work/body" | base64 -d > "$work/phone.p12"
p12=$(jq -r .password "$work/body")
openssl pkcs12 -in "$work/phone.p12" -passin "pass:$p12" -nodes -out "$work/phone.pem" 2>"$work/openssl" || fail "the certificate's file does not open with its password: $(cat "$work/openssl")"
[ "$(openssl pkey -in "$work/phone.pem" -pubout 2>/dev/null)" = "$(openssl x509 -in "$work/phone.pem" -noout -pubkey)" ] || fail "the key in the file is not the certificate's"
[ "$(openssl x509 -in "$work/phone.pem" -noout -serial | tr 'A-F' 'a-f')" = "serial=$certificate" ] || fail "the certificate has another number than the list: $(openssl x509 -in "$work/phone.pem" -noout -serial)"
# The CA as the login service keeps it
docker compose exec -T p9m-login node -e 'process.stdout.write(JSON.parse(require("fs").readFileSync("/app/data/login/certificates.json", "utf8")).ca.cert)' > "$work/ca.pem"
openssl verify -CAfile "$work/ca.pem" -purpose sslclient "$work/phone.pem" >/dev/null 2>"$work/openssl" || fail "openssl does not take the certificate for a client's: $(cat "$work/openssl")"
code=$(browser "$UI_HOST" "$admin_a" DELETE "/certificates/$certificate"); expect 200 "$code" "revoking the certificate"
code=$(browser "$UI_HOST" "$admin_a" GET /certificates); expect 200 "$code" "the list of certificates"
[ "$(jq -r --arg id "$certificate" '.[] | select(.id == $id) | .owner + " " + (.revoked_at != null | tostring)' "$work/body")" = "$USER_MAIL true" ] || fail "the list does not show it as the user's, revoked: $(said)"
pass "a client certificate: made for a user by the admin, opened with its password, of the server's CA, revoked"

user_a=$(user_in "$USER_MAIL") || exit 1
user_b=$(user_in "$USER_MAIL") || exit 1
[ -n "$user_a" ] && [ -n "$user_b" ] || fail "no sign-in through the provider: $(location_of "$work/headers")"
code=$(browser "$USER_HOST" "$user_a" GET /); expect 200 "$code" "the user's page"
grep -qF "$USER_MAIL" "$work/body" || fail "the user's page does not say who is signed in"
refused_in "someone@elsewhere.example" true "Your account (someone@elsewhere.example) may not sign in here"
refused_in "$USER_MAIL" false "Your e-mail address is not verified"
pass "OIDC signs a user in; an address that is not on the list, or not verified, stays out"

approve '{"desktop":true}' "$user_a"
creator=$(jq -r .token "$work/body"); [[ "$creator" == p9m_* ]] || fail "no creator token from the device sign-in"
tokens+=("$creator")
code=$(with "$creator" GET /me); expect 200 "$code" "GET /me with the creator token"
[ "$(jq -r .sub "$work/body")" = "$USER_MAIL" ] || fail "the creator token is not the user's: $(said)"
code=$(with "$creator" GET "/sandboxes/p9m-$RUNS"); [[ "$code" =~ ^40[34]$ ]] || fail "the creator token reaches a sandbox it did not make: $code"
code=$(with "$creator" GET /tokens); expect 403 "$code" "the creator token listing tokens"
pass "the device sign-in gives the desktop app its token, which reaches nothing it did not make"

approve "{\"sandbox\":\"$RUNS\"}" "$user_a"
link=$(jq -r .url "$work/body")
[[ "$link" == "http://$USER_HOST/project-dir/"* ]] || fail "no project link from the device sign-in"
get_link() { curl -s -m 60 -o "$work/link.tar" -w '%{http_code}' -H "Host: $USER_HOST" "$P9M_API/${link#"http://$USER_HOST/"}"; }
code=$(get_link); [ "$code" = 200 ] || fail "the project link: $code $(head -c 300 "$work/link.tar")"
project=$(tar -xOf "$work/link.tar" .p9m/p9m.env | sed -n 's/^P9M_TOKEN=//p' | tr -d '"\r')
[[ "$project" == p9m_* ]] || fail "no token in the project's folder"
tokens+=("$project")
code=$(with "$project" GET "/sandboxes/p9m-$RUNS"); expect 200 "$code" "the project's token"
code=$(get_link); [ "$code" = 410 ] || fail "the project link works a second time: $code"
pass "the device sign-in ties a project to the user's sandbox; its link works once (410 the second time)"

# In a folder of its own: the runner's sign-in at Docker Hub stays as it is
registry() { printf '%s' "$1" | DOCKER_CONFIG="$work/docker" docker login --username p9m --password-stdin "registry.$HOST_DOMAIN" > "$work/registry" 2>&1; }
registry "$personal" || fail "docker login with the personal token: $(tail -3 "$work/registry")"
# Refused, not only failed: a registry that is away takes nobody either
registry_refuses() { ! registry "$1" || fail "docker login takes $2"; grep -qiE 'unauthorized|denied' "$work/registry" || fail "docker login with $2 fails, but is not refused: $(tail -3 "$work/registry")"; }
registry_refuses "$creator" "the creator token"
registry_refuses "p9m_$(hex 20)" "a token that is none"
pass "docker login takes the personal token, not the creator token and not a made-up one"

mcp() { with "$1" POST /mcp -H 'Accept: application/json, text/event-stream' -d "$2"; }
code=$(mcp "$scoped" '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_sandbox","arguments":{"name":"p9m-'"$SLEEPS"'"}}}'); expect 200 "$code" "MCP with the scoped token"
grep -qF "p9m-$SLEEPS" "$work/body" || fail "MCP does not answer with the sandbox: $(said)"
if grep -q '"isError":true' "$work/body"; then fail "the MCP tool failed: $(said)"; fi
LIST='{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
code=$(mcp "$creator" "$LIST"); expect 401 "$code" "MCP with the creator token"
code=$(browser "$UI_HOST" "$admin_a" POST /mcp -H 'Content-Type: application/json' -d "$LIST"); expect 401 "$code" "MCP with a session"
pass "MCP runs a tool with a token, and takes neither a session nor the creator token"

# ── A sandbox's private key ──────────────────────────────────────────────────
# The create made it
code=$(with "$P9M_TOKEN" GET "/sandboxes/p9m-$RUNS/ssh-key"); [ "$code" = 200 ] || fail "the sandbox's generated SSH key: $code"
grep -q 'PRIVATE KEY' "$work/body" || fail "the sandbox's generated SSH key is none"
made=$(sha256sum < "$work/body")
in_executor() { docker compose exec -T p9m-executor sh -c "$1"; }
key_mode() { in_executor "stat -c %a /opt/sandboxes/*/p9m-$RUNS/ssh-key" 2>/dev/null | tr -d '[:space:]' || true; }
# As 0.25 left it
in_executor "chmod 640 /opt/sandboxes/*/p9m-$RUNS/ssh-key"
[ "$(key_mode)" = 640 ] || fail "the key's mode could not be set: $(key_mode)"
docker compose restart p9m-executor >/dev/null 2>&1 || fail "docker compose restart p9m-executor"
for _ in $(seq 1 60); do [ "$(key_mode)" = 600 ] && break; sleep 1; done
[ "$(key_mode)" = 600 ] || fail "the executor's start left the generated key at $(key_mode)"
api_up || fail "the API does not answer after the executor's restart"
if docker compose exec -T p9m sh -c "cat /opt/sandboxes/*/p9m-$RUNS/ssh-key" >/dev/null 2>&1; then fail "the web can read the key's file"; fi
[ "$(docker compose exec -T p9m id -u | tr -d '[:space:]')" = 10001 ] || fail "the web is not uid 10001"
code=$(with "$P9M_TOKEN" GET "/sandboxes/p9m-$RUNS/ssh-key"); [ "$code" = 200 ] || fail "downloading the key: $code"
[ "$(sha256sum < "$work/body")" = "$made" ] || fail "the downloaded key is not the one of before"
: > "$work/body"
pass "a generated key that was open to the web's group is closed at the executor's start; its download works"

# ── Signing out ──────────────────────────────────────────────────────────────
signed_in "$UI_HOST" "$admin_a" && signed_in "$USER_HOST" "$user_a" || fail "a session ended by itself"
code=$(browser "$UI_HOST" "$admin_a" POST /logout); expect 303 "$code" "the admin's sign-out"
code=$(browser "$USER_HOST" "$user_a" POST /logout); expect 303 "$code" "the user's sign-out"
signed_out "$UI_HOST" "$admin_a" "a copy of the admin's cookie"
code=$(browser "$UI_HOST" "$admin_a" GET /me); expect 401 "$code" "the API with a copy of the admin's cookie"
signed_out "$USER_HOST" "$user_a" "a copy of the user's cookie"
signed_in "$UI_HOST" "$admin_b" && signed_in "$USER_HOST" "$user_b" || fail "signing out one browser signed the other out"
pass "signing out ends that browser's session, a copy of its cookie too, and no other's"

code=$(browser "$UI_HOST" "$admin_b" POST /users/sign-out-all); expect 200 "$code" "signing everyone out"
signed_out "$UI_HOST" "$admin_b" "the admin's session"
signed_out "$USER_HOST" "$user_b" "the user's session"
code=$(with "$personal" GET /me); expect 200 "$code" "the personal token after everyone was signed out"
code=$(with "$project" GET "/sandboxes/p9m-$RUNS"); expect 200 "$code" "the project's token after everyone was signed out"
pass "signing everyone out ends every session, and no token"

# ── The login service is away ────────────────────────────────────────────────
# A session's proof has its time in whole seconds: one from the rest of that second makes nothing yet (services/login/core.ts)
sleep 1.1
admin_c=$(password_in "$P9M_PASSWORD")
user_c=$(user_in "$USER_MAIL") || exit 1
signed_in "$UI_HOST" "$admin_c" && signed_in "$USER_HOST" "$user_c" || fail "no new session after everyone was signed out"
code=$(with "$P9M_TOKEN" POST "/sandboxes/p9m-$SLEEPS/stop"); expect 200 "$code" "putting $SLEEPS to sleep"
wait_state "$SLEEPS" exited 60 || fail "$SLEEPS does not sleep: $(state "$SLEEPS")"
# Two project links, of which one is used while the login service is away
link_of() { approve "{\"sandbox\":\"$RUNS\"}" "$user_c"; link=$(jq -r .url "$work/body"); [[ "$link" == "http://$USER_HOST/project-dir/"* ]] || fail "no project link from the device sign-in"; }
link_of; link_away=$link
link_of; link_kept=$link
late() { curl -s -m 10 -H "Host: $RUNS-late-port5679.$HOST_DOMAIN" "$TRAEFIK_URL/" 2>/dev/null | head -c 5 || true; }
[ "$(late)" != hello ] || fail "an app answers that is not there yet: its opening would show nothing"
before=$(steady)
docker compose stop p9m-login >/dev/null 2>&1 || fail "docker compose stop p9m-login"
code=$(with "$P9M_TOKEN" GET /sandboxes); expect 503 "$code" "the API with ADMIN_TOKEN and no p9m-login"
code=$(with "$personal" GET /me); expect 503 "$code" "the API with a token and no p9m-login"
code=$(with "p9m_$(hex 20)" GET /me); expect 503 "$code" "the API with a made-up token and no p9m-login"
code=$(browser "$UI_HOST" "$admin_c" GET /me); expect 503 "$code" "the API with a session and no p9m-login"
code=$(browser "$UI_HOST" "" GET /login); expect 503 "$code" "the sign-in page with no p9m-login"
pass "without p9m-login the API and the sign-in page are a 503, for a right credential and a wrong one"
wait_app "$RUNS" 10 || fail "the running app does not answer while p9m-login is stopped: '$(app "$RUNS")'"
pass "a running app answers"
docker exec "p9m-$RUNS" docker run -d --name late -p 5679:5678 -l p9m.access=public hashicorp/http-echo -text=hello >/dev/null || fail "no new app could be started in $RUNS"
for _ in $(seq 1 60); do [ "$(late)" = hello ] && break; sleep 1; done
[ "$(late)" = hello ] || fail "a new app is not opened while p9m-login is stopped: '$(late)'"
pass "a new app opens: the round over the sandboxes' apps goes on"
link=$link_away; code=$(get_link); [ "$code" = 503 ] || fail "a project link while p9m-login is stopped: $code $(head -c 300 "$work/link.tar")"
if grep -aq 'PRIVATE KEY' "$work/link.tar"; then fail "a project link gave keys while p9m-login is stopped"; fi
pass "a project link is a 503, and gives nothing"
wait_app "$SLEEPS" 180 || fail "the sleeping app does not wake while p9m-login is stopped: $(state "$SLEEPS")"
pass "a sleeping app wakes at a visit"
wait_state "$SLEEPS" exited 300 || fail "the idle sandbox does not fall asleep while p9m-login is stopped"
pass "an idle one falls asleep"

docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d with p9m-login stopped"; }
[ "$(steady)" = "$before" ] || fail "the web or the executor was restarted: before '$before', now '$(steady)'"
for _ in $(seq 1 30); do code=$(with "$personal" GET /me); [ "$code" = 200 ] && break; sleep 1; done
expect 200 "$code" "the same token once p9m-login is back"
code=$(browser "$UI_HOST" "$admin_c" GET /me); expect 200 "$code" "the same session once p9m-login is back"
signed_in "$USER_HOST" "$user_c" || fail "the user's session is over once p9m-login is back"
signed_out "$UI_HOST" "$admin_b" "a session that ended before p9m-login's restart"
# A link is good for 5 minutes, and what stands behind it is the login service's memory: a new one after its restart
link=$link_kept; code=$(get_link); [ "$code" = 410 ] || fail "a project link of before p9m-login's restart: $code"
link_of; code=$(get_link); [ "$code" = 200 ] || fail "a new project link once p9m-login is back: $code $(head -c 300 "$work/link.tar")"
tar -xOf "$work/link.tar" .p9m/docker/key.pem | grep -q 'PRIVATE KEY' || fail "the project link has no Docker key"
project=$(tar -xOf "$work/link.tar" .p9m/p9m.env | sed -n 's/^P9M_TOKEN=//p' | tr -d '"\r'); tokens+=("$project")
pass "a project link works again once p9m-login is back"
# The executor takes a proof made with the new key
code=$(with "$personal" POST "/sandboxes/p9m-$SLEEPS/start"); expect 200 "$code" "waking a sandbox with the token once p9m-login is back"
pass "p9m-login is back: the same token and sessions work, with the same web and executor"

code=$(with "$personal" DELETE /tokens/self); [[ "$code" == 2* ]] || fail "revoking the token: $code $(said)"
code=$(with "$personal" GET /me); expect 401 "$code" "a revoked token"
pass "a revoked token is refused at once"

echo ""
echo -e "${GREEN}Every way in: passed${RESET}"
