#!/usr/bin/env bash
# Integration test: scripts/clone-sandbox.mjs copies a sandbox to a new one under another name. The copy has the
# app's data, its volumes' attributes and its own address; the source goes on running; another user's sandbox is not
# copied without its owner's permission. Its outgoing rules come without what an admin gave (services/egress/state.ts
# forCopy): no admin entry, private addresses not open, behind its gateway.
#
# Usage: bash tests/clone-sandbox.sh   (from the root of the checkout the stack runs from)
#
# Env vars (all optional): P9M_API (http://localhost:8081), P9M_TOKEN (abc123), HOST_DOMAIN (lvh.me),
# TRAEFIK_URL (http://localhost)

set -euo pipefail
# sbx: a command in a sandbox, also in one that is a VM (qemu)
. "$(dirname "$0")/sandbox-exec.sh"
P9M_API="${P9M_API:-http://localhost:8081}"
P9M_TOKEN="${P9M_TOKEN:-abc123}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

MARKER="copied-$RANDOM"
A="Authorization: Bearer $P9M_TOKEN"
clone() { docker compose exec -T p9m-executor node /app/scripts/clone-sandbox.mjs "$@"; }
# create BODY: makes a sandbox; prints the name the server gave it
create() {
  local answer
  answer=$(curl -sf -X POST -H "Content-Type: application/json" -H "$A" -d "$1" "$P9M_API/sandboxes") && name_of "$answer" || { unnamed "create"; return 1; }
}
# made_by OUTPUT: the sandbox an unpack says it made; empty when it made none
made_by() { echo "$1" | sed -n 's/^Made \([^.]*\)\. .*/\1/p' | head -1; }
status() { curl -sf -H "$A" "$P9M_API/sandboxes/$1" | grep -o '"status":"[^"]*"' | head -1 | cut -d'"' -f4; }
del() { [ -n "${1:-}" ] && curl -sf -X DELETE -H "$A" "$P9M_API/sandboxes/$1" >/dev/null 2>&1 || true; }
fetch() { curl -s -m 10 -H "Host: $1" "$TRAEFIK_URL/" 2>/dev/null || true; }
wait_docker() { for _ in $(seq 1 40); do sbx "$1" docker info >/dev/null 2>&1 && return; sleep 3; done; fail "$1: its Docker did not start"; }
wait_app() { for _ in $(seq 1 40); do [ "$(fetch "$1")" = "$2" ] && return 0; sleep 3; done; return 1; }

SRC=""; DST=""; OTHER=""; COPY=""
cleanup() {
  info "Cleanup"
  # Side by side: each is archived first
  del "$SRC" & del "$OTHER" & del "$DST" & wait
  [ -n "$COPY" ] && docker compose exec -T p9m-executor rm -rf "/app/data/executor/copies/$COPY" || true
}
trap cleanup EXIT

info "A sandbox with an app, a volume and an image whose later layer replaces a folder..."
SRC=$(create '{"create_inner_stack":false}') || fail "create"
SRC_RAW=${SRC#p9m-}
wait_docker "$SRC"
sbx "$SRC" docker volume create appdata >/dev/null
sbx "$SRC" docker run --rm -v appdata:/d ghcr.io/csakaszamok/alpine:3.22 sh -c "echo $MARKER > /d/index.html" >/dev/null 2>&1
printf 'FROM alpine\nRUN mkdir /o && touch /o/old\nRUN rm -rf /o && mkdir /o && touch /o/new\n' | sbx -i "$SRC" docker build -q -t layered - >/dev/null 2>&1 || fail "build"
sbx "$SRC" docker run -d --restart unless-stopped --name web -l p9m.access=public -p 8080:8080 -v appdata:/www ghcr.io/csakaszamok/python:3-alpine python3 -m http.server 8080 -d /www >/dev/null 2>&1
sbx "$SRC" docker volume create claude_secrets >/dev/null
sbx "$SRC" docker run --rm -v claude_secrets:/d ghcr.io/csakaszamok/alpine:3.22 sh -c 'echo secret > /d/key' >/dev/null 2>&1
sbx "$SRC" sh -c "echo $MARKER > /root/marker"
docker run --rm --cap-add SYS_ADMIN -v "${SRC}_sandbox_srv:/d" ghcr.io/csakaszamok/alpine:3.22 sh -c 'apk add -q attr >/dev/null 2>&1; mkdir /d/opaque; setfattr -n trusted.overlay.opaque -v y /d/opaque' || fail "setfattr"
# A real device node, an overlay whiteout (0:0) and a setuid file: only the device must not come back
docker run --rm -v "${SRC}_sandbox_srv:/d" ghcr.io/csakaszamok/alpine:3.22 sh -c 'mknod /d/blk b 8 0 && mknod /d/wh c 0 0 && cp /bin/busybox /d/suid && chmod 4755 /d/suid' || fail "mknod"
wait_app "$SRC_RAW-web-port8080.$HOST_DOMAIN" "$MARKER" || fail "the source's app never answered"
# Its outgoing rules: an owner's entry and an admin's, private addresses open (written with Purgatorium's own code)
docker compose exec -T p9m-executor node_modules/.bin/tsx -e "(async () => {
  const s = await import('./services/executor/egressFiles'), at = new Date().toISOString()
  s.writeState('$SRC', { mode: 'monitor', privateOpen: true, baseList: false, gateway: true, entries: [
    { host: 'example.org', by: 'tests/clone-sandbox.sh', role: 'user', at }, { host: '10.0.0.5', port: 5432, by: 'admin', role: 'admin', at }] })
})().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1) })" || fail "the source's outgoing rules"
pass "Source ready"

