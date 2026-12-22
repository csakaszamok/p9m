#!/usr/bin/env bash
# Integration test: DELETE archives a sandbox instead of destroying it.
# Writes a marker into the sandbox's Docker data volume, deletes the sandbox,
# then checks the archive holds the marker, the manifest and the config, and
# that the live sandbox (volume, directory, route) is gone. Then restores the
# volumes with the command of docs/archive.md, and an archive made as before 0.26.0.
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

NAME="ar$(printf '%x' $((RANDOM * RANDOM)) | tail -c 6)"
ECHO_HOST="$NAME-inner-http-echo-port5678.$HOST_DOMAIN"
MARKER="archive-test-$RANDOM"
ALPINE=ghcr.io/csakaszamok/alpine:3.22
DEBIAN=debian:13-slim   # as docs/archive.md
OLD_NAME="$NAME-old"; OLD=""; FULL_NAME=""

# drop PROJECT: the volumes restored here
drop() { docker volume ls -q --filter "label=com.docker.compose.project=$1" | xargs -r docker volume rm >/dev/null; }
RESTORED=
cleanup() {
  [ -z "$RESTORED" ] || drop "$FULL_NAME"
  drop "$OLD_NAME"
  [ -z "$OLD" ] || rm -rf "$OLD"
}
trap cleanup EXIT

# restore ARCHIVE PROJECT: the volumes, by the loop of docs/archive.md as it stands there
restore() {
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
info "Sandbox name : $NAME"

# ── 1. Create and wait until it serves ────────────────────────────────────────
info "[1/5] Creating sandbox..."
RESPONSE=$(curl -s --fail-with-body -X POST -H "Content-Type: application/json" -H "Authorization: Bearer $P9M_TOKEN" \
  -d "{\"name\":\"$NAME\",\"template\":\"starter\"}" "$P9M_API/sandboxes") || fail "POST /sandboxes failed: $RESPONSE"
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
info "[3/5] DELETE /sandboxes/$FULL_NAME..."
START=$SECONDS
DEL=$(curl -s --fail-with-body -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL_NAME") \
  || fail "DELETE failed: $DEL"
ARCHIVE=$(echo "$DEL" | grep -o '"archive":"[^"]*"' | cut -d'"' -f4)
[ -n "$ARCHIVE" ] || fail "No archive path in response: $DEL"
LOCAL="opt/archive/${ARCHIVE#/opt/archive/}"   # opt/archive/<owner>/<name>-<date>
TOOK=$((SECONDS - START))
pass "Archived to $ARCHIVE in $TOOK s"
# A guard only: that the disk's empty parts are left out is seen in the archive, below
[ -z "$VM" ] || [ "$TOOK" -le "${QEMU_DELETE_MAX:-180}" ] || fail "the delete took $TOOK s, more than ${QEMU_DELETE_MAX:-180}"

# ── 4. Verify archive contents and that the live sandbox is gone ──────────────
info "[4/5] Checking archive and cleanup..."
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
info "[5/5] Restoring the volumes..."
RESTORED=1
restore "$LOCAL" "$FULL_NAME" || fail "the restore of docs/archive.md failed"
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
restore "$OLD" "$OLD_NAME" || fail "the restore of an older archive failed"
is_sparse "$OLD_NAME" p9m-docker.img || fail "an older archive's disk image is not sparse"
[ "$(in_volume "$OLD_NAME" sh -c "tail -n 1 /d/p9m-docker.img | tr -d '\000'")" = "$MARKER" ] || fail "an older archive's disk image came back different"
[ "$(in_volume "$OLD_NAME" stat -c %u:%g /d/owned)" = 1:82 ] || fail "an older archive's file has another owner: $(in_volume "$OLD_NAME" stat -c %u:%g /d/owned)"
pass "An archive from before 0.26.0 is restored too: sparse, its owners kept"

echo ""
echo "=== All checks passed ==="
