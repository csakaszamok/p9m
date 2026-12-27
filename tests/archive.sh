#!/usr/bin/env bash
# Integration test: DELETE archives a sandbox instead of destroying it.
# Writes a marker into the sandbox's Docker data volume, deletes the sandbox,
# then checks the archive holds the marker, the manifest and the config, and
# that the live sandbox (volume, directory, route) is gone. Then restores the
# volumes with the loop of docs/archive.md, and an archive made as before 0.26.0. Then the sandbox is put back with all
# the commands of that document: Purgatorium lists it, its marker is there, its app answers, it stops and starts, and
# Sablier puts it to sleep. Where the default runtime is sysbox, a sysbox-vm sandbox is put back too.
#
# Usage: bash tests/archive.sh   (from the repo root, stack running)
#
# Env vars (all optional):
#   P9M_API    - default http://localhost:8081
#   P9M_TOKEN  - default abc123
#   HOST_DOMAIN    - default lvh.me
#   TRAEFIK_URL    - default http://localhost
#   QEMU_DELETE_MAX - seconds the delete of a sleeping qemu sandbox may take, default 180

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
# The archived sandboxes, as the Overview shows them
archived_count() { api "$P9M_API/sandboxes/summary" | jq -e .archived; }
status_is() { [ "$(api "$P9M_API/sandboxes/$1" | jq -r .status)" = "$2" ]; }
hello() { [ "$(curl -s -m 5 -H "Host: $ECHO_HOST" "$TRAEFIK_URL/" | head -c 5)" = hello ]; }
# is-system-running exits 1 for degraded: its answer counts
booted() { local s; s=$(sbx "$1" systemctl is-system-running 2>/dev/null) || true; [[ $s =~ ^(running|degraded)$ ]]; }

