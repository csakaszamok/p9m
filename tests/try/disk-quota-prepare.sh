#!/usr/bin/env bash
# The disk quota trial: Docker's and containerd's data on an ext4 of their own, made without quotas, as a server has it,
# which gets them afterwards. STORE: overlay2 or containerd (Docker's image store). Run as root on a throwaway machine.
set -euo pipefail
FS=/srv/dq IMG=/dq.img
apt-get -qq update && apt-get -qq install -y quota >/dev/null
modprobe quota_v2 || { apt-get -qq install -y "linux-modules-extra-$(uname -r)" >/dev/null; modprobe quota_v2; }
echo "kernel $(uname -r); quota_v2: $(modinfo -n quota_v2)"
systemctl stop docker.socket docker containerd
truncate -s 60G "$IMG"; mkfs.ext4 -q "$IMG"
echo "made with: $(tune2fs -l "$IMG" | sed -n 's/^Filesystem features: *//p')"
mkdir -p "$FS"; mount -o loop "$IMG" "$FS"
echo "== the quota feature on a mounted file system"; tune2fs -O project -Q prjquota "$(findmnt -no SOURCE "$FS")" 2>&1 | tail -1 || true
# Some files that are there already
mkdir "$FS/old"; (cd "$FS/old" && seq 1 200000 | xargs -n 1000 touch); umount "$FS"
echo "== unmounted, with 200000 files"; time tune2fs -O project -Q prjquota "$IMG"
mount -o loop "$IMG" "$FS"
echo "== mounted without an option"; quotaon -Pp "$FS" || true
quotaon -P "$FS"; echo "== after quotaon -P"; quotaon -Pp "$FS" || true
for d in docker containerd; do mkdir -p "$FS/$d" "/var/lib/$d"; mount --bind "$FS/$d" "/var/lib/$d"; done
# Purgatorium's folder is on the same disk on most servers: here its sandboxes' files
mkdir -p "$FS/sandboxes" opt/sandboxes; chown --reference=opt "$FS/sandboxes"; mount --bind "$FS/sandboxes" opt/sandboxes
f=/etc/docker/daemon.json; [ -s "$f" ] || echo '{}' > "$f"
jq --argjson on "$([ "$STORE" = containerd ] && echo true || echo false)" '.features."containerd-snapshotter" = $on' "$f" > "$f.new"; mv "$f.new" "$f"
systemctl start containerd docker
docker info --format 'Docker {{.ServerVersion}} store {{.Driver}} {{json .DriverStatus}}'
