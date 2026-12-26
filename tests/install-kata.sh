#!/usr/bin/env bash
# Test for scripts/install-kata.sh: kata_edit_config hardens a Kata config, and a second run changes nothing.
# The real install (root, systemd, KVM) runs in the kata CI workflow.
# Usage: bash tests/install-kata.sh
set -euo pipefail
cd "$(dirname "$0")/.."
RED='\033[0;31m'; GREEN='\033[0;32m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

# shellcheck source=../scripts/install-kata.sh
. scripts/install-kata.sh
pass "sourcing does not run the installer"

# A minimal stand-in for the shipped configuration-clh-runtime-rs.toml
cfg=$tmp/configuration-clh-runtime-rs.toml
cat > "$cfg" <<'EOF'
[hypervisor.cloud-hypervisor]
path = "/opt/kata/bin/cloud-hypervisor"
enable_annotations = ["enable_iommu", "virtio_fs_extra_args"]
default_memory = 2048
virtio_fs_extra_args = ["--thread-pool-size=1", "-o", "announce_submounts"]

[runtime]
#static_sandbox_resource_mgmt = true
sandbox_cgroup_only = false
EOF

kata_edit_config "$cfg" >/dev/null
cp "$cfg" "$tmp/first"
kata_edit_config "$cfg" >/dev/null
cmp -s "$cfg" "$tmp/first" && pass "second run changes nothing" || fail "second run changed the file: $(diff "$tmp/first" "$cfg")"

[ "$(grep -c -- '--modcaps' "$cfg")" -eq 1 ] || fail "--modcaps count: $(grep -c -- '--modcaps' "$cfg")"
grep -q -- '"--modcaps=-mknod:-setfcap"' "$cfg" && pass "one --modcaps=-mknod:-setfcap" || fail "no --modcaps=-mknod:-setfcap"
[ "$(grep -c -- '--xattrmap=:map::user.virtiofs.:' "$cfg")" -eq 1 ] && pass "one --xattrmap" || fail "--xattrmap count"
grep -qx 'virtio_fs_extra_args = \["--xattr", "--xattrmap=:map::user.virtiofs.:", "--modcaps=-mknod:-setfcap", "--thread-pool-size=1", "-o", "announce_submounts"\]' "$cfg" \
  && pass "virtio_fs_extra_args: the three hardening args first, the shipped ones kept" || fail "virtio_fs_extra_args: $(grep '^virtio_fs_extra_args' "$cfg")"
grep -qx 'default_memory = 512' "$cfg" && pass "default_memory = 512" || fail "default_memory"
grep -qx 'static_sandbox_resource_mgmt = false' "$cfg" && pass "static_sandbox_resource_mgmt = false" || fail "static_sandbox_resource_mgmt"
grep -qx 'sandbox_cgroup_only = true' "$cfg" && pass "sandbox_cgroup_only = true" || fail "sandbox_cgroup_only"
grep -qx 'enable_annotations = \["enable_iommu"\]' "$cfg" && pass 'enable_annotations = ["enable_iommu"]' || fail "enable_annotations: $(grep '^enable_annotations' "$cfg")"

# Older hardening args (another --modcaps, a different xattrmap) are replaced, not added to; virtio_fs_daemon goes too
cat > "$cfg" <<'EOF'
[hypervisor.cloud-hypervisor]
enable_annotations = ["virtio_fs_daemon", "enable_iommu", "virtio_fs_extra_args"]
default_memory = 2048
virtio_fs_extra_args = ["--modcaps=+sys_admin", "--xattr", "--thread-pool-size=1", "--xattrmap=:prefix:all::user.x.:"]

[runtime]
sandbox_cgroup_only = true
EOF
kata_edit_config "$cfg" >/dev/null
grep -qx 'virtio_fs_extra_args = \["--xattr", "--xattrmap=:map::user.virtiofs.:", "--modcaps=-mknod:-setfcap", "--thread-pool-size=1"\]' "$cfg" \
  && pass "earlier --xattr, --xattrmap and --modcaps entries replaced" || fail "virtio_fs_extra_args: $(grep '^virtio_fs_extra_args' "$cfg")"
