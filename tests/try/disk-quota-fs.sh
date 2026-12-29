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
echo "=== the price on ext4: many small files; a disk in memory (the worst case: only the processor counts) and the machine's own"
tar -C /usr -cf /dev/shm/t.tar share/doc include 2>/dev/null; tar -tf /dev/shm/t.tar | wc -l; ls -la /dev/shm/t.tar
median() { sort -n | awk '{a[NR]=$1} END {printf "%d (from %d to %d)", a[int((NR+1)/2)], a[1], a[NR]}'; }
for at in /dev/shm /mnt; do
  mkdir -p "$at" /srv/off /srv/on
  for k in off on; do truncate -s 3G "$at/e-$k.img"; mkfs.ext4 -q -E lazy_itable_init=0,lazy_journal_init=0 "$at/e-$k.img"; done
  tune2fs -O project -Q prjquota "$at/e-on.img"; mount -o loop "$at/e-off.img" /srv/off; mount -o loop,prjquota "$at/e-on.img" /srv/on; quotaon -Pp /srv/on
  mkdir /srv/on/d /srv/off/d; chattr -p 77 +P /srv/on/d; setquota -P 77 0 2800000 0 0 /srv/on; rm -f /tmp/w-* /tmp/r-*
  # The first two rounds only warm up; who goes first changes with each round
  for n in $(seq 1 22); do
    [ $((n % 2)) = 0 ] && order="off on" || order="on off"
    for k in $order; do
      s=$(date +%s%N); tar -C /srv/$k/d -xf /dev/shm/t.tar; sync -f /srv/$k; m=$(date +%s%N)
      rm -rf /srv/$k/d/share /srv/$k/d/include; sync -f /srv/$k; e=$(date +%s%N)
      [ "$n" -le 2 ] || { echo $(((m - s) / 1000000)) >> /tmp/w-$k; echo $(((e - m) / 1000000)) >> /tmp/r-$k; }
    done
  done
  for k in off on; do echo "$at, quota $k, 20 rounds, ms: written $(median < /tmp/w-$k), removed $(median < /tmp/r-$k)"; done
  umount /srv/off /srv/on; rm -f "$at/e-off.img" "$at/e-on.img"
done
exit 0