# restore ARCHIVE FULL_NAME: the commands of docs/archive.md as they are there, with this archive's names in them
restore() {
  local owner archive block
  owner=$(basename "$(dirname "$1")") archive=$(basename "$1")
  block=$(tr -d '\r' < "$(dirname "$0")/../docs/archive.md" | sed -n '/^(set -e/,/^```$/p' | sed '$d' \
    | sed -e "s#p9m-alice-2026-09-26T21-47-01-401Z#$archive#g" -e "s#p9m-alice#$2#g" -e "s#alice@example\.com#$owner#g")
  grep -qxF "A=$1" <<<"$block" && grep -qxF "D=opt/sandboxes/$owner/$2" <<<"$block" && grep -qF -- '-f /$D/docker-compose.yml up -d' <<<"$block" && ! grep -q alice <<<"$block" \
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
FULL_NAME= VM_NAME= VM_ARCHIVE= OLD_NAME= OLD= RESTORED=
cleanup() {
  set +e
  local n
  [ -z "$RESTORED" ] || drop "$FULL_NAME"
  [ -z "$OLD_NAME" ] || drop "$OLD_NAME"
  [ -z "$OLD" ] || rm -rf "$OLD"
  for n in $FULL_NAME $VM_NAME; do api -X DELETE "$P9M_API/sandboxes/$n" >/dev/null 2>&1; done
  # Its whole system folders are in it: hundreds of MB
  [ -z "$VM_NAME" ] || rm -rf opt/archive/*/"$VM_NAME"-20*
  rm -rf "$TMP"
}
trap cleanup EXIT

MARKER="archive-test-$RANDOM"
ALPINE=ghcr.io/csakaszamok/alpine:3.22
DEBIAN=debian:13-slim   # as docs/archive.md

# drop PROJECT: the volumes restored here
drop() { docker volume ls -q --filter "label=com.docker.compose.project=$1" | xargs -r docker volume rm >/dev/null; }
# restore_volumes ARCHIVE PROJECT: the volumes alone, by the loop of docs/archive.md as it stands there
restore_volumes() {
  local loop
  loop=$(tr -d '\r' < docs/archive.md | sed -n '/^for f in \$A/,/^done$/p' | sed "s/p9m-alice/$2/g")
  [ -n "$loop" ] || fail "docs/archive.md has no restore loop"
  A=$1 bash -euc "$loop" >/dev/null
}
# in_volume VOLUME CMD...: GNU tools, the volume read-only at /d
in_volume() { docker run --rm --network none -v "$1:/d:ro" "$DEBIAN" "${@:2}"; }
# is_sparse VOLUME FILE: takes less than half its size on the disk
is_sparse() { in_volume "$1" stat -c '%s %b %B' "/d/$2" | awk '{ print "size " $1 ", on disk " $2 * $3 > "/dev/stderr"; exit !($2 * $3 < $1 / 2) }'; }

echo ""
echo "=== Archive-on-delete integration test ==="

# ── 1. Create and wait until it serves ────────────────────────────────────────
info "[1/6] Creating sandbox..."
RESPONSE=$(curl -s --fail-with-body -X POST -H "Content-Type: application/json" -H "Authorization: Bearer $P9M_TOKEN" \
  -d '{"template":"starter","idle_timeout":"1m"}' "$P9M_API/sandboxes") || { unnamed "create"; fail "POST /sandboxes failed: $RESPONSE"; }
FULL_NAME=$(name_of "$RESPONSE") || { unnamed "create"; fail "Could not parse sandbox name"; }
NAME=${FULL_NAME#p9m-}
ECHO_HOST="$NAME-inner-http-echo-port5678.$HOST_DOMAIN"
OLD_NAME="$NAME-old"   # a volume project of this script's own, not a sandbox
info "Sandbox name : $NAME"
for i in $(seq 1 40); do
  [ "$(curl -s -m 5 -H "Host: $ECHO_HOST" "$TRAEFIK_URL/" | head -c 5)" = "hello" ] && break; sleep 3
done
pass "Created and serving: $FULL_NAME"

# ── 2. Put a marker into the sandbox's Docker data volume ─────────────────────
info "[2/6] Writing marker into /var/lib/docker (docker_data volume)..."
sbx "$FULL_NAME" sh -c "echo $MARKER > /var/lib/docker/p9m-marker"
# A VM's (qemu) inner Docker data is an ext4 image file in the volume: the marker is inside it
VM=; is_vm "$FULL_NAME" && VM=1
IMAGE=$(docker inspect -f '{{.Config.Image}}' "$FULL_NAME")
WHERE=; [ -n "$VM" ] && WHERE=" (in the VM's inner Docker disk image)"
pass "Marker written: $MARKER$WHERE"
# A file with a hole. The other runtimes' archives hold it written out, as any tar can read it
[ -n "$VM" ] || sbx "$FULL_NAME" sh -c "truncate -s 200M /var/lib/docker/p9m-sparse && echo $MARKER >> /var/lib/docker/p9m-sparse"
# What root in a sandbox could plant in its directory (under Kata it is host root there): not archived
SBDIR=$(ls -d opt/sandboxes/*/"$FULL_NAME")
mkfifo "$SBDIR/ssh-host-keys/p9m-fifo"
cp /bin/true "$SBDIR/ssh-host-keys/p9m-suid" && chmod 4755 "$SBDIR/ssh-host-keys/p9m-suid"
pass "Planted a FIFO and a setuid file in ssh-host-keys"

# ── 3. Delete → archive ───────────────────────────────────────────────────────
if [ -n "$VM" ]; then
  # Asleep first: how long the VM takes to stop is not what is timed
  curl -sf -X POST -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL_NAME/stop" >/dev/null || fail "stop failed"
fi
info "[3/6] DELETE /sandboxes/$FULL_NAME..."
START=$SECONDS
HAD=$(archived_count)
DEL=$(curl -s --fail-with-body -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL_NAME") \
  || fail "DELETE failed: $DEL"
ARCHIVE=$(echo "$DEL" | grep -o '"archive":"[^"]*"' | cut -d'"' -f4)
[ -n "$ARCHIVE" ] || fail "No archive path in response: $DEL"
LOCAL="opt/archive/${ARCHIVE#/opt/archive/}"   # opt/archive/<owner>/<name>-<date>
TOOK=$((SECONDS - START))
[ ! -e "$LOCAL/not-all-removed" ] || fail "the archive says that not all of the sandbox was removed"
pass "Archived to $ARCHIVE in $TOOK s"
# The count is kept for 30 s
counted() { [ "$(archived_count)" = $((HAD + 1)) ]; }
wait_for 40 "the Overview counts the archived sandbox (it had $HAD)" counted
# A guard only: that the disk's empty parts are left out is seen in the archive, below
[ -z "$VM" ] || [ "$TOOK" -le "${QEMU_DELETE_MAX:-180}" ] || fail "the delete took $TOOK s, more than ${QEMU_DELETE_MAX:-180}"

# ── 4. Verify archive contents and that the live sandbox is gone ──────────────
info "[4/6] Checking archive and cleanup..."
[ -f "$LOCAL/manifest.json" ] || fail "manifest.json missing in $LOCAL"
grep -q "\"name\": \"$FULL_NAME\"" "$LOCAL/manifest.json" || fail "manifest does not name $FULL_NAME"
[ -f "$LOCAL/config/docker-compose.yml" ] || fail "config/docker-compose.yml missing"
[ -d "$LOCAL/config/certs" ] || fail "config/certs missing"
TAR="$LOCAL/volumes/${FULL_NAME}_docker_data.tar.gz"
[ -f "$TAR" ] || fail "volume archive missing: $TAR"
if [ -z "$VM" ]; then   # a VM's is looked for in the restored disk image, below
  [ "$(tar xzOf "$TAR" ./p9m-marker)" = "$MARKER" ] || fail "marker not found in volume archive"
else
  # Before anything is restored: that command digs the holes itself
  DISK=$(tar tvzf "$TAR" ./p9m-docker.img | awk '{ print $3 }'); IN_TAR=$(gzip -dc "$TAR" | wc -c)
  [ "${DISK:-0}" -gt 0 ] && [ "$IN_TAR" -lt $((DISK / 2)) ] || fail "the archive holds the disk's empty parts: $IN_TAR bytes for a disk of ${DISK:-?}"
  pass "The disk's empty parts are not in the archive: $IN_TAR bytes for a disk of $DISK"
fi
pass "Archive has manifest, config, certs and the volume ($(du -h "$TAR" | cut -f1))"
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

# ── 5. Restore the volumes as docs/archive.md says ────────────────────────────
info "[5/6] Restoring the volumes..."
RESTORED=1
restore_volumes "$LOCAL" "$FULL_NAME" || fail "the restore of docs/archive.md failed"
VOL="${FULL_NAME}_docker_data"
if [ -n "$VM" ]; then
  is_sparse "$VOL" p9m-docker.img || fail "the restored disk image is not sparse"
  # -z: grep then skips the holes, nearly all of a file as large as the disk limit
  [ "$(in_volume "$VOL" grep -zc "$MARKER" /d/p9m-docker.img)" -ge 1 ] || fail "marker not found in the restored disk image"
  # The sandbox's own image has e2fsck; -n changes nothing
  FSCK=$(docker run --rm --network none --entrypoint e2fsck -v "$VOL:/d:ro" "$IMAGE" -fn /d/p9m-docker.img 2>&1) || fail "e2fsck on the restored disk image: $FSCK"
  pass "The VM's disk image is back, with the marker, sparse, and its file system without errors"
else
  [ "$(in_volume "$VOL" cat /d/p9m-marker)" = "$MARKER" ] || fail "marker not found in the restored volume"
  [ "$(in_volume "$VOL" sh -c "stat -c %s /d/p9m-sparse; tail -n 1 /d/p9m-sparse | tr -d '\000'" | tr '\n' ' ')" = "$((200 * 1024 * 1024 + ${#MARKER} + 1)) $MARKER " ] \
    || fail "the file with a hole came back different"
  docker run --rm -i --network none "$ALPINE" tar tzf - < "$TAR" >/dev/null || fail "BusyBox tar cannot read the archive"
  pass "The volume is back, and BusyBox tar reads its archive too"
fi

# A qemu archive from before 0.26.0, a small one: BusyBox tar, the empty parts written out. 1:82 has other names in
# alpine than in debian
OLD=$(mktemp -d archive-old.XXXXXX); mkdir "$OLD/volumes"
docker volume create --label "com.docker.compose.project=$OLD_NAME" "$OLD_NAME" >/dev/null
docker run --rm --network none -v "$OLD_NAME:/data" "$ALPINE" sh -ec "truncate -s 200M /data/p9m-docker.img; echo $MARKER >> /data/p9m-docker.img; echo x > /data/owned; chown 1:82 /data/owned"
docker run --rm --network none -v "$OLD_NAME:/data:ro" "$ALPINE" tar czf - -C /data . > "$OLD/volumes/$OLD_NAME.tar.gz"
drop "$OLD_NAME"
restore_volumes "$OLD" "$OLD_NAME" || fail "the restore of an older archive failed"
is_sparse "$OLD_NAME" p9m-docker.img || fail "an older archive's disk image is not sparse"
[ "$(in_volume "$OLD_NAME" sh -c "tail -n 1 /d/p9m-docker.img | tr -d '\000'")" = "$MARKER" ] || fail "an older archive's disk image came back different"
[ "$(in_volume "$OLD_NAME" stat -c %u:%g /d/owned)" = 1:82 ] || fail "an older archive's file has another owner: $(in_volume "$OLD_NAME" stat -c %u:%g /d/owned)"
pass "An archive from before 0.26.0 is restored too: sparse, its owners kept"

# ── 6. Put back by hand, as docs/archive.md says ──────────────────────────────
info "[6/6] Restoring with the commands of docs/archive.md..."
# The volumes of step 5 make room for those of the whole restore
drop "$FULL_NAME"; RESTORED=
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
# The same commands once more, over the sandbox that is there
if bash -e "$TMP/restore.sh" </dev/null 2> "$TMP/again"; then fail "docs/archive.md restores over a sandbox that is there"; fi
grep -q 'is there already: nothing was restored' "$TMP/again" && [ ! -e "$SBDIR/config" ] || fail "restored over a sandbox that is there: $(cat "$TMP/again")"
status_is "$FULL_NAME" running || fail "$FULL_NAME does not run after a second restore was refused"
pass "Restored a second time: refused, and nothing is touched"

stop_start "$FULL_NAME"
wait_for 180 "the restored app answers after a stop and a start" hello
pass "Purgatorium stops and starts it, and its app answers again"

# A sysbox-vm sandbox: its system folders come back as plain volumes, where its compose file has overlays
if grep -q '^DEFAULT_RUNTIME=sysbox$' .env 2>/dev/null; then
  api "$P9M_API/runtimes" | jq -e '.[] | select(.name == "sysbox-vm" and .missing == null)' >/dev/null || fail "sysbox-vm cannot run here"
  VM_CREATED=$(api -X POST -H "Content-Type: application/json" -d '{"runtime":"sysbox-vm","template":"empty","idle_timeout":"90s"}' \
    "$P9M_API/sandboxes") || { unnamed "create of a sysbox-vm sandbox"; fail "create of a sysbox-vm sandbox"; }
  VM_NAME=$(name_of "$VM_CREATED") || { unnamed "create of a sysbox-vm sandbox"; fail "create of a sysbox-vm sandbox: no name"; }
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
else
  info "NOT CHECKED here: a restored sysbox-vm sandbox (only where the default runtime is sysbox)"
fi

# ── 7. Deleted for good ───────────────────────────────────────────────────────
ID=$(basename "$LOCAL")
api "$P9M_API/archives" | jq -e --arg id "$ID" --arg n "$FULL_NAME" '.archives[] | select(.id == $id and .name == $n and .size > 0)' >/dev/null || fail "$ID is not in the list of archives"
# for_good NAME: the answer's status
for_good() { curl -s -m 300 -o "$TMP/gone" -w '%{http_code}' -X DELETE -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' -d "{\"name\":\"$1\"}" "$P9M_API/archives/$ID"; }
CODE=$(for_good another); [ "$CODE" = 400 ] && [ -f "$TAR" ] || fail "with another name typed: $CODE $(cat "$TMP/gone")"
CODE=$(for_good "$FULL_NAME"); [ "$CODE" = 200 ] || fail "delete for good: $CODE $(cat "$TMP/gone")"
[ ! -e "$LOCAL" ] || fail "the archive is still there: $(ls -la "$LOCAL")"
CODE=$(for_good "$FULL_NAME"); [ "$CODE" = 404 ] || fail "deleted for good a second time: $CODE"
status_is "$FULL_NAME" running || fail "the restored $FULL_NAME does not run after its archive was deleted"
pass "The archive is deleted for good, only with its name typed in, and the restored sandbox runs on"

for n in "$FULL_NAME" $VM_NAME; do
  wait_for 240 "Sablier stopped the idle $n" all_exited "$n"
  pass "$n fell asleep by itself"
done

echo ""
echo "=== All checks passed ==="
