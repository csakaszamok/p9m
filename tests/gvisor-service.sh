#!/usr/bin/env bash
# Test for images/gvisor/register.sh, the p9m-gvisor service: how it adds gvisor to a daemon.json, when it signals
# dockerd, which dockerd it takes. A made-up /proc and a made-up root of dockerd stand in for Docker Desktop's VM.
# Needs jq, curl and python3 (a made-up Docker on a socket). Usage: bash tests/gvisor-service.sh
set -uo pipefail
cd "$(dirname "$0")/.."
RED='\033[0;31m'; GREEN='\033[0;32m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

export GVISOR_PROC=$tmp/proc GVISOR_MARK=$tmp/registered GVISOR_WAIT=0
unset GVISOR_DIR GVISOR_VERSION
# shellcheck source=../images/gvisor/register.sh
. images/gvisor/register.sh || fail "cannot source images/gvisor/register.sh"
[ ! -e "$GVISOR_MARK" ] && pass "sourcing does nothing" || fail "sourcing ran the service"
[ "$GVISOR_DIR" = /var/lib/docker/volumes/p9m_gvisor/_data ] && pass "the volume as dockerd sees it" || fail "GVISOR_DIR: $GVISOR_DIR"
grep -qx "ENV GVISOR_VERSION=$GVISOR_VERSION" images/gvisor/Dockerfile && pass "the Dockerfile's gVisor version" || fail "version $GVISOR_VERSION is not the Dockerfile's"

# gvisor_merge
F='["--net-raw","--allow-packet-socket-write","--allow-suid","--overlay2=none"]'
entry() { jq -c '.runtimes.gvisor' "$1"; }
cfg=$tmp/daemon.json
echo '{"debug":true,"runtimes":{"mine":{"path":"/x"}}}' > "$cfg"
chmod 640 "$cfg"
gvisor_merge "$cfg" /g/1; [ $? = 0 ] && pass "adds the entry" || fail "adds"
[ "$(entry "$cfg")" = "{\"path\":\"/g/1/runsc\",\"runtimeArgs\":$F}" ] && pass "the entry" || fail "the entry: $(entry "$cfg")"
[ "$(jq -c '[.debug,.runtimes.mine.path]' "$cfg")" = '[true,"/x"]' ] && pass "keeps the rest" || fail "keeps the rest"
[ "$(stat -c %a "$cfg")" = 640 ] && pass "keeps the file's mode" || fail "mode $(stat -c %a "$cfg")"
gvisor_merge "$cfg" /g/1; [ $? = 3 ] && pass "a second time changes nothing" || fail "a second time changes nothing"
gvisor_merge "$cfg" /g/2; [ "$(jq -r .runtimes.gvisor.path "$cfg")" = /g/2/runsc ] && pass "another version" || fail "another version"
for bad in '{ "debug": ' '[]' '' '{} {}' '{"runtimes":[]}'; do
  printf %s "$bad" > "$cfg"
  gvisor_merge "$cfg" /g/1; [ $? = 1 ] && [ "$(cat "$cfg")" = "$bad" ] && pass "broken, left alone: '$bad'" || fail "broken: '$bad' became '$(cat "$cfg")'"
done
[ "$(ls "$tmp")" = daemon.json ] && pass "nothing left beside the file" || fail "left beside: $(ls "$tmp")"

# gvisor_answers and gvisor_has against a made-up Docker on a socket
mkdir -p "$tmp/s/run"
python3 - "$tmp/s/run/docker.sock" <<'EOF' &
import json, socketserver, sys
class H(socketserver.StreamRequestHandler):
    def handle(self):
        path = self.rfile.readline().split()[1]
        while self.rfile.readline().strip(): pass
        body = json.dumps({"Runtimes": {"gvisor": {"path": "/g/1/runsc"}}}) if path == b"/info" else "OK"
        code = "200 OK" if path in (b"/info", b"/_ping") else "404 Not Found"
        self.wfile.write(f"HTTP/1.1 {code}\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n{body}".encode())
