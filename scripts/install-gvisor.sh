#!/usr/bin/env bash
# Installs gVisor (the pinned release) on this Linux host and registers it with Docker as the runtime "gvisor", with
# the three flags Purgatorium's gVisor sandboxes need. Run as root.
#
#   sudo scripts/install-gvisor.sh [--yes]
#
# amd64 and arm64; no KVM needed. Docker is reloaded (SIGHUP), never restarted: running containers go on, so nothing
# is asked (--yes is taken, as install-kata.sh takes it). Safe to run again: when everything is already in place it
# changes nothing. It is the way to upgrade too: an older release's folder stays while a running container uses it.
# Not for Docker Desktop: docker-compose.desktop.yml registers gVisor there.
set -euo pipefail

# The release and its SHA-512 are one: images/gvisor has the same two (tests/install-gvisor.sh compares them)
GVISOR_VERSION=20261224.0
GVISOR_SHA512_x86_64=844c787f2a6a2aaf1df37a6d079e2316b82d519cfc3ae57b551f15d51f631b401e4b2f12f28ee3ded0388e41bfe386bc279453f57f67a88a62c3af9e211dd3f9
GVISOR_SHA512_aarch64=97a2d3a63f0b5edbc8bce586fde05b835771ec62c298e388ab6963a5510c11b4f56303c73baedbf2cdedb77070a18c1de981f45147a74586d34c9ef5dc2c0e34
GVISOR_ARGS='["--net-raw","--allow-packet-socket-write","--allow-suid","--overlay2=none"]'
# Where things are, and the seconds to wait: tests/install-gvisor.sh sets its own
GVISOR_ROOT=/opt/gvisor
GVISOR_DAEMON_JSON=/etc/docker/daemon.json
GVISOR_PROC=/proc
# Held while it runs: two runs would write the same files
GVISOR_LOCK=/run/install-gvisor.lock
# For Docker to list the runtime after the reload
GVISOR_WAIT=30
# Between the two looks at an older folder before it is removed
GVISOR_CLEAN_WAIT=10

# gvisor_edit_daemon_json FILE FOLDER: the runtime gvisor in this daemon.json is FOLDER's runsc; everything else is
# kept, as images/gvisor/register.sh does it. A symlink stays one: the file it names is edited.
# 0: changed, 3: was already right, 1: not readable as a JSON object (the file is as it was).
gvisor_edit_daemon_json() {
  local f
  f=$(readlink -f "$1") || return 1
  jq -es 'length == 1 and (.[0] | type == "object")' "$f" >/dev/null 2>&1 || return 1
  jq -e --arg path "$2/runsc" --argjson args "$GVISOR_ARGS" \
    '.runtimes.gvisor == {path: $path, runtimeArgs: $args}' "$f" >/dev/null 2>&1 && return 3
  # Written beside, with the file's mode, then renamed
  if cp -p "$f" "$f.p9m" && jq --arg path "$2/runsc" --argjson args "$GVISOR_ARGS" \
    '.runtimes.gvisor = {path: $path, runtimeArgs: $args}' "$f" > "$f.p9m" 2>/dev/null && sync "$f.p9m" && mv "$f.p9m" "$f"; then
    return 0
  fi
  rm -f "$f.p9m"
  return 1
}

# gvisor_fetch ARCH (x86_64 or aarch64): the release as GVISOR_ROOT/<version>, whole or not at all, and only when its
# SHA-512 is ours. A subshell: its download goes away however it ends.
gvisor_fetch() (
  dl=$(mktemp -d) || exit 1
  trap 'rm -rf "$dl"' EXIT
  sum=GVISOR_SHA512_$1
  to=$GVISOR_ROOT/$GVISOR_VERSION
  curl -fsSL -o "$dl/gvisor.tar.zstd" \
    "https://storage.googleapis.com/gvisor/releases/release/$GVISOR_VERSION/$1/gvisor.tar.zstd" || exit 1
  if ! echo "${!sum}  $dl/gvisor.tar.zstd" | sha512sum -c - >/dev/null 2>&1; then
    echo "install-gvisor: the download's SHA-512 is not that of gVisor $GVISOR_VERSION: refused" >&2
    exit 1
  fi
  # Unpacked beside, on disk before it has its name: a folder of that name is taken as whole. Nobody but root writes
  # there, also below a folder whose default ACL says otherwise: that one counts instead of the umask
  mkdir -p -m 755 "$GVISOR_ROOT" && chmod go-w "$GVISOR_ROOT" && rm -rf "$to.new" && mkdir -m 700 "$to.new" &&
    zstd -dc "$dl/gvisor.tar.zstd" | tar --no-same-owner -xf - -C "$to.new" && chmod -R go-w "$to.new" && chmod 755 "$to.new" &&
    [ -x "$to.new/runsc" ] && sync && mv "$to.new" "$to" || { rm -rf "$to.new"; exit 1; }
)