grep -qx 'enable_annotations = \["enable_iommu"\]' "$cfg" && pass "virtio_fs_daemon dropped from enable_annotations" || fail "enable_annotations: $(grep '^enable_annotations' "$cfg")"
# No static_sandbox_resource_mgmt line at all: added under [runtime]
sed -n '/^\[runtime\]/,$p' "$cfg" | grep -qx 'static_sandbox_resource_mgmt = false' && pass "static_sandbox_resource_mgmt added under [runtime]" || fail "static_sandbox_resource_mgmt not added"

# A second --modcaps on the same line overrides the first in virtiofsd: the verification counts occurrences, not lines
cat > "$cfg" <<'EOF'
enable_annotations = ["enable_iommu"]
default_memory = 512
virtio_fs_extra_args = ["--xattr", "--xattrmap=:map::user.virtiofs.:", "--modcaps=-mknod:-setfcap", "--modcaps=+mknod"]
static_sandbox_resource_mgmt = false
sandbox_cgroup_only = true
EOF
if kata_verify_config "$cfg" 2>/dev/null; then fail "two --modcaps on one line must fail the verification"; fi
pass "two --modcaps on one line fail the verification"
sed -i 's/, "--modcaps=+mknod"//' "$cfg"
kata_verify_config "$cfg" && pass "the same config with one --modcaps passes" || fail "one --modcaps must pass"

# No /opt/kata yet (a fresh host): the shim lookup returns nothing instead of aborting the script under set -e
shim=$(kata_find_shim "$tmp/no-kata")
[ -z "$shim" ] && pass "fresh host: no shim, no abort" || fail "shim on a fresh host: $shim"
mkdir -p "$tmp/kata/runtime-rs/bin" && touch "$tmp/kata/runtime-rs/bin/containerd-shim-kata-v2"
[ "$(kata_find_shim "$tmp/kata")" = "$tmp/kata/runtime-rs/bin/containerd-shim-kata-v2" ] && pass "the runtime-rs shim found" || fail "shim not found"

# A config the edits cannot complete (no virtio_fs_extra_args) fails instead of passing silently
printf '[hypervisor.cloud-hypervisor]\ndefault_memory = 2048\n[runtime]\nsandbox_cgroup_only = true\n' > "$cfg"
if kata_edit_config "$cfg" >/dev/null 2>&1; then fail "a config without virtio_fs_extra_args must fail"; fi
pass "a config the edits cannot complete fails"

# The VMs' shared files under /run/kata-containers: closed to other users now, and after a reboot through tmpfiles.d
mkdir -p "$tmp/run/kata-containers" && chmod 755 "$tmp/run/kata-containers"
kata_private_run_dir "$tmp/tmpfiles.d/kata-containers.conf" "$tmp/run/kata-containers"
[ "$(cat "$tmp/tmpfiles.d/kata-containers.conf")" = "d $tmp/run/kata-containers 0750 root root -" ] \
  && pass "tmpfiles.d keeps /run/kata-containers at 0750" || fail "tmpfiles.d: $(cat "$tmp/tmpfiles.d/kata-containers.conf")"
[ "$(stat -c %a "$tmp/run/kata-containers")" = 750 ] && pass "/run/kata-containers is 0750 now" || fail "mode $(stat -c %a "$tmp/run/kata-containers")"
kata_private_run_dir "$tmp/tmpfiles.d/kata-containers.conf" "$tmp/run/new"
[ "$(stat -c %a "$tmp/run/new")" = 750 ] && pass "made with 0750 when missing" || fail "missing dir: mode $(stat -c %a "$tmp/run/new")"

