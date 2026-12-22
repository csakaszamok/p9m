#!/usr/bin/env bash
# Integration test: the seccomp profile of the helpers with CAP_SYS_ADMIN (seccomp/sys-admin-helpers.json: restic's
# backup and restore, the tar of a copy), on this host's kernel and Docker:
#   - a container with SYS_ADMIN and the profile cannot mount a tmpfs, a folder or the host's root disk, unmount, or
#     make a namespace, nor (an ioctl) type into its terminal, open a file of an XFS filesystem that is not mounted in
#     it, or freeze that filesystem; the same container with Docker's own profile can, so it is the profile that says no;
#   - restic (the pinned image) and tar still carry all of a sandbox's Docker layers: trusted.overlay.* attributes, 0:0
#     devices, owners, setuid, file capabilities, links;
#   - all of it with AppArmor on and off for the container: off stands for a host without AppArmor (the RHEL family);
#   - the executor and docker-filter have this same profile.
# It uses the host's own Docker, not docker-filter: what the filter asks for is tests/docker-filter.sh's.
#
# The host's root disk is mounted for a moment in a throw-away container, writable (the kernel allows no other way while
# the host has it so); nothing is written to it. The XFS filesystem is an image of its own, on a loop device: it is the
# only one that is frozen.
#
# Usage: bash tests/seccomp.sh   (from the checkout; with the stack running its two copies are compared too)
# What a host cannot do (a root filesystem on no disk of its own, as btrfs and ZFS; no XFS in its kernel) is skipped with
# a message, but fails on GitHub's runners, which can.

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }
skip() { if [ -n "${GITHUB_ACTIONS:-}" ]; then fail "not tried: $*"; else info "SKIPPED: $*"; fi; }

cd "$(dirname "$0")/.."
FILE=seccomp/sys-admin-helpers.json
PROFILE=(--security-opt "seccomp=$PWD/$FILE")
RESTIC=$(sed -n "s/^export const RESTIC_IMAGE = '\(.*\)'\r\{0,1\}$/\1/p" services/backup/restic.ts)
TAR=$(sed -n "s/^export const CLONE_IMAGE = '\(.*\)'\r\{0,1\}$/\1/p" services/dockerFilter/images.ts)
[ -n "$RESTIC" ] && [ -n "$TAR" ] || fail "the helpers' images were not found in the sources"

