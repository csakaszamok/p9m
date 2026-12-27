#!/bin/sh
# p9m-gvisor (docker-compose.desktop.yml): puts gVisor into a volume of its own and keeps Docker Desktop's dockerd
# told of it. Docker Desktop loses the entry at every start, so this keeps looking: every 10 seconds, and every
# second while Docker does not list the runtime, for up to 2 minutes. It runs as root in the VM's process
# namespace, with SYS_PTRACE for dockerd's files (/proc/<pid>/root) and no other capability; it takes no input but its
# image, and does nothing but this.
# Sourced (tests/gvisor-service.sh), it only defines its functions.

GVISOR_VERSION=${GVISOR_VERSION:-20261224.0}
# The volume p9m_gvisor as dockerd sees it; this container has it at /gvisor
GVISOR_DIR=${GVISOR_DIR:-/var/lib/docker/volumes/p9m_gvisor/_data}
GVISOR_PROC=${GVISOR_PROC:-/proc}
# The dockerd that lists the runtime: its PID and start time
GVISOR_MARK=${GVISOR_MARK:-/run/registered}
# The image's gVisor folders, and the volume as this container has it
GVISOR_IMAGE=${GVISOR_IMAGE:-/opt/gvisor}
GVISOR_VOLUME=${GVISOR_VOLUME:-/gvisor}
# Seconds to wait after a HUP for Docker to list the runtime
GVISOR_WAIT=${GVISOR_WAIT:-10}
# The dockerd last signalled and its daemon.json's checksum then: one HUP per file and dockerd, whatever else fails
GVISOR_SENT=
# The folders of other versions that the last gvisor_clean found unused
GVISOR_UNUSED=' '
GVISOR_ARGS='["--net-raw","--allow-packet-socket-write","--allow-suid","--overlay2=none"]'

# gvisor_merge FILE FOLDER: the runtime gvisor in this daemon.json is FOLDER's runsc; everything else is kept.
# 0: changed, 3: was already right, 1: not readable as a JSON object (the file is as it was).
gvisor_merge() {
  jq -es 'length == 1 and (.[0] | type == "object")' "$1" >/dev/null 2>&1 || return 1
  jq -e --arg path "$2/runsc" --argjson args "$GVISOR_ARGS" \
    '.runtimes.gvisor == {path: $path, runtimeArgs: $args}' "$1" >/dev/null 2>&1 && return 3
  # Written beside, with the file's mode, then renamed
  if cp -p "$1" "$1.p9m" && jq --arg path "$2/runsc" --argjson args "$GVISOR_ARGS" \
    '.runtimes.gvisor = {path: $path, runtimeArgs: $args}' "$1" > "$1.p9m" 2>/dev/null && mv "$1.p9m" "$1"; then
    return 0
  fi
  rm -f "$1.p9m"
  return 1
}

