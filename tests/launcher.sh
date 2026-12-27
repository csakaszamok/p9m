#!/bin/sh
# Test for install.sh, which is the p9m command too, on this computer's own shell and tools, with stand-ins for Docker
# (tests/fake-docker/docker), curl and what looks at the system: nothing is installed, no Docker is used. The real
# install is tests/local-install.sh.
# Usage: sh tests/launcher.sh [PART...]    all of it, or only the parts of these names (updates, uninstalls, ...)
# LAUNCHER_SH: the shell to try it in (sh), e.g. "bash --posix", "busybox ash"
set -u
# install.sh and the p9m command it leaves refuse without it: they are not for users yet
export P9M_UNRELEASED=1
cd "$(dirname "$0")/.." || exit 1
repo=$PWD
SH=${LAUNCHER_SH:-sh}
pass() { printf '\033[0;32mPASS\033[0m: %s\n' "$*"; }
fail() { printf '\033[0;31mFAIL\033[0m: %s\n' "$*"; if [ -e "$C/out" ]; then sed 's/^/  | /' "$C/out"; sed 's/^/  docker /' "$C/state/log"; fi; exit 1; }
tmp=$(mktemp -d "${TMPDIR:-/tmp}/launcher.XXXXXX") || exit 1
# As the launcher says it: macOS's own is behind a link
tmp=$(cd "$tmp" && pwd -P)
C=$tmp pids='' THEN=''
trap 'kill $pids 2>/dev/null; rm -rf "$tmp"' EXIT
trap 'exit 130' INT TERM
[ -f install.sh ] || fail "there is no install.sh"

# What the launcher may use, and nothing else of this computer: no docker of its own above all
mkdir "$tmp/tools"
for t in sh bash dash busybox cat grep sed awk head tail tr sort cp mv rm mkdir ln ls chmod mktemp date sleep env dirname readlink touch cut find rmdir uniq sha256sum shasum perl ps stty; do
  at=$(command -v "$t") && ln -s "$at" "$tmp/tools/$t"
done
DIGEST=sha256:$(printf '%064d' 7)
sed -e 's/^P9M_RELEASE=$/P9M_RELEASE=v0.28.0/' -e "s/^P9M_DIGEST=\$/P9M_DIGEST=$DIGEST/" -e 's/^P9M_WAIT=.*/P9M_WAIT=0/' \
  -e 's|^MOUNTS=/proc/self/mountinfo$|MOUNTS=$TMPDIR/../state/mounts|' -e 's|^FSTAB=/etc/fstab$|FSTAB=$TMPDIR/../state/fstab|' \
  -e 's|^PROC=/proc$|PROC=$TMPDIR/../state/proc|' install.sh > "$tmp/install.sh"
# Each of them has to be in there: with a line that was written anew the launcher would go to this computer's own /etc/fstab,
# and the stand-in for sudo runs what it is given
for line in P9M_RELEASE=v0.28.0 "P9M_DIGEST=$DIGEST" P9M_WAIT=0 'MOUNTS=$TMPDIR/../state/mounts' 'FSTAB=$TMPDIR/../state/fstab' 'PROC=$TMPDIR/../state/proc'; do
  grep -Fqx -e "$line" "$tmp/install.sh" || fail "install.sh has no line of its own to put $line in place of"
done
own=$(grep -v '^ *#' "$tmp/install.sh" | grep -E '/etc/fstab|/proc/' | grep -vF 'grep -qi microsoft /proc/version ') && fail "install.sh names files of this computer in a second place: $own"

# stand NAME: a stand-in, its text on stdin
stand() { { echo '#!/bin/sh'; echo 'S=$(dirname "$0")/../state'; cat; } > "$C/bin/$1"; chmod 755 "$C/bin/$1"; }
# A computer of its own for each case: a Linux desktop with Docker Engine and gVisor, or with "mac" a Mac with Docker Desktop
n=0
computer() {
  n=$((n + 1)) C=$T/$n
  mkdir -p "$C/bin" "$C/state" "$C/work"
  H="$C/Kovács Éva it's \$5"; mkdir "$H"
  : > "$C/state/log"
  cp tests/fake-docker/docker "$C/bin/docker"; chmod 755 "$C/bin/docker"
  cp "$tmp/install.sh" "$C/state/release"
  # listening: the ports something answers on. page: what the sign-in page answers (200). Its name is looked up as
  # getent does it, but for a --resolve
  stand curl <<'S'
to= url= code= at=
case $(env) in *first-password* | *new-password*) echo curl >> "$S/leaks" ;; esac
while [ $# -gt 0 ]; do
  case $1 in -o) to=$2; shift ;; -w) code=1; shift ;; -m | --noproxy) shift ;; --resolve) at=$2; shift ;; -*) ;; *) url=$1 ;; esac
  shift
done
echo "$url" >> "$S/curl"
case $url in
  */v*/install.sh | */v*/SHA256SUMS)
    [ ! -e "$S/download.exit" ] || exit "$(cat "$S/download.exit")"
    v=${url%/*} file=${url##*/}
    if [ -e "$S/releases/${v##*/}/$file" ]; then cat "$S/releases/${v##*/}/$file" > "$to"
    elif [ "$file" = install.sh ]; then cat "$S/release" > "$to"
    else exit 22; fi ;;
  http://127.0.0.1:*)
    port=${url#http://127.0.0.1:} port=${port%/}
    { [ -e "$S/listening" ] && grep -qx "$port" "$S/listening"; } || { [ -e "$S/running" ] && grep -qx "$port" "$S/running"; } || exit 7
    # It is no web page
    exit 52 ;;
  *)
    [ -n "$code" ] || exit 0
    host=${url#*://} host=${host%%/*}
    case $host in *:*) ;; *) host=$host:80 ;; esac
    if [ "$at" != "$host:127.0.0.1" ] && [ ! -s "$S/name" ]; then echo 000; exit 6; fi
    if [ ! -e "$S/running" ]; then echo 000; exit 7; fi
    if [ -e "$S/page" ]; then cat "$S/page"; else echo 200; fi ;;