info "Copying someone else's sandbox..."
OTHER=$(create '{"create_inner_stack":false,"owner":"alice@example.com"}') || fail "create for another owner"
set +e; OUT=$(clone pack "$OTHER" 2>&1); CODE=$?; set -e
[ "$CODE" = 3 ] && echo "$OUT" | grep -q "/sandboxes/$OTHER/copy-consent" && pass "Refused without the owner's permission, with the link" || fail "got $CODE: $OUT"
set +e; OUT=$(clone pack "$OTHER" --no-consent 2>&1); CODE=$?; set -e
[ "$CODE" != 0 ] && echo "$OUT" | grep -q reason && pass "--no-consent needs a reason" || fail "got $CODE: $OUT"

info "Packing..."
OUT=$(clone pack "$SRC" 2>&1) || fail "pack: $OUT"
COPY=$(echo "$OUT" | sed -n 's/^Copy made: //p'); [ -n "$COPY" ] || fail "no copy's name in: $OUT"
pass "Packed: $COPY"
[ "$(status "$SRC")" = running ] && pass "The source runs again" || fail "source: $(status "$SRC")"
wait_app "$SRC_RAW-web-port8080.$HOST_DOMAIN" "$MARKER" && pass "The source's app answers again" || fail "the source's app is gone"

info "A damaged copy..."
docker compose exec -T p9m-executor sh -c "cd /app/data/executor/copies/$COPY && cp sandbox_srv.tar.gz /tmp/keep && echo x >> sandbox_srv.tar.gz"
set +e; OUT=$(clone unpack "$COPY" 2>&1); CODE=$?; set -e
DST=$(made_by "$OUT")   # nothing, unless it wrongly made one: then the cleanup removes it
docker compose exec -T p9m-executor sh -c "cd /app/data/executor/copies/$COPY && mv /tmp/keep sandbox_srv.tar.gz"
[ "$CODE" != 0 ] && [ -z "$DST" ] && echo "$OUT" | grep -q damaged && pass "A damaged copy is refused" || fail "got $CODE: $OUT"

