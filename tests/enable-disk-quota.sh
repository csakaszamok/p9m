#!/usr/bin/env bash
# Test for scripts/enable-disk-quota.sh: the step at the server's start on image files, with the real tune2fs and a made-up
# modprobe; what it says of a file system; and whole runs with a made-up host. On a real server's disk:
# tests/enable-disk-quota-vm.sh. Needs e2fsprogs. Usage: bash tests/enable-disk-quota.sh
set -uo pipefail
cd "$(dirname "$0")/.."
RED='\033[0;31m'; GREEN='\033[0;32m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
PATH=$PATH:/usr/sbin:/sbin

# shellcheck source=../scripts/enable-disk-quota.sh
. scripts/enable-disk-quota.sh || fail "cannot source scripts/enable-disk-quota.sh"
set +e
pass "sourcing does not run it"

# --- The step. Its shell is the initramfs' own: sh here
mkdir "$tmp/bin"
UUID=11111111-2222-3333-4444-555555555555
cat > "$tmp/functions" <<IN
resolve_device() { case "\$1" in UUID=$UUID) echo "$tmp/data.img" ;; UUID=*) return 1 ;; *) echo "\$1" ;; esac; }
sleep() { :; }
modprobe() { [ "\$1" = quota_v2 ] && [ -e "$tmp/module" ]; }
IN
# step DISKS: the step on root.img and data.img; its words are in $tmp/kmsg
step() {
  quota_step "$1" | sed "s#^\. /scripts/functions#. '$tmp/functions'#; s#> /dev/kmsg#>> '$tmp/kmsg'#" > "$tmp/step"
  : > "$tmp/kmsg"
  ROOT=$tmp/root.img sh "$tmp/step" || fail "the step ended with $?"
}
features() { tune2fs -l "$1" | sed -n 's/^Filesystem features: *//p'; }
quotas() { # quotas IMAGE: on, off or a mix
  local f o
  f=" $(features "$1") "; o=$(tune2fs -l "$1" | sed -n 's/^Mount options: *//p')
  if [[ $f == *' project '* && $f == *' quota '* && $o == prjquota ]]; then echo on
  elif [[ $f != *' project '* && $f != *' quota '* && -z $o ]]; then echo off
  else echo "$f / $o"; fi
}
is() { [ "$1" = "$2" ] && pass "$3" || { cat "$tmp/kmsg"; fail "$3: '$1', not '$2'"; }; }
fresh() { rm -f "$tmp"/*.img; for i in root data; do truncate -s 64M "$tmp/$i.img"; done; mkfs.ext4 -q -L 'my project disk' "$tmp/root.img"; mkfs.ext4 -q -U $UUID "$tmp/data.img"; }
cut_power() { debugfs -w -R 'feature needs_recovery' "$1" >/dev/null 2>&1; [[ " $(features "$1") " == *' needs_recovery '* ]] || fail "the image has no unplayed journal"; }

fresh; touch "$tmp/module"; step root
is "$(quotas "$tmp/root.img")" on "a kernel with the module: the root's quotas go on, whatever its label"
is "$(quotas "$tmp/data.img")" off "another disk is left as it is"
cp "$tmp/root.img" "$tmp/before"; step root
cmp -s "$tmp/root.img" "$tmp/before" && [ ! -s "$tmp/kmsg" ] && pass "the next start changes nothing and says nothing" || fail "the next start: $(cat "$tmp/kmsg")"
step "root $UUID"; is "$(quotas "$tmp/data.img")" on "a second disk by its UUID"
step "99999999-0000 root"; grep -q 'UUID=99999999-0000 is not there' "$tmp/kmsg" && pass "a disk that is not there is named, and the start goes on" || fail "a missing disk: $(cat "$tmp/kmsg")"

rm "$tmp/module"; step "root $UUID"
is "$(quotas "$tmp/root.img") $(quotas "$tmp/data.img")" 'off off' "a kernel without the module: the quotas go off"
grep -q 'this kernel has no quota_v2, quotas off' "$tmp/kmsg" && pass "and the kernel's log says why" || fail "log: $(cat "$tmp/kmsg")"
step root; [ ! -s "$tmp/kmsg" ] && pass "without the module and without quotas: nothing" || fail "$(cat "$tmp/kmsg")"

touch "$tmp/module"; step root; cut_power "$tmp/root.img"; rm "$tmp/module"; step root
is "$(quotas "$tmp/root.img")" off "no module after a power cut: off too"
e2fsck -fn "$tmp/root.img" >/dev/null 2>&1; is $? 0 "and the file system is whole"

touch "$tmp/module"; cut_power "$tmp/root.img"; step root
is "$(quotas "$tmp/root.img")" off "after a power cut nothing is turned on"
grep -q 'go on at the next restart' "$tmp/kmsg" && pass "and it says when" || fail "log: $(cat "$tmp/kmsg")"
e2fsck -p "$tmp/root.img" >/dev/null 2>&1; step root; is "$(quotas "$tmp/root.img")" on "at the next start they go on"

quota_step root > "$tmp/s"; quota_hook > "$tmp/h"
sh "$tmp/s" prereqs && sh "$tmp/h" prereqs && pass "both answer prereqs, as initramfs-tools asks" || fail "prereqs"

# --- quota_state
fresh; plain=$(tune2fs -l "$tmp/data.img")
is "$(quota_state ext4 "$plain" rw,relatime)" can "ext4 as Ubuntu makes it"
is "$(quota_state ext4 "$(tune2fs -l "$tmp/root.img")" rw)" can "the label does not count"
step root; is "$(quota_state ext4 "$(tune2fs -l "$tmp/root.img")" rw)" on "after the step"
tune2fs -O quota "$tmp/data.img" >/dev/null 2>&1
no() { [[ $(quota_state "${@:2}") == "no "*"$1"* ]] && pass "refused: $1" || fail "refused for '$1': $(quota_state "${@:2}")"; }
no 'has quotas already' ext4 "$(tune2fs -l "$tmp/data.img")" rw
no 'has quotas already' ext4 "$plain" rw,usrjquota=aquota.user,jqfmt=vfsv1
fresh; tune2fs -E mount_opts=nodelalloc "$tmp/data.img" >/dev/null 2>&1; no '(nodelalloc)' ext4 "$(tune2fs -l "$tmp/data.img")" rw
rm "$tmp/data.img"; truncate -s 64M "$tmp/data.img"; mkfs.ext4 -q -I 128 "$tmp/data.img" 2>/dev/null; no 'inodes have 128 bytes' ext4 "$(tune2fs -l "$tmp/data.img")" rw
no 'it is btrfs' btrfs '' rw
is "$(quota_state xfs '' rw,noquota) $(quota_state xfs '' rw,prjquota)" 'xfs on' "XFS by its mount option"

# --- Whole runs, with a made-up host: quota_packages, main
host() ( # host ARGS: main; $tmp/ran: what it ran. K: the kernels, those in M have the module; IMAGE: the root's file system
  QUOTA_INITRAMFS=$tmp/etc QUOTA_HOOKS=$tmp/hooks QUOTA_BOOT=$tmp/boot QUOTA_GRUB=$tmp/grub
  id() { echo 0; }
  docker() { case "$*" in *DockerRootDir*) echo "$tmp/docker" ;; *) echo 'Ubuntu 24.04.5 LTS' ;; esac; }
  findmnt() { case "$*" in '-nrvo SOURCE /') echo "$tmp/root.img" ;; *) echo "${MOUNT:-$tmp/root.img ext4 / rw,relatime}" ;; esac; }
  modinfo() { case " $M " in *" $2 "*) echo "/lib/modules/$2/quota_v2.ko" ;; *) return 1 ;; esac; }
  dpkg-query() { printf '%s\n' "${METAS:-}"; }
  apt-cache() { case " $APT " in *" $2 "*) echo "Package: $2" ;; *) return 1 ;; esac; }
  apt-get() { echo "apt-get $*" >> "$tmp/ran"; [ "$1" != install ] || { touch "$tmp/boot/vmlinuz-6.8.0-155-generic" "$tmp/boot/initrd.img-6.8.0-155-generic"; [ -n "${STILL:-}" ] || M="$M 6.8.0-155-generic"; }; }
  update-initramfs() { echo "update-initramfs $*" >> "$tmp/ran"; }
  lsinitramfs() { echo "${LOST:-scripts/local-premount/p9m-disk-quota usr/sbin/tune2fs usr/sbin/e2fsck quota_v2.ko.zst}"; }
  [ -z "${DRACUT:-}" ] || dracut() { :; }
  main "$@"
)
new_host() { rm -rf "$tmp/etc" "$tmp/boot" "$tmp/grub" "$tmp/ran"; mkdir -p "$tmp/etc" "$tmp/boot" "$tmp/grub/grub.d" "$tmp/docker"; touch "$tmp/hooks" "$tmp/ran"; for k in $K; do touch "$tmp/boot/vmlinuz-$k" "$tmp/boot/initrd.img-$k"; done; }
ran() { cat "$tmp/ran"; }
STEP=$tmp/etc/scripts/local-premount/p9m-disk-quota HOOK=$tmp/etc/hooks/p9m-disk-quota
refused() { # refused WORDS: the run ended with 1, says WORDS, and changed nothing
  local out; out=$(host --yes 2>&1); local rc=$?
  [ $rc = 1 ] && [[ $out == *"$1"* ]] && [ ! -s "$tmp/ran" ] && [ ! -e "$STEP" ] && pass "refused, nothing changed: $1" || fail "'$1' (exit $rc, ran: $(ran)): $out"
}
fresh; APT='' K='6.8.0-100-generic 6.8.0-99-generic' M='6.8.0-100-generic'

new_host; out=$(host --yes 2>&1) || fail "a server with the module: $out"
[ "$(ran)" = 'update-initramfs -u -k all' ] && [ -x "$STEP" ] && [ -x "$HOOK" ] && grep -qx 'DISKS="root"' "$STEP" && pass "with the module: the step goes into every kernel's initramfs, no package" || fail "ran: $(ran)"
[[ $out == *'Restart the server when it suits you'* ]] && pass "and it does not restart the server itself" || fail "$out"
is "$(quotas "$tmp/root.img")" off "the disk is not touched before the restart"
step root; : > "$tmp/ran"; out=$(host --yes 2>&1); [ $? = 0 ] && [[ $out == *'Nothing to do'* ]] && [ ! -s "$tmp/ran" ] && pass "once they are on: nothing to do" || fail "again: $out $(ran)"
M=''; APT='linux-modules-extra-6.8.0-100-generic'; out=$(host --yes 2>&1) || fail "on, and a kernel without the module: $out"
[[ $(ran) == *'install'*'linux-modules-extra-6.8.0-100-generic'* ]] && pass "on, but the next kernel has no module: it is installed" || fail "$(ran)"

fresh; K='6.8.0-100-generic' M='' APT='linux-image-generic linux-image-generic-hwe-24.04 linux-modules-extra-6.8.0-100-generic linux-modules-extra-aws'
METAS=$'ii linux-image-virtual\nii linux-virtual\nrc linux-image-virtual-hwe-24.04'
new_host; out=$(host --yes 2>&1) || fail "a virtual server: $out"
grep -q 'install .* linux-image-generic linux-modules-extra-6.8.0-100-generic$' "$tmp/ran" && [ "$(tail -1 "$tmp/ran")" = 'update-initramfs -u -k all' ] && pass "a virtual server's small kernel: the generic one, which later updates keep" || fail "ran: $(ran)"
new_host; STILL=1 out=$(STILL=1 host --yes 2>&1); [ $? = 1 ] && [[ $out == *'still has no module'* ]] && [ ! -e "$STEP" ] && pass "a package that does not bring it: no step" || fail "$out"
K=6.8.0-1018-aws; new_host; host --yes >/dev/null 2>&1; grep -q 'install .* linux-modules-extra-aws$' "$tmp/ran" && pass "a cloud's own kernel: its own package" || fail "ran: $(ran)"
APT=''; new_host; refused 'apt knows no package with it'

K='6.8.0-100-generic' M=$K; new_host
DRACUT=1 refused 'initramfs-tools'
MOUNT="/dev/sda1 btrfs / rw" refused 'it is btrfs'
MOUNT="/dev/sda1 xfs / rw,noquota" refused 'rootflags=prjquota'
MOUNT="/dev/sdb1 xfs /data rw,noquota" refused '/etc/fstab'
echo 'GRUB_FORCE_PARTUUID=abc' > "$tmp/grub/grub.d/40.cfg"; refused GRUB_FORCE_PARTUUID
echo '# GRUB_FORCE_PARTUUID=abc' > "$tmp/grub/grub.d/40.cfg"; host --yes >/dev/null 2>&1 && pass "a line that is only a comment does not count" || fail "a comment in grub.d"
new_host; out=$(LOST=nothing host --yes 2>&1); [ $? = 1 ] && [[ $out == *'Do not restart the server'* ]] && pass "an initramfs without the step: it says not to restart" || fail "$out"
new_host; out=$(host < /dev/null 2>&1); rc=$?
if [ $rc = 1 ] && [ ! -e "$STEP" ] && [ ! -s "$tmp/ran" ]; then pass "without --yes and without a terminal: nothing"; else fail "no terminal (exit $rc): $out"; fi
echo "all passed"
