#!/usr/bin/env bash
# Test for scripts/install-gvisor.sh: how it edits daemon.json, what it unpacks and removes, and a whole run with
# Docker, systemd and the download made up. The real install (root, systemd, dockerd) runs in CI's gVisor round.
# Needs jq, zstd, flock. Usage: bash tests/install-gvisor.sh
set -uo pipefail
cd "$(dirname "$0")/.."
RED='\033[0;31m'; GREEN='\033[0;32m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

# shellcheck source=../scripts/install-gvisor.sh
. scripts/install-gvisor.sh || fail "cannot source scripts/install-gvisor.sh"
pass "sourcing does not run the installer"
set +e
V=$GVISOR_VERSION

# The same release and flags wherever they are written
grep -qx "GVISOR_VERSION=\${GVISOR_VERSION:-$V}" images/gvisor/register.sh && pass "register.sh's version" || fail "version $V is not register.sh's"
for sum in "$GVISOR_SHA512_x86_64" "$GVISOR_SHA512_aarch64"; do
  [ ${#sum} = 128 ] && grep -qF "sum=$sum " images/gvisor/Dockerfile && pass "the Dockerfile's SHA-512 ${sum:0:8}" || fail "SHA-512 $sum is not the Dockerfile's"
done
grep -qF "arch=x86_64 sum=$GVISOR_SHA512_x86_64" images/gvisor/Dockerfile && grep -qF "arch=aarch64 sum=$GVISOR_SHA512_aarch64" images/gvisor/Dockerfile \
  && pass "each SHA-512 with its architecture" || fail "the SHA-512s are swapped"
flags=$(for f in scripts/install-gvisor.sh images/gvisor/register.sh check-host.sh; do grep -o "GVISOR_ARGS='[^']*'" "$f"; done)
[ "$(wc -l <<< "$flags")" = 3 ] && [ "$(sort -u <<< "$flags" | wc -l)" = 1 ] && pass "the same flags in the script, register.sh and check-host.sh" || fail "flags: $flags"

# gvisor_edit_daemon_json FILE FOLDER
F='["--net-raw","--allow-packet-socket-write","--allow-suid","--overlay2=none"]'
entry() { jq -c '.runtimes.gvisor' "$1"; }
mkdir "$tmp/etc"; cfg=$tmp/etc/daemon.json
echo '{"debug":true,"runtimes":{"mine":{"path":"/x"}}}' > "$cfg"
chmod 640 "$cfg"
gvisor_edit_daemon_json "$cfg" /g/1; [ $? = 0 ] && pass "adds the entry" || fail "adds"
[ "$(entry "$cfg")" = "{\"path\":\"/g/1/runsc\",\"runtimeArgs\":$F}" ] && pass "the entry" || fail "the entry: $(entry "$cfg")"
[ "$(jq -c '[.debug,.runtimes.mine.path]' "$cfg")" = '[true,"/x"]' ] && pass "keeps the rest" || fail "keeps the rest"
[ "$(stat -c %a "$cfg")" = 640 ] && pass "keeps the file's mode" || fail "mode $(stat -c %a "$cfg")"
cp "$cfg" "$tmp/first"
gvisor_edit_daemon_json "$cfg" /g/1; [ $? = 3 ] && cmp -s "$cfg" "$tmp/first" && pass "a second time changes nothing" || fail "a second time changes nothing"
gvisor_edit_daemon_json "$cfg" /g/2; [ $? = 0 ] && [ "$(jq -r .runtimes.gvisor.path "$cfg")" = /g/2/runsc ] && pass "another folder: changed" || fail "another folder"
jq '.runtimes.gvisor.runtimeArgs = ["--net-raw"]' "$cfg" > "$tmp/x" && cp "$tmp/x" "$cfg"
gvisor_edit_daemon_json "$cfg" /g/2; [ $? = 0 ] && [ "$(entry "$cfg" | jq -c .runtimeArgs)" = "$F" ] && pass "other flags: put right" || fail "other flags"
for bad in '{' '[1]' '{} {}' ''; do
  printf '%s' "$bad" > "$cfg"
  gvisor_edit_daemon_json "$cfg" /g/1; [ $? = 1 ] && [ "$(cat "$cfg")" = "$bad" ] && pass "refuses '$bad' and leaves it" || fail "'$bad' became '$(cat "$cfg")'"
done
[ "$(ls "$tmp/etc")" = daemon.json ] && pass "nothing left beside the file" || fail "left beside: $(ls "$tmp/etc")"
echo '{}' > "$tmp/real.json"; ln -sf "$tmp/real.json" "$cfg"
gvisor_edit_daemon_json "$cfg" /g/1; [ $? = 0 ] && [ -L "$cfg" ] && [ "$(jq -r .runtimes.gvisor.path "$tmp/real.json")" = /g/1/runsc ] \
  && pass "a symlink stays one: the file it names is edited" || fail "symlink: $(ls -l "$cfg")"

echo '{}' > "$tmp/synced.json"
sync() { [ $# = 0 ] || echo "${1##*/} $(jq -c .runtimes "$1") $(jq -c .runtimes "$tmp/synced.json")" >> "$tmp/syncs"; }
gvisor_edit_daemon_json "$tmp/synced.json" /g/1
unset -f sync
[ "$(cat "$tmp/syncs" 2>/dev/null)" = "synced.json.p9m {\"gvisor\":{\"path\":\"/g/1/runsc\",\"runtimeArgs\":$F}} null" ] && pass "the new file is on disk before it takes the old one's place" || fail "sync: $(cat "$tmp/syncs" 2>&1)"

# gvisor_fetch ARCH, with a made-up download
mkdir "$tmp/tar"; printf '#!/bin/sh\n' > "$tmp/tar/runsc"; chmod 755 "$tmp/tar/runsc"; touch "$tmp/tar/other"
tar --owner=1234 --group=1234 -cf - -C "$tmp/tar" . | zstd -q > "$tmp/gvisor.tar.zstd"
curl() { echo "$*" >> "$tmp/downloads"; [ -z "${NO_NET:-}" ] || return 6; while [ "$1" != -o ]; do shift; done; cp "$tmp/gvisor.tar.zstd" "$2"; }
GVISOR_ROOT=$tmp/opt/gvisor
# Where mktemp puts the download
export TMPDIR=$tmp/dl; mkdir "$TMPDIR"
gvisor_fetch x86_64 2>"$tmp/err"; [ $? != 0 ] && grep -q SHA-512 "$tmp/err" && [ ! -e "$tmp/opt" ] && pass "a wrong SHA-512: refused, nothing in $GVISOR_ROOT" || fail "wrong SHA-512: $(cat "$tmp/err"; ls -R "$tmp/opt" 2>&1)"
grep -q "/release/${V%.*}${V#"${V%.*}"}/x86_64/gvisor.tar.zstd" "$tmp/downloads" && pass "the release's address" || fail "address: $(cat "$tmp/downloads")"
NO_NET=1; gvisor_fetch x86_64 2>/dev/null; [ $? != 0 ] && [ ! -e "$tmp/opt" ] && pass "no network: nothing in $GVISOR_ROOT" || fail "no network"
unset NO_NET
sum=$(sha512sum "$tmp/gvisor.tar.zstd"); GVISOR_SHA512_x86_64=${sum%% *}
# What a run that was stopped while unpacking leaves
mkdir -p "$GVISOR_ROOT/$V.new"; touch "$GVISOR_ROOT/$V.new/half"
(umask 022; gvisor_fetch x86_64); [ $? = 0 ] && [ -x "$GVISOR_ROOT/$V/runsc" ] && [ -e "$GVISOR_ROOT/$V/other" ] && [ ! -e "$GVISOR_ROOT/$V/half" ] \
  && [ "$(ls "$GVISOR_ROOT")" = "$V" ] && pass "unpacks the whole tarball, under the version's name only" || fail "unpack: $(ls -R "$GVISOR_ROOT")"
# As root, tar would give the files the archive's owner (run as root, this shows it)
[ "$(stat -c %u "$GVISOR_ROOT/$V/runsc")" = "$(command id -u)" ] && pass "the files are the installer's, not the archive's owner's" || fail "owner: $(stat -c %u:%g "$GVISOR_ROOT/$V/runsc")"
[ -z "$(ls "$TMPDIR")" ] && pass "no download is left" || fail "download left: $(ls -R "$TMPDIR")"
# A default ACL on the folder above (as GitHub's runners have on /opt) counts instead of the umask
mkdir "$tmp/open"
if command -v setfacl >/dev/null && setfacl -d -m u::rwx,g::rwx,o::rwx "$tmp/open" 2>/dev/null; then
  mkdir "$tmp/open/control"; [ "$(stat -c %a "$tmp/open/control")" = 777 ] || fail "the control: a new folder there is $(stat -c %a "$tmp/open/control"), not 777"
  (GVISOR_ROOT=$tmp/open/gvisor; umask 022; tar() { stat -c %a "$GVISOR_ROOT" "$GVISOR_ROOT/$V.new" | paste -sd ' ' > "$tmp/unpacking"; command tar "$@"; }; gvisor_fetch x86_64); [ $? = 0 ] && [ -x "$tmp/open/gvisor/$V/runsc" ] && [ -z "$(find "$tmp/open/gvisor" ! -type l -perm /022)" ] \
    && pass "nobody else can write there, below a folder open to all" || fail "open to others: $(find "$tmp/open/gvisor" -perm /022 -exec stat -c '%a %n' {} +)"
  [ "$(cat "$tmp/unpacking") $(stat -c %a "$tmp/open/gvisor/$V")" = "755 700 755" ] && pass "while it is unpacked the new folder is the installer's alone" || fail "modes while unpacking, and after: $(cat "$tmp/unpacking") $(stat -c %a "$tmp/open/gvisor/$V")"
else echo "skipped: no default ACL can be set here"; fi

# Docker is made up: it lists what $tmp/listed says
docker() { case "$1" in info) [ -z "${NO_INFO:-}" ] || return 1; cat "$tmp/listed" 2>/dev/null || echo '{}' ;; run) echo "$*" >> "$tmp/runs" ;; esac; }

# gvisor_clean, over a made-up /proc: a process is a folder with its exe
GVISOR_PROC=$tmp/proc GVISOR_CLEAN_WAIT=0
runs() { mkdir -p "$tmp/proc/$1"; ln -sfn "$2" "$tmp/proc/$1/exe"; }
old() { mkdir -p "$GVISOR_ROOT/$1/sub"; touch "$GVISOR_ROOT/$1/runsc" "$GVISOR_ROOT/$1/sub/shim"; }
touch "$tmp/other"; runs 1 "$tmp/other"
old 20260101.0; old 20260202.0; old 20260303.0.new; mkdir "$GVISOR_ROOT/mine"
runs 9 "$GVISOR_ROOT/20260101.0/sub/shim"
gvisor_clean >/dev/null
[ "$(ls "$GVISOR_ROOT" | tr '\n' ' ')" = "20260101.0 $V mine " ] && pass "removes what nothing runs, keeps the one in use and what it did not make" || fail "clean: $(ls "$GVISOR_ROOT")"
rm -rf "$tmp/proc/9"
# A live process whose executable cannot be told: in doubt they stay
mkdir -p "$tmp/proc/5"; echo '5 (x) S 1 1 1 0 -1 4194560 1' > "$tmp/proc/5/stat"
gvisor_clean >/dev/null; [ -d "$GVISOR_ROOT/20260101.0" ] && pass "a process that cannot be told: kept" || fail "removed in doubt"
rm -rf "$tmp/proc/5"
# Started between the two looks
sleep() { runs 9 "$GVISOR_ROOT/20260101.0/runsc"; }
gvisor_clean >/dev/null; [ -d "$GVISOR_ROOT/20260101.0" ] && pass "started between the two looks: kept" || fail "removed although started"
unset -f sleep; rm -rf "$tmp/proc/9"
gvisor_clean >/dev/null; [ ! -e "$GVISOR_ROOT/20260101.0" ] && pass "no longer run: removed" || fail "not removed"

# A busy host: the list of what runs is far longer than one argument of a program may be (128 KiB)
old 20260101.0
inode=$(stat -c %d:%i "$GVISOR_ROOT/20260101.0/runsc")
real_running=$(declare -f gvisor_running)
gvisor_running() { seq -f '999:%.0f' 20000; echo "$inode"; }
gvisor_clean >/dev/null; [ -d "$GVISOR_ROOT/20260101.0" ] && pass "a very long list of processes: the one in use is found and kept" || fail "a long list: removed although in use"
gvisor_running() { echo "$inode"; }
grep() { return 2; }
gvisor_clean >/dev/null; [ -d "$GVISOR_ROOT/20260101.0" ] && pass "a grep that fails: kept" || fail "removed because grep failed"
unset -f grep
gvisor_running() { seq -f '999:%.0f' 20000; }
gvisor_clean >/dev/null; [ ! -e "$GVISOR_ROOT/20260101.0" ] && pass "a very long list without it: removed" || fail "a long list: not removed"
eval "$real_running"

# A runtime of Docker's that points into an older folder
old 20260101.0
echo "{\"mine\":{\"path\":\"$GVISOR_ROOT/20260101.0/runsc\"}}" > "$tmp/listed"
gvisor_clean > "$tmp/out"; [ -d "$GVISOR_ROOT/20260101.0" ] && grep -q 'runtime mine' "$tmp/out" && pass "a runtime points into it: kept, and said" || fail "runtime: $(cat "$tmp/out")"
ln -s "$GVISOR_ROOT/20260101.0" "$tmp/current"
echo "{\"mine\":{\"path\":\"$tmp/current/runsc\"}}" > "$tmp/listed"
gvisor_clean >/dev/null; [ -d "$GVISOR_ROOT/20260101.0" ] && pass "a runtime points into it over a symlink: kept" || fail "symlinked runtime: removed"
NO_INFO=1; gvisor_clean >/dev/null; unset NO_INFO
[ -d "$GVISOR_ROOT/20260101.0" ] && pass "Docker's runtimes cannot be told: kept" || fail "removed without Docker's list"
echo '{"runc":{"path":"runc"}}' > "$tmp/listed"
gvisor_clean >/dev/null; [ ! -e "$GVISOR_ROOT/20260101.0" ] && pass "no runtime points into it: removed" || fail "not removed"

# A whole run: root, systemd and Docker are made up. Docker lists what daemon.json had at its last reload
GVISOR_DAEMON_JSON=$tmp/run/docker/daemon.json GVISOR_ROOT=$tmp/run/opt GVISOR_WAIT=0
rm -rf "$tmp/proc"; runs 1 "$tmp/other"
uname() { echo x86_64; }
UID_IS=0; id() { echo "$UID_IS"; }
ACTIVE=yes RELOADS=yes
systemctl() {
  case "$1" in
    is-active) [ "$ACTIVE" = yes ] ;;
    cat) echo "ExecStart=/usr/bin/dockerd -H fd:// ${DOCKERD_ARGS:-}" ;;
    reload) echo "$*" >> "$tmp/systemctl"; [ "$RELOADS" != yes ] || jq -c '.runtimes // {}' "$GVISOR_DAEMON_JSON" > "$tmp/listed" ;;
    *) echo "$*" >> "$tmp/systemctl" ;;
  esac
}
GVISOR_LOCK=$tmp/lock
timeout() { shift; "$@"; }
reset() { rm -rf "$tmp/run" "$tmp/listed" "$tmp/systemctl" "$tmp/runs" "$tmp/downloads"; }
# In a shell of its own, with the script's own set -e: main sets traps and exits
run() { ( set -e; main "$@" ) > "$tmp/out" 2>&1; }