# gvisor_id ROOT PID: the PID and the start time (field 22 of stat; the name before it may hold spaces). ROOT is
# <proc>/PID/root: stat is beside it.
gvisor_id() {
  _stat=$(cat "${1%/root}/stat" 2>/dev/null) || return 1
  # shellcheck disable=SC2086
  set -- "$2" ${_stat##*) }
  echo "$1 ${21}"
}

# The two questions to dockerd, both read-only, on its own socket. PATH of the API, ROOT, SECONDS at most.
gvisor_ask() {
  curl -fsS --max-time "$3" --unix-socket "$2/run/docker.sock" "http://docker$1" 2>/dev/null
}

# Is dockerd past its start? Docker starts this container before it listens for SIGHUP, and a HUP ends it then;
# its API answers only after. It is given 1 s: just after a start the socket takes the connection and does not
# answer yet.
gvisor_answers() {
  gvisor_ask /_ping "$1" 1 >/dev/null
}

# gvisor_has ROOT RUNSC: does Docker list the runtime gvisor with this path?
gvisor_has() {
  gvisor_ask /info "$1" 5 | jq -e --arg path "$2" '.Runtimes.gvisor.path == $path' >/dev/null 2>&1
}

# gvisor_round ROOT PID: one look at dockerd PID, whose files are under ROOT.
# 0: it lists the runtime, 1: try again, 2: not Docker Desktop. gvisor_why says why not 0.
gvisor_round() {
  gvisor_why='dockerd is gone'
  _id=$(gvisor_id "$1" "$2") && [ -d "$1/." ] || return 1
  _cfg=$1/run/config/docker/daemon.json
  if [ ! -f "$_cfg" ]; then
    # A dockerd that is just dying has no files either: that is not "not Docker Desktop"
    [ "$(gvisor_id "$1" "$2")" = "$_id" ] && [ -d "$1/." ] || return 1
    gvisor_why='this is not Docker Desktop: nothing is changed, and nothing more is tried'
    return 2
  fi
  _runsc=$GVISOR_DIR/$GVISOR_VERSION/runsc
  gvisor_why="Docker does not see $_runsc yet"
  [ -x "$1$_runsc" ] || return 1
  gvisor_why='waiting for Docker to answer on /run/docker.sock'
  gvisor_answers "$1" || return 1
  # Read every time: the entry may have been taken out of the file
  gvisor_merge "$_cfg" "$GVISOR_DIR/$GVISOR_VERSION"
  _merged=$?
  if [ "$_merged" = 1 ]; then
    gvisor_why="ERROR: cannot add gvisor to Docker Desktop's daemon.json: not a JSON object, or not writable; it is left as it is"
    return 1
  fi
  [ "$_merged" = 3 ] && [ "$(cat "$GVISOR_MARK" 2>/dev/null)" = "$_id" ] && return 0
  # Written now: to be signalled, even when the file is again as it was last time and the signal fails below
  [ "$_merged" = 3 ] || { GVISOR_SENT=; rm -f "$GVISOR_MARK"; }
  _file="$_id $(cksum < "$_cfg")"
  _wait=0
  # Already right is signalled too: this dockerd may have started before the file was written, or have rejected it
  # for another setting that is corrected now
  if [ "$GVISOR_SENT" != "$_file" ]; then
    rm -f "$GVISOR_MARK"
    gvisor_why='dockerd is gone'
    [ "$(gvisor_id "$1" "$2")" = "$_id" ] || return 1
    gvisor_why='cannot signal dockerd'
    kill -HUP "$2" || return 1
    GVISOR_SENT=$_file
    _wait=$GVISOR_WAIT
  fi
  # A HUP says nothing back: the mark is written once Docker lists the runtime
  until gvisor_has "$1" "$_runsc"; do
    gvisor_why="ERROR: Docker was signalled but does not list gvisor at $_runsc; see Docker's log"
    [ "$_wait" -gt 0 ] || return 1
    _wait=$((_wait - 1))
    sleep 1
  done
  gvisor_why="ERROR: cannot write $GVISOR_MARK"
  echo "$_id" > "$GVISOR_MARK"
}

# The PID of the VM's dockerd. A sandbox's or a container's own dockerd is in another process namespace and never
# taken: whoever runs it would choose what is written here.
gvisor_dockerd() {
  _ns=$(readlink "$GVISOR_PROC/self/ns/pid") || return 1
  _first=
  for _p in "$GVISOR_PROC"/[0-9]*; do
    [ "$(cat "$_p/comm" 2>/dev/null)" = dockerd ] || continue
    [ "$(readlink "$_p/ns/pid" 2>/dev/null)" = "$_ns" ] || continue
    if [ -f "$_p/root/run/config/docker/daemon.json" ]; then echo "${_p##*/}"; return; fi
    _first=${_first:-${_p##*/}}
  done
  [ -z "$_first" ] || echo "$_first"
}

gvisor_healthy() {
  _pid=$(gvisor_dockerd)
  [ -n "$_pid" ] && _now=$(gvisor_id "$GVISOR_PROC/$_pid/root" "$_pid") && [ "$(cat "$GVISOR_MARK" 2>/dev/null)" = "$_now" ]
}

# gvisor_install FROM DIR: FROM as DIR/<version>, whole or not at all. A folder that is there may be in use.
gvisor_install() {
  [ -d "$2/$GVISOR_VERSION" ] && return 0
  # On disk before it has its name: a folder of that name is taken as whole
  rm -rf "$2/$GVISOR_VERSION.new" && cp -a "$1" "$2/$GVISOR_VERSION.new" && sync &&
    mv "$2/$GVISOR_VERSION.new" "$2/$GVISOR_VERSION"
}

# Does this process have no executable at all? One that has ended, a zombie, or a kernel thread.
gvisor_no_exe() {
  _line=$(cat "$1/stat" 2>/dev/null) || { [ ! -e "$1/stat" ]; return; }
  # shellcheck disable=SC2086
  set -- ${_line##*) }
  # state, and the flags: 0x200000 is a kernel thread
  [ "$1" = Z ] || [ "$1" = X ] || [ $(($7 & 2097152)) != 0 ]
}

# The device and inode of every process's executable; 1 when one cannot be told. The command line does not do: a
# sandbox's (runsc-sandbox ... boot) names no folder.
gvisor_running() {
  for _p in "$GVISOR_PROC"/[0-9]*; do
    if _exe=$(stat -L -c %d:%i "$_p/exe" 2>/dev/null); then
      # A copy in memory would not tell which file it is of
      case $(readlink "$_p/exe") in /memfd:*) return 1 ;; esac
      echo "$_exe"
    else
      gvisor_no_exe "$_p" || return 1
    fi
  done
}

# gvisor_among FILES RUNNING: a line of FILES is one of RUNNING. Compared by the shell: one argument of a program
# (grep's) may be 128 KiB at most, which the list of a busy VM's processes passes
gvisor_among() {
  _nl='
'
  for _f in $1; do
    case $_nl$2$_nl in *"$_nl$_f$_nl"*) return 0 ;; esac
  done
  return 1
}

# gvisor_clean DIR: the folders of other versions, once no process runs a file of theirs in two calls in a row: a
# sandbox may be starting, or ended and its shim yet to call that runsc. In doubt they stay.
gvisor_clean() {
  _before=$GVISOR_UNUSED
  GVISOR_UNUSED=' '
  for _d in "$1"/*; do
    [ -d "$_d" ] && [ "${_d##*/}" != "$GVISOR_VERSION" ] || continue
    _running=$(gvisor_running) && [ -n "$_running" ] || return 0
    _files=$(find "$_d" -type f -exec stat -c %d:%i {} +) || continue
    gvisor_among "$_files" "$_running" && continue
    case $_before in
      *" ${_d##*/} "*) rm -rf "$_d" && echo "p9m-gvisor: removed gVisor ${_d##*/}, no longer used" ;;
      *) GVISOR_UNUSED="$GVISOR_UNUSED${_d##*/} " ;;
    esac
  done
}

