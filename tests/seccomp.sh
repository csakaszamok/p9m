#!/usr/bin/env bash
# Integration test: the seccomp profile of the helpers with CAP_SYS_ADMIN (seccomp/sys-admin-helpers.json: restic's
# backup and restore, the tar of a copy), on this host's kernel and Docker:
#   - a container with SYS_ADMIN and the profile cannot mount a tmpfs, a folder or the host's root disk, unmount, or
#     make a namespace; the same container with Docker's own profile can, so it is the profile that says no;
#   - restic (the pinned image) and tar still carry all of a sandbox's Docker layers: trusted.overlay.* attributes, 0:0
#     devices, owners, setuid, file capabilities, links;
#   - all of it with AppArmor on and off for the container: off stands for a host without AppArmor (the RHEL family);
#   - the executor and docker-filter have this same profile.
# It uses the host's own Docker, not docker-filter: what the filter asks for is tests/docker-filter.sh's.
#
# Usage: bash tests/seccomp.sh   (from the checkout; with the stack running its two copies are compared too)

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

cd "$(dirname "$0")/.."
FILE=seccomp/sys-admin-helpers.json
PROFILE=(--security-opt "seccomp=$PWD/$FILE")
RESTIC=$(sed -n "s/^export const RESTIC_IMAGE = '\(.*\)'\r\{0,1\}$/\1/p" services/backup/restic.ts)
TAR=$(sed -n "s/^export const CLONE_IMAGE = '\(.*\)'\r\{0,1\}$/\1/p" services/dockerFilter/images.ts)
[ -n "$RESTIC" ] && [ -n "$TAR" ] || fail "the helpers' images were not found in the sources"

id="p9m-seccomp-$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"
TOOLS="$id-tools"
tmp=$(mktemp -d)
cleanup() {
  docker volume ls -q --filter "name=$id" | xargs -r docker volume rm -f >/dev/null 2>&1 || true
  docker rmi -f "$TOOLS" >/dev/null 2>&1 || true
  rm -rf "$tmp"
}
trap cleanup EXIT

security=$(docker info --format '{{json .SecurityOptions}}')
info "kernel $(uname -r), Docker $(docker version --format '{{.Server.Version}}'), $security"
[[ "$security" == *name=seccomp* ]] || fail "this host's Docker has no seccomp"
# The host's own access control, off for a container
MAC_OFF=(--security-opt apparmor=unconfined)
[[ "$security" == *name=selinux* ]] && MAC_OFF+=(--security-opt label=disable)
[[ "$security" == *name=apparmor* ]] || info "no AppArmor on this host: \"on\" and \"off\" are the same here"

printf 'FROM ghcr.io/csakaszamok/alpine:3.22\nRUN apk add --no-cache attr libcap util-linux tar\n' | docker build -q -t "$TOOLS" - >/dev/null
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
root_disk=$(readlink -e "/dev/block/$(findmnt -no MAJ:MIN / | tr -d ' ')") || fail "the root filesystem ($root_type) is not on a disk of its own"

# try <yes|no> <what> <docker's options...> -- <command>: whether the command works in a container with SYS_ADMIN. 125 to
# 127 are Docker's (the container or the command did not start): they prove nothing
try() {
  local want=$1 what=$2 out rc=0 options=()
  shift 2
  while [ "$1" != -- ]; do options+=("$1"); shift; done
  shift
  out=$(docker run --rm --cap-add SYS_ADMIN "${options[@]}" "$TOOLS" sh -c "$1" 2>&1) || rc=$?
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
both_ways "mounting the host's root disk ($root_disk)" "mount -t $root_type $root_disk /mnt && test -d /mnt/etc" --device "$root_disk"

# ── 3. What it is there for ──────────────────────────────────────────────────
docker run --rm --cap-add SYS_ADMIN -v "$id-src:/d" "$TOOLS" sh -ec '
  mkdir -p /d/overlay2/a/diff/opaque; cd /d/overlay2/a/diff
  setfattr -n trusted.overlay.opaque -v y opaque; setfattr -n trusted.overlay.redirect -v /x/y opaque
  mknod whiteout c 0 0
  echo hello > f; chown 1234:5678 f; ln -s f link; ln f hard
  cp /bin/busybox su; chmod 4755 su; cp /bin/busybox cap; setcap cap_net_raw+ep cap'
# Every file's name, mode, owner, type, device numbers, links and attributes, and what is in them
state() {
  docker run --rm --cap-add SYS_ADMIN -v "$1:/d:ro" "$TOOLS" sh -ec 'cd /d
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

  restic() { docker run --rm --network none "${options[@]}" -e RESTIC_PASSWORD=x -e RESTIC_REPOSITORY=/repo -v "$id-repo-$mac:/repo" "$@"; }
  restic "$RESTIC" init >/dev/null || fail "restic init, AppArmor $mac"
  restic -v "$id-src:/data/docker_data:ro" "$RESTIC" backup --quiet /data || fail "restic backup, AppArmor $mac"
  restic -v "$id-restored-$mac:/data/docker_data" "$RESTIC" restore latest --target / --include /data/docker_data >/dev/null || fail "restic restore, AppArmor $mac"
  same "$id-restored-$mac" "backed up and restored by restic with the profile, AppArmor $mac"

  docker run --rm -i --network none "${options[@]}" -v "$id-src:/data:ro" "$TAR" tar "${TAR_FLAGS[@]}" --sparse -czf - -C /data . |
    docker run --rm -i --network none "${options[@]}" -v "$id-copied-$mac:/data" "$TAR" tar "${TAR_FLAGS[@]}" -xzf - -C /data || fail "tar, AppArmor $mac"
  same "$id-copied-$mac" "copied by tar with the profile, AppArmor $mac"
done

# Why they have SYS_ADMIN at all
docker run --rm --network none -v "$id-src:/data:ro" "$TAR" tar "${TAR_FLAGS[@]}" -cf - -C /data . >"$tmp/without" 2>/dev/null || true
[ -s "$tmp/without" ] || fail "tar without SYS_ADMIN wrote nothing"
if grep -a -q 'trusted.overlay' "$tmp/without"; then fail "tar reads the overlay marks without SYS_ADMIN: the helpers do not need it"; fi
pass "without SYS_ADMIN the overlay marks are lost: the helpers need it"

echo -e "\n${GREEN}All seccomp checks passed${RESET}"
