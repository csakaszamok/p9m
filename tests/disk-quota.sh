#!/usr/bin/env bash
# Integration test: a sandbox's hard disk limit, on a server whose disk has project quotas (ext4), with gVisor or sysbox. A new
# sandbox gets its limit before its first start, and every way to write that we know stops there: its volumes, its own
# files, its inner containers, Docker's own files for it (/etc/hosts), its SSH host keys, many small files. It keeps the
# limit when its containers are made anew, it starts while p9m-quota is down and when it is full, and a new one is not made
# without a limit. One that was made before the disk had limits gets its own at its next start; a removed one's number is
# free. A copy has its limit before its data, and one that does not fit says so.
#
# Usage, as root, from the root of the checkout, on a throwaway machine (the first part moves Docker's data to a new disk):
#   STORE=overlay2 bash tests/disk-quota.sh disk     before Purgatorium runs; STORE: overlay2, or containerd (Docker's
#                                                    image store)
#   bash tests/disk-quota.sh                         with the stack up (DEFAULT_RUNTIME=gvisor or sysbox, SANDBOX_DISK not set)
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
disk() { api GET "/sandboxes/$S" | jq -r ".disk$1"; }
# What the API says it uses is what the kernel counts, within 2 MB: its Docker writes a little all the time
fresh() {
  local kernel said; sleep 3; kernel=$(used); said=$(($(disk .used) / 1024))
  [ $((said > kernel ? said - kernel : kernel - said)) -le 2048 ] && pass "$1: the API says $said KB, the kernel $kernel" || bad "$1: the API says $said KB, the kernel $kernel"
}

