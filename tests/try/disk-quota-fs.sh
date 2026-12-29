#!/usr/bin/env bash
# The disk quota trial: XFS, and what ext4's counting costs. Run as root on a throwaway machine.
set -uo pipefail
apt-get -qq update; apt-get -qq install -y quota xfsprogs >/dev/null || exit 1; modprobe quota_v2; uname -r
gcc -O1 -static -o /tmp/fsx tests/try/fsx.c || exit 1
low() { setpriv --bounding-set=-sys_resource "$@" 2>&1; }
echo "=== XFS"
truncate -s 5G /x.img; mkfs.xfs -q /x.img; mkdir -p /srv/x; mount -o loop /x.img /srv/x
echo "added by a remount: $(mount -o remount,prjquota /srv/x 2>&1; findmnt -no OPTIONS /srv/x)"; umount /srv/x; mount -o loop,prjquota /x.img /srv/x; findmnt -no OPTIONS /srv/x
mkdir /srv/x/a; chattr -p 77 +P /srv/x/a; setquota -P 77 0 51200 0 0 /srv/x; low dd if=/dev/zero of=/srv/x/a/f bs=1M count=100 conv=fsync | tail -3
echo "root with every right: $(dd if=/dev/zero of=/srv/x/a/g bs=1M count=100 conv=fsync 2>&1 | tail -1)"
echo "another user namespace: $(unshare -Ur /tmp/fsx set /srv/x/a 0; unshare -Ur /tmp/fsx noinherit /srv/x/a; /tmp/fsx get /srv/x/a)"; df -h /srv/x/a; repquota -Pn /srv/x | tail -3
echo "=== the price on ext4: many small files, three times each, in turn"
tar -C /usr -cf /dev/shm/t.tar share/doc include 2>/dev/null; tar -tf /dev/shm/t.tar | wc -l; ls -la /dev/shm/t.tar
for k in off on; do truncate -s 20G /e-$k.img; mkfs.ext4 -q -E lazy_itable_init=0,lazy_journal_init=0 /e-$k.img; mkdir -p /srv/$k; done
tune2fs -O project -Q prjquota /e-on.img; mount -o loop /e-off.img /srv/off; mount -o loop,prjquota /e-on.img /srv/on; quotaon -Pp /srv/on
mkdir /srv/on/d /srv/off/d; chattr -p 77 +P /srv/on/d; setquota -P 77 0 15000000 0 0 /srv/on
for _ in 1 2 3; do for k in off on; do s=$(date +%s%N); tar -C /srv/$k/d -xf /dev/shm/t.tar; sync -f /srv/$k; m=$(date +%s%N); rm -rf /srv/$k/d/share /srv/$k/d/include; sync -f /srv/$k; e=$(date +%s%N); echo "quota $k: written in $(((m - s) / 1000000)) ms, removed in $(((e - m) / 1000000)) ms"; done; done
exit 0