reset; UID_IS=1000
run; [ $? != 0 ] && grep -q 'run as root' "$tmp/out" && [ ! -e "$tmp/run" ] && pass "not root: refused" || fail "not root: $(cat "$tmp/out")"
UID_IS=0 ACTIVE=no
run; [ $? != 0 ] && grep -q 'Docker is not running' "$tmp/out" && [ ! -e "$tmp/run" ] && [ ! -e "$tmp/downloads" ] && pass "Docker not running: refused before anything" || fail "not running: $(cat "$tmp/out")"
ACTIVE=yes
mkdir -p "$tmp/run/docker"; echo '{' > "$GVISOR_DAEMON_JSON"
run; [ $? != 0 ] && [ "$(cat "$GVISOR_DAEMON_JSON")" = '{' ] && [ ! -e "$GVISOR_ROOT" ] && [ ! -e "$tmp/systemctl" ] && pass "a broken daemon.json: refused before anything, left as it is" || fail "broken: $(cat "$tmp/out")"

reset
run --yes; [ $? = 0 ] && pass "installs with no daemon.json" || fail "install: $(cat "$tmp/out")"
grep -q "^gVisor $V is installed.*If ALLOWED_RUNTIMES is set in Purgatorium's .env, add gvisor to it (empty already allows it)" "$tmp/out" && pass "says when ALLOWED_RUNTIMES needs it" || fail "last words: $(tail -1 "$tmp/out")"
[ "$(jq -r .runtimes.gvisor.path "$GVISOR_DAEMON_JSON")" = "$GVISOR_ROOT/$V/runsc" ] && [ -x "$GVISOR_ROOT/$V/runsc" ] && pass "the folder and the entry" || fail "entry: $(cat "$GVISOR_DAEMON_JSON")"
[ "$(cat "$tmp/systemctl")" = 'reload docker' ] && pass "Docker is reloaded, nothing else" || fail "systemctl: $(cat "$tmp/systemctl")"
grep -qx 'run --rm --runtime gvisor ghcr.io/csakaszamok/alpine:3.22 true' "$tmp/runs" && pass "a test container" || fail "test run: $(cat "$tmp/runs")"
cp "$GVISOR_DAEMON_JSON" "$tmp/first"; rm "$tmp/systemctl" "$tmp/downloads"
run; [ $? = 0 ] && cmp -s "$GVISOR_DAEMON_JSON" "$tmp/first" && [ ! -e "$tmp/systemctl" ] && [ ! -e "$tmp/downloads" ] \
  && pass "a second run changes nothing: no download, no reload" || fail "second run: $(cat "$tmp/out")"