# Seconds since the VM started
gvisor_now() {
  read -r _up _ < /proc/uptime
  echo "${_up%.*}"
}

# sleep that a docker stop ends at once
nap() { sleep "$1" & wait $!; }

main() {
  set -u
  trap 'exit 0' TERM INT
  rm -f "$GVISOR_MARK"
  last=
  installed=
  since=$(gvisor_now)
  while :; do
    pid=$(gvisor_dockerd)
    if [ -n "$pid" ]; then
      # Copied only on Docker Desktop, known by this file: nothing is written to the volume of a Linux server
      if [ -z "$installed" ] && [ -f "$GVISOR_PROC/$pid/root/run/config/docker/daemon.json" ]; then
        gvisor_install "$GVISOR_IMAGE/$GVISOR_VERSION" "$GVISOR_VOLUME" ||
          { echo "p9m-gvisor: ERROR: cannot copy gVisor into the volume" >&2; exit 1; }
        installed=yes
      fi
      gvisor_round "$GVISOR_PROC/$pid/root" "$pid"
      code=$?
    else
      gvisor_why='no dockerd found'
      code=1
    fi
    # One line per change, not per round
    if [ "$code" = 0 ]; then state="gvisor $GVISOR_VERSION is registered in Docker (dockerd $pid)"; else state=$gvisor_why; fi
    [ "$state" = "$last" ] || echo "p9m-gvisor: $state"
    last=$state
    case $code in
      0) gvisor_clean "$GVISOR_VOLUME" ;;
      # Not Docker Desktop: stay, without looking again (an exit would be restarted, over and over)
      2) while :; do nap 3600; done ;;
    esac
    # Soon again while not registered: after a restart Docker answers a moment after this starts. After 2 minutes
    # without success it takes a person: then every 10 s, as after a success.
    now=$(gvisor_now)
    [ "$code" != 0 ] || since=$now
    if [ "$code" != 0 ] && [ $((now - since)) -lt 120 ]; then nap 1; else nap 10; fi
  done
}

# By its name in the image: sourced, $0 is the caller's
case ${0##*/} in
  p9m-gvisor) if [ "${1:-}" = healthy ]; then gvisor_healthy; else main; fi ;;
esac
