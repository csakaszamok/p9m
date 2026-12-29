#!/usr/bin/env bash
# The disk quota trial: the root disk of an Ubuntu 24.04 server gets project quotas at one normal reboot, by a step in
# its initramfs before the disk is mounted. In a VM on a throwaway machine with KVM. Run as root.
set -uo pipefail
W=/vm; mkdir -p $W; cd $W || exit 1
apt-get -qq update; apt-get -qq install -y qemu-system-x86 qemu-utils cloud-image-utils >/dev/null || exit 1
U=https://cloud-images.ubuntu.com/noble/current; I=noble-server-cloudimg-amd64.img
curl -fsSO $U/$I && curl -fsS $U/SHA256SUMS | grep "[ *]$I\$" | sha256sum -c - || exit 1
qemu-img create -q -f qcow2 -b $I -F qcow2 vm.qcow2 30G
ssh-keygen -q -t ed25519 -N '' -f key
printf '#cloud-config\ndisable_root: false\nusers:\n  - name: root\n    ssh_authorized_keys: ["%s"]\n' "$(cat key.pub)" > user-data; cloud-localds seed.img user-data
qemu-system-x86_64 -enable-kvm -cpu host -smp 4 -m 4G -drive file=vm.qcow2,if=virtio -drive file=seed.img,if=virtio,format=raw \
  -nic user,model=virtio,hostfwd=tcp:127.0.0.1:2222-:22 -display none -serial file:serial.log -daemonize || exit 1
vm() { timeout "${T:-300}" ssh -i key -p 2222 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5 root@127.0.0.1 "$@"; }
up() { for i in $(seq 1 "$1"); do T=8 vm true 2>/dev/null && return 0; sleep 1; done; return 1; }
# again: a reboot, and the seconds until ssh answers with a new boot
again() { local b s=$SECONDS; b=$(vm cat /proc/sys/kernel/random/boot_id); vm systemctl reboot; for _ in $(seq 1 "$1"); do sleep 1; [ "$(T=8 vm cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo "$b")" != "$b" ] && { echo "back after $((SECONDS - s)) s"; return 0; }; done; echo "NOT back after $((SECONDS - s)) s"; return 1; }
up 180 || { tail -30 serial.log; exit 1; }
vm cloud-init status --wait >/dev/null
echo "=== before"; vm 'uname -r; findmnt -no SOURCE,FSTYPE,OPTIONS /; tune2fs -l $(findmnt -no SOURCE /) | grep -E "features|Inode size"; echo "quota_v2: $(modinfo -n quota_v2 2>&1)"; apt-cache depends linux-image-generic linux-image-virtual | grep -E "^linux|extra"'
echo "=== a reboot as it is"; again 180
echo "=== the step"
vm bash -s <<'IN'
export DEBIAN_FRONTEND=noninteractive
apt-get -qq update; apt-get -qq install -y quota "linux-modules-extra-$(uname -r)" >/dev/null 2>&1
echo "quota_v2 now: $(modinfo -n quota_v2 2>&1)"
mkdir /srv/many && cd /srv/many && seq 1 1000000 | xargs -n 2000 touch; echo "files: $(df -i / | awk 'END {print $3}')"
cat > /etc/initramfs-tools/hooks/p9m-quota <<'H'
#!/bin/sh
[ "$1" = prereqs ] && exit 0
. /usr/share/initramfs-tools/hook-functions
copy_exec /sbin/tune2fs
copy_exec /sbin/e2fsck
manual_add_modules quota_v2
H
cat > /etc/initramfs-tools/scripts/local-premount/p9m-quota <<'H'
#!/bin/sh
[ "$1" = prereqs ] && exit 0
. /scripts/functions
dev=$(resolve_device "$ROOT")
on=; tune2fs -l "$dev" | grep -q '^Filesystem features:.* project' && on=1
# A kernel without the module would leave the disk read-only: then the quotas go off, and the server starts as before
if modprobe quota_v2 2>/dev/null; then
  [ -n "$on" ] || out=$(tune2fs -O project -Q prjquota -E mount_opts=prjquota "$dev" 2>&1) || out="failed: $out"