# Stopped after daemon.json was written and before the reload
rm "$tmp/listed"
run; [ $? = 0 ] && [ "$(cat "$tmp/systemctl")" = 'reload docker' ] && pass "written but not yet listed: reloaded" || fail "no reload: $(cat "$tmp/out")"
# The same path listed with other flags
rm "$tmp/systemctl"; jq -c '.gvisor.runtimeArgs = []' "$tmp/listed" > "$tmp/x" && cp "$tmp/x" "$tmp/listed"
run; [ $? = 0 ] && [ "$(cat "$tmp/systemctl")" = 'reload docker' ] && pass "listed with other flags: reloaded" || fail "no reload: $(cat "$tmp/out")"

reset; : > "$tmp/listed"; mkdir -p "$tmp/run/docker"; : > "$GVISOR_DAEMON_JSON"
run; [ $? = 0 ] && [ "$(jq -r .runtimes.gvisor.path "$GVISOR_DAEMON_JSON")" = "$GVISOR_ROOT/$V/runsc" ] && pass "an empty daemon.json" || fail "empty: $(cat "$tmp/out")"

reset; RELOADS=no
run; [ $? != 0 ] && grep -q 'does not list' "$tmp/out" && [ ! -e "$tmp/runs" ] && pass "Docker does not take it: an error, no test run" || fail "not listed: $(cat "$tmp/out")"
RELOADS=yes