# The mounts under Docker's data root a plain self-bind would hide: a running container's own mounts (overlay merged
# dirs, shm) do not count, nor the data root itself, nor a sibling whose name only starts the same
mounts='/ ext4
/var/lib/docker ext4
/var/lib/docker-old ext4
/var/lib/docker/overlay2/abc123/merged overlay
/var/lib/docker/containers/abc123/mounts/shm tmpfs
/var/lib/docker/volumes xfs
/var/lib/docker/overlay2 ext4
/var/lib/containerd ext4'
subs=$(kata_submounts /var/lib/docker <<< "$mounts")
[ "$subs" = "$(printf '/var/lib/docker/volumes\n/var/lib/docker/overlay2')" ] \
  && pass "submounts: a separate volumes and overlay2 found, the containers' own mounts left out" || fail "submounts: $subs"
[ -z "$(kata_submounts /var/lib/containerd <<< "$mounts")" ] && pass "no submounts under /var/lib/containerd" || fail "containerd submounts"
# A volume that is itself an overlay at a merged-like path is still a submount when it is not overlay
subs=$(kata_submounts /var/lib/docker <<< '/var/lib/docker/overlay2/x/merged ext4')
[ "$subs" = /var/lib/docker/overlay2/x/merged ] && pass "a non-overlay mount at a merged path counts" || fail "merged path: $subs"
# Docker's containerd image store mounts a running container's rootfs at <root>/rootfs/<snapshotter>/<id>: not listed;
# a separate volumes disk next to it still is
mounts='/var/lib/docker/rootfs/overlayfs/0123abcd overlay
/var/lib/docker/rootfs/overlayfs/4567ef01 overlay
/var/lib/docker/volumes ext4'
subs=$(kata_submounts /var/lib/docker <<< "$mounts")
[ "$subs" = /var/lib/docker/volumes ] && pass "containerd store: running containers' rootfs left out, volumes listed" || fail "containerd store: $subs"
subs=$(kata_submounts /var/lib/docker <<< '/var/lib/docker/rootfs/overlayfs/x ext4')
[ "$subs" = /var/lib/docker/rootfs/overlayfs/x ] && pass "a non-overlay mount under rootfs counts" || fail "rootfs non-overlay: $subs"

