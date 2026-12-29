#!/usr/bin/env bash
# The disk quota trial: a sandbox made by Purgatorium, its folders put under one project number of ext4, and every way
# to write past the limit that we know. Prints what happened; not a test of a release. Run as root, after
# disk-quota-prepare.sh and the stack.
set -uo pipefail
FS=/srv/dq ID=4242 API=http://localhost:8081 BAD=0
AUTH="Authorization: Bearer ${P9M_TOKEN:-abc123}"
ok() { echo "OK    $*"; }; bad() { echo "BAD   $*"; BAD=$((BAD + 1)); }; note() { sed 's/^/      /' <<<"$*"; }; part() { echo; echo "=== $*"; }
used() { sync; repquota -Pn "$FS" 2>/dev/null | awk -v id="#$ID" '$1 == id { print $3 }' | tr -dc 0-9; }   # KB
whole() { sync; df -Pk "$FS" | awk 'END { print $3 }'; }
limit() { setquota -P "$ID" 0 "$1" 0 "${2:-0}" "$FS"; LIMIT=$1; }   # KB, files
in_sb() { timeout "${T:-120}" docker exec "$S" sh -c "$1" 2>&1; }
gcc -O1 -static -o /tmp/fsx tests/try/fsx.c || exit 1

part "a sandbox"
S=$(curl -sf -X POST -H 'Content-Type: application/json' -H "$AUTH" -d '{"template":"starter"}' "$API/sandboxes" | jq -er .name) || exit 1
for _ in $(seq 1 60); do in_sb 'docker ps -q' | grep -q . && break; sleep 3; done
for i in ghcr.io/csakaszamok/alpine:3.22 postgres:17-alpine; do T=300 in_sb "docker pull -q $i"; done
in_sb 'cp /etc/hosts /root/hosts; cp /etc/resolv.conf /root/resolv'; note "logs: $(docker inspect -f '{{json .HostConfig.LogConfig}}' "$S")"
in_sb 'docker ps --format "{{.Names}} {{.Status}}"'; CID=$(docker inspect -f '{{.Id}}' "$S")

part "who writes its files on the host"
for p in $(pgrep -f "runsc.*$CID"); do
  [ -r "/proc/$p/status" ] || continue
  note "$(tr '\0' ' ' < "/proc/$p/cmdline" | grep -oE 'runsc-(sandbox|gofer)|containerd-shim-runsc[^ ]*' | head -1) pid $p user namespace $(readlink "/proc/$p/ns/user") (ours $(readlink /proc/self/ns/user)) $(grep CapEff "/proc/$p/status" | tr '\t' ' ') sys_resource $(( (16#$(awk '/CapEff/ {print $2}' "/proc/$p/status") >> 24) & 1 ))"
done

part "what it can write to"
in_sb 'cat /proc/mounts' | awk '$4 ~ /^rw/ { print $1, $2, $3 }' | sed 's/^/      /'
docker inspect -f '{{range .Mounts}}{{if .RW}}{{.Type}} {{.Name}} -> {{.Destination}} ({{.Source}}){{println}}{{end}}{{end}}' "$S" | sed 's/^/      /'