socketserver.UnixStreamServer(sys.argv[1], H).serve_forever()
EOF
server=$!
for _ in $(seq 50); do [ -S "$tmp/s/run/docker.sock" ] && break; sleep 0.1; done
gvisor_answers "$tmp/s" && pass "dockerd answers" || fail "answers"
gvisor_answers "$tmp/nowhere" && fail "answers without a socket" || pass "no socket: does not answer"
gvisor_has "$tmp/s" /g/1/runsc && pass "Docker lists gvisor with the path" || fail "has"
gvisor_has "$tmp/s" /g/2/runsc && fail "has another path" || pass "another path: not listed"
command kill "$server"; wait "$server" 2>/dev/null

# A Docker that takes the connection and answers only after 2 s, as just after a start: /_ping is given 1 s, /info 5
mkdir -p "$tmp/slow/run"
python3 - "$tmp/slow/run/docker.sock" <<'EOF' &
import socketserver, sys, time
class H(socketserver.StreamRequestHandler):
    def handle(self):
        while self.rfile.readline().strip(): pass
        time.sleep(2)
        body = '{"Runtimes":{"gvisor":{"path":"/g/1/runsc"}}}'
        try: self.wfile.write(f"HTTP/1.1 200 OK\r\nContent-Length: {len(body)}\r\nConnection: close\r\n\r\n{body}".encode())
        except OSError: pass
socketserver.ThreadingUnixStreamServer(sys.argv[1], H).serve_forever()
EOF
server=$!
for _ in $(seq 50); do [ -S "$tmp/slow/run/docker.sock" ] && break; sleep 0.1; done
gvisor_answers "$tmp/slow" && fail "/_ping waited longer than 1 s" || pass "/_ping: 1 s"
gvisor_has "$tmp/slow" /g/1/runsc && pass "/info: more than 2 s" || fail "/info gave up"
command kill "$server"; wait "$server" 2>/dev/null

# gvisor_round: kill and the questions to dockerd are replaced
kill() { echo "$*" >> "$tmp/signals"; }
ANSWERS=yes
gvisor_answers() { [ "$ANSWERS" = yes ]; }
TAKES=yes
gvisor_has() { [ "$TAKES" = yes ] && [ "$(jq -r .runtimes.gvisor.path "$1/run/config/docker/daemon.json")" = "$2" ]; }
has=$(declare -f gvisor_has)
signals() { cat "$tmp/signals" 2>/dev/null; }
# stat PID START: field 22 is the start time; the name in it may hold spaces and brackets
stat_of() { mkdir -p "$tmp/proc/$1"; echo "$1 (docker) d) S 1 1 1 0 -1 4194560 1 0 0 0 1 1 0 0 20 0 9 0 $2 100 2 3" > "$tmp/proc/$1/stat"; }
stat_of 7 500
root=$tmp/proc/7/root
mkdir -p "$root"
gvisor_round "$root" 7; [ $? = 2 ] && [ -z "$(signals)" ] && pass "not Docker Desktop: 2, nobody signalled" || fail "not Docker Desktop: $(signals)"
gvisor_round "$tmp/proc/8/root" 8; [ $? = 1 ] && pass "a dockerd that is gone: try again" || fail "a dockerd that is gone"

cfg=$root/run/config/docker/daemon.json
mkdir -p "$(dirname "$cfg")"
echo '{}' > "$cfg"
gvisor_round "$root" 7; [ $? = 1 ] && [ "$(cat "$cfg")" = '{}' ] && [ -z "$(signals)" ] && pass "no runsc in the folder yet: try again" || fail "no runsc yet"
mkdir -p "$root$GVISOR_DIR/$GVISOR_VERSION"
touch "$root$GVISOR_DIR/$GVISOR_VERSION/runsc"; chmod 755 "$root$GVISOR_DIR/$GVISOR_VERSION/runsc"

ANSWERS=no
gvisor_round "$root" 7; [ $? = 1 ] && [ "$(cat "$cfg")" = '{}' ] && [ -z "$(signals)" ] && pass "dockerd still starting: not signalled" || fail "dockerd still starting: $(signals)"
ANSWERS=yes

printf '{' > "$cfg"
gvisor_round "$root" 7; [ $? = 1 ] && [ -z "$(signals)" ] && [ ! -e "$GVISOR_MARK" ] && pass "a broken daemon.json: nobody signalled" || fail "broken: $(signals)"
echo '{}' > "$cfg"