# Does this process have no executable at all? One that has ended, a zombie, or a kernel thread.
gvisor_no_exe() {
  local line
  line=$(cat "$1/stat" 2>/dev/null) || { [ ! -e "$1/stat" ]; return; }
  # shellcheck disable=SC2086
  set -- ${line##*) }
  # state, and the flags: 0x200000 is a kernel thread
  [ "$1" = Z ] || [ "$1" = X ] || [ $(($7 & 2097152)) != 0 ]
}

# The device and inode of every process's executable; 1 when one cannot be told. The command line does not do: a
# sandbox's (runsc-sandbox ... boot) names no folder. As images/gvisor/register.sh.
gvisor_running() {
  local p exe
  for p in "$GVISOR_PROC"/[0-9]*; do
    if exe=$(stat -L -c %d:%i "$p/exe" 2>/dev/null); then
      # A copy in memory would not tell which file it is of
      case $(readlink "$p/exe") in /memfd:*) return 1 ;; esac
      echo "$exe"
    else
      gvisor_no_exe "$p" || return 1
    fi
  done
}

# gvisor_unused FOLDER: no process runs a file of it. In doubt it is used.
gvisor_unused() {
  local running files f
  running=$(gvisor_running) && [ -n "$running" ] || return 1
  files=$(find "$1" -type f -exec stat -c %d:%i {} +) || return 1
  # Compared by bash itself: one argument of a program (grep's) may be 128 KiB at most, which the list of a busy
  # host's processes passes, and a program that cannot start must not read as "not in use"
  for f in $files; do
    [[ $'\n'$running$'\n' != *$'\n'"$f"$'\n'* ]] || return 1
  done
}

