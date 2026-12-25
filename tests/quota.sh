#!/usr/bin/env bash
# Integration test: per-user sandbox quota. Run the stack like tests/self-service.sh
# (mock OIDC env) plus SANDBOX_QUOTA=1:
#   SANDBOX_QUOTA=1 ADMIN_TOKEN=abc123 OIDC_ALLOW_ANYONE=true OIDC_ISSUER=http://host.docker.internal:8090/default OIDC_CLIENT_ID=p9m #   OIDC_CLIENT_SECRET=secret ADMIN_PASSWORD=pw SESSION_SECRET=e2e PUBLIC_URL=http://localhost:8081 #   docker compose up -d p9m
# Usage: bash tests/quota.sh   (from the repo root)
set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"   # name_of, unnamed

API="${P9M_API:-http://localhost:8081}"
ADMIN_TOKEN="${P9M_TOKEN:-abc123}"
MOCK_PORT="${MOCK_OIDC_PORT:-8090}"
TMP="$(mktemp -d)"
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

# shared helpers: sign_in <email> → cookie jar path; as_user <jar> <curl args…>
eval "$(sed -n '/^sign_in() {/,/^}/p' tests/self-service.sh)"
eval "$(sed -n '/^as_user() {/p' tests/self-service.sh)"

# The sandboxes this run made, by the names the server gave them
MINE=()
cleanup() {
  for n in "${MINE[@]:-}"; do [ -z "$n" ] || curl -s -m 600 -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" "$API/sandboxes/$n" >/dev/null 2>&1 || true; done
  docker rm -f p9m-mock-oidc >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

info "[1/4] Mock OIDC provider + a regular user"
docker rm -f p9m-mock-oidc >/dev/null 2>&1 || true
docker run -d --name p9m-mock-oidc -p "$MOCK_PORT:8080" -e JSON_CONFIG='{"interactiveLogin":true}' ghcr.io/navikt/mock-oauth2-server:2.1.10 >/dev/null
for i in $(seq 1 30); do curl -sf "http://localhost:$MOCK_PORT/default/.well-known/openid-configuration" >/dev/null && break; sleep 1; done
U=$(sign_in quota-user@example.com)
pass "signed in"

# create: the status; the answer in $TMP/body
create() { as_user "$U" -o "$TMP/body" -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{"create_inner_stack":false}' "$API/sandboxes" || true; }
# made: FULL is the name in the last answer, noted for the cleanup
made() { FULL=$(name_of "$(cat "$TMP/body")") || { unnamed "create"; fail "no name in the answer: $(cat "$TMP/body")"; }; MINE+=("$FULL"); }

info "[2/4] First sandbox fits the quota of 1"
CODE=$(create); [ "$CODE" = 201 ] || fail "first create was not 201: $CODE"
made; A=$FULL
as_user "$U" "$API/me" | grep -q '"quota":1,"sandbox_count":1' || fail "/me: $(as_user "$U" "$API/me")"
pass "created $A; /me shows 1 of 1"

info "[3/4] Second sandbox is refused"
CODE=$(create); BODY="$(cat "$TMP/body") $CODE"
[ "$CODE" != 201 ] || made   # it must not be, but then it is removed
case "$BODY" in *"1 running sandbox allowed: put one to sleep first"*" 409") pass "409 limit reached";; *) fail "expected 409 limit, got: $BODY";; esac

info "[4/4] After deleting one, creating works again"
as_user "$U" -X DELETE "$API/sandboxes/$A" >/dev/null
CODE=$(create); [ "$CODE" = 201 ] || fail "create after delete was not 201: $CODE"
made
pass "created $FULL after archiving $A"

echo ""; echo "=== All checks passed ==="