reset; NO_NET=1
run; [ $? != 0 ] && grep -q 'failed.*downloading' "$tmp/out" && [ ! -e "$GVISOR_ROOT" ] && [ ! -e "$GVISOR_DAEMON_JSON" ] && pass "no network: nothing changed, the step named" || fail "no network: $(cat "$tmp/out")"

# Runtimes Docker has from dockerd's command line, not from the file: a reload would drop them
unset NO_NET
reset; mkdir -p "$tmp/run/docker"; echo '{"runtimes":{"mine":{"path":"/x"}}}' > "$GVISOR_DAEMON_JSON"
echo '{"runc":{"path":"runc"},"io.containerd.runc.v2":{"path":"runc"},"mine":{"path":"/x"},"crun":{"path":"/c"}}' > "$tmp/listed"
cp "$GVISOR_DAEMON_JSON" "$tmp/first"
DOCKERD_ARGS='--add-runtime crun=/c'
run; [ $? != 0 ] && grep -q 'crun' "$tmp/out" && grep -q -- '--add-runtime' "$tmp/out" && ! grep -q 'mine\|io.containerd' "$tmp/out" \
  && cmp -s "$GVISOR_DAEMON_JSON" "$tmp/first" && [ ! -e "$GVISOR_ROOT" ] && [ ! -e "$tmp/systemctl" ] && [ ! -e "$tmp/downloads" ] \
  && pass "a runtime the file does not name: refused by name before anything changes" || fail "crun: $(cat "$tmp/out")"
