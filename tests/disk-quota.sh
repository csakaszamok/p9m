#!/usr/bin/env bash
# Integration test: a sandbox's hard disk limit, on a server whose disk has project quotas (ext4) and gVisor. A new
# sandbox gets its limit before its first start, and every way to write that we know stops there: its volumes, its own
# files, its inner containers, Docker's own files for it (/etc/hosts), its SSH host keys, many small files. It keeps the
# limit when its containers are made anew, it starts while p9m-quota is down and when it is full, and a new one is not made
# without a limit.
#
# Usage, as root, from the root of the checkout, on a throwaway machine (the first part moves Docker's data to a new disk):
#   STORE=overlay2 bash tests/disk-quota.sh disk     before Purgatorium runs; STORE: overlay2, or containerd (Docker's
#                                                    image store)
#   bash tests/disk-quota.sh                         with the stack up (DEFAULT_RUNTIME=gvisor, SANDBOX_DISK not set)
#
# Env vars: P9M_API (http://localhost:8081), P9M_TOKEN (abc123)
set -uo pipefail
export LC_ALL=C
FS=/srv/p9m-disk-quota IMG=/p9m-disk-quota.img

if [ "${1:-}" = disk ]; then
  set -e
  apt-get -qq update && apt-get -qq install -y quota >/dev/null
  modprobe quota_v2 2>/dev/null || { apt-get -qq install -y "linux-modules-extra-$(uname -r)" >/dev/null; modprobe quota_v2; }
  systemctl stop docker.socket docker containerd
  truncate -s 60G "$IMG"; mkfs.ext4 -q "$IMG"; tune2fs -O project -Q prjquota "$IMG" >/dev/null
  mkdir -p "$FS"; mount -o loop "$IMG" "$FS"; quotaon -P "$FS"
  for d in docker containerd; do mkdir -p "$FS/$d" "/var/lib/$d"; mount --bind "$FS/$d" "/var/lib/$d"; done
  # Purgatorium's folder is on the same disk on most servers: here its sandboxes' files are
  mkdir -p "$FS/sandboxes" opt/sandboxes; chown --reference=opt "$FS/sandboxes"; mount --bind "$FS/sandboxes" opt/sandboxes
  f=/etc/docker/daemon.json; [ -s "$f" ] || echo '{}' > "$f"
  jq --argjson on "$([ "$STORE" = containerd ] && echo true || echo false)" '.features."containerd-snapshotter" = $on' "$f" > "$f.new"; mv "$f.new" "$f"
  systemctl start containerd docker
  docker info --format 'Docker {{.ServerVersion}}, store {{.Driver}} {{json .DriverStatus}}'
  exit
fi

. "$(dirname "$0")/sandbox-exec.sh"   # name_of, unnamed
API="${P9M_API:-http://localhost:8081}" AUTH="Authorization: Bearer ${P9M_TOKEN:-abc123}" BAD=0 S='' ID=''
ALPINE=ghcr.io/csakaszamok/alpine:3.22 LIST=$(docker volume inspect -f '{{.Mountpoint}}' p9m_p9m_quota)/numbers.json
pass() { echo "PASS: $*"; }
bad() { echo "FAIL: $*"; BAD=$((BAD + 1)); }
info() { echo; echo "---- $*"; }
die() { echo "FAIL: $*"; docker compose logs --no-color --tail 30 p9m-quota docker-filter; exit 1; }
api() { curl -sS -m 600 -H "$AUTH" -H 'Content-Type: application/json' -X "$1" "$API$2" ${3:+-d "$3"}; }
in_sb() { timeout "${T:-120}" docker exec "$S" sh -c "$1" 2>&1; }
inner_ready() { for _ in $(seq 1 90); do in_sb 'docker ps -q' | grep -q '^[0-9a-f]' && return 0; sleep 2; done; die "$S: its inner Docker did not come up"; }
row() { sync; repquota -Pn "$FS" 2>/dev/null | awk -v id="#$ID" '$1 == id'; }
used() { row | awk '{ print $3 }'; }       # KB
limit_now() { row | awk '{ print $5 }'; }  # KB
files() { row | awk '{ print $(NF - 2) }'; }
limit() { setquota -P "$ID" 0 "$1" 0 "${2:-0}" "$FS"; LIMIT=$1; }   # KB, files
stopped() { grep -qiE 'quota exceeded|no space|SIGBUS' <<<"$1"; }
cid() { docker inspect -f '{{.Id}}' "$S"; }