esac
S
  echo '[ "${1:-}" != -m ] || { echo x86_64; exit 0; }; cat "$S/system"' | stand uname
  echo Linux > "$C/state/system"
  echo '[ "$1 $2" = "ahosts p9m.lvh.me" ] && [ -s "$S/name" ] || exit 2; while read -r a; do for k in STREAM DGRAM RAW; do echo "$a $k p9m.lvh.me"; done; done < "$S/name"' | stand getent
  echo 127.0.0.1 > "$C/state/name"
  echo 'cat "$S/lsof" 2>/dev/null; exit 1' | stand lsof
  echo 'case $(env) in *first-password* | *new-password*) echo browser >> "$S/leaks" ;; esac; echo "$*" >> "$S/browser"' | stand xdg-open
  # What install-gvisor.sh needs: only looked for
  for t in systemctl apt-get jq zstd flock; do echo '[ ! -e "$S/${0##*/}.exit" ]' | stand "$t"; done
  echo 'echo "$*" >> "$S/sudo"; case "$*" in */etc/*) echo "not on this computer: $*" >&2; exit 97 ;; esac; [ ! -e "$S/sudo.exit" ] || exit "$(cat "$S/sudo.exit")"; [ "$1" = bash ] || exec "$@"; sed "s/^RUNTIMES=.*/RUNTIMES=gvisor runc /" "$S/info" > "$S/i"; mv "$S/i" "$S/info"' | stand sudo
  printf '%s\n' "echo '2: eth0    inet 192.168.1.5/24 brd 192.168.1.255 scope global eth0'" "echo '3: docker0    inet 172.17.0.1/16 scope global docker0'" "echo '4: br-12ab    inet 172.18.0.1/16 scope global br-12ab'" "echo '5: wlan0    inet 10.0.0.7/24 scope global wlan0'" | stand ip
  echo 'case "$*" in -u) echo 1000 ;; -g) echo 1001 ;; esac' | stand id
  info 'Ubuntu 24.04.3 LTS' laptop 29.10.2 'name=apparmor name=seccomp,profile=builtin ' 'gvisor io.containerd.runc.v2 runc '
}
info() { printf 'OS=%s\nNAME=%s\nENGINE=%s\nSECURITY=%s\nRUNTIMES=%s\nDATA=/mnt/ssd/docker\n' "$1" "$2" "$3" "$4" "$5" > "$C/state/info"; }
desktop() { info 'Docker Desktop' docker-desktop 29.10.2 'name=seccomp,profile=builtin ' 'io.containerd.runc.v2 runc '; }
mac() {
  computer; desktop
  echo Darwin > "$C/state/system"
  rm "$C/bin/getent" "$C/bin/ip" "$C/bin/xdg-open"
  echo '[ "$*" = "-q host -a name p9m.lvh.me" ] || exit 0; printf "name: p9m.lvh.me\n"; while read -r a; do case $a in *:*) echo "ipv6_address: $a" ;; *) echo "ip_address: $a" ;; esac; done < "$S/name"' | stand dscacheutil
  echo 'echo "$*" >> "$S/browser"' | stand open
  printf '%s\n' 'printf "lo0: flags=8049\n\tinet 127.0.0.1 netmask 0xff000000\nen0: flags=8863\n\tinet6 fe80::1%%en0 prefixlen 64\n\tinet 192.168.1.9 netmask 0xffffff00 broadcast 192.168.1.255\n"' | stand ifconfig
}
home() { env -i P9M_UNRELEASED="$P9M_UNRELEASED" HOME="$H" PATH="$C/bin:$tmp/tools${MORE_PATH:-}" TERM=dumb DISPLAY=:0 TMPDIR="$C/work" "$@"; }
# tries COMMAND...: its output in $C/out, its exit status in $code. The launcher starts the browser in the background and does
# not wait for it. This does: $(...) goes on when the last one that has its fd 9 has ended, however long that takes
tries() { code=$(home "$@" 9>&1 > "$C/out" 2>&1; echo $?); }
# As the user pastes it, without a terminal
paste() { tries $SH -s -- "$@" < "$tmp/install.sh"; }
# The same on a terminal, with an answer typed
typed() { printf 'exec %s -s < "%s"\n' "$SH" "$tmp/install.sh" > "$C/typed.sh"; on_terminal "$1"; }
# p9m_typed ANSWER WORD...: the installed command, with an answer typed. CMD: where it is, if elsewhere
p9m_typed() {
  answer=$1; shift
  printf 'exec %s "$CMD" %s\n' "$SH" "$*" > "$C/typed.sh"
  on_terminal "$answer" "CMD=${CMD:-$H/p9m/bin/p9m}"
}
# on_terminal ANSWER [NAME=VALUE...]: typed.sh on a terminal. THEN: a function that prints what is typed after it
on_terminal() {
  answer=$1; shift
  # util-linux's script takes a command line, BSD's its words
  if script --version >/dev/null 2>&1; then set -- "$@" "$SCRIPT" -qec "sh $C/typed.sh" /dev/null
  else set -- "$@" "$SCRIPT" -q /dev/null sh "$C/typed.sh"; fi
  code=$({ printf '%s\n' "$answer"; ${THEN:-:}; } | home "$@" 9>&1 > "$C/out" 2>&1; echo $?)
}
# release VERSION [LINE]: what GitHub has of it, with LINE put into the script after its sum was taken
release() {
  r=$C/state/releases/v$1
  mkdir -p "$r"
  sed -e "s/^P9M_RELEASE=.*/P9M_RELEASE=v$1/" "$tmp/install.sh" > "$r/install.sh"
  printf '%s  check-host.sh\n%s  install.sh\n' "$(printf '%064d' 1)" "$(sum "$r/install.sh")" > "$r/SHA256SUMS"
  if [ $# = 2 ]; then sed "s|^set -u\$|&; $2|" "$r/install.sh" > "$r/x"; mv "$r/x" "$r/install.sh"; fi
}
sum() { if command -v sha256sum >/dev/null; then sha256sum < "$1"; else shasum -a 256 < "$1"; fi | cut -d' ' -f1; }
steps() { printf '%s\n' "$@" > "$C/state/steps"; }
SCRIPT=$(command -v script) || fail "the test needs script (bsdutils, util-linux-misc) to type an answer"
# The command, as installed
p9m() { tries $SH "$H/p9m/bin/p9m" "$@"; }
says() { grep -qF -- "$1" "$C/out" || fail "$what: it does not say \"$1\""; }
silent() { ! grep -qF -- "$1" "$C/out" || fail "$what: it says \"$1\""; }
asked() { grep -qE -- "$1" "$C/state/log" || fail "$what: no docker call like $1"; }
never() { ! grep -qE -- "$1" "$C/state/log" || fail "$what: a docker call like $1"; }
ends() { [ "$code" = "$1" ] || fail "$what: exit status $code, not $1"; }
# order WORDS...: the docker calls that have them came in this order
order() {
  last=0
  for w; do
    at=$(grep -nF -- "$w" "$C/state/log" | cut -d: -f1 | awk -v l="$last" '$1 > l { print; exit }')
    [ -n "$at" ] || fail "$what: no docker call \"$w\" after the one before it"
    last=$at
  done
}
CHANGES='^(run|pull|compose .* (up|stop|exec|down))( |$)'
refused() { # TEXT...: exit 1, said, and nothing made
  ends 1
  for t; do says "$t"; done
  never "$CHANGES"
  left=$(ls -A "$H"); [ -z "$left" ] || [ "$left" = p9m ] || fail "$what: it left $(ls -A "$H")"
  [ -z "$(ls -A "$C/work")" ] || fail "$what: it left a temporary file"
  pass "$what"
}
# Far enough: past everything about Docker and the folder, stopped by the check of the name, which has no address here
goes_on() { : > "$C/state/name"; paste --yes; ends 1; says "DNS rebinding protection"; pass "$what"; }

# A computer where it is installed and runs: installed once, then put back as it was, at the same path
installed() {
  if [ -z "${ready:-}" ]; then
    computer; paste --yes; ends 0; : > "$C/state/log"; rm -f "$C/state/browser"
    ready=$C; cp -RP "$C" "$T/ready"
  else
    C=$ready H="$C/Kovács Éva it's \$5"
    rm -rf "$C"; cp -RP "$T/ready" "$C"
  fi
}
# at_version VERSION: .env, the command and the last start are of it
at_version() {
  grep -q "^P9M_VERSION=$1\$" "$H/p9m/.env" || fail "$what: .env has $(grep ^P9M_VERSION "$H/p9m/.env")"
  grep -qx "P9M_RELEASE=v$1" "$H/p9m/bin/p9m" || fail "$what: the command is $(grep ^P9M_RELEASE= "$H/p9m/bin/p9m")"
  [ "$(ls "$H/p9m/bin")" = p9m ] || fail "$what: left in bin: $(ls "$H/p9m/bin")"
  [ -z "$(ls -A "$C/work")" ] || fail "$what: it left a temporary file"
}
# unchanged: nothing was downloaded, started or written since `before`
unchanged() { never '^(pull|compose .* (up|stop|down)|rm|volume rm|network rm|image rm)( |$)'; never 'run.ts setup'; [ "$(cat "$H/p9m/.env")" = "$before" ] || fail "$what: .env changed"; [ -e "$H/p9m/bin/p9m" ] || fail "$what: no command"; }
# with_sandboxes: installed, with what two sandboxes have in Docker, and names of others close to them
with_sandboxes() {
  installed
  printf '%s\n' SANDBOXES=2 ARCHIVES=1 BACKUPS=no PREFIX=p9m VOLUME=p9m_sandboxes VOLUME=p9m_gvisor VOLUME=p9m_p9m_certs VOLUME=p9m-a1_docker_data VOLUME=p9m-b2_docker_data \
    VOLUME=p9m_host_0a1b2c3d4e5f "VOLUME=$BASE" NETWORK=p9m-a1_default CONTAINER=p9m-a1 CONTAINER=p9m-a1-frps IMAGE=coredns/coredns:1.11.3 > "$C/state/inventory"
  printf '%s\n' p9m_sandboxes p9m_p9m_certs p9m-a1_docker_data p9m-b2_docker_data p9m_host_0a1b2c3d4e5f "$BASE" $OTHERS > "$C/state/volumes"
  printf '%s\n' p9m-a1 p9m-a1-frps p9m-a1-frps2 postgres > "$C/state/containers"
  printf '%s\n' bridge p9m-a1_default p9m-a1_default2 p9m_other home_default > "$C/state/networks"
  mkdir -p "$H/p9m/opt/sandboxes/admin/p9m-a1/.x" "$H/p9m/data"; echo 1 > "$H/p9m/opt/sandboxes/admin/p9m-a1/.x/file"; echo 1 > "$H/p9m/.hidden"
  before=$(cat "$H/p9m/.env")
}
BASE=p9m_base_sha256.$(printf '%064d' 5).100000.100000
OTHERS='p9m p9m_photos p9m_host_other p9m_base_other p9m-a1_docker_data2 xp9m-a1_docker_data my-db nextcloud_data'
# left KIND NAMES: just these are left in Docker
left() { [ "$(tr '\n' ' ' < "$C/state/$1")" = "$2 " ] || fail "$what: $1 left: $(tr '\n' ' ' < "$C/state/$1")"; [ ! -e "$C/state/unknown" ] || fail "$what: asked to remove $(cat "$C/state/unknown")"; }
opened() { [ -e "$C/state/browser" ] || fail "$what: no browser"; }
# interrupts WORDS COMMAND...: the user's Ctrl+C reaches the launcher while the docker call with WORDS runs
interrupts() {
  mv "$C/bin/docker" "$C/bin/docker.real"
  printf '%s\n' "case \"\$*\" in *'$1'*) d=\$0.real; \"\$d\" \"\$@\"; kill -INT \"\$(cat \"\$S/pid\")\"; exit 130 ;; esac; exec \"\$0.real\" \"\$@\"" | stand docker
  shift
  printf 'echo $$ > "$0.pid"; mv "$0.pid" "%s"\nexec "$@"\n' "$C/state/pid" > "$C/go.sh"
  tries sh "$C/go.sh" $SH "$@"
}

# after WORDS SHELL: once the docker call with WORDS is done, SHELL happens, with the state's folder in $S
after() {
  mv "$C/bin/docker" "$C/bin/docker.real"
  printf '%s\n' "case \"\$*\" in *'$1'*) \"\$0.real\" \"\$@\"; code=\$?" "$2" "exit \$code ;; esac; exec \"\$0.real\" \"\$@\"" | stand docker
}
# all_there: nothing of with_sandboxes is gone
all_there() {
  left volumes "p9m_sandboxes p9m_p9m_certs p9m-a1_docker_data p9m-b2_docker_data p9m_host_0a1b2c3d4e5f $BASE $OTHERS"
  left containers "p9m-a1 p9m-a1-frps p9m-a1-frps2 postgres"; left networks "bridge p9m-a1_default p9m-a1_default2 p9m_other home_default"
  [ -e "$H/p9m/opt/sandboxes/admin/p9m-a1/.x/file" ] && [ -x "$H/p9m/bin/p9m" ] || fail "$what: the folder or the command is gone"
}

# does_it: the commands that the refusal prints, each as it stands there, and all of them go
does_it() {
  sed -n 's/^  docker /docker /p' "$C/out" > "$C/way"; [ -s "$C/way" ] || fail "$what: no command"
  home sh -e "$C/way" > "$C/way.out" 2>&1 || fail "$what: the printed commands: $(cat "$C/way.out")"
}
# box NAME: a sandbox with its files in p9m_sandboxes, its tunnel, which has none there, and its holder without a project
box() {
  printf '%s\n' "$1" "$1-frps" "$1-holder" >> "$C/state/containers"; printf '%s\n' "$1|$1" "$1|$1-frps" "$1|$1_docker_data" >> "$C/state/labels"
  echo "p9m_sandboxes $1" >> "$C/state/uses"; echo "$1_docker_data" >> "$C/state/volumes"
}

# helper NAME KIND VOLUME...: a container that holds them. helpers_left NAMES: just these are left
helper() { echo "$*" >> "$C/state/helpers"; }
helpers_left() { [ "$(cut -d' ' -f1 "$C/state/helpers" | tr '\n' ' ')" = "$1 " ] || fail "$what: helpers left: $(cat "$C/state/helpers")"; }

# p9m sbx . : a folder of a project's. Its name has what a shell, sed, fstab or a comment could take for something else
# project: installed, on a computer whose disk is all one mount, and P such a folder
project() {
  installed
  P="$H/it's é #1 shop"; mkdir "$P"
  echo '22 1 8:1 / / rw,relatime shared:1 - ext4 /dev/sda1 rw' > "$C/state/mounts"
  printf '# mounts\nUUID=1-2 / ext4 defaults 0 1\n' > "$C/state/fstab"; cp "$C/state/fstab" "$C/state/fstab-before"
  ln -s /proc "$C/state/proc"
  # p9m starts one more of itself with sh: that is the shell to be tried too
  [ "$SH" = sh ] || echo "exec $SH "'"$@"' | stand sh
  # Five seconds go by at once
  echo 'echo "$*" >> "$S/slept"; exec "'"$tmp"'/tools/sleep" 0.05' | stand sleep
  echo 'exec "'"$tmp"'/tools/sleep" 0.1' | stand tick
  # mount -o OPTIONS FOLDER FOLDER, as the kernel then lists it
  stand mount <<'S'
at=$(printf %s "$4" | sed 's/ /\\040/g') o=${2#bind}
if [ -e "$S/mount.plain" ]; then o=; fi
if [ -e "$S/mount.line" ]; then cat "$S/mount.line" >> "$S/fstab"; fi
printf '%s\n' "90 22 8:1 $at $at rw$o,relatime shared:1 - ext4 /dev/sda1 rw" >> "$S/mounts"
S
  before=$(cat "$H/p9m/.env")
}
# On a Mac no folder has to be mounted in any way, and there is no /proc
desktop_project() { project; desktop; rm "$C/state/proc"; echo Darwin > "$C/state/system"; }
# in_folder FOLDER ANSWERS: p9m sbx . typed there, in a shell that stays when p9m ends. state/pid: p9m's; state/then: what
# that shell does next
in_folder() {
  cat > "$C/typed.sh" <<'S'
cd "$IN" || exit 1
# Ctrl+C is for p9m; this one goes on, as a person's shell does
trap : INT
stty -g > "$S/tty-before"
sh -c 'echo $$ > "$S/pid"; exec "$@"' sh $SHELL_WORDS "$CMD" sbx .
code=$?
stty -g > "$S/tty-after"
if [ -e "$S/then" ]; then . "$S/then"; fi
exit $code
S
  on_terminal "$2" "IN=$1" "CMD=$H/p9m/bin/p9m" "S=$C/state" "SHELL_WORDS=$SH"
}
fstab_line() { printf '%s %s none bind,nosuid,nodev,nofail,x-systemd.before=docker.service 0 0\n' "$1" "$1"; }
# mounted_so OPTIONS: the folder is mounted over itself with them
mounted_so() { at=$(p_in_fstab); printf '%s\n' "90 22 8:1 $at $at rw$1,relatime shared:1 - ext4 /dev/sda1 rw" >> "$C/state/mounts"; }
# runs_on OPTIONS NAME...: these sandboxes run with the folder, by a volume that was mounted with OPTIONS
runs_on() {
  v=p9m_host_0a1b2c3d4e5f; echo $v >> "$C/state/volumes"; echo "$v $P" >> "$C/state/devices"
  printf '%s\n' "95 22 8:1 $(p_in_fstab) /var/lib/docker/volumes/$v/_data rw$1,relatime shared:1 - ext4 /dev/sda1 rw" >> "$C/state/mounts"; shift
  for b; do echo "$b" >> "$C/state/containers"; echo "$b|$b" >> "$C/state/labels"; echo "$v $b" >> "$C/state/uses"; done
}
# mounted: how often the folder is mounted as it has to be
mounted() { grep -cF -e "$(p_in_fstab) $(p_in_fstab) rw,nosuid,nodev," "$C/state/mounts"; }
# The same name in /etc/fstab
p_in_fstab() { printf '%s' "$P" | sed 's/ /\\040/g'; }
# keepers: the processes that keep this computer's sandbox awake. no_keeper: none is left, a moment later
keepers() { ps -Aww -o pid=,args= | grep -F "$C/" | grep __awake; }
no_keeper() {
  tries_left=300
  while [ -n "$(keepers)" ]; do tries_left=$((tries_left - 1)); [ "$tries_left" -gt 0 ] || fail "$what: still there: $(keepers)"; "$tmp/tools/sleep" 0.1; done
}
asked_awake() { grep -c 'sbx.mjs awake' "$C/state/log"; }
# nothing_made: no folder is allowed, no sandbox made, nothing mounted, and nothing runs on
nothing_made() {
  never 'run.ts allow'; never 'sbx.mjs create'; never ' up( |$)'; [ "$(cat "$H/p9m/.env")" = "$before" ] || fail "$what: .env changed"
  cmp -s "$C/state/fstab" "$C/state/fstab-before" || fail "$what: fstab changed"; [ ! -e "$C/state/sudo" ] || fail "$what: sudo ran: $(cat "$C/state/sudo")"
  no_keeper
}
# lock: where p9m sbx says that it is at work. other_window SECONDS: a process that has it, as p9m writes it, for so long.
# OTHER: its number
lock() { echo "$H/p9m/.sbx.lock"; }
other_window() {
  "$tmp/tools/sleep" "$1" & OTHER=$!
  born=$(sed 's/.*) //' "/proc/$OTHER/stat" | cut -d' ' -f20); ln -s "$OTHER-$born" "$(lock)"
}
# In the terminal: waits until p9m asked N times to keep the sandbox awake
AWAKE='awake_times() { i=0; while [ "$(grep -c "sbx.mjs awake" "$S/log")" -lt "$1" ]; do i=$((i + 1)); [ $i -lt 600 ] || { echo "not kept awake"; exit 99; }; tick; done; }'
# only_read WORDS: no yes is offered, with this reason; a typed yes counts for nothing
only_read() {
  in_folder "$P" "y
y"; ends 1; says "$1"; nothing_made
  in_folder "$P" "y
r"; ends 0; asked 'sbx.mjs create .* --readonly$'; [ ! -e "$C/state/sudo" ] || fail "$what: sudo ran"; cmp -s "$C/state/fstab" "$C/state/fstab-before" || fail "$what: fstab"; pass "$what"
}
# typed_at WORDS: y, then Ctrl+C on the terminal itself, once the docker call with WORDS has done its work
typed_at() {
  after "$1" ': > "$S/now"; i=0; while [ $i -lt 100 ]; do i=$((i + 1)); tick; done'
  THEN=ctrl_c_key; in_folder "$P" y; THEN=''
}
ctrl_c_key() { i=0; while [ ! -e "$C/state/now" ] && [ $i -lt 600 ]; do i=$((i + 1)); "$tmp/tools/sleep" 0.1; done; printf '\003'; "$tmp/tools/sleep" 1; }

# --- The parts. Each has its own computers and counts on no other, so they run side by side. What stands from here on as
# "name() {", alone on its line, is a part and is run, and "ended" is its last line

ended() { : > "$T/ended"; }

# Refusals: each before anything is made
docker_refused() {
what="not for users yet: refused before anything is looked at"
computer; P9M_UNRELEASED=
paste --yes; P9M_UNRELEASED=1; [ ! -s "$C/state/log" ] || fail "$what: Docker was asked"
refused "Purgatorium's install for your own computer is for Windows only yet." "https://csakaszamok.github.io/p9m/latest/install/#on-a-server"

what="no Docker: refused"
computer; rm "$C/bin/docker"
paste --yes; refused "Docker is not installed" "https://docs.docker.com/"

what="Docker not running: refused"
computer; rm "$C/state/info"; echo 1 > "$C/state/info.exit"; echo 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?' > "$C/state/info.err"
paste --yes; refused "Docker is not running"

what="no curl: refused, and no port is said to be taken"
computer; rm "$C/bin/curl"
paste --yes; refused "curl is missing"

what="a user who may not use Docker: refused with the cure"
computer; rm "$C/state/info"; echo 1 > "$C/state/info.exit"; echo 'permission denied while trying to connect to the Docker daemon socket' > "$C/state/info.err"
paste --yes; refused "usermod -aG docker"

what="Colima: refused by name"
mac; info 'Ubuntu 24.04.2 LTS' colima 28.4.0 '' 'runc '
paste --yes; refused "Colima"
what="Colima with another machine name, known by its socket: refused by name"
mac; info 'Ubuntu 24.04.2 LTS' mine 28.4.0 '' 'runc '; echo 'unix:///Users/anna/.colima/mine/docker.sock' > "$C/state/context"
paste --yes; refused "Colima"
what="OrbStack: refused by name"
mac; info OrbStack orbstack 28.5.2 '' 'runc '
paste --yes; refused "OrbStack"
what="Rancher Desktop: refused by name"
mac; info 'Alpine Linux v3.22' lima-rancher-desktop 28.3.3 '' 'runc '
paste --yes; refused "Rancher Desktop"
what="Podman's own docker command: refused by name"
computer; echo 'podman version 5.6.2' > "$C/state/version"
paste --yes; refused "Podman"
what="Podman behind the docker command: refused by name"
computer; echo 'Podman Engine Conmon OCI Runtime (crun)' > "$C/state/components"
paste --yes; refused "Podman"
what="rootless Docker: refused by name"
computer; info 'Ubuntu 24.04.3 LTS' laptop 29.10.2 'name=seccomp,profile=builtin name=rootless name=cgroupns ' 'gvisor runc '
paste --yes; refused "rootless Docker"
what="another Docker on a Mac: refused by name"
mac; info 'Fedora Linux 42' vm 29.0.0 '' 'runc '
paste --yes; refused "Fedora Linux 42"
what="a Docker on another computer: refused"
computer; echo 'ssh://anna@server' > "$C/state/context"
paste --yes; refused "ssh://anna@server"
what="a user called podman may have Docker Desktop"
mac; echo 'unix:///Users/podman/.docker/run/docker.sock' > "$C/state/context"
goes_on
what="a user called podman-fan too"
mac; echo 'unix:///Users/podman-fan/.docker/run/docker.sock' > "$C/state/context"
goes_on
what="Podman's own socket: refused by name"
mac; echo 'unix:///var/folders/xy/T/podman/podman-machine-default-api.sock' > "$C/state/context"
paste --yes; refused "Podman"
what="a hostname that only sounds like another Docker is taken"
computer; info 'Debian GNU/Linux 13 (trixie)' podmaniczky 29.10.2 '' 'gvisor runc '
goes_on

what="Engine 26.0.1: refused"
computer; info 'Ubuntu 24.04.3 LTS' laptop 26.0.1 '' 'gvisor runc '
paste --yes; refused "26.0.2" "26.0.1"
what="Compose 2.25: refused"
computer; echo v2.25.0 > "$C/state/compose-version"
paste --yes; refused "2.26.0" "2.25.0"
what="no Compose: refused"
computer; : > "$C/state/compose-version"; echo 1 > "$C/state/compose-version.exit"
paste --yes; refused "docker compose"
for v in 26.0.2 26.1.0 100.0.0-rc.1; do
  what="Engine $v is new enough"
  computer; info 'Ubuntu 24.04.3 LTS' laptop $v '' 'gvisor runc '; echo 2.26.0 > "$C/state/compose-version"
  goes_on
done

what="Windows' shells: the PowerShell line is named"
computer; echo MINGW64_NT-10.0-26100 > "$C/state/system"
paste --yes; refused "PowerShell"
ended
}

folder_ports_and_gvisor_refused() {
what="another p9m project on this computer: refused, with its folder"
computer; echo /opt/p9m > "$C/state/projects"
paste --yes; refused "/opt/p9m"
what="our own project, stopped, is no other one"
computer; printf '%s\n' "$H/p9m" > "$C/state/projects"
goes_on

# What another Purgatorium left in Docker: whose it is can be told no more once p9m has started on it
what="a server that was taken down, its registry still there: refused, with how to go on"
computer; printf '%s\n' my-db p9m_registry_data p9m_photos > "$C/state/volumes"; echo 'p9m|p9m_registry_data' > "$C/state/labels"; echo postgres > "$C/state/containers"
paste --yes; for w in my-db p9m_photos postgres "docker rm" "p9m down" "sandboxes of it"; do silent "$w"; done; [ ! -e "$H/p9m" ] && [ ! -e "$C/state/curl" ] || fail "$what: something was made, or downloaded"
refused "docker volume rm p9m_registry_data" "Nothing was made" "go back to its folder and start it there: docker compose up -d" "in deep sleep, are not named here and stay" "cannot be undone" "images that were pushed" "v0.28.0/install.sh | P9M_HOME="
what="what it prints is the way to an install"
does_it; paste --yes; ends 0; says first-password; left containers postgres; pass "$what"
what="its sandboxes are still there: named, and the printed commands remove them first, then an install works"
computer; echo postgres > "$C/state/containers"; printf '%s\n' p9m_registry_data p9m_sandboxes p9m_p9m_web > "$C/state/volumes"; printf '%s\n' 'p9m|p9m_registry_data' 'p9m|p9m_p9m_web' > "$C/state/labels"; box p9m-a1; box p9m-b2; touch "$C/state/made"
echo 'p9m_sandboxes /srv/p9m/opt/sandboxes' > "$C/state/devices"
paste --yes; refused "sandboxes of it are still there: p9m-a1 p9m-b2" "Its sandboxes were in /srv/p9m/opt/sandboxes" "docker rm -f p9m-a1 p9m-a1-frps p9m-a1-holder p9m-b2 p9m-b2-frps p9m-b2-holder" "docker volume rm p9m_registry_data p9m_sandboxes p9m_p9m_web" "docker volume ls --filter label=com.docker.compose.project=p9m-a1"
does_it; left containers postgres; left volumes "p9m-a1_docker_data p9m-b2_docker_data"; paste --yes; ends 0; says first-password; pass "$what"
what="helpers that were at work in those sandboxes: in the printed command too, each once, and no others"
computer; printf '%s\n' p9m_registry_data p9m_sandboxes > "$C/state/volumes"; box p9m-a1; helper h-du disk-usage p9m-a1_docker_data; helper h-re restic p9m_sandboxes p9m-a1_docker_data; helper h-other disk-usage box-c3_docker_data; helper h-mine - p9m-a1_docker_data
paste --yes; refused "docker rm -f h-du h-re p9m-a1 p9m-a1-frps p9m-a1-holder"
does_it; helpers_left "h-other h-mine"; paste --yes; ends 0; pass "$what"
what="down -v and its sandboxes left: refused, and nothing is said of pushed images"
computer; echo p9m_sandboxes > "$C/state/volumes"; box p9m-a1
paste --yes; silent pushed; refused "still there: p9m-a1" "docker rm -f p9m-a1 p9m-a1-frps p9m-a1-holder" "docker volume rm p9m_sandboxes"
does_it; paste --yes; ends 0; pass "$what"
what="others that use p9m_sandboxes, or are called as a sandbox's are: named, and in no command"
computer; echo p9m_sandboxes > "$C/state/volumes"; box p9m-a1; box p9m-b2; printf '%s\n' tool-1 tool-db loner p9m-c3 >> "$C/state/containers"
printf '%s\n' 'mytool|tool-1' 'mytool|tool-db' 'p9m-c3|p9m-c3' 'p9m-a1|p9m-a1-mine' >> "$C/state/labels"; echo p9m-a1-mine >> "$C/state/containers"
printf '%s\n' 'p9m_sandboxes tool-1' 'p9m_sandboxes loner' 'p9m_sandboxes p9m-c3' >> "$C/state/uses"
printf '%s\n' 'tool-1 /home/me/mytool' 'tool-db /home/me/mytool' 'p9m-c3 /opt/sandboxes/admin/p9m-c4' 'p9m-a1-mine /home/me/p9m-a1' 'p9m-b2-holder /home/me' > "$C/state/dirs"
paste --yes; refused "docker rm -f p9m-a1 p9m-a1-frps p9m-a1-holder p9m-b2 p9m-b2-frps" "still there: p9m-a1 p9m-b2" "also used by loner p9m-c3 tool-1, which is not Purgatorium's: stop and remove it yourself, or take the volume out of it"
for w in tool loner c3 mine b2-holder; do ! grep '^  docker' "$C/out" | grep -q -e "$w" || fail "$what: $w is in a command"; done
what="only others use p9m_sandboxes: refused, and no command removes a container"
computer; echo p9m_sandboxes > "$C/state/volumes"; echo loner > "$C/state/containers"; echo 'p9m_sandboxes loner' > "$C/state/uses"
paste --yes; for w in "docker rm" "still there"; do silent "$w"; done; refused "also used by loner, which"
what="its folder was the one of this install, and is deleted: put it back, not go back to it"
for at in '' /host_mnt; do
  computer; echo p9m_registry_data > "$C/state/volumes"; echo "p9m_sandboxes $at$H/p9m/opt/sandboxes" > "$C/state/devices"
  paste --yes; silent "go back"; refused "That folder was deleted. If you still have it, in the trash or a backup, put it back." "docker compose up -d"
done
what="p9m_sandboxes alone, or another volume of the project: no reason to refuse"
computer; echo p9m_sandboxes > "$C/state/volumes"; paste --yes; ends 0
computer; echo p9m_photos > "$C/state/volumes"; echo 'p9m|p9m_photos' > "$C/state/labels"; paste --yes; ends 0; pass "$what"
what="a volume from a compose file of the user's own: said, and in no command"
computer; printf '%s\n' p9m_photos p9m_registry_data > "$C/state/volumes"; printf '%s\n' 'p9m|p9m_registry_data' 'p9m|p9m_photos' > "$C/state/labels"
paste --yes; refused "compose file of your own, and not deleted by this: p9m_photos"; ! grep '^  docker' "$C/out" | grep -q photos || fail "$what: it is in a command"
does_it; grep -qx p9m_photos "$C/state/volumes" || fail "$what: it is gone"; paste --yes; ends 0; pass "$what"
what="Docker does not say which volumes it has, or who uses p9m_sandboxes: refused"
for f in volume-ls users; do computer; echo 1 > "$C/state/$f.exit"; echo 'Error: the daemon does not answer' > "$C/state/$f.err"; paste --yes; refused "the daemon does not answer" "Nothing was made"; [ ! -e "$H/p9m" ] || fail "$what: the folder was made"; done
what="uninstall and Enter, then the folder deleted by hand: refused, and the printed commands lead to an install"
installed; p9m_typed '' uninstall; ends 0; rm -rf "$H/p9m"; rmdir "$H/.local/bin" "$H/.local"; : > "$C/state/log"; paste --yes; refused "docker volume rm p9m_sandboxes p9m_registry_data" "deleted"
does_it; paste --yes; ends 0; says first-password; pass "$what"
what="the folder deleted by hand without an uninstall, with a sandbox: the same"
installed; box p9m-a1; rm -rf "$H/p9m" "$H/.local"; paste --yes; refused "docker rm -f p9m-a1 " "docker compose -p p9m down" "docker volume rm p9m_sandboxes p9m_registry_data"
does_it; paste --yes; ends 0; says first-password; pass "$what"
what="uninstall and Enter of one under another P9M_HOME: its own install line is said, and has it back"
computer; mkdir "$C/it's here"; tries P9M_HOME="$C/it's here" $SH -s -- --yes < "$tmp/install.sh"; ends 0; CMD="$C/it's here/p9m/bin/p9m"; p9m_typed '' uninstall; CMD=; ends 0
echo "p9m_sandboxes $C/it's here/p9m/opt/sandboxes" > "$C/state/devices"; rm -rf "$H/.local"; : > "$C/state/log"; paste --yes; says "releases/download/v0.28.0/install.sh | P9M_HOME='$C/it'\\''s here' sh"; refused "go back to its folder"
tries P9M_HOME="$C/it's here" $SH -s -- --yes < "$tmp/install.sh"; ends 0; says first-password; pass "$what"
what="an install that was cut off after its volumes were made goes on"
computer; echo 1 > "$C/state/up.exit"; paste --yes; ends 1; grep -qx p9m_registry_data "$C/state/volumes" || fail "$what: no volume"
rm "$C/state/up.exit"; paste --yes; ends 0; says first-password; pass "$what"

what="a folder with files of the user's: refused, and left as it is"
computer; mkdir "$H/p9m"; echo mine > "$H/p9m/notes.txt"
paste --yes; refused "notes.txt" "P9M_HOME"
[ "$(cat "$H/p9m/notes.txt")" = mine ] || fail "$what"
what="a server's folder: refused, and left as it is"
computer; mkdir "$H/p9m"; echo COMPOSE_FILE=docker-compose.yml > "$H/p9m/.env"
paste --yes; refused "setup.sh"
[ "$(cat "$H/p9m/.env")" = COMPOSE_FILE=docker-compose.yml ] || fail "$what"
what="P9M_HOME that is not there: refused"
computer
tries P9M_HOME="$H/none" $SH -s -- --yes < "$tmp/install.sh"; refused "$H/none"
what="P9M_HOME with a name that Docker's mounts do not take: refused"
computer; mkdir "$C/a,b"
tries P9M_HOME="$C/a,b" $SH -s -- --yes < "$tmp/install.sh"; refused "a,b"

what="all candidates of a port taken: refused, with who has them"
computer; printf '%s\n' 443 8443 8543 8643 > "$C/state/listening"; printf 'p71\ncnginx\n' > "$C/state/lsof"; echo '8443 my-app' > "$C/state/published"
paste --yes; refused "443 (nginx)" "8443 (the container my-app)" "8643"

what="p9m.lvh.me at another address: refused"
computer; echo 203.0.113.9 > "$C/state/name"
paste --yes; refused "203.0.113.9"
what="p9m.lvh.me also at another address: refused"
mac; printf '%s\n' 127.0.0.1 2001:db8::1 > "$C/state/name"
paste --yes; refused "2001:db8::1"
what="p9m.lvh.me with no address: refused, DNS rebinding protection named"
computer; : > "$C/state/name"
paste --yes; refused "DNS rebinding protection"

what="no to gVisor on Docker Desktop: refused"
mac; typed n; refused "root inside Docker Desktop's VM" "Nothing was made"
what="no to gVisor on Docker Engine: refused"
computer; info 'Ubuntu 24.04.3 LTS' laptop 29.10.2 '' 'runc '
typed n; refused "install-gvisor.sh" "Nothing was made"
[ ! -e "$C/state/sudo" ] || fail "$what: sudo ran"
what="the question names all that root does"
says "apt-get"; says "test container"; says "/etc/docker/daemon.json"; pass "$what"
no_gvisor() { computer; info 'Ubuntu 24.04.3 LTS' laptop 29.10.2 '' 'runc '; }
what="the packages are named that apt-get would install"
no_gvisor; rm "$C/bin/jq" "$C/bin/zstd"; typed n; refused "jq zstd"
what="gVisor on a computer without systemd: refused before the download"
no_gvisor; rm "$C/bin/systemctl"; paste --yes; refused "systemd"
what="gVisor on a Docker that is no systemd unit, as from snap: refused before the download"
no_gvisor; echo 3 > "$C/state/systemctl.exit"; paste --yes; refused "snap"
what="gVisor without a tool and without apt-get: refused before the download"
no_gvisor; rm "$C/bin/apt-get" "$C/bin/zstd"; paste --yes; refused "zstd"
what="no terminal and no --yes: refused"
mac; paste; refused "--yes"
what="an unknown option: refused"
computer; paste --force; ends 2; says "--yes"; never "$CHANGES"; pass "$what"
what="sudo: refused, the folder would be root's"
computer; echo 'echo 0' | stand id
tries SUDO_USER=anna $SH -s -- --yes < "$tmp/install.sh"; refused "without sudo"
ended
}

# A download that was cut off runs nothing
# Cut at every line's end and after every letter of what stands at the start of a line. One shell reads all the cuts:
# whatever it would run is a stand-in that says so, or not found
cut_off() {
what="a file cut off anywhere runs nothing"
C=$T/cuts H=$T/cuts/home
mkdir -p "$C/bin" "$C/cut" "$H"; : > "$C/ran"
LC_ALL=C awk -v to="$C" -v tools="docker curl uname sudo id $(ls "$tmp/tools" | tr '\n' ' ')" '
  function stand(name) {
    if (name in made) return
    made[name] = 1
    print "#!/bin/sh\necho \"$0 $*\" >> \"" to "/ran\"" > (to "/bin/" name); close(to "/bin/" name)
  }
  function cut(text, at) { at = to "/cut/" (100000 + ++n); printf "%s", text > at; close(at) }
  BEGIN { count = split(tools, t, " "); for (i = 1; i <= count; i++) stand(t[i]) }
  # The line before is whole: the last one is cut only inside
  NR > 1 { cut(all) }
  match($0, /^[A-Za-z_][A-Za-z_0-9]*/) { for (i = 1; i <= RLENGTH; i++) { stand(substr($0, 1, i)); cut(all substr($0, 1, i)) } }
  { before = all; all = all $0 "\n"; last = $0 }
  END { for (i = 1; i < length(last); i++) cut(before substr(last, 1, i)) }' "$tmp/install.sh"
chmod 755 "$C/bin/"*
echo 'for f in "$C"/cut/*; do ( . "$f" ) </dev/null; done; echo all read' > "$C/all.sh"
shell=$(command -v "${SH%% *}")${SH#"${SH%% *}"}
(cd "$H" && env -i HOME="$H" C="$C" PATH="$C/bin" $shell "$C/all.sh" --yes) > "$C/said" 2>&1
grep -qx "all read" "$C/said" || fail "$what: the shell did not get through them"
[ ! -s "$C/ran" ] || fail "$what: it ran $(sed 's|.*/bin/||' "$C/ran" | sort -u | head -n 20 | tr '\n' ' ')"
! grep -q 'not found' "$C/said" || fail "$what: $(grep -m 1 'not found' "$C/said")"
[ -z "$(ls -A "$H")" ] || fail "$what: it left $(ls -A "$H")"
[ "$(tail -n 1 install.sh)" = 'main "$@"; }' ] || fail "$what: the last line is not main and the end of the group"
rm -rf "$C"
pass "$what"
ended
}

installs() {
what="a yes on a terminal installs"
mac; typed y; ends 0
says "Purgatorium 0.28.0, on this computer only. Folder: $H/p9m"; says "port 80 is free"
says "http://p9m.lvh.me"; says "first-password"; says "admin"
asked "^pull ghcr.io/csakaszamok/p9m:0.28.0@$DIGEST\$"
asked "run.ts setup --engine desktop --http 80 --https 443 --api 8081 --addresses 192.168.1.9 --version 0.28.0 --digest $DIGEST --gvisor yes"
order "pull " "run.ts setup" "compose -p p9m up -d" "HostIp"
[ "$(cat "$C/state/browser")" = http://p9m.lvh.me ] || fail "$what: the browser got $(cat "$C/state/browser")"
pass "$what"
what="Enter is a yes"
mac; typed ''; ends 0; says "first-password"; pass "$what"

what="the image's part runs without Docker's socket, network, rights or log"
grep 'run.ts' "$C/state/log" | while read -r call; do
  for o in '--network none' '--log-driver none' '--read-only' '--cap-drop ALL' '--security-opt no-new-privileges' "--mount type=bind,source=$H/p9m,target=/p9m "; do
    case $call in *"$o"*) ;; *) echo "$o" ;; esac
  done
  case $call in *docker.sock*) echo a socket ;; esac
done > "$C/missing"
[ ! -s "$C/missing" ] || fail "$what: $(cat "$C/missing")"
pass "$what"
what="the password is on no command line and in no file but .env"
never first-password
held=$(grep -rl first-password "$H" "$C/state" "$C/work")
[ "$held" = "$H/p9m/.env" ] || fail "$what: $held"
pass "$what"

what="on Linux: the engine, its user and this computer's addresses"
computer; paste --yes; ends 0
asked "run .*--user 1000:1001 .*run.ts setup --engine linux .* --addresses 10.0.0.7,192.168.1.5 "
silent "Go on?"
[ ! -e "$C/state/sudo" ] || fail "$what: sudo ran though gVisor is there"
pass "$what"

what="gVisor missing on Docker Engine: the script of the image, with sudo, before the start"
computer; info 'Ubuntu 24.04.3 LTS' laptop 29.10.2 '' 'runc '
typed y; ends 0; says "sudo bash"
[ "$(cat "$C/state/sudo")" = "bash $H/p9m/install-gvisor.sh" ] || fail "$what: $(cat "$C/state/sudo")"
order "run.ts setup" "info " "compose -p p9m up"
pass "$what"
what="gVisor could not be installed: stops before the start, and the same line goes on"
computer; info 'Ubuntu 24.04.3 LTS' laptop 29.10.2 '' 'runc '; echo 1 > "$C/state/sudo.exit"
paste --yes; ends 1; never ' up '; says "The same line again"
rm "$C/state/sudo.exit"; paste --yes; ends 0; says first-password; pass "$what"
ended
}

install_in_trouble() {
what="port 80 answers on 127.0.0.1 though Docker could publish it: 8080"
computer; echo 80 > "$C/state/listening"; printf 'p71\ncwslrelay\n' > "$C/state/lsof"
paste --yes; ends 0; says "port 80 is taken by wslrelay: using 8080"; says "http://p9m.lvh.me:8080"
asked "run.ts setup .*--http 8080 --https 443 --api 8081 "; pass "$what"
what="a port that Docker cannot take, though nothing answers there: the next one"
mac; echo 80 > "$C/state/unpublishable"
paste --yes; ends 0; says "Docker cannot take port 80: using 8080"; asked "run.ts setup .*--http 8080 "; pass "$what"
what="no port that Docker can take: refused with what it said"
mac; printf '%s\n' 80 8080 8180 8280 > "$C/state/unpublishable"
paste --yes; ends 1; says "ports are not available"; [ ! -e "$H/p9m" ] || fail "$what: the folder was made"; pass "$what"

what="output of the image is text, never run; unknown keys are passed over"
computer; printf '%s\n' 'URL=`touch '"$C"'/ran`$(touch '"$C"'/ran)' "PATH=/nowhere" 'EVIL=x; touch '"$C"'/ran' > "$C/state/setup"; cp "$C/state/setup" "$C/state/show"; echo 'HTTP_PORT=80' >> "$C/state/show"
paste --yes; ends 0; [ ! -e "$C/ran" ] || fail "$what: it ran"
grep -qF '`touch' "$C/out" || fail "$what: the address is not shown as it came"
[ ! -e "$C/state/browser" ] || fail "$what: the browser was given it"
pass "$what"

what="a port open to other computers after the start: stopped"
computer; printf '%s\n' '/p9m-traefik-1 0.0.0.0:80' '/p9m-p9m-1 127.0.0.1:8081' > "$C/state/bindings"
paste --yes; ends 1; says "0.0.0.0:80"; order " up -d" "compose -p p9m stop"; silent first-password; pass "$what"
what="where the services listen cannot be told: stopped"
computer; echo 1 > "$C/state/bindings.exit"
paste --yes; ends 1; order " up -d" "compose -p p9m stop"; pass "$what"
what="open to other computers though the start failed: stopped too"
computer; echo '/p9m-traefik-1 0.0.0.0:80' > "$C/state/bindings"; echo 1 > "$C/state/up.exit"
paste --yes; ends 1; order " up -d" "compose -p p9m stop"; pass "$what"

what="a service that does not get healthy: said by name, and the same line goes on with the same password"
computer; printf '%s\n' 'p9m-login|running|starting|0|unless-stopped' 'traefik|running||0|unless-stopped' > "$C/state/services"
paste --yes; ends 1; says "p9m-login (starting)"; says "The same line again"
rm "$C/state/services"; paste --yes; ends 0; says first-password; pass "$what"
what="a one-shot service that failed: not healthy"
computer; printf '%s\n' 'traefik|running||0|unless-stopped' 'p9m-init|exited||1|no' > "$C/state/services"
paste --yes; ends 1; says "p9m-init (exited)"; pass "$what"

what="no network at the download: nothing was made, and the same line goes on"
computer; echo 1 > "$C/state/pull.exit"
paste --yes; ends 1; says "The same line again"; [ ! -e "$H/p9m" ] || fail "$what: the folder was made"
rm "$C/state/pull.exit"; paste --yes; ends 0; pass "$what"
what="a launcher that came incomplete is not saved"
computer; head -n 40 "$tmp/install.sh" > "$C/state/release"
paste --yes; ends 1; [ ! -e "$H/p9m" ] || fail "$what: the folder was made"; pass "$what"
what="an install cut off, its port taken since: it gets another"
computer; echo 1 > "$C/state/up.exit"; paste --yes; ends 1
rm "$C/state/up.exit" "$C/state/running"; echo 80 > "$C/state/listening"
paste --yes; ends 0; says "http://p9m.lvh.me:8080"; says first-password; pass "$what"
ended
}

command_on_the_path() {
what="run as a file, it saves itself"
computer; echo 1 > "$C/state/download.exit"
tries $SH "$tmp/install.sh" --yes; ends 0; cmp -s "$tmp/install.sh" "$H/p9m/bin/p9m" || fail "$what"; pass "$what"

what=".local/bin not on the PATH: the line to add is printed, no shell file changes"
computer; echo '# mine' > "$H/.profile"; cp "$H/.profile" "$H/.bashrc"; cp "$H/.profile" "$H/.zshrc"
paste --yes; ends 0; says 'export PATH="$HOME/.local/bin:$PATH"'
for f in .profile .bashrc .zshrc; do [ "$(cat "$H/$f")" = '# mine' ] || fail "$what: $f changed"; done
[ "$(ls -A "$H" | tr '\n' ' ')" = ".bashrc .local .profile .zshrc p9m " ] || fail "$what: $(ls -A "$H")"
[ "$(readlink "$H/.local/bin/p9m")" = "$H/p9m/bin/p9m" ] || fail "$what: no link"
pass "$what"
what=".local/bin on the PATH: no such line, and p9m runs from there"
computer; MORE_PATH=":$H/.local/bin"
paste --yes; ends 0; silent 'export PATH='
tries p9m status; ends 0; says "http://p9m.lvh.me"
MORE_PATH=; pass "$what"
what="a p9m of the user's own there is left"
computer; mkdir -p "$H/.local/bin"; echo mine > "$H/.local/bin/p9m"
paste --yes; ends 0; [ "$(cat "$H/.local/bin/p9m")" = mine ] || fail "$what"; says "$H/p9m/bin/p9m"; pass "$what"
ended
}

# The installed command
open_and_start() {
what="the install line again: installed already, opened, the same password"
installed; before=$(cat "$H/p9m/.env")
paste; ends 0; says "installed"; opened; [ "$(cat "$H/p9m/.env")" = "$before" ] || fail "$what: .env changed"; never '^pull'; never 'run.ts setup'; pass "$what"

what="open starts a stopped p9m first"
installed; rm "$C/state/running"
p9m open; ends 0; order " up -d" "pause.mjs start"; says "2 running, 1 asleep"; opened; pass "$what"
what="open leaves a running one alone"
installed; p9m open; ends 0; never ' up '; opened; pass "$what"
what="open where p9m.lvh.me leads elsewhere: no browser"
installed; echo 203.0.113.9 > "$C/state/name"; p9m open; ends 1; says "203.0.113.9"; [ ! -e "$C/state/browser" ] || fail "$what"; pass "$what"

what="start whose port is taken since: by whom, p9m ports, and nothing changes"
installed; rm "$C/state/running"; echo 443 > "$C/state/listening"; printf 'p71\ncnginx\n' > "$C/state/lsof"; before=$(cat "$H/p9m/.env")
p9m start; ends 1; says "443"; says "nginx"; says "p9m ports"; never ' (up|stop)( |$)'; [ "$(cat "$H/p9m/.env")" = "$before" ] || fail "$what: .env changed"; pass "$what"
what="without lsof, ss says who it is"
rm "$C/bin/lsof"; echo "echo 'LISTEN 0 511 0.0.0.0:443 0.0.0.0:* users:((\"apache2\",pid=71,fd=4))'" | stand ss
p9m start; ends 1; says "apache2"; pass "$what"
what="start without a DNS that knows p9m.lvh.me: it runs, at once"
installed; rm "$C/state/running"; : > "$C/state/name"
p9m start; ends 0; says "Purgatorium runs"; order " up -d" "pause.mjs start"; pass "$what"
what="start, not ready: p9m logs is named"
installed; rm "$C/state/running"; echo 502 > "$C/state/page"
p9m start; ends 1; says "no answer"; says "p9m logs"; silent "docker compose"; pass "$what"
what="without curl no port is said to be taken"
installed; rm "$C/state/running" "$C/bin/curl"
p9m start; ends 1; says "curl is missing"; pass "$what"
what="start checks the bindings too"
installed; rm "$C/state/running"; echo '/p9m-traefik-1 0.0.0.0:80' > "$C/state/bindings"
p9m start; ends 1; order " up -d" "compose -p p9m stop"; pass "$what"
for b in '[::]:80' ':::80' ':80' '192.168.1.5:80'; do
  what="a port bound to $b: stopped"
  installed; rm "$C/state/running"; echo "/p9m-traefik-1 $b" > "$C/state/bindings"
  p9m start; ends 1; order " up -d" "compose -p p9m stop"; pass "$what"
done
what="a sandbox that does not start is named"
installed; printf '%s\n' RESUMED=1 FAILED=p9m-k3x9ab > "$C/state/pause-start"
p9m start; ends 0; says "p9m-k3x9ab"; pass "$what"
what="start when the server woke them all by itself: how many run, not that none was woken"
installed; echo RESUMED=0 > "$C/state/pause-start"
p9m start; ends 0; says "2 running, 1 asleep"; silent "woken"; pass "$what"
what="start whose sandboxes cannot be woken: said, and it runs"
installed; echo 1 > "$C/state/pause-start.exit"; echo 'pause: no sandbox is woken' > "$C/state/pause-start.err"; : > "$C/state/pause-start"
p9m start; ends 0; says "could not be woken"; pass "$what"
ended
}

updates() {
what="update: asks once, says there is no way back, then each step by that release's own launcher"
installed; release 0.28.1; release 0.29.2; steps '0.28.0 0.28.1' '0.28.1 0.29.2'
p9m_typed y update; ends 0; at_version 0.29.2; says "no way back"; says 0.28.1
[ "$(grep -c 'Go on?' "$C/out")" = 1 ] || fail "$what: it asked $(grep -c 'Go on?' "$C/out") times"
order "next --installed 0.28.0" "pull ghcr.io/csakaszamok/p9m:0.28.1" "--version 0.28.1 " " up -d" "HostIp" "next --installed 0.28.1" "pull ghcr.io/csakaszamok/p9m:0.29.2" "--version 0.29.2 " " up -d" "next --installed 0.29.2"
never 'run.ts setup .*--gvisor'; grep -q '^ADMIN_PASSWORD=first-password$' "$H/p9m/.env" || fail "$what: the password changed"
for v in 0.28.1 0.29.2; do for f in install.sh SHA256SUMS; do grep -qx "https://github.com/csakaszamok/p9m/releases/download/v$v/$f" "$C/state/curl" || fail "$what: no $v/$f"; done; done
[ ! -e "$C/state/browser" ] || fail "$what: a browser"; pass "$what"
what="update --yes needs no terminal"
installed; release 0.28.1; steps '0.28.0 0.28.1'; p9m update --yes; ends 0; at_version 0.28.1; pass "$what"
what="update without a terminal: refused, nothing changed"
installed; release 0.28.1; steps '0.28.0 0.28.1'; before=$(cat "$H/p9m/.env"); p9m update; ends 1; says "p9m update --yes"; unchanged; pass "$what"
what="no to the update: nothing changed"
p9m_typed n update; ends 0; says "Nothing was changed"; unchanged; pass "$what"
what="update at the newest version: said, not asked"
steps; p9m update; ends 0; says "newest"; silent "Go on?"; unchanged; pass "$what"
what="update without the list of releases: said, nothing changed"
echo 1 > "$C/state/next.exit"; echo 'Could not ask for the list of releases: no network' > "$C/state/next.err"; p9m update --yes; ends 1; says "Could not ask"; says "Nothing was changed"; unchanged; pass "$what"
what="update takes --yes and nothing else"
p9m update --force; ends 2; p9m update 0.29.0; ends 2; unchanged; pass "$what"

what="a script that is not the one of SHA256SUMS: not a line of it runs"
installed; before=$(cat "$H/p9m/.env"); release 0.28.1 "echo ran > $C/ran"; steps '0.28.0 0.28.1'
p9m update --yes; ends 1; says "SHA256SUMS"; says "still at 0.28.0"; [ ! -e "$C/ran" ] || fail "$what: it ran"; unchanged; at_version 0.28.0; pass "$what"
R=$C/state/releases/v0.28.1
for sums in '' "SUM  old-install.sh" "SUM  install.sh.sig" "SUM  install.sh|SUM  install.sh"; do
  what="SHA256SUMS that says \"$(echo "$sums" | cut -c 1-24)\" of install.sh: refused"
  release 0.28.1; echo "$sums" | tr '|' '\n' | sed "s/SUM/$(sum "$R/install.sh")/" > "$R/SHA256SUMS"
  p9m update --yes; ends 1; says "SHA256SUMS"; unchanged; at_version 0.28.0
done; pass "SHA256SUMS without one good line for install.sh: refused"
what="an install.sh of another release, or not whole, with its right sum: refused"
release 0.28.1; sed 's/^P9M_RELEASE=.*/P9M_RELEASE=v0.27.9/' "$tmp/install.sh" > "$R/install.sh"; echo "$(sum "$R/install.sh")  install.sh" > "$R/SHA256SUMS"
p9m update --yes; ends 1; unchanged; at_version 0.28.0
release 0.28.1; head -n 60 "$R/install.sh" > "$R/x"; mv "$R/x" "$R/install.sh"; echo "$(sum "$R/install.sh")  install.sh" > "$R/SHA256SUMS"
p9m update --yes; ends 1; unchanged; at_version 0.28.0; pass "$what"
what="a next version that is none is not looked for"
steps '0.28.0 ../../evil'; : > "$C/state/curl"; p9m update --yes; ends 1; unchanged; ! grep -q evil "$C/state/curl" || fail "$what"; pass "$what"
what="no network at the download of the script: said, nothing changed"
steps '0.28.0 0.28.1'; release 0.28.1; echo 6 > "$C/state/download.exit"; p9m update --yes; ends 1; says "still at 0.28.0"; unchanged; pass "$what"
ended
}

updates_in_trouble() {
what="a step that does not get healthy ends the update, with the version it is at"
installed; for v in 0.28.1 0.29.2; do release $v; done; steps '0.28.0 0.28.1' '0.28.1 0.29.2'
printf '%s\n' 'p9m-login|running|starting|0|unless-stopped' > "$C/state/services"
p9m update --yes; ends 1; says "p9m-login (starting)"; says "is at 0.28.1"; says "p9m update"; never 0.29.2
grep -q '^P9M_VERSION=0.28.1$' "$H/p9m/.env" || fail "$what: .env"; pass "$what"
what="run again it goes on from there, and does not ask again"
rm "$C/state/services"; : > "$C/state/log"; p9m update; ends 0; at_version 0.29.2; order "--version 0.28.1 " " up -d" "--version 0.29.2 "; pass "$what"
what="a start that fails after the new files are there: not that it is at the new version, nor still at the old one"
installed; release 0.28.1; steps '0.28.0 0.28.1'; echo 1 > "$C/state/up.exit"; p9m update --yes; ends 1
between="files in $H/p9m are those of 0.28.1 already, and the services may still be those of 0.28.0"
says "$between"; says "no way back"; says "p9m update goes on"; silent "is at 0.28.1"; silent "still at"; pass "$what"
what="the next p9m update without network says the same: at the download of the command, and at the image"
rm "$C/state/up.exit"; echo 6 > "$C/state/download.exit"; p9m update; ends 1; says "could not be downloaded"; says "$between"; silent "still at"
rm "$C/state/download.exit"; after 'image inspect' 'exit 1'; echo 1 > "$C/state/pull.exit"; p9m update; ends 1; says "The download did not finish"; says "$between"; silent "still at"; pass "$what"
what="the install line goes on with it too, then opens"
installed; release 0.28.1; steps '0.28.0 0.28.1'; echo 1 > "$C/state/up.exit"; p9m update --yes; ends 1; rm "$C/state/up.exit"; rm -f "$C/state/browser"
paste; ends 0; at_version 0.28.1; opened; pass "$what"
what="a newer patch of the version that did not get healthy: it goes there"
installed; echo 1 > "$C/state/up.exit"; for v in 0.28.1 0.28.2; do release $v; done; steps '0.28.0 0.28.1'; p9m update --yes; ends 1
rm "$C/state/up.exit"; steps '0.28.0 0.28.2' '0.28.1 0.28.2'; : > "$C/state/log"; p9m update; ends 0; at_version 0.28.2; never 'version 0.28.1 '; pass "$what"
what="no network at the image of the second step: at the first one's version, and it goes on"
installed; for v in 0.28.1 0.29.2; do release $v; done; steps '0.28.0 0.28.1' '0.28.1 0.29.2'
mv "$C/bin/docker" "$C/bin/docker.real"; echo 'case "$*" in "pull "*0.29.2*) [ -e "$S/net" ] || exit 1 ;; "image inspect"*0.29.2*) exit 1 ;; esac; exec "$0.real" "$@"' | stand docker
p9m update --yes; ends 1; says "still at 0.28.1"; grep -q '^P9M_VERSION=0.28.1$' "$H/p9m/.env" || fail "$what: .env"
touch "$C/state/net"; p9m update --yes; ends 0; at_version 0.29.2; pass "$what"
what="update of a stopped p9m: started, and its sandboxes woken"
installed; rm "$C/state/running"; release 0.28.1; steps '0.28.0 0.28.1'; p9m update --yes; ends 0; order "--version 0.28.1 " " up -d" "pause.mjs start"; at_version 0.28.1; pass "$what"
what="update of a stopped p9m whose port is taken since: said, before anything is changed"
installed; before=$(cat "$H/p9m/.env"); rm "$C/state/running"; echo 443 > "$C/state/listening"; release 0.28.1; steps '0.28.0 0.28.1'
p9m update --yes; ends 1; says 443; says "p9m ports"; never 'run.ts setup'; [ "$(cat "$H/p9m/.env")" = "$before" ] || fail "$what: .env changed"; pass "$what"
what="open to other computers after a step: stopped"
installed; echo '/p9m-traefik-1 0.0.0.0:80' > "$C/state/bindings"; release 0.28.1; steps '0.28.0 0.28.1'; p9m update --yes; ends 1; order " up -d" "compose -p p9m stop"; pass "$what"

what="the install line, a newer version out, no terminal: said, and opened as it is"
installed; before=$(cat "$H/p9m/.env"); release 0.28.1; steps '0.28.0 0.28.1'; paste; ends 0; says "0.28.1 is out"; says "p9m update"; opened; unchanged; pass "$what"
# Not opened: the browser is started behind, and may go with the terminal here before it has written that it was there
what="the install line and a no: opened as it is"
typed n; ends 0; says "Opening the sign-in page"; unchanged; pass "$what"
what="the install line and a yes: updated, then opened"
typed y; ends 0; at_version 0.28.1; says "Opening the sign-in page"; pass "$what"
what="the install line with --yes: updated, then opened"
installed; release 0.28.1; steps '0.28.0 0.28.1'; paste --yes; ends 0; at_version 0.28.1; opened; pass "$what"
what="the install line without network: opened as it is"
installed; before=$(cat "$H/p9m/.env"); echo 1 > "$C/state/next.exit"; paste; ends 0; opened; unchanged; pass "$what"

what="the launcher of a step, in this shell"
installed; release 0.28.1; steps; cp "$C/state/releases/v0.28.1/install.sh" "$H/p9m/bin/next.sh"
tries $SH "$H/p9m/bin/next.sh" --update "$H/p9m"; ends 0; at_version 0.28.1; pass "$what"
what="a step on a folder that is no install: refused"
mkdir "$C/else"; tries $SH "$tmp/install.sh" --update "$C/else"; ends 1; [ -z "$(ls -A "$C/else")" ] || fail "$what"
tries $SH "$tmp/install.sh" --update; ends 1; pass "$what"
ended
}

uninstalls() {
what="uninstall and Enter: containers, networks, images and the command go; volumes and the folder stay"
with_sandboxes; p9m_typed '' uninstall; ends 0
says "2 sandboxes"; says "1 archived sandbox"; says "Type delete"
order "run.ts inventory" "pause.mjs stop" "compose -p p9m stop" "stop p9m-a1 p9m-a1-frps" "rm p9m-a1 p9m-a1-frps" "network rm p9m-a1_default" "compose -p p9m down" "image rm"
left containers "p9m-a1-frps2 postgres"; left networks "bridge p9m-a1_default2 p9m_other home_default"
never '^volume rm'; never '^compose .* down.* (-v|--volumes)'; never 'entrypoint find'; asked '^image rm id-coredns/coredns:1.11.3$'; asked '^image rm id-ghcr.io/traefik/traefik:v3$'
[ "$(cat "$H/p9m/.env")" = "$before" ] && [ -e "$H/p9m/opt/sandboxes/admin/p9m-a1/.x/file" ] || fail "$what: the folder"
[ ! -e "$H/p9m/bin" ] && [ ! -L "$H/.local/bin/p9m" ] && [ ! -e "$C/state/image" ] || fail "$what: the command, its link or the image stays"
says "releases/download/v0.28.0/install.sh | sh"; pass "$what"
what="on Linux the last line removes gVisor"
tail -n 1 "$C/out" | grep -q 'sudo .*runtimes.gvisor.*systemctl reload docker.*rm -rf /opt/gvisor' || fail "$what: $(tail -n 1 "$C/out")"; pass "$what"
what="the install line after it: the same password"
paste --yes; ends 0; says first-password; pass "$what"

what="the look inside: root, but read-only, without a network, and with one right"
for o in '--user 0:0' ',readonly' '--cap-drop ALL --cap-add DAC_OVERRIDE ' '--network none'; do grep 'run.ts inventory' "$C/state/log" | head -n 1 | grep -qF -- "$o" || fail "$what: no $o"; done
! grep 'run.ts inventory' "$C/state/log" | grep -q docker.sock || fail "$what: a socket"; pass "$what"

what="uninstall and delete: just the names of the list, and the folder"
with_sandboxes; p9m_typed delete uninstall; ends 0
left containers "p9m-a1-frps2 postgres"; left networks "bridge p9m-a1_default2 p9m_other home_default"; left volumes "$OTHERS"
[ ! -e "$H/p9m" ] && [ ! -L "$H/.local/bin/p9m" ] && [ ! -e "$C/state/image" ] || fail "$what: left $(ls -A "$H" "$H/p9m")"
[ -d "$H/.local/bin" ] || fail "$what: the user's .local/bin is gone"; pass "$what"

for word in Delete yes 'delete ' ' delete'; do
  what="\"$word\" is not delete: nothing is removed"
  with_sandboxes; p9m_typed "$word" uninstall; ends 1; says "Nothing was removed"; unchanged; left volumes "p9m_sandboxes p9m_p9m_certs p9m-a1_docker_data p9m-b2_docker_data p9m_host_0a1b2c3d4e5f $BASE $OTHERS"
done; pass "Delete, yes and \"delete \" are not delete: nothing is removed"
what="uninstall without a terminal: refused; --yes is no answer to it"
p9m uninstall; ends 1; says "terminal"; unchanged; p9m uninstall --yes; ends 2; p9m uninstall delete; ends 2; unchanged; pass "$what"
what="what there is cannot be listed: nothing is removed"
with_sandboxes; echo 1 > "$C/state/inventory.exit"; p9m_typed delete uninstall; ends 1; says "Nothing was removed"; unchanged
with_sandboxes; echo VOLUME=p9m_sandboxes > "$C/state/inventory"; p9m_typed delete uninstall; ends 1; says "Nothing was removed"; unchanged; pass "$what"

what="a name in the list that is none of ours never gets to docker"
with_sandboxes; printf '%s\n' VOLUME=p9m_host_other VOLUME=p9m_base_other VOLUME=my-db VOLUME=nextcloud_data VOLUME=-f 'VOLUME=*' 'VOLUME=p9m-a1_docker_data my-db' 'VOLUME=$(touch x)' 'CONTAINER=postgres x' CONTAINER=postgres 'CONTAINER=--all' NETWORK=bridge NETWORK=home_default 'EVIL=x' >> "$C/state/inventory"
p9m_typed delete uninstall; ends 0; left volumes "$OTHERS"; left networks "bridge p9m-a1_default2 p9m_other home_default"; left containers "p9m-a1-frps2 postgres"
says "not of this install"; says "p9m_host_other"; says "postgres"; pass "$what"
what="a server with another SANDBOX_PREFIX"
with_sandboxes; sed -i.x s/^PREFIX=.*/PREFIX=box/ "$C/state/inventory"; printf '%s\n' VOLUME=box-c3_docker_data CONTAINER=box-c3 >> "$C/state/inventory"; echo box-c3_docker_data >> "$C/state/volumes"; echo box-c3 >> "$C/state/containers"
p9m_typed delete uninstall; ends 0; left containers "p9m-a1 p9m-a1-frps p9m-a1-frps2 postgres"; ! grep -q box- "$C/state/volumes" || fail "$what: its volume is left"; pass "$what"

what="a volume that Docker does not remove: said, the folder and the command stay, and it goes on"
with_sandboxes; echo 1 > "$C/state/volume-rm.exit"; echo 'Error: volume is in use' > "$C/state/volume-rm.err"
p9m_typed delete uninstall; ends 1; says "volume is in use"; says "p9m uninstall again"; [ -e "$H/p9m/opt/sandboxes/admin/p9m-a1/.x/file" ] && [ -x "$H/p9m/bin/p9m" ] || fail "$what: the folder"
rm "$C/state/volume-rm."*; p9m_typed delete uninstall; ends 0; left volumes "$OTHERS"; [ ! -e "$H/p9m" ] || fail "$what: the folder is left"; pass "$what"
what="a file that cannot be deleted: said, and the command goes on"
with_sandboxes; echo 1 > "$C/state/find.exit"; p9m_typed delete uninstall; ends 1; [ -e "$H/p9m/.env" ] && [ -x "$H/p9m/bin/p9m" ] || fail "$what: the command is gone"
rm "$C/state/find.exit" "$H/p9m/docker-compose.yml"; p9m_typed delete uninstall; ends 0; [ ! -e "$H/p9m" ] || fail "$what: the folder is left"; pass "$what"

what="a folder under another name: not deleted, and nothing is removed"
with_sandboxes; mv "$H/p9m" "$H/mine"; CMD="$H/mine/bin/p9m"; p9m_typed delete uninstall; CMD=; ends 1; says "Nothing was removed"; never '^(rm|volume rm|network rm)'; [ -e "$H/mine/opt" ] || fail "$what"; pass "$what"
what="the home folder in it: not deleted"
with_sandboxes; mkdir "$H/p9m/home"; printf 'HOME=$HOME/p9m/home exec %s "$CMD" uninstall\n' "$SH" > "$C/typed.sh"; on_terminal delete "CMD=$H/p9m/bin/p9m"; ends 1; says "Nothing was removed"; unchanged; pass "$what"
what="a p9m of the user's own in .local/bin stays"
with_sandboxes; rm "$H/.local/bin/p9m"; echo mine > "$H/.local/bin/p9m"; p9m_typed '' uninstall; ends 0; [ "$(cat "$H/.local/bin/p9m")" = mine ] || fail "$what"; pass "$what"
what="uninstall of a stopped p9m with sandboxes that cannot be put to sleep"
with_sandboxes; rm "$C/state/running"; p9m_typed '' uninstall; ends 0; never 'pause.mjs'; left containers "p9m-a1-frps2 postgres"; pass "$what"
what="on Docker Desktop the last line is about its next restart"
mac; paste --yes; ends 0; p9m_typed '' uninstall; ends 0; tail -n 1 "$C/out" | grep -q 'gVisor.*restart' || fail "$what: $(tail -n 1 "$C/out")"; silent sudo; pass "$what"
ended
}

# Docker's project p9m is another folder's: a server of this computer has the same names
whose_project() {
theirs=/srv/server/p9m
for word in '' delete; do
  what="uninstall and \"$word\" where p9m is a server's in another folder: refused by its name, and nothing is removed"
  with_sandboxes; echo $theirs > "$C/state/projects"; p9m_typed "$word" uninstall; ends 1; says $theirs; says "Nothing was removed"; silent "Type delete"; unchanged; never '^compose -p'; all_there; pass "$what"
  what="uninstall and \"$word\", one that came while the question stood there: it is not even stopped"
  with_sandboxes; after 'run.ts inventory' "echo $theirs > \"\$S/projects\""; p9m_typed "$word" uninstall; ends 1; says $theirs; says "Nothing was removed"; unchanged; never '^compose -p'; all_there; pass "$what"
  what="uninstall and \"$word\", one that came during the stop: nothing is removed"
  with_sandboxes; after 'compose -p p9m stop' "echo $theirs > \"\$S/projects\""; p9m_typed "$word" uninstall; ends 1; says $theirs; says "The services were stopped, and nothing was removed"; silent "Nothing was removed"; never '^(rm|stop|volume rm|network rm|image rm|compose .* down)( |$)'; all_there; pass "$what"
  what="uninstall and \"$word\" where Docker does not say whose p9m is: nothing is removed"
  with_sandboxes; echo > "$C/state/projects"; p9m_typed "$word" uninstall; ends 1; says "does not name"; unchanged; all_there
  with_sandboxes; echo 1 > "$C/state/projects.exit"; echo 'Error: the daemon does not answer' > "$C/state/projects.err"; p9m_typed "$word" uninstall; ends 1; says "the daemon does not answer"; says "Nothing was removed"; unchanged; never '^compose -p'; all_there; pass "$what"
done

for w in open start stop status password logs 'ports 8180 8443' 'update --yes'; do
  what="p9m $w where p9m is another folder's: refused"
  installed; release 0.28.1; steps '0.28.0 0.28.1'; before=$(cat "$H/p9m/.env"); echo $theirs > "$C/state/projects"
  p9m $w; ends 1; says $theirs; says "Nothing was changed"; unchanged; never '^compose -p'; never '^run'; [ ! -e "$C/state/browser" ] || fail "$what: a browser"
  rm "$C/state/projects"; echo 1 > "$C/state/projects.exit"; p9m $w; ends 1; says "Nothing was changed"; unchanged; never '^compose -p'; never '^run'
done; pass "every command where p9m is another folder's, or Docker does not say whose: refused, nothing changed"
what="a step of an update, another one came during the download: nothing is changed"
installed; release 0.28.1; steps '0.28.0 0.28.1'; before=$(cat "$H/p9m/.env"); after 'pull ghcr' "echo $theirs > \"\$S/projects\""
p9m update --yes; ends 1; says $theirs; never ' up '; never 'run.ts setup'; [ "$(cat "$H/p9m/.env")" = "$before" ] || fail "$what: .env changed"; pass "$what"
what="the install line where Docker does not say whether there is one: refused"
computer; echo 1 > "$C/state/projects.exit"; paste --yes; refused "nothing was made"
what="its own folder, also by way of a link: not another one"
installed; ln -s "$H/p9m" "$C/link"; printf '%s\n' "$H/p9m" "$C/link" > "$C/state/projects"; p9m stop; ends 0; p9m start; ends 0; pass "$what"
ended
}

# What an uninstall cannot remove, or may not
uninstalls_in_trouble() {
# more LINE...: on the image's list. in_docker KIND PROJECT NAME: one more there, made by that compose project
more() { printf '%s\n' "$@" >> "$C/state/inventory"; }
in_docker() { echo "$3" >> "$C/state/$1"; echo "$2|$3" >> "$C/state/labels"; }
# stays: exit 1, the folder and the command are there, the images too, and nobody says that it is removed
stays() { ends 1; silent "Purgatorium is removed"; [ -e "$H/p9m/opt/sandboxes/admin/p9m-a1/.x/file" ] && [ -x "$H/p9m/bin/p9m" ] || fail "$what: the folder or the command is gone"; never '^image rm'; never 'entrypoint find'; tail -n 1 "$C/out" | grep -q "p9m uninstall again" || fail "$what: the last line is $(tail -n 1 "$C/out")"; }
gone_whole() { ends 0; says "Purgatorium is removed, with"; [ ! -e "$H/p9m" ] || fail "$what: the folder is left"; }

what="a sandbox whose file cannot be read: what Docker has of it goes by its compose project"
unreadable() { # with_sandboxes, and one more
  with_sandboxes; more PROJECT=p9m-a1 PROJECT=p9m-c3 UNREADABLE=p9m-c3
  in_docker containers p9m-c3 p9m-c3; in_docker containers p9m-c3 p9m-c3-frps; in_docker networks p9m-c3 p9m-c3_default; in_docker volumes p9m-c3 p9m-c3_docker_data
  # Its holder has no compose project. Close by, and others'
  echo p9m-c3-holder >> "$C/state/containers"
  in_docker containers p9m-c3x p9m-c3x; in_docker volumes p9m-c3x p9m-c3x_docker_data; in_docker networks p9m-c3x p9m-c3x_default
}
unreadable; p9m_typed delete uninstall; gone_whole
left containers "p9m-a1-frps2 postgres p9m-c3x"; left networks "bridge p9m-a1_default2 p9m_other home_default p9m-c3x_default"; left volumes "$OTHERS p9m-c3x_docker_data"; pass "$what"
what="the same and Enter: its containers and networks go, its volumes stay"
unreadable; p9m_typed '' uninstall; ends 0; left containers "p9m-a1-frps2 postgres p9m-c3x"; ! grep -qx p9m-c3_default "$C/state/networks" && grep -qx p9m-c3_docker_data "$C/state/volumes" || fail "$what"; pass "$what"

what="what a sandbox has under a name that is not its own: left, named with how to remove it, and the folder stays"
with_sandboxes; more PROJECT=p9m-a1; in_docker containers p9m-a1 my-devbox; in_docker containers p9m-a1 p9m-zz; in_docker volumes p9m-a1 nextcloud_photos; in_docker networks p9m-a1 lan
p9m_typed delete uninstall; stays; for l in "docker rm -f my-devbox p9m-zz" "docker volume rm nextcloud_photos" "docker network rm lan"; do says "$l"; done
left containers "p9m-a1-frps2 postgres my-devbox p9m-zz"; left volumes "$OTHERS nextcloud_photos"; left networks "bridge p9m-a1_default2 p9m_other home_default lan"; pass "$what"
what="once that is gone, p9m uninstall gets to its end"
sed -i.x "/my-devbox/d; /p9m-zz/d" "$C/state/containers"; sed -i.x /nextcloud_photos/d "$C/state/volumes"; sed -i.x '/^lan$/d' "$C/state/networks"; : > "$C/state/log"
p9m_typed delete uninstall; gone_whole; pass "$what"
what="the same and Enter: only the volume is no matter"
with_sandboxes; more PROJECT=p9m-a1; in_docker containers p9m-a1 my-devbox; in_docker volumes p9m-a1 nextcloud_photos; p9m_typed '' uninstall; stays; says "docker rm -f my-devbox"; silent "docker volume rm"; pass "$what"
what="a folder with another prefix, which Docker knows: left, and said"
with_sandboxes; more PROJECT=box-c3; in_docker containers box-c3 box-c3; in_docker volumes box-c3 box-c3_docker_data
p9m_typed delete uninstall; stays; says "docker rm -f box-c3"; says "docker volume rm box-c3_docker_data"; says "move that folder out of $H/p9m/opt/sandboxes"; grep -qx box-c3 "$C/state/containers" || fail "$what: it is gone"; pass "$what"
what="a folder with another prefix, of which Docker knows nothing: no matter"
with_sandboxes; more PROJECT=box-c3; p9m_typed delete uninstall; gone_whole; pass "$what"
what="a host folder's volume that a sandbox without a readable file may have had: said"
with_sandboxes; more PROJECT=p9m-c3 UNREADABLE=p9m-c3; echo p9m_host_ffffffffffff >> "$C/state/volumes"; p9m_typed delete uninstall; stays; says "docker volume rm p9m_host_ffffffffffff"; pass "$what"
what="a volume of a folder that HOST_MOUNT_ROOTS had once: named, and the folder and the command stay"
with_sandboxes; echo p9m_host_ffffffffffff >> "$C/state/volumes"; p9m_typed delete uninstall; stays; says "docker volume rm p9m_host_ffffffffffff"; says "stays, with its files"; silent "correct HOST_MOUNT_ROOTS"; silent "move that folder out"
echo "$OTHERS" | tr ' ' '\n' > "$C/state/volumes"; p9m_typed delete uninstall; gone_whole; pass "$what"
what="what others may share or a sandbox elsewhere may need, and is large: named with how to remove it, and no fault"
B6=${BASE%5.100000.100000}6.1.1 B7=${BASE%5.100000.100000}7.1.1
for line in '' UNREADABLE=p9m-c3; do
  with_sandboxes; [ -z "$line" ] || more "$line"; printf '%s\n' p9m-restic-cache "$B6" "$B7" >> "$C/state/volumes"; helper h-mine - "$B7"; p9m_typed delete uninstall; gone_whole
  says "docker volume rm p9m-restic-cache"; says "docker volume rm $B6"; silent "$B7"; silent "$BASE"; left volumes "$OTHERS p9m-restic-cache $B6 $B7"
done; pass "$what"
what="the same and Enter: nothing is said of them, nor where there are none"
with_sandboxes; printf '%s\n' p9m-restic-cache "$B6" p9m_host_ffffffffffff >> "$C/state/volumes"; p9m_typed '' uninstall; ends 0; silent "docker volume rm"
with_sandboxes; p9m_typed delete uninstall; gone_whole; silent "docker volume rm"; pass "$what"
what="HOST_MOUNT_ROOTS that cannot be read: the volumes of its folders that are left are named, with what to do, and nothing else of that form"
with_sandboxes; more ROOTS=unread; printf '%s\n' p9m_host_ffffffffffff "${BASE%5.100000.100000}6.1.1" >> "$C/state/volumes"; p9m_typed delete uninstall; stays
says "docker volume rm p9m_host_ffffffffffff"; says "correct HOST_MOUNT_ROOTS in $H/p9m/.env"; silent p9m_base_sha256; silent "move that folder out"
left volumes "$OTHERS p9m_host_ffffffffffff ${BASE%5.100000.100000}6.1.1"; pass "$what"
what="once it can be read, or they are gone, p9m uninstall gets to its end"
sed -i.x '/^ROOTS=/d' "$C/state/inventory"; more VOLUME=p9m_host_ffffffffffff; p9m_typed delete uninstall; gone_whole; ! grep -q p9m_host_ffffffffffff "$C/state/volumes" || fail "$what: it is left"
with_sandboxes; more ROOTS=unread; p9m_typed delete uninstall; gone_whole; left volumes "$OTHERS"
with_sandboxes; more ROOTS=unread; echo p9m_host_ffffffffffff >> "$C/state/volumes"; p9m_typed '' uninstall; ends 0; silent "docker volume rm"; pass "$what"
what="a folder of sandboxes that cannot be read: said, and the folder stays"
for word in '' delete; do with_sandboxes; more UNREAD=opt/sandboxes/anna; p9m_typed "$word" uninstall; stays; says "$H/p9m/opt/sandboxes/anna"; says "move it out of $H/p9m/opt/sandboxes"; done; pass "$what"
what="a network of Purgatorium's that a container of the user's is in: said, and the folder stays"
with_sandboxes; echo traefik-net > "$C/state/network-left"; printf '%s\n' 'traefik-net my-app' 'traefik-net my-db' 'login-net other' > "$C/state/attached"; p9m_typed delete uninstall; stays; says "docker network rm traefik-net"
for c in my-app my-db; do says "traefik-net is in use by the container $c: first stop it, or: docker network disconnect traefik-net $c"; done; silent login-net; silent "opt/sandboxes"; pass "$what"
what="Docker does not say at the end what it still has: not that all is removed"
with_sandboxes; more PROJECT=p9m-a1; after 'volume rm' 'echo 1 > "$S/volume-ls.exit"'; p9m_typed delete uninstall; ends 1; silent "Purgatorium is removed"; never '^image rm'; never 'entrypoint find'; pass "$what"

# Close by, and others': the measurement of another Purgatorium on this Docker, and a container without the label
others() { helper h-near disk-usage p9m-a1_docker_data2; helper h-other disk-usage box-c3_docker_data box-c3_sandbox_home; helper h-free disk-free; helper h-mine - my-db; }
what="a server that was stopped in the middle of a measurement: its container goes too, and no other one"
with_sandboxes; others; helper h-du disk-usage p9m-a1_sandbox_opt p9m-a1_docker_data; p9m_typed delete uninstall; gone_whole
helpers_left "h-near h-other h-free h-mine"; left volumes "$OTHERS"; order "rm -f -v p9m-a1" "rm -f -v h-du" "volume rm"; pass "$what"
what="the same and Enter: it goes, as it keeps Purgatorium's image, and the volumes stay"
with_sandboxes; others; helper h-du disk-usage p9m-a1_docker_data; p9m_typed '' uninstall; ends 0; says "Purgatorium is removed."
helpers_left "h-near h-other h-free h-mine"; never '^volume rm'; pass "$what"
what="a backup, a copy and a move of system folders that ran on without the server: stopped first, and one that is gone by then is no fault"
with_sandboxes; others; helper h-re restic p9m_sandboxes p9m-a1_docker_data; helper h-co clone p9m-b2_docker_data; helper h-mo system-move p9m_sandboxes; p9m_typed delete uninstall; gone_whole
order "stop -t 20 h-re h-co h-mo" "rm -f -v h-re h-co h-mo" "volume rm"; helpers_left "h-near h-other h-free h-mine"; silent "No such container"; pass "$what"
what="no volume of this install is left in Docker: no helper is touched"
with_sandboxes; others; : > "$C/state/volumes"; p9m_typed delete uninstall; gone_whole; helpers_left "h-near h-other h-free h-mine"; pass "$what"
what="one that Docker cannot remove: named, and the folder and the command stay"
for word in '' delete; do
  with_sandboxes; helper stuck-1 disk-usage p9m-a1_docker_data; p9m_typed "$word" uninstall; stays; says "docker rm -f stuck-1"
  : > "$C/state/helpers"; p9m_typed "$word" uninstall; ends 0; says "Purgatorium is removed"
done; pass "$what"
what="a container of the user's that holds a sandbox's volume: not removed, and said"
with_sandboxes; helper h-mine - p9m-a1_docker_data; p9m_typed delete uninstall; stays; says "p9m-a1_docker_data: volume is in use"; helpers_left h-mine; pass "$what"
what="SANDBOX_PREFIX as the image reads it, however it is written"
for line in 'SANDBOX_PREFIX=box # mine' 'SANDBOX_PREFIX = box' 'export SANDBOX_PREFIX=box'; do
  with_sandboxes; echo "$line" >> "$H/p9m/.env"; sed -i.x 's/^PREFIX=.*/PREFIX=box/' "$C/state/inventory"; more VOLUME=box-c3_docker_data CONTAINER=box-c3; echo box-c3_docker_data >> "$C/state/volumes"; echo box-c3 >> "$C/state/containers"
  p9m_typed delete uninstall; gone_whole; ! grep -q box- "$C/state/volumes" "$C/state/containers" || fail "$what ($line): something of it is left"
done; pass "$what"
what="a prefix that is none: nothing is removed"
for p in '' 'PREFIX=' 'PREFIX=.*' 'PREFIX=p9m|my' 'PREFIX=-p9m' 'PREFIX=P9M'; do
  with_sandboxes; sed -i.x "s/^PREFIX=.*/$p/" "$C/state/inventory"; p9m_typed delete uninstall; ends 1; says "Nothing was removed"; unchanged; all_there
done; pass "$what"

what="the services do not stop: nothing is removed"
for word in '' delete; do with_sandboxes; echo 1 > "$C/state/stop.exit"; p9m_typed "$word" uninstall; ends 1; says "could not be stopped"; says "nothing was removed"; never '^(rm|stop|volume rm|network rm|image rm|compose .* down)( |$)'; all_there; done; pass "$what"
what="what there is cannot be listed any more after the stop: that the services were stopped is said"
with_sandboxes; after 'compose -p p9m stop' 'echo 1 > "$S/inventory.exit"'; p9m_typed delete uninstall; ends 1; says "The services were stopped, and nothing was removed"; silent "Nothing was removed"; all_there; pass "$what"
what="a volume from a compose file of the user's own in the project: it stays, is named, and is no fault"
with_sandboxes; in_docker volumes p9m p9m_mine; in_docker volumes p9m p9m_p9m_web; more VOLUME=p9m_p9m_web; p9m_typed delete uninstall; gone_whole; left volumes "$OTHERS p9m_mine"; says "compose file of your own: the volume p9m_mine"; pass "$what"
what="the same and Enter: nothing is said of it, as all volumes stay"
with_sandboxes; in_docker volumes p9m p9m_mine; p9m_typed "" uninstall; ends 0; silent p9m_mine; pass "$what"
what="a sandbox made while the question stood there: it goes too"
with_sandboxes; echo p9m-new_docker_data >> "$C/state/volumes"; echo p9m-new >> "$C/state/containers"
after 'run.ts inventory' '[ -e "$S/looked" ] || printf "%s\n" CONTAINER=p9m-new VOLUME=p9m-new_docker_data >> "$S/inventory"; touch "$S/looked"'
p9m_typed delete uninstall; gone_whole; ! grep -q p9m-new "$C/state/volumes" "$C/state/containers" || fail "$what: it is left"; pass "$what"
what="deleting the folder follows no link, and goes into nothing that is mounted there"
with_sandboxes; mkdir "$C/photos"; echo 1 > "$C/photos/one"; ln -s "$C/photos" "$H/p9m/opt/photos"; ln -s "$C/photos/one" "$H/p9m/one"; ln -s "$C/photos/one" "$H/p9m/one.yml"
p9m_typed delete uninstall; gone_whole; [ -e "$C/photos/one" ] || fail "$what: the file behind the link is gone"
asked 'bind-recursive=disabled.* --entrypoint find '; asked ' /p9m -xdev '; pass "$what"
what="an image that only a compose file of the user's names stays"
for word in '' delete; do with_sandboxes; echo my-own/tool:1 > "$C/state/own-images"; p9m_typed "$word" uninstall; ends 0; never '^image rm .*my-own'; asked '^image rm id-ghcr.io/traefik/traefik:v3$'; done; pass "$what"
what="an image of two services that stays is named once"
with_sandboxes; echo 1 > "$C/state/image-rm.exit"; p9m_typed delete uninstall; gone_whole
n=$(grep -cF 'the image ghcr.io/csakaszamok/registry:3 stays' "$C/out"); [ "$n" = 1 ] || fail "$what: $n times"; pass "$what"
what="cut off while the folder is deleted: the compose files are still there, and it goes on"
with_sandboxes; for f in local desktop mine; do echo 'services: {}' > "$H/p9m/docker-compose.$f.yml"; done; echo 'services: {}' > "$H/p9m/my.yaml"
after 'entrypoint find' 'exit 1'; p9m_typed delete uninstall; ends 1
[ "$(ls -A "$H/p9m" | LC_ALL=C sort | tr '\n' ' ')" = ".env bin docker-compose.desktop.yml docker-compose.local.yml docker-compose.mine.yml docker-compose.yml my.yaml " ] || fail "$what: there is $(ls -A "$H/p9m")"
mv "$C/bin/docker.real" "$C/bin/docker"; p9m_typed delete uninstall; gone_whole; pass "$what"
what="the same with compose files whose names find would take for patterns"
with_sandboxes; for f in 'a[b].yml' 'c*d.yml' 'e\f.yaml' 'g?h.yml'; do echo 'services: {}' > "$H/p9m/$f"; done
after 'entrypoint find' 'exit 1'; p9m_typed delete uninstall; ends 1
for f in 'a[b].yml' 'c*d.yml' 'e\f.yaml' 'g?h.yml'; do [ -e "$H/p9m/$f" ] || fail "$what: $f is gone"; done
mv "$C/bin/docker.real" "$C/bin/docker"; p9m_typed delete uninstall; gone_whole; pass "$what"
what="cut off with a compose file of the user's in a subfolder, which is gone by then: it goes on all the same"
for word in '' delete; do
  with_sandboxes; mkdir "$H/p9m/my"; echo 'services: {}' > "$H/p9m/my/extra.yml"; sed -i.x 's|^COMPOSE_FILE=.*|&:my/extra.yml|' "$H/p9m/.env"; rm "$H/p9m/.env.x"
  after 'entrypoint find' 'exit 1'; p9m_typed delete uninstall; ends 1; [ ! -e "$H/p9m/my" ] || fail "$what: the subfolder is there"
  mv "$C/bin/docker.real" "$C/bin/docker"; p9m_typed "$word" uninstall; ends 0; says "Purgatorium is removed"; [ -z "$word" ] || [ ! -e "$H/p9m" ] || fail "$what: the folder is left"
done; pass "$what"
what="that file is gone, and there are containers: nothing is removed, and it is said"
with_sandboxes; sed -i.x 's|^COMPOSE_FILE=.*|&:my/extra.yml|' "$H/p9m/.env"; rm "$C/state/running"; p9m_typed delete uninstall; ends 1; says "my/extra.yml: no such file"; says "nothing was removed"; all_there; pass "$what"
what="a network of the project is left, and no container: compose down is asked all the same"
with_sandboxes; rm "$C/state/running" "$C/state/made"; echo traefik-net > "$C/state/network-left"; p9m_typed delete uninstall; never '^compose .* stop'; asked '^compose -p p9m down'; stays; pass "$what"
what="Docker does not say whether the project has a container: they are stopped all the same"
with_sandboxes; after 'config --images' 'echo 1 > "$S/ps.exit"'; p9m_typed delete uninstall; ends 1; asked '^compose -p p9m stop$'; says "nothing was removed"; all_there; pass "$what"
ended
}

stop_and_password() {
what="stop: the sandboxes first, and how many"
installed; p9m stop; ends 0; order "pause.mjs stop" "compose -p p9m stop"; says "2 sandboxes"; pass "$what"
what="stop when it is stopped"
p9m stop; ends 0; says "does not run"; pass "$what"
what="stop with sandboxes that cannot be put to sleep: said, and the services stop"
installed; echo 1 > "$C/state/pause-stop.exit"; echo 'pause: p9m-login does not answer' > "$C/state/pause-stop.err"; : > "$C/state/pause-stop"
p9m stop; ends 1; says "go on running"; order "pause.mjs stop" "compose -p p9m stop"; pass "$what"

what="stop when the services do not stop: the sandboxes are woken again"
installed; echo 1 > "$C/state/stop.exit"
p9m stop; ends 1; order "pause.mjs stop" "compose -p p9m stop" "pause.mjs start"; says "could not be stopped"; pass "$what"
what="stop names a sandbox that was still busy"
installed; printf '%s\n' PAUSED=1 FAILED=p9m-k3x9ab > "$C/state/pause-stop"
p9m stop; ends 0; says "1 sandbox put to sleep"; says "p9m-k3x9ab"; says "backup"; says "p9m start starts it again"; pass "$what"
what="stop when the only one was still busy: not that none had to be put to sleep"
installed; printf '%s\n' PAUSED=0 FAILED=p9m-k3x9ab > "$C/state/pause-stop"
p9m stop; ends 0; silent "had to be"; says "no sandbox was put to sleep"; says "p9m-k3x9ab"; pass "$what"

what="password: .env, then the login service, then everyone out"
installed; p9m password; ends 0; says new-password; order "run.ts password" "compose -p p9m up -d p9m-login" "sign-out-all.mjs"; never new-password; pass "$what"
what="password when the sign-out fails: the password is shown, and that sessions go on"
installed; echo 1 > "$C/state/sign-out-all.exit"
p9m password; ends 1; says new-password; says "still signed in"; pass "$what"
what="password: everyone is signed out though the sign-in page does not answer, and without DNS"
installed; echo 502 > "$C/state/page"; : > "$C/state/name"
p9m password; ends 0; says new-password; asked "sign-out-all.mjs"; pass "$what"
what="password when the login service does not come up: shown, and that the old one may count"
installed; mv "$C/bin/docker" "$C/bin/docker.real"
echo 'case "$*" in *"up -d p9m-login") echo "p9m-login|running|starting|0|unless-stopped" > "$S/services" ;; esac; exec "$0.real" "$@"' | stand docker
p9m password; ends 1; says "p9m-login (starting)"; says new-password; says "the old password may still count"; never 'sign-out-all'; pass "$what"
what="password checks the bindings too: stopped, and the password is shown"
installed; echo '/p9m-p9m-1 0.0.0.0:8081' > "$C/state/bindings"
p9m password; ends 1; order "up -d p9m-login" "compose -p p9m stop"; says new-password; says "0.0.0.0:8081"; says "run p9m password again"; pass "$what"
what="password with an open port, and services that do not stop: not that they are stopped"
installed; echo '/p9m-p9m-1 0.0.0.0:8081' > "$C/state/bindings"; echo 1 > "$C/state/stop.exit"
p9m password; ends 1; says new-password; says "could not be stopped"; says "Nobody was signed out"; silent "is stopped"; pass "$what"
what="password on a stopped p9m starts it first: only then can it sign everyone out"
installed; rm "$C/state/running"
p9m password; ends 0; order " up -d" "run.ts password" "sign-out-all.mjs"; pass "$what"
ended
}

ports_and_the_rest() {
what="ports: writes them, starts with them, says what has to be fetched again"
installed; p9m ports 8180 8443; ends 0; order "run.ts ports --http 8180 --https 8443 --api 8081" " up -d"; says "http://p9m.lvh.me:8180"; says "SSH settings"; says "project links"; pass "$what"
what="ports: the API's port goes along where it is taken"
installed; rm "$C/state/running"; echo 8081 > "$C/state/listening"
p9m ports 80 443; ends 0; asked "run.ts ports --http 80 --https 443 --api 8181"; pass "$what"
what="ports: the API does not go to a port that Purgatorium has until now"
installed; p9m ports 8181 8443; ends 0
# Traefik runs, and the API's container does not: another program took its port
printf '8181\n8443\n' > "$C/state/running"; echo 8081 > "$C/state/listening"
p9m ports 80 443; ends 0; asked "run.ts ports --http 80 --https 443 --api 8281"; pass "$what"
what="ports: the one that the API has: refused, nothing changed"
installed; before=$(cat "$H/p9m/.env")
p9m ports 8080 8081; ends 1; says "8081"; p9m ports 8081 8443; ends 1; says "8081"
never ' (up|stop)( |$)'; never 'run.ts ports'; [ "$(cat "$H/p9m/.env")" = "$before" ] || fail "$what: .env changed"; pass "$what"
what="ports: one that is taken, no number, none: refused, nothing changed"
installed; echo 8080 > "$C/state/listening"; before=$(cat "$H/p9m/.env")
p9m ports 8080 8443; ends 1; says 8080; p9m ports 80 80; ends 1
for bad in '80' '80 x' '0 443' '80 70000' '080 443' '80 443 8081' ''; do p9m ports $bad; ends 2; says "p9m ports 8080 8443"; done
never ' (up|stop)( |$)'; never 'run.ts ports'; [ "$(cat "$H/p9m/.env")" = "$before" ] || fail "$what: .env changed"; pass "$what"

what="status"
installed; echo NEXT=0.28.1 > "$C/state/next"
p9m status; ends 0; says "0.28.0 runs"; says http://p9m.lvh.me; says "2 running, 1 asleep"; says "0.28.1"; asked "--network bridge .*run.ts next --installed 0.28.0"; silent first-password; pass "$what"
what="status: the newest one, and no network"
rm "$C/state/next"; p9m status; ends 0; says "newest"
echo 1 > "$C/state/next.exit"; echo 'Could not ask for the list of releases: no network' > "$C/state/next.err"; p9m status; ends 0; says "Could not ask"; silent newest; pass "$what"
what="status during an update that did not get to its end: the version of the files, not that it runs"
installed; release 0.28.1; steps '0.28.0 0.28.1'; echo 1 > "$C/state/up.exit"; p9m update --yes; ends 1; rm "$C/state/up.exit"
for run in yes ''; do
  [ -n "$run" ] || rm "$C/state/running"
  p9m status; ends 0; says "The files in $H/p9m are those of 0.28.1 already, and the services may still be those of 0.28.0"; says "p9m update goes on"; silent "0.28.1 runs"; silent "0.28.1 is stopped"; silent newest
  if [ -n "$run" ]; then says "Purgatorium runs"; else says "Purgatorium is stopped"; fi
done; pass "$what"
installed
what="status: stopped, and not well"
rm "$C/state/running"; : > "$C/state/log"; p9m status; ends 0; says "is stopped"; never 'pause.mjs count'
touch "$C/state/running"; echo 'p9m-login|running|unhealthy|0|unless-stopped' > "$C/state/services"; p9m status; ends 0; says "p9m-login (unhealthy)"; pass "$what"

what="logs"
installed; p9m logs; ends 0; says "a line"; pass "$what"

what="names of the user's shell count for nothing, and the password gets into no program's environment"
installed; rm "$C/state/running"
tries NET=host PASSWORD=x out=x URL=x AS=0 UP=yes LEFT=x $SH "$H/p9m/bin/p9m" open; ends 0; opened
tries NET=host PASSWORD=x out=x URL=x AS=0 UP=yes LEFT=x $SH "$H/p9m/bin/p9m" password; ends 0; says new-password
never '--network host'; [ ! -e "$C/state/leaks" ] || fail "$what: $(sort -u "$C/state/leaks")"; pass "$what"

what="compose takes nothing from the shell in place of .env"
installed; tries HTTP_PORT=1 COMPOSE_FILE=/evil.yml COMPOSE_PROFILES=x $SH "$H/p9m/bin/p9m" start; ends 0
tail -n 1 "$C/state/compose-env" | grep -qxF "||$H/p9m" || fail "$what: $(tail -n 1 "$C/state/compose-env")"; pass "$what"

what="help, and a word it does not know"
p9m help; ends 0; for w in open password start stop status ports logs update uninstall 'sbx .'; do says "p9m $w"; done
p9m nonsense; ends 2; says "nonsense"; p9m stop now; ends 2; pass "$what"
what="the command without its folder's .env: said"
installed; rm "$H/p9m/.env"; p9m start; ends 1; says "install line"; never ' (up|stop)( |$)'; pass "$what"

what="a release line that nobody filled in: refused"
computer; tries $SH "$repo/install.sh" --yes; refused "releases"
ended
}

folder_in_a_sandbox() {
what="sbx: only with a dot, and how to use it"
project
for bad in '' '..' '. .' '. --readonly' '--readonly .' "/tmp" 'claude'; do : > "$C/state/log"; p9m sbx $bad; ends 2; says "p9m sbx ."; [ ! -s "$C/state/log" ] || fail "$what: docker was called"; done; pass "$what"
what="sbx without a terminal: refused"
project; (cd "$P" && p9m sbx .; echo "$code" > "$C/state/code"); code=$(cat "$C/state/code"); ends 1; says "terminal"; nothing_made; pass "$what"

what="sbx, a new one: asked, allowed, the services started with it, made, kept awake and opened, with the shell's own exit status"
desktop_project; echo "$AWAKE"'; awake_times 1; echo "in: $*"; exit 7' > "$C/state/session"
in_folder "$P" y; ends 7; says "may read and CHANGE the files in $P"; says "sandbox p9m-k3x9ab, http://p9m.lvh.me/?open=p9m-k3x9ab"
[ ! -e "$C/state/hints" ] || fail "$what: Docker's adverts are on: $(sort -u "$C/state/hints")"; says "a new one takes 2 to 4 minutes"
order "run.ts folder --os macos --path $P --home $H --p9m $H/p9m --docker /mnt/ssd/docker" "sbx.mjs find --source $P" "run.ts allow --source $P --p9m $H/p9m --docker /mnt/ssd/docker" " up -d" "HostIp" "sbx.mjs create --source $P" "sbx.mjs shell p9m-k3x9ab" "exec -i -t p9m-k3x9ab docker exec -it -u dev -w /mnt/workspace workspace bash -l"
asked 'sbx.mjs awake p9m-k3x9ab$'; never 'readonly$'; never 'run.ts root'; silent fstab; [ ! -e "$C/state/sudo" ] || fail "$what: sudo ran"
grep -qxF "HOST_MOUNT_ROOTS=$P" "$H/p9m/.env" || fail "$what: $(grep HOST_MOUNT "$H/p9m/.env")"
cmp "$C/state/tty-before" "$C/state/tty-after" || fail "$what: the terminal is not as before"; no_keeper; pass "$what"
what="sbx again: the same one, without a question"
: > "$C/state/log"; rm "$C/state/session"
in_folder "$P" ''; ends 0; says p9m-k3x9ab; silent "Go on?"; order "sbx.mjs find" "sbx.mjs wake p9m-k3x9ab" "sbx.mjs shell p9m-k3x9ab" "exec -i -t p9m-k3x9ab "; never 'run.ts allow'; never ' up( |$)'; never 'sbx.mjs create'; pass "$what"
what="sbx through a link: the folder it leads to, so the same sandbox"
ln -s "$P" "$H/link"; : > "$C/state/log"; in_folder "$H/link" ''; ends 0; asked "sbx.mjs wake p9m-k3x9ab"; never 'sbx.mjs create'; pass "$what"

what="sbx read-only"
project; in_folder "$P" r; ends 0; asked "sbx.mjs create --source .* --readonly\$"; [ ! -e "$C/state/sudo" ] || fail "$what: sudo ran"; cmp -s "$C/state/fstab" "$C/state/fstab-before" || fail "$what: fstab"; pass "$what"
what="sbx again, read-only: said, and how it is mounted does not matter"
: > "$C/state/log"; in_folder "$P" ''; ends 0; says "p9m-k3x9ab has this folder read-only"; asked 'sbx.mjs wake p9m-k3x9ab'; never 'run.ts root'; silent nosuid; pass "$what"
for no in '' n x; do
  what="sbx, answered \"$no\": nothing is made"
  project; in_folder "$P" "$no"; ends 1; says "Nothing was made"; nothing_made; pass "$what"
done

what="sbx in a folder with two: listed, and the one that is typed"
desktop_project; printf '%s\n' "p9m-a1 $P" "p9m-b2 $P" "p9m-c3 $P/x" > "$C/state/boxes"
in_folder "$P" 2; ends 0; says "1  p9m-a1"; says "2  p9m-b2"; silent p9m-c3; asked "sbx.mjs wake p9m-b2"; never "wake p9m-a1"; pass "$what"
what="sbx in a folder with two: Enter, or what is none of them, opens none"
for no in '' 0 3 p9m-c3; do : > "$C/state/log"; in_folder "$P" "$no"; ends 1; never 'sbx.mjs (wake|create|awake)'; done; pass "$what"

what="sbx in a folder that is gone"
project; mkdir "$H/gone"; printf 'cd "%s/gone" && rmdir "%s/gone" && exec %s "%s/p9m/bin/p9m" sbx .\n' "$C/h" "$C/h" "$SH" "$C/h" > "$C/typed.sh"; ln -s "$H" "$C/h"
on_terminal ''; ends 1; says "is gone"; nothing_made; never 'run.ts folder'; pass "$what"
what="sbx in a folder with a line break in its name: refused, and not taken for the one without"
project; mkdir "$H/shop" "$H/shop
"; in_folder "$H/shop
" y; ends 1; says "control character"; never 'run.ts folder'; nothing_made; pass "$what"
what="sbx in a folder whose name is no UTF-8, so Docker would get another: refused before anything is changed"
project; rm "$C/state/running"; echo "SOURCE=$P?" > "$C/state/folder"; in_folder "$P" "y
y"; ends 1; says "UTF-8"; silent "Go on?"; never 'sbx.mjs'; nothing_made; pass "$what"
what="sbx in a folder that the image refuses: its words, and nothing more"
project; echo 2 > "$C/state/folder.exit"; echo 'X is your home folder' > "$C/state/folder.err"; : > "$C/state/folder"
in_folder "$P" y; ends 1; says "X is your home folder"; silent "Go on?"; never 'sbx.mjs'; nothing_made; pass "$what"
what="sbx as root through sudo: refused, the home would be root's"
project; echo 'echo 0' | stand id; printf 'cd "%s" && SUDO_USER=anna exec %s "%s/p9m/bin/p9m" sbx .\n' "$C/h" "$SH" "$C/h" > "$C/typed.sh"; ln -s "$H" "$C/h"
on_terminal y; ends 1; says "without sudo"; nothing_made; pass "$what"

what="sbx while p9m is stopped: started first"
desktop_project; rm "$C/state/running"; in_folder "$P" y; ends 0; order " up -d" "pause.mjs start" "sbx.mjs find" "run.ts allow" " up -d" "sbx.mjs create"; pass "$what"
what="sbx, and what the folder has cannot be told: no second one is made"
desktop_project; echo 1 > "$C/state/sbx-find.exit"; echo 'sbx: no answer' > "$C/state/sbx-find.err"; in_folder "$P" y; ends 1; says "sbx: no answer"; nothing_made; pass "$what"
what="sbx, a wake that is refused: said, and nothing is opened"
desktop_project; echo "p9m-a1 $P" > "$C/state/boxes"; echo 1 > "$C/state/sbx-wake.exit"; echo 'sbx: it is locked' > "$C/state/sbx-wake.err"
in_folder "$P" ''; ends 1; says "it is locked"; never 'sbx.mjs (awake|shell)'; nothing_made; pass "$what"
ended
}

folder_in_trouble() {
what="sbx, the services do not start with the new folder: what stands, how to take it back, and the same line goes on"
desktop_project; echo 1 > "$C/state/up.exit"
in_folder "$P" y; ends 1; never 'sbx.mjs create'; says "HOST_MOUNT_ROOTS"; says "p9m start"; says "p9m sbx . again"
rm "$C/state/up.exit"; : > "$C/state/log"; in_folder "$P" y; ends 0; order "run.ts allow" " up -d" "sbx.mjs create" "exec -i -t"
[ "$(grep HOST_MOUNT "$H/p9m/.env")" = "HOST_MOUNT_ROOTS=$P" ] || fail "$what: $(grep HOST_MOUNT "$H/p9m/.env")"; pass "$what"
what="sbx, allowed in a run that was cut off before the start: the services get it now"
desktop_project; echo "HOST_MOUNT_ROOTS=$P" >> "$H/p9m/.env"; in_folder "$P" y; ends 0; order " up -d" "sbx.mjs create"; pass "$what"
what="sbx, a create that is refused: why, what stands, and the same line goes on"
desktop_project; echo 1 > "$C/state/sbx-create.exit"; echo 'sbx: the limit is reached' > "$C/state/sbx-create.err"
in_folder "$P" y; ends 1; says "the limit is reached"; says "HOST_MOUNT_ROOTS"; says "p9m sbx . again"; never 'sbx.mjs (awake|shell)'; no_keeper; pass "$what"
what="sbx, a terminal that does not open: said, and nothing keeps the sandbox awake"
desktop_project; echo 1 > "$C/state/sbx-shell.exit"; echo 'sbx: it did not come up' > "$C/state/sbx-shell.err"
in_folder "$P" y; ends 1; says "it did not come up"; says "p9m sbx ."; never '^exec '; no_keeper; pass "$what"
what="sbx, words for the terminal that are not of this sandbox: not run"
desktop_project; printf 'ARG=%s\n' run -v /:/x evil > "$C/state/sbx-shell"
in_folder "$P" y; ends 1; never '^run -v'; no_keeper; pass "$what"
what="sbx on qemu: its longer words come whole"
desktop_project; printf 'ARG=%s\n' exec -i -t p9m-k3x9ab p9m-vm-exec -t -i -- docker exec 'a b' '$(touch x)' > "$C/state/sbx-shell"; echo 'printf "<%s>" "$@"; echo' > "$C/state/session"
in_folder "$P" y; ends 0; says '<exec><-i><-t><p9m-k3x9ab><p9m-vm-exec><-t><-i><--><docker><exec><a b><$(touch x)>'; pass "$what"
ended
}

folder_kept_awake() {
what="sbx: kept awake as long as the terminal is open, each time after what it was told"
desktop_project; echo "$AWAKE"'; awake_times 3' > "$C/state/session"
in_folder "$P" y; ends 0; no_keeper; [ "$(grep -cx 5 "$C/state/slept")" -ge 8 ] || fail "$what: only $(grep -c . "$C/state/slept") times 5 s for 2 rounds of 20"; pass "$what"
what="sbx on Linux: the same"
project; echo "$AWAKE"'; awake_times 2' > "$C/state/session"
in_folder "$P" r; ends 0; no_keeper; pass "$what"
what="sbx on Linux, p9m killed with -9: the same as on a Mac"
project; echo "$AWAKE"'; awake_times 1; kill -9 "$(cat "$S/pid")"; exit 0' > "$C/state/session"
in_folder "$P" r; ends 137; no_keeper; [ "$(asked_awake)" -le 2 ] || fail "$what: asked $(asked_awake) times"; pass "$what"
what="sbx: a longer time to the next round is waited for"
desktop_project; echo NEXT=900 > "$C/state/sbx-awake"; echo "$AWAKE"'; awake_times 1; i=0; while [ $i -lt 15 ]; do tick; i=$((i + 1)); done' > "$C/state/session"
in_folder "$P" y; ends 0; [ "$(asked_awake)" = 1 ] || fail "$what: asked $(asked_awake) times"; pass "$what"
what="sbx: a sandbox that fell asleep is asked again after 20 s, and not woken"
desktop_project; echo 1 > "$C/state/sbx-awake.exit"; echo "$AWAKE"'; awake_times 3' > "$C/state/session"
in_folder "$P" y; ends 0; never 'sbx.mjs wake'; [ "$(grep -cx 5 "$C/state/slept")" -ge 8 ] || fail "$what: not 20 s between"; no_keeper; pass "$what"

# The shell p9m was called in stays, so no hangup of the terminal helps
what="sbx, p9m killed with -9: at most one round more, and no process is left"
desktop_project; echo "$AWAKE"'; awake_times 2; grep -c "sbx.mjs awake" "$S/log" > "$S/at-kill"; kill -9 "$(cat "$S/pid")"; exit 0' > "$C/state/session"
echo 'i=0; while ps -Aww -o args= | grep -F "${S%/state}/" | grep -q "__awak[e]"; do i=$((i + 1)); [ $i -lt 300 ] || { echo "still there"; break; }; tick; done' > "$C/state/then"
in_folder "$P" y; ends 137; silent "still there"; no_keeper
[ "$(asked_awake)" -le $(($(cat "$C/state/at-kill") + 1)) ] || fail "$what: asked $(asked_awake) times, $(cat "$C/state/at-kill") before"; pass "$what"
what="sbx, p9m killed with -9 while the terminal opens: the same"
desktop_project; mv "$C/bin/docker" "$C/bin/docker.real"
echo 'case "$*" in *"sbx.mjs shell"*) kill -9 "$(cat "$S/pid")"; exit 1 ;; esac; exec "$0.real" "$@"' | stand docker
in_folder "$P" y; ends 137; no_keeper; [ "$(asked_awake)" -le 2 ] || fail "$what: asked $(asked_awake) times"; pass "$what"
what="sbx, the window is closed: no process is left"
desktop_project; echo "$AWAKE"'; awake_times 1; p=$$; while [ "$(ps -o comm= -p "$p")" != script ]; do p=$(ps -o ppid= -p "$p" | tr -d " "); done; kill -9 "$p"; i=0; while [ $i -lt 100 ]; do i=$((i + 1)); tick; done' > "$C/state/session"
in_folder "$P" y; no_keeper
i=0; while ps -Aww -o args= | grep -F "$C/" | grep -q 'sbx \.$'; do i=$((i + 1)); [ $i -lt 300 ] || fail "$what: p9m itself is still there"; "$tmp/tools/sleep" 0.1; done; pass "$what"
what="sbx: a process that is not the parent keeps nothing awake, as one that has a dead p9m's number"
desktop_project; printf 'exec %s "$CMD" __awake p9m-a1 1\n' "$SH" > "$C/typed.sh"
on_terminal '' "CMD=$H/p9m/bin/p9m"; ends 0; [ "$(asked_awake)" = 0 ] || fail "$what: asked"; pass "$what"
what="sbx: a terminal left in disorder is put right"
desktop_project; echo 'stty raw -echo; exit 137' > "$C/state/session"
in_folder "$P" y; ends 137; cmp "$C/state/tty-before" "$C/state/tty-after" || fail "$what"; pass "$what"
what="sbx, a program that was cut off had the whole screen and the mouse: both are given back, and not after a usual end"
back=$(printf '\033[?1047l\033[?25h\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[0m'); says "$back"
echo 'exit 7' > "$C/state/session"; in_folder "$P" ''; ends 7; silent "$back"; pass "$what"
ended
}

# Docker Engine: a folder that a sandbox may change has to be mounted nosuid,nodev
folder_mounted() {
what="sbx on Docker Engine: the line for fstab is shown and asked for, then mounted and added, once"
project; in_folder "$P" "y
y"; ends 0
line=$(fstab_line "$(p_in_fstab)"); says "$line"; says "umount"
{ cat "$C/state/fstab-before"; printf '%s\n' "$line"; } | cmp - "$C/state/fstab" || fail "$what: $(cat "$C/state/fstab")"
[ "$(mounted)" = 1 ] || fail "$what: $(cat "$C/state/mounts")"; head -n 1 "$C/state/sudo" | grep -qxF "mount -o bind,nosuid,nodev $P $P" || fail "$what: $(cat "$C/state/sudo")"
order "run.ts root --source $P --p9m $H/p9m --docker /mnt/ssd/docker" "run.ts allow" "sbx.mjs create --source $P"; never 'readonly$'; pass "$what"
what="sbx on Docker Engine, mounted already: not asked, no sudo"
rm "$C/state/boxes" "$C/state/sudo"; in_folder "$P" y; ends 0; silent "none bind"; [ ! -e "$C/state/sudo" ] || fail "$what: sudo ran"; never 'readonly$'; pass "$what"
what="sbx, the line is there and the mount is not: mounted, and no second line"
project; fstab_line "$(p_in_fstab)" >> "$C/state/fstab"; cp "$C/state/fstab" "$C/state/fstab-before"
in_folder "$P" "y
y"; ends 0; [ "$(mounted)" = 1 ] || fail "$what: not mounted"; cmp "$C/state/fstab" "$C/state/fstab-before" || fail "$what: fstab changed"; pass "$what"
what="sbx, the mount is there and the line is not: the line, and no second mount"
project; at=$(p_in_fstab); printf '%s\n' "90 22 8:1 $at $at rw,nosuid,nodev,relatime shared:1 - ext4 /dev/sda1 rw" >> "$C/state/mounts"
in_folder "$P" "y
y"; ends 0; [ "$(mounted)" = 1 ] || fail "$what: mounted twice"; [ "$(tail -n 1 "$C/state/fstab")" = "$(fstab_line "$at")" ] || fail "$what: no line"; pass "$what"
what="sbx in a folder on a disk that is mounted nosuid,nodev: nothing to do"
project; at=$(printf '%s' "$H" | sed 's/ /\\040/g'); printf '%s\n' "91 22 8:9 / $at rw,nosuid,nodev,relatime - ext4 /dev/sdb1 rw" >> "$C/state/mounts"
in_folder "$P" y; ends 0; silent "none bind"; [ ! -e "$C/state/sudo" ] || fail "$what: sudo ran"; pass "$what"

for no in '' n; do
  what="sbx, answered \"$no\" to the mount: nothing is changed"
  project; in_folder "$P" "y
$no"; ends 1; says "Nothing was made"; nothing_made; pass "$what"
done
what="sbx, read-only in place of the mount"
project; in_folder "$P" "y
r"; ends 0; asked 'sbx.mjs create .* --readonly$'; [ ! -e "$C/state/sudo" ] || fail "$what: sudo ran"; cmp -s "$C/state/fstab" "$C/state/fstab-before" || fail "$what: fstab"; pass "$what"

what="sbx, no sudo here: said, and read-only is offered"
project; rm "$C/bin/sudo"; only_read "no sudo"
what="sbx, a line of fstab's own for that folder: it stays, and read-only is offered"
project; printf '%s\n' "/dev/sdc1 $(p_in_fstab) ext4 defaults 0 2" >> "$C/state/fstab"; cp "$C/state/fstab" "$C/state/fstab-before"; only_read "has a line"
what="sbx, the folder is a disk of its own: its own options are named, and read-only is offered"
project; printf '%s\n' "91 22 8:9 / $(p_in_fstab) rw,relatime - ext4 /dev/sdb1 rw" >> "$C/state/mounts"; only_read "mount of its own"
what="sbx, a disk is mounted in the folder: said, and read-only is offered"
project; printf '%s\n' "91 22 8:9 / $(p_in_fstab)/data rw,relatime - ext4 /dev/sdb1 rw" >> "$C/state/mounts"; only_read "$P/data"
what="sbx, a wider folder is allowed, which is not mounted so: named, and read-only is offered"
project; echo "ROOT=/srv/all" > "$C/state/root"; only_read "/srv/all"
what="sbx, a wider folder is allowed and mounted so: nothing to do, and the folder's own mount counts for nothing"
project; echo "ROOT=/srv/all" > "$C/state/root"; echo '91 22 8:9 / /srv rw,nosuid,nodev,relatime - ext4 /dev/sdb1 rw' >> "$C/state/mounts"
in_folder "$P" y; ends 0; silent "none bind"; [ ! -e "$C/state/sudo" ] || fail "$what: sudo ran"; pass "$what"

what="sbx, sudo is refused: nothing was changed"
project; echo 1 > "$C/state/sudo.exit"; in_folder "$P" "y
y"; ends 1; says "was not mounted"; rm "$C/state/sudo"; nothing_made; pass "$what"
what="sbx, mounted without the two options: said, and how to undo it"
project; : > "$C/state/mount.plain"; in_folder "$P" "y
y"; ends 1; says "sudo umount "; never 'run.ts allow'; cmp -s "$C/state/fstab" "$C/state/fstab-before" || fail "$what: fstab changed"; pass "$what"
what="sbx, the line cannot be added: the mount stays, how to undo it, and the same line goes on"
project; echo 'echo "$*" >> "$S/sudo"; [ "$1" != sh ] || exit 1; exec "$@"' | stand sudo
in_folder "$P" "y
y"; ends 1; says "sudo umount "; says "p9m sbx . again"; never 'run.ts allow'; [ "$(mounted)" = 1 ] || fail "$what: not mounted"; pass "$what"
what="sbx, fstab without a line break at its end: its last line stays whole"
project; printf 'UUID=1-2 / ext4 defaults 0 1' > "$C/state/fstab"; in_folder "$P" "y
y"; ends 0; { echo 'UUID=1-2 / ext4 defaults 0 1'; fstab_line "$(p_in_fstab)"; } | cmp - "$C/state/fstab" || fail "$what: $(cat "$C/state/fstab")"; pass "$what"
what="sbx, mounted, and a later step fails: that the mount and its line stay, and how to undo it"
project; echo 1 > "$C/state/sbx-create.exit"; in_folder "$P" "y
y"; ends 1; says "sudo umount "; says "HOST_MOUNT_ROOTS"; pass "$what"
what="sbx, the line got into fstab meanwhile: not a second one"
project; fstab_line "$(p_in_fstab)" > "$C/state/mount.line"; in_folder "$P" "y
y"; ends 0; [ "$(grep -c nofail "$C/state/fstab")" = 1 ] || fail "$what: $(cat "$C/state/fstab")"; pass "$what"
what="sbx, the mount is there and a no to the line: it goes on without"
project; mounted_so ,nosuid,nodev; in_folder "$P" "y
n"; ends 0; says "Add it?"; [ ! -e "$C/state/sudo" ] || fail "$what: sudo ran"; cmp -s "$C/state/fstab" "$C/state/fstab-before" || fail "$what: fstab"; asked 'sbx.mjs create'; never 'readonly$'; pass "$what"

# What counts is the mount that the folder is on, not one that lies under a later one
what="sbx, a later mount of a parent folder covers the folder's own, as an encrypted home does: it is not mounted so"
project; mounted_so ,nosuid,nodev; printf '%s\n' "92 22 0:50 / $(printf '%s' "$H" | sed 's/ /\\040/g') rw,relatime - fuse.x x rw" >> "$C/state/mounts"
in_folder "$P" "y
n"; ends 1; says "Nothing was made"; nothing_made; pass "$what"
what="sbx, a disk that a later mount covers is none that is mounted in the folder"
project; at=$(p_in_fstab); printf '%s\n' "91 22 8:9 / $at/data rw,relatime - ext4 /dev/sdb1 rw" "92 22 8:7 / $(printf '%s' "$H" | sed 's/ /\\040/g') rw,relatime - ext4 /dev/sdc1 rw" >> "$C/state/mounts"
in_folder "$P" "y
n"; ends 1; silent "something else is mounted"; says "This mounts the folder over itself"; nothing_made; pass "$what"
ended
}

# Docker Engine: one that is there already, and may change the files. Its folder was mounted so when it was made
folder_mounted_later() {
again() { project; echo "p9m-a1 $P" > "$C/state/boxes"; }
not_opened() { ends 1; says "p9m-a1 was not opened"; says "the files in the folder stay"; never 'sbx.mjs (wake|shell|create|sleep)'; never 'run.ts allow'; cmp -s "$C/state/fstab" "$C/state/fstab-before" || fail "$what: fstab changed"; no_keeper; }
what="sbx again, the folder is mounted as it has to be: opened without a question, and nothing about fstab"
again; mounted_so ,nosuid,nodev; in_folder "$P" ''; ends 0; silent "Go on?"; silent "Add it?"; order "run.ts root" "sbx.mjs wake p9m-a1" "exec -i -t p9m-a1"; [ ! -e "$C/state/sudo" ] || fail "$what: sudo ran"; pass "$what"
what="sbx again, the mount is gone and its line too: asked before the wake, then mounted, the line added, and opened"
again; in_folder "$P" y; ends 0; says "p9m-a1 may change"; says "nosuid and nodev"; silent "[r]"; says "once no sandbox has"; silent "may not start"
[ "$(mounted)" = 1 ] || fail "$what: not mounted"; [ "$(tail -n 1 "$C/state/fstab")" = "$(fstab_line "$(p_in_fstab)")" ] || fail "$what: no line"; order "run.ts root" "sbx.mjs wake p9m-a1"; never 'sbx.mjs (create|sleep)'; never 'run.ts allow'; pass "$what"
what="sbx again, the mount is gone and its line is there: only mounted"
again; fstab_line "$(p_in_fstab)" >> "$C/state/fstab"; cp "$C/state/fstab" "$C/state/fstab-before"
in_folder "$P" y; ends 0; [ "$(mounted)" = 1 ] || fail "$what: not mounted"; cmp "$C/state/fstab" "$C/state/fstab-before" || fail "$what: fstab changed"; asked 'sbx.mjs wake p9m-a1'; pass "$what"
for no in '' n r; do
  what="sbx again, answered \"$no\" to the mount: not opened, and how to go on"
  again; in_folder "$P" "$no"; not_opened; says "sudo mount -o bind,nosuid,nodev "; [ ! -e "$C/state/sudo" ] || fail "$what: sudo ran"; pass "$what"
done
what="sbx again, the mount fails: not opened"
again; echo 1 > "$C/state/sudo.exit"; in_folder "$P" y; ends 1; says "was not mounted"; never 'sbx.mjs (wake|shell)'; pass "$what"
what="sbx again, it cannot be mounted here: why, and not opened"
again; rm "$C/bin/sudo"; in_folder "$P" y; says "no sudo"; not_opened
again; echo "ROOT=/srv/all" > "$C/state/root"; in_folder "$P" y; says "/srv/all"; not_opened
again; : > "$C/state/mounts"; in_folder "$P" y; says "cannot be told"; not_opened; pass "$what"
what="sbx again with two: the one that is chosen is looked at"
project; printf '%s\n' "p9m-a1 $P" "p9m-b2 $P" > "$C/state/boxes"; echo p9m-b2 > "$C/state/only-read"
in_folder "$P" 2; ends 0; says "p9m-b2 has this folder read-only"; asked 'sbx.mjs wake p9m-b2'; in_folder "$P" "1
n"; not_opened_yet=$(grep -c 'sbx.mjs wake p9m-a1' "$C/state/log"); ends 1; [ "$not_opened_yet" = 0 ] || fail "$what: opened"; pass "$what"

# A running sandbox goes on with the mount that it was started with
what="sbx again, it runs without the mount: after a yes it is put to sleep, and with it whatever else holds the old mount, then opened"
again; runs_on '' p9m-a1 p9m-b2; in_folder "$P" "y
y"; ends 0; says "p9m-a1 p9m-b2"; order "sbx.mjs sleep p9m-a1" "sbx.mjs sleep p9m-b2" "sbx.mjs wake p9m-a1" "exec -i -t p9m-a1"; never 'wake p9m-b2'; [ "$(mounted)" = 1 ] || fail "$what: not mounted"; pass "$what"
what="sbx again, it runs on an older mount than the folder has now: found also without a mount to make"
again; runs_on '' p9m-a1; mounted_so ,nosuid,nodev; in_folder "$P" y; ends 0; order "sbx.mjs sleep p9m-a1" "sbx.mjs wake p9m-a1"; pass "$what"
for no in '' n; do
  what="sbx again, it runs without the mount, answered \"$no\": neither stopped nor opened"
  again; runs_on '' p9m-a1; mounted_so ,nosuid,nodev; in_folder "$P" "$no"; not_opened; says "Put to sleep in the console: p9m-a1"; pass "$what"
done
what="sbx again, it runs without the mount and cannot be put to sleep: not opened"
again; runs_on '' p9m-a1; mounted_so ,nosuid,nodev; echo 1 > "$C/state/sbx-sleep.exit"; echo 'sbx: it is busy' > "$C/state/sbx-sleep.err"
in_folder "$P" y; ends 1; says "it is busy"; never 'sbx.mjs (wake|shell)'; pass "$what"
what="sbx again, it still holds the old mount after its sleep: not opened"
again; runs_on '' p9m-a1; mounted_so ,nosuid,nodev; : > "$C/state/held"
in_folder "$P" y; ends 1; says "still"; asked 'sbx.mjs sleep p9m-a1'; never 'sbx.mjs (wake|shell)'; pass "$what"
# What a sandbox has is the volume it was made with, whatever .env allows by now. through FOLDER OPTIONS: it runs with that one
through() { v=p9m_host_ffff1b2c3d4e; echo $v >> "$C/state/volumes"; echo "$v $1" >> "$C/state/devices"; echo p9m-a1 >> "$C/state/containers"; echo "p9m-a1|p9m-a1" >> "$C/state/labels"; echo "$v p9m-a1" >> "$C/state/uses"; printf '%s\n' "96 22 8:1 / /var/lib/docker/volumes/$v/_data rw$2,relatime shared:1 - ext4 /dev/sda1 rw" >> "$C/state/mounts"; }
what="sbx again, it has the folder through a wider one that .env no longer has and that is not mounted so: not opened, though the folder is"
again; mounted_so ,nosuid,nodev; through "$H" ''; in_folder "$P" y; not_opened; says "mount $H so"; pass "$what"
what="sbx again, that wider one is mounted so by now, and it runs on the mount from before: put to sleep after a yes"
again; through "$H" ''; printf '%s\n' "92 22 8:7 / $(printf '%s' "$H" | sed 's/ /\\040/g') rw,nosuid,nodev,relatime - ext4 /dev/sdc1 rw" >> "$C/state/mounts"
in_folder "$P" y; ends 0; order "sbx.mjs sleep p9m-a1" "sbx.mjs wake p9m-a1"; pass "$what"
what="sbx again, .env allows a wider one by now that is not mounted so, which it would have the folder through from its next start on: not opened"
again; mounted_so ,nosuid,nodev; through "$P" ,nosuid,nodev; echo "ROOT=$H" > "$C/state/root"; in_folder "$P" y; not_opened; says "mount $H so"; pass "$what"
for call in 'ps -a --filter name=' 'inspect -f {{range .Mounts' 'volume ls' 'volume inspect' 'ps --filter volume='; do
  what="sbx again, docker does not answer \"$call\": not opened"
  again; runs_on '' p9m-a1; mounted_so ,nosuid,nodev; mv "$C/bin/docker" "$C/bin/docker.real"
  echo 'case "$*" in "'"$call"'"*) echo "no answer today" >&2; exit 1 ;; esac; exec "$0.real" "$@"' | stand docker
  in_folder "$P" ''; ends 1; says "could not be told"; never 'sbx.mjs (wake|shell|sleep)'; pass "$what"
done
what="sbx again, it runs with the mount: not stopped"
again; runs_on ,nosuid,nodev p9m-a1; mounted_so ,nosuid,nodev; in_folder "$P" ''; ends 0; never 'sbx.mjs sleep'; silent "Go on?"; pass "$what"
ended
}

# Two windows: what changes .env, starts the services or makes a sandbox is done by one at a time
two_windows() {
what="sbx while another window makes its sandbox: said, waited for, and both grants stay"
project; other_window 600
# It allows its own folder and ends when it was waited for 35 times, a second each
echo 'if [ "$1" = 1 ]; then echo >> "$S/waits"; if [ "$(grep -c "" "$S/waits")" = 35 ]; then echo HOST_MOUNT_ROOTS=/srv/other >> "$HOME/p9m/.env"; kill '"$OTHER"'; fi; fi; exec "'"$tmp"'/tools/sleep" 0.05' | stand sleep
in_folder "$P" r; ends 0; says "another p9m sbx"; says "process $OTHER"; says "kill -9 $OTHER"
[ "$(grep -c 'waiting for it' "$C/out")" = 2 ] || fail "$what: not said once, and once more after 30 s"
grep -qxF "HOST_MOUNT_ROOTS=/srv/other,$P" "$H/p9m/.env" || fail "$what: $(grep HOST_M "$H/p9m/.env")"; [ ! -L "$(lock)" ] || fail "$what: the lock is left"; pass "$what"
what="sbx, the window with the lock was killed: the next one goes on at once"
project; other_window 600; kill "$OTHER"; in_folder "$P" r; ends 0; silent "waiting for it"; [ ! -L "$(lock)" ] || fail "$what: the lock is left"; pass "$what"
what="sbx, another process has the dead window's number by now: the same"
project; ln -s "$$-1" "$(lock)"; in_folder "$P" r; ends 0; [ ! -L "$(lock)" ] || fail "$what: the lock is left"; pass "$what"
what="sbx, killed while it took a dead window's lock away: the same"
project; ln -s 999999-1 "$(lock)"; ln -s 999998-1 "$(lock).999999-1"; in_folder "$P" r; ends 0; [ -z "$(find "$H/p9m" -name '.sbx*')" ] || fail "$what: left $(ls -A "$H/p9m")"; pass "$what"
what="sbx on a Mac: the same, by ps"
desktop_project; ln -s "$$-ThuJan10000001970" "$(lock)"; in_folder "$P" y; ends 0; [ ! -L "$(lock)" ] || fail "$what: the lock is left"; pass "$what"
what="sbx on a Mac, the other window has another time zone: it lives all the same"
desktop_project; other_window 600; rm "$(lock)"; ln -s "$OTHER-$(TZ=UTC0 LC_ALL=C ps -o lstart= -p "$OTHER" | LC_ALL=C tr -cd '0-9A-Za-z')" "$(lock)"
echo 'TZ=${TZ:-XYZ-9}; export TZ; exec '"$(command -v ps)"' "$@"' | stand ps
echo '[ "$1" != 1 ] || kill '"$OTHER"' 2>/dev/null; exec "'"$tmp"'/tools/sleep" 0.05' | stand sleep
in_folder "$P" y; ends 0; says "waiting for it"; pass "$what"
what="sbx, killed with -9 in the middle of a create: the next one is not kept waiting"
project; after 'sbx.mjs create' 'kill -9 "$(cat "$S/pid")"'; in_folder "$P" r; ends 137; [ -L "$(lock)" ] || fail "$what: there was no lock"
in_folder "$P" ''; ends 0; asked 'sbx.mjs wake p9m-k3x9ab'; rm "$C/state/boxes"; mv "$C/bin/docker.real" "$C/bin/docker"; in_folder "$P" r; ends 0; [ ! -L "$(lock)" ] || fail "$what: the lock is left"; pass "$what"
what="sbx, another window made a sandbox for the folder while the question stood there: opened, and no second one"
made_meanwhile() { project; mv "$C/bin/docker" "$C/bin/docker.real"; echo 'case "$*" in *"sbx.mjs find"*) [ ! -e "$S/asked" ] || echo "p9m-w2 ${*##*--source }" > "$S/boxes"; : > "$S/asked" ;; esac; exec "$0.real" "$@"' | stand docker; }
made_meanwhile; echo p9m-w2 > "$C/state/only-read"
in_folder "$P" r; ends 0; says "p9m-w2"; never 'sbx.mjs create'; never 'run.ts allow'; order "sbx.mjs wake p9m-w2" "exec -i -t p9m-w2"; [ ! -L "$(lock)" ] || fail "$what: the lock is left"; pass "$what"
what="sbx, asked for read-only, and another window made one meanwhile that may change the files: opened only after a yes"
for no in '' n; do made_meanwhile; in_folder "$P" "r
$no"; ends 1; says "p9m-w2 may CHANGE"; never 'sbx.mjs (create|wake|shell)'; never 'run.ts allow'; [ ! -L "$(lock)" ] || fail "$what: the lock is left"; done
made_meanwhile; mounted_so ,nosuid,nodev; in_folder "$P" "r
y"; ends 0; order "sbx.mjs wake p9m-w2" "exec -i -t p9m-w2"; never 'sbx.mjs create'; pass "$what"

# The services are started by one window at a time too
what="sbx while another window makes the services anew: waited for, and not started here as well"
project; echo "p9m-a1 $P" > "$C/state/boxes"; echo p9m-a1 > "$C/state/only-read"; mv "$C/state/running" "$C/state/running-later"; other_window 600
echo 'if [ "$1" = 1 ] && [ -e "$S/running-later" ]; then mv "$S/running-later" "$S/running"; kill '"$OTHER"'; fi; exec "'"$tmp"'/tools/sleep" 0.05' | stand sleep
in_folder "$P" ''; ends 0; says "waiting for it"; never ' up( |$)'; asked 'sbx.mjs wake p9m-a1'; [ ! -L "$(lock)" ] || fail "$what: the lock is left"; pass "$what"
what="sbx, the other window ended before the services ran: they are started here, with the lock"
project; echo "p9m-a1 $P" > "$C/state/boxes"; echo p9m-a1 > "$C/state/only-read"; rm "$C/state/running"; other_window 600
echo '[ "$1" != 1 ] || kill '"$OTHER"' 2>/dev/null; exec "'"$tmp"'/tools/sleep" 0.05' | stand sleep
after ' up -d' 'readlink "$HOME/p9m/.sbx.lock" > "$S/lock-then"'
in_folder "$P" ''; ends 0; [ "$(grep -c ' up -d' "$C/state/log")" = 1 ] || fail "$what: not once"; [ "$(cut -d- -f1 "$C/state/lock-then")" = "$(cat "$C/state/pid")" ] || fail "$what: without the lock"; [ ! -L "$(lock)" ] || fail "$what: the lock is left"; pass "$what"

# A start with another .env makes the services anew, and cuts off a create of whoever it is
what="sbx: a sandbox that is being made, also by the console, is waited for before anything is changed, and before the start"
project; in_folder "$P" "y
y"; ends 0; order "sbx.mjs settled" "run.ts allow" "sbx.mjs settled" " up -d" "sbx.mjs create"; pass "$what"
what="sbx, one is being made for longer than that can take: said, and nothing is changed"
project; echo 1 > "$C/state/sbx-settled.exit"; echo 'sbx: p9m-z9 is still being made' > "$C/state/sbx-settled.err"
in_folder "$P" "y
y"; ends 1; says "p9m-z9 is still being made"; says "Nothing was changed"; nothing_made; [ ! -L "$(lock)" ] || fail "$what: the lock is left"; pass "$what"

what="sbx really in two windows at once: one after the other, and both sandboxes are allowed"
project; Q="$H/second"; mkdir "$Q"; mv "$C/bin/docker" "$C/bin/docker.real"
# As the server: a create fails when the services start again in the middle of it. The first one lasts until the second window
# is there: it waits, or did not and started them again
echo '[ "$1" != 1 ] || : > "$S/waited"; exec "'"$tmp"'/tools/sleep" 0.05' | stand sleep
echo 'case "$*" in *"sbx.mjs create"*) : > "$S/creating"; i=0; while [ ! -e "$S/waited" ] && [ ! -e "$S/restarted" ] && [ $i -lt 1200 ]; do i=$((i + 1)); "'"$tmp"'/tools/sleep" 0.1; done; "$0.real" "$@"; code=$?; [ ! -e "$S/restarted" ] || { echo "cut off in the middle" >&2; code=1; }; rm -f "$S/creating"; exit $code ;; *" up -d"*) [ ! -e "$S/creating" ] || : > "$S/restarted" ;; esac; exec "$0.real" "$@"' | stand docker
c=$C; ( C=$c; in_folder "$P" r; echo "$code" > "$c/code1" ) & first=$!
i=0; while [ ! -e "$C/state/creating" ] && [ $i -lt 600 ]; do i=$((i + 1)); "$tmp/tools/sleep" 0.1; done
echo 'cd "$IN" && exec $SHELL_WORDS "$CMD" sbx .' > "$C/second.sh"
set -- "$SCRIPT" -qec "sh $C/second.sh" /dev/null; script --version >/dev/null 2>&1 || set -- "$SCRIPT" -q /dev/null sh "$C/second.sh"
code=$(echo r | home "IN=$Q" "CMD=$H/p9m/bin/p9m" "SHELL_WORDS=$SH" "$@" > "$C/out2" 2>&1; echo $?); wait "$first"
[ "$code $(cat "$C/code1")" = "0 0" ] || fail "$what: $code, $(cat "$C/code1"): $(cat "$C/out2")"; grep -qF "another p9m sbx" "$C/out2" || fail "$what: not waited: $(cat "$C/out2")"
grep -qxF "HOST_MOUNT_ROOTS=$P,$Q" "$H/p9m/.env" || fail "$what: $(grep HOST_M "$H/p9m/.env")"; [ ! -L "$(lock)" ] || fail "$what: the lock is left"; pass "$what"
ended
}

ctrl_c() {
[ "$(sh -c 'kill -INT $$; echo ignored')" != ignored ] || fail "Ctrl+C is ignored here, as in a background job (&): start this test in the foreground"
what="Ctrl+C in the download: nothing temporary is left, and it says how to go on"
computer; interrupts 'pull ' "$tmp/install.sh" --yes
ends 130; says "Interrupted"; says "The same line again"; silent "Stopped"; [ -z "$(ls -A "$C/work")" ] || fail "$what: left $(ls -A "$C/work")"
[ ! -e "$H/p9m" ] || fail "$what: the folder was made"; pass "$what"
what="Ctrl+C in a second run, the services of the first one still up: not that they do not run"
computer; echo 'p9m-login|running|starting|0|unless-stopped' > "$C/state/services"; paste --yes; ends 1
interrupts 'run.ts setup' "$tmp/install.sh" --yes; ends 130; says "may run"; silent "do not run"; says "The same line again"; pass "$what"
what="Ctrl+C while the services start: where they listen is checked all the same"
computer; echo '/p9m-traefik-1 0.0.0.0:80' > "$C/state/bindings"; interrupts ' up -d' "$tmp/install.sh" --yes
ends 1; order " up -d" "compose -p p9m stop"; says "0.0.0.0:80"; pass "$what"

what="Ctrl+C in start, stop and password: what state it may be in, and what to run"
installed; rm "$C/state/running"; interrupts ' up -d' "$H/p9m/bin/p9m" start; ends 130; says "may run"; says "p9m start"; asked "HostIp"
installed; interrupts 'pause.mjs stop' "$H/p9m/bin/p9m" stop; ends 130; says "Interrupted"; says "p9m stop"; says "p9m start"
installed; interrupts 'p9m-login' "$H/p9m/bin/p9m" password; ends 130; says "grep ^ADMIN_PASSWORD= "; says "p9m password"; silent new-password; pass "$what"
what="Ctrl+C in an update: the version it is at, and p9m update goes on"
installed; release 0.28.1; steps '0.28.0 0.28.1'; interrupts 'pull ghcr' "$H/p9m/bin/p9m" update --yes; ends 130; says "still at 0.28.0"; says "p9m update"
installed; release 0.28.1; steps '0.28.0 0.28.1'; interrupts ' up -d' "$H/p9m/bin/p9m" update --yes; ends 130; says "are those of 0.28.1 already, and the services may still be those of 0.28.0"; says "p9m update"; asked "HostIp"; pass "$what"
what="Ctrl+C in sbx: what stands, how to go on, and nothing keeps the sandbox awake"
desktop_project; typed_at 'run.ts allow'; ends 130; says "Interrupted"; says "HOST_MOUNT_ROOTS"; says "p9m sbx . again"; never 'sbx.mjs create'; no_keeper
desktop_project; typed_at 'sbx.mjs create'; ends 130; says "may still be being made"; says "goes on by itself"; says "p9m logs"; never 'sbx.mjs shell'; no_keeper; [ ! -L "$H/p9m/.sbx.lock" ] || fail "$what: the lock is left"
desktop_project; typed_at 'sbx.mjs shell'; ends 130; says "p9m-k3x9ab stays"; says "goes on by itself"; says "console"; never '^exec '; no_keeper; cmp "$C/state/tty-before" "$C/state/tty-after" || fail "$what: the terminal"; pass "$what"
what="Ctrl+C in sbx while another window has the lock: nothing was changed, and that lock stays"
project; other_window 600; echo '[ "$1" != 1 ] || : > "$S/now"; exec "'"$tmp"'/tools/sleep" 0.05' | stand sleep
THEN=ctrl_c_key; in_folder "$P" r; THEN=''; ends 130; says "waiting for it"; nothing_made
[ "$(readlink "$(lock)")" = "$OTHER-$born" ] || fail "$what: took the other's lock away"; kill "$OTHER"; pass "$what"
what="Ctrl+C in password, and a port is open: that .env may have a new one is said all the same"
installed; echo '/p9m-p9m-1 0.0.0.0:8081' > "$C/state/bindings"; interrupts 'p9m-login' "$H/p9m/bin/p9m" password
ends 1; says "0.0.0.0:8081"; says "grep ^ADMIN_PASSWORD= "; asked "compose -p p9m stop"; pass "$what"
ended
}

# part NAME: in a folder of its own. One that fails midway does not leave its other window behind
part() { T=$tmp/$1 OTHER=''; mkdir "$T"; trap '[ -z "$OTHER" ] || kill "$OTHER" 2>/dev/null' EXIT; trap 'exit 130' INT TERM; "$1"; }
parts=$(sed -n '/^# --- The parts/,$s/^\([a-z_]*\)() {$/\1/p' tests/launcher.sh)
for p; do printf '%s\n' "$parts" | grep -qxF -e "$p" || { echo "There is no part $p: $(echo $parts)" >&2; exit 2; }; done
if [ $# != 0 ]; then parts=$(printf '%s\n' "$@" | sort -u); fi
behind=$(printf '%s\n' "$parts" | grep -vx ctrl_c)
for p in $behind; do
  (part "$p") > "$tmp/$p.log" 2>&1 &
  pids="$pids $!"
done
# Not behind: there a shell ignores Ctrl+C, and so does all that it starts
failed=0
case $parts in *ctrl_c*) (part ctrl_c) || failed=1 ;; esac
# shellcheck disable=SC2086 # one word per process
set -- $pids
for p in $behind; do
  wait "$1" || failed=1
  shift
  cat "$tmp/$p.log"
done
pids=
for p in $parts; do
  [ -e "$tmp/$p/ended" ] || { printf '\033[0;31mFAIL\033[0m: %s did not get to its end\n' "$p"; failed=1; }
done
[ "$failed" = 0 ] || exit 1
echo "install.sh: all passed in $SH"