# Where the sandbox $S has its files on the host
folders() {
  local id layer keys
  id=$(cid)
  docker volume ls -q --filter "label=com.docker.compose.project=$S" | xargs docker volume inspect -f '{{.Mountpoint}}'
  layer=$(docker inspect -f '{{with .GraphDriver}}{{if .Data}}{{.Data.UpperDir}} {{.Data.WorkDir}}{{end}}{{end}}' "$S" 2>/dev/null)
  [ -n "${layer// /}" ] || layer=$(ctr -n moby snapshots --snapshotter overlayfs mounts /x "$id" | grep -oE '(upper|work)dir=[^,: ]+' | cut -d= -f2)
  tr ' ' '\n' <<<"$layer" | grep /
  # Sysbox's own, beside Docker's
  tr ' ' '\n' <<<"$layer" | sed -n 's|/work$|/work-sysbox|p'
  echo "/var/lib/docker/containers/$id"
  for keys in "$PWD"/opt/sandboxes/*/"$S"/ssh-host-keys; do echo "$keys"; done
}
# Every file and folder of it has its number (a link has none, and takes no room of its own)
all_numbered() {
  local dirs wrong
  mapfile -t dirs < <(folders)
  [ "${#dirs[@]}" -ge 10 ] || { bad "$1: only ${#dirs[@]} folders were found: ${dirs[*]}"; return; }
  wrong=$(lsattr -R -a -p "${dirs[@]}" 2>/dev/null | awk -v id="$ID" 'NF >= 3 && $1 ~ /^[0-9]+$/ && $1 != id && $NF !~ /\/\.\.$/')
  [ -z "$wrong" ] && pass "$1: all its files have its number, in ${#dirs[@]} folders" || bad "$1: $(wc -l <<<"$wrong") files without its number: $(head -5 <<<"$wrong")"
}
# What comes from the image is changed, or noted as removed, in a work folder first, and then moved: not without the number
image_files() {
  local out; out=$(in_sb 'echo "# x" >> /etc/profile && echo x > /var/tmp/new && rm /var/tmp/new /etc/issue && mkdir -p /usr/share/p9m-new && echo works' | tail -1)
  [ "$out" = works ] && pass "$1: what comes from the image can be changed and removed" || bad "$1: what comes from the image cannot be changed: $out"
}
listed() { jq -e --arg s "$S" --arg c "$(cid)" '.hard and (.sandboxes[$s].containers | index($c) != null)' "$LIST" >/dev/null; }

gcc -O1 -static -Wall -o /tmp/disk-quota "$(dirname "$0")/disk-quota.c" || exit 1
jq -e .hard "$LIST" >/dev/null || die "p9m-quota finds no limits here: $(cat "$LIST")"

# Every measurement by du is a container of its own
docker events --filter event=create --filter label=p9m.helper=disk-usage --format '{{.ID}}' > /tmp/measured & EVENTS=$!

info "a sandbox from before the limits"
quotaoff -P "$FS"; docker compose restart p9m-quota >/dev/null 2>&1
for _ in $(seq 1 60); do jq -e '.hard == false' "$LIST" >/dev/null && break; sleep 1; done
made=$(api POST /sandboxes '{"template":"starter"}'); OLD=$(name_of "$made") || { unnamed create; die "$made"; }
trap 'for s in $S $OLD ${SOURCE:-}; do api DELETE "/sandboxes/$s" >/dev/null; done' EXIT
# Its container is made with a limit of 1 GB, which nothing holds yet
S=$OLD; api PATCH "/sandboxes/$S" '{"disk":"1g"}' >/dev/null
for how in stop deep-sleep start; do api POST "/sandboxes/$S/$how" >/dev/null; done; inner_ready
docker exec -i "$S" sh -c 'cat > /root/dq && chmod +x /root/dq; echo kept > /root/kept; ln -s kept /root/link; rm -rf /etc/apt /usr/share/doc' < /tmp/disk-quota
T=300 in_sb "docker pull -q $ALPINE; docker run --name mine $ALPINE sh -c 'if [ -L /link ]; then mv /link /link2 && mkdir -p /etc/apk/new && echo inner works; else ln -s /kept /link; rm -rf /etc/apk; fi'"
in_sb 'dd if=/dev/zero of=/root/big bs=1M count=1200 conv=fsync' | tail -1
[ "$(jq '.sandboxes | length' "$LIST")" = 0 ] || die "it has a number without quotas: $(cat "$LIST")"
quotaon -P "$FS"; docker compose restart p9m-quota >/dev/null 2>&1
for _ in $(seq 1 60); do jq -e .hard "$LIST" >/dev/null && break; sleep 1; done
docker compose logs --no-color p9m-quota | grep -q "get theirs at their next start: .*$S" && pass "p9m-quota names it as one that waits for its next start" || bad "p9m-quota does not name it"
[ "$(disk .waits) $(disk .hard)" = "true null" ] && pass "and so does the API" || bad "the API says $(api GET "/sandboxes/$S" | jq -c .disk)"
in_sb 'echo x > /root/more && docker ps -q' >/dev/null && ! listed && pass "until then it goes on as it was" || bad "it does not go on as it was"
T0=$(date +%s); api POST "/sandboxes/$S/stop" >/dev/null; api POST "/sandboxes/$S/start" >/dev/null; inner_ready
listed && pass "stopped and started in $(($(date +%s) - T0)) s, it has a number" || die "it has none: $(cat "$LIST")"
docker compose logs --no-color p9m-quota | grep "$S, made before"
ID=$(jq -r --arg s "$S" '.sandboxes[$s].id' "$LIST"); all_numbered "one from before"; image_files "one from before"
now=$(limit_now); [ "$now" -gt $((2200 * 1024)) ] && [ "$now" -lt $((4 * 1024 * 1024)) ] && pass "it uses more than its 1 GB, and may use 1 GB more: $(used) of $now KB" || bad "it uses $(used) KB, and its limit is $now KB"
# A link and what an overlay notes of a removed folder are made anew, or neither can be moved nor made again
out=$(in_sb '/root/dq rename /root/link /root/link2 && [ "$(cat /root/link2)" = kept ] && mkdir -p /etc/apt/new /usr/share/doc/new && echo works' | tail -1)
[ "$out" = works ] && pass "its own files work as before" || bad "its own files: $out"
out=$(in_sb "docker start -a mine; docker run --rm $ALPINE echo a new one too"); [[ "$out" == *"inner works"*"a new one too"* ]] && pass "its inner Docker too" || bad "its inner Docker: $out"
out=$(in_sb 'dd if=/dev/zero of=/root/big2 bs=1M count=1500 conv=fsync'); stopped "$out" && pass "and it stops at its limit" || bad "not stopped: $out"
in_sb 'rm -f /root/big /root/big2; docker system prune -af' >/dev/null
api POST "/sandboxes/$S/stop" >/dev/null; api POST "/sandboxes/$S/start" >/dev/null; inner_ready
[ "$(limit_now)" = $((1024 * 1024)) ] && pass "with less in it, it has its own limit" || bad "it uses $(used) KB, and its limit is $(limit_now) KB"
api DELETE "/sandboxes/$S" >/dev/null; OLD=''
for _ in $(seq 1 30); do [ "$(jq --arg s "$S" '.sandboxes[$s]' "$LIST")" = null ] && [ -z "$(row)" ] && break; sleep 1; done
[ "$(jq --arg s "$S" '.sandboxes[$s]' "$LIST")" = null ] && [ -z "$(row)" ] && pass "removed, its number is free" || bad "removed, its number is still in use: $(row), $(cat "$LIST")"
S=''

BEFORE=$(wc -l < /tmp/measured); [ "$BEFORE" -gt 0 ] && pass "its use was measured by going through its files, $BEFORE times" || bad "its use was never measured"

info "a new sandbox"
T0=$(date +%s); made=$(api POST /sandboxes '{"template":"starter"}'); S=$(name_of "$made") || { unnamed create; die "$made"; }
inner_ready; echo "$S after $(($(date +%s) - T0)) s"
listed || die "its container is not in the list: $(cat "$LIST")"
ID=$(jq -r --arg s "$S" '.sandboxes[$s].id' "$LIST")
[ "$(limit_now)" = $((20 * 1024 * 1024)) ] && pass "its limit is SANDBOX_DISK, 20 GB" || bad "its limit is $(limit_now) KB"
all_numbered "after its first start"; image_files "after its first start"
# Set while the containers beside it start: its own start had only to wait for the rest of that, if at all
docker compose logs --no-color docker-filter | grep "$S's new container has no disk limit yet" && bad "its limit was not set before its start" || pass "its limit was set before its start asked for it"
docker events --since "$T0" --until "$(date +%s)" --filter "container=$S" --format '{{.TimeNano}} {{.Action}}' |
  awk '$2 == "create" { made = $1 } made && ($2 == "extract-to-dir" || $2 == "start") { printf "%s %d ms after it was made\n", $2, ($1 - made) / 1e6 }'
# As 0.29.9 and 0.29.10 left it, woken by them. Only sysbox has anything in that folder
W=$(folders | grep '/work-sysbox$')
if [ -n "$(ls -A "$W")" ]; then
  api POST "/sandboxes/$S/stop" >/dev/null; find "$W" -type d -exec chattr -p 0 -P {} +
  api POST "/sandboxes/$S/start" >/dev/null; inner_ready
  out=$(in_sb 'echo "# x" >> /etc/shells; rm /etc/services'); [ "$(grep -ci cross-device <<<"$out")" = 2 ] && pass "without the number the image's files cannot be changed" || bad "without the number: $out"
  docker compose restart p9m-quota >/dev/null 2>&1
  for _ in $(seq 1 60); do [ "$(lsattr -dp "$W" | awk '{ print $1 }')" = "$ID" ] && break; sleep 1; done
  # The kernel keeps what notes one removed file for the next one: that one is from before
  out=$(in_sb 'echo "# x" >> /etc/shells && { rm /etc/services || rm /etc/services; } && rm /etc/protocols && echo works' | tail -1)
  [ "$out" = works ] && pass "p9m-quota puts it right when it starts, while the sandbox runs" || bad "after p9m-quota started: $out"
  all_numbered "put right while it runs"
else echo "no files of sysbox's here: its work folder is tried with sysbox only"; fi
docker exec -i "$S" sh -c 'cat > /root/dq && chmod +x /root/dq; cp /etc/hosts /root/hosts; cp /etc/resolv.conf /root/resolv; echo kept > /root/kept' < /tmp/disk-quota
T=300 in_sb "docker pull -q $ALPINE"

info "what it uses, without measuring it"
[ "$(disk .hard.held) $(disk .waits)" = "$((20 * 1024 ** 3)) null" ] && pass "the API says that its limit is a hard one" || bad "the API says $(api GET "/sandboxes/$S" | jq -c .disk)"
in_sb 'dd if=/dev/zero of=/root/a bs=1M count=300 conv=fsync' >/dev/null; fresh "with 300 MB more"
in_sb 'rm /root/a' >/dev/null; fresh "without them"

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

info "a limit of its own, at once"
before=$(cid); limit $(($(used) + 10240))
out=$(in_sb 'dd if=/dev/zero of=/root/a bs=1M count=50 conv=fsync'); stopped "$out" || bad "not stopped: $out"
api PATCH "/sandboxes/$S" '{"disk":"30g"}' | jq -c '.disk? // .'
[ "$(limit_now) $(cid)" = "$((30 * 1024 * 1024)) $before" ] && pass "30 GB, in the same container" || bad "its limit is $(limit_now) KB"
out=$(in_sb 'dd if=/dev/zero of=/root/a bs=1M count=50 conv=fsync'); stopped "$out" && bad "it still stops: $out" || pass "and it goes on writing: $(tail -1 <<<"$out")"
in_sb 'rm /root/a' >/dev/null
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
# Within s seconds its limit is so many KB again (1 GB)
back() { local i; for i in $(seq 1 "$1"); do [ "$(limit_now)" = "${2:-$((1024 * 1024))}" ] && return; sleep 1; done; return 1; }
api PATCH "/sandboxes/$S" '{"disk":"1g"}' >/dev/null
for how in stop "deep sleep"; do
  in_sb 'dd if=/dev/zero of=/root/big bs=1M count=1200 conv=fsync; for i in $(seq 1 200); do echo x > /root/small-$i || break; done' >/dev/null
  echo "$(used) of $(limit_now) KB"; again "$how"; sleep 15
  echo "it has $(limit_now) KB for its start"
  out=$(in_sb 'rm /root/big /root/small-*; ls /root/big' | tail -1)
  [[ "$out" == *"No such file"* ]] && pass "after a $how its owner can remove files" || bad "after a $how: $out; $(docker logs --tail 5 "$S" 2>&1)"
  inner_ready; [ "$(in_sb 'echo x > /root/more && cat /root/kept')" = kept ] && pass "with room again it works as before" || bad "it does not work with room again"
done

info "a limit lowered below what it uses, and raised again"
api PATCH "/sandboxes/$S" '{"disk":"30g"}' >/dev/null
in_sb 'dd if=/dev/zero of=/root/big bs=1M count=1200 conv=fsync' | tail -1
api PATCH "/sandboxes/$S" '{"disk":"1g"}' >/dev/null
[ "$(disk .over) $(disk .hard.held)" = "true $(($(limit_now) * 1024))" ] && pass "the API says that it is over its limit, and where it stops" || bad "the API says $(api GET "/sandboxes/$S" | jq -c .disk)"
now=$(limit_now); [ "$now" -gt $((2200 * 1024)) ] && [ "$now" -lt $((4 * 1024 * 1024)) ] && pass "it runs, and may use 1 GB more: $(used) of $now KB" || bad "it uses $(used) KB, and its limit is $now KB"
out=$(in_sb 'dd if=/dev/zero of=/root/more bs=1M count=1500 conv=fsync'); stopped "$out" && pass "and not more than that" || bad "not stopped: $out"
again stop; sleep 15; back 150 "$now" && pass "nor more by starting again" || bad "it had $now KB, and has $(limit_now) KB"
in_sb 'rm -f /root/more /root/big' >/dev/null; again stop; inner_ready
back 1 && pass "with less in it, it has its limit" || bad "it uses $(used) KB, and its limit is $(limit_now) KB"
api PATCH "/sandboxes/$S" '{"disk":"30g"}' >/dev/null
[ "$(limit_now) $(in_sb 'echo x > /root/more && cat /root/kept')" = "$((30 * 1024 * 1024)) kept" ] && pass "raised, it works as before" || bad "raised, it does not work: $(limit_now) KB"

info "a copy of it"
clone() { docker compose exec -T p9m-executor node /app/scripts/clone-sandbox.mjs "$@" 2>&1; }
in_sb 'dd if=/dev/zero of=/root/big bs=1M count=1500 conv=fsync' | tail -1
out=$(clone pack "$S"); COPY=$(sed -n 's/^Copy made: //p' <<<"$out"); [ -n "$COPY" ] || die "no copy: $out"
SOURCE=$S
for disk in 1g ''; do
  out=$(clone unpack "$COPY" ${disk:+--disk "$disk"}); S=$(sed -n 's/^Made \([^.]*\)\. .*/\1/p' <<<"$out" | head -1)
  [ -n "$S" ] || die "no sandbox was made: $out"
  ID=$(jq -r --arg s "$S" '.sandboxes[$s].id' "$LIST"); now=$(limit_now)
  if [ -n "$disk" ]; then
    grep -q 'does not fit into the sandbox.s disk limit' <<<"$out" && pass "one that does not fit says so" || bad "one with $disk: $out"
    # Docker's own few files of a container are written by root, whom no limit stops
    [ "$now" = $((1024 * 1024)) ] && [ "$(used)" -le $((now + 1024)) ] && pass "and it stopped at its limit: $(used) of $now KB" || bad "it uses $(used) of $now KB"
  else
    [ "$now" = $((30 * 1024 * 1024)) ] && [ "$(used)" -gt $((1500 * 1024)) ] && pass "it has the source's 30 GB, and its data is in it: $(used) KB" || bad "it uses $(used) of $now KB: $out"
    api POST "/sandboxes/$S/start" >/dev/null; inner_ready
    [ "$(in_sb 'cat /root/kept')" = kept ] && pass "it runs with the source's files" || bad "its files are not there"
    all_numbered "the copy"
  fi
  api DELETE "/sandboxes/$S" >/dev/null
done
S=$SOURCE
kill "$EVENTS"
[ "$(wc -l < /tmp/measured)" = "$BEFORE" ] && pass "none of them was measured by going through its files" || bad "$(($(wc -l < /tmp/measured) - BEFORE)) measurements of sandboxes that have their limits"

echo; [ "$BAD" = 0 ] && echo "=== All checks passed ===" || { echo "=== $BAD checks failed ==="; docker compose logs --no-color --tail 40 p9m-quota docker-filter; exit 1; }
