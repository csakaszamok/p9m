#!/usr/bin/env bash
# Integration test: one sandbox's apps cannot reach another sandbox's apps.
# Creates sandbox A (no inner stack) and B (starter stack), then from a throwaway
# container inside A tries to reach a port B publishes on 127.0.0.1 only, B's
# inner containers, Sablier, B's frps and socat (where B's published ports, SSH
# and Docker are) and B's sandbox container by name — all must fail, while B's
# tunnel keeps working. Since 0.12.23 a sandbox is on its own network only.
# Behind its egress gateway (block mode, a new sandbox's), every TCP connection of A's is taken by the gateway's Envoy,
# which completes the handshake and decides at the first bytes: a handshake proves nothing there, so A sends something
# and no byte may come back. Then A is taken off its gateway (No gateway, as the admin) and the handshake itself must
# fail: the isolation of the networks, without the firewall.
#
# Usage: bash tests/isolation.sh   (stack running; from the checkout, whose .env has SESSION_SECRET: the admin's
#        browser session for No gateway is signed with it, as tests/claude-code-container.sh does)
#
# Env vars (all optional):
#   P9M_API    - default http://localhost:8081
#   P9M_TOKEN  - default abc123
#   HOST_DOMAIN    - default lvh.me
#   TRAEFIK_URL    - default http://localhost (https://localhost with HTTPS on; its certificate is not checked)

set -euo pipefail
# sbx: a command in a sandbox, also in one that is a VM (qemu)
. "$(dirname "$0")/sandbox-exec.sh"
export MSYS_NO_PATHCONV=1

P9M_API="${P9M_API:-http://localhost:8081}"
P9M_TOKEN="${P9M_TOKEN:-abc123}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

# The two sandboxes, as their creates' answers name them
FA="" FB=""

cleanup() {
  echo ""
  info "Cleanup: archiving $FA $FB"
  for n in $FA $FB; do
    curl -sf -m 600 -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$n" >/dev/null 2>&1 || true
  done
}
trap cleanup EXIT

echo ""
echo "=== Sandbox isolation integration test ==="
info "[1/3] Creating A (no inner stack) and B (with inner stack)..."
CREATED=$(curl -sf -X POST -H "Content-Type: application/json" -H "Authorization: Bearer $P9M_TOKEN" -d '{"create_inner_stack":false}' \
  "$P9M_API/sandboxes") || { unnamed "create of A"; fail "create A failed"; }
FA=$(name_of "$CREATED") || { unnamed "create of A"; fail "create A: no name in the answer"; }
# The starter's app (http-echo on 5678; a create takes no compose text any more). The checks open it without signing
# in: run the stack with APPS_ACCESS_DEFAULT=public (an app's default level is owner since 0.12.12)
CREATED=$(curl -sf -X POST -H "Content-Type: application/json" -H "Authorization: Bearer $P9M_TOKEN" -d '{"template":"starter"}' \
  "$P9M_API/sandboxes") || { unnamed "create of B"; fail "create B failed"; }
FB=$(name_of "$CREATED") || { unnamed "create of B"; fail "create B: no name in the answer"; }
ECHO_HOST="${FB#p9m-}-inner-http-echo-port5678.$HOST_DOMAIN"
for i in $(seq 1 40); do
  [ "$(curl -sk -m 5 -H "Host: $ECHO_HOST" "$TRAEFIK_URL/" | head -c 5)" = "hello" ] && break; sleep 3
done
[ "$(curl -sk -m 5 -H "Host: $ECHO_HOST" "$TRAEFIK_URL/" | head -c 5)" = "hello" ] || fail "B's tunnel never served"
pass "Both created; B's app serves through its tunnel"