grep -q 'restart Docker' "$tmp/out" && pass "given on dockerd's command line: out of it, and a restart" || fail "command line: $(cat "$tmp/out")"
DOCKERD_ARGS=
run; [ $? != 0 ] && grep -q 'crun' "$tmp/out" && ! grep -q -- 'restart\|--add-runtime' "$tmp/out" && [ ! -e "$tmp/systemctl" ] \
  && pass "not on dockerd's command line: no restart is asked for" || fail "no command line: $(cat "$tmp/out")"
rm "$GVISOR_DAEMON_JSON"
run; [ $? != 0 ] && grep -q 'crun.*mine\|mine.*crun' "$tmp/out" && [ ! -e "$GVISOR_DAEMON_JSON" ] && pass "also without a daemon.json" || fail "no file: $(cat "$tmp/out")"

# Its own entry gone from daemon.json, while Docker still has it from an earlier run
reset; mkdir -p "$tmp/run/docker"; echo '{"debug":true}' > "$GVISOR_DAEMON_JSON"
echo "{\"runc\":{\"path\":\"runc\"},\"gvisor\":{\"path\":\"$GVISOR_ROOT/20260101.0/runsc\"}}" > "$tmp/listed"
run; [ $? = 0 ] && [ "$(jq -c '[.debug,.runtimes.gvisor.path]' "$GVISOR_DAEMON_JSON")" = "[true,\"$GVISOR_ROOT/$V/runsc\"]" ] \
  && pass "its own entry lost from the file: written again" || fail "own entry: $(cat "$tmp/out")"