gvisor_round "$root" 7; [ $? = 0 ] && pass "registers" || fail "registers: $gvisor_why"
[ "$(jq -r .runtimes.gvisor.path "$cfg")" = "$GVISOR_DIR/$GVISOR_VERSION/runsc" ] && pass "the path dockerd sees" || fail "path: $(entry "$cfg")"
[ "$(signals)" = "-HUP 7" ] && pass "one HUP" || fail "signals: $(signals)"
[ "$(cat "$GVISOR_MARK")" = "7 500" ] && pass "marks the dockerd" || fail "mark: $(cat "$GVISOR_MARK")"
gvisor_round "$root" 7; [ $? = 0 ] && [ "$(signals)" = "-HUP 7" ] && pass "a second round signals nobody" || fail "second round: $(signals)"
echo '{}' > "$cfg"
stat_of 7 900
gvisor_round "$root" 7; [ $? = 0 ] && [ "$(signals)" = $'-HUP 7\n-HUP 7' ] && [ "$(cat "$GVISOR_MARK")" = "7 900" ] && pass "another start time is another dockerd" || fail "new dockerd: $(signals)"

# The same dockerd, the entry taken out of its file
rm "$tmp/signals"; echo '{}' > "$cfg"
gvisor_round "$root" 7; [ $? = 0 ] && [ "$(jq -r .runtimes.gvisor.path "$cfg")" = "$GVISOR_DIR/$GVISOR_VERSION/runsc" ] && [ "$(signals)" = "-HUP 7" ] \
  && pass "a removed entry comes back, with one HUP" || fail "removed entry: $(entry "$cfg") $(signals)"

# dockerd does not take it
rm "$tmp/signals"; TAKES=no; stat_of 7 1000
gvisor_round "$root" 7; [ $? = 1 ] && [ ! -e "$GVISOR_MARK" ] && [[ $gvisor_why == ERROR:* ]] && pass "not listed by Docker: an error, no mark" || fail "not taken: $gvisor_why"
why=$gvisor_why
gvisor_round "$root" 7; [ $? = 1 ] && [ "$(signals)" = "-HUP 7" ] && [ "$gvisor_why" = "$why" ] && pass "no second HUP for the same file and dockerd" || fail "HUP again: $(signals)"
TAKES=yes
gvisor_round "$root" 7; [ $? = 0 ] && [ "$(signals)" = "-HUP 7" ] && [ "$(cat "$GVISOR_MARK")" = "7 1000" ] && pass "listed later: marked, without another HUP" || fail "later: $(signals)"

# Docker rejects the reload for another setting; that setting is corrected, our entry is as it was
rm "$tmp/signals"; TAKES=no; stat_of 7 1050
gvisor_round "$root" 7; jq '.debug = "wrong"' "$cfg" > "$cfg.t" && command mv "$cfg.t" "$cfg"
rm "$tmp/signals"
gvisor_round "$root" 7; gvisor_round "$root" 7; [ "$(signals)" = "-HUP 7" ] && pass "a changed, still rejected file: one HUP" || fail "changed file: $(signals)"
rm "$tmp/signals"; jq '.debug = true' "$cfg" > "$cfg.t" && command mv "$cfg.t" "$cfg"
TAKES=yes; gvisor_has() { [ -e "$tmp/signals" ]; }   # Docker lists it only once signalled again
gvisor_round "$root" 7; [ $? = 0 ] && [ "$(signals)" = "-HUP 7" ] && [ "$(cat "$GVISOR_MARK")" = "7 1050" ] \
  && pass "a repaired file: one more HUP, and the mark" || fail "repaired: $(signals) $gvisor_why"
eval "$has"

# The entry is written again, kill fails: the next round signals, although the file is as last signalled
rm "$tmp/signals"; echo '{}' > "$cfg"; stat_of 7 1060
gvisor_round "$root" 7
rm "$tmp/signals"; echo '{}' > "$cfg"
kill() { return 1; }
gvisor_round "$root" 7; [ $? = 1 ] || fail "a failing kill"
kill() { echo "$*" >> "$tmp/signals"; }
gvisor_round "$root" 7; [ $? = 0 ] && [ "$(signals)" = "-HUP 7" ] && pass "after a failed kill: signalled" || fail "failed kill: $(signals) $gvisor_why"

