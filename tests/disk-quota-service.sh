#!/usr/bin/env bash
# Integration test: p9m-quota (services/diskQuota), the service of docker-compose.yml with this checkout's image, on an
# ext4 with project quotas: a sandbox's volume, container and SSH keys stop at one limit together, also when it wrote
# while they were numbered; links are not followed; limits come back after a restart; where limits do not hold it says so.
# A sandbox from before the limits gets its number with all it has, links and devices too, and a removed one's is free.
#
# Usage: sudo bash tests/disk-quota-service.sh   (from the root of the checkout; about 3 minutes with the image's build)
#
# As root, on a throwaway machine: it makes a disk in a file, mounts it over opt/sandboxes, and may install the kernel's
# quota module. Docker's own data is not touched: the service is given a folder that looks like it.
set -Eeuo pipefail
export LC_ALL=C COMPOSE_PROJECT_NAME=p9m COMPOSE_FILE=docker-compose.yml:docker-compose.dev.yml
export ADMIN_TOKEN=not-used SANDBOX_DISK=200m DOCKER_ROOT=/srv/p9m-quota-test/docker CONTAINERD_ROOT=/srv/p9m-quota-test/containerd
FS=/srv/p9m-quota-test IMG=/p9m-quota-test.img ALPINE=ghcr.io/csakaszamok/alpine:3.22
A=$(printf 'a%.0s' {1..64}) MARK=.p9m-quota-$(printf '0%.0s' {1..32})

pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*" >&2; docker compose logs --no-color p9m-quota 2>&1 | tail -20 >&2; exit 1; }
trap '[ "$BASH_SUBSHELL" != 0 ] || echo "FAIL: line $LINENO ended the test: $BASH_COMMAND" >&2' ERR

# ask CALL JSON; expect CALL JSON ANSWER
ask() { curl -sS --max-time 60 --unix-socket "$SOCKET" "http://p9m-quota/$1" -d "$2"; }
expect() { local got; got=$(ask "$1" "$2"); [[ "$got" == $3 ]] || fail "$1 $2: $got, not $3"; }
# As a sandbox does: a process without CAP_SYS_RESOURCE, which no quota holds back. What dd says, its error before its count
writes() { docker run --rm --network none -v "$1:/d" "$ALPINE" dd if=/dev/zero of=/d/big bs=1M count="$2" conv=fsync 2>&1 || true; }
number_of() { lsattr -pd "$1" | awk '{ print $1 }'; }
limit_of() { quota -P -w --show-mntpoint --hide-device "$1" 2>/dev/null | awk -v fs="$FS" '$1 == fs { print $4 }'; }
started() { for _ in $(seq 1 60); do [ ! -S "$SOCKET" ] || { ask nothing '{}' >/dev/null 2>&1 && return 0; }; sleep 0.5; done; fail "p9m-quota does not answer"; }
restarted() { docker compose restart p9m-quota >/dev/null 2>&1; started; }
new_volume() { mkdir -p "$DOCKER_ROOT/volumes/$1/_data"; }

echo "---- a disk whose quotas count, and do not hold yet"
apt-get -qq update && apt-get -qq install -y quota jq >/dev/null
modprobe quota_v2 2>/dev/null || { apt-get -qq install -y "linux-modules-extra-$(uname -r)" >/dev/null; modprobe quota_v2; }
truncate -s 4G "$IMG"; mkfs.ext4 -q "$IMG"; tune2fs -O project -Q prjquota "$IMG" >/dev/null
mkdir -p "$FS" opt/sandboxes; mount -o loop "$IMG" "$FS"
mkdir -p "$FS"/{docker/{volumes,containers,overlay2},containerd,sandboxes}; mount --bind "$FS/sandboxes" opt/sandboxes