info "[2/3] Collecting B's addresses..."
# B's container is on no network A could share; its ports are on its frps (traefik-net), its web relay on its socat
[ -z "$(docker inspect -f '{{with index .NetworkSettings.Networks "traefik-net"}}{{.IPAddress}}{{end}}' "$FB")" ] || fail "$FB is on traefik-net"
B_FRPS_IP=$(docker inspect -f '{{(index .NetworkSettings.Networks "traefik-net").IPAddress}}' "$FB-frps")
B_SOCAT_IP=$(docker inspect -f '{{(index .NetworkSettings.Networks "traefik-net").IPAddress}}' "$FB-socat")
B_ECHO_IP=$(sbx "$FB" docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' http-echo)
SABLIER_IP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' $(docker compose ps -q sablier))
echo "  B frps: $B_FRPS_IP   B socat: $B_SOCAT_IP   B http-echo (inside B): $B_ECHO_IP   Sablier: $SABLIER_IP"

info "[3/3] Probing B and Sablier from an app inside $FA..."
# A port published on 127.0.0.1 only is the sandbox's own
sbx "$FB" docker run -d --name iso-private -p 127.0.0.1:5681:5678 hashicorp/http-echo -text=private >/dev/null
TARGETS="$(for p in 5678 5681 22 2376 65075 65080; do echo "frps-$p $B_FRPS_IP $p"; done)
$(for p in 8080 7500 5000; do echo "socat-$p $B_SOCAT_IP $p"; done)
by-name $FB 5678
inner-private-ip $B_ECHO_IP 5678
sablier $SABLIER_IP 10000
sablier-by-name sablier 10000"
# probe HOW: from a throwaway container in A, LEAK:<what> for each target reached. HOW=handshake: a TCP handshake
# completes. HOW=bytes: something sent (an HTTP request; for a server that speaks first, SSH, it is its greeting that
# would come back), and any byte back is a leak. Its control: a server of its own on loopback (never the gateway's)
# echoes what it gets, and that byte back is seen. The input is held open 3 s: busybox nc stops reading at its end, and
# a server that answers after it would not be heard
probe() {
  local how=$1
  sbx "$FA" docker run --rm ghcr.io/csakaszamok/alpine:3.22 sh -c "
    sleep 2
    if [ $how = bytes ]; then
      nc -lk -p 9999 -e cat & sleep 1
      [ \"\$( (printf 'x\\r\\n'; sleep 3) | nc -w3 127.0.0.1 9999 | head -c1 | wc -c)\" -eq 1 ] && echo CONTROL:seen
    fi
    echo '$TARGETS' | while read -r what host port; do
      if [ $how = bytes ]; then
        [ \"\$( (printf 'GET / HTTP/1.0\\r\\nHost: x\\r\\n\\r\\n'; sleep 3) | nc -w3 \$host \$port 2>/dev/null | head -c1 | wc -c)\" -eq 0 ] || echo LEAK:\$what
      else
        nc -z -w3 \$host \$port 2>/dev/null && echo LEAK:\$what
      fi
    done
    echo probed
  " 2>&1
}
probed() { echo "$1" | grep -q probed || fail "probe container did not run: $1"; }
leaks() { echo "$1" | grep LEAK | tr '\n' ' ' || true; } # the LEAK lines of a probe's output, on one line

if docker inspect "$FA-egress" >/dev/null 2>&1; then
  OUT=$(probe bytes); probed "$OUT"
  echo "$OUT" | grep -q CONTROL:seen || fail "the probe does not see a byte back from its own server, so it proves nothing: $OUT"
  LEAKS=$(leaks "$OUT")
  [ -z "$LEAKS" ] || fail "answered from $FA, behind its gateway: $LEAKS"
  pass "Behind its gateway (block mode): nothing of B, nor Sablier, answers $FA; the gateway refused every connection at its first bytes"

  # No gateway, as the admin, from a browser session (no token may): the networks alone must keep B out of reach
  SESSION_SECRET=$(sed -n 's/^SESSION_SECRET=//p' "$(dirname "$0")/../.env" 2>/dev/null | tail -1)
  [ -n "$SESSION_SECRET" ] || fail "no SESSION_SECRET in .env: the admin's session for No gateway is signed with it"
  b64url() { base64 -w0 | tr '+/' '-_' | tr -d '='; }
  now=$(date +%s)
  data=$(printf '{"sub":"admin","role":"admin","exp":%d,"seen":%d}' $((now + 3600)) "$now" | b64url)
  sig=$(printf '%s' "$data" | openssl dgst -sha256 -hmac "$SESSION_SECRET" -binary | b64url)
  code=$(curl -s -m 600 -o /dev/null -w '%{http_code}' -X PATCH -H "Cookie: p9m_session=$data.$sig; __Host-p9m_session=$data.$sig" -H "Origin: $P9M_API" \
    -H 'Content-Type: application/json' -d '{"gateway":false}' "$P9M_API/sandboxes/$FA/egress") || code=000
  [ "$code" = 200 ] || fail "No gateway for $FA: answered $code"
  for _ in $(seq 1 60); do docker inspect "$FA-egress" >/dev/null 2>&1 || break; sleep 2; done
  ! docker inspect "$FA-egress" >/dev/null 2>&1 || fail "$FA still has its gateway after No gateway"
  for _ in $(seq 1 60); do sbx "$FA" docker info >/dev/null 2>&1 && break; sleep 2; done
  pass "$FA taken off its gateway (No gateway)"
else
  echo "  note: $FA has no gateway here (the firewall is off): only the handshake is probed"
fi
OUT=$(probe handshake); probed "$OUT"
LEAKS=$(leaks "$OUT")
[ -z "$LEAKS" ] || fail "reachable from $FA, with no gateway: $LEAKS"
pass "Without a gateway, not even a handshake: nothing of B is reachable from $FA (its published ports, SSH, Docker, frps, socat, inner containers); nor Sablier"

[ "$(curl -sk -m 5 -H "Host: $ECHO_HOST" "$TRAEFIK_URL/" | head -c 5)" = "hello" ] || fail "B's tunnel stopped working"
pass "B's tunnel still serves"

echo ""
echo "=== All checks passed ==="