# The mark cannot be written
rm "$tmp/signals"; stat_of 7 1100; mark=$GVISOR_MARK; GVISOR_MARK=$tmp/nowhere/registered
gvisor_round "$root" 7 2>/dev/null; gvisor_round "$root" 7 2>/dev/null; [ $? = 1 ] && [ "$(signals)" = "-HUP 7" ] && pass "no mark to write: still one HUP" || fail "no mark: $(signals)"
GVISOR_MARK=$mark

# dockerd is another one between the first look and the HUP
rm "$tmp/signals"; stat_of 7 1200; echo '{}' > "$cfg"
(
  gvisor_answers() { stat_of 7 1300; }
  gvisor_round "$root" 7; [ $? = 1 ]
) && [ -z "$(signals)" ] && pass "replaced meanwhile: not signalled" || fail "replaced: $(signals)"

# dockerd dies between the look for its file and the answer "not Docker Desktop"
rm "$cfg"; echo 0 > "$tmp/looks"
(
  gvisor_id() { n=$(($(cat "$tmp/looks") + 1)); echo $n > "$tmp/looks"; echo "7 $n"; }
  gvisor_round "$root" 7; [ $? = 1 ]
) && pass "a dying dockerd: try again, not 2" || fail "dying dockerd"

# gvisor_dockerd: only a dockerd of our own process namespace, the one with Docker Desktop's file first
rm -rf "$tmp/proc"
# proc PID COMM NAMESPACE
proc() { mkdir -p "$tmp/proc/$1/ns" "$tmp/proc/$1/root"; echo "$2" > "$tmp/proc/$1/comm"; ln -sfn "pid:[$3]" "$tmp/proc/$1/ns/pid"; }
proc self sh 1
proc 3 dockerd 2
mkdir -p "$tmp/proc/3/root/run/config/docker"; echo '{}' > "$tmp/proc/3/root/run/config/docker/daemon.json"
[ -z "$(gvisor_dockerd)" ] && pass "a container's dockerd is not taken" || fail "took $(gvisor_dockerd)"
proc 4 dockerd 1
proc 5 bash 1
[ "$(gvisor_dockerd)" = 4 ] && pass "the VM's dockerd" || fail "dockerd: $(gvisor_dockerd)"
proc 6 dockerd 1
mkdir -p "$tmp/proc/6/root/run/config/docker"; echo '{}' > "$tmp/proc/6/root/run/config/docker/daemon.json"
[ "$(gvisor_dockerd)" = 6 ] && pass "the one with Docker Desktop's daemon.json" || fail "dockerd: $(gvisor_dockerd)"

# gvisor_healthy: registered in the dockerd that lives now
stat_of 6 700
echo "6 700" > "$GVISOR_MARK"
gvisor_healthy && pass "healthy" || fail "healthy"
stat_of 6 701
gvisor_healthy && fail "healthy with another dockerd" || pass "another dockerd: not healthy"
rm "$GVISOR_MARK"
gvisor_healthy && fail "healthy without a mark" || pass "not registered: not healthy"

# gvisor_install: the image's folder into the volume, whole
mkdir -p "$tmp/image/$GVISOR_VERSION/gvisor-bin" "$tmp/volume/$GVISOR_VERSION.new/half"
echo run > "$tmp/image/$GVISOR_VERSION/runsc"; echo sentry > "$tmp/image/$GVISOR_VERSION/gvisor-bin/sentry"
(
  sync() { echo sync >> "$tmp/order"; }
  mv() { echo mv >> "$tmp/order"; command mv "$@"; }
  gvisor_install "$tmp/image/$GVISOR_VERSION" "$tmp/volume"
) && diff -r "$tmp/image/$GVISOR_VERSION" "$tmp/volume/$GVISOR_VERSION" && [ "$(ls "$tmp/volume")" = "$GVISOR_VERSION" ] \
  && pass "installs, over a half-made copy" || fail "install: $(ls -R "$tmp/volume")"
[ "$(tr '\n' ' ' < "$tmp/order")" = "sync mv " ] && pass "on disk before it gets its name" || fail "order: $(cat "$tmp/order")"
touch "$tmp/volume/$GVISOR_VERSION/kept"
gvisor_install "$tmp/image/$GVISOR_VERSION" "$tmp/volume" && [ -e "$tmp/volume/$GVISOR_VERSION/kept" ] && pass "a folder that is there stays" || fail "replaced a folder in use"

