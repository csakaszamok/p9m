#!/usr/bin/env bash
# Integration test: DELETE archives a sandbox instead of destroying it.
# Writes a marker into the sandbox's Docker data volume, deletes the sandbox,
# then checks the archive holds the marker, the manifest and the config, and
# that the live sandbox (volume, directory, route) is gone. Then it is put back with the commands of docs/archive.md,
# taken out of the document: Purgatorium lists it, its marker is there, its app answers, it stops and starts, and
# Sablier puts it to sleep. Where the default runtime is sysbox, a sysbox-vm sandbox is put back too.
#
# Usage: bash tests/archive.sh   (from the repo root, stack running)
#
# Env vars (all optional):
#   P9M_API    - default http://localhost:8081
#   P9M_TOKEN  - default abc123
#   HOST_DOMAIN    - default lvh.me
#   TRAEFIK_URL    - default http://localhost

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

api() { curl -sf -m 300 -H "Authorization: Bearer $P9M_TOKEN" "$@"; }
# wait_for SECONDS WHAT CMD...: CMD succeeds within SECONDS, or the test fails
wait_for() { local secs=$1 what=$2; local end=$((SECONDS + secs)); shift 2; until "$@"; do [ "$SECONDS" -lt "$end" ] || fail "$what: not within ${secs}s"; sleep 3; done; }
status_is() { [ "$(api "$P9M_API/sandboxes/$1" | jq -r .status)" = "$2" ]; }
hello() { [ "$(curl -s -m 5 -H "Host: $ECHO_HOST" "$TRAEFIK_URL/" | head -c 5)" = hello ]; }
# is-system-running exits 1 for degraded: its answer counts
booted() { local s; s=$(sbx "$1" systemctl is-system-running 2>/dev/null) || true; [[ $s =~ ^(running|degraded)$ ]]; }

# restore ARCHIVE FULL_NAME: the commands of docs/archive.md as they are there, with this archive's names in them
restore() {
  local owner archive block
  owner=$(basename "$(dirname "$1")") archive=$(basename "$1")
  block=$(tr -d '\r' < "$(dirname "$0")/../docs/archive.md" | sed -n '/^A=opt\/archive\//,/^```$/p' | sed '$d' \
    | sed -e "s#p9m-alice-2026-09-26T21-47-01-401Z#$archive#g" -e "s#p9m-alice#$2#g" -e "s#alice@example\.com#$owner#g")
  [ "$(head -1 <<<"$block")" = "A=$1" ] && grep -q "$2/docker-compose.yml up -d" <<<"$block" && ! grep -q alice <<<"$block" \
    || fail "the commands could not be taken out of docs/archive.md: $block"
  # From a file, not from stdin, which docker compose exec would read
  echo "$block" > "$TMP/restore.sh"
  bash -e "$TMP/restore.sh" </dev/null || fail "the commands of docs/archive.md failed for $2"
}

# stop_start FULL_NAME: by Purgatorium
stop_start() {
  api -X POST "$P9M_API/sandboxes/$1/stop" >/dev/null || fail "stop of the restored $1"
  wait_for 240 "the restored $1 stopped" status_is "$1" exited
  api -X POST "$P9M_API/sandboxes/$1/start" >/dev/null || fail "start of the restored $1"
  wait_for 60 "the restored $1 runs again" status_is "$1" running
}

# Every container that sleeps with the sandbox stopped, with nobody asking for it: Sablier did it
all_exited() { local c; for c in "$1" "$1-frps" "$1-socat"; do [ "$(docker inspect -f '{{.State.Status}}' "$c")" = exited ] || return 1; done; }