# The release is checked before anything of it is unpacked
pinned=KATA_SHA256_${KATA_VERSION//./_}_amd64
[[ "$(kata_sum amd64)" =~ ^[0-9a-f]{64}$ ]] && [ "$(kata_sum amd64)" = "${!pinned}" ] && [ "$(kata_sum arm64)" != "$(kata_sum amd64)" ] \
  && pass "the pinned release has its own SHA-256 for amd64 and arm64" || fail "the pinned sums"
other=$(printf 'a%.0s' {1..64})
rc=0; KATA_SHA256=$other kata_sum amd64 >/dev/null || rc=$?
[ $rc = 2 ] && [ "$(KATA_SHA256=${!pinned} kata_sum amd64)" = "${!pinned}" ] && pass "KATA_SHA256 that is not the pinned release's sum: refused" || fail "another sum for the pinned release: $rc"
(KATA_VERSION=9.9.9; ! kata_sum amd64 >/dev/null) && pass "another version without KATA_SHA256: no sum" || fail "another version without a sum"
[ "$(KATA_VERSION=9.9.9 KATA_SHA256=$other kata_sum amd64)" = "$other" ] && pass "another version: its sum from KATA_SHA256" || fail "KATA_SHA256 not taken"
for bad in "" skip abc "${other}0"; do (KATA_VERSION=9.9.9 KATA_SHA256=$bad; ! kata_sum amd64 >/dev/null) || fail "KATA_SHA256='$bad' was taken"; done
pass "KATA_SHA256 that is no SHA-256 is not taken"

# "installed" is this very version
shim=$tmp/shim
says() { printf '#!/bin/sh\necho "%s"\n' "$1" > "$shim"; chmod +x "$shim"; }
for line in 'containerd shim: version: 4.3.1, commit: abc' 'version 4.3.1' 'kata 4.3.1.'; do says "$line"; kata_is_version "$shim" 4.3.1 || fail "not taken as 4.3.1: $line"; done
for line in 'version 14.3.1' 'version 4.3.10' 'version 4.3.1-rc0' 'version 4.3.1.1' 'version 4x3x1'; do says "$line"; ! kata_is_version "$shim" 4.3.1 || fail "taken as 4.3.1: $line"; done
says 'version 4.3.1'; ! kata_is_version "$shim" 4.3 || fail "4.3 is not 4.3.1"
! kata_is_version "" 4.3.1 || fail "no shim is no version"
pass "installed only with exactly the version"

curl() { echo "$4" >> "$tmp/urls"; printf 'release' > "$3"; }
# the archive's ./opt/kata, unpacked where it is told to; broken: it stops half way
broken=false
tar() { echo "$*" >> "$tmp/tar.log"; local to=${!#}; mkdir -p "$to/opt/kata/bin"; echo new > "$to/opt/kata/bin/shim"; ! $broken; }
good=$(printf 'release' | sha256sum | cut -d' ' -f1)
root=$tmp/root; mkdir -p "$root/opt/kata"; echo old > "$root/opt/kata/old"
if out=$(kata_release amd64 "$other" "$root" 2>&1); then fail "a download with another sum must be refused"; fi
grep -qF "the download's SHA-256 is not that of Kata $KATA_VERSION: refused" <<< "$out" && [ ! -e "$tmp/tar.log" ] && [ -e "$root/opt/kata/old" ] \
  && pass "another sum: refused, nothing unpacked" || fail "another sum: $out"
broken=true
if kata_release amd64 "$good" "$root" >/dev/null 2>&1; then fail "an unpack that broke off must fail"; fi
[ -e "$root/opt/kata/old" ] && [ ! -e "$root/opt/kata/bin" ] && [ ! -e "$root/opt/kata.new" ] \
  && pass "an unpack that broke off leaves /opt/kata as it was" || fail "a broken unpack: $(find "$root")"
broken=false
kata_release amd64 "$good" "$root" >/dev/null && [ "$(cat "$root/opt/kata/bin/shim")" = new ] && [ ! -e "$root/opt/kata/old" ] && [ "$(ls "$root/opt")" = kata ] \
  && pass "the right sum: unpacked beside, then renamed to /opt/kata" || fail "the right sum: $(find "$root")"
kata_release amd64 "$good" "$tmp/fresh" >/dev/null && [ -e "$tmp/fresh/opt/kata/bin/shim" ] && pass "also on a host without Kata" || fail "fresh host"
grep -q -- '--no-same-owner' "$tmp/tar.log" && pass "without the archive's owners" || fail "tar: $(cat "$tmp/tar.log")"
grep -qx "https://github.com/kata-containers/kata-containers/releases/download/$KATA_VERSION/kata-static-$KATA_VERSION-amd64.tar.zst" "$tmp/urls" \
  && pass "from the release page" || fail "url: $(cat "$tmp/urls")"
curl() { return 22; }
rm -f "$tmp/tar.log"
if kata_release amd64 "$good" "$root" >/dev/null 2>&1 || [ -e "$tmp/tar.log" ]; then fail "a failed download must unpack nothing"; fi
pass "a failed download unpacks nothing"
unset -f curl tar
# As root, tar would give the files the archive's owner (run as root, this shows it)
mkdir -p "$tmp/made/opt/kata"; echo x > "$tmp/made/opt/kata/shim"
tar --owner=1234 --group=1234 --zstd -cf "$tmp/kata.tar.zst" -C "$tmp/made" .
curl() { cp "$tmp/kata.tar.zst" "$3"; }
good=$(sha256sum "$tmp/kata.tar.zst" | cut -d' ' -f1)
kata_release amd64 "$good" "$tmp/owned" >/dev/null && [ "$(stat -c %u "$tmp/owned/opt/kata" "$tmp/owned/opt/kata/shim" | sort -u)" = "$(id -u)" ] \
  && pass "the files are the installer's, not the archive's owner's" || fail "owner: $(ls -lnR "$tmp/owned")"
# A default ACL on /opt (as GitHub's runners have) counts instead of the umask
mkdir -p "$tmp/open/opt"
if command -v setfacl >/dev/null && setfacl -d -m u::rwx,g::rwx,o::rwx "$tmp/open/opt" 2>/dev/null; then
  mkdir "$tmp/open/opt/control"; [ "$(stat -c %a "$tmp/open/opt/control")" = 777 ] || fail "the control: a new folder there is $(stat -c %a "$tmp/open/opt/control"), not 777"
  # An archive that does not name its folders: tar makes them, with the mode of a new folder there
  tar --zstd -cf "$tmp/kata.tar.zst" -C "$tmp/made" opt/kata/shim
  good=$(sha256sum "$tmp/kata.tar.zst" | cut -d' ' -f1)
  (tar() { stat -c %a "$tmp/open/opt/kata.new" > "$tmp/unpacking"; command tar "$@"; }; kata_release amd64 "$good" "$tmp/open") >/dev/null && [ -d "$tmp/open/opt/kata" ] && [ -z "$(find "$tmp/open/opt/kata" ! -type l -perm /022)" ] \
    && pass "nobody else can write there, below an /opt open to all" || fail "open to others: $(find "$tmp/open/opt/kata" -perm /022 -exec stat -c '%a %n' {} +)"
  [ "$(cat "$tmp/unpacking")" = 700 ] && pass "while it is unpacked the new folder is the installer's alone" || fail "its mode while unpacking: $(cat "$tmp/unpacking")"
else echo "skipped: no default ACL can be set here"; fi
unset -f curl

# main's own refusals: nothing downloaded, nothing changed
log=$tmp/main.log
pkg=$tmp/no-package.toml
refused() { # refused ARCH ARGS...: main's output; anything it ran that changes or downloads is in $log
  local machine=$1; shift;rm -f "$log"
  (
    KATA_KVM=$tmp
    KATA_PACKAGE_CONFIG=$pkg
    id() { echo 0; }; uname() { echo "$machine"; }; kata_find_shim() { :; }
    for c in docker systemctl curl apt-get tar mount modprobe; do eval "$c() { echo $c >> \"$log\"; return 1; }"; done
    main "$@"
  ) 2>&1
}
if out=$(refused aarch64); then fail "clh on aarch64 must be refused"; fi
grep -q -- '--hypervisor qemu' <<< "$out" && [ ! -e "$log" ] && pass "aarch64 with clh: refused before any download, naming --hypervisor qemu" || fail "aarch64: $out $(cat "$log" 2>/dev/null)"
if out=$(KATA_VERSION=9.9.9 refused x86_64); then fail "another version without a sum must be refused"; fi
grep -q 'no SHA-256 for Kata 9.9.9' <<< "$out" && [ ! -e "$log" ] && pass "no sum: refused, nothing downloaded or changed" || fail "no sum: $out"
if out=$(KATA_SHA256=$other refused x86_64); then fail "another sum for the pinned release must be refused"; fi
grep -q 'KATA_SHA256 is not the SHA-256' <<< "$out" && [ ! -e "$log" ] && pass "another sum for the pinned release: refused, nothing changed" || fail "other sum: $out"

# A config of a package's own is read instead of the installed one: refused, and left where it is
pkg=$tmp/usr-share-configuration.toml; echo theirs > "$pkg"
if out=$(refused x86_64); then fail "a package's Kata config must be refused"; fi
grep -qF "$pkg" <<< "$out" && grep -q 'package' <<< "$out" && [ ! -e "$log" ] && [ "$(cat "$pkg")" = theirs ] \
  && pass "a package's Kata config: refused by its name, nothing changed, the file kept" || fail "package config: $out"