# Where the sandbox $S has its files on the host
folders() {
  local id layer keys
  id=$(cid)
  docker volume ls -q --filter "label=com.docker.compose.project=$S" | xargs docker volume inspect -f '{{.Mountpoint}}'
  layer=$(docker inspect -f '{{with .GraphDriver}}{{if .Data}}{{.Data.UpperDir}} {{.Data.WorkDir}}{{end}}{{end}}' "$S" 2>/dev/null)
  [ -n "${layer// /}" ] || layer=$(ctr -n moby snapshots --snapshotter overlayfs mounts /x "$id" | grep -oE '(upper|work)dir=[^,: ]+' | cut -d= -f2)
  tr ' ' '\n' <<<"$layer" | grep /
  echo "/var/lib/docker/containers/$id"
  for keys in "$PWD"/opt/sandboxes/*/"$S"/ssh-host-keys; do echo "$keys"; done
}
# Every file and folder of it has its number (a link has none, and takes no room of its own)
all_numbered() {
  local dirs wrong
  mapfile -t dirs < <(folders)
  [ "${#dirs[@]}" -ge 9 ] || { bad "$1: only ${#dirs[@]} folders were found: ${dirs[*]}"; return; }
  wrong=$(lsattr -R -a -p "${dirs[@]}" 2>/dev/null | awk -v id="$ID" 'NF >= 3 && $1 ~ /^[0-9]+$/ && $1 != id && $NF !~ /\/\.\.$/')
  [ -z "$wrong" ] && pass "$1: all its files have its number, in ${#dirs[@]} folders" || bad "$1: $(wc -l <<<"$wrong") files without its number: $(head -5 <<<"$wrong")"
}
listed() { jq -e --arg s "$S" --arg c "$(cid)" '.hard and (.sandboxes[$s].containers | index($c) != null)' "$LIST" >/dev/null; }

gcc -O1 -static -Wall -o /tmp/disk-quota "$(dirname "$0")/disk-quota.c" || exit 1
jq -e .hard "$LIST" >/dev/null || die "p9m-quota finds no limits here: $(cat "$LIST")"

info "a new sandbox"
T0=$(date +%s); made=$(api POST /sandboxes '{"template":"starter"}'); S=$(name_of "$made") || { unnamed create; die "$made"; }
trap '[ -z "$S" ] || api DELETE "/sandboxes/$S" >/dev/null' EXIT
inner_ready; echo "$S after $(($(date +%s) - T0)) s"
listed || die "its container is not in the list: $(cat "$LIST")"
ID=$(jq -r --arg s "$S" '.sandboxes[$s].id' "$LIST")
[ "$(limit_now)" = $((20 * 1024 * 1024)) ] && pass "its limit is SANDBOX_DISK, 20 GB" || bad "its limit is $(limit_now) KB"
all_numbered "after its first start"
docker exec -i "$S" sh -c 'cat > /root/dq && chmod +x /root/dq; cp /etc/hosts /root/hosts; cp /etc/resolv.conf /root/resolv; echo kept > /root/kept' < /tmp/disk-quota
T=300 in_sb "docker pull -q $ALPINE"

info "500 MB more, then no more"
limit $(($(used) + 512000))
in_sb 'dd if=/dev/zero of=/root/a bs=1M count=300 conv=fsync' | tail -1
out=$(in_sb 'dd if=/dev/zero of=/var/b bs=1M count=400 conv=fsync'); stopped "$out" && pass "/root and its own files stop together: $(head -1 <<<"$out")" || bad "not stopped: $out"
out=$(in_sb 'dd if=/dev/zero of=/var/lib/docker/c bs=1M count=50 conv=fsync'); stopped "$out" && pass "and so does its Docker's folder" || bad "its Docker's folder: $out"
[ "$(used)" -le "$LIMIT" ] && pass "$(used) of $LIMIT KB" || bad "$(used) KB of $LIMIT"
in_sb 'rm -f /root/a /var/b /var/lib/docker/c'; sleep 3
[ "$(used)" -lt $((LIMIT - 400000)) ] && pass "what it removes gives the room back" || bad "$(used) KB of $LIMIT after its files were removed"
limit $(($(used) + 40000))
out=$(in_sb "docker run --rm $ALPINE dd if=/dev/zero of=/x bs=1M count=100 conv=fsync"); stopped "$out" && pass "an inner container stops" || bad "an inner container: $out"

info "it cannot take its files out of the limit"
limit $(($(used) + 512000))
in_sb 'mkdir -p /root/d /var/lib/docker/d; for d in / /root /root/d /var/lib/docker /var/lib/docker/d /etc/ssh/host-keys; do /root/dq set $d 0; /root/dq noinherit $d; done'
all_numbered "after it tried"

info "other ways to write, 100 MB more allowed"
limit $(($(used) + 102400))
while read -r what; do
  out=$(in_sb "$what"); now=$(used)
  [ "$now" -le $((LIMIT + 1024)) ] && pass "$what: $(tail -1 <<<"$out" | cut -c1-150)" || bad "$what: $now KB of $LIMIT: $(tail -1 <<<"$out")"
  in_sb 'rm -f /root/f1 /root/f2 /root/f3 /root/f4 /var/tmp/f5 /opt/n/f6; cat /root/hosts > /etc/hosts; cat /root/resolv > /etc/resolv.conf'
done <<'WAYS'
fallocate -l 5G /root/f1
truncate -s 5G /root/f2 && dd if=/dev/zero of=/root/f2 bs=1M count=200 seek=1000 conv=notrunc,fsync
/root/dq tmpfile /root 200
/root/dq mmap /root/f3 200
dd if=/dev/zero of=/root/f4 bs=1M count=200 oflag=direct
su nobody -s /bin/sh -c "dd if=/dev/zero of=/var/tmp/f5 bs=1M count=200 conv=fsync"
dd if=/dev/zero of=/etc/hosts bs=1M count=200 conv=fsync
dd if=/dev/zero of=/etc/resolv.conf bs=1M count=200 conv=fsync
mkdir -p /opt/n && dd if=/dev/zero of=/opt/n/f6 bs=1M count=200 conv=fsync
WAYS
size=$(in_sb 'dd if=/dev/zero of=/etc/ssh/host-keys/f7 bs=1M count=200 conv=fsync 2>/dev/null; stat -c %s /etc/ssh/host-keys/f7; rm -f /etc/ssh/host-keys/f7' | tail -1)
[ "$size" -lt 110000000 ] && pass "its SSH host keys' folder stops at $size bytes" || bad "its SSH host keys' folder takes $size bytes"
limit $(($(used) + 512000)) $(($(files) + 2000))
made=$(in_sb 'mkdir -p /root/many; i=0; { while [ $i -lt 5000 ]; do true > /root/many/$i || break; i=$((i+1)); done; } 2>/dev/null; echo $i' | tail -1); in_sb 'rm -rf /root/many'
[ "$made" -gt 0 ] && [ "$made" -le 2000 ] && pass "many empty files stop at $made" || bad "$made empty files"

info "a limit of its own, from the next time its containers are made"
api PATCH "/sandboxes/$S" '{"disk":"30g"}' | jq -c '.disk.limit? // .' ; before=$(cid)
api POST "/sandboxes/$S/stop" >/dev/null; api POST "/sandboxes/$S/deep-sleep" >/dev/null; api POST "/sandboxes/$S/start" >/dev/null; inner_ready
[ "$(cid)" != "$before" ] || bad "its container is the one from before"
listed && pass "the new container is in the list" || bad "the new container is not in the list: $(cat "$LIST")"
[ "$(jq -r --arg s "$S" '.sandboxes[$s].id' "$LIST") $(limit_now)" = "$ID $((30 * 1024 * 1024))" ] && pass "the same number, 30 GB" || bad "$(limit_now) KB, $(cat "$LIST")"
[ "$(in_sb 'cat /root/kept')" = kept ] && pass "its files are there" || bad "its files are gone"
all_numbered "after a deep sleep"

info "without p9m-quota"
docker compose stop p9m-quota >/dev/null 2>&1
api POST "/sandboxes/$S/stop" >/dev/null; T0=$(date +%s)
for _ in $(seq 1 60); do curl -s -m 10 -H "Host: ${S#p9m-}-inner-http-echo-port5678.lvh.me" http://localhost/ | grep -q '^hello' && break; sleep 2; done
[ "$(docker inspect -f '{{.State.Running}}' "$S")" = true ] && pass "a sandbox that has its limit is woken by a request, after $(($(date +%s) - T0)) s" || bad "it was not woken"
limit $((1024 * 1024 * 40))
new=$(api POST /sandboxes '{"template":"starter"}')
grep -q 'disk limit could not be set: p9m-quota is not running' <<<"$new" && pass "no new one without a limit, and it says why" || bad "a new sandbox: $new"
docker compose start p9m-quota >/dev/null 2>&1
for _ in $(seq 1 60); do [ "$(limit_now)" = $((30 * 1024 * 1024)) ] && break; sleep 1; done
[ "$(limit_now)" = $((30 * 1024 * 1024)) ] && pass "started again, it sets every limit" || bad "the limit is $(limit_now) KB"

info "a full sandbox"
again() { api POST "/sandboxes/$S/stop" >/dev/null; [ "$1" = stop ] || api POST "/sandboxes/$S/deep-sleep" >/dev/null; api POST "/sandboxes/$S/start" >/dev/null; }
# Within s seconds its limit is back at 1 GB
back() { local i; for i in $(seq 1 "$1"); do [ "$(limit_now)" = $((1024 * 1024)) ] && return; sleep 1; done; return 1; }
api PATCH "/sandboxes/$S" '{"disk":"1g"}' >/dev/null; again "deep sleep"; inner_ready
for how in stop "deep sleep"; do
  in_sb 'dd if=/dev/zero of=/root/big bs=1M count=1200 conv=fsync; for i in $(seq 1 200); do echo x > /root/small-$i || break; done' >/dev/null
  echo "$(used) of $(limit_now) KB"; again "$how"; sleep 15
  echo "it has $(limit_now) KB for its start"
  out=$(in_sb 'rm /root/big /root/small-*; ls /root/big' | tail -1)
  [[ "$out" == *"No such file"* ]] && pass "after a $how its owner can remove files" || bad "after a $how: $out; $(docker logs --tail 5 "$S" 2>&1)"
  inner_ready; [ "$(in_sb 'echo x > /root/more && cat /root/kept')" = kept ] && pass "with room again it works as before" || bad "it does not work with room again"
done

info "a limit lowered below what it uses, and raised again"
api PATCH "/sandboxes/$S" '{"disk":"30g"}' >/dev/null; again "deep sleep"; inner_ready
in_sb 'dd if=/dev/zero of=/root/big bs=1M count=1200 conv=fsync' | tail -1
api PATCH "/sandboxes/$S" '{"disk":"1g"}' >/dev/null; again "deep sleep"; inner_ready
back 150 && listed && pass "it runs, and has $(used) KB of 1 GB" || bad "its limit is $(limit_now) KB, $(cat "$LIST")"
out=$(in_sb 'dd if=/dev/zero of=/root/more bs=1M count=20 conv=fsync'); stopped "$out" && pass "and cannot write" || bad "not stopped: $out"
api PATCH "/sandboxes/$S" '{"disk":"30g"}' >/dev/null; again "deep sleep"; inner_ready
[ "$(limit_now) $(in_sb 'rm /root/big; echo x > /root/more && cat /root/kept')" = "$((30 * 1024 * 1024)) kept" ] && pass "raised, it works as before" || bad "raised, it does not work: $(limit_now) KB"

echo; [ "$BAD" = 0 ] && echo "=== All checks passed ===" || { echo "=== $BAD checks failed ==="; docker compose logs --no-color --tail 40 p9m-quota docker-filter; exit 1; }
