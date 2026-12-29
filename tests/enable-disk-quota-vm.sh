#!/usr/bin/env bash
# Test for scripts/enable-disk-quota.sh on whole servers: a VM with Docker's data on a second ext4 disk, whose two disks get
# project quotas at one restart. Run as root on a throwaway machine with KVM (.github/workflows/disk-quota.yml).
#   SYSTEM=noble|jammy|trixie PART=on|no-module bash tests/enable-disk-quota-vm.sh
# on: they go on, limit, and stay through restarts and a power cut. no-module: a kernel without quota_v2 and a power cut
# at once: the server starts with writable disks; with the module back the quotas go on again
set -uo pipefail
cd "$(dirname "$0")/.." || exit 1
REPO=$PWD SYSTEM=${SYSTEM:-noble} PART=${PART:-on}
case "$PART" in on|no-module) ;; *) echo "PART is on or no-module"; exit 2 ;; esac
case "$SYSTEM" in
  noble|jammy) url=https://cloud-images.ubuntu.com/$SYSTEM/current; image=$SYSTEM-server-cloudimg-amd64.img sums=SHA256SUMS sum=sha256sum ;;
  trixie) url=https://cloud.debian.org/images/cloud/trixie/latest; image=debian-13-generic-amd64.qcow2 sums=SHA512SUMS sum=sha512sum ;;
  *) echo "SYSTEM is noble, jammy or trixie"; exit 2 ;;
esac
RED='\033[0;31m'; GREEN='\033[0;32m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; T=20 vm 'dmesg | grep -iE "p9m-disk-quota|ext4|quota" | tail -20' 2>/dev/null; tail -25 "$W/serial.log" 2>/dev/null; exit 1; }
W=$(mktemp -d); cd "$W" || exit 1

apt-get -qq update && apt-get -qq install -y qemu-system-x86 qemu-utils cloud-image-utils >/dev/null || fail "no QEMU"
curl -fsSLO "$url/$image" && curl -fsSL "$url/$sums" | grep "[ *]$image\$" | $sum -c - || fail "the system's image"
qemu-img create -q -f qcow2 -b "$image" -F qcow2 root.qcow2 20G && qemu-img create -q -f qcow2 data.qcow2 10G || fail "the disks"
ssh-keygen -q -t ed25519 -N '' -f key
printf '#cloud-config\ndisable_root: false\nusers:\n  - name: root\n    ssh_authorized_keys: ["%s"]\n' "$(cat key.pub)" > user-data
cloud-localds seed.img user-data
qemu-system-x86_64 -enable-kvm -cpu host -smp 4 -m 4G -drive file=root.qcow2,if=virtio -drive file=data.qcow2,if=virtio \
  -drive file=seed.img,if=virtio,format=raw -nic user,model=virtio,hostfwd=tcp:127.0.0.1:2222-:22 -display none \
  -serial file:serial.log -pidfile pid -daemonize || fail "the VM did not start"
vm() { timeout "${T:-300}" ssh -i key -p 2222 -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=5 root@127.0.0.1 "$@"; }
boot_id() { T=8 vm cat /proc/sys/kernel/random/boot_id 2>/dev/null; }
# started WAS: waits for a start other than WAS
started() { local now; for _ in $(seq 1 180); do now=$(boot_id) && [ -n "$now" ] && [ "$now" != "$1" ] && return 0; sleep 1; done; fail "the server did not start"; }
restart() { local was; was=$(boot_id); vm systemctl reboot; started "$was"; }
# As a power cut: while both disks are written to, no unmount and no sync
cut_power() {
  local was; was=$(boot_id)
  T=20 vm 'for d in /srv /data; do (while :; do cp -r /usr/share/doc $d/doc; rm -r $d/doc; done) >/dev/null 2>&1 & done; sleep 4; echo b > /proc/sysrq-trigger' &
  sleep 5; started "$was"
}
# What check-host.sh says under Disk
says() { vm 'cd /root/p9m && bash check-host.sh 2>&1' | sed 's/\x1b\[[0-9;]*m//g' | awk '/^Disk$/ { on = 1; next } on && /^[^ ]/ { on = 0 } on'; }
expect() { local out; out=$(says); [[ $out == *"$1"* ]] && pass "check-host.sh: $1" || fail "check-host.sh does not say '$1': $out"; }
healthy() { # both disks can be written to, and nothing failed at the start
  vm 'touch /srv/x /data/x && rm /srv/x /data/x && [ -z "$(systemctl --failed --no-legend)" ] && docker info >/dev/null' && pass "$1: both disks can be written to, Docker runs, nothing failed" || fail "$1: $(vm 'findmnt /; findmnt /data; systemctl --failed --no-legend' 2>&1)"
}
quotas() { vm 'for d in / /data; do t=$(tune2fs -l $(findmnt -nvo SOURCE $d)); case "$t" in *"Mount options:            prjquota"*) printf "on " ;; *) printf "off " ;; esac; done'; }
are() { local now; now=$(quotas); [ "$now" = "$1 $1 " ] && pass "$2: the quotas are $1 on both disks" || fail "$2: the quotas are: $now"; }
# A folder of 50 MB on each disk is full after 50 MB, for a process with a sandbox's rights
holds() {
  local got
  got=$(vm 'for d in /srv /data; do rm -f $d/limited/a; setpriv --bounding-set=-sys_resource dd if=/dev/zero of=$d/limited/a bs=1M count=80 conv=fsync 2>/dev/null; du -sm $d/limited | cut -f1; done' | paste -sd' ' -)
  [[ $got =~ ^(49|50|51)\ (49|50|51)$ ]] && pass "$1: a folder with a limit of 50 MB stops there on both disks" || fail "$1: written, MB: $got"
}