elif [ -n "$on" ]; then
  out="no quota_v2 in this kernel, off: $(tune2fs -O ^project,^quota -E mount_opts= "$dev" 2>&1)"
fi
[ -z "$out" ] || echo "p9m-quota: $(echo "$out" | tr '\n' ' ')" > /dev/kmsg
exit 0
H
chmod 755 /etc/initramfs-tools/hooks/p9m-quota /etc/initramfs-tools/scripts/local-premount/p9m-quota
update-initramfs -u 2>&1 | tail -2; lsinitramfs /boot/initrd.img-$(uname -r) | grep -E "tune2fs|quota"
IN
echo "=== one reboot"; again 400 || tail -40 serial.log
vm bash -s <<'IN'
dmesg | grep -iE "p9m-quota|ext4|quota" | tail -12
findmnt -no SOURCE,FSTYPE,OPTIONS /; tune2fs -l $(findmnt -no SOURCE /) | grep -E "features|state|Mount options"; quotaon -Pp /
mkdir /srv/q; chattr -p 77 +P /srv/q; setquota -P 77 0 51200 0 0 /; echo "without CAP_SYS_RESOURCE:"
setpriv --bounding-set=-sys_resource dd if=/dev/zero of=/srv/q/a bs=1M count=100 conv=fsync 2>&1 | tail -3; repquota -Pn / | tail -4; df -h /srv/q
systemctl --failed --no-legend
IN
echo "=== a second reboot: nothing to do, still enforced"; again 180
vm 'dmesg | grep -c p9m-quota; quotaon -Pp /; rm /srv/q/a; setpriv --bounding-set=-sys_resource dd if=/dev/zero of=/srv/q/a bs=1M count=100 conv=fsync 2>&1 | tail -1'
echo "=== switched off by a kill, then started"; vm 'rm -f /srv/q/a; (cp -a /usr/share /srv/q/share 2>/dev/null; true) & sleep 2; echo b > /proc/sysrq-trigger' & sleep 6; up 240 && vm 'findmnt -no OPTIONS /; dmesg | grep -iE "ext4|orphan|recover" | tail -4; echo "count $(repquota -Pn / | grep "#77")"; du -sk /srv/q'
state='findmnt -no OPTIONS /; touch /srv/x && echo writable; tune2fs -l $(findmnt -no SOURCE /) | grep -E "features|Mount options"; systemctl --failed --no-legend; dmesg | grep -iE "p9m-quota|ext4_enable|remount" | tail -4; quotaon -Pp /; repquota -Pn / | grep "#77"; /usr/bin/lsattr -dp /srv/q'
echo "=== a kernel without the quota module: the step takes the quotas off"
vm 'f=$(modinfo -n quota_v2); mv "$f" /root/; depmod; update-initramfs -u 2>&1 | tail -3; sync'
echo "switched off by a kill while it writes: the step meets a disk that was not unmounted"
vm '(while :; do cp -r /usr/share/doc /srv/doc; rm -rf /srv/doc; done) >/dev/null 2>&1 & sleep 3; echo b > /proc/sysrq-trigger' & sleep 9; up 240; vm "$state"
echo "=== the module back: on again at the next reboot"
vm 'mv /root/quota_v2.ko.zst "/lib/modules/$(uname -r)/kernel/fs/quota/"; depmod; update-initramfs -u 2>&1 | tail -1'
again 150; vm "$state"
echo "=== the limit set again: does the number still hold it"
vm 'setquota -P 77 0 61440 0 0 /; dd if=/dev/zero of=/srv/q/c bs=1M count=100 conv=fsync 2>&1 | tail -1; repquota -Pn / | grep "#77"'
echo "=== is the disk whole: looked at with the machine off"
vm poweroff; for _ in $(seq 1 60); do pgrep -f vm.qcow2 >/dev/null || break; sleep 1; done; pgrep -f vm.qcow2 && echo "still on"
qemu-img convert -O raw vm.qcow2 vm.raw && l=$(losetup -fP --show vm.raw) && { e2fsck -fn "${l}p1" 2>&1 | tail -8; echo "e2fsck: ${PIPESTATUS[0]} (0: nothing wrong)"; losetup -d "$l"; }
grep -aiE "quota|ext4|read-only|emergency" serial.log | tail -12
exit 0