reset; echo '{"gvisor":{"path":"/usr/local/bin/runsc"}}' > "$tmp/listed"
run; [ $? != 0 ] && grep -q 'does not name: gvisor' "$tmp/out" && [ ! -e "$GVISOR_DAEMON_JSON" ] && pass "a gvisor of somebody else's: refused" || fail "another gvisor: $(cat "$tmp/out")"

NO_INFO=; reset; echo '{"runc":{"path":"runc"},"io.containerd.runc.v2":{"path":"runc"}}' > "$tmp/listed"
run; [ $? = 0 ] && pass "Docker's own runtimes need no entry" || fail "stock: $(cat "$tmp/out")"

# A tool that is missing: apt-get, without restarting services (needrestart could restart containerd or sysbox)
reset
command() { if [ "$*" = '-v zstd' ] && [ ! -e "$tmp/apt" ]; then return 1; fi; builtin command "$@"; }
apt-get() { echo "$1 ${NEEDRESTART_SUSPEND:-unset} ${DEBIAN_FRONTEND:-unset}" >> "$tmp/apt"; }
run; [ $? = 0 ] && [ "$(cat "$tmp/apt" 2>/dev/null)" = $'update 1 noninteractive\ninstall 1 noninteractive' ] && pass "apt-get: no service is restarted, nothing asked" || fail "apt-get: $(cat "$tmp/apt" 2>&1; cat "$tmp/out")"
unset -f command apt-get

# Two runs at once would write the same files
reset
exec 8>"$GVISOR_LOCK"; flock -n 8
run; [ $? != 0 ] && grep -q 'another run' "$tmp/out" && [ ! -e "$tmp/run" ] && [ ! -e "$tmp/downloads" ] && pass "a second run at once: refused" || fail "lock: $(cat "$tmp/out")"
exec 8>&-
run; [ $? = 0 ] && pass "after the first one: goes on" || fail "lock left: $(cat "$tmp/out")"