# gvisor_pointing FOLDER PATHS ("name<tab>path" lines): the first of Docker's runtimes whose program is in FOLDER
gvisor_pointing() {
  local name path folder real
  folder=$(readlink -f "$1") || folder=$1
  while IFS=$'\t' read -r name path; do
    [[ "$path" == /* ]] || continue
    real=$(readlink -f "$path") || real=$path
    if [[ "$path" == "$1"/* || "$real" == "$folder"/* ]]; then echo "$name"; return 0; fi
  done <<< "$2"
  return 1
}

# The folders of other releases, once none of Docker's runtimes points into them and no process runs a file of theirs
# at two looks: a sandbox may be starting, or ended and its shim yet to call that runsc. Only folders named as a
# release; what an unfinished run unpacked goes too.
gvisor_clean() {
  local d name old=()
  for d in "$GVISOR_ROOT"/*; do
    name=${d##*/}
    [ -d "$d" ] && [ ! -L "$d" ] && [ "$name" != "$GVISOR_VERSION" ] || continue
    if [[ "$name" =~ ^[0-9]{8}\.[0-9]+\.new$ ]]; then rm -rf "$d"
    elif [[ "$name" =~ ^[0-9]{8}\.[0-9]+$ ]]; then old+=("$d"); fi
  done
  [ "${#old[@]}" -gt 0 ] || return 0
  local runtimes paths by
  if ! { runtimes=$(docker info --format '{{json .Runtimes}}' 2>/dev/null) && [ -n "$runtimes" ] &&
    paths=$(jq -r 'to_entries[] | select(.value.path) | "\(.key)\t\(.value.path)"' <<< "$runtimes"); }; then
    echo "== Docker's runtimes cannot be told: older releases are kept"
    return 0
  fi
  local unused=()
  for d in "${old[@]}"; do
    if by=$(gvisor_pointing "$d" "$paths"); then echo "== $d is kept: Docker's runtime $by points into it"
    elif gvisor_unused "$d"; then unused+=("$d")
    else echo "== $d is kept: a running container may use it (a later run removes it)"; fi
  done
  [ "${#unused[@]}" -gt 0 ] || return 0
  sleep "$GVISOR_CLEAN_WAIT"
  for d in "${unused[@]}"; do
    if gvisor_unused "$d"; then rm -rf "$d"; echo "== removed $d, no longer used"
    else echo "== $d is kept: a running container may use it (a later run removes it)"; fi
  done
}

# gvisor_listed RUNSC: Docker lists the runtime gvisor with this path, and with the flags where it says them
gvisor_listed() {
  local runtimes
  runtimes=$(docker info --format '{{json .Runtimes}}' 2>/dev/null) || return 1
  jq -e --arg path "$1" --argjson args "$GVISOR_ARGS" \
    '.gvisor.path == $path and ((.gvisor.runtimeArgs // $args) == $args)' <<< "$runtimes" >/dev/null 2>&1
}

# gvisor_unlisted FILE: the runtimes Docker has that FILE (a daemon.json, or none) does not name, Docker's own left
# out, and a gvisor of this script's too: it is written again. 1: Docker's cannot be told.
gvisor_unlisted() {
  local runtimes file=$1
  [ -s "$file" ] || file=/dev/null
  runtimes=$(docker info --format '{{json .Runtimes}}' 2>/dev/null) || return 1
  jq -r --slurpfile cfg "$file" --arg root "$GVISOR_ROOT/" '. as $all | keys[] | . as $n
    | select($n != "runc" and ($n | startswith("io.containerd.") | not) and (($cfg[0].runtimes // {}) | has($n) | not)
      and ($n != "gvisor" or ($all[$n].path // "" | startswith($root) | not)))' <<< "$runtimes"
}

# State for the EXIT trap: what this run changed, and the step it is on
_gi_step=""
_gi_done=()

_gi_on_exit() {
  local rc=$?
  [ "$rc" = 0 ] && return 0
  echo "install-gvisor: failed (exit $rc) at: ${_gi_step:-start}" >&2
  if [ "${#_gi_done[@]}" -gt 0 ]; then
    echo "install-gvisor: changed before that:" >&2
    printf '  - %s\n' "${_gi_done[@]}" >&2
  fi
}

main() {
  while [ $# -gt 0 ]; do
    case "$1" in
      -y|--yes) shift ;;
      -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
      *) echo "unknown argument: $1 (usage: install-gvisor.sh [--yes])" >&2; exit 2 ;;
    esac
  done

  [ "$(id -u)" = 0 ] || { echo "install-gvisor: run as root (sudo $0)" >&2; exit 1; }
  command -v docker >/dev/null || { echo "install-gvisor: install Docker Engine first" >&2; exit 1; }
  command -v systemctl >/dev/null || { echo "install-gvisor: needs systemd (systemctl)" >&2; exit 1; }

  local arch
  arch=$(uname -m)
  case "$arch" in
    x86_64|aarch64) ;;
    *) echo "install-gvisor: no gVisor release for $arch" >&2; exit 1 ;;
  esac

  command -v flock >/dev/null || { echo "install-gvisor: needs flock (util-linux)" >&2; exit 1; }
  exec 9>"$GVISOR_LOCK"
  flock -n 9 || { echo "install-gvisor: another run of it is under way (it holds $GVISOR_LOCK): wait for it, then run this again" >&2; exit 1; }

  trap _gi_on_exit EXIT
  # runsc runs parts of itself as another user: whatever root's umask is, the folder is open to read
  umask 022

  # A reload needs a running dockerd; nothing is changed without one
  _gi_step="checking that Docker runs"
  if ! systemctl is-active --quiet docker || ! docker info >/dev/null 2>&1; then
    echo "install-gvisor: Docker is not running (systemctl status docker): start it, then run this again" >&2
    exit 1
  fi

  _gi_step="installing curl, jq, zstd"
  local missing="" c
  for c in curl jq zstd; do command -v "$c" >/dev/null || missing="$missing $c"; done
  if [ -n "$missing" ]; then
    if command -v apt-get >/dev/null; then
      # shellcheck disable=SC2086 # one word per package
      # needrestart would restart what uses an upgraded library, containerd or sysbox among them: not here
      if ! { NEEDRESTART_SUSPEND=1 DEBIAN_FRONTEND=noninteractive apt-get update -qq &&
        NEEDRESTART_SUSPEND=1 DEBIAN_FRONTEND=noninteractive apt-get install -y -qq $missing >/dev/null; }; then
        echo "install-gvisor: apt-get could not install$missing: install them, then run this again" >&2; exit 1
      fi
    else
      echo "install-gvisor: install$missing first" >&2; exit 1
    fi
  fi

  # Before anything changes: a daemon.json that cannot be edited
  local cfg=$GVISOR_DAEMON_JSON
  _gi_step="reading $cfg"
  if [ -s "$cfg" ] && ! jq -es 'length == 1 and (.[0] | type == "object")' "$cfg" >/dev/null 2>&1; then
    echo "install-gvisor: $cfg is not a JSON object: it is left as it is; put it right, then run this again" >&2
    exit 1
  fi

  # A reload takes Docker's runtimes from the file alone, once it has any: one given on dockerd's command line
  # (--add-runtime) would be gone, and its containers could not start
  _gi_step="comparing Docker's runtimes with $cfg"
  local unlisted
  unlisted=$(gvisor_unlisted "$cfg")
  if [ -n "$unlisted" ]; then
    echo "install-gvisor: Docker has runtimes that $cfg does not name: $(echo $unlisted). A reload would drop them." >&2
    # A restart stops the containers: asked for only where it is needed
    if grep -q -- --add-runtime <<< "$(systemctl cat docker 2>/dev/null)"; then
      echo "Put them into $cfg under \"runtimes\" first, take their --add-runtime out of dockerd's command line" >&2
      echo "(systemctl cat docker), restart Docker, then run this again. Nothing was changed." >&2
    else
      echo "Put them into $cfg under \"runtimes\" first, then run this again. Nothing was changed." >&2
    fi
    exit 1
  fi

  # 1. The release (skipped when its folder is there: it only gets that name whole)
  local folder=$GVISOR_ROOT/$GVISOR_VERSION
  if [ -x "$folder/runsc" ]; then
    echo "== gVisor $GVISOR_VERSION is already in $folder"
  else
    _gi_step="downloading gVisor $GVISOR_VERSION into $folder"
    [ ! -e "$folder" ] || { echo "install-gvisor: $folder has no runsc: remove it, then run this again" >&2; exit 1; }
    echo "== downloading gVisor $GVISOR_VERSION ($arch)"
    gvisor_fetch "$arch"
    _gi_done+=("unpacked gVisor $GVISOR_VERSION into $folder")
  fi

  # 2. Docker's runtime "gvisor" (the rest of daemon.json kept)
  _gi_step="registering the gvisor runtime in $cfg"
  mkdir -p "$(dirname "$cfg")"
  [ -s "$cfg" ] || echo '{}' > "$cfg"
  local before rc=0
  before=$(jq -c '.runtimes.gvisor // empty' "$cfg" 2>/dev/null || true)
  gvisor_edit_daemon_json "$cfg" "$folder" || rc=$?
  case $rc in
    0) _gi_done+=("registered the gvisor runtime in $cfg${before:+ (it was $before)}")
       echo "== $cfg: gvisor is $folder/runsc${before:+ (it was $before)}" ;;
    3) ;;
    *) echo "install-gvisor: cannot add gvisor to $cfg: it is left as it is" >&2; exit 1 ;;
  esac

  # 3. Docker reads it at a reload, which stops nothing. Also when an earlier run got no further than the file
  _gi_step="reloading Docker"
  if [ $rc = 0 ] || ! gvisor_listed "$folder/runsc"; then
    echo "== reloading Docker"
    systemctl reload docker
    local left=$GVISOR_WAIT
    until gvisor_listed "$folder/runsc"; do
      if [ "$left" -le 0 ]; then
        echo "install-gvisor: Docker does not list gvisor at $folder/runsc after the reload: see journalctl -u docker" >&2
        exit 1
      fi
      left=$((left - 1))
      sleep 1
    done
  else
    echo "== Docker already lists the gvisor runtime: it is left as it is"
  fi

  # 4. A first gVisor container
  _gi_step="the test run (docker run --rm --runtime gvisor ghcr.io/csakaszamok/alpine:3.22 true)"
  echo "== test run"
  timeout 300 docker run --rm --runtime gvisor ghcr.io/csakaszamok/alpine:3.22 true

  _gi_step="removing older releases"
  gvisor_clean
  echo "gVisor $GVISOR_VERSION is installed: Docker runtime \"gvisor\". If ALLOWED_RUNTIMES is set in Purgatorium's .env, add gvisor to it (empty already allows it). ./check-host.sh checks gVisor where .env names it"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