part "its folders under one number"
docker stop -t 60 "$S" >/dev/null
layer=$(docker inspect -f '{{with .GraphDriver}}{{if .Data}}{{.Data.UpperDir}} {{.Data.WorkDir}}{{end}}{{end}}' "$S" 2>/dev/null)
[ -n "${layer// /}" ] || layer=$(ctr -n moby snapshots --snapshotter overlayfs mounts /x "$CID" | grep -oE '(upper|work)dir=[^,: ]+' | cut -d= -f2 | tr '\n' ' ')
note "layer: $layer"
mapfile -t DIRS < <(docker volume ls -q --filter "label=com.docker.compose.project=$S" | xargs docker volume inspect -f '{{.Mountpoint}}'; tr ' ' '\n' <<<"$layer" | grep /; echo "/var/lib/docker/containers/$CID")
# The one folder of Purgatorium's own volume that a sandbox writes to
KEYS=$(docker inspect -f '{{range .HostConfig.Mounts}}{{if eq .Target "/etc/ssh/host-keys"}}{{.Source}} {{.VolumeOptions.Subpath}}{{end}}{{end}}' "$S")
keysdir=$(docker volume inspect -f '{{if .Options}}{{.Options.device}}{{else}}{{.Mountpoint}}{{end}}' "${KEYS% *}")/${KEYS#* }; note "host keys: $keysdir on $(findmnt -no TARGET,FSTYPE -T "$keysdir")"
DIRS+=("$keysdir"); note "$(printf '%s\n' "${DIRS[@]}")"
note "files: $(find "${DIRS[@]}" -xdev | wc -l), of them neither a file nor a folder: $(find "${DIRS[@]}" -xdev ! -type f ! -type d | wc -l)"
time { find "${DIRS[@]}" -xdev -type d -exec chattr -p "$ID" +P {} +; find "${DIRS[@]}" -xdev -type f -exec chattr -p "$ID" {} +; }
time note "du: $(du -skc "${DIRS[@]}" | tail -1 | cut -f1) KB"; time note "the quota's count: $(used) KB"
docker start "$S" >/dev/null; for _ in $(seq 1 60); do in_sb 'docker ps -q' | grep -q . && break; sleep 2; done
docker exec -i "$S" sh -c 'cat > /root/fsx && chmod +x /root/fsx' < /tmp/fsx

part "500 MB more, then no more"
limit $(($(used) + 512000)); note "used $(used) KB, limit $LIMIT KB"
note "$(in_sb 'df -h /root /tmp /var/lib/docker')"
note "$(in_sb 'dd if=/dev/zero of=/root/a bs=1M count=300 conv=fsync')"
out=$(in_sb 'dd if=/dev/zero of=/var/b bs=1M count=400 conv=fsync'); note "$out"
grep -qiE 'quota exceeded|no space' <<<"$out" && ok "stopped across /root and the root folder together" || bad "not stopped"
out=$(in_sb 'dd if=/dev/zero of=/var/lib/docker/c bs=1M count=50 conv=fsync'); grep -qiE 'quota exceeded|no space' <<<"$out" && ok "stopped in the inner Docker's folder" || bad "docker_data: $out"
limit $(($(used) + 40000)); out=$(in_sb 'docker run --rm ghcr.io/csakaszamok/alpine:3.22 dd if=/dev/zero of=/x bs=1M count=100 conv=fsync'); note "$out"; grep -qiE 'quota exceeded|no space' <<<"$out" && ok "stopped in an inner container" || bad "inner container: $out"
[ "$(used)" -le "$LIMIT" ] && ok "used $(used) of $LIMIT KB" || bad "used $(used) KB of $LIMIT"
in_sb 'rm -f /root/a /var/b /var/lib/docker/c'; sleep 3; note "removed: used $(used) KB"

part "changing the number"
note "on the host: $(mkdir -p $FS/h; /tmp/fsx set $FS/h 7; /tmp/fsx get $FS/h)"
note "root of another user namespace (as sysbox): $(chattr -p 7 +P $FS/h; unshare -Ur /tmp/fsx set $FS/h 8; unshare -Ur /tmp/fsx noinherit $FS/h; /tmp/fsx get $FS/h)"
/tmp/fsx get $FS/h | grep -q '^project 7 ' && ok "another user namespace cannot" || bad "another user namespace can"
in_sb 'mkdir -p /root/d /var/lib/docker/d /tmp/d; for d in /root /root/d /tmp/d /var/lib/docker/d; do /root/fsx get $d; /root/fsx set $d 0; /root/fsx noinherit $d; done; command -v chattr && chattr -p 0 /root/d' | sed 's/^/      /'
wrong=$(lsattr -R -a -p "${DIRS[@]}" 2>/dev/null | awk -v id="$ID" 'NF >= 3 && $1 ~ /^[0-9]+$/ && $1 != id && $NF !~ /\/\.\.$/'); [ -z "$wrong" ] && ok "every file and folder has the number" || bad "without the number: $(wc -l <<<"$wrong"): $(head -5 <<<"$wrong")"

part "other ways to write"
limit $(($(used) + 102400)); before=$(used) all=$(whole)
for c in 'fallocate -l 5G /root/f1' 'truncate -s 5G /root/f2 && dd if=/dev/zero of=/root/f2 bs=1M count=200 seek=1000 conv=notrunc,fsync' '/root/fsx tmpfile /root 200' '/root/fsx mmap /root/f3 200' \
  'dd if=/dev/zero of=/root/f4 bs=1M count=200 oflag=direct' 'su nobody -s /bin/sh -c "dd if=/dev/zero of=/var/tmp/f5 bs=1M count=200 conv=fsync"' 'dd if=/dev/zero of=/etc/hosts bs=1M count=200 conv=fsync' \
  'dd if=/dev/zero of=/etc/resolv.conf bs=1M count=200 conv=fsync' 'mkdir /opt/n && dd if=/dev/zero of=/opt/n/f6 bs=1M count=200 conv=fsync'; do
  out=$(in_sb "$c"); sync; now=$(used)
  [ "$now" -le $((LIMIT + 1024)) ] && w=OK || w=BAD; echo "$w    $c: $(tail -1 <<<"$out" | cut -c1-150) | used +$((now - before)) KB"; [ $w = OK ] || BAD=$((BAD + 1))
  in_sb 'rm -f /root/f1 /root/f2 /root/f3 /root/f4 /var/tmp/f5 /opt/n/f6; cat /root/hosts > /etc/hosts; cat /root/resolv > /etc/resolv.conf'
done
out=$(in_sb 'dd if=/dev/zero of=/etc/ssh/host-keys/f7 bs=1M count=200 conv=fsync; stat -c %s /etc/ssh/host-keys/f7; rm -f /etc/ssh/host-keys/f7')
[ "$(tail -1 <<<"$out")" -lt 110000000 ] && ok "stopped in its host keys' folder" || bad "its host keys' folder takes $(tail -1 <<<"$out") bytes"
note "the whole file system grew by $(($(whole) - all)) KB, the sandbox by $(($(used) - before)) KB"
limit $(($(used) + 512000)) $(($(repquota -Pni "$FS" 2>/dev/null | awk -v id="#$ID" '$1 == id { print $(NF - 2) }' | tr -dc 0-9) + 2000))
out=$(in_sb 'mkdir -p /root/many; i=0; while [ $i -lt 5000 ]; do : > /root/many/$i || break; i=$((i+1)); done; echo made $i'); note "$(tail -2 <<<"$out")"; in_sb 'rm -rf /root/many'

part "names moved in a folder that was there before"
note "$(in_sb 'cd /root; ln -s x l1; mv l1 l2 && echo "a new link: renamed"; mkdir -p d1 d2; echo 1 > d1/f; mv d1/f d2/f && ln d2/f d1/g && echo "a new file: moved and linked"; /root/fsx rename /root/l2')"
note "links made before the number was set:"; in_sb 'for l in $(find /var/lib/docker/overlay2 -type l | head -2) $(find /var/lib/docker/volumes /etc /root -xdev -type l | head -3); do /root/fsx rename $l; done' | sed 's/^/      /'
note "the same on the host: $(d=$(docker volume inspect -f '{{.Mountpoint}}' "${S}_docker_data"); l=$(find "$d" -type l | head -1); /tmp/fsx rename "$l")"

part "a database that runs into the limit"
limit $(($(used) + 1500000))
T=400 in_sb 'docker run -d --name pg -e POSTGRES_PASSWORD=x postgres:17-alpine' | tail -1
sql() { T=300 in_sb "docker exec pg psql -U postgres -At -c \"$1\""; }
for _ in $(seq 1 60); do sql 'select 1' | grep -qx 1 && break; sleep 2; done; sleep 5; note "$(sql 'create table t(i bigint, s text)')"
limit $(($(used) + 400000)); rows=0
for _ in $(seq 1 20); do out=$(sql "insert into t select g, repeat(md5(g::text), 8) from generate_series(1, 200000) g"); grep -q 'INSERT 0' <<<"$out" || break; rows=$((rows + 200000)); done
note "after $rows rows: $(head -3 <<<"$out")"; note "used $(used) of $LIMIT KB"
note "still answers: $(sql 'select count(*) from t' | head -2)"; note "$(in_sb 'docker ps -a --filter name=pg --format "{{.Status}}"; docker logs --tail 6 pg')"
note "a restart while full:"; docker restart -t 100 "$S" >/dev/null; for i in $(seq 1 60); do in_sb 'docker info -f "{{.ServerVersion}}"' | grep -qE '^[0-9]' && break; sleep 2; done
note "the inner Docker after $((i * 2)) s: $(in_sb 'docker info -f "{{.ServerVersion}}"; docker ps -a --format "{{.Names}} {{.Status}}"')"
limit $(($(used) + 500000)); in_sb 'docker start pg' >/dev/null; sleep 15
note "with 500 MB more: $(sql 'select count(*) from t'), $(sql 'insert into t values (0, 0)')"
[ "$(sql 'select count(*) from t' | tail -1)" -ge "$rows" ] 2>/dev/null && ok "the database is whole" || bad "the database: $(sql 'select count(*) from t')"

part "set from a helper container"
dev=$(findmnt -no SOURCE "$FS"); v=$(docker volume ls -q --filter "label=com.docker.compose.project=$S" | grep root | head -1)
note "$(docker run --rm --network host --cap-drop ALL --cap-add SYS_ADMIN --cap-add FOWNER --cap-add DAC_OVERRIDE --cap-add DAC_READ_SEARCH --cap-add CHOWN -v "$dev:$dev" -v "$v:/d" ghcr.io/csakaszamok/alpine:3.22 sh -c "apk add -q quota-tools e2fsprogs-extra; chattr -p $ID /d/fsx; lsattr -p /d/fsx; setquota -P $ID 0 $LIMIT 0 0 /d; echo setquota by folder: \$?; setquota -P $ID 0 $LIMIT 0 0 $dev; echo by device: \$?" 2>&1)"
note "read without any right: $(docker run --rm --cap-drop ALL --user 65534 --network none -v "$v:/d" ghcr.io/csakaszamok/alpine:3.22 df -Pk /d | tail -1) (used $(used), limit $LIMIT)"

part "a container's layer numbered between its making and its first start"
c=$(docker create --runtime gvisor ghcr.io/csakaszamok/alpine:3.22 sh -c 'dd if=/dev/zero of=/usr/x bs=1M count=200 conv=fsync; echo y > /etc/y; mv /etc/y /usr/y && rm -rf /usr/share && echo changed')
l=$(docker inspect -f '{{with .GraphDriver}}{{if .Data}}{{.Data.UpperDir}} {{.Data.WorkDir}}{{end}}{{end}}' "$c" 2>/dev/null)
[ -n "${l// /}" ] || l=$(ctr -n moby snapshots --snapshotter overlayfs mounts /x "$c" | grep -oE '(upper|work)dir=[^,: ]+' | cut -d= -f2 | tr '\n' ' ')
ID=4243; find $l -xdev -type d -exec chattr -p $ID +P {} +; limit 51200; out=$(docker start -a "$c" 2>&1); note "$out"
grep -q 'Quota exceeded' <<<"$out" && ok "stopped at $(used) of $LIMIT KB" || bad "not stopped: $(used) KB"
s=$(date +%s%N); setquota -P 4244 0 1000 0 0 "$FS"; note "one setquota: $((($(date +%s%N) - s) / 1000000)) ms"
part "numbered while it runs and writes: a second sandbox, all from a container without the disk's device"
gcc -O2 -static -Wall -o /tmp/number tests/try/number.c || exit 1
S=$(curl -sf -X POST -H 'Content-Type: application/json' -H "$AUTH" -d '{"template":"starter"}' "$API/sandboxes" | jq -er .name) || exit 1
for _ in $(seq 1 60); do in_sb 'docker ps -q' | grep -q . && break; sleep 3; done; CID=$(docker inspect -f '{{.Id}}' "$S") ID=4250
for d in /var/w /root/w /var/lib/docker/w; do docker exec -d "$S" sh -c "mkdir -p $d; i=0; while [ ! -e /root/stop ]; do mkdir -p $d/\$i/a/b; echo x > $d/\$i/a/b/f; mv $d/\$i/a/b/f $d/\$i/g || echo \$i >> /root/moves; [ \$((i % 7)) != 0 ] || rm -rf $d/\$((i - 3)); i=\$((i+1)); done; echo $d \$i >> /root/made"; done
sleep 5
# As a service would find them: the volumes by Docker's names, the layer in the host's list of mounts
LAYER=$(docker run --rm --network none --cap-drop ALL -v /proc:/host/proc:ro ghcr.io/csakaszamok/alpine:3.22 cat /host/proc/1/mountinfo | grep "$CID" | grep -oE '(upper|work)dir=[^, ]+' | cut -d= -f2 | sort -u | tr '\n' ' ')
# containerd's mount has the container's id in its path; the overlay2 store keeps the layer's own id in a file by the container's
[ -n "${LAYER// /}" ] || { l=/var/lib/docker/overlay2/$(cat "/var/lib/docker/image/overlay2/layerdb/mounts/$CID/mount-id"); LAYER="$l/diff $l/work"; }; note "layer: $LAYER"
own=(); for d in $(docker volume ls -q --filter "label=com.docker.compose.project=$S" | xargs docker volume inspect -f '{{.Mountpoint}}') $LAYER "/var/lib/docker/containers/$CID"; do own+=("$d"); done
tool() { docker run --rm --network none --cap-drop ALL --cap-add SYS_ADMIN --cap-add FOWNER --cap-add DAC_READ_SEARCH -v /tmp/number:/number:ro -v /var/lib/docker:/var/lib/docker -v /var/lib/containerd:/var/lib/containerd ghcr.io/csakaszamok/alpine:3.22 /number "$@" 2>&1; }
time note "$(tool number $ID "${own[@]}")"; note "again: $(tool number $ID "${own[@]}")"
note "$(tool limit $ID 2000000 500000 "${own[0]}")"; sleep 5; in_sb 'touch /root/stop'; sleep 3
note "$(in_sb 'cat /root/made; echo "moves refused meanwhile: $(cat /root/moves 2>/dev/null | wc -l)"')"
missing=$(lsattr -R -a -p "${own[@]}" 2>/dev/null | awk -v id="$ID" 'NF >= 3 && $1 ~ /^[0-9]+$/ && $1 != id && $NF !~ /\/\.\.$/'); [ -z "$missing" ] && ok "nothing without the number" || bad "without it: $(wc -l <<<"$missing"): $(head -3 <<<"$missing")"
note "$(tool use $ID "${own[0]}"); du: $(du -skc "${own[@]}" | tail -1 | cut -f1) KB"
note "$(tool limit $ID $(($(used) + 51200)) 0 "${own[0]}")"; out=$(in_sb 'dd if=/dev/zero of=/var/big bs=1M count=200 conv=fsync'); grep -q 'Quota exceeded' <<<"$out" && ok "the limit holds" || bad "$out"
echo; echo "BAD: $BAD"