started ''; vm cloud-init status --wait >/dev/null
vm bash -s <<'IN' || fail "the server's setup"
set -e
export DEBIAN_FRONTEND=noninteractive
mkfs.ext4 -q /dev/vdb; mkdir -p /data /etc/docker /root/p9m/scripts /root/p9m/opt/sandboxes
echo "UUID=$(blkid -o value -s UUID /dev/vdb) /data ext4 defaults 0 2" >> /etc/fstab; mount /data
echo '{"data-root":"/data/docker"}' > /etc/docker/daemon.json
cli=; ! grep -q '^ID=debian' /etc/os-release || cli=docker-cli # a package of its own there
apt-get -qq update; apt-get -qq install -y --no-install-recommends docker.io $cli quota >/dev/null 2>&1
docker info --format '{{.DockerRootDir}}'; uname -r
IN
tar -C "$REPO" -c docker-compose.yml check-host.sh scripts/enable-disk-quota.sh | vm tar -C /root/p9m -x || fail "the scripts"
are off "a new server"; expect 'no project quotas on'
# Several hundred MB of packages, and Ubuntu's servers can be slow
T=1200 vm 'cd /root/p9m && bash scripts/enable-disk-quota.sh --yes' && pass "the script ran" || fail "the script"
are off "before the restart"; expect 'prepared on'
restart
are on "after one restart"; healthy "after one restart"; expect 'project quotas are on'
vm 'dmesg | grep p9m-disk-quota'
vm 'for d in / /data; do f=${d%/}/limited; [ $d != / ] || f=/srv/limited; mkdir $f; chattr -p 77 +P $f; setquota -P 77 0 51200 0 0 $d; done' || fail "a limit cannot be set"
holds "after one restart"

if [ "$PART" = on ]; then
  out=$(vm 'cd /root/p9m && bash scripts/enable-disk-quota.sh' 2>&1) && [[ $out == *'Nothing to do'* ]] && pass "the script again: nothing to do" || fail "again: $out"
  restart; are on "after a second restart"; holds "after a second restart"
  cut_power; are on "after a power cut"; healthy "after a power cut"; holds "after a power cut"
else
  vm bash -s <<'IN' || fail "the module cannot be taken out"
mkdir /root/away
for k in /lib/modules/*; do
  f=$(find "$k" -name 'quota_v2.ko*'); [ -n "$f" ] || continue
  mkdir "/root/away/${k##*/}"; echo "$f" > "/root/away/${k##*/}/at"; mv "$f" "/root/away/${k##*/}/"; depmod "${k##*/}"
done
update-initramfs -u -k all
for i in /boot/initrd.img-*; do ! lsinitramfs "$i" | grep quota_v2 || exit 1; done
echo kept > /srv/kept; echo kept > /data/kept; sync
IN
  pass "no kernel here has the module any more"
  expect 'has no quota module: the quotas go off at the next restart'
  cut_power
  vm 'dmesg | grep p9m-disk-quota'
  [ "$(vm 'dmesg | grep -c "p9m-disk-quota.*recovering journal"')" -ge 1 ] && pass "the disk was not unmounted before this start" || fail "no journal was played: the power cut was none"
  are off "a power cut, and a kernel without the module"; healthy "a power cut, and a kernel without the module"
  [ "$(vm 'cat /srv/kept /data/kept' | paste -sd' ' -)" = 'kept kept' ] && pass "what was on the disks is there" || fail "files are gone"
  vm 'for a in /root/away/*; do mv "$a"/quota_v2.ko* "$(cat "$a/at")"; depmod "${a##*/}"; done; update-initramfs -u -k all' || fail "the module cannot be put back"
  restart; are on "the module back"; healthy "the module back"
fi

vm poweroff; for _ in $(seq 1 60); do kill -0 "$(cat pid 2>/dev/null)" 2>/dev/null || break; sleep 1; done
kill -0 "$(cat pid 2>/dev/null)" 2>/dev/null && fail "the server does not switch off"
for disk in root data; do
  qemu-img convert -O raw $disk.qcow2 $disk.raw && loop=$(losetup -fP --show $disk.raw) || fail "the $disk disk cannot be looked at"
  part=$loop; [ $disk = data ] || part=${loop}p1
  out=$(e2fsck -fn "$part" 2>&1); rc=$?; losetup -d "$loop"
  [ $rc = 0 ] && pass "the $disk disk is whole, looked at from outside" || fail "the $disk disk: $out"
done
echo "all passed"