id="p9m-seccomp-$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"
TOOLS="$id-tools"
tmp=$(mktemp -d)
# Every container has the label, so that an interrupted run finds them all
run() { docker run --label "$id" "$@"; }
# In this order: the filesystem's user, the filesystem, its loop device, the volume with its image. What stays is named
cleanup() {
  local left=() name loops
  for name in $(docker ps -aq --filter "label=$id"); do docker rm -f "$name" >/dev/null 2>&1 || left+=("container $name"); done
  if docker volume inspect "$id-xfs" >/dev/null 2>&1; then docker volume rm "$id-xfs" >/dev/null 2>&1 || left+=("volume $id-xfs"); fi
  # Asked of the kernel, by the image: an interrupted run may have attached it without knowing its name
  if docker volume inspect "$id-disk" >/dev/null 2>&1; then
    if loops=$(run --rm --privileged -v /dev:/dev -v "$id-disk:/disk" "$TOOLS" sh -c '[ ! -e /disk/image ] || losetup -n -O NAME -j /disk/image' 2>/dev/null); then
      for name in $loops; do
        run --rm --privileged -v /dev:/dev "$TOOLS" losetup -d "$name" >/dev/null 2>&1 || left+=("loop device $name (losetup -d $name)")
      done
    else
      left+=("a loop device, if there is one (losetup -l shows an image in the volume $id-disk)")
    fi
  fi
  for name in $(docker volume ls -q --filter "name=$id"); do
    [ "$name" = "$id-xfs" ] || docker volume rm "$name" >/dev/null 2>&1 || left+=("volume $name")
  done
  if docker image inspect "$TOOLS" >/dev/null 2>&1; then docker rmi -f "$TOOLS" >/dev/null 2>&1 || left+=("image $TOOLS"); fi
  rm -rf "$tmp" || left+=("folder $tmp")
  if [ ${#left[@]} -gt 0 ]; then info "could not be removed:$(printf ' %s;' "${left[@]}")"; fi
}
trap cleanup EXIT

security=$(docker info --format '{{json .SecurityOptions}}')
info "kernel $(uname -r), Docker $(docker version --format '{{.Server.Version}}'), $security"
[[ "$security" == *name=seccomp* ]] || fail "this host's Docker has no seccomp"
# The host's own access control, off for a container
MAC_OFF=(--security-opt apparmor=unconfined)
[[ "$security" == *name=selinux* ]] && MAC_OFF+=(--security-opt label=disable)
[[ "$security" == *name=apparmor* ]] || info "no AppArmor on this host: \"on\" and \"off\" are the same here"

mkdir "$tmp/tools"
cat >"$tmp/tools/Dockerfile" <<'EOF'
FROM ghcr.io/csakaszamok/alpine:3.22
RUN apk add --no-cache attr libcap util-linux tar python3 xfsprogs
COPY ask.py /ask.py
EOF
# The ioctl requests a command line has no program for. A refused one ends it with a traceback, and so not 0
cat >"$tmp/tools/ask.py" <<'EOF'
import ctypes, fcntl, os, struct, sys

XFS_IOC_PATH_TO_HANDLE, XFS_IOC_OPEN_BY_HANDLE = 0xC038586A, 0xC038586B
FIFREEZE, FITHAW, FIGETBSZ, TIOCSTI = 0xC0045877, 0xC0045878, 2, 0x5412

def handle_request(path, given, given_length, out, out_length):
    # struct xfs_fsop_handlereq on a 64-bit kernel
    return struct.pack('@IPIPIPP', 0, path, os.O_RDONLY, given, given_length, out, out_length)

what, where = sys.argv[1:3]
if what == 'handle':  # prints a file's handle: the filesystem, the inode and its generation
    path, out, length = ctypes.create_string_buffer(where.encode()), ctypes.create_string_buffer(64), ctypes.c_uint32(0)
    fd = os.open(os.path.dirname(where), os.O_RDONLY)
    fcntl.ioctl(fd, XFS_IOC_PATH_TO_HANDLE, handle_request(ctypes.addressof(path), 0, 0, ctypes.addressof(out), ctypes.addressof(length)))
    print(out.raw[:length.value].hex())
elif what == 'open':  # reads the file of that handle, through any folder of its filesystem
    handle = bytes.fromhex(sys.argv[3])
    given = ctypes.create_string_buffer(handle, len(handle))
    # A bytearray: with bytes Python returns those, not the kernel's answer (the new descriptor)
    fd = fcntl.ioctl(os.open(where, os.O_RDONLY), XFS_IOC_OPEN_BY_HANDLE, bytearray(handle_request(0, ctypes.addressof(given), len(handle), 0, 0)))
    print(os.read(fd, 100).decode())
elif what == 'freeze':  # and lets it go at once
    fd = os.open(where, os.O_RDONLY)
    # 7: a loop device, the image's. Never the host's own filesystem; 125: not taken for a refusal
    if os.major(os.fstat(fd).st_dev) != 7:
        print('ask.py: not frozen, ' + where + ' is not on a loop device', file=sys.stderr)
        sys.exit(125)
    fcntl.ioctl(fd, FIFREEZE, 0)
    fcntl.ioctl(fd, FITHAW, 0)
elif what == 'type':  # a character into its own terminal
    fcntl.ioctl(os.open(where, os.O_RDWR), TIOCSTI, b'x')
elif what == 'block-size':
    print(struct.unpack('i', fcntl.ioctl(os.open(where, os.O_RDONLY), FIGETBSZ, struct.pack('i', 0)))[0])
else:
    sys.exit('ask.py: ' + what + '?')
EOF
docker build -q -t "$TOOLS" "$tmp/tools" >/dev/null
docker pull -q "$RESTIC" >/dev/null
docker pull -q "$TAR" >/dev/null

# ── 1. The copies in the stack ───────────────────────────────────────────────
if [ -n "$(docker compose ps -q docker-filter 2>/dev/null || true)" ]; then
  for service in p9m-executor docker-filter; do
    docker compose exec -T "$service" cat "/app/$FILE" >"$tmp/copy" || fail "$service has no /app/$FILE"
    cmp -s "$tmp/copy" "$FILE" || fail "$service has another profile than $FILE"
  done
  pass "p9m-executor and docker-filter have the profile of this checkout"
else
  info "no stack here: its copies are not compared"
fi

# ── 2. What SYS_ADMIN is not enough for ──────────────────────────────────────
root_type=$(findmnt -no FSTYPE /)
root_disk=$(readlink -e "/dev/block/$(findmnt -no MAJ:MIN / | tr -d ' ')") || root_disk=''

# try <yes|no> <what> <docker's options...> -- <command>: whether the command works in a container with SYS_ADMIN. 125 to
# 127 are Docker's (the container or the command did not start): they prove nothing
try() {
  local want=$1 what=$2 out rc=0 options=()
  shift 2
  while [ "$1" != -- ]; do options+=("$1"); shift; done
  shift
  out=$(run --rm --cap-add SYS_ADMIN "${options[@]}" "$TOOLS" sh -c "$1" 2>&1) || rc=$?
  if [ "$rc" -ge 125 ]; then fail "$what: the container did not run ($rc): $out"; fi
  if [ "$want" = yes ] && [ "$rc" != 0 ]; then fail "$what: it failed ($rc), so a refusal proves nothing: $out"; fi
  if [ "$want" = no ] && [ "$rc" = 0 ]; then fail "$what: it worked"; fi
  pass "$what${out:+ (${out//$'\n'/; })}"
}
# both_ways <what> <command> [docker's options...]
both_ways() {
  local what=$1 command=$2
  shift 2
  try yes "Docker's own profile, AppArmor off: $what works" "${MAC_OFF[@]}" "$@" -- "$command"
  try no "the helpers' profile, AppArmor off: $what is refused" "${MAC_OFF[@]}" "${PROFILE[@]}" "$@" -- "$command"
  try no "the helpers' profile, AppArmor on: $what is refused" "${PROFILE[@]}" "$@" -- "$command"
}
both_ways "mounting a tmpfs" 'mount -t tmpfs none /mnt'
both_ways "a bind mount" 'mount --bind /etc /mnt'
both_ways "unmounting" 'umount /etc/hosts'
both_ways "a new mount namespace" 'unshare -m true'
both_ways "a new user namespace" 'unshare -U true'
# The disk is given to the container here, which no helper is: the worst case. Not read-only: the kernel refuses that for
# a filesystem already mounted writable. Nothing is written to it
if [ -n "$root_disk" ]; then
  both_ways "mounting the host's root disk ($root_disk)" "mount -t $root_type $root_disk /mnt && test -d /mnt/etc" --device "$root_disk"
else
  skip "mounting the host's root disk: its filesystem ($root_type) is not on a disk of its own"
fi

# ioctl: only what a program asks of its terminal or a descriptor
# A file Docker binds in from its own folder: the container's overlay has no block size to tell (EINVAL)
both_ways "an ioctl request that is not a terminal's (FIGETBSZ)" 'python3 /ask.py block-size /etc/hosts'
both_ways "typing into the container's own terminal (TIOCSTI)" 'python3 /ask.py type /dev/tty' -t
run --rm -t --cap-add SYS_ADMIN "${PROFILE[@]}" "$TOOLS" stty size >/dev/null || fail "a terminal's ioctl request is refused with the helpers' profile"
pass "the helpers' profile: a terminal's ioctl request (TIOCGWINSZ) works"

# A filesystem with a file beside the folder that the container gets, as Docker's data beside the host's /etc
xfs_made() {
  local loop
  run --rm -v "$id-disk:/disk" "$TOOLS" sh -ec 'truncate -s 400M /disk/image; mkfs.xfs -q -i nrext64=0 /disk/image' &&
    loop=$(run --rm --privileged -v /dev:/dev -v "$id-disk:/disk" "$TOOLS" losetup -f --show /disk/image) &&
    docker volume create --driver local -o type=xfs -o device="$loop" "$id-xfs" >/dev/null &&
    run -d --name "$id-holder" "${MAC_OFF[@]}" -v "$id-xfs:/fs" "$TOOLS" sleep 3600 >/dev/null
}
if xfs_made; then
  docker exec "$id-holder" sh -ec 'mkdir /fs/given; echo not-for-the-container >/fs/beside'
  handle=$(docker exec "$id-holder" python3 /ask.py handle /fs/beside)
  [ -n "$handle" ] || fail "the file beside has no handle"
  # --mount: a missing folder is an error. -v would make one, on the host's own filesystem
  GIVEN=(--mount "type=bind,src=$(docker volume inspect -f '{{.Mountpoint}}' "$id-xfs")/given,dst=/given")
  both_ways "opening a file of an XFS filesystem that is not mounted in the container" \
    "python3 /ask.py open /given $handle | grep -x not-for-the-container" "${GIVEN[@]}"
  both_ways "freezing the filesystem of a mounted folder" 'python3 /ask.py freeze /given' "${GIVEN[@]}"
else
  skip "opening a file by its number and freezing, on XFS: no such filesystem could be made here"
fi

# ── 3. What it is there for ──────────────────────────────────────────────────
run --rm --cap-add SYS_ADMIN -v "$id-src:/d" "$TOOLS" sh -ec '
  mkdir -p /d/overlay2/a/diff/opaque; cd /d/overlay2/a/diff
  setfattr -n trusted.overlay.opaque -v y opaque; setfattr -n trusted.overlay.redirect -v /x/y opaque
  mknod whiteout c 0 0
  echo hello > f; chown 1234:5678 f; ln -s f link; ln f hard
  cp /bin/busybox su; chmod 4755 su; cp /bin/busybox cap; setcap cap_net_raw+ep cap'
# Every file's name, mode, owner, type, device numbers, links and attributes, and what is in them
state() {
  run --rm --cap-add SYS_ADMIN -v "$1:/d:ro" "$TOOLS" sh -ec 'cd /d
    find . | sort | while read -r f; do
      stat -c "%n %a %u:%g %F %t:%T %h" "$f"; getfattr -h -d -m - "$f" 2>/dev/null || true
      if [ -f "$f" ] && [ ! -L "$f" ]; then sha256sum "$f"; fi
    done'
}
state "$id-src" >"$tmp/src"
grep -q 'trusted.overlay.opaque="y"' "$tmp/src" || fail "the source has no overlay mark: the test proves nothing"
grep -q 'whiteout .*character special file 0:0' "$tmp/src" || fail "the source has no 0:0 device: the test proves nothing"
same() { # same <volume> <what>
  state "$1" >"$tmp/copy"
  diff "$tmp/src" "$tmp/copy" || fail "$2: not the same"
  pass "$2: the same"
}

TAR_FLAGS=(--xattrs '--xattrs-include=*' --numeric-owner)
for mac in on off; do
  options=(--cap-add SYS_ADMIN "${PROFILE[@]}")
  if [ "$mac" = off ]; then options+=("${MAC_OFF[@]}"); fi

  restic() { run --rm --network none "${options[@]}" -e RESTIC_PASSWORD=x -e RESTIC_REPOSITORY=/repo -v "$id-repo-$mac:/repo" "$@"; }
  restic "$RESTIC" init >/dev/null || fail "restic init, AppArmor $mac"
  restic -v "$id-src:/data/docker_data:ro" "$RESTIC" backup --quiet /data || fail "restic backup, AppArmor $mac"
  restic -v "$id-restored-$mac:/data/docker_data" "$RESTIC" restore latest --target / --include /data/docker_data >/dev/null || fail "restic restore, AppArmor $mac"
  same "$id-restored-$mac" "backed up and restored by restic with the profile, AppArmor $mac"

  run --rm -i --network none "${options[@]}" -v "$id-src:/data:ro" "$TAR" tar "${TAR_FLAGS[@]}" --sparse -czf - -C /data . |
    run --rm -i --network none "${options[@]}" -v "$id-copied-$mac:/data" "$TAR" tar "${TAR_FLAGS[@]}" -xzf - -C /data || fail "tar, AppArmor $mac"
  same "$id-copied-$mac" "copied by tar with the profile, AppArmor $mac"
done

# Why they have SYS_ADMIN at all
run --rm --network none -v "$id-src:/data:ro" "$TAR" tar "${TAR_FLAGS[@]}" -cf - -C /data . >"$tmp/without" 2>/dev/null || true
[ -s "$tmp/without" ] || fail "tar without SYS_ADMIN wrote nothing"
if grep -a -q 'trusted.overlay' "$tmp/without"; then fail "tar reads the overlay marks without SYS_ADMIN: the helpers do not need it"; fi
pass "without SYS_ADMIN the overlay marks are lost: the helpers need it"

echo -e "\n${GREEN}All seccomp checks passed${RESET}"