# gvisor_clean: other versions go once no process runs a file of theirs
old=$tmp/volume/1.0
folders() { ls "$tmp/volume" | tr '\n' ' '; }
make_old() { mkdir -p "$old/gvisor-bin" "$tmp/volume/2.0"; cp "$(command -v bash)" "$old/runsc"; cp "$old/runsc" "$old/gvisor-bin/gvisor_sentry"; }
# pid PID STATE FLAGS: a made-up process
pid() { mkdir -p "$tmp/proc/$1"; echo "$1 (x) $2 1 1 1 0 -1 $3 0" > "$tmp/proc/$1/stat"; }
make_old
rm -rf "$tmp/proc"; pid 9 S 4194560; ln -s "$old/gvisor-bin/gvisor_sentry" "$tmp/proc/9/exe"
# A sandbox's command line as release-20261224.0 writes it: the folder is nowhere in it
printf '%s\0' runsc-sandbox --root=/var/run/docker/runtime-runc/moby --net-raw boot --bundle=/run/containerd/x abc > "$tmp/proc/9/cmdline"
pid 2 S 2129984   # a kernel thread: no executable
pid 3 Z 4194560   # a zombie: neither
gvisor_clean "$tmp/volume" >/dev/null; gvisor_clean "$tmp/volume" >/dev/null
[ "$(folders)" = "1.0 $GVISOR_VERSION " ] && pass "keeps the current and the used version" || fail "clean: $(folders)"

# A real process that runs a file of the folder
make_old
rm -rf "$tmp/proc"; mkdir -p "$tmp/proc"
( exec -a runsc-sandbox "$old/runsc" -c 'while :; do sleep 0.2; done' ) &
running=$!; sleep 0.5
ln -s "/proc/$running" "$tmp/proc/$running"
gvisor_clean "$tmp/volume" >/dev/null; gvisor_clean "$tmp/volume" >/dev/null
[ -x "$old/runsc" ] && pass "a running process keeps its folder" || fail "removed a folder in use"
command kill "$running"; wait "$running" 2>/dev/null

# Unused in two rounds in a row, only then removed
make_old
rm -rf "$tmp/proc"; pid 9 S 4194560; ln -s "$(command -v bash)" "$tmp/proc/9/exe"
clean() { gvisor_clean "$tmp/volume" >/dev/null; }
use() { ln -sfn "$old/runsc" "$tmp/proc/9/exe"; }
unuse() { ln -sfn "$(command -v bash)" "$tmp/proc/9/exe"; }
use; clean; unuse
clean; [ -d "$old" ] && pass "unused once: kept" || fail "removed at once"
use; clean; unuse
clean; [ -d "$old" ] && pass "used in between: counted anew" || fail "used in between"
pid 10 S 4194560   # a process whose executable cannot be read
clean; [ -d "$old" ] && pass "in doubt: kept" || fail "removed in doubt"
rm -rf "$tmp/proc/10"
clean; [ -d "$old" ] && pass "doubt in between: counted anew" || fail "doubt in between"
mv "$tmp/proc/9" "$tmp/9"
clean; clean; [ -d "$old" ] && pass "no process seen at all: kept" || fail "removed blind"
mv "$tmp/9" "$tmp/proc/9"
clean; clean; [ "$(folders)" = "$GVISOR_VERSION " ] && pass "unused twice in a row: removed" || fail "not removed: $(folders)"

# A busy VM: the list of what runs is far longer than one argument of a program may be (128 KiB)
make_old
inode=$(stat -c %d:%i "$old/runsc")
real_running=$(declare -f gvisor_running)
gvisor_running() { seq -f '999:%.0f' 20000; echo "$inode"; }
clean; clean; [ -d "$old" ] && pass "a very long list of processes: the one in use is found and kept" || fail "a long list: removed although in use"
gvisor_running() { echo "$inode"; }
grep() { return 2; }
clean; clean; [ -d "$old" ] && pass "a grep that fails: kept" || fail "removed because grep failed"
unset -f grep
gvisor_running() { seq -f '999:%.0f' 20000; }
clean; clean; [ ! -e "$old" ] && pass "a very long list without it: removed" || fail "a long list: not removed"
eval "$real_running"

