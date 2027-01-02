#!/usr/bin/env bash
# Checks whether this machine is ready for Purgatorium, before the first `docker compose up`.
# Changes nothing on the host; the sysbox check runs one `docker run --rm ghcr.io/csakaszamok/alpine:3.22` (pulls it), the Kata and gVisor checks
# one each, and the egress firewall's check makes a test macvlan network and removes it.
#
#   curl -fsSL https://github.com/csakaszamok/p9m/releases/download/v0.29.17-preview/check-host.sh | bash -s -- [domain]
#   ./check-host.sh [domain]     # domain: the HOST_DOMAIN you plan to use, e.g. dev.example.com (UI: p9m.dev.example.com)
#
# Exit code 1 if any check failed (✘), 0 otherwise (warnings ⚠ allowed). What is not secure (!) is listed again at the end.
# Run it in the Purgatorium folder of a running server too: it then also checks the settings in its .env.
set -uo pipefail
cd "$(dirname "$0")" || exit 1

DOMAIN=${1:-}
fails=0 warns=0
risks=()
ok()   { printf '  \033[32m✔\033[0m %s\n' "$1"; }
warn() { printf '  \033[33m⚠\033[0m %s\n' "$1"; [ -n "${2:-}" ] && printf '      → %s\n' "$2"; warns=$((warns + 1)); }
fail() { printf '  \033[31m✘\033[0m %s\n' "$1"; [ -n "${2:-}" ] && printf '      → %s\n' "$2"; fails=$((fails + 1)); }
# A hint: worth knowing, neither a warning nor a failure
hint() { printf '  \033[36mℹ\033[0m %s\n' "$1"; [ -n "${2:-}" ] && printf '      → %s\n' "$2"; }
section() { printf '\n\033[1m%s\033[0m\n' "$1"; }
# Not secure: shown now, and again in the summary at the end
insecure() { printf '  \033[1;31m!\033[0m %s\n' "$1"; [ -n "${2:-}" ] && printf '      → %s\n' "$2"; risks+=("$1"$'\t'"${2:-}"); }
# A setting of .env (none before setup.sh)
env_get() { [ -f .env ] && sed -n "s/^$1=//p" .env | tail -1; }
# The same as docker compose reads it: without a comment after it, spaces around it and one pair of quotes
env_bare() {
  local v
  v=$(env_get "$1"); v=${v%$'\r'}
  v=${v#"${v%%[![:space:]]*}"}
  case "$v" in
    \"*\"*) v=${v#\"}; v=${v%%\"*} ;;
    \'*\'*) v=${v#\'}; v=${v%%\'*} ;;
    *) v=${v%% #*}; v=${v%"${v##*[![:space:]]}"} ;;
  esac
  printf '%s\n' "$v"
}
# unescaped TEXT: mountinfo's \ooo as the characters. %b reads \0ooo: without the 0 a digit after it would count in
unescaped() { local bs=$'\134'; printf '%b' "${1//"$bs"/"${bs}0"}"; }
# Purgatorium's and Docker's own folders, one a line: it takes no HOST_MOUNT_ROOTS entry that is, holds or is in one
own_folders() {
  local d docker_dir='' backup
  printf '%s\n' "$PWD" "$(pwd -P)" /var/lib/containerd /run/containerd
  [ ! -d opt/sandboxes ] || (cd opt/sandboxes 2>/dev/null && pwd -P)
  ! $docker_ok || docker_dir=$(dk info --format '{{.DockerRootDir}}' 2>/dev/null || true)
  # As it is named, and where it leads: it may be a link
  printf '%s\n' "${docker_dir:-/var/lib/docker}"
  readlink -f "${docker_dir:-/var/lib/docker}" 2>/dev/null || true
  # A local BACKUP_REPOSITORY, and what an override file mounts from elsewhere
  backup=$(env_bare BACKUP_REPOSITORY); backup=${backup#local:}
  case "$backup" in /*) printf '%s\n' "${backup%/}" ;; esac
  while IFS= read -r d; do
    case "$d" in *'$'*|'') continue ;; esac
    (cd "$d" 2>/dev/null && pwd -P) || printf '%s\n' "$d"
  done < <(sed -nE 's#^[^\#]*-[[:space:]]*["'"'"']?([./][^:"'"'"']*):/(opt/sandboxes|opt/archive|app/backup|app/data|app/data/executor|app/certs|app/traefik-dynamic)(:[a-z,]+)?["'"'"']?[[:space:]]*$#\1#p' docker-compose*.yml 2>/dev/null | sort -u)
}
has() { command -v "$1" >/dev/null 2>&1; }
# docker ...: at most 30 s, so a daemon that does not answer is reported instead of hanging the check
dk() { if has timeout; then timeout 30 docker "$@"; else docker "$@"; fi; }
# size_mb SIZE: 4g, 512m, 1024k → megabytes
size_mb() { awk -v s="$1" 'BEGIN { n = s + 0; u = tolower(substr(s, length(s))); print int(u == "g" ? n * 1024 : u == "m" ? n : u == "k" ? n / 1024 : n / 1048576) }'; }
# suggest CPUS MEMORY_MB DISK_GB PER_CPUS PER_MEMORY_MB PER_DISK_MB [OVERHEAD_MB] → "suggested ideal bottleneck" (DISK_GB empty: unknown).
# OVERHEAD_MB: what each sandbox takes beyond its limit (200 with Kata: the VM around it).
# As services/capacity.ts: how many can use their full CPU and memory at once (2 GB kept for the rest),
# twice that (most idle or sleep), at most as many as the disk holds at SANDBOX_DISK each.
suggest() {
  awk -v c="$1" -v m="$2" -v d="$3" -v pc="$4" -v pm="$5" -v pd="$6" -v oh="${7:-0}" 'BEGIN {
    cpu = pc > 0 ? int(c / pc) : 0; mem = pm > 0 ? int((m - 2048) / (pm + oh)) : 0; if (mem < 0) mem = 0
    ideal = cpu < mem ? cpu : mem; if (ideal < 1) ideal = 1
    s = ideal * 2; by = cpu <= mem ? "CPU" : "memory"
    if (d != "" && pd > 0) { disk = int(d * 1024 / pd); if (disk < s) { s = disk; by = "disk" } }
    if (s < 1) s = 1
    print s, ideal, by }'
}
# cidr_overlap A B: two IPv4 ranges (a.b.c.d/n, or a bare address) share an address
cidr_overlap() {
  awk -v a="$1" -v b="$2" 'function num(s,  p) { split(s, p, "."); return ((p[1] * 256 + p[2]) * 256 + p[3]) * 256 + p[4] }
    function bits(c,  r) { return split(c, r, "/") > 1 ? r[2] + 0 : 32 }
    function addr(c,  r) { split(c, r, "/"); return num(r[1]) }
    BEGIN { n = bits(a) < bits(b) ? bits(a) : bits(b); m = 2 ^ (32 - n)
      exit !(int(addr(a) / m) == int(addr(b) / m)) }'
}
# covered ADDRESS LIST: ADDRESS is in one of the comma-separated addresses or ranges of LIST
covered() {
  local e
  IFS=, read -ra entries <<< "$2"
  for e in "${entries[@]}"; do e=$(tr -d ' ' <<< "$e"); [ -n "$e" ] && cidr_overlap "$1" "$e" && return 0; done
  return 1
}
# host_addresses: the host's global IPv4 addresses, from its interfaces, Docker's own bridges left out (as setup.sh)
host_addresses() {
  has ip || return 0
  ip -4 -o addr show scope global 2>/dev/null | awk '$2 != "docker0" && $2 !~ /^(br-|veth)/ { split($4, a, "/"); print a[1] }' | sort -u
}
# version_ge A B: A >= B (dotted versions)
version_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -1)" = "$2" ]; }
# mount_hardened PATH: the mount PATH is on has nosuid and nodev
mount_hardened() {
  local opts
  opts=$(findmnt -no OPTIONS --target "$1" 2>/dev/null | tr , '\n')
  grep -qx nosuid <<< "$opts" && grep -qx nodev <<< "$opts"
}

# The programs that run as root on the host, of the releases we recommend (docs/install.md, the installers), as
# released. A line each: runtime, version, `uname -m`, which program, its SHA-256. `download` is the release file they
# were read from, with the sum its project publishes (SHA-512 for gVisor). To renew: fetch that file, check it against
# the published sum, unpack it (run nothing) and sha256sum the programs. tests/runtimeSums.test.ts holds these lines
# against the installers
RELEASED='
gvisor 20261224.0 x86_64 download 844c787f2a6a2aaf1df37a6d079e2316b82d519cfc3ae57b551f15d51f631b401e4b2f12f28ee3ded0388e41bfe386bc279453f57f67a88a62c3af9e211dd3f9
gvisor 20261224.0 x86_64 gvisor-bin/checkpointgofer 813a0112553887acc8d6b0fcc45035d912a3dcab0f1f919afd12eea19b729465
gvisor 20261224.0 x86_64 gvisor-bin/gvisor-proc-umounter 62e0e37cdcebba6e991218e262fa08c0681ac71e4b479c45796769305c52f8aa
gvisor 20261224.0 x86_64 gvisor-bin/gvisor-sentry-prewarmer e93a0d2c15c1a9803d0b30ecc9445aca549a9fb4f01343f81031ccdee2cf9f18
gvisor 20261224.0 x86_64 gvisor-bin/gvisor_sentry 92812e80cc7b0f6f117251f2f3acd8752b606b35f64dbf3887ba13475c285045
gvisor 20261224.0 x86_64 gvisor-bin/runsc-fd-parking 731dec557c22cada6664ad617ad22c597627d1b69511aab52c4ee249552cb56a
gvisor 20261224.0 x86_64 gvisor-bin/runsc-metric-server 0d80b49f6926b4333dc71e509fae82b8397b24d524bee637e97e14061bed5476
gvisor 20261224.0 x86_64 gvisor-bin/runsc-netgofer 181b161ad345c2c0cf05fbe1c7e3e584e0ed995bf148668e62780ea93e933c41
gvisor 20261224.0 x86_64 runsc 3e8ef96229c99a5a4588669c9c06083e00f706c7c8439986a99c88a5d6498122
gvisor 20261224.0 aarch64 download 97a2d3a63f0b5edbc8bce586fde05b835771ec62c298e388ab6963a5510c11b4f56303c73baedbf2cdedb77070a18c1de981f45147a74586d34c9ef5dc2c0e34
gvisor 20261224.0 aarch64 gvisor-bin/checkpointgofer 3ac4dc6020438c91629e0c2900f07179f6b1228304af6f8ee049512fc5dc8fb8
gvisor 20261224.0 aarch64 gvisor-bin/gvisor-proc-umounter c58adb3e05f2d8116a28b4588a17bdb07975b00bdc5a617d14ce08037ab5da36
gvisor 20261224.0 aarch64 gvisor-bin/gvisor-sentry-prewarmer a6ce2cb44c06071543c1236ee13dbab56905ae2db29c4ebb3ea04bdc14e4335e
gvisor 20261224.0 aarch64 gvisor-bin/gvisor_sentry 741c3a2cc865219c0703c7d93cee56bb30e0eb4ef231e77dd6e7cdfcb6a8b394
gvisor 20261224.0 aarch64 gvisor-bin/runsc-fd-parking ffdcac4bc1ccee8254e06e3c45bb807b2052d766837f5c52a21049f9795d3f5b
gvisor 20261224.0 aarch64 gvisor-bin/runsc-metric-server d5b8eee674a206df6e17c83497be4aa339e6ff3fc5edfd464cdca9112ee0cfe0
gvisor 20261224.0 aarch64 gvisor-bin/runsc-netgofer 3fb01921dba04779233e32a42f55475ed04f4706c6d0819a881b4237276709a6
gvisor 20261224.0 aarch64 runsc 53e58ff275c40a44c95f98f1b4a188286c29450642e5191a4e11c1bce7cc6948
sysbox 0.7.2 x86_64 download 50cde0e1124c2f028792ca66ab6b3949730ec38768dca1ef93d669802275ddd9
sysbox 0.7.2 x86_64 sysbox-runc fc974e035e8b6f9543cf0f391ebc5dd3a56ae2f05e0fa8ff78b9b23f6f75c681
sysbox 0.7.2 x86_64 sysbox-mgr 0418e6fc58262ef0249b0c66f49d61d153fcb6fc812d465555afe3bb41439d9b
sysbox 0.7.2 x86_64 sysbox-fs 4878cffe08ec480e0970bc055586a61f5abed97c5c2bed398fb4d8647500a442
sysbox 0.7.2 aarch64 download b565c1ae4fbd4df4892e771edf121e4308db5b4699402b45768d00cda52ea2e9
sysbox 0.7.2 aarch64 sysbox-runc 7c3a363ce9cd5b53d84b894984a3cdb5bb9de8aecc1841d50de7f35f4464f359
sysbox 0.7.2 aarch64 sysbox-mgr f49a3715c8dffb4d3c7620ff7f47cb6257622ce3beab87defb3aa19a7032ec5b
sysbox 0.7.2 aarch64 sysbox-fs 07057b5a42a802282b5f3aede4b57c5307f5a97cd104ef8bb10116f42b235bd1
kata 4.3.1 x86_64 download 1463a2b86845f4d3d8e87f2f764ec59856fc0fee3520967a79ade32762be2e97
kata 4.3.1 x86_64 shim c9a43977c61ff649c8233efd9ce6cf28e0bf777523071e838b8ebc3362f57016
kata 4.3.1 x86_64 cloud-hypervisor aad0ebc0075a5b0c29e0629b9afba0048074a57ae3a8c1356b618c3d9232c5d8
kata 4.3.1 x86_64 qemu 6c0dab34e6b191ccf933c57c3a97f166b50250b616319a706fc492b78c20b3d6
kata 4.3.1 x86_64 virtiofsd 15b2e72a78cc08a9bd8a6943e89fb69c88cb3cbeb63069efceade835342ac7d4
kata 4.3.1 x86_64 kernel f87d8359035cb7557b16a319e6431ea09b183e62268aef436bf8dc6530d786b6
kata 4.3.1 x86_64 kernel 3432f6a4fe359ce7984181ef95b74afbce5fd69d9c5db2ac526a81d5ed3dc387
kata 4.3.1 x86_64 image 6770db2cca5710593f27c9ac5e1d9d7aab836422695a5e5c4807496a92a0f24d
kata 4.3.1 aarch64 download 2c5bf7cde334ad5307d482f45cceda496f91c9b6b96f5278c47f4f4eac1bbae6
kata 4.3.1 aarch64 shim ffcf82b475f75d6ecf6f2b72a87f9c8a93b47496a48642ffb593bbb2f7fb7b72
kata 4.3.1 aarch64 cloud-hypervisor e8a6d9786ea678e739f1a386682846e93742dcb9c7b6e3e0c62e3bda6cff0ef3
kata 4.3.1 aarch64 qemu 503297f34e8b6e42e3a61585d1cf4366b664723cfbf7b41f4067b13cef673e96
kata 4.3.1 aarch64 virtiofsd 4b43f4f6de6500203b01214a790314eea4182f5f110594ddb28ae2805622f06f
kata 4.3.1 aarch64 kernel dece388830720fe8bddb41552fff5f486240aeece5acc0aebc1812761e3e3f66
kata 4.3.1 aarch64 kernel ab73f7a921cfe3d39f09139fa9cd1a6353075fd94e05e54b63359c59b5aa310b
kata 4.3.1 aarch64 image 69f9a76e5a2563b7c74d1f271f3a904240f50ef405465f832021525894519f97
'
# released_version RUNTIME: the version the sums are of
released_version() { awk -v r="$1" '$1 == r { print $2; exit }' <<< "$RELEASED"; }
# others_write PATH: others than root can write to this one itself, by its owner, mode or ACL
others_write() {
  local owner group mode
  read -r owner group mode < <(stat -L -c '%u %g %a' "$1" 2>/dev/null) || return 1
  if [ "$owner" != 0 ] || (( 8#$mode & 2 )) || { [ "$group" != 0 ] && (( 8#$mode & 16 )); }; then return 0; fi
  has getfacl || return 1
  # A user or group named in an ACL; with a mask what is left of it follows as "#effective:"
  getfacl -cp -- "$1" 2>/dev/null | grep -E '^(user|group):[^:]+:' | grep -v '^user:root:' | sed 's/.*#effective://; s/^[a-z]*:[^:]*://' | grep -q '^.w'
}
# path_steps PATH: every folder and file the kernel goes through to reach PATH, the links followed one at a time.
# Fails when they lead round
path_steps() {
  local rest=$1 at='' part next target hops=0
  [[ "$rest" == /* ]] || rest=$PWD/$rest
  printf '/\n'
  while rest=${rest#"${rest%%[!/]*}"}; [ -n "$rest" ]; do
    part=${rest%%/*}; rest=${rest#"$part"}
    case "$part" in .) continue ;; ..) at=${at%/*}; continue ;; esac
    next=$at/$part
    if [ -L "$next" ]; then
      hops=$((hops + 1))
      [ $hops -le 40 ] && target=$(readlink "$next") || return 1
      [[ "$target" != /* ]] || at=''
      rest=$target/$rest
      continue
    fi
    at=$next
    printf '%s\n' "$at"
  done
}
# writable PATH: the first step to PATH that others than root can write to; fails with 1 when none, 2 when the way
# cannot be followed
writable() {
  local step steps
  steps=$(path_steps "$1") || return 2
  while IFS= read -r step; do
    if others_write "$step"; then printf '%s\n' "$step"; return 0; fi
  done <<< "$steps"
  return 1
}
# folder_fix FOLDER: what to do about a folder others than root can write to, on the way to a runtime's program
folder_fix() {
  local owner
  owner=$(stat -L -c %u "$1" 2>/dev/null) || owner=0
  case "$owner:$1" in
    0:*) ;;
    # Another owner there can be the Kata release's own: install-kata.sh of 0.26 and before unpacked it into / as it was
    *:/opt/kata|*:/opt/kata/*) echo "chown -R root:root /opt/kata"; return ;;
    *:/|*:/opt) echo "chown root:root $1 (this folder only, not what is in it)"; return ;;
  esac
  echo "move the program to a folder only root can write"
}
# locked NAME WHICH PATH [WHICH PATH...]: nobody but root can put another program in these places. Says where one can
# (each place once), and fails: what it names is then not to be run
locked() {
  local name=$1 path open rc bad=0
  shift
  while [ $# -gt 1 ]; do
    path=$2
    shift 2
    rc=0
    open=$(writable "$path") || rc=$?
    if [ $rc = 2 ]; then
      bad=1
      [[ "$seen" == *" $path "* ]] || warn "$path: its links cannot be followed, not checked and $name not compared"
      seen+="$path "
    elif [ $rc = 0 ]; then
      bad=1
      [[ "$seen" != *" $open "* ]] || continue
      seen+="$open "
      if [ -d "$open" ]; then fail "$open is writable by others than root: whoever can write there can have the host run a program of their own as root ($path)" "$(folder_fix "$open")"
      else fail "$open is writable by others than root: whoever can write there can have the host run a program of their own as root ($path)" "chown root:root $(printf %q "$open") && chmod go-w $(printf %q "$open")"; fi
    fi
  done
  return $bad
}
# programs RUNTIME NAME VERSION FIX WHICH PATH [WHICH PATH...]: each installed program against its released sum, VERSION
# being what the program itself reports. It says "released" only when every one of them was compared and is (partial=1:
# the caller could not name them all). Not who is root on the host's work: that one can change this script too
programs() {
  local runtime=$1 name=$2 version=$3 fix=$4 released arch which path real sums sum wrong=0 other=0 good=() odd=() skipped=() unread=''
  shift 4
  released=$(released_version "$runtime")
  arch=$(uname -m)
  [ -z "$version" ] || [ "$version" = "$released" ] || other=1
  locked "$name" "$@" || wrong=1
  while [ $# -gt 1 ]; do
    which=$1 path=$2
    shift 2
    real=$(readlink -f "$path" 2>/dev/null) || real=$path
    sums=$(awk -v r="$runtime" -v v="$released" -v a="$arch" -v w="$which" '$1 == r && $2 == v && $3 == a && $4 == w { print $5 }' <<< "$RELEASED")
    [ -n "$sums" ] || continue
    if [ ! -e "$real" ] && [ -x "$(dirname "$real")" ]; then
      # Another version may be laid out otherwise: nothing of it is compared anyway
      if [ $other = 1 ]; then skipped+=("$path"); else warn "$path is not there: not compared with the released $name $released" "$fix"; wrong=1; fi
    elif [ ! -f "$real" ] || ! sum=$(sha256sum 2>/dev/null < "$real"); then
      if [ $other = 1 ]; then skipped+=("$path"); else warn "$path cannot be read: not compared with the released $name $released" "run this script as root"; wrong=1; fi
    elif [[ $'\n'$sums$'\n' == *$'\n'"${sum%% *}"$'\n'* ]]; then good+=("$path")
    elif [ "$version" = "$released" ]; then fail "$path is not the released one ($name $released)" "$fix. A distribution's own build of this version has other sums too"; wrong=1
    elif [ -z "$version" ]; then warn "$path was not compared: the version of $name cannot be told" "$fix"; wrong=1
    else odd+=("$path")
    fi
  done
  [ ${#skipped[@]} = 0 ] || unread="; not there or not readable: ${skipped[*]}"
  if [ -z "$(awk -v r="$runtime" -v a="$arch" '$1 == r && $3 == a' <<< "$RELEASED")" ]; then
    hint "$name: its programs were not compared, there are no sums for $arch"
  elif [ $other = 1 ] && [ ${#good[@]} -gt 0 ] && [ ${#odd[@]} -gt 0 ]; then
    warn "$name says it is $version, but some of its programs are the released $released ones and these are not: ${odd[*]}$unread" "the version is what the program itself says: if you did not install $version, $fix"
  elif [ $other = 1 ] && [ $((${#odd[@]} + ${#skipped[@]})) -gt 0 ]; then
    hint "$name $version: its programs were not compared, the sums here are of $released$unread"
  elif [ "$wrong" = 0 ] && [ "$partial" = 0 ] && [ ${#good[@]} -gt 0 ]; then
    ok "the $name programs are the released ones ($released): ${good[*]}"
  fi
}
# system_path NAME: where the services of the system (dockerd, containerd) find it, not this shell's PATH
system_path() {
  local d
  local IFS=:
  for d in ${P9M_SYSTEM_PATH:-/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin}; do
    [ ! -f "$d/$1" ] || { printf '%s\n' "$d/$1"; return 0; }
  done
  return 1
}
# The lists of each runtime's programs, "which path" pairs in LIST. partial=1: not every one could be told
# gvisor_list RUNSC: runsc as Docker has it, and the programs it runs from beside it
gvisor_list() {
  local runsc=$1 folder which
  LIST=() partial=0
  [[ -z "$runsc" || "$runsc" == /* ]] || runsc=$(system_path "$runsc") || runsc=''
  if [ -z "$runsc" ]; then warn "cannot tell which program Docker starts for gvisor: not compared"; partial=1; return 0; fi
  folder=$(dirname "$(readlink -f "$runsc" 2>/dev/null || echo "$runsc")")
  LIST=(runsc "$runsc")
  while IFS= read -r which; do
    LIST+=("$which" "$folder/$which")
  done < <(awk -v v="$(released_version gvisor)" -v a="$(uname -m)" '$1 == "gvisor" && $2 == v && $3 == a && $4 != "download" && $4 != "runsc" { print $4 }' <<< "$RELEASED")
}
# sysbox_list: sysbox-runc as Docker has it (also in sysbox_runc), sysbox-mgr and sysbox-fs as systemd starts them
sysbox_list() {
  local which path
  LIST=() partial=0
  sysbox_runc=$(docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -o '"sysbox-runc":{[^}]*}' | grep -oE '"path":"[^"]*"' | head -1 | cut -d'"' -f4)
  [[ -z "$sysbox_runc" || "$sysbox_runc" == /* ]] || sysbox_runc=$(system_path "$sysbox_runc") || sysbox_runc=''
  if [ -n "$sysbox_runc" ]; then LIST=(sysbox-runc "$sysbox_runc")
  else warn "cannot tell which sysbox-runc Docker starts: not compared"; partial=1; fi
  for which in sysbox-mgr sysbox-fs; do
    path=''
    ! has systemctl || path=$(systemctl show -p ExecStart --value "$which" 2>/dev/null | sed -n 's/^{ path=\([^ ;]*\).*/\1/p' | head -1)
    if [ -n "$path" ]; then LIST+=("$which" "$path")
    else warn "cannot tell which program systemd starts as $which: not compared"; partial=1; fi
  done
}
# kata_registered: kata_shim, the shim Docker starts for its runtime kata, or else kata_why, why that cannot be told.
# `docker info` does not say a runtimeType: daemon.json has it, read by jq, which as Docker takes the last of two keys
kata_registered() {
  local file=${P9M_DAEMON_JSON:-/etc/docker/daemon.json} said
  kata_shim='' kata_why=''
  case "$(ps -C dockerd -o args= 2>/dev/null)" in
    *--config-file[=\ ]/etc/docker/daemon.json*) ;;
    *--config-file*) kata_why="dockerd is started with --config-file, another file than $file"; return 0 ;;
  esac
  has jq || { kata_why="jq is not installed (it reads $file)"; return 0; }
  if ! said=$(jq -r 'if ([keys[] | select(ascii_downcase == "runtimes")] - ["runtimes"]) != [] then "?runtimes"
      else (.runtimes.kata // null) as $k
        | if $k == null then "?none"
          elif (($k | keys) - ["options", "path", "runtimeArgs", "runtimeType"]) != [] then "?keys"
          elif ([($k.options // {}) | keys[] | ascii_downcase] | index("configpath")) != null then "?configpath"
          else $k.runtimeType // "" end
      end' "$file" 2>/dev/null); then kata_why="$file cannot be read"; return 0; fi
  said=${said%$'\r'}
  case "$said" in
    /*) kata_shim=$said ;;
    io.containerd.kata.v2) kata_shim=$(system_path containerd-shim-kata-v2) || kata_why="no containerd-shim-kata-v2 where containerd looks for it" ;;
    '?none') kata_why="$file has no runtime kata, so Docker has it from elsewhere" ;;
    '?configpath') kata_why="$file gives the shim a config of its own (options.ConfigPath)" ;;
    '?'*) kata_why="$file has keys that are not known here" ;;
    *) kata_why="its runtimeType in $file is ${said:-not there}" ;;
  esac
}
# toml_get FILE SECTION KEY: KEY = "value" (an absolute path or a word) of [SECTION]. Nothing for any other way of
# writing it, nor for a file with strings over several lines, where a line may not be what it looks like
toml_get() {
  ! grep -qE "\"\"\"|'''" "$1" 2>/dev/null || return 0
  awk -v section="[$2]" -v key="$3" '
    { sub(/\r$/, "") }
    /^[ \t]*\[/ { line = $0; sub(/^[ \t]*/, "", line); sub(/[ \t]*(#.*)?$/, "", line); inside = line == section; next }
    inside && $0 ~ "^[ \t]*" key "[ \t]*=[ \t]*\"[^\"\\\\]*\"[ \t]*(#.*)?$" { split($0, part, "\""); print part[2]; exit }
  ' "$1" 2>/dev/null
}
# kata_list SHIM CONFIG: the shim, and of the hypervisor the config picks its monitor, file server, kernel and image
kata_list() {
  local name which key value
  LIST=(shim "$1") partial=0
  name=$(toml_get "$2" runtime hypervisor_name)
  case "$name" in
    clh) which=cloud-hypervisor ;;
    qemu) which=qemu ;;
    '') warn "cannot read hypervisor_name of [runtime] in $2: the VM's monitor, virtiofsd, kernel and image are not compared"; partial=1; return 0 ;;
    *) hint "the VM's monitor in $2 is $name: its programs are not compared with released ones"; partial=1; return 0 ;;
  esac
  for key in path virtio_fs_daemon kernel image; do
    value=$(toml_get "$2" "hypervisor.$name" "$key")
    if [[ "$value" != /* ]]; then warn "cannot read $key of [hypervisor.$name] in $2: not compared"; partial=1; continue; fi
    case "$key" in path) LIST+=("$which" "$value") ;; virtio_fs_daemon) LIST+=(virtiofsd "$value") ;; *) LIST+=("$key" "$value") ;; esac
  done
}
# kata_overrides CONFIG: the folder of drop-ins beside it when it holds anything: Kata reads every file there, whatever
# its name, and each changes the config. Fails with 2 when the folder cannot be read
kata_overrides() {
  local folder entries
  folder=$(dirname "$1")/config.d
  [ -d "$folder" ] || return 0
  entries=$(ls -A "$folder" 2>/dev/null) || return 2
  [ -z "$entries" ] || printf '%s\n' "$folder"
}
# gvisor_programs VERSION FIX, sysbox_programs VERSION, kata_programs VERSION: LIST against the released sums
gvisor_programs() { [ ${#LIST[@]} = 0 ] || programs gvisor gVisor "$1" "$2" "${LIST[@]}"; }
sysbox_programs() {
  [ ${#LIST[@]} = 0 ] || programs sysbox sysbox "$1" "reinstall sysbox $(released_version sysbox) from its release, checking the package's SHA-256 (https://csakaszamok.github.io/p9m/latest/install/#update-sysbox), and find out who changed it" "${LIST[@]}"
}
kata_programs() { programs kata Kata "$1" "move /opt/kata away and run scripts/install-kata.sh again (it downloads and checks the release anew), and find out who changed it" "${LIST[@]}"; }
# Places others than root can write to that were named already; the lists' own
seen=' ' partial=0 LIST=() sysbox_runc=''

# The runtimes .env allows (empty: the default list, as services/allowedRuntimes.ts has it; all: every one; the removed dind counts for nothing). The Kata check runs only where Kata is meant to be used, the gVisor one also wherever Docker has it.
allowed_raw=$(env_get ALLOWED_RUNTIMES | tr 'A-Z' 'a-z' | tr -d ' ')
allowed=$(tr , '\n' <<< "$allowed_raw" | grep -vx -e dind -e '' | paste -sd, - || true)
default_runtime=$(env_get DEFAULT_RUNTIME | tr 'A-Z' 'a-z' | tr -d ' ')
allowed_says=${allowed:-(empty: sysbox, qemu, sysbox-vm and gvisor)}
sysbox_allowed=false kata_allowed=false kata_wanted=false gvisor_allowed=false gvisor_wanted=false
[[ -z "$allowed" || ",$allowed," == *",sysbox,"* || ",$allowed," == *",all,"* ]] && sysbox_allowed=true
[[ ",$allowed," == *",kata,"* || ",$allowed," == *",all,"* ]] && kata_allowed=true
# DEFAULT_RUNTIME=kata alone does not allow it (every create is refused then), but it says Kata is meant to be used
[[ ",$allowed," == *",kata,"* || "$default_runtime" == kata ]] && kata_wanted=true
[[ -z "$allowed" || ",$allowed," == *",gvisor,"* || ",$allowed," == *",all,"* ]] && gvisor_allowed=true
[[ ",$allowed," == *",gvisor,"* || "$default_runtime" == gvisor ]] && gvisor_wanted=true
# gVisor is the default wherever Docker has it, unless DEFAULT_RUNTIME names one (services/defaultRuntime.ts)
auto=false
[[ -z "$default_runtime" || "$default_runtime" == auto || "$default_runtime" == dind ]] && auto=true

section "System"
if [ "$(uname -s)" != Linux ]; then
  fail "Not Linux ($(uname -s))" "Purgatorium runs on a Linux host (Docker Desktop on Windows works for trying it, not for a server: https://csakaszamok.github.io/p9m/latest/install/#windows-docker-desktop)"
else
  # shellcheck disable=SC1091
  os=$( (. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME") || echo Linux)
  kernel=$(uname -r | cut -d- -f1)
  # Kata: virtiofsd's --modcaps, which keeps device nodes off the sandboxes' shared folders, needs 5.8
  if $kata_wanted && ! version_ge "$kernel" 5.8; then
    fail "$os, kernel $kernel" "Kata sandboxes need kernel 5.8 or newer: upgrade the kernel"
  elif $sysbox_allowed && ! version_ge "$kernel" 5.5; then
    warn "$os, kernel $kernel" "sysbox needs kernel 5.5 or newer: without it no sysbox sandbox can be created"
  else ok "$os, kernel $kernel"; fi
fi
cpus=$(nproc 2>/dev/null || echo 0)
mem_gb=$(awk '/MemTotal/ {printf "%d", $2/1024/1024}' /proc/meminfo 2>/dev/null || echo 0)
# A sandbox is limited to 2 CPUs / 4 GB by default (SANDBOX_CPUS, SANDBOX_MEMORY); these are limits, not reservations
if [ "$cpus" -lt 4 ] || [ "$mem_gb" -lt 8 ]; then
  warn "$cpus CPUs, $mem_gb GB RAM" "little for more than a sandbox or two at the default limits (2 CPUs, 4 GB each)"
else
  ok "$cpus CPUs, $mem_gb GB RAM (about $((mem_gb / 4)) sandboxes using their full default 4 GB at once)"
fi

section "Docker"
docker_ok=false
docker_rc=0
has docker && { dk info >/dev/null 2>&1 || docker_rc=$?; }
if ! has docker; then
  fail "docker is not installed" "install Docker Engine: https://docs.docker.com/engine/install/"
elif [ "$docker_rc" = 124 ]; then
  fail "the Docker daemon did not answer in 30 s" "is it busy or stuck? systemctl status docker, then run this again"
elif [ "$docker_rc" != 0 ]; then
  fail "the Docker daemon is not reachable" "is it running? Run this as root or as a member of the docker group"
else
  docker_ok=true
  engine=$(dk version --format '{{.Server.Version}}' 2>/dev/null); api=$(dk version --format '{{.Server.APIVersion}}' 2>/dev/null)
  # As services/executor/engine.ts: the API version decides (some builds have a version of their own), then the engine's
  needs='Purgatorium 0.27.0 or later needs Docker Engine 26.0.2 (API 1.45) or newer and does not start without it'
  engine_old=unknown
  if [[ "$api" =~ ^[0-9]+\.[0-9]+$ ]]; then version_ge "$api" 1.45 && engine_old=no || engine_old=yes
  elif [[ "$engine" =~ ^v?([1-9][0-9]*)([.+~-]|$) ]]; then [ "${BASH_REMATCH[1]}" -ge 26 ] && engine_old=no || engine_old=yes; fi
  if [ $engine_old = yes ]; then fail "Docker Engine ${engine:-?} (API ${api:-?}): $needs" "update Docker Engine: https://docs.docker.com/engine/install/"
  elif [ $engine_old = unknown ]; then warn "Docker Engine ${engine:-?} (API ${api:-?}): its version cannot be read" "$needs"
  elif [[ "$engine" =~ ^v?26\.0\.[01]([^0-9]|$) ]]; then fail "Docker Engine $engine: $needs. When 26.0.0 or 26.0.1 refuses to restart a container, a docker exec open in it hangs" "update Docker Engine: https://docs.docker.com/engine/install/"
  # The API of 26.0 and 26.1 (or none), and no version of the engine that tells them apart
  elif [[ ( "$api" = 1.45 || ! "$api" =~ ^[0-9]+\.[0-9]+$ ) && ( ! "$engine" =~ ^v?[1-9][0-9]*([.+~-]|$) || "$engine" =~ ^v?26(\.0)?([+~-]|$) ) ]]; then
    warn "Docker Engine ${engine:-?} (API ${api:-?}): 26.0.0 and 26.0.1 are not supported, and this one does not say which it is" "$needs"
  else ok "Docker Engine ${engine:-(API $api)}"; fi
  if compose=$(dk compose version --short 2>/dev/null); then
    compose=${compose#v}
    if ! [[ "$compose" =~ ^[1-9][0-9]*\.[0-9] ]]; then warn "Docker Compose ${compose:-?}: its version cannot be read" "Purgatorium needs Compose 2.26.0 or newer"
    elif version_ge "$compose" 2.26; then ok "Docker Compose $compose"
    else fail "Docker Compose $compose" "Purgatorium needs Compose 2.26.0 or newer: update docker-compose-plugin"; fi
  else
    fail "the docker compose plugin is not installed" "install docker-compose-plugin (Compose v2)"
  fi
fi

if $docker_ok; then
  section "Sandbox runtime"
  # p9m-inner has "cpus" in docker-compose.yml: without CFS quotas in the kernel Docker refuses to make the container
  if [ "$(docker info --format '{{.CPUCfsQuota}}' 2>/dev/null)" = false ]; then
    fail "the kernel has no CPU quotas (CONFIG_CFS_BANDWIDTH)" "p9m-inner has a CPU limit and cannot start without them: use a kernel that has them, or take the line cpus: 1 of p9m-inner out of docker-compose.yml"
  fi
  runtimes=$(docker info --format '{{range $k, $v := .Runtimes}}{{$k}} {{end}}' 2>/dev/null)
  # ALLOWED_RUNTIMES=all allows Kata and gVisor wherever Docker has them: then their host checks apply too
  [[ ",$allowed," == *",all,"* && " $runtimes " == *" kata "* ]] && kata_wanted=true
  [[ ",$allowed," == *",all,"* && " $runtimes " == *" gvisor "* ]] && gvisor_wanted=true
  gvisor_there=false desktop=false
  [[ " $runtimes " == *" gvisor "* ]] && gvisor_there=true
  [ "$(docker info --format '{{.OperatingSystem}}' 2>/dev/null)" = 'Docker Desktop' ] && desktop=true
  # Where Docker has it, it is in use: its checks run
  $gvisor_allowed && $gvisor_there && gvisor_wanted=true
  gvisor_fix="run scripts/install-gvisor.sh as root"
  ! $desktop || gvisor_fix="p9m-gvisor does it on Docker Desktop: add docker-compose.desktop.yml to COMPOSE_FILE in .env, then docker compose pull && docker compose up -d"
  # The privileged dind runtime was removed: a name left in .env does nothing
  if [[ ",$allowed_raw," == *",dind,"* ]]; then
    warn "ALLOWED_RUNTIMES=$allowed_raw names dind, a runtime that was removed (its sandboxes ran privileged)" "take dind out of ALLOWED_RUNTIMES in .env"
  fi
  if [ "$default_runtime" = dind ]; then
    warn "DEFAULT_RUNTIME=dind names a runtime that was removed: it counts as auto" "take DEFAULT_RUNTIME=dind out of .env"
  fi
  if [[ " $runtimes " != *" sysbox-runc "* ]]; then
    if ! $sysbox_allowed; then
      ok "sysbox is not installed (not needed: ALLOWED_RUNTIMES=$allowed)"
    elif $gvisor_allowed && $gvisor_there && [[ ",$allowed," != *",sysbox,"* && "$default_runtime" != sysbox ]]; then
      ok "sysbox is not installed (optional: for sandboxes with a busy database)"
    elif $gvisor_allowed && ! $gvisor_there && { $auto || [ "$default_runtime" = gvisor ]; }; then
      # Kata has its own section; on Docker Desktop qemu works without either
      others=''
      ! { $desktop || $kata_wanted; } || others=" (unless they are made with another runtime this host has)"
      fail "neither gVisor nor sysbox is installed: new sandboxes cannot be created$others" \
           "$gvisor_fix (gVisor is the default); sysbox, for sandboxes with a busy database, is optional: https://github.com/nestybox/sysbox"
    elif $kata_wanted || $gvisor_wanted; then
      fail "sysbox is not installed, but ALLOWED_RUNTIMES=$allowed_says allows it: new sysbox sandboxes cannot be created" \
           "install sysbox (https://github.com/nestybox/sysbox), or allow only runtimes that do not need it (e.g. ALLOWED_RUNTIMES=$($kata_wanted && echo kata || echo gvisor))"
    else
      only="unless they are made with another runtime this host has"
      [ "$allowed" != sysbox ] || only="only sysbox is allowed"
      fail "sysbox is not installed: new sandboxes cannot be created ($only)" \
           "install sysbox: https://github.com/nestybox/sysbox (on a laptop: run Purgatorium in a Linux VM with Docker and sysbox; on Windows, Docker Desktop needs neither: https://csakaszamok.github.io/p9m/latest/install/#windows-docker-desktop)"
    fi
  else
    inactive=""
    if has systemctl; then
      for s in sysbox-mgr sysbox-fs; do systemctl is-active --quiet "$s" || inactive="$inactive $s"; done
    fi
    sysbox_list
    sysbox_safe=true
    [ ${#LIST[@]} = 0 ] || locked sysbox "${LIST[@]}" || sysbox_safe=false
    # The sandbox image's runc starts no container inside a sandbox on an older sysbox
    sysbox_version=''
    # Only the program Docker starts is run, never one this shell's PATH happens to have
    if ! $sysbox_safe; then :
    elif [ -n "$sysbox_runc" ]; then sysbox_version=$("$sysbox_runc" --version 2>/dev/null | awk '/version:/ {print $2; exit}')
    else warn "the sysbox version is not known: which sysbox-runc Docker starts cannot be told"; fi
    if [ -n "$inactive" ]; then
      fail "sysbox is registered with Docker, but not running:$inactive" "systemctl start sysbox (and check: systemctl status sysbox)"
    elif [ -n "$sysbox_version" ] && [ "$(printf '%s\n0.7.0\n' "$sysbox_version" | sort -V | head -1)" != 0.7.0 ]; then
      fail "sysbox $sysbox_version is too old: new sandboxes cannot be created" "upgrade sysbox to 0.7.0 or newer: https://github.com/nestybox/sysbox/releases"
    elif ! $sysbox_safe; then
      warn "sysbox was not run (see above): its version and a test container were not checked"
    elif out=$(timeout 120 docker run --rm --runtime=sysbox-runc ghcr.io/csakaszamok/alpine:3.22 true 2>&1); then
      ok "sysbox works (no privileged containers)"
      if [ -n "$sysbox_version" ] && ! version_ge "$sysbox_version" 0.7.2; then
        warn "sysbox $sysbox_version has known security holes, closed in 0.7.2 (writing to read-only mounts, host files through links)" "update sysbox: https://csakaszamok.github.io/p9m/latest/install/#update-sysbox"
      fi
    else
      fail "sysbox is installed, but a test container did not start" "$(echo "$out" | tail -1)"
    fi
    sysbox_programs "$sysbox_version"
  fi

  # A server with sysbox alone goes on with it, and is told about the default
  if $auto && ! $desktop && $sysbox_allowed && [[ " $runtimes " == *" sysbox-runc "* ]] && ! { $gvisor_allowed && $gvisor_there; }; then
    if $gvisor_allowed; then
      warn "gVisor, the default runtime, is not installed: new sandboxes run on sysbox" "$gvisor_fix"
    else
      warn "ALLOWED_RUNTIMES=$allowed leaves gVisor, the default runtime, out: new sandboxes run on sysbox" \
           "add gvisor to it (ALLOWED_RUNTIMES=$allowed,gvisor); where it is not installed, $gvisor_fix"
    fi
  fi

  if $kata_wanted; then
    section "Kata"
    root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null)
    root=${root:-/var/lib/docker}
    if [ "$default_runtime" = kata ] && ! $kata_allowed; then
      warn "DEFAULT_RUNTIME=kata, but ALLOWED_RUNTIMES=$allowed_says does not allow kata: every create without a runtime is refused" \
           "add kata to it (ALLOWED_RUNTIMES=${allowed:-sysbox,qemu,sysbox-vm,gvisor},kata); DEFAULT_RUNTIME only picks the default among the allowed ones"
    fi
    if [ -e /dev/kvm ]; then ok "/dev/kvm is present"
    else fail "no /dev/kvm: Kata runs each sandbox in a VM and needs KVM" "use a dedicated server, or a VM whose provider enables nested virtualization"; fi

    kata_ok=false kata_shim='' kata_version='' kata_safe=true
    if [[ " $runtimes " != *" kata "* ]]; then
      fail "Kata is not registered with Docker (no kata runtime): new Kata sandboxes cannot be created" "run scripts/install-kata.sh as root (needs KVM)"
    else
      kata_ok=true
      kata_registered
      [ -z "$kata_shim" ] || locked Kata shim "$kata_shim" || kata_safe=false
      if [ -z "$kata_shim" ]; then warn "cannot tell which shim Docker uses ($kata_why): Kata's programs are not compared, and its version is not checked"
      elif ! $kata_safe; then warn "Kata was not run (see above): its version was not checked"
      else
        kata_version=$("$kata_shim" --version 2>/dev/null | grep -oE '[0-9]+\.[0-9]+\.[0-9]+' | head -1)
        if [ -z "$kata_version" ]; then warn "could not tell the Kata version (shim: $kata_shim)" "Purgatorium's Kata sandboxes need Kata 4.3.1 or newer"
        elif version_ge "$kata_version" 4.3.1; then ok "Kata $kata_version is registered with Docker"
        else fail "Kata $kata_version is too old: new Kata sandboxes cannot be created" "upgrade to 4.3.1 or newer: KATA_VERSION=4.3.1 scripts/install-kata.sh"; fi
      fi
    fi

    # The shipped config is edited in place (Kata 4.3 accepts no other); an /etc copy would be read instead of it
    kata_cfg=/opt/kata/share/defaults/kata-containers/runtime-rs/configuration.toml
    kata_clh=false kata_shadow=''
    for f in /etc/kata-containers/configuration.toml /etc/kata-containers/runtime-rs/configuration.toml /usr/share/defaults/kata-containers/runtime-rs/configuration.toml; do
      [ -e "$f" ] || continue
      # The first one there is, in Kata's own order, is the one it reads
      kata_shadow=${kata_shadow:-$f}
      case "$f" in
        */usr/share/*) advice="it is a package's: remove the package it belongs to, then run scripts/install-kata.sh again" ;;
        *) advice="remove it, then run scripts/install-kata.sh again" ;;
      esac
      fail "$f shadows the hardened Kata config" "$advice"
    done
    if [ ! -f "$kata_cfg" ]; then
      fail "no Kata config at $kata_cfg" "run scripts/install-kata.sh as root"
    else
      kata_real=$(readlink -f "$kata_cfg")
      case "$kata_real" in
        */configuration-clh-runtime-rs.toml) kata_clh=true ;;
        *) warn "the active Kata config is $kata_real, not Cloud Hypervisor's" "Purgatorium is tested with Cloud Hypervisor: scripts/install-kata.sh --hypervisor clh" ;;
      esac
      bad=""
      grep -qx 'static_sandbox_resource_mgmt = false' "$kata_real" || bad="$bad, static_sandbox_resource_mgmt = false"
      grep -qx 'sandbox_cgroup_only = true' "$kata_real" || bad="$bad, sandbox_cgroup_only = true"
      grep -qF -- '"--xattrmap=:map::user.virtiofs.:"' "$kata_real" || bad="$bad, virtiofsd's --xattrmap"
      # virtiofsd keeps only the last --modcaps: exactly one (counted per occurrence, not per line), and it drops mknod
      if [ "$(grep -o -- '--modcaps' "$kata_real" | wc -l)" -ne 1 ] || ! grep -q -- '"--modcaps=[^"]*-mknod' "$kata_real"; then
        bad="$bad, exactly one --modcaps=-mknod:-setfcap"
      fi
      # Through an annotation a sandbox could change virtiofsd's arguments or binary
      grep -E '^\s*enable_annotations\s*=' "$kata_real" | grep -qE '"virtio_fs_(extra_args|daemon)"' && bad="$bad, enable_annotations without virtio_fs_extra_args and virtio_fs_daemon"
      if [ -n "$bad" ]; then fail "the Kata config $kata_real lacks: ${bad#, }" "run scripts/install-kata.sh again"
      else ok "the Kata config is hardened ($kata_real)"; fi
      if $kata_ok && [ -n "$kata_shim" ]; then
        dropins_rc=0
        dropins=$(kata_overrides "$kata_real") || dropins_rc=$?
        if [ -n "$kata_shadow" ]; then warn "Docker's Kata reads $kata_shadow, not $kata_real: Kata's programs are not compared"
        elif [ $dropins_rc != 0 ]; then warn "$(dirname "$kata_real")/config.d cannot be read: Kata's programs are not compared" "run this script as root"
        elif [ -n "$dropins" ]; then warn "$dropins changes $kata_real: Kata's programs are not compared" "remove the drop-ins, unless they are yours"
        else
          kata_list "$kata_shim" "$kata_real"
          locked Kata config "$kata_cfg" "${LIST[@]}" || kata_safe=false
          kata_programs "$kata_version"
        fi
      fi
    fi

    # virtiofsd writes as host root: setuid files and device nodes a sandbox leaves on Docker's data root must be inert
    # volumes and overlay2 too: a separately mounted one keeps its own flags, whatever the data root's are
    for d in "$root" "$root/volumes" "$root/overlay2" /var/lib/containerd; do
      [ -d "$d" ] || continue
      if mount_hardened "$d"; then ok "$d is mounted nosuid,nodev"
      elif [ "$(findmnt -no TARGET --target "$d" 2>/dev/null)" = "$d" ] && [ "$d" != "$root" ] && [ "$d" != /var/lib/containerd ]; then
        fail "$d is its own mount, not nosuid,nodev: a setuid file from a Kata sandbox would run as root on the host" "add nosuid,nodev to its mount options in /etc/fstab, then remount it (mount -o remount,nosuid,nodev $d)"
      else fail "$d is not mounted nosuid,nodev: a setuid file from a Kata sandbox would run as root on the host" "run scripts/install-kata.sh (a self-bind in /etc/fstab: $d $d none bind,nosuid,nodev 0 0)"; fi
    done
    # A running sandbox's rootfs is mounted without nosuid: only root may reach it
    for d in "$root" "$root/overlay2"; do
      mode=$(stat -c %a "$d" 2>/dev/null) || continue
      case "$mode" in
        710|700) ok "$d is mode $mode" ;;
        *) fail "$d is mode $mode: others can reach the running sandboxes' files" "chmod 710 $d" ;;
      esac
    done

    if $kata_ok && ! $kata_safe; then
      warn "Kata was not run (see above): no test container"
    elif $kata_ok; then
      if out=$(timeout 120 docker run --rm --runtime kata ghcr.io/csakaszamok/alpine:3.22 true 2>&1); then ok "a Kata test container started"
      else fail "Kata is installed, but a test container did not start" "$(echo "$out" | tail -1)"; fi
      if [ -d /run/kata-containers ]; then
        mode=$(stat -c %a /run/kata-containers)
        if [ "${mode: -1}" = 0 ]; then ok "/run/kata-containers is mode $mode"
        else fail "/run/kata-containers is mode $mode: others can reach the running sandboxes' shared files" "chmod o-rwx /run/kata-containers"; fi
      fi
    fi
    # The VMM's own seccomp filter (Seccomp: 2 is filter mode): one layer between a VM escape and the host
    if $kata_clh; then
      clh_pids=$(pgrep -f '(^|/)cloud-hypervisor( |$)' 2>/dev/null)
      if [ -z "$clh_pids" ]; then
        warn "no running cloud-hypervisor process: its seccomp filter was not checked" "run this again while a Kata sandbox runs"
      else
        unfiltered=""
        for pid in $clh_pids; do grep -q $'^Seccomp:\t2$' "/proc/$pid/status" 2>/dev/null || unfiltered="$unfiltered $pid"; done
        if [ -z "$unfiltered" ]; then ok "Cloud Hypervisor runs with its seccomp filter"
        else fail "cloud-hypervisor without its seccomp filter (pid$unfiltered)" "remove disable_seccomp from $kata_real, then restart the Kata sandboxes"; fi
      fi
    fi

    if $sysbox_allowed; then
      ok "setuid programs in sysbox sandboxes' /opt, /home, /root and /srv volumes do not run (nosuid data root)"
    fi
    # A host switching to Kata: device nodes in existing volumes (other than the 0:0 whiteouts) become reachable
    if [ -r "$root/volumes" ] && [ -x "$root/volumes" ]; then
      nodes=$(find "$root/volumes" -xdev \( -type b -o -type c \) -exec stat -c '%t:%T %n' {} + 2>/dev/null | grep -v '^0:0 ')
      if [ -z "$nodes" ]; then ok "no device nodes in Docker's volumes"
      else
        warn "$(echo "$nodes" | wc -l) device nodes in Docker's volumes (e.g. $(echo "$nodes" | head -1 | cut -d' ' -f2-))" \
             "delete them, and review setuid files (find $root/volumes -xdev -type f -perm /6000), before the first Kata start: find $root/volumes -xdev \\( -type b -o -type c \\) -exec sh -c 'for f; do [ \"\$(stat -c %t:%T \"\$f\")\" = 0:0 ] || rm -v \"\$f\"; done' sh {} +"
      fi
    elif [ -e "$root/volumes" ]; then
      warn "could not read $root/volumes: device nodes in existing volumes not checked" "run this as root"
    fi
  fi

  if $gvisor_wanted; then
    section "gVisor"
    if [ "$default_runtime" = gvisor ] && ! $gvisor_allowed; then
      warn "DEFAULT_RUNTIME=gvisor, but ALLOWED_RUNTIMES=$allowed does not allow gvisor: every create without a runtime is refused" \
           "add gvisor to it (ALLOWED_RUNTIMES=$allowed,gvisor); DEFAULT_RUNTIME only picks the default among the allowed ones"
    fi
    # As images/gvisor/register.sh and scripts/install-gvisor.sh write them
    GVISOR_ARGS='["--net-raw","--allow-packet-socket-write","--allow-suid","--overlay2=none"]'
    # On Docker Desktop p9m-gvisor registers it, and runsc is in Docker Desktop's VM, not to be run from here
    gvisor_entry=$(docker info --format '{{json .Runtimes}}' 2>/dev/null | grep -o '"gvisor":{[^}]*}')
    if [ -z "$gvisor_entry" ]; then
      fail "gVisor is not registered with Docker (no gvisor runtime): new gVisor sandboxes cannot be created" "$gvisor_fix"
    else
      if [[ "$gvisor_entry" == *"\"runtimeArgs\":$GVISOR_ARGS"* ]]; then ok "gVisor is registered with Docker with its flags"
      else fail "Docker's runtime gvisor does not have the flags Purgatorium needs ($GVISOR_ARGS)" "$gvisor_fix"; fi
      runsc=$(grep -oE '"path":"[^"]*"' <<< "$gvisor_entry" | head -1 | cut -d'"' -f4)
      gvisor_safe=true LIST=()
      if ! $desktop; then
        gvisor_list "$runsc"
        [ ${#LIST[@]} = 0 ] || locked gVisor "${LIST[@]}" || gvisor_safe=false
      fi
      gvisor_version=''
      # Only the program Docker starts is run: none when it cannot be told, or is in Docker Desktop's VM
      if $gvisor_safe && [ ${#LIST[@]} -gt 0 ]; then gvisor_version=$("${LIST[1]}" --version 2>/dev/null | grep -oE 'release-[0-9]{8}\.[0-9]+' | head -1); fi
      gvisor_version=${gvisor_version#release-}
      if ! $gvisor_safe; then warn "gVisor was not run (see above): its version and a test container were not checked"
      elif [ -z "$gvisor_version" ] && $desktop; then :
      elif [ -z "$gvisor_version" ]; then warn "could not tell the gVisor version (runsc: ${runsc:-?})" "Purgatorium's gVisor sandboxes need release-20261224.0 or newer"
      elif version_ge "$gvisor_version" 20261224.0; then ok "gVisor release-$gvisor_version"
      else fail "gVisor release-$gvisor_version is too old: new gVisor sandboxes cannot be created" "$gvisor_fix"; fi
      if $desktop; then hint "gVisor's programs are in Docker Desktop's VM: not compared with the released ones here"
      else
        gvisor_programs "$gvisor_version" "move the folder of $runsc away and run scripts/install-gvisor.sh again (it downloads and checks the release anew), and find out who changed it"
      fi
      if ! $gvisor_safe; then :
      elif out=$(timeout 120 docker run --rm --runtime gvisor ghcr.io/csakaszamok/alpine:3.22 true 2>&1); then ok "a gVisor test container started"
      else fail "gVisor is registered, but a test container did not start" "$(echo "$out" | tail -1)"; fi
    fi
    # Each sandbox may have 16384 processes and threads of the host (runtimes/gvisor.yaml, pids_limit); SANDBOX_MAX_TOTAL
    # as services/quota.ts: 200 when not set or no number, 0 is no limit
    max_total=$(env_bare SANDBOX_MAX_TOTAL)
    [[ "$max_total" =~ ^[0-9]+$ ]] || max_total=200
    threads=$(cat /proc/sys/kernel/threads-max 2>/dev/null)
    need=$((16384 * 10#$max_total))
    if [ -n "$threads" ] && [ "$need" = 0 ]; then
      warn "SANDBOX_MAX_TOTAL=0 (no limit): kernel.threads-max is $threads, and each running gVisor sandbox may take 16384 of it" \
           "set SANDBOX_MAX_TOTAL in .env to the sandboxes this host is to run at once"
    elif [ -n "$threads" ] && [ "$threads" -lt "$need" ]; then
      warn "kernel.threads-max is $threads: $max_total gVisor sandboxes (SANDBOX_MAX_TOTAL) may take $need" \
           "sandboxes that use all their processes can fill the host's table: sysctl -w kernel.threads-max=$need (and in /etc/sysctl.d/ to keep it), or lower SANDBOX_MAX_TOTAL"
    fi
  fi

  section "Networks"
  # Every sandbox (asleep ones too) keeps its own Docker network
  pools=$(docker info 2>/dev/null | awk '/Default Address Pools:/ {on=1; next} on && /Base:/ {print $2, $4; next} on {exit}' | tr -d ',')
  if [ -z "$pools" ]; then
    warn "Docker's default address pools: about 30 networks, so about 30 sandboxes" \
         'set "default-address-pools": [{"base": "10.64.0.0/12", "size": 28}] in /etc/docker/daemon.json and restart Docker (see https://csakaszamok.github.io/p9m/latest/install/)'
  else
    total=0
    while read -r base size; do
      prefix=${base#*/}
      [ "$size" -ge "$prefix" ] && total=$((total + (1 << (size - prefix))))
    done <<< "$pools"
    used=$(docker network ls -q | wc -l)
    if [ "$total" -lt 200 ]; then
      warn "address pools allow $total networks ($used in use)" "SANDBOX_MAX_TOTAL defaults to 200 sandboxes: use smaller subnets (e.g. size 28, see https://csakaszamok.github.io/p9m/latest/install/)"
    else
      ok "address pools allow $total networks ($used in use)"
    fi
  fi
  # Every sandbox behind a gateway takes a /28 of SANDBOX_SUBNET_POOL: Docker must not hand out the same addresses
  sandbox_pool="$(env_get SANDBOX_SUBNET_POOL)"; sandbox_pool=${sandbox_pool:-10.213.0.0/16}
  pool_clash=$(echo "${pools:-}" | while read -r base _; do [ -n "$base" ] && cidr_overlap "$base" "$sandbox_pool" && echo "$base"; done | paste -sd' ' -)
  if [ -n "$pool_clash" ]; then
    fail "SANDBOX_SUBNET_POOL $sandbox_pool overlaps Docker's address pools ($pool_clash): Docker could give another network a sandbox's addresses" \
         "set SANDBOX_SUBNET_POOL in .env to a range outside Docker's pools (the default 10.213.0.0/16 is outside 10.64.0.0/12), then docker compose up -d"
  elif [ -n "${pools:-}" ]; then ok "SANDBOX_SUBNET_POOL $sandbox_pool is outside Docker's address pools"; fi

  section "Disk"
  root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null)
  free_gb=$(df -BG --output=avail "$root" 2>/dev/null | tail -1 | tr -dc 0-9)
  if [ -z "$free_gb" ]; then warn "could not read the free space of $root"
  elif [ "$free_gb" -lt 10 ]; then fail "$free_gb GB free for Docker ($root)" "sandbox images and volumes need at least 10 GB, more with every sandbox"
  elif [ "$free_gb" -lt 50 ]; then warn "$free_gb GB free for Docker ($root)" "enough to start; each sandbox may use 20 GB, or what SANDBOX_DISK says"
  else ok "$free_gb GB free for Docker ($root)"; fi
  # A hard disk limit per sandbox needs project quotas wherever its files are (scripts/enable-disk-quota.sh)
  if [ "$(dk info --format '{{.OperatingSystem}}' 2>/dev/null)" != 'Docker Desktop' ]; then
    quota_seen=' ' quota_on='' quota_off='' quota_never=''
    PATH=$PATH:/usr/sbin:/sbin # modinfo, for others than root
    for d in "$root" "$root/volumes" /var/lib/containerd "$PWD/opt/sandboxes"; do
      # Docker's folder is closed to others than root: a disk mounted in it is in the mount table all the same
      quota_by=--target
      if [ ! -d "$d" ]; then findmnt -n --mountpoint "$d" >/dev/null 2>&1 || continue; quota_by=--mountpoint; fi
      read -r dev type options < <(findmnt -nrvo SOURCE,FSTYPE,OPTIONS $quota_by "$d" 2>/dev/null | tail -1)
      case "$quota_seen" in *" $dev "*) continue ;; esac
      quota_seen="$quota_seen$dev "
      # ext4 tells of the ones written into the file system only here
      [ "$type" != ext4 ] || options=$(cat "${P9M_PROC_EXT4:-/proc/fs/ext4}/$(basename "$(readlink -f "$dev")")/options" 2>/dev/null | tr '\n' ,)
      case "$type:,$options," in
        ext4:*,prjquota,* | xfs:*,prjquota,* | xfs:*,pquota,*) quota_on="$quota_on, $dev" ;;
        ext4:* | xfs:*) quota_off="$quota_off, $dev ($type)" ;;
        *) quota_never="$quota_never, $dev ($type)" ;;
      esac
    done
    quota_kernel=$(for k in "${P9M_BOOT:-/boot}"/vmlinuz-*; do [ ! -e "$k" ] || echo "${k##*/vmlinuz-}"; done | sort -V | tail -1)
    if [ -n "$quota_never" ]; then
      hint "no hard disk limit per sandbox can be had here, SANDBOX_DISK only warns: ${quota_never#, } is neither ext4 nor XFS"
    elif [ -n "$quota_off" ] && [ -e "${P9M_INITRAMFS:-/etc/initramfs-tools}/scripts/local-premount/p9m-disk-quota" ]; then
      hint "project quotas are prepared on ${quota_off#, }, but not on yet" "restart the server; if you have: sudo dmesg | grep p9m-disk-quota says why they are not on"
    elif [ -n "$quota_off" ]; then
      hint "no project quotas on ${quota_off#, }: a hard disk limit per sandbox needs them, without them SANDBOX_DISK only warns" "as root, in this folder: enable-disk-quota.sh (in scripts/, or https://github.com/csakaszamok/p9m/releases/download/v0.29.17-preview/enable-disk-quota.sh), then restart the server"
    elif [ -n "$quota_on" ]; then
      ok "project quotas are on, for a hard disk limit per sandbox: ${quota_on#, }"
      quota_root=$(env_bare DOCKER_ROOT)
      if [ "$(readlink -f "${quota_root:-/var/lib/docker}")" != "$(readlink -f "$root")" ]; then
        warn "Docker keeps its data in $root, and Purgatorium sets the limits in ${quota_root:-/var/lib/docker}: no sandbox gets a hard disk limit" "in .env: DOCKER_ROOT=$root, then docker compose up -d"
      fi
      if [ -n "$quota_kernel" ] && has modinfo && ! modinfo -k "$quota_kernel" quota_v2 >/dev/null 2>&1; then
        warn "the kernel $quota_kernel, which starts next, has no quota module: the quotas go off at the next restart" "before you restart, run enable-disk-quota.sh again: it installs it"
      fi
    fi
  fi
fi

# Where sandboxes may write, and copies of their files, whatever the runtime: programs in a sandbox could get rights on
# the host through such a folder, unless it is mounted nosuid,nodev. Not on Docker Desktop: its VM has no other users
if ! { $docker_ok && [ "$(dk info --format '{{.OperatingSystem}}' 2>/dev/null)" = 'Docker Desktop' ]; }; then
  section "Folders sandboxes write to"
  IFS=, read -ra host_roots <<< "$(env_bare HOST_MOUNT_ROOTS)"
  # "options mount-point" of every mount, a space as \040 in the mount point
  points=$(awk '{print $6, $5}' "${P9M_MOUNTINFO:-/proc/self/mountinfo}" 2>/dev/null || true)
  own_dirs=()
  while IFS= read -r d; do own_dirs+=("$d"); done < <(own_folders)
  folders=(opt/sandboxes)
  $kata_wanted && folders+=(opt/archive)
  for d in "${folders[@]}" "${host_roots[@]}"; do
    d=${d#"${d%%[![:space:]]*}"}; d=${d%"${d##*[![:space:]]}"}
    [ -n "$d" ] || continue
    if [ ! -d "$d" ]; then
      case "$d" in opt/*) ;; *) warn "HOST_MOUNT_ROOTS $d is no folder here: not checked" "correct the entry in .env, or make the folder" ;; esac
      continue
    fi
    # Empty would take every mount as below it
    if ! abs=$(cd "$d" 2>/dev/null && pwd -P); then
      case "$d" in opt/*) warn "$d cannot be read: not checked" "run this script as root" ;; *) warn "HOST_MOUNT_ROOTS $d cannot be read: not checked" "run this script as root" ;; esac
      continue
    fi
    # No advice for an entry that is not taken: nosuid on / would stop sudo on the host
    case "$d" in
      opt/*) ;;
      *) taken=true
         for own in "${own_dirs[@]}"; do
           case "$own/" in "${abs%/}"/*) taken=false ;; esac
           case "$abs/" in "$own"/*) taken=false ;; esac
         done
         if [ "$abs" = / ] || ! $taken; then
           warn "HOST_MOUNT_ROOTS $d is not taken by Purgatorium (/, or a folder that is, holds or is in its own or Docker's): not checked" "name the folders themselves there, for example /srv/shared"
           continue
         fi ;;
    esac
    [ "$abs" != / ] || continue
    # The mounts below it, each with the options of the one on top
    declare -A below=()
    own_mount=false
    while read -r options at; do
      [ -n "$at" ] || continue
      at=$(unescaped "$at")
      [ "$at" != "$abs" ] || own_mount=true
      case "$at" in "$abs"/*) below["$at"]=$options ;; esac
    done <<< "$points"
    bare=()
    case "$d" in
      opt/*) ;;
      *) while IFS= read -r at; do
           [ -n "$at" ] || continue
           case ",${below[$at]}," in *,nosuid,*) case ",${below[$at]}," in *,nodev,*) continue ;; esac ;; esac
           bare+=("$at")
         done <<< "$([ ${#below[@]} = 0 ] || printf '%s\n' "${!below[@]}" | sort)" ;;
    esac
    if mount_hardened "$abs"; then [ ${#bare[@]} -gt 0 ] || ok "$abs is mounted nosuid,nodev"
    else
      space='\040'; at=${abs// /"$space"} # as fstab has it
      bind=bind; [ ${#below[@]} = 0 ] || bind=rbind # bind would leave the disks below out of the host's own view
      fix="a self-bind in /etc/fstab: $at $at none $bind,nosuid,nodev,nofail,x-systemd.before=docker.service 0 0"
      ! $own_mount || fix="add nosuid,nodev to its line in /etc/fstab, then: mount -o remount $(printf %q "$abs")"
      case "$d" in
        opt/*) warn "$abs is not mounted nosuid,nodev: sandboxes' files are kept there, and should have no rights on the host (no ordinary user reaches them as it is: sandbox directories are 0750, archive directories 0700)" "$fix" ;;
        *) warn "HOST_MOUNT_ROOTS $abs is not mounted nosuid,nodev: new ones of its folders are taken read-only only, those sandboxes have now stay writable" "for read-write, $fix" ;;
      esac
    fi
    for at in "${bare[@]}"; do
      warn "HOST_MOUNT_ROOTS $abs: $at, mounted below it, is not nosuid,nodev: a new read-write mount of a folder it is in is refused" "add nosuid,nodev to the disk's own line in /etc/fstab, then: mount -o remount $(printf %q "$at")"
    done
  done
fi

# The version the data in this folder is from, as services/versionStep.ts: data/executor/version.json, which 0.26 and
# later write; without it 0.25 is told by two folders it makes, or by its folder's mode and group
if [ -e data/registry-auth.crt ] || [ -e data/registry-notify.secret ]; then
  # This script's own release, from its install link (scripts/check-release-version.sh keeps it right)
  this=https://github.com/csakaszamok/p9m/releases/download/v0.29.17-preview/; this=${this%/}; this=${this##*/v}
  # Where p9m-executor has it, when it was made: an override file may mount another folder. Only if that is a folder here:
  # Docker Desktop and a remote Docker name one of their own
  ex=''
  $docker_ok && ex=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/app/data/executor"}}{{.Source}}{{end}}{{end}}' "$(docker ps -aq --filter label=com.docker.compose.service=p9m-executor 2>/dev/null | head -1)" 2>/dev/null)
  hidden=false
  if [ -z "$ex" ] || [ ! -e "$ex" ]; then
    # Not there at all is what a version before 0.24 leaves; not if a container has one, or a link leads somewhere
    [ -e data/executor ] || { [ -z "$ex" ] && [ ! -L data/executor ]; } || hidden=true
    ex=data/executor
  fi
  from='' full='' first='' way='install' rule='an upgrade goes one minor version at a time (https://csakaszamok.github.io/p9m/latest/upgrading/)'
  if $hidden || [ -e "$ex" ] && ! { [ -r "$ex" ] && [ -x "$ex" ]; } || { [ -e "$ex/version.json" ] && [ ! -r "$ex/version.json" ]; }; then
    warn "$ex cannot be read: not checked whether $this may follow the version this data is from" "run it as root: sudo bash check-host.sh"
  elif [ -e "$ex/version.json" ]; then
    full=$(sed -n 's/.*"version":"\([0-9]*\.[0-9]*\(\.[0-9]*\(-preview\)\{0,1\}\)\{0,1\}\)["+-].*/\1/p' "$ex/version.json")
    from=$(cut -d. -f1,2 <<< "$full")
  elif { [ -e "$ex/copies" ] && [ -e "$ex/exports" ]; } || [ "$(stat -Lc '%a %g' "$ex" 2>/dev/null)" = '750 10001' ]; then from=0.25
  else from=old first=0.25; [ -e "$ex/audit" ] || way='go through each minor version, up to'; fi
  if [[ "$from" =~ ^[0-9]+\.[0-9]+$ ]]; then
    IFS=. read -r f_major f_minor <<< "$from"; IFS=. read -r t_major t_minor _ <<< "$this"
    if [ "$f_major" = "$t_major" ]; then
      # An odd one is a preview, which may be passed over; up to 0.27 they were final versions as well
      next=$((f_minor + 1))
      if [ $((next % 2)) = 1 ] && { [ "$f_major" -gt 0 ] || [ "$next" -ge 29 ]; }; then next=$((next + 1)); fi
      [ "$t_minor" -le "$next" ] || first=$f_major.$next
    elif [ "$f_major" -lt "$t_major" ]; then [ "$t_major.$t_minor" = "$((f_major + 1)).0" ] || first=$((f_major + 1)).0; fi
  fi
  if [ -n "$full" ] && ! version_ge "$this" "$full"; then
    section "Upgrade"
    fail "data/ is from Purgatorium $full: $this does not start with it, there is no way back to an older version (https://csakaszamok.github.io/p9m/latest/upgrading/)" "install $full or a newer one"
  elif [ -n "$first" ]; then
    section "Upgrade"
    [ "$from" = old ] && from='a Purgatorium before 0.25.0' || from="Purgatorium $from"
    fail "data/ is from $from: $this does not start with it, $rule" "$way the newest $first first (https://github.com/csakaszamok/p9m/releases?q=$first), let it start, then go on to the next"
  fi
fi

section "Egress firewall"
egress_net="$(env_get EGRESS_NET)"; egress_net=${egress_net:-10.214}
egress_range="$egress_net.0.0/16"
# A docker-compose.yml from before it: no egress-net, so no sandbox gets a gateway (Purgatorium says so in its log)
if [ -f docker-compose.yml ]; then
  if grep -q 'egress-net' docker-compose.yml; then ok "docker-compose.yml has egress-net (the sandboxes' gateways)"
  else warn "docker-compose.yml has no egress-net: the egress firewall is off, every sandbox reaches every address" "download the docker-compose.yml of this release, then docker compose up -d"; fi
fi
if has ip; then
  # egress-net's range must not be one the host already reaches some other way (a VPN, a LAN): its own route is fine
  # Its own route goes through its bridge: named by the network's option when it has one, else br-<the id's first 12>
  own=""
  if $docker_ok; then
    own=$(docker network inspect egress-net -f '{{.Id}} {{index .Options "com.docker.network.bridge.name"}}' 2>/dev/null \
      | awk '{ print ($2 != "" && $2 !~ /^</) ? $2 : "br-" substr($1, 1, 12) }')
  fi
  clash=$(ip -4 route show 2>/dev/null | awk -v own="${own:-none}" '
    { r = $1; if (r ~ /^(blackhole|unreachable|prohibit|throw|local|broadcast|multicast)$/) r = $2
      if (r == "default") next
      for (i = 1; i < NF; i++) if ($i == "dev" && $(i + 1) == own) next
      print r }' | while read -r r; do cidr_overlap "$r" "$egress_range" && echo "$r"; done | paste -sd' ' -)
  if [ -n "$clash" ]; then
    warn "egress-net's range $egress_range overlaps a route of this host ($clash): the sandboxes' gateways could not reach Purgatorium, or the host could not reach that network" "set EGRESS_NET in .env to a free 10.x before Purgatorium first starts with the egress firewall (changing it later is not supported: every gateway's address is fixed in its sandbox's compose file), then docker compose up -d"
  else ok "egress-net's range $egress_range is free on this host"; fi
fi
if [ -f .env ]; then
  # The host's own addresses: only an admin lets a sandbox reach them. Purgatorium cannot list them from its container
  host_list=$(host_addresses | paste -sd, -)
  set_list=$(env_get HOST_ADDRESSES)
  domain_ip=""
  host_domain=$(env_get HOST_DOMAIN)
  if [ -n "$host_domain" ] && [ "$host_domain" != lvh.me ]; then
    for n in "$host_domain" "p9m.$host_domain"; do
      domain_ip=$(getent ahostsv4 "$n" 2>/dev/null | awk '{print $1; exit}'); [ -n "$domain_ip" ] && break
    done
  fi
  if [ -z "$set_list" ]; then
    if [ -n "$domain_ip" ] && { covered "$domain_ip" "$host_list" || [[ " $(hostname -I 2>/dev/null) " == *" $domain_ip "* ]]; }; then
      warn "HOST_ADDRESSES is not set, and $host_domain resolves to $domain_ip, an address of this host: an owner can let a sandbox reach the host there" "bash setup.sh fills HOST_ADDRESSES in from the interfaces (or set it in .env), then docker compose up -d"
    else
      warn "HOST_ADDRESSES is not set in .env: the host's own addresses are not kept for the admin${host_list:+ (this host has: $host_list)}" "bash setup.sh fills it in from the interfaces (or set it in .env), then docker compose up -d"
    fi
  else
    missing=""
    for a in $(tr , ' ' <<< "$host_list"); do covered "$a" "$set_list" || missing="$missing $a"; done
    gone=""
    IFS=, read -ra set_entries <<< "$set_list"
    for e in "${set_entries[@]}"; do
      e=$(tr -d ' ' <<< "$e")
      # A bare address the host no longer has (a range is left alone: it may be the admin's own choice)
      [[ -n "$e" && "$e" != */* ]] && ! covered "$e" "$host_list" && gone="$gone $e"
    done
    if [ -n "$missing" ] || [ -n "$gone" ]; then
      warn "HOST_ADDRESSES differs from this host's addresses:${missing:+ not in it:$missing;}${gone:+ no longer here:$gone}" "set HOST_ADDRESSES=$host_list in .env (or empty it and run bash setup.sh), then docker compose up -d"
    else ok "HOST_ADDRESSES covers this host's addresses ($set_list)"; fi
  fi
fi
# A new network namespace (a gateway's, at each start) copies the host's IPv4 forwarding until Docker writes its
# ip_forward=0, a few milliseconds without the gateway's rules (docs/security.md); 2 starts it from the kernel's defaults
if [ -r /proc/sys/net/core/devconf_inherit_init_net ]; then
  inherit=$(cat /proc/sys/net/core/devconf_inherit_init_net)
  if [ "$inherit" = 2 ]; then ok "new network namespaces start with forwarding off (net.core.devconf_inherit_init_net=2)"
  elif [ "$(cat /proc/sys/net/ipv4/ip_forward 2>/dev/null)" = 1 ]; then
    hint "net.core.devconf_inherit_init_net=$inherit: a gateway forwards for a few milliseconds at its start, before its rules (docs/security.md)" "optional: sysctl -w net.core.devconf_inherit_init_net=2 (and in /etc/sysctl.d/ to keep it); check afterwards that sandboxes with an inner Docker still reach the internet"
  fi
fi
# These versions put a container's interfaces in before they write its settings, so frps and socat keep the host's
# reverse path filtering there, and know no setting for one interface (services/egress/compose.ts); 2 is loose
if [[ "${engine:-}" =~ ^v?26\.(0\.[1-9]|1\.) ]] && [ "$(cat /proc/sys/net/ipv4/conf/default/rp_filter 2>/dev/null)" = 2 ] && [ "${inherit:-}" != 2 ]; then
  warn "Docker Engine $engine with net.ipv4.conf.default.rp_filter=2: root in a sandbox can have packets sent around its egress gateway (docs/security.md)" "update Docker Engine to 27.0 or newer"
fi
# With ipv6.disable=1 the kernel has none of IPv6's settings, and a container that asks for one is not made
if [ -d /proc/sys/net/ipv4 ] && ! [ -d /proc/sys/net/ipv6 ]; then
  warn "this kernel has IPv6 switched off as a whole (ipv6.disable=1, or its module is not loaded): sandboxes behind a gateway, and qemu ones, cannot start" "take it out of the kernel's command line (on WSL: kernelCommandLine in .wslconfig), and set the sysctl net.ipv6.conf.all.disable_ipv6=1 instead; or load the module: modprobe ipv6"
fi
if $docker_ok; then
  # The sandboxes' own networks are internal macvlan networks without a parent: one made and removed, on a /28
  # that no route of the host and no Docker network has (nothing in 192.168). Docker adds a dummy link to the host for
  # it while it exists (a moment here), and removes it with the network
  macvlan_test="p9m-check-macvlan-$$-$RANDOM"
  trap 'docker network rm "$macvlan_test" >/dev/null 2>&1 || true' EXIT
  taken=$( { has ip && ip -4 route show 2>/dev/null | awk '$1 != "default" {print $1}'
    docker network inspect $(docker network ls -q) -f '{{range .IPAM.Config}}{{println .Subnet}}{{end}}' 2>/dev/null; } | grep -E '^[0-9.]+(/[0-9]+)?$')
  test_range=""
  for i in $(seq 240 255); do
    candidate="10.215.$i.0/28" clash=false
    while read -r t; do [ -n "$t" ] && cidr_overlap "$t" "$candidate" && { clash=true; break; }; done <<< "$taken"
    $clash || { test_range=$candidate; break; }
  done
  if [ -z "$test_range" ]; then
    warn "no free /28 in 10.215.240.0/20 to try a macvlan network on: not checked"
  elif out=$(dk network create -d macvlan --internal --subnet "$test_range" "$macvlan_test" 2>&1); then
    docker network rm "$macvlan_test" >/dev/null 2>&1
    ok "a sandbox's network can be made (an internal macvlan network, tried on $test_range and removed)"
  else
    warn "a test macvlan network could not be made ($(echo "$out" | tail -1)): sandboxes behind a gateway cannot start" "on Docker Desktop, update it; on a Linux server load the kernel modules Docker needs for it (modprobe -a macvlan dummy; not found: install the kernel's extra modules, or restart the server if its kernel was updated)"
  fi
fi

section "How many sandboxes"
# The per-sandbox limits of .env, if there is one already, else the defaults
per_cpus=$(env_get SANDBOX_CPUS) per_mem=$(env_get SANDBOX_MEMORY) per_disk=$(env_get SANDBOX_DISK)
host_mb=$(awk '/MemTotal/ {print int($2 / 1024)}' /proc/meminfo 2>/dev/null)
if [ -z "$host_mb" ]; then
  warn "could not read the memory size: no suggested SANDBOX_MAX_TOTAL"
else
  read -r max ideal by < <(suggest "$cpus" "$host_mb" "${free_gb:-}" "${per_cpus:-2}" "$(size_mb "${per_mem:-4g}")" "$(size_mb "${per_disk:-20g}")" "$([ "$(env_get DEFAULT_RUNTIME)" = kata ] && echo 200 || echo 0)")
  if [ "$by" = disk ]; then why="as many as the disk holds at ${per_disk:-20g} each, asleep ones too"
  else why="$ideal can use their full ${per_cpus:-2} CPUs and ${per_mem:-4g} at once ($by first), twice that since most idle or sleep"; fi
  set_max=$(env_get SANDBOX_MAX_TOTAL)
  if [ -n "$set_max" ] && [ "$set_max" != 0 ] && [ "$set_max" -gt $((max * 3 / 2)) ]; then
    warn "SANDBOX_MAX_TOTAL=$set_max in .env; $max suggested for this host: $why" "more running at once than the host can serve when they all work: lower it"
  else
    ok "SANDBOX_MAX_TOTAL=$max suggested: $why${set_max:+ (.env: $set_max)}"
  fi
fi
# Every running sandbox takes two addresses on traefik-net (its frps and socat), besides p9m, p9m-gateway, Traefik, the
# registry and its two caches: on a subnet of the address pools' size (/28: 13 addresses) only a few sandboxes can run at once
if $docker_ok; then
  net=$(docker network inspect traefik-net -f '{{range .IPAM.Config}}{{.Subnet}}{{end}}' 2>/dev/null)
  if [ -n "$net" ]; then bits=${net#*/} where="traefik-net ($net)"
  else bits=$(echo "${pools:-}" | awk 'NR == 1 {print $2}') where="traefik-net (a /${bits:-?} of the address pools, once created)"; fi
  if [ -n "$bits" ]; then
    fits=$(( ((1 << (32 - bits)) - 3 - 6) / 2 ))
    want=${set_max:-${max:-0}}; [ "$want" = 0 ] && want=${max:-0}
    if [ "$fits" -lt "$want" ]; then
      fail "$where has room for $fits running sandboxes, SANDBOX_MAX_TOTAL is $want" \
           'give traefik-net its own subnet in docker-compose.override.yml (see "traefik-net" in https://csakaszamok.github.io/p9m/latest/install/)'
    else
      ok "$where has room for $fits running sandboxes"
    fi
  fi
fi

section "Ports"
http_port=80; https_port=443; api_port=8081
for name in HTTP_PORT HTTPS_PORT P9M_API_PORT; do
  value=$(env_bare "$name"); [ -n "$value" ] || continue
  case "$name" in HTTP_PORT) usual=80 ;; HTTPS_PORT) usual=443 ;; *) usual=8081 ;; esac
  # Digits only: they go into docker's filter, a sed script and a pattern below
  if ! [[ $value =~ ^[0-9]{1,5}$ ]] || ((10#$value < 1 || 10#$value > 65535)); then
    fail "$name in .env is not a port: $value" "a number from 1 to 65535, or empty for $usual"
    continue
  fi
  value=$((10#$value))
  case "$name" in HTTP_PORT) http_port=$value ;; HTTPS_PORT) https_port=$value ;; *) api_port=$value ;; esac
done
for port in "$http_port" "$https_port" "$api_port"; do
  if has ss; then busy=$(ss -ltnH "sport = :$port" 2>/dev/null | head -1); else busy=""; fi
  if [ -z "$busy" ]; then ok "port $port is free"; continue; fi
  # Already used by Purgatorium's own stack (a re-run after `docker compose up`) is fine
  owner=""
  if $docker_ok; then
    owner=$(docker ps --filter "publish=$port" --format '{{.Label "com.docker.compose.project"}}' | head -1)
  fi
  if [ -n "$owner" ] && [ -n "$(docker ps -q --filter "label=com.docker.compose.project=$owner" --filter label=com.docker.compose.service=p9m)" ]; then
    ok "port $port is used by Purgatorium (compose project $owner)"
  else
    fail "port $port is in use" "Purgatorium's Traefik needs $http_port and $https_port, its API $api_port: $(echo "$busy" | grep -o 'users:.*' || echo 'see: ss -ltnp')"
  fi
done

section "Internet"
if ! has curl; then
  warn "curl is not installed: registry access not checked"
else
  # A registry answers 401 to an anonymous /v2/: reachable
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 https://registry-1.docker.io/v2/)
  if [ "$code" = 401 ] || [ "$code" = 200 ]; then ok "Docker Hub is reachable (sandbox, Traefik and Sablier images)"
  else fail "Docker Hub is not reachable (HTTP $code)" "the sandbox images come from there; check the proxy / firewall, or set a registry mirror"; fi
  code=$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 https://ghcr.io/v2/)
  if [ "$code" = 401 ] || [ "$code" = 200 ]; then ok "ghcr.io is reachable (the Purgatorium image)"
  else warn "ghcr.io is not reachable (HTTP $code)" "build the image here instead: docker compose up -d --build"; fi
fi

if [ -n "$DOMAIN" ]; then
  section "Domain: $DOMAIN"
  my_ips=" $(hostname -I 2>/dev/null) "
  resolve() { getent ahostsv4 "$1" 2>/dev/null | awk '{print $1; exit}'; }
  check_name() { # NAME WHAT FAIL|WARN
    local ip
    ip=$(resolve "$1")
    if [ -z "$ip" ]; then
      "$3" "$1 does not resolve" "add a DNS record: *.$DOMAIN (and $DOMAIN) → this machine's address${my_ips:+ (one of:$my_ips)}"
    elif [[ "$my_ips" != *" $ip "* ]] && [[ "$ip" != 127.* ]]; then
      "$3" "$1 → $ip, not this machine (its addresses:$my_ips)" "fine if a proxy or NAT in front forwards to it; otherwise fix the DNS record"
    else
      ok "$1 → $ip ($2)"
    fi
  }
  # The UI's own name (UI_HOST in .env, e.g. console.example.com), else p9m.<domain>
  ui_host=$(env_get UI_HOST)
  check_name "${ui_host:-p9m.$DOMAIN}" "the UI" fail
  # The users' own address (USER_HOST), sbx.<domain> unless off
  user_host=$(env_get USER_HOST)
  user_host=${user_host:-sbx.$DOMAIN}
  [ "${user_host,,}" != off ] && [ "${user_host,,}" != "${ui_host:-p9m.$DOMAIN}" ] && check_name "$user_host" "the users' address" fail
  # A made-up name: only a wildcard record resolves it (every sandbox app has its own name)
  check_name "check-$RANDOM-web.$DOMAIN" "wildcard record for sandbox apps" warn

  if [ -f certs/tls.crt ] || [ -f certs/tls.key ]; then
    section "Certificate (certs/)"
    if ! has openssl; then
      warn "openssl is not installed: certificate not checked"
    elif [ ! -f certs/tls.crt ] || [ ! -f certs/tls.key ]; then
      fail "only one of certs/tls.crt and certs/tls.key is there" "both are needed (PEM)"
    elif ! openssl x509 -in certs/tls.crt -noout 2>/dev/null; then
      fail "certs/tls.crt is not a PEM certificate"
    else
      if [ "$(openssl x509 -in certs/tls.crt -noout -pubkey 2>/dev/null)" != "$(openssl pkey -in certs/tls.key -pubout 2>/dev/null)" ]; then
        fail "certs/tls.key does not belong to certs/tls.crt" "or the key is encrypted: it must be unencrypted PEM"
      else
        ok "the key matches the certificate"
      fi
      end=$(openssl x509 -in certs/tls.crt -noout -enddate | cut -d= -f2)
      if ! openssl x509 -in certs/tls.crt -noout -checkend 0 >/dev/null; then fail "the certificate expired ($end)"
      elif ! openssl x509 -in certs/tls.crt -noout -checkend $((30 * 86400)) >/dev/null; then warn "the certificate expires within 30 days ($end)"
      else ok "valid until $end"; fi
      if openssl x509 -in certs/tls.crt -noout -ext subjectAltName 2>/dev/null | grep -qF "DNS:*.$DOMAIN"; then
        ok "covers *.$DOMAIN"
      else
        warn "does not cover *.$DOMAIN" "sandbox addresses (and p9m.$DOMAIN) would get a certificate warning"
      fi
    fi
  fi
else
  section "Domain"
  warn "no domain given: DNS not checked" "run again with the domain you plan to use: ./check-host.sh dev.example.com"
fi

if [ -f .env ]; then
  section "Backups"
  backup_repo=$(env_get BACKUP_REPOSITORY)
  if [ -z "$backup_repo" ]; then
    warn "backups are off: no sandbox is backed up (BACKUP_REPOSITORY is empty)" "BACKUP_REPOSITORY and BACKUP_PASSWORD in .env, the storage's keys in backup/storage.env, then docker compose up -d (see the Backups page of the docs)"
  elif [ -z "$(env_get BACKUP_PASSWORD)" ]; then
    warn "backups are off: BACKUP_REPOSITORY is set but BACKUP_PASSWORD is not" "set BACKUP_PASSWORD in .env, and keep a copy somewhere other than this server"
  else
    ok "backups are set up (BACKUP_REPOSITORY)"
    case "$backup_repo" in
      /*|local:*) warn "the backups go to a folder on this host: they are lost with it" "unless it is another machine's disk mounted here, use storage off the server (s3:, sftp:)" ;;
      s3:*) [ -f backup/storage.env ] || warn "no backup/storage.env: restic has no credentials for the S3 storage" "AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY in backup/storage.env" ;;
    esac
    printf '      Keep BACKUP_PASSWORD somewhere other than this server too: without it the backups are unreadable.\n'
  fi
fi

section "Security"
if [ -f .env ]; then
  # The settings of this folder's .env (a server already set up)
  # Where it really listens (Purgatorium running), else what .env asks for: a docker-compose.yml from before 0.14.0
  # opens it to every network with P9M_API_BIND empty
  api_bind=""
  if $docker_ok; then
    api_bind=$(docker ps --filter "publish=$api_port" --filter label=com.docker.compose.service=p9m --format '{{.Ports}}' | tr ',' '\n' \
      | sed -n 's/^ *\(.*\):'"$api_port"'->.*/\1/p' | sort -u | tr '\n' ' ')
  fi
  if [ -n "$api_bind" ]; then
    api_open=false
    for a in $api_bind; do case "$a" in 127.0.0.1|::1|"[::1]") ;; *) api_open=true ;; esac; done
  else
    case "$(env_get P9M_API_BIND)" in ""|127.0.0.1|localhost|::1) api_open=false ;; *) api_open=true ;; esac
  fi
  if $api_open; then insecure "the API port $api_port is open to every network, as plain HTTP: tokens and passwords cross it unencrypted" "P9M_API_BIND=127.0.0.1 (or empty, with the docker-compose.yml of 0.14.0 or later) in .env, then docker compose up -d"
  else ok "the API port $api_port listens on this machine only (P9M_API_BIND)"; fi
  # A docker-compose.yml from before the Docker filter: Traefik (on the internet), Sablier or Purgatorium hold the socket itself
  if $docker_ok; then
    direct=false
    for svc in traefik sablier p9m; do
      for id in $(docker ps -q --filter "label=com.docker.compose.service=$svc" 2>/dev/null); do
        if docker inspect --format '{{range .Mounts}}{{println .Source}}{{end}}' "$id" 2>/dev/null \
          | grep -qxE '/var/run/docker\.sock|/run/docker\.sock|/run/host-services/docker\.proxy\.sock'; then
          direct=true
          case "$svc" in traefik) who=Traefik ;; sablier) who=Sablier ;; *) who=Purgatorium ;; esac
          insecure "$who mounts the Docker socket: a break-in into it gives the host" "download the docker-compose.yml of this release, then docker compose up -d"
        fi
      done
    done
    if ! $direct && [ -n "$(docker ps -q --filter label=com.docker.compose.service=docker-filter 2>/dev/null)" ]; then
      ok "Traefik, Sablier and Purgatorium reach Docker through docker-filter, not the socket"
    fi
    # 0.24.0: the executor is a container of its own; the web service holds no Docker access. Not only of what runs: with
    # an older file nothing of this release starts, and the containers are only made
    if [ -n "$(docker ps -aq --filter label=com.docker.compose.service=p9m 2>/dev/null)" ]; then
      if [ -z "$(docker ps -aq --filter label=com.docker.compose.service=p9m-executor 2>/dev/null)" ]; then
        insecure "docker-compose.yml without p9m-executor: the web service holds Docker access, and Purgatorium 0.25.0 or later does not start with it" "download this release's docker-compose.yml, then docker compose up -d"
      else
        ok "the web service holds no Docker socket; only p9m-executor reaches docker-filter"
      fi
      # 0.26.0: so is the login service, with the secrets that make a sign-in. Asked of the web's container, which the
      # file made: one of p9m-login may be left over from another file
      if ! docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' $(docker ps -aq --filter label=com.docker.compose.service=p9m 2>/dev/null) 2>/dev/null | grep -c '^P9M_LOGIN_SOCKET=.' >/dev/null; then
        insecure "docker-compose.yml without p9m-login: the web service holds the sign-in secrets, and Purgatorium 0.26.0 or later does not start with it" "download this release's docker-compose.yml, then docker compose up -d"
      else
        ok "the web service holds no sign-in secret; only p9m-login has them"
        # Of the same release: what reads the sandboxes' own Docker
        if ! docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' $(docker ps -aq --filter label=com.docker.compose.service=p9m 2>/dev/null) 2>/dev/null | grep -c '^P9M_INNER_CARRY=.' >/dev/null; then
          insecure "docker-compose.yml without p9m-inner: what a sandbox's Docker says is to be read apart from everything else, and Purgatorium 0.26.0 or later does not start without it" "download this release's docker-compose.yml, then docker compose up -d"
        else
          ok "what the sandboxes' Docker says is read by p9m-inner, which has no rights on the host"
        fi
      fi
    fi
    case "$(env_get DOCKER_RULES)" in
      report) insecure "DOCKER_RULES=report: docker-filter refuses nothing Purgatorium asks Docker (it only logs it)" "DOCKER_RULES=enforce (or remove the line) in .env, then docker compose up -d" ;;
      off) insecure "DOCKER_RULES=off: docker-filter checks nothing Purgatorium asks Docker" "DOCKER_RULES=enforce (or remove the line) in .env, then docker compose up -d" ;;
    esac
  fi
  # Whatever docker-compose.yml is here: best known before the upgrade
  web_user=$(env_bare WEB_USER)
  case "$web_user" in
    ""|10001:10001) ;;
    *) fail "WEB_USER=$web_user: Purgatorium 0.26.0 or later does not start with it, its web service always runs without root" "remove the WEB_USER line from .env, then docker compose up -d" ;;
  esac
  # A runtime file for a release before 0.26 (services/runtimeLoader.ts), in the folder the docs give and any other that a
  # compose file here mounts in its place. Comments do not count
  while read -r dir; do
    for f in "$dir"/*.yaml; do
      old=$(grep -v '^[[:space:]]*#' "$f" 2>/dev/null | grep -oE '[$][{](sandbox_dir|host_users_dir)[}]' | head -1)
      [ -n "$old" ] || continue
      case "${f##*/}" in
        sysbox.yaml|sysbox-vm.yaml|kata.yaml|qemu.yaml) how="take this release's file from its image: docs/runtimes-templates.md, Adding a runtime" ;;
        *) how="change its mounts for the upgrade: docs/upgrading.md, A runtime of your own" ;;
      esac
      warn "$f has $old, from before 0.26: Purgatorium 0.26.0 or later makes no new sandbox with this runtime (those there run on)" "$how"
    done
  done < <({ echo runtimes; sed -n 's|^[^#]*[^A-Za-z0-9_./~-]\([A-Za-z0-9_./~-]*\):/app/runtimes.*|\1|p' docker-compose*.yml 2>/dev/null; } | sed 's|^[.]/||; s|/$||' | sort -u)
  # HOST_MOUNT_ROOTS as 0.26 takes it: no / and nothing that is, holds or is in Purgatorium's or Docker's own folders, since
  # a link put into such a folder could lead to them (services/dockerFilter/ownFolders.ts). P9M_MOUNTINFO: for the tests
  disk_points=$(unescaped "$(awk '{print $5}' "${P9M_MOUNTINFO:-/proc/self/mountinfo}" 2>/dev/null || true)") # a space is \040 there
  disks_below() { # disks_below FOLDER: what is mounted below it, one a line
    local at
    while IFS= read -r at; do
      case "$at" in "$1"/*) printf '%s\n' "$at" ;; esac
    done <<< "$disk_points"
  }
  own_dirs=()
  while IFS= read -r d; do own_dirs+=("$d"); done < <(own_folders)
  mounted_folders() { # mounted_folders COMPOSE_FILE: the host folders its sandbox mounts, one a line. YAML doubles an apostrophe
    grep '^ *p9m\.mounts:' "$1" 2>/dev/null | sed "s/''/'/g" | grep -o '"host":"[^"]*"' | sed 's/^"host":"//; s/"$//' || true
  }
  IFS=, read -ra named_roots <<< "$(env_bare HOST_MOUNT_ROOTS)"
  mount_roots=(); wide_roots=()
  for r in "${named_roots[@]}"; do
    r=${r#"${r%%[![:space:]]*}"}; r=${r%"${r##*[![:space:]]}"}
    [ -n "$r" ] || continue
    r=${r%/}
    if [ -z "$r" ]; then
      warn "HOST_MOUNT_ROOTS has / (the whole host): Purgatorium 0.26.0 or later does not take it" "name the folders themselves there, for example /srv/shared"
      continue
    fi
    mount_roots+=("$r"); hit=''
    for own in "${own_dirs[@]}"; do
      case "$own/" in "$r"/*) hit="holds $own" ;; esac
      case "$r/" in "$own"/*) hit="is in $own" ;; esac
      [ -z "$hit" ] || break
    done
    [ -z "$hit" ] || wide_roots+=("$r|$hit")
  done
  for w in "${wide_roots[@]}"; do
    r=${w%%|*}; those=''
    for f in opt/sandboxes/*/*/docker-compose.yml; do
      while IFS= read -r folder; do
        case "$folder/" in "$r"/*) ;; *) continue ;; esac
        for other in "${mount_roots[@]}"; do
          # A narrower one that is taken has it already
          case " ${wide_roots[*]}" in *" $other|"*) continue ;; esac
          case "$folder/" in "$other"/*) continue 2 ;; esac
        done
        those="$those${those:+, }$folder"
      done < <(mounted_folders "$f")
    done
    warn "HOST_MOUNT_ROOTS $r ${w#*|}, with Purgatorium's or Docker's own files: Purgatorium 0.26.0 or later does not take it" "name the folders themselves there, for example ${those:-/srv/shared}"
  done
  # Containers and backups see no disk that is mounted in opt/sandboxes (services/diskInFolder.ts)
  if [ -d opt/sandboxes ]; then
    while IFS= read -r at; do
      case "$at" in ''|*/system/*) continue ;; esac
      warn "a disk is mounted at $at: Purgatorium 0.26.0 or later makes and backs up no sandbox whose folder has to do with it" "mount the disk at opt/sandboxes itself, or put its files into the folder"
    done < <(disks_below "$(cd opt/sandboxes && pwd -P)")
  fi
  # A host folder behind a link that leads out of its folder in HOST_MOUNT_ROOTS: Docker followed it until 0.26, which
  # mounts it by its way below that folder. Docker takes no absolute link there either, wherever it leads
  unseen=false
  for d in opt/sandboxes/*/ opt/sandboxes/*/*/; do if [ -d "$d" ] && { [ ! -x "$d" ] || [ ! -r "$d" ]; }; then unseen=true; fi; done
  for f in opt/sandboxes/*/*/docker-compose.yml; do
    name=${f%/docker-compose.yml}; name=${name##*/}
    while IFS= read -r folder; do
      root=''
      # Of those that are taken the widest one: a folder of the list inside another one there is mounted from that
      for r in "${mount_roots[@]}"; do
        case " ${wide_roots[*]}" in *" $r|"*) continue ;; esac
        case "$folder/" in "$r"/*) if [ -z "$root" ] || [ "${#r}" -lt "${#root}" ]; then root=$r; fi ;; esac
      done
      [ -n "$root" ] || continue
      todo=${folder#"$root"}; todo=${todo#/}; at=''; links=0; leaves=false
      while [ -n "$todo" ]; do
        part=${todo%%/*}
        case "$todo" in */*) todo=${todo#*/} ;; *) todo='' ;; esac
        case "$part" in
          ''|.) continue ;;
          ..) if [ -z "$at" ]; then leaves=true; break; fi; at=${at%/*}; continue ;;
        esac
        if [ -d "$root$at" ] && [ ! -x "$root$at" ]; then unseen=true; break; fi
        if [ ! -L "$root$at/$part" ]; then at="$at/$part"; continue; fi
        to=$(readlink "$root$at/$part"); links=$((links + 1))
        case "$to" in /*) leaves=true; break ;; esac
        if [ "$links" -gt 40 ]; then leaves=true; break; fi
        todo="$to${todo:+/$todo}"
      done
      if $leaves; then warn "$name mounts the host folder $folder, which is behind a link that is an absolute path or leads out of $root: Purgatorium 0.26.0 or later refuses that" "unmount it on the sandbox's Resources tab and mount the folder the link leads to, at or under a folder of HOST_MOUNT_ROOTS"; fi
      # Below a root Docker mounts the folder alone, without the disks in it; a root itself whole
      if ! $leaves && [ "$folder" != "$root" ]; then
        real=$(readlink -f "$folder" 2>/dev/null || true)
        disks=$(disks_below "${real:-$folder}" | sort -u | paste -sd ' ' -)
        [ -z "$disks" ] || warn "$name mounts the host folder $folder, and a disk is mounted below it ($disks): Purgatorium 0.26.0 or later refuses that, since the sandbox would not see the disk" "name $folder in HOST_MOUNT_ROOTS instead of $root, and the other folders of $root one by one: it is then mounted whole"
      fi
    done < <(mounted_folders "$f")
  done
  if $unseen; then warn "some folders cannot be looked into: a sandbox's host folder behind a link, or with a disk below it, may be missing from this list" "run this script as root"; fi
  # As services/otherPrefix.ts: by the name given at the create, else (or where only root may look) by the folder's
  prefix=$(env_bare SANDBOX_PREFIX); prefix=${prefix:-p9m}
  if [[ "$prefix" =~ ^[a-z0-9][a-z0-9_-]*$ ]]; then
    others=''
    gateway_of() { grep -A1 '^ *egress-net:' "${1}docker-compose.yml" 2>/dev/null | sed -n 's/^ *ipv4_address: *\([0-9.]*\).*/\1/p' | head -1; }
    backups_of() { sed -n 's/.*"backupId": *"\([^"]*\)".*/\1/p' "${1}backup.json" 2>/dev/null | head -1; }
    for d in opt/sandboxes/*/*/; do
      name=${d%/}; name=${name##*/}; given=''
      [[ "$name" =~ ^[a-z0-9][a-z0-9_-]{0,70}$ ]] || continue
      if [ -x "$d" ]; then
        [ -e "${d}docker-compose.yml" ] || continue
        [ ! -r "${d}instance-name" ] || read -r given < "${d}instance-name" || true
      fi
      # As services/executor/copiedFolders.ts: with the original's given name, and its gateway address or its backups
      if [ -n "$given" ] && [ "$name" != "$prefix-$given" ]; then
        for of in opt/sandboxes/*/"$prefix-$given"/; do
          ip=$(gateway_of "$d"); id=$(backups_of "$d"); stops=''
          if [ -n "$ip" ] && [ "$ip" = "$(gateway_of "$of")" ]; then stops="all outgoing traffic of $prefix-$given is refused, and "
          elif [ -z "$id" ] || [ "$id" != "$(backups_of "$of")" ]; then continue; fi
          warn "${d%/} is a copy of ${of%/}, made by hand: as long as it is there, ${stops}the short app names of $prefix-$given do not work" "move ${d%/} out of opt/sandboxes"
        done
      fi
      # A name that does not end in the given one is a folder copied by hand, of no other prefix
      if [ -n "$given" ]; then case "$name" in "$prefix-$given") ;; *"-$given") others="$others $name" ;; esac
      else case "$name" in "$prefix"-*) ;; *) others="$others $name" ;; esac; fi
    done
    [ -z "$others" ] || fail "SANDBOX_PREFIX is $prefix, but these sandboxes were made with another one:$others: Purgatorium 0.26.0 or later does not start with them" "in .env set SANDBOX_PREFIX to what their names begin with (no such line for p9m-...), then docker compose up -d; a folder copied by hand is no sandbox: move it out of opt/sandboxes; with sandboxes of two prefixes, delete those of one before you upgrade"
  else fail "SANDBOX_PREFIX=$prefix cannot begin a sandbox's name: Purgatorium 0.26.0 or later does not start with it" "lower-case letters, digits, _ and - only, a letter or digit first; remove the line from .env if the sandboxes' names begin with p9m-"
  fi
  web_name=$(getent passwd 10001 2>/dev/null | cut -d: -f1 || true)
  [ -z "$web_name" ] || warn "user 10001 on this host is $web_name: it can read and change the web service's files in data/ (its keys)" "give $web_name another id (usermod -u), then docker compose up -d"
  login_name=$(getent passwd 10002 2>/dev/null | cut -d: -f1 || true)
  [ -z "$login_name" ] || warn "user 10002 on this host is $login_name: it can read and change the login service's files in data/login (the access tokens' list, the users' SSH keys)" "give $login_name another id (usermod -u), then docker compose up -d"
  inner_name=$(getent passwd 10003 2>/dev/null | cut -d: -f1 || true)
  [ -z "$inner_name" ] || warn "user 10003 on this host is $inner_name: the service that holds the sandboxes' Docker keys while it uses them (p9m-inner) runs with the same id" "give $inner_name another id (usermod -u), then docker compose up -d"
  invite_name=$(getent passwd 10006 2>/dev/null | cut -d: -f1 || true)
  [ -z "$invite_name" ] || warn "user 10006 on this host is $invite_name: the page of the invitation links (p9m-invite), which strangers reach, runs with the same id" "give $invite_name another id (usermod -u), then docker compose up -d"
  gateway_name=$(getent passwd 10007 2>/dev/null | cut -d: -f1 || true)
  [ -z "$gateway_name" ] || warn "user 10007 on this host is $gateway_name: the gateway of the sandboxes' TCP and SSH addresses (p9m-gateway), which strangers reach, runs with the same id" "give $gateway_name another id (usermod -u), then docker compose up -d"
  keys_name=$(getent passwd 10008 2>/dev/null | cut -d: -f1 || true)
  [ -z "$keys_name" ] || warn "user 10008 on this host is $keys_name: the service that holds the tokens given for the sandboxes (p9m-keys) runs with the same id" "give $keys_name another id (usermod -u), then docker compose up -d"
  # The sandboxes' folders are open to this group, for the web service: nobody on the host should be in it
  members=$( { getent group 10001 | cut -d: -f1,4 | grep -v ':$'; getent passwd | awk -F: '$4 == 10001 { print $1 }'; } 2>/dev/null | tr '\n' ' ' || true)
  [ -z "$members" ] || warn "group 10001 has users on this host ($members): they can read what the web service reads in the sandboxes' folders (settings, owners, who may open what)" "give that group another id (groupmod -g), or take its users out"
  case "$(env_get ADMIN_LOGIN | tr 'A-Z' 'a-z' | tr -d ' ')" in
    on|true|1|yes) insecure "ADMIN_LOGIN is on: the admin can sign in with a password" "it is for emergencies: ADMIN_LOGIN=off once you are done, then docker compose up -d" ;;
    *) ok "the admin's password sign-in is off (ADMIN_LOGIN)" ;;
  esac
  weak=""
  case "$(env_get ADMIN_TOKEN)" in ""|abc123|change-me-to-a-strong-secret) weak="$weak ADMIN_TOKEN" ;; esac
  case "$(env_get SESSION_SECRET)" in ""|change-me-to-a-long-random-string) weak="$weak SESSION_SECRET" ;; esac
  [ "$(env_get ADMIN_PASSWORD)" = change-me ] && weak="$weak ADMIN_PASSWORD"
  if [ -n "$weak" ]; then insecure "default or example secrets in .env:$weak" "run ./setup.sh (it fills in random ones), or set long random values"
  else ok "no default secrets in .env"; fi
  if [ -n "$(env_get OIDC_ISSUER)" ] && [ -z "$(env_get OIDC_ALLOWED_DOMAINS)$(env_get OIDC_ALLOWED_EMAILS)" ]; then
    # Without OIDC_ALLOW_ANYONE=true Purgatorium does not even start so
    insecure "OIDC sign-in is open to anyone with an account at the provider: strangers can create sandboxes" "OIDC_ALLOWED_DOMAINS or OIDC_ALLOWED_EMAILS in .env (OIDC_ALLOW_ANYONE=true only if you mean it)"
  fi
  if [ "$(env_get SESSION_IDLE_TIMEOUT | tr 'A-Z' 'a-z' | tr -d ' ')" = off ]; then
    insecure "SESSION_IDLE_TIMEOUT=off: a browser left signed in stays signed in for 7 days" "empty SESSION_IDLE_TIMEOUT in .env (30 minutes), then docker compose up -d"
  fi
  # setup.sh wrote public into .env before 0.12.12 (from env.example)
  if [ "$(env_get APPS_ACCESS_DEFAULT | tr 'A-Z' 'a-z' | tr -d ' ')" = public ]; then
    insecure "APPS_ACCESS_DEFAULT=public: every sandbox app without a p9m.access label opens for anyone" "empty APPS_ACCESS_DEFAULT in .env (only the owner opens them), label the public ones p9m.access: public, then docker compose up -d"
  else
    ok "sandbox apps without a label open only for their owner (or the domain) (APPS_ACCESS_DEFAULT)"
  fi
  # Anything but off is on (services/audit/index.ts)
  case "$(env_get AUDIT_LOG | tr 'A-Z' 'a-z' | tr -d ' ')" in
    off) insecure "AUDIT_LOG is off: nothing records who does what on this server" "AUDIT_LOG=on (or remove the line) in .env, then docker compose up -d" ;;
    *) ok "the audit log is on (AUDIT_LOG)" ;;
  esac
  public_url=$(env_get PUBLIC_URL)
  case "$public_url" in
    https://*) ok "the UI is served over HTTPS ($public_url)" ;;
    *lvh.me*|"") ;;
    *) insecure "PUBLIC_URL is not https ($public_url): sign-ins and tokens cross the network unencrypted" "put a certificate into certs/, then PUBLIC_URL=https://… (see the HTTPS page of the docs)" ;;
  esac
else
  warn "no .env here: Purgatorium's settings not checked" "run this again in the Purgatorium folder after ./setup.sh"
fi
if [ "$(uname -s)" = Linux ]; then
  # Listening on every interface, besides SSH, HTTP(S) and the API port checked above
  if has ss; then
    open=$(ss -ltnH 2>/dev/null | awk '{print $4}' | grep -E '^(0\.0\.0\.0|\*|\[::\]):' | sed 's/.*://' | sort -un | grep -vxE "22|$http_port|$https_port|$api_port" | tr '\n' ' ')
    if [ -n "$open" ]; then insecure "ports open to every network besides 22, $http_port and $https_port: $open" "close what does not have to be public (a port Docker publishes passes by ufw: bind it to 127.0.0.1)"
    else ok "no other ports open to every network (besides 22, $http_port, $https_port)"; fi
  fi
  if has systemctl && { systemctl is-active --quiet ufw || systemctl is-active --quiet firewalld || systemctl is-active --quiet nftables; }; then
    ok "a firewall is running"
  else
    insecure "no firewall is running (ufw, firewalld or nftables)" "e.g. ufw allow 22,$http_port,$https_port/tcp && ufw enable"
  fi
  if [ -d /etc/apt/apt.conf.d ]; then
    if grep -rqsE 'Unattended-Upgrade[^;]*"1"' /etc/apt/apt.conf.d/ && has unattended-upgrade; then ok "automatic security updates are on (unattended-upgrades)"
    else insecure "automatic security updates are off" "apt install unattended-upgrades && dpkg-reconfigure -plow unattended-upgrades"; fi
  elif has systemctl && systemctl list-unit-files 2>/dev/null | grep -q '^dnf-automatic'; then
    if systemctl is-active --quiet dnf-automatic.timer || systemctl is-active --quiet dnf-automatic-install.timer; then ok "automatic updates are on (dnf-automatic)"
    else insecure "automatic updates are off" "systemctl enable --now dnf-automatic-install.timer"; fi
  fi
  # sshd takes the first value it reads: the drop-ins (read first by the main file's Include) usually decide
  if [ -f /etc/ssh/sshd_config ]; then
    pw=$(cat /etc/ssh/sshd_config.d/*.conf /etc/ssh/sshd_config 2>/dev/null | grep -iE '^\s*PasswordAuthentication\s' | head -1 | awk '{print tolower($2)}')
    if [ "$pw" = no ]; then ok "SSH takes keys only (PasswordAuthentication no)"
    else insecure "SSH accepts passwords: they can be guessed" "PasswordAuthentication no in /etc/ssh/sshd_config (with your key in place first), then systemctl reload ssh"; fi
  fi
fi

echo
if [ "${#risks[@]}" -gt 0 ]; then
  printf '\033[1;31m'
  printf '  !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n'
  printf '  !!!                                                      !!!\n'
  printf '  !!!   NOT SECURE: %2d thing(s) to fix before going public  !!!\n' "${#risks[@]}"
  printf '  !!!                                                      !!!\n'
  printf '  !!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!!\n'
  printf '\033[0m'
  for r in "${risks[@]}"; do
    printf '  \033[1;31m!\033[0m %s\n' "${r%%$'\t'*}"
    fix=${r#*$'\t'}; [ -n "$fix" ] && printf '      → %s\n' "$fix"
  done
  echo
fi
if [ "$fails" -gt 0 ]; then
  if [ -f .env ]; then printf '\033[31m%d problem(s)\033[0m and %d warning(s): fix the ✘ lines.\n' "$fails" "$warns"
  else printf '\033[31m%d problem(s)\033[0m and %d warning(s): fix the ✘ lines before installing.\n' "$fails" "$warns"; fi
  exit 1
fi
# Set up already (a .env here): nothing comes next
if [ -f .env ]; then next=""; else next=" Next: ./setup.sh"; fi
if [ "$warns" -gt 0 ]; then printf 'Ready, with %d warning(s).%s\n' "$warns" "$next"
else echo "Ready.$next"; fi