info "Unpacking as a new sandbox, which the server names..."
set +e; OUT=$(clone unpack "$COPY" 2>&1); CODE=$?; set -e
DST=$(made_by "$OUT")   # also of one that failed half way, for the cleanup
[ "$CODE" = 0 ] || fail "unpack: $OUT"
[ -n "$DST" ] && [ "$DST" != "$SRC" ] || { unnamed "unpack"; fail "no name in: $OUT"; }
DST_RAW=${DST#p9m-}
[ "$(status "$DST")" != running ] && pass "The copy is left stopped" || fail "the copy runs"
NODES=$(docker run --rm -v "${DST}_sandbox_srv:/d" ghcr.io/csakaszamok/alpine:3.22 sh -c 'test -e /d/blk && echo blk; test -c /d/wh && echo wh; stat -c %a /d/suid' | tr '\n' ' ')
[ "$NODES" = "wh 4755 " ] && pass "The block device was dropped; the whiteout and the setuid file's mode came" || fail "srv after unpack: $NODES"
RULES=$(docker compose exec -T p9m-executor sh -c "cat \$(ls -d /opt/sandboxes/*/$DST)/egress.json" | jq -c '{mode, privateOpen, baseList, gateway, hosts: [.entries[].host]}')
[ "$RULES" = '{"mode":"monitor","privateOpen":null,"baseList":false,"gateway":true,"hosts":["example.org"]}' ] \
  && pass "Its outgoing rules came without the admin's entry and private open" || fail "the copy's egress.json: $RULES"
# No name can be given, so none that exists can be unpacked over
set +e; OUT=$(clone unpack "$COPY" "$DST_RAW" 2>&1); CODE=$?; set -e
EXTRA=$(made_by "$OUT"); [ -z "$EXTRA" ] || del "$EXTRA"
[ "$CODE" = 2 ] && [ -z "$EXTRA" ] && pass "An unpack with a name is refused (exit 2), and nothing is made" || fail "unpack with a name: exit $CODE: $OUT"

curl -sf -X POST -H "$A" "$P9M_API/sandboxes/$DST/start" >/dev/null || fail "start"
wait_docker "$DST"
[ "$(docker inspect -f '{{.State.Status}}' "$DST-egress" 2>&1)" = running ] && pass "The copy runs behind its own gateway" || fail "the copy's gateway: $(docker inspect -f '{{.State.Status}}' "$DST-egress" 2>&1)"
wait_app "$DST_RAW-web-port8080.$HOST_DOMAIN" "$MARKER" && pass "The app answers at the copy's own address, with its data" || fail "the copy's app never answered: $(fetch "$DST_RAW-web-port8080.$HOST_DOMAIN" | head -c 200)"
[ "$(sbx "$DST" cat /root/marker)" = "$MARKER" ] && pass "The sandbox's files came too" || fail "/root/marker"
LS=$(sbx "$DST" docker run --rm layered ls /o); [ "$LS" = new ] && pass "An image built in layers still runs" || fail "/o holds: $LS"
# What an overlay layer's "opaque directory" mark is: a plain tar loses it, and an image's deleted files can come back
XATTR=$(docker run --rm --cap-add SYS_ADMIN -v "${DST}_sandbox_srv:/d" ghcr.io/csakaszamok/alpine:3.22 sh -c 'apk add -q attr >/dev/null 2>&1; getfattr --only-values -n trusted.overlay.opaque /d/opaque 2>/dev/null')
[ "$XATTR" = y ] && pass "trusted.* attributes came too" || fail "trusted.overlay.opaque: '$XATTR'"
sbx "$DST" sh -c 'test ! -e /var/lib/docker/volumes/claude_secrets/_data/key' && pass "The teleported secrets did not come" || fail "claude_secrets was copied"
sbx "$DST" cat /etc/instance/name | grep -qx "$DST_RAW" && pass "The copy has its own identity" || fail "instance name: $(sbx "$DST" cat /etc/instance/name)"

# A VM sandbox, where sysbox-vm can run: the copy is a machine of its own to systemd and D-Bus, the source stays the one it was
if curl -sf -H "$A" "$P9M_API/runtimes" | jq -e '.[] | select(.name == "sysbox-vm" and .missing == null)' >/dev/null; then
  info "A VM sandbox..."
  del "$DST"; DST=""; del "$SRC"; SRC=""
  docker compose exec -T p9m-executor rm -rf "/app/data/executor/copies/$COPY"; COPY=""
  vm_up() { for _ in $(seq 1 60); do [[ "$(sbx "$1" systemctl is-system-running 2>/dev/null || true)" =~ ^(running|degraded)$ ]] && return; sleep 3; done; fail "$1: its systemd did not start"; }
  SRC=$(create '{"runtime":"sysbox-vm","template":"empty"}') || fail "create a VM"
  vm_up "$SRC"
  sbx "$SRC" sh -c "echo $MARKER > /etc/p9m-test"
  ID_SRC=$(sbx "$SRC" cat /etc/machine-id); [[ "$ID_SRC" =~ ^[0-9a-f]{32}$ ]] || fail "the VM's machine-id: '$ID_SRC'"
  OUT=$(clone pack "$SRC" 2>&1) || fail "pack a VM: $OUT"
  COPY=$(echo "$OUT" | sed -n 's/^Copy made: //p'); [ -n "$COPY" ] || fail "no copy's name in: $OUT"
  set +e; OUT=$(clone unpack "$COPY" 2>&1); CODE=$?; set -e
  DST=$(made_by "$OUT")
  [ "$CODE" = 0 ] || fail "unpack a VM: $OUT"
  [ -n "$DST" ] || { unnamed "unpack a VM"; fail "no name in: $OUT"; }
  curl -sf -X POST -H "$A" "$P9M_API/sandboxes/$DST/start" >/dev/null || fail "start the VM's copy"
  vm_up "$DST"; vm_up "$SRC"
  [ "$(sbx "$DST" cat /etc/p9m-test)" = "$MARKER" ] && pass "A VM's /etc came with the copy" || fail "/etc/p9m-test in the VM's copy"
  ID_DST=$(sbx "$DST" cat /etc/machine-id)
  [[ "$ID_DST" =~ ^[0-9a-f]{32}$ ]] && [ "$ID_DST" != "$ID_SRC" ] && [ "$(sbx "$DST" cat /var/lib/dbus/machine-id)" = "$ID_DST" ] \
    && pass "...with a machine-id of its own, D-Bus's too" || fail "the machine-id of the VM's copy: '$ID_DST', D-Bus '$(sbx "$DST" cat /var/lib/dbus/machine-id 2>&1)', the source's $ID_SRC"
  [ "$(sbx "$SRC" cat /etc/machine-id)" = "$ID_SRC" ] && pass "...and the source keeps its own" || fail "the source's machine-id changed"
else
  info "NOT CHECKED here: the copy of a VM sandbox (sysbox-vm cannot run on this host)"
fi

echo ""
echo "=== All checks passed ==="