docker compose build -q p9m-quota
docker compose up -d --no-deps p9m-quota
SOCKET=$(docker volume inspect -f '{{.Mountpoint}}' p9m_p9m_quota)/quota.sock LIST=$(dirname "$SOCKET")/numbers.json
started
new_volume p9m-a_docker_data
expect sandbox '{"sandbox":"p9m-a","fresh":true}' '{"limited":false}'
jq -e '.hard == false and (.why | contains("no project quotas"))' "$LIST" >/dev/null || fail "$(cat "$LIST")"
pass "quotas that only count are no limit, and the service says so"

quotaon -P "$FS"
expect sandbox '{"sandbox":"p9m-a","fresh":true}' '{"limited":true}'
expect volume '{"sandbox":"p9m-a","volume":"p9m-a_docker_data"}' '{"limited":true}'
[ "$(number_of "$DOCKER_ROOT/volumes/p9m-a_docker_data/_data")" = 1000000 ] || fail "the volume has no number"
[ "$(limit_of 1000000)" = 204800 ] || fail "the limit is $(limit_of 1000000) KB, not 204800"
pass "turned on, a new sandbox gets a number and its limit without a restart"

echo "---- its container"
L="$DOCKER_ROOT/overlay2/layer" KEYS="$FS/sandboxes/someone/p9m-a/ssh-host-keys"
mkdir -p "$DOCKER_ROOT/containers/$A" "$L"/{diff/etc,work/work} "$DOCKER_ROOT/overlay2/other/diff" "$KEYS" "$FS/elsewhere"
chmod 700 "$L/work" "$DOCKER_ROOT/containers/$A"; touch "$L/diff/$MARK" "$L/diff/etc/hosts" "$KEYS/key" "$FS/elsewhere/file"
ln -s "$FS/elsewhere" "$L/diff/link"; ln -s "$FS/elsewhere/file" "$KEYS/link"; mknod "$L/diff/etc/gone" c 0 0; mkfifo "$KEYS/pipe"
chown 1000:1000 "$KEYS/key"; chmod 000 "$KEYS/key"
container() { echo "{\"sandbox\":\"p9m-a\",\"container\":\"$A\",\"folder\":\"someone/p9m-a\",\"mark\":\"$MARK\",\"limit\":$1}"; }
expect container "$(container null)" '{"limited":true}'
for f in "$DOCKER_ROOT/containers/$A" "$L"/{diff,diff/etc,diff/etc/hosts,work,work/work,work-sysbox} "$KEYS" "$KEYS/key"; do [ "$(number_of "$f")" = 1000000 ] || fail "$f has no number"; done
for f in "$FS/elsewhere" "$FS/elsewhere/file" "$DOCKER_ROOT/overlay2/other/diff" "$FS/sandboxes/someone/p9m-a"; do [ "$(number_of "$f")" = 0 ] || fail "$f has a number"; done
[ ! -e "$L/diff/$MARK" ] || fail "the mark is still in the container"
pass "all of a container's own files have the number, what its links lead to does not"
# Sysbox changes the image's files through a work folder that it would make itself, without the number
from_sysbox() { mkdir -p "$L/work-sysbox/work"; echo x > "$L/work-sysbox/work/file"; perl -e 'rename($ARGV[0], $ARGV[1]) or die "$!\n"' "$L/work-sysbox/work/file" "$L/diff/file" 2>&1; }
[ "$(stat -c '%a %u' "$L/work-sysbox")" = "700 0" ] || fail "sysbox's work folder: $(stat -c '%a %u' "$L/work-sysbox")"
out=$(from_sysbox) || fail "from sysbox's work folder nothing can be moved: $out"
pass "sysbox's work folder is there before its first start, with the number"