command -v jq >/dev/null || fail "jq is needed"
TMP=$(mktemp -d)
FULL_NAME= VM_NAME= VM_ARCHIVE=
cleanup() {
  set +e
  local n
  for n in $FULL_NAME $VM_NAME; do api -X DELETE "$P9M_API/sandboxes/$n" >/dev/null 2>&1; done
  # Its whole system folders are in it: hundreds of MB
  [ -z "$VM_NAME" ] || rm -rf opt/archive/*/"$VM_NAME"-20*
  rm -rf "$TMP"
}
trap cleanup EXIT

NAME="ar$(printf '%x' $((RANDOM * RANDOM)) | tail -c 6)"
ECHO_HOST="$NAME-inner-http-echo-port5678.$HOST_DOMAIN"
MARKER="archive-test-$RANDOM"

echo ""
echo "=== Archive-on-delete integration test ==="
info "Sandbox name : $NAME"

# ── 1. Create and wait until it serves ────────────────────────────────────────
info "[1/5] Creating sandbox..."
RESPONSE=$(curl -sf -X POST -H "Content-Type: application/json" -H "Authorization: Bearer $P9M_TOKEN" \
  -d "{\"name\":\"$NAME\",\"template\":\"starter\",\"idle_timeout\":\"1m\"}" "$P9M_API/sandboxes") || fail "POST /sandboxes failed"
FULL_NAME=$(echo "$RESPONSE" | grep -o '"name":"[^"]*"' | head -1 | cut -d'"' -f4)
[ -n "$FULL_NAME" ] || fail "Could not parse sandbox name"
for i in $(seq 1 40); do
  [ "$(curl -s -m 5 -H "Host: $ECHO_HOST" "$TRAEFIK_URL/" | head -c 5)" = "hello" ] && break; sleep 3
done
pass "Created and serving: $FULL_NAME"

# ── 2. Put a marker into the sandbox's Docker data volume ─────────────────────
info "[2/5] Writing marker into /var/lib/docker (docker_data volume)..."
sbx "$FULL_NAME" sh -c "echo $MARKER > /var/lib/docker/p9m-marker"
# A VM's (qemu) inner Docker data is an ext4 image file in the volume: the marker is inside it
VM=; is_vm "$FULL_NAME" && VM=1
WHERE=; [ -n "$VM" ] && WHERE=" (in the VM's inner Docker disk image)"
pass "Marker written: $MARKER$WHERE"
# What root in a sandbox could plant in its directory (under Kata it is host root there): not archived
SBDIR=$(ls -d opt/sandboxes/*/"$FULL_NAME")
mkfifo "$SBDIR/ssh-host-keys/p9m-fifo"
cp /bin/true "$SBDIR/ssh-host-keys/p9m-suid" && chmod 4755 "$SBDIR/ssh-host-keys/p9m-suid"
pass "Planted a FIFO and a setuid file in ssh-host-keys"

# ── 3. Delete → archive ───────────────────────────────────────────────────────
info "[3/5] DELETE /sandboxes/$FULL_NAME..."
DEL=$(curl -sf -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL_NAME") \
  || fail "DELETE failed"
ARCHIVE=$(echo "$DEL" | grep -o '"archive":"[^"]*"' | cut -d'"' -f4)
[ -n "$ARCHIVE" ] || fail "No archive path in response: $DEL"
LOCAL="opt/archive/${ARCHIVE#/opt/archive/}"   # opt/archive/<owner>/<name>-<date>
pass "Archived to $ARCHIVE"

# ── 4. Verify archive contents and that the live sandbox is gone ──────────────
info "[4/5] Checking archive and cleanup..."
[ -f "$LOCAL/manifest.json" ] || fail "manifest.json missing in $LOCAL"
grep -q "\"name\": \"$FULL_NAME\"" "$LOCAL/manifest.json" || fail "manifest does not name $FULL_NAME"
[ -f "$LOCAL/config/docker-compose.yml" ] || fail "config/docker-compose.yml missing"
[ -d "$LOCAL/config/certs" ] || fail "config/certs missing"
TAR="$LOCAL/volumes/${FULL_NAME}_docker_data.tar.gz"
[ -f "$TAR" ] || fail "volume archive missing: $TAR"
if [ -n "$VM" ]; then
  # The image is as large as the disk limit, nearly all of it holes (zeros): read without them, the marker is in it
  [ "$(tar xzOf "$TAR" ./p9m-docker.img | tr -d '\000' | grep -ac "$MARKER")" -ge 1 ] || fail "marker not found in the disk image in the volume archive"
else
  [ "$(tar xzOf "$TAR" ./p9m-marker)" = "$MARKER" ] || fail "marker not found in volume archive"
fi
pass "Archive has manifest, config, certs and the volume with the marker ($(du -h "$TAR" | cut -f1))"
# The host keys go (a sandbox put back by hand is the same machine to its SSH clients), but nothing planted beside them
KEYS="$LOCAL/config/ssh-host-keys"
[ -s "$KEYS/ssh_host_ed25519_key" ] && [ -s "$KEYS/ssh_host_ed25519_key.pub" ] || fail "the SSH host keys were not archived"
[ "$(stat -c %a "$KEYS/ssh_host_ed25519_key")" = 600 ] || fail "archived private host key is mode $(stat -c %a "$KEYS/ssh_host_ed25519_key")"
[ ! -e "$KEYS/p9m-fifo" ] && [ ! -e "$KEYS/p9m-suid" ] || fail "a file planted in ssh-host-keys was archived"
[ "$(stat -c %a "$LOCAL")" = 700 ] || fail "archive dir is mode $(stat -c %a "$LOCAL"), expected 700"
pass "The SSH host keys, and nothing planted beside them, in the archive, which only its owner can read"

docker volume inspect "${FULL_NAME}_docker_data" >/dev/null 2>&1 && fail "volume still exists"
ls -d opt/sandboxes/*/"$FULL_NAME" >/dev/null 2>&1 && fail "opt/sandboxes/*/$FULL_NAME still exists"
[ -n "$(docker ps -aq --filter "label=com.docker.compose.project=$FULL_NAME")" ] && fail "containers still exist"
CODE=$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL_NAME")
[ "$CODE" = "404" ] || fail "GET after archive returned $CODE, expected 404"
CODE=$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H "Host: $ECHO_HOST" "$TRAEFIK_URL/")
[ "$CODE" = "404" ] || fail "sandbox URL returned $CODE, expected 404"
pass "Volume, directory, containers and route are gone"