# main: the loop itself, a few rounds of it: nap counts, and the third one ends it
run_main() {
  rm -rf "$tmp/volume" "$tmp/rounds"; mkdir -p "$tmp/volume"
  (
    GVISOR_IMAGE=$tmp/image GVISOR_VOLUME=$tmp/volume
    eval "$(declare -f gvisor_round | sed '1s/gvisor_round/real_round/')"
    gvisor_round() { echo round >> "$tmp/rounds"; real_round "$@"; }
    n=0
    nap() { n=$((n + 1)); [ $n -lt 3 ] || exit 0; }
    main
  ) > "$tmp/out" 2>&1
}
rm -rf "$tmp/proc" "$tmp/signals"
proc self sh 1
proc 4 dockerd 1
stat_of 4 500
run_main
[ "$(wc -l < "$tmp/out")" = 1 ] && grep -q 'not Docker Desktop' "$tmp/out" && [ "$(wc -l < "$tmp/rounds")" = 1 ] \
  && pass "not Docker Desktop: one line, no other look" || fail "main: $(cat "$tmp/out"), $(wc -l < "$tmp/rounds") rounds"
[ -z "$(ls "$tmp/volume")" ] && pass "not Docker Desktop: nothing written to the volume" || fail "volume: $(ls "$tmp/volume")"
root=$tmp/proc/4/root
mkdir -p "$root/run/config/docker" "$root$GVISOR_DIR/$GVISOR_VERSION"
echo '{}' > "$root/run/config/docker/daemon.json"
cp "$(command -v bash)" "$root$GVISOR_DIR/$GVISOR_VERSION/runsc"
run_main
[ "$(wc -l < "$tmp/out")" = 1 ] && grep -q 'is registered' "$tmp/out" && [ -e "$tmp/volume/$GVISOR_VERSION/runsc" ] && [ "$(signals)" = "-HUP 4" ] \
  && pass "Docker Desktop: installs, registers once, says so once" || fail "main: $(cat "$tmp/out") $(signals)"

# After a restart of Docker Desktop the service starts a moment before Docker answers: here 2 s before
echo '{}' > "$root/run/config/docker/daemon.json"; rm -f "$tmp/signals" "$tmp/naps"
start=$SECONDS
(
  GVISOR_IMAGE=$tmp/image GVISOR_VOLUME=$tmp/volume
  gvisor_answers() { [ $((SECONDS - start)) -ge 2 ]; }
  nap() { echo "$1" >> "$tmp/naps"; [ ! -e "$GVISOR_MARK" ] || exit 0; sleep "$1"; }
  main
) > "$tmp/out" 2>&1
took=$((SECONDS - start))
[ -e "$GVISOR_MARK" ] && [ $took -le 7 ] && pass "registered within 5 s of Docker answering" || fail "registered after $took s: $(cat "$tmp/out")"
[ "$(sort -u "$tmp/naps" | tr '\n' ' ')" = "1 10 " ] && [ "$(tail -n 1 "$tmp/naps")" = 10 ] && pass "1 s while not registered, then 10 s" || fail "naps: $(tr '\n' ' ' < "$tmp/naps")"
[ "$(wc -l < "$tmp/out")" = 2 ] && [ "$(signals)" = "-HUP 4" ] && pass "one line per change, one HUP" || fail "main: $(cat "$tmp/out") $(signals)"

# Looking every second is for 2 minutes without success, then every 10 s; a success starts the count again. A made-up
# clock that only nap moves: Docker does not answer before 130 s and after 150 s.
echo '{}' > "$root/run/config/docker/daemon.json"; rm -f "$tmp/naps"
(
  GVISOR_IMAGE=$tmp/image GVISOR_VOLUME=$tmp/volume now=0
  gvisor_now() { echo $now; }
  gvisor_answers() { [ $now -ge 130 ] && [ $now -lt 150 ]; }
  nap() { echo "$1" >> "$tmp/naps"; now=$((now + $1)); [ $now -lt 155 ] || exit 0; }
  main
) > "$tmp/out" 2>&1
naps=$(uniq -c "$tmp/naps" | awk '{printf "%sx%s ", $1, $2}')
[ "$naps" = "120x1 3x10 5x1 " ] && pass "1 s for 2 minutes, then 10 s; anew after a success" || fail "naps: $naps"
echo "== all passed"