out=$(writes "$L/diff" 120); [[ "$out" == *"125829120 bytes"* ]] || fail "120 MB within the limit: $out"
out=$(writes "$KEYS" 60); [[ "$out" == *"62914560 bytes"* ]] || fail "60 MB more: $out"
out=$(writes "$DOCKER_ROOT/volumes/p9m-a_docker_data/_data" 120); [[ "$out" == *"Quota exceeded"* ]] || fail "120 MB more, past the limit: $out"
out=$(writes "$DOCKER_ROOT/containers/$A" 40); [[ "$out" == *"Quota exceeded"* ]] || fail "past the limit: $out"
rm "$L/diff/big" "$KEYS/big" "$DOCKER_ROOT/volumes/p9m-a_docker_data/_data/big"
out=$(docker run --rm --network none -v "$DOCKER_ROOT/volumes/p9m-a_docker_data/_data:/d" "$ALPINE" sh -c 'cd /d && seq 1 30000 | xargs -n 500 touch 2>/dev/null; echo made $(ls | wc -l)' 2>&1 | tail -1)
made=${out##* }; [ "$made" -gt 25000 ] && [ "$made" -lt 25600 ] || fail "files: $out, where the limit is 25600"
find "$DOCKER_ROOT/volumes/p9m-a_docker_data/_data" -type f -delete
pass "the volume, the container's files and the keys stop at one limit together; so does the number of files"

echo "---- a limit below what it uses"
out=$(writes "$L/diff" 120); [[ "$out" == *"125829120 bytes"* ]] || fail "120 MB: $out"
B=${A//a/b} L2="$DOCKER_ROOT/overlay2/next"; mkdir -p "$L2"/{diff,work} "$DOCKER_ROOT/containers/$B"; touch "$L2/diff/$MARK" "$L2/diff/new"
expect container "$(container 41943040 | sed "s/$A/$B/")" '{"limited":true}'
[ "$(number_of "$L2/diff/new")" = 1000000 ] || fail "the number is $(number_of "$L2/diff/new")"
# For its start it has 100 MB above what it uses
now=$(limit_of 1000000); [ "$now" -gt 225000 ] && [ "$now" -lt 226500 ] || fail "the limit for its start is $now KB"
out=$(writes "$L2/diff" 120); [[ "$out" == *"Quota exceeded"* ]] || fail "120 MB more, over the limit: $out"
rm "$L/diff/big"; rm -f "$L2/diff/big"
expect start '{"sandbox":"p9m-a"}' '{"limited":true}'
pass "its next container gets the number all the same, and a little room to start"

echo "---- numbered while something writes there"
expect limit '{"sandbox":"p9m-a","limit":2147483648}' '{"limited":true}'
[ "$(limit_of 1000000)" = 2097152 ] || fail "the admin's limit is $(limit_of 1000000) KB"
# What it uses, as the kernel says it
writes "$L/diff" 50 >/dev/null; sync
uses=$(ask uses '{}' | jq -c '.sandboxes["p9m-a"] | [.used.bytes / 1024, .limit, .held.bytes]')
[ "$uses" = "[$(quota -P -w --show-mntpoint --hide-device 1000000 2>/dev/null | awk -v fs="$FS" '$1 == fs { print $2 + 0 }'),2147483648,2147483648]" ] || fail "it says that p9m-a uses $uses"
rm "$L/diff/big"
expect sandbox '{"sandbox":"p9m-b","fresh":true}' '{"limited":true}'
# Room for all that is written below
setquota -P 1000001 0 2097152 0 200000 "$FS"
new_volume p9m-b_sandbox_root; B="$DOCKER_ROOT/volumes/p9m-b_sandbox_root/_data"
docker run -d --rm --name p9m-quota-writer --network none -v "$B:/d" "$ALPINE" sh -c 'i=0; while [ ! -e /d/stop ]; do mkdir -p /d/$i/a/b; echo x > /d/$i/a/b/f; mv /d/$i/a/b/f /d/$i/g 2>/dev/null; i=$((i+1)); done; echo $i > /d/made; sleep 1' >/dev/null
sleep 2
expect volume '{"sandbox":"p9m-b","volume":"p9m-b_sandbox_root"}' '{"limited":true}'
sleep 2; touch "$B/stop"; docker wait p9m-quota-writer >/dev/null 2>&1 || true
# touch above is this script's: the folder gives its number to that file as well
missing=$(lsattr -R -a -p "$B" 2>/dev/null | awk 'NF >= 3 && $1 ~ /^[0-9]+$/ && $1 != 1000001 && $NF !~ /\/\.\.$/')
[ -z "$missing" ] || fail "without the number: $(wc -l <<<"$missing"): $(head -3 <<<"$missing")"
pass "nothing of $(cat "$B/made") rounds of writing is without the number"
find "$B" -mindepth 1 -delete

echo "---- what it does not do"
mkdir -p "$FS/sandboxes/someone/p9m-b"; ln -s "$FS/elsewhere" "$FS/sandboxes/someone/p9m-b/ssh-host-keys"; touch "$L/diff/$MARK"
got=$(ask container "$(container null | sed 's/p9m-a/p9m-b/g')"); [[ "$got" == '{"error":'*ssh-host-keys* && "$got" != *Quota* ]] || fail "through a link: $got"
[ "$(number_of "$FS/elsewhere")" = 0 ] || fail "it went through a link"
expect volume '{"sandbox":"p9m-b","volume":"p9m-a_docker_data"}' '{"error":*'
expect volume '{"sandbox":"p9m-old","volume":"p9m-old_docker_data"}' '{"limited":false}'
expect sandbox '{"sandbox":"p9m-old","fresh":false}' '{"limited":false}'
pass "no link is followed, no volume of another sandbox's is numbered, and one that has data already is left alone"

echo "---- one from before the limits, which uses more than its limit"
O="$DOCKER_ROOT/volumes/p9m-old_docker_data/_data" L3="$DOCKER_ROOT/overlay2/old" C=${A//a/c}
mkdir -p "$O"/{lower,sub/deep} "$L3"/{diff/etc,work/work} "$DOCKER_ROOT/containers/$C" "$FS/sandboxes/someone/p9m-old/ssh-host-keys"
head -c 300M /dev/zero > "$O/data"; echo mine > "$O/sub/deep/file"; ln "$O/sub/deep/file" "$O/sub/hard"
ln -s /elsewhere "$O/sub/link"; ln -s "$(printf 'x%.0s' {1..4000})" "$O/sub/long"; mknod "$O/lower/gone" c 0 0; mkfifo -m 622 "$O/sub/pipe"; echo x > "$O/sub/still"; chattr +i "$O/sub/still"
chown -h 1234:4321 "$O/sub/link" "$O/lower/gone"; touch -h -d 2001-02-03T04:05:06 "$O/sub/link" "$O/lower/gone"; touch -d 2002-03-04T05:06:07 "$O/sub" "$O/lower"; touch "$L3/diff/$MARK"
# Deeper than the service has folders open at once; a file of the owner's with the name of the service's own folder; and
# what a run that was ended left in that
perl -e 'mkdir $ARGV[0]; chdir $ARGV[0] or die; for (1..1200) { open F, ">f" or die; close F; symlink "x", "l" or die; mkdir "d"; chdir "d" or die }' "$O/levels"
echo mine > "$O/.p9m-quota-new"; mkdir "$O/../.p9m-quota-new"; echo left > "$O/../.p9m-quota-new/new"
about() { stat -c '%n %F %a %u:%g %Y %h %N' "$O"/lower "$O"/lower/gone "$O"/sub "$O"/sub/{deep,deep/file,hard,link,long,pipe,still}; }
before=$(about)
old() { echo "{\"sandbox\":\"p9m-old\",\"container\":\"$C\",\"folder\":\"someone/p9m-old\",\"mark\":\"$MARK\",\"limit\":null,\"volumes\":[\"p9m-old_docker_data\"],\"stopped\":$1}"; }
expect container "$(old false)" '{"limited":false}'
[ "$(number_of "$O/data")" = 0 ] || fail "numbered while it runs"
touch "$L3/diff/$MARK"; expect container "$(old true)" '{"limited":true}'
N=$(jq '.sandboxes["p9m-old"].id' "$LIST")
[ "$(about)" = "$before" ] || fail "its files are not as they were: $(diff <(echo "$before") <(about))"
for f in "$O"/{.,data,lower,sub,sub/deep,sub/deep/file,sub/hard} "$L3"/{diff/etc,work/work} "$DOCKER_ROOT/containers/$C" "$FS/sandboxes/someone/p9m-old/ssh-host-keys"; do [ "$(number_of "$f")" = "$N" ] || fail "$f has no number"; done
[ "$(jq '.sandboxes["p9m-old"].unfinished' "$LIST")" = null ] || fail "some of its files have no number"
# Every one of them, but for the file that nobody can change
all=$(find "$O" "$L3"/{diff,work,work-sysbox} "$DOCKER_ROOT/containers/$C" "$FS/sandboxes/someone/p9m-old/ssh-host-keys" -printf '%i\n' | sort -u | wc -l)
counted=$(repquota -Pn "$FS" | awk -v n="#$N" '$1 == n { print $6 }')
[ "$counted" = $((all - 1)) ] && [ "$all" -gt 3600 ] || fail "$counted files have the number, of $all"
[ "$(cat "$O/.p9m-quota-new")" = mine ] && [ ! -e "$O/../.p9m-quota-new" ] || fail "the service's own folder: $(ls -la "$O/..")"
# What has another number, or none, cannot be moved within its files (EXDEV); mv would copy it then, so not mv
for f in link long pipe; do perl -e 'rename($ARGV[0], $ARGV[1]) or die "$!\n"' "$O/sub/$f" "$O/lower/$f" || fail "$f cannot be moved"; done
perl -e 'rename($ARGV[0], $ARGV[1]) or die "$!\n"' "$O/lower/gone" "$O/sub/gone" || fail "the device cannot be moved"
now=$(limit_of "$N"); [ "$now" -gt $((1324 * 1024)) ] && [ "$now" -lt $((1334 * 1024)) ] || fail "it uses 300 MB, and its limit is $now KB"
rm "$O/data"; expect start '{"sandbox":"p9m-old"}' '{"limited":true}'
[ "$(limit_of "$N")" = 204800 ] || fail "with less in it, its limit is $(limit_of "$N") KB"
pass "all of it has its number, its links and devices are as they were; it had 1 GB more than it used, and has its limit now"

echo "---- a removed one"
expect gone '{"sandbox":"p9m-old"}' '{"freed":false}'
chattr -i "$O/sub/still"; rm -r "$DOCKER_ROOT/volumes/p9m-old_docker_data" "$L3" "$DOCKER_ROOT/containers/$C" "$FS/sandboxes/someone/p9m-old"
expect gone '{"sandbox":"p9m-old"}' '{"freed":true}'
[ "$(jq '.sandboxes["p9m-old"]' "$LIST")" = null ] || fail "it is still in the list"
[ "$(repquota -Pn "$FS" | grep -c "^#$N ")" = 0 ] || fail "its number is still in use: $(repquota -Pn "$FS" | grep "^#$N ")"
pass "its number is free once its last volume is gone"

echo "---- one with too many folders inside each other"
D="$DOCKER_ROOT/volumes/p9m-deep_docker_data/_data" L4="$DOCKER_ROOT/overlay2/deep" E=${A//a/d}
mkdir -p "$D" "$L4"/{diff,work} "$DOCKER_ROOT/containers/$E"
perl -e 'chdir $ARGV[0] or die; for (1..120000) { mkdir "d" or die "$!"; chdir "d" or die "$!" }' "$D"
deep() { touch "$L4/diff/$MARK"; expect container "{\"sandbox\":\"p9m-deep\",\"container\":\"$E\",\"folder\":\"someone/p9m-deep\",\"mark\":\"$MARK\",\"limit\":null,\"volumes\":[\"p9m-deep_docker_data\"],\"stopped\":true}" "$1"; }
halfway() { jq -e '.sandboxes["p9m-deep"] | .unfinished and .held == null' "$LIST" >/dev/null || fail "it is taken for one that has its limit: $(cat "$LIST")"; }
# AppArmor, which Ubuntu has, opens no path of more than 8 KB
deep '{"error":"anew: *p9m-deep_docker_data/_data, too many folders inside each other: *'; halfway
# On a server without it: the kernel keeps every folder above an open one in memory, until that is not enough
printf 'services: {p9m-quota: {mem_limit: 96m, memswap_limit: 96m, security_opt: ["apparmor=unconfined"]}}\n' > "$FS/unconfined.yml"
COMPOSE_FILE="$COMPOSE_FILE:$FS/unconfined.yml" docker compose up -d --no-deps p9m-quota >/dev/null 2>&1; started
sync; for _ in 1 2 3; do echo 2 > /proc/sys/vm/drop_caches; done
up() { docker inspect -f '{{.State.StartedAt}} {{.RestartCount}}' "$(docker compose ps -q p9m-quota)"; }
since=$(up); deep '{"error":"anew: ended by SIGKILL*'; halfway
expect start '{"sandbox":"p9m-a"}' '{"limited":true}'
[ "$(up)" = "$since" ] || fail "the service went down with it: $since, now $(up)"
docker compose up -d --no-deps p9m-quota >/dev/null 2>&1; started
rm -r "$D/d"; deep '{"limited":true}'
rm -r "$DOCKER_ROOT/volumes/p9m-deep_docker_data" "$L4" "$DOCKER_ROOT/containers/$E"; expect gone '{"sandbox":"p9m-deep"}' '{"freed":true}'
pass "it has no limit and is not taken for one that has; the service goes on for the others, and it gets its limit once they are gone"

echo "---- after a restart"
setquota -P 1000000 0 0 0 0 "$FS"; setquota -P 1000001 0 0 0 0 "$FS"
# As 0.29.9 and 0.29.10 left it, and sysbox made it
rm -r "$L/work-sysbox"; out=$(from_sysbox) && fail "a work folder without the number does no harm here: this test shows nothing"
[[ "$out" == *"cross-device"* ]] || fail "another error: $out"
restarted
out=$(from_sysbox) || fail "sysbox's work folder after a restart: $out"
pass "a sandbox whose sysbox work folder had no number gets it when the service starts"
[ "$(limit_of 1000000) $(limit_of 1000001)" = "2097152 204800" ] || fail "the limits after a restart: $(limit_of 1000000) $(limit_of 1000001)"
rm "$LIST"; restarted
expect sandbox '{"sandbox":"p9m-c","fresh":true}' '{"limited":true}'
[ "$(jq '.sandboxes["p9m-c"].id' "$LIST")" = 1000002 ] || fail "with the list lost, a number was given twice: $(cat "$LIST")"
pass "limits that were lost are set again, and a lost list gives no number twice"

touch "$L/diff/$MARK"
expect container "$(container null | sed 's/}$/,"volumes":["p9m-a_docker_data"],"stopped":true}/')" '{"limited":true}'
N=$(jq '.sandboxes["p9m-a"].id' "$LIST"); [ "$N" != 1000000 ] || fail "p9m-a has the number it had"
for f in "$L"/{diff,diff/etc,diff/etc/hosts,work,work-sysbox} "$KEYS/key" "$DOCKER_ROOT/volumes/p9m-a_docker_data/_data"; do [ "$(number_of "$f")" = "$N" ] || fail "$f has the number $(number_of "$f"), not $N"; done
for f in link etc/gone; do perl -e 'rename($ARGV[0], $ARGV[1]) or die "$!\n"' "$L/diff/$f" "$L/work/moved" || fail "$f cannot be moved"; done
pass "one whose number was lost gets a new one at its next start, for all it has"
echo; docker compose logs --no-color p9m-quota | tail -8
echo "ALL PASSED"