# ── 5. Put back by hand, as docs/archive.md says ──────────────────────────────
info "[5/5] Restoring with the commands of docs/archive.md..."
restore "$LOCAL" "$FULL_NAME"
wait_for 90 "Purgatorium lists the restored $FULL_NAME as running" status_is "$FULL_NAME" running
wait_for 180 "the restored sandbox's app answers" hello
[ "$(sbx "$FULL_NAME" cat /var/lib/docker/p9m-marker)" = "$MARKER" ] || fail "the marker is not in the restored sandbox"
pass "Restored: it runs, its inner Docker's app answers, the marker is there"
api "$P9M_API/sandboxes" | jq -e --arg n "$FULL_NAME" '.[] | select(.name == $n and .status == "running" and (.tunnel_urls | length) > 0)' >/dev/null \
  || fail "the list: $(api "$P9M_API/sandboxes" | jq -c --arg n "$FULL_NAME" '.[] | select(.name == $n)')"
# Files that the web reads itself, as a user that is not root
api "$P9M_API/sandboxes/$FULL_NAME?include_keys=true" | jq -e '(.ca_cert // "") != "" and (.client_key // "") != ""' >/dev/null \
  || fail "the web cannot read the restored sandbox's folder: $(ls -ld "$SBDIR")"
pass "It is in the list with its app's address, and the web reads its folder"

stop_start "$FULL_NAME"
wait_for 180 "the restored app answers after a stop and a start" hello
pass "Purgatorium stops and starts it, and its app answers again"

# A sysbox-vm sandbox: its system folders come back as plain volumes, where its compose file has overlays
if grep -q '^DEFAULT_RUNTIME=sysbox$' .env 2>/dev/null; then
  api "$P9M_API/runtimes" | jq -e '.[] | select(.name == "sysbox-vm" and .missing == null)' >/dev/null || fail "sysbox-vm cannot run here"
  VM_NAME=$(api -X POST -H "Content-Type: application/json" -d "{\"name\":\"vm$NAME\",\"runtime\":\"sysbox-vm\",\"template\":\"empty\",\"idle_timeout\":\"90s\"}" \
    "$P9M_API/sandboxes" | jq -r .name) || fail "create of a sysbox-vm sandbox"
  wait_for 80 "systemd started in $VM_NAME" booted "$VM_NAME"
  sbx "$VM_NAME" sh -c "echo $MARKER > /etc/p9m-marker && echo $MARKER > /home/p9m-marker && chown 1:42 /etc/p9m-marker"
  VM_ARCHIVE=$(api -X DELETE "$P9M_API/sandboxes/$VM_NAME" | jq -r .archive) || fail "delete of $VM_NAME"
  restore "opt/archive/${VM_ARCHIVE#/opt/archive/}" "$VM_NAME"
  wait_for 90 "Purgatorium lists the restored $VM_NAME as running" status_is "$VM_NAME" running
  wait_for 120 "systemd started in the restored $VM_NAME" booted "$VM_NAME"
  [ "$(docker volume inspect -f '{{.Options.type}}' "${VM_NAME}_system_etc" 2>/dev/null)" != overlay ] || fail "${VM_NAME}_system_etc is an overlay"
  stop_start "$VM_NAME"
  wait_for 80 "systemd started again in the restored $VM_NAME" booted "$VM_NAME"
  [ "$(sbx "$VM_NAME" cat /etc/p9m-marker /home/p9m-marker | paste -sd ' ')" = "$MARKER $MARKER" ] || fail "the markers are not in the restored $VM_NAME"
  OWNERS=$(sbx "$VM_NAME" stat -c %u:%g /etc/p9m-marker /etc/shadow /usr/bin/bash | paste -sd ' ')
  [ "$OWNERS" = "1:42 0:42 0:0" ] || fail "owners in the restored $VM_NAME: $OWNERS"
  pass "A sysbox-vm sandbox restored: systemd runs, its files and their owners are there, it stops and starts"
fi

for n in "$FULL_NAME" $VM_NAME; do
  wait_for 240 "Sablier stopped the idle $n" all_exited "$n"
  pass "$n fell asleep by itself"
done

echo ""
echo "=== All checks passed ==="
