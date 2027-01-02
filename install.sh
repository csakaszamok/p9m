#!/bin/sh
# Installs Purgatorium on this computer, reachable from this computer only. Saved as ~/p9m/bin/p9m, this same file is the
# command p9m that opens, stops and looks after it (p9m help).
# It is not released yet, and refuses to run (see main).
#
#   curl -fsSL https://github.com/csakaszamok/p9m/releases/download/<version>/install.sh | sh
#
# For Linux (Docker Engine or Docker Desktop) and macOS (Docker Desktop); Windows has install.ps1. The folder is ~/p9m, or
# $P9M_HOME/p9m. `sh -s -- --yes` answers yes to the questions.
#
# It looks at the computer, asks, and runs docker. What goes into the folder is decided by the released image
# (services/local/run.ts), which gets the folder and no Docker socket. What the image prints is data: only the keys asked
# for are read, and nothing of it is run.
#
# POSIX sh, and only what macOS's own tools have too. All of it is one group in braces that ends in the last line: the shell
# runs nothing of it before it has read it whole, so a download that was cut off anywhere runs nothing.
{
set -u

# The release fills these in: its tag (v0.28.0), and its image's digest (sha256:...). Without a digest the image that is
# here under the version's tag is taken, and none is pulled (a checkout, the tests)
P9M_RELEASE=
P9M_DIGEST=
# Seconds for the services to get healthy
P9M_WAIT=300

VERSION=${P9M_RELEASE#v}
IMAGE=ghcr.io/csakaszamok/p9m:$VERSION${P9M_DIGEST:+@$P9M_DIGEST}
RELEASES=https://github.com/csakaszamok/p9m/releases
# The first free one of each is taken
HTTP_PORTS="80 8080 8180 8280"
HTTPS_PORTS="443 8443 8543 8643"
API_PORTS="8081 8181 8281"
# How this computer mounts its folders, now and at its next start, and where Linux tells of its processes. Each a line of
# its own: tests/launcher.sh puts files of its own in their place
MOUNTS=/proc/self/mountinfo
FSTAB=/etc/fstab
PROC=/proc

# First forgotten, then empty: a variable that the user's shell exports would go on to every program under its name, and
# the password is in PASSWORD and out
unset DIR WORK YES AGAIN LEFT UP PUBLISH NET SYSTEM ENGINE RUNTIMES AS SUDO ADD_GVISOR ADD_PATH STATE P9M PORT WHO WHY \
  DOCKER_SAID HTTP HTTPS API URL NAME PASSWORD INSTALLED SANDBOXES LOGS NEXT OPEN HOW RIGHT MOUNT FOUND NOT_ALL \
  PREFIX BASE FULL STARTED DATA FOLDER SOURCE BOX WRITES ROOT OWN TODO NAMES MADE READONLY DONE GO_ON HARD PLACE BELOW LOCK ME TTY \
  KEEPER out
# Docker Desktop's command prints adverts otherwise ("What's next: Try Docker Debug")
export DOCKER_CLI_HINTS=false
DIR='' WORK='' YES='' PUBLISH='' NET=none SYSTEM='' ENGINE='' RUNTIMES='' AS='' SUDO='' ADD_GVISOR='' ADD_PATH='' STATE=''
P9M='' PORT='' WHO='' WHY='' DOCKER_SAID='' HTTP='' HTTPS='' API='' URL='' NAME='' PASSWORD='' INSTALLED='' SANDBOXES=''
NEXT='' OPEN='' RIGHT='' MOUNT='' FOUND='' NOT_ALL='' PREFIX='' FOLDER='' SOURCE='' BOX='' READONLY='' DONE='' GO_ON=''
HARD='' PLACE='' BELOW='' DATA='' WRITES='' ROOT='' OWN='' TODO='' NAMES='' MADE='' LOCK='' ME='' TTY='' KEEPER=''
# AGAIN: how to go on after an error. LEFT: what a Ctrl+C now leaves, and what to run then. UP: the services are starting
# STARTED: what AGAIN is once they did start, if that is another thing
AGAIN='' LEFT='' UP='' STARTED=''
LOGS="docker compose -p p9m logs"
# To answer yes without a terminal
HOW="curl ... | sh -s -- --yes"

say() { printf '%s\n' "$*"; }
ok() { printf '  ok   %s\n' "$*"; }
note() { printf '  !    %s\n' "$*"; }
step() { printf '  ...  %s\n' "$*"; }
die() { printf '%s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

# Text from elsewhere, before it is shown: nothing in it may steer the terminal
clean() { LC_ALL=C tr -d '\000-\037\177'; }

# value KEY TEXT: what TEXT's first line KEY=... says
value() { printf '%s\n' "$2" | LC_ALL=C sed -n "s/^$1=//p" | head -n 1 | clean; }

# number TEXT: it, or 0
number() { case $1 in '' | *[!0-9]*) echo 0 ;; *) echo "$1" ;; esac; }

terminal() { (: </dev/tty) 2>/dev/null; }

# Asked on the terminal itself: piped into sh, stdin was this file. Enter is a yes
ask() {
  if [ -n "$YES" ]; then say "$1 Go on? yes (--yes)"; return 0; fi
  terminal || die "$1
There is no terminal to ask on. If your answer is yes, run it with --yes ($HOW). Nothing was changed."
  printf '%s Go on? [Y/n] ' "$1" >/dev/tty
  IFS= read -r answer </dev/tty || { say; return 1; }
  case $answer in '' | [Yy] | [Yy][Ee][Ss]) return 0 ;; esac
  return 1
}

# --- Docker

# at_least HAVE WANTED: of two versions
at_least() {
  awk -v h="${1#v}" -v w="$2" 'BEGIN {
    split(h, a, /[.+-]/); split(w, b, ".")
    for (i = 1; i <= 3; i++) { if (a[i] + 0 > b[i] + 0) exit 0; if (a[i] + 0 < b[i] + 0) exit 1 }
  }'
}

# Which Docker this is, and that it is one Purgatorium was tried with. Sets ENGINE (desktop, linux), RUNTIMES and DATA,
# Docker's own folder
find_docker() {
  SYSTEM=$(uname -s)
  case $SYSTEM in
    Linux | Darwin) ;;
    *) die "This is for macOS and Linux. On Windows use the line for PowerShell: $RELEASES" ;;
  esac
  have curl || die "curl is missing: install it, then run this again."
  have docker || die "Docker is not installed. Install Docker Desktop, or on Linux Docker Engine (https://docs.docker.com/get-started/get-docker/), start it, then run this again."
  other=
  case $(docker --version 2>/dev/null) in *[Pp]odman*) other=Podman ;; esac
  at=$(docker context inspect -f '{{.Endpoints.docker.Host}}' 2>/dev/null | clean)
  case $at in
    */.colima/*) other=Colima ;;
    */.orbstack/*) other=OrbStack ;;
    */.rd/*) other="Rancher Desktop" ;;
    unix://* | '') ;;
    *) die "The docker command here speaks to a Docker elsewhere ($at). Purgatorium is installed on the computer you sit at: choose its own Docker (docker context use default), then run this again." ;;
  esac
  # By the socket's own name: a user may be called podman-something
  case ${at##*/} in podman.sock | podman-*.sock) other=Podman ;; esac
  about=$(docker info --format 'OS={{.OperatingSystem}}
NAME={{.Name}}
ENGINE={{.ServerVersion}}
SECURITY={{range .SecurityOptions}}{{.}} {{end}}
RUNTIMES={{range $name, $r := .Runtimes}}{{$name}} {{end}}
DATA={{.DockerRootDir}}' 2>&1)
  engine=$(value ENGINE "$about")
  if [ -z "$other" ] && [ -z "$engine" ]; then
    case $about in
      *"ermission denied"*) die "You may not use Docker: only root and the group docker may. Add yourself to it (sudo usermod -aG docker \"\$USER\"), sign out of the computer and in again, then run this again." ;;
    esac
    die "Docker is not running. Start it (Docker Desktop: open it; Docker Engine: sudo systemctl start docker), then run this again."
  fi
  os=$(value OS "$about")
  case $os in
    "Docker Desktop") ENGINE=desktop ;;
    OrbStack*) other=OrbStack ;;
    *[Cc]olima*) other=Colima ;;
    *Rancher*) other="Rancher Desktop" ;;
    *) ENGINE=linux ;;
  esac
  # The machine's name, whole: a computer may be called anything
  case $(value NAME "$about") in
    colima | colima-*) other=Colima ;;
    orbstack) other=OrbStack ;;
    lima-rancher-desktop | rancher-desktop) other="Rancher Desktop" ;;
  esac
  case $(docker version --format '{{range .Server.Components}}{{.Name}} {{end}}' 2>/dev/null) in *Podman*) other=Podman ;; esac
  if [ -z "$other" ] && [ "$ENGINE" = linux ]; then
    case " $(value SECURITY "$about") " in *" name=rootless "*) other="rootless Docker" ;; esac
    [ -n "$other" ] || [ "$SYSTEM" = Linux ] || other="Docker on \"$os\""
  fi
  [ -z "$other" ] || die "This is $other, which Purgatorium was not tried with. It needs Docker Desktop, or Docker Engine on Linux, run by root as usual."
  if [ "$ENGINE" = desktop ] && [ "$SYSTEM" = Linux ] && grep -qi microsoft /proc/version 2>/dev/null; then
    die "This is Linux inside Windows, with Docker Desktop. Use the line for PowerShell, in Windows: $RELEASES"
  fi
  at_least "$engine" 26.0.2 || die "Docker Engine $engine is too old: 26.0.2 or newer is needed. Update Docker, then run this again."
  compose_version=$(docker compose version --short 2>/dev/null | clean)
  [ -n "$compose_version" ] || die "docker compose is missing: install Docker's compose plugin (https://docs.docker.com/compose/install/linux/), then run this again."
  at_least "$compose_version" 2.26.0 || die "Docker Compose $compose_version is too old: 2.26.0 or newer is needed. Update it, then run this again."
  RUNTIMES=$(value RUNTIMES "$about")
  DATA=$(value DATA "$about")
  # Who the image's part is. On Docker Engine you, so that the folder's files are yours. In Docker Desktop's VM on Linux
  # root is you, and its other users may not write there; on a Mac anybody in it is you
  AS=
  if [ "$ENGINE" = linux ]; then AS=$(id -u):$(id -g); elif [ "$SYSTEM" = Linux ]; then AS=0:0; fi
}

# image COMMAND...: the image's part of the work, on the folder, with no right it does not need. No log: the password is
# in what it prints, and Docker would write that to its disk. RIGHT, MOUNT: see look_inside
image() {
  pull=never
  if [ -n "$P9M_DIGEST" ]; then pull=missing; fi
  docker run --rm --pull "$pull" --network "$NET" --log-driver none --read-only --tmpfs /tmp --cap-drop ALL \
    ${RIGHT:+--cap-add "$RIGHT"} --security-opt no-new-privileges ${AS:+--user "$AS"} --mount "type=bind,source=$DIR,target=/p9m$MOUNT" "$IMAGE" \
    node_modules/.bin/tsx services/local/run.ts "$@"
}

# docker compose in the folder. What the shell happens to have counts more for compose than .env: its own settings, and
# every name that the compose files ask for, are taken away first
compose() (
  cd "$DIR" || exit 1
  for name in $(env | LC_ALL=C sed -n 's/^\(COMPOSE_[A-Z_]*\)=.*/\1/p') \
    $(cat docker-compose*.yml 2>/dev/null | grep -o '[$]{[A-Z][A-Z0-9_]*' | tr -d '${' | sort -u); do
    unset "$name"
  done
  exec docker compose -p p9m "$@"
)

OURS="label=com.docker.compose.project=p9m"

# What of the services is not as it should be, as "name (state)"; nothing: all are healthy
not_ready() {
  ids=$(docker ps -a -q --filter "$OURS" --filter label=com.docker.compose.oneoff=False 2>/dev/null)
  [ -n "$ids" ] || { echo "no service"; return; }
  # shellcheck disable=SC2086 # one word per container
  docker inspect -f '{{index .Config.Labels "com.docker.compose.service"}}|{{.State.Status}}|{{if .State.Health}}{{.State.Health.Status}}{{end}}|{{.State.ExitCode}}|{{.HostConfig.RestartPolicy.Name}}' $ids 2>/dev/null \
    | awk -F'|' '
      $2 == "running" && ($3 == "" || $3 == "healthy") { next }
      # Its work is done
      $2 == "exited" && $4 == 0 && ($5 == "no" || $5 == "") { next }
      { printf "%s%s (%s)", (n++ ? ", " : ""), $1, ($2 == "running" ? $3 : $2) }
      END { if (!NR) printf "no service" }'
}
runs() { [ -n "$(docker ps -q --filter "$OURS")" ]; }

# --- The folder

# Its real path, or the text itself where there is none
physical() { { [ -n "$1" ] && (CDPATH='' cd -- "$1" 2>/dev/null && pwd -P); } || printf '%s\n' "$1"; }

ours() { grep -q '^COMPOSE_FILE=.*docker-compose\.local\.yml' "$DIR/.env" 2>/dev/null; }

find_folder() {
  parent=${P9M_HOME:-${HOME:-}}
  [ -n "$parent" ] || die "HOME is not set: name a parent folder with P9M_HOME."
  DIR=$(CDPATH='' cd -- "$parent" 2>/dev/null && pwd -P) || die "There is no folder $parent."
  DIR=${DIR%/}/p9m
  case $DIR in
    *[:,\"\\]*) die "The folder $DIR has a : , \" or \\ in its name, which Docker does not take. Name another parent folder with P9M_HOME." ;;
  esac
  [ "$(printf '%s' "$DIR" | clean)" = "$DIR" ] || die "The name of the folder has a line break or another control character in it. Name another parent folder with P9M_HOME."
}

# STATE: new, started (an install that did not get to its end), installed. A folder that is not ours is refused
look_at_folder() {
  STATE=new
  [ -e "$DIR" ] || return 0
  if ours; then
    STATE=started
    [ ! -f "$DIR/bin/p9m" ] || STATE=installed
  elif [ -e "$DIR/.env" ]; then
    die "The folder $DIR holds an .env that this install did not make (setup.sh makes such a one): nothing was changed. It stays a server's install: update it as the docs say (https://csakaszamok.github.io/p9m/latest/upgrading/), or name another parent folder with P9M_HOME."
  else
    # What may be there without an .env, as in services/local/setup.ts
    # shellcheck disable=SC2010 # names of the user's, of which only a few known ones count
    foreign=$(ls -A "$DIR" | grep -vxE 'bin|\.DS_Store|desktop\.ini|Thumbs\.db|\.env\.[0-9]+\.tmp' | head -n 5 | tr '\n' ' ' | clean)
    [ -z "$foreign" ] || die "The folder $DIR holds files that are not of this install (${foreign% }): nothing was changed. Move them away, or name another parent folder with P9M_HOME."
  fi
}

# Two of them would share networks and volumes, which have fixed names. A stopped one counts, and so does one that Docker
# does not name, or does not say (its error is above)
look_for_another() {
  here=$(physical "$DIR")
  for label in "$OURS" label=com.docker.compose.service=p9m; do
    docker ps -a --filter "$label" --format '{{.Label "com.docker.compose.project.working_dir"}}' || echo
  done | sort -u | while IFS= read -r at; do
    [ "$(physical "$at")" = "$here" ] || printf '%s\n' "${at:-a folder Docker does not name}"
  done | head -n 1 | clean
}

# Purgatorium's own volumes in Docker, as STACK_VOLUMES in services/local/inventory.ts (a test compares them). Any other of
# project p9m is from a compose file of the user's own
STACK_VOLUMES="p9m_sandboxes p9m_gvisor p9m_registry_data p9m_sablier_data p9m_registry_cache_data p9m_registry_cache_ghcr_data
p9m_sablier_themes p9m_sablier_plugin p9m_registry_conf p9m_docker_filter_traefik p9m_docker_filter_sablier p9m_docker_filter_executor
p9m_p9m_executor p9m_p9m_web p9m_p9m_certs p9m_p9m_login p9m_p9m_login_scripts p9m_p9m_login_key p9m_p9m_inner_ops p9m_p9m_inner_carry
p9m_p9m_registry_key p9m_p9m_registry_cert p9m_p9m_login_invites p9m_p9m_gateway p9m_p9m_keys p9m_p9m_keys_store p9m_p9m_keys_master p9m_p9m_login_gateway p9m_p9m_quota"

# one_line: names on stdin, a line each, in one
one_line() { tr '\n' ' ' | clean | sed 's/ $//'; }

# A container as whose reads it
WHOSE='{{.Label "com.docker.compose.project"}}|{{.Names}}|{{.Label "p9m.helper"}}|{{.Label "com.docker.compose.project.working_dir"}}'

# whose: containers on stdin, so written, as "<kind>|<compose project>|<name>" lines. The kind is box for a sandbox's: compose
# says that its project is in /opt/sandboxes, in a folder of the project's name (as services/dockerFilter/p9mRules.ts asks);
# helper for one of Purgatorium's without a project; own for project p9m; other for all else, whatever it is called or uses
whose() {
  LC_ALL=C awk -F'|' '
    $2 != "" {
      n = split(substr($0, length($1 $2 $3) + 4), at, "/"); kind = "other"
      if ($1 == "p9m") kind = "own"
      else if ($1 == "") { if ($3 != "") kind = "helper" }
      else if ((n == 4 || n == 5) && at[1] == "" && at[2] == "opt" && at[3] == "sandboxes" && at[n] == $1) kind = "box"
      print kind "|" $1 "|" $2
    }'
}

# What another Purgatorium left in Docker, as a server that was taken down does: its registry, which every first start makes,
# or its sandboxes, each a compose project of its own. Once p9m has started on that nobody can tell whose it was, and p9m
# uninstall would remove it: so before anything is made. p9m_sandboxes alone is only a pointer to a folder, and is made anew
look_for_leftovers() {
  AGAIN=" Nothing was made."
  has=$(in_docker VOLUME) || exit 1
  users=$(docker ps -a --filter volume=p9m_sandboxes --format "$WHOSE") || die "Docker does not say what it has (above).$AGAIN"
  names=$(printf '%s\n' "$has" | sed 's/^[^|]*|//')
  pushed=$(printf '%s\n' "$names" | grep -x p9m_registry_data)
  if [ -z "$pushed$users" ]; then AGAIN=''; return 0; fi

  # The commands below delete, so they name no container that is not a sandbox's or a helper. Who else uses the volume is
  # only said
  users=$(printf '%s\n' "$users" | whose)
  others=$(printf '%s\n' "$users" | sed -n 's/^other|[^|]*|//p' | sort -u | one_line)
  [ -z "$others" ] || others="
Its volume p9m_sandboxes is also used by $others, which is not Purgatorium's: stop and remove it yourself, or take the volume out of it."
  # All of those sandboxes' containers, else the rest of them would run on
  boxes=$(printf '%s\n' "$users" | sed -n 's/^box|\([^|]*\)|.*/\1/p' | sort -u)
  # No empty name: that would be every container without a project
  FOUND=$(printf '%s\n' "$boxes" | sed -n 's/^./PROJECT=&/p')
  all=$(docker ps -a --format "$WHOSE") || die "Docker does not say what it has (above).$AGAIN"
  all=$(printf '%s\n' "$all" | whose | sed -n -e 's/^box|//p' -e 's/^helper|//p')
  # A helper that was at work in one of them has no project either, and would keep its volumes from being removed
  mine=$(printf '%s\n' "$has" | of_sandboxes)
  # shellcheck disable=SC2086 # one word per name
  helping=$(helpers $mine) || exit 1
  containers=$({ printf '%s\n' "$all" | of_sandboxes; printf '%s\n' "$users" | sed -n 's/^helper||//p'; printf '%s\n' "$helping" | sed -n '/./p'; } | sort -u | one_line)
  boxes=$(printf '%s\n' "$boxes" | one_line)
  volumes=$(printf '%s\n' "$names" | grep -Fx "$(printf '%s\n' $STACK_VOLUMES)" | one_line)
  own=$(printf '%s\n' "$has" | sed -n 's/^p9m|//p' | grep -vFx "$(printf '%s\n' $STACK_VOLUMES)" | one_line)
  at=$(docker volume inspect -f '{{index .Options "device"}}' p9m_sandboxes 2>/dev/null | clean)
  case $at in /*) ;; *) at='' ;; esac
  # A local install that is still there: its own line. Else what such a line looks like
  parent=${at%/p9m/opt/sandboxes}
  version=$(DIR=$parent/p9m; [ "$parent" != "$at" ] && ours && env_version)
  if is_version "$version"; then parent=$(quoted "${parent:-/}"); else version=$VERSION parent=/path/to/its/parent; fi

  # Docker Desktop has a folder of a Mac under /host_mnt
  back="go back to its folder and start it there" lost="If that folder is deleted"
  case ${at#/host_mnt}/ in "$DIR"/*)
    back="start it there" lost="If you do not have it any more"
    at="$at.
That folder was deleted. If you still have it, in the trash or a backup, put it back" ;;
  esac

  remove=''
  if [ -n "$containers" ]; then remove="
  docker rm -f $containers"; fi
  if has_container; then remove="$remove
  docker compose -p p9m down --remove-orphans"; fi
  if [ -n "$volumes" ]; then remove="$remove
  docker volume rm $volumes"; fi
  die "Docker still has what belongs to a Purgatorium, and there is none in $DIR. An install would take it over, and its p9m uninstall could later delete it${pushed:+, with all images that were pushed to its registry}. Nothing was made.${at:+
Its sandboxes were in $at.}${boxes:+
These sandboxes of it are still there: $boxes}$others
If it is still needed, $back: docker compose up -d. One with a p9m command (a local install) comes back with this line, where P9M_HOME is the folder that its p9m folder is in:
  curl -fsSL $RELEASES/download/v$version/install.sh | P9M_HOME=$parent sh
$lost, or nobody needs any of it, this deletes it for good, which cannot be undone. Then this install goes on:$remove${boxes:+
The volumes of the sandboxes themselves stay. This shows those of ${boxes%% *}: docker volume ls --filter label=com.docker.compose.project=${boxes%% *}}
The networks of its sandboxes, and its sandboxes in deep sleep, are not named here and stay.${own:+
Not of Purgatorium, but from a compose file of your own, and not deleted by this: $own}"
}

# only_ours DONE: before anything is done with Docker's project p9m, which is told by its name only: another folder's is left
# alone. DONE: what to say of what was done
only_ours() {
  another=$(look_for_another)
  [ -z "$another" ] || die "The Purgatorium (or something else called p9m) that Docker has is from $another, not from $DIR: this command does nothing to it. $1 If this folder had that name before, give it that name again."
}

# --- Ports

# Does something answer on this port here? curl's 7 is no connection; any other end is somebody, web page or not. Asked
# because a program on the computer can hold 127.0.0.1 without the Docker in a VM noticing
answers() {
  curl -q -s -o /dev/null --noproxy '*' -m 3 "http://127.0.0.1:$1/"
  [ $? != 7 ]
}

our_port() { [ -n "$(docker ps -q --filter "$OURS" --filter "publish=$1")" ]; }

# Who has this port, as far as this user may know
owner() {
  who=$(docker ps --filter "publish=$1" --format '{{.Names}}' | head -n 1)
  if [ -n "$who" ]; then who="the container $who"; fi
  if [ -z "$who" ] && have lsof; then who=$(lsof -nP -iTCP:"$1" -sTCP:LISTEN -Fc 2>/dev/null | sed -n 's/^c//p' | head -n 1); fi
  if [ -z "$who" ] && have ss; then who=$(ss -Hltnp "sport = :$1" 2>/dev/null | sed -n 's/.*users:(("\([^"]*\)".*/\1/p' | head -n 1); fi
  printf '%s' "${who:-another program}" | clean
}

# usable PORT: free, or ours already. Else WHY says why not. PUBLISH: the image is here, so Docker is asked too, by a
# container that does nothing
usable() {
  if our_port "$1"; then return 0; fi
  if answers "$1"; then WHO=$(owner "$1"); WHY="port $1 is taken by $WHO"; return 1; fi
  if [ -z "$PUBLISH" ]; then return 0; fi
  DOCKER_SAID=$(docker run --rm --pull never --entrypoint true -p "127.0.0.1:$1:9" "$IMAGE" 2>&1) && return 0
  WHO="refused by Docker" WHY="Docker cannot take port $1"
  return 1
}

# first_usable PORT...: the first one into PORT; none: says who has them
first_usable() {
  PORT='' taken='' why='' DOCKER_SAID=''
  for p; do
    if usable "$p"; then PORT=$p; break; fi
    why=${why:-$WHY} taken="${taken:+$taken, }$p ($WHO)"
  done
  if [ -z "$PORT" ]; then
    die "None of these ports is free: $taken. Free one of them, then run this again.${DOCKER_SAID:+
$DOCKER_SAID}"
  fi
  if [ -n "$why" ]; then note "$why: using $PORT"; fi
}

# shellcheck disable=SC2086 # lists of ports
choose_ports() {
  first_usable $HTTP_PORTS; HTTP=$PORT
  if [ "$HTTP" = 80 ]; then ok "port 80 is free"; fi
  first_usable $HTTPS_PORTS; HTTPS=$PORT
  if [ "$HTTPS" = 443 ]; then ok "port 443 is free"; fi
  first_usable $API_PORTS; API=$PORT
}

# With the image here, Docker itself is asked. A port it does not take gives way to the next
# shellcheck disable=SC2086 # lists of ports
confirm_ports() {
  PUBLISH=yes
  usable "$HTTP" || { first_usable $HTTP_PORTS; HTTP=$PORT; }
  usable "$HTTPS" || { first_usable $HTTPS_PORTS; HTTPS=$PORT; }
  usable "$API" || { first_usable $API_PORTS; API=$PORT; }
}

# --- The name

addresses_of() {
  if [ "$SYSTEM" = Darwin ]; then dscacheutil -q host -a name "$1" | sed -n 's/^ip[v6]*_address: //p'
  else getent ahosts "$1" | awk '{ print $1 }' | sort -u; fi
}

# p9m.lvh.me is somebody else's name for 127.0.0.1. The password is typed at it, so it has to lead here, and nowhere else
check_name() {
  there=$(addresses_of p9m.lvh.me | tr '\n' ' ' | clean)
  [ -n "$there" ] || die "p9m.lvh.me has no address here: it should be 127.0.0.1, this computer. Either there is no network, or the DNS of a router or a company leaves out names that lead to your own computer (\"DNS rebinding protection\"): allow lvh.me there, or use another DNS server (1.1.1.1, 8.8.8.8), then run this again."
  home=''
  for a in $there; do
    case $a in
      127.0.0.1) home=yes ;;
      ::1) ;;
      *) die "p9m.lvh.me is $a here, not 127.0.0.1, so your password would go to another computer. The DNS server says so: use another one (1.1.1.1, 8.8.8.8), then run this again." ;;
    esac
  done
  [ -n "$home" ] || die "p9m.lvh.me is only ::1 here, and Purgatorium listens on 127.0.0.1. Use another DNS server (1.1.1.1, 8.8.8.8), then run this again."
}

# This computer's own IPv4 addresses, which only an admin lets a sandbox reach. Docker's own bridges come and go
host_addresses() {
  if [ "$SYSTEM" = Linux ] && have ip; then
    ip -4 -o addr show scope global 2>/dev/null | awk '$2 != "docker0" && $2 !~ /^(br-|veth)/ { split($4, a, "/"); print a[1] }'
  else
    ifconfig 2>/dev/null | awk '$1 == "inet" && $2 !~ /^127\./ { print $2 }'
  fi | sort -u | tr '\n' ',' | sed 's/,$//'
}

# --- Start

# Every port of ours that is open to more than this computer, as Docker really bound it. In doubt, a line too
open_ports() {
  ids=$(docker ps -q --filter "$OURS") || { echo "a port that Docker does not name"; return; }
  [ -n "$ids" ] || return 0
  # shellcheck disable=SC2086 # one word per container
  bound=$(docker inspect -f '{{$n := .Name}}{{range $p, $all := .NetworkSettings.Ports}}{{range $all}}{{$n}} {{.HostIp}}:{{.HostPort}}{{println}}{{end}}{{end}}' $ids 2>/dev/null) \
    || { echo "a port that Docker does not name"; return; }
  printf '%s\n' "$bound" | grep -v '^$' | grep -v ' 127\.0\.0\.1:[0-9]*$' | sed 's|^/||' | tr '\n' ' ' | clean
}

check_bindings() {
  open=$(open_ports)
  [ -n "$open" ] || return 0
  compose stop || die "Other computers can reach Purgatorium (${open% }), and it could not be stopped. Stop Docker."
  die "Purgatorium was stopped: other computers could have reached it (${open% }). It may listen on 127.0.0.1 only. Look for what changes the ports in $DIR/.env: P9M_API_BIND, or a compose file of your own in COMPOSE_FILE."
}

# An address of the form http(s)://name[:port]: only such a one is given to a program
is_address() { printf '%s\n' "$1" | LC_ALL=C grep -Eqx 'https?://[A-Za-z0-9][A-Za-z0-9.-]*(:[0-9]{1,5})?'; }

# Does the sign-in page answer? Traefik takes a moment after its start to know it. Asked here whatever the DNS says of the
# name, or whether there is one: that is check_name's matter
page_answers() {
  is_address "$URL" || return 0
  at=${URL#*://}
  case $at in *:*) ;; *) case $URL in https:*) at=$at:443 ;; *) at=$at:80 ;; esac ;; esac
  case $(curl -q -s -k -o /dev/null --noproxy '*' -m 5 --resolve "$at:127.0.0.1" -w '%{http_code}' "$URL/login") in 2?? | 3??) return 0 ;; esac
  return 1
}

# wait_ready [SERVICE]: until all are healthy and the sign-in page answers, or until this one service is healthy
wait_ready() {
  step "waiting until it is ready"
  end=$(($(date +%s) + P9M_WAIT))
  while :; do
    late=$(not_ready)
    if [ $# = 1 ]; then
      case ", $late" in *", $1 ("* | ", no service") ;; *) return 0 ;; esac
    elif [ -z "$late" ]; then
      if page_answers; then return 0; fi
      late="no answer at $URL"
    fi
    [ "$(date +%s)" -lt "$end" ] || die "Purgatorium is not ready after $((P9M_WAIT / 60)) minutes: $late. $LOGS says why.$AGAIN"
    sleep 2
  done
}

bring_up() {
  step "starting the services"
  UP=yes
  # Orphans: a service that this .env or release no longer has
  if compose up -d --remove-orphans; then started=yes; else started=; fi
  # At once, and also after a start that failed: a part of it may run
  check_bindings
  [ -n "$started" ] || die "The services did not start (above).$AGAIN"
  if [ -n "$STARTED" ]; then AGAIN=$STARTED LEFT=${STARTED# }; fi
  wait_ready
  check_bindings
  UP=
  ok "Purgatorium runs"
}

# script FILE WORD...: one of the executor's scripts for the admin
script() { file=$1; shift; compose exec -T p9m-executor node "/app/scripts/$file" "$@"; }

# name_failed TEXT WHAT: the sandboxes in FAILED= lines
name_failed() {
  printf '%s\n' "$1" | sed -n 's/^FAILED=//p' | while IFS= read -r name; do note "$(printf '%s' "$name" | clean) $2"; done
}

# SANDBOXES: how many run and sleep, in words
count_sandboxes() {
  out=$(script pause.mjs count) || return 1
  SANDBOXES="$(number "$(value RUNNING "$out")") running, $(number "$(value ASLEEP "$out")") asleep"
}

# Those that the last stop put to sleep. The server wakes them by itself too, so how many this call woke says nothing
wake_sandboxes() {
  if out=$(script pause.mjs start); then name_failed "$out" "did not start: see its page"
  else note "the sandboxes that p9m stop put to sleep could not be woken (above): start them on their page"; fi
  if count_sandboxes; then ok "sandboxes: $SANDBOXES"; fi
}

# What .env says, by the image
settings() {
  out=$(image show) || exit 1
  URL=$(value URL "$out") NAME=$(value USER "$out") PASSWORD=$(value PASSWORD "$out") INSTALLED=$(value VERSION "$out")
  URL=${URL%/}
  HTTP=$(value HTTP_PORT "$out") HTTPS=$(value HTTPS_PORT "$out") API=$(value P9M_API_PORT "$out")
}

browse() {
  is_address "$URL" || return 1
  if [ "$SYSTEM" = Darwin ]; then open "$URL" >/dev/null 2>&1; return; fi
  { [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ] && have xdg-open; } || return 1
  xdg-open "$URL" >/dev/null 2>&1 &
}

show_page() {
  if browse; then say "Opening the sign-in page: $URL"; else say "Open the sign-in page in your browser: $URL"; fi
}

# --- Install

# quoted PATH: as one would type it
quoted() { printf "'%s'" "$(printf '%s' "$1" | sed "s/'/'\\\\''/g")"; }

ask_gvisor() {
  if [ "$ENGINE" = desktop ]; then
    ask "Sandboxes run on gVisor. For that a service (p9m-gvisor) is root inside Docker Desktop's VM and can reach the
folders shared into it." || die "Purgatorium needs gVisor here to keep its sandboxes apart from your computer. Nothing was made."
    return
  fi
  case " $RUNTIMES " in *" gvisor "*) ok "gVisor is there"; return ;; esac
  ADD_GVISOR=yes
  SUDO=sudo
  if [ "$(id -u)" = 0 ]; then SUDO=''; elif ! have sudo; then
    die "Sandboxes run on gVisor, which only root can add to Docker, and there is no sudo here. Nothing was made."
  fi
  # What install-gvisor.sh would stop at, before a long download
  case $(uname -m) in
    x86_64 | aarch64) ;;
    *) die "Sandboxes run on gVisor, which has no release for this computer's processor ($(uname -m)). Nothing was made." ;;
  esac
  have systemctl || die "Sandboxes run on gVisor, and adding it to Docker needs systemd (systemctl), which is not here. Nothing was made."
  systemctl is-active --quiet docker || die "Sandboxes run on gVisor, and adding it needs Docker as the systemd service docker, which this one is not (Docker from snap, for example). Install Docker Engine from Docker's own packages (https://docs.docker.com/engine/install/), then run this again. Nothing was made."
  have flock || die "Sandboxes run on gVisor, and adding it to Docker needs flock: install util-linux, then run this again. Nothing was made."
  lacking=''
  for tool in jq zstd; do have "$tool" || lacking="$lacking $tool"; done
  packages=''
  if have apt-get; then
    # Said also where nothing seems to lack: root may find other programs than you do
    packages="
- installs what is missing of curl, jq and zstd with apt-get (apt-get update, apt-get install)${lacking:+; here:$lacking}"
  elif [ -n "$lacking" ]; then
    die "Sandboxes run on gVisor, and adding it to Docker needs these programs:$lacking. Install them, then run this again. Nothing was made."
  fi
  ask "Sandboxes run on gVisor, which this Docker does not have yet. After the download this adds it, as root:
    ${SUDO:+sudo }bash $(quoted "$DIR/install-gvisor.sh")
It does this:$packages
- downloads gVisor into /opt/gvisor
- writes its name into /etc/docker/daemon.json and lets Docker read that again without a restart: running containers go on
- downloads and runs a small test container (ghcr.io/csakaszamok/alpine)." || die "Purgatorium needs gVisor to keep its sandboxes apart from your computer. Nothing was made."
}

add_gvisor() {
  step "adding gVisor to Docker"
  ${SUDO:+sudo} bash "$DIR/install-gvisor.sh" || die "gVisor was not added (above).$AGAIN"
  find_docker
  case " $RUNTIMES " in *" gvisor "*) ;; *) die "Docker does not list gVisor after its install.$AGAIN" ;; esac
}

# whole FILE: this very launcher, to its last line
whole() {
  # shellcheck disable=SC2016 # the text of that line
  grep -Fqx "P9M_RELEASE=$P9M_RELEASE" "$1" && grep -Fqx "P9M_DIGEST=$P9M_DIGEST" "$1" && [ "$(tail -n 1 "$1")" = 'main "$@"; }' ]
}

# A copy of this file, for the command. Piped into sh it has none, so it is downloaded once more
copy_self() {
  if [ -f "$0" ] && whole "$0"; then cp "$0" "$WORK/p9m" && return; fi
  curl -fsSL "$RELEASES/download/$P9M_RELEASE/install.sh" -o "$WORK/p9m" || die "The p9m command could not be downloaded.$AGAIN"
  whole "$WORK/p9m" || die "The p9m command did not come whole.$AGAIN"
}

# The command, and a link to it where the PATH may find it. No shell file is edited
save_command() {
  { mkdir -p "$DIR/bin" && cp "$WORK/p9m" "$DIR/bin/p9m.new" && chmod 755 "$DIR/bin/p9m.new" && mv -f "$DIR/bin/p9m.new" "$DIR/bin/p9m"; } \
    || die "The p9m command could not be written to $DIR/bin.$AGAIN"
  P9M=$DIR/bin/p9m
  [ -n "${HOME:-}" ] || return 0
  bin=$HOME/.local/bin
  # A link of ours, also one that leads nowhere any more, is made anew; anything else there is the user's
  case $(readlink "$bin/p9m" 2>/dev/null) in
    */p9m/bin/p9m) ;;
    *) if [ -e "$bin/p9m" ] || [ -L "$bin/p9m" ]; then note "$bin/p9m is another program and stays: this one is $P9M"; return 0; fi ;;
  esac
  if ! { mkdir -p "$bin" && ln -sf "$P9M" "$bin/p9m"; } 2>/dev/null; then
    note "no link could be made in $bin: the command is $P9M"
    return 0
  fi
  P9M=$bin/p9m
  case ":$PATH:" in *":$bin:"*) P9M=p9m ;; *) ADD_PATH=yes ;; esac
}

get_image() {
  if docker image inspect "$IMAGE" >/dev/null 2>&1; then ok "the image is here"; return; fi
  [ -n "$P9M_DIGEST" ] || die "The image $IMAGE is not here, and this install.sh has no digest to download it by."
  step "downloading (about 1.5 GB the first time)"
  docker pull "$IMAGE" || die "The download did not finish (above).$AGAIN"
}

install() {
  for a; do
    case $a in
      --yes | -y) YES=yes ;;
      *) say "Unknown option $a. How to use it: install.sh [--yes]" >&2; exit 2 ;;
    esac
  done
  [ -n "$P9M_RELEASE" ] || die "This install.sh belongs to no release: take the one of a release, $RELEASES"
  if [ "$(id -u)" = 0 ] && [ -n "${SUDO_USER:-}" ]; then
    die "Run this without sudo: the folder and the p9m command would be root's, not yours. Where root is needed it asks."
  fi
  find_folder
  say "Purgatorium $VERSION, on this computer only. Folder: $DIR"
  find_docker
  if [ "$ENGINE" = desktop ]; then ok "Docker Desktop (Engine $engine) is running"; else ok "Docker Engine $engine is running"; fi
  another=$(look_for_another)
  [ -z "$another" ] || die "There is a Purgatorium (or something else called p9m) on this computer already, from $another. Two of them would share networks and volumes: nothing was made."
  look_at_folder
  if [ "$STATE" = installed ]; then
    ok "it is installed already"
    exec "$DIR/bin/p9m" update --open ${YES:+--yes}
  fi
  # One that goes on from an earlier run has volumes of its own already
  if [ "$STATE" = new ]; then look_for_leftovers; fi
  choose_ports
  check_name
  ok "p9m.lvh.me is this computer"
  ask_gvisor

  AGAIN=" The same line again goes on from here."
  LEFT="Purgatorium is not installed yet, and its services do not run.$AGAIN"
  # An earlier run may have come as far as starting them
  if runs; then LEFT="Purgatorium is not installed whole, and its services may run.$AGAIN"; fi
  new_work
  copy_self
  get_image
  confirm_ports
  mkdir -p "$DIR" || die "The folder $DIR could not be made."
  out=$(image setup --engine "$ENGINE" --http "$HTTP" --https "$HTTPS" --api "$API" --addresses "$(host_addresses)" \
    --version "$VERSION" ${P9M_DIGEST:+--digest "$P9M_DIGEST"} --gvisor yes) || die "The folder $DIR could not be set up (above).$AGAIN"
  # An .env that was there keeps the ports of that run, which may be taken since
  if [ "$(value NEW "$out")" != yes ]; then
    image ports --http "$HTTP" --https "$HTTPS" --api "$API" >/dev/null || die "The ports could not be set (above).$AGAIN"
  fi
  if [ -n "$ADD_GVISOR" ]; then add_gvisor; fi
  settings
  LEFT="Purgatorium is not installed whole, and its services may run.$AGAIN"
  bring_up
  save_command
  AGAIN='' LEFT=''
  # shellcheck disable=SC2016 # a command's name in quotes
  printf '\n  Address:   %s\n  User:      %s\n  Password:  %s  (keep it; `p9m password` makes a new one)\n\n' "$URL" "$NAME" "$PASSWORD"
  if [ -n "$ADD_PATH" ]; then
    say "To type just p9m, add this line to your shell's file (~/.profile, ~/.zshrc), then open a new terminal:"
    # shellcheck disable=SC2016 # for the user's file, as it is
    say '  export PATH="$HOME/.local/bin:$PATH"'
  fi
  show_page
  if [ "$P9M" != p9m ]; then P9M=$(quoted "$P9M"); fi
  say "Later: $P9M open"
  say "A project's folder in a sandbox, with a terminal: $P9M sbx . in that folder"
}

# --- The command

help() {
  cat <<END
p9m: Purgatorium $VERSION on this computer, in $DIR

  p9m open                    start it if it does not run, and open the sign-in page
  p9m sbx .                   this folder in a sandbox of its own, and a terminal there; the same one each time
  p9m start                   start it, and wake the sandboxes that p9m stop put to sleep
  p9m stop                    put the running sandboxes to sleep, and stop it
  p9m status                  whether it runs, its address, its sandboxes, whether a newer version is out
  p9m password                a new admin password; everyone is signed out
  p9m ports <http> <https>    other ports, as p9m ports 8080 8443
  p9m logs                    the services' logs, for a bug report
  p9m update [--yes]          go to the newest version, one minor version at a time; there is no way back
  p9m uninstall               remove it; it asks whether the sandboxes and their files go too
END
}

# For a start: nobody else may have taken a port since the last one
ports_free() {
  for p in "$HTTP" "$HTTPS" "$API"; do
    if ! our_port "$p" && answers "$p"; then
      die "Port $p is taken by $(owner "$p"), so Purgatorium was not started. Nothing was changed. Stop that program, or give Purgatorium other ports: p9m ports <http> <https>, as p9m ports 8080 8443."
    fi
  done
}

start() {
  settings
  ports_free
  LEFT="Purgatorium may run, or a part of it: p9m start goes on, p9m stop stops it."
  bring_up
  wake_sandboxes
  LEFT=
}

open_page() {
  settings
  if [ -n "$(not_ready)" ]; then start; fi
  case $URL in *://p9m.lvh.me | *://p9m.lvh.me:*) check_name ;; esac
  show_page
}

# put_to_sleep WHO BUSY: the sandboxes that run. WHO wakes them again, BUSY: what becomes of one that was busy. asleep: how
# many, empty: it did not go
put_to_sleep() {
  step "putting the sandboxes to sleep"
  if out=$(script pause.mjs stop); then
    asleep=$(number "$(value PAUSED "$out")")
    case $asleep in
      0) ok "no sandbox was put to sleep" ;;
      1) ok "1 sandbox put to sleep: $1 wakes it" ;;
      *) ok "$asleep sandboxes put to sleep: $1 wakes them" ;;
    esac
    name_failed "$out" "was still busy, as during a long backup, and $2"
  else
    asleep=
    note "the sandboxes could not be put to sleep (above): those that run go on running"
  fi
}

stop() {
  runs || { say "Purgatorium does not run."; return 0; }
  LEFT="Purgatorium may still run, with sandboxes that sleep already: p9m stop goes on, p9m start wakes them."
  put_to_sleep "p9m start" "may go on running: the next p9m start starts it again"
  if ! compose stop; then
    # Else they sleep on a server that runs
    if [ -n "$asleep" ]; then wake_sandboxes; fi
    die "Purgatorium could not be stopped (above)."
  fi
  ok "Purgatorium is stopped"
  [ -n "$asleep" ]
}

password() {
  # Only the running one can end the sessions that there are
  if [ -n "$(not_ready)" ]; then start; fi
  settings
  LEFT="A new password may be in .env already (grep ^ADMIN_PASSWORD= $(quoted "$DIR/.env") shows it). The old one may still count, and who was signed in may still be: run p9m password again, which makes another one."
  out=$(image password) || exit 1
  PASSWORD=$(value PASSWORD "$out")
  # The new one has to count before the sessions end: else the old one signs in again. Each in a subshell: its die must not
  # keep the new password from being shown
  trouble='' UP=yes
  if ! { compose up -d p9m-login && (wait_ready p9m-login); }; then
    trouble="The login service did not start again with it (above): the old password may still count. Run p9m password again."
  fi
  if ! (check_bindings); then
    # Stopped, or not even that
    trouble="Nobody was signed out, as other computers could reach Purgatorium (above). Once that is put right, run p9m password again."
  elif [ -z "$trouble" ] && ! script sign-out-all.mjs >/dev/null; then
    trouble="Whoever was signed in is still signed in (above). Run p9m password again."
  fi
  UP='' LEFT=''
  printf '\n  User:      %s\n  Password:  %s  (keep it: the old one is gone)\n\n' "$NAME" "$PASSWORD"
  [ -z "$trouble" ] || die "$trouble"
  say "Everyone was signed out."
}

is_port() { case $1 in '' | 0* | *[!0-9]*) return 1 ;; esac; [ ${#1} -le 5 ] && [ "$1" -le 65535 ]; }

ports() {
  if [ $# != 2 ] || ! is_port "$1" || ! is_port "$2"; then
    say "How to use it: p9m ports <http> <https>, as p9m ports 8080 8443" >&2
    exit 2
  fi
  [ "$1" != "$2" ] || die "The two ports have to be different. Nothing was changed."
  settings
  # Its container would still have it when Traefik's starts
  for p in "$1" "$2"; do
    [ "$p" != "$API" ] || die "Port $p is the one of Purgatorium's own API: take another. Nothing was changed."
  done
  PUBLISH=yes
  for p in "$1" "$2"; do usable "$p" || die "This does not go: $WHY. Nothing was changed."; done
  # The API's port stays, unless it is taken. Another is none of the two, nor one that Traefik has until it starts anew
  list=
  for p in "$API" $API_PORTS; do case $p in "$1" | "$2" | "$HTTP" | "$HTTPS") ;; *) list="$list $p" ;; esac; done
  # shellcheck disable=SC2086 # a list of ports
  first_usable $list
  LEFT="The new ports may be in $DIR/.env already, and Purgatorium may run, or a part of it: p9m start goes on."
  image ports --http "$1" --https "$2" --api "$PORT" >/dev/null || exit 1
  settings
  bring_up
  wake_sandboxes
  LEFT=
  say "The address is now $URL"
  say "SSH settings and project links that were fetched before have the old ports: fetch them again."
}

status() {
  settings
  late=$(not_ready)
  # As in update: .env is a step ahead of this command, so what runs may be of either version
  which=" $INSTALLED"
  if [ "$INSTALLED" != "$VERSION" ]; then which=''; between "$INSTALLED" "$VERSION"; fi
  if ! runs; then say "Purgatorium$which is stopped (p9m start starts it)"
  elif [ -n "$late" ]; then say "Purgatorium$which runs, but not all of it is well: $late"
  else say "Purgatorium$which runs"; fi
  if [ -z "$which" ]; then note "The update to $INSTALLED did not get to its end.$AGAIN"; fi
  say "  Address:    $URL"
  say "  Folder:     $DIR"
  if [ -z "$late" ] && count_sandboxes; then say "  Sandboxes:  $SANDBOXES"; fi
  [ -n "$which" ] || return 0
  # The only thing that asks the network: GitHub's list of releases
  if look_next; then
    if [ -n "$NEXT" ]; then say "  Newer:      $NEXT is out (p9m update)"; else say "  Newer:      none, this is the newest version"; fi
  fi
}

logs() {
  say "Look through them before you show them to others: they name your sandboxes." >&2
  compose logs --no-color --timestamps --tail 1000
}

# --- p9m sbx . : this folder in a sandbox of its own, and its terminal here

# choose QUESTION: what is typed, into answer. Enter is none of the choices
choose() {
  printf '%s ' "$1" >/dev/tty
  IFS= read -r answer </dev/tty || { answer=''; say; }
}

# stays TEXT: one thing more that stays when this ends before the terminal is open, and how to take it back
stays() {
  DONE="$DONE
  - $1"
  LEFT="This stays:$DONE
$GO_ON"
  AGAIN="
$LEFT"
}

# The folder of the shell that called this, into FOLDER: where it really is, so that every way to it gives one sandbox
this_folder() {
  # The x keeps a line break at the end of the name, which $(...) takes away
  FOLDER=$(pwd -P 2>/dev/null; echo x) FOLDER=${FOLDER%?x}
  case $FOLDER in /*) ;; *) FOLDER='' ;; esac
  { [ -n "$FOLDER" ] && [ -d "$FOLDER" ]; } || die "The folder you are in is gone. Go to one that is there, then run this again."
  [ "$(printf '%s' "$FOLDER" | clean)" = "$FOLDER" ] || die "The name of this folder has a line break or another control character in it, which Docker does not take. Nothing was made."
}

# For awk: a path as mountinfo and fstab write it, back to what it is. And: is a in the folder b, or b itself?
# shellcheck disable=SC2016 # awk's own
PATHS='
  function plain(s,  out, i) {
    out = ""
    while (match(s, /\\[0-3][0-7][0-7]/)) {
      i = RSTART
      out = out substr(s, 1, i - 1) sprintf("%c", substr(s, i + 1, 1) * 64 + substr(s, i + 2, 1) * 8 + substr(s, i + 3, 1))
      s = substr(s, i + 4)
    }
    return out s
  }
  function within(a, b) { return b == "/" || a == b || index(a, b "/") == 1 }
  function has(options, o) { return index("," options ",", "," o ",") > 0 }'

# look_at_mount FOLDER: HARD: yes: it is on a mount with nosuid,nodev. PLACE: in: a plain folder. self: mounted over itself.
# own: another mount of its own, as a disk. BELOW: something that is mounted in it.
# Gone as the kernel goes, from / into each mount that is met on the way: one that lies under a later mount of a parent
# folder, as an encrypted home is, is on the list too, and counts for nothing
look_at_mount() {
  out=$(OF=$1 LC_ALL=C awk "$PATHS"'
    # The mount that path is on. outer: the last one on the way to it that is not on the path itself
    function on(path,  here, next_one, i, n) {
      here = outer = top
      do {
        next_one = ""
        for (i = 1; i <= count; i++) {
          n = ids[i]
          if (n != here && parent[n] == here && within(path, at[n]) && (next_one == "" || length(at[n]) < length(at[next_one]))) next_one = n
        }
        if (next_one != "") here = next_one
        if (at[here] != path) outer = here
      } while (next_one != "")
      return here
    }
    BEGIN { of = ENVIRON["OF"] }
    { ids[++count] = $1; parent[$1] = $2; disk[$1] = $3; root[$1] = plain($4); at[$1] = plain($5); options[$1] = $6 }
    END {
      for (i = 1; i <= count; i++) if (at[ids[i]] == "/" && !(parent[ids[i]] in at)) top = ids[i]
      if (top == "") exit 1
      it = on(of); from = outer
      own = at[it] == of
      self = own && disk[it] == disk[from] && root[it] == (root[from] == "/" ? "" : root[from]) substr(of, at[from] == "/" ? 1 : length(at[from]) + 1)
      for (i = 1; i <= count; i++) { n = ids[i]; if (at[n] != of && within(at[n], of) && on(at[n]) == n) below = at[n] }
      print "HARD=" (has(options[it], "nosuid") && has(options[it], "nodev") ? "yes" : "no")
      print "PLACE=" (self ? "self" : own ? "own" : "in")
      print "BELOW=" below
    }' "$MOUNTS" 2>/dev/null) || out=''
  HARD=$(value HARD "$out") PLACE=$(value PLACE "$out") BELOW=$(value BELOW "$out")
}

cannot_tell() { die "How the sandboxes have this folder could not be told (above), so $BOX was not opened.$AGAIN"; }

# own_root: OWN: the folder that the volume of BOX, a sandbox that is there and may change this one, is made of: this folder
# or one that holds it. Its container keeps that one, whatever .env allows since. Empty: it has no container, as in deep
# sleep, and gets one by what .env allows
own_root() {
  OWN=''
  there=$(docker ps -a --filter "name=^$BOX\$" --format '{{.Names}}') || cannot_tell
  [ -n "$there" ] || return 0
  has=$(docker inspect -f '{{range .Mounts}}{{if .RW}}{{.Name}} {{.Destination}}{{println}}{{end}}{{end}}' "$BOX") || cannot_tell
  # Where the workspace template has the folder; in a virtual machine's container that is in the guest's root
  volume=$(printf '%s\n' "$has" | sed -n 's|^\(p9m_host_[0-9a-f]*\) \(/vm/rootfs\)\{0,1\}/mnt/workspace$|\1|p')
  [ -n "$volume" ] || return 0
  OWN=$(docker volume inspect -f '{{index .Options "device"}}' "$volume") && [ -n "$OWN" ] || cannot_tell
}

# on_plain FOLDER [ANOTHER]: NAMES: the sandboxes that run with the folder from a mount without the two options. Docker mounts it into
# a volume, which keeps the options it had for as long as one sandbox that runs has it, whatever is mounted since.
# What cannot be told is no reason to open one
on_plain() {
  NAMES=''
  volumes=$(docker volume ls -q --filter name=p9m_host_) || cannot_tell
  for volume in $volumes; do
    of=$(docker volume inspect -f '{{index .Options "device"}}|{{.Mountpoint}}' "$volume") || cannot_tell
    device=${of%|*}
    [ "${device%/}" = "${1%/}" ] || { [ -n "${2:-}" ] && [ "${device%/}" = "${2%/}" ]; } || continue
    # A sandbox is a compose project of its own
    users=$(docker ps --filter "volume=$volume" --format '{{.Label "com.docker.compose.project"}}|{{.Names}}') || cannot_tell
    [ -n "$users" ] || continue
    look_at_mount "${of##*|}"
    # A volume that is not on the list of mounts tells nothing: then it is not taken for a good one
    if [ "$HARD" = yes ] && [ "$PLACE" != in ]; then continue; fi
    NAMES="$NAMES
$(printf '%s\n' "$users" | sed -e 's/^|//' -e 's/|.*//')"
  done
  NAMES=$(printf '%s\n' "$NAMES" | sed '/^$/d' | sort -u | one_line)
}

# What /etc/fstab has for this folder: ours: it mounts it over itself as it has to be. other: something else. Or nothing
in_fstab() {
  OF=$1 LC_ALL=C awk "$PATHS"'
    /^[ \t]*#/ || NF < 2 { next }
    { at = plain($2); if (at != "/") sub(/\/+$/, "", at) }
    at != ENVIRON["OF"] { next }
    plain($1) == at && (has($4, "bind") || has($4, "rbind")) && has($4, "nosuid") && has($4, "nodev") { ours = 1; next }
    { other = 1 }
    END { if (other) print "other"; else if (ours) print "ours" }' "$FSTAB"
}

# The line that mounts FOLDER over itself. nofail: whatever is wrong with it, the computer starts. Then it has to be said
# that Docker waits for it. fstab ends a word at a space, so there one is written as its number
fstab_line() {
  at=$(printf '%s' "$1" | LC_ALL=C sed -e 's/\\/\\134/g' -e 's/ /\\040/g' -e "s/$(printf '\t')/\\\\011/g" -e 's/^#/\\043/')
  printf '%s %s none bind,nosuid,nodev,nofail,x-systemd.before=docker.service 0 0' "$at" "$at"
}

# not_opened WHY [HOW]: of a sandbox that is there, BOX: how to go on
not_opened() {
  die "$1
So $BOX was not opened, and is better asleep until then. ${2:-Mount the folder so}, then run p9m sbx . again. Or archive $BOX
in the console (the files in the folder stay): p9m sbx . then makes a new one, which can have the folder read-only."
}

# read_only WHY: the only way there is here. One that is there already has the folder to write in it, and stays so
read_only() {
  needs="only in a folder that is mounted with nosuid and nodev, two options without which its
programs could get rights on this computer."
  [ -z "$BOX" ] || not_opened "The sandbox $BOX may change the files in this folder. A sandbox may do that $needs $1"
  choose "A sandbox may change files $needs $1
The docs say more (Host folders, https://csakaszamok.github.io/p9m/latest/web-ui/#host-folders).
The sandbox can have the folder read-only. Go on? [r] read-only  [N] no:"
  case $answer in [Rr]) READONLY=--readonly ;; *) die "Nothing was made." ;; esac
}

# On Docker Engine a folder that a sandbox may change has to be on such a mount: the server takes a new one only so. Asks
# for what is to be done, into TODO: mount, line (of fstab) or nothing; or READONLY. With BOX it is asked for that one, which
# is there already: its folder was mounted so once, and nobody else looks whether it still is
ask_mount() {
  TODO='' OWN=''
  out=$(image root --source "$SOURCE" --p9m "$DIR" --docker "$DATA") || die "How this folder is allowed could not be told (above).$AGAIN"
  # Of a wider one that is allowed already the mount of that one counts
  ROOT=$(value ROOT "$out")
  [ -n "$ROOT" ] || ROOT=$SOURCE
  if [ -n "$BOX" ]; then own_root; fi
  # Both count: what its container has, and what it gets when the server makes it anew
  if [ -n "$OWN" ] && [ "$OWN" != "$ROOT" ]; then
    look_at_mount "$OWN"
    [ "$HARD" = yes ] || read_only "$BOX has it through $OWN, and that one is not mounted so: mount $OWN so, then run this again."
  fi
  look_at_mount "$ROOT"
  if [ "$HARD" = yes ] && { [ -n "$BOX" ] || [ "$PLACE" != self ] || [ "$ROOT" != "$SOURCE" ]; }; then return; fi
  if [ "$ROOT" != "$SOURCE" ]; then
    read_only "This one is in $ROOT, which is allowed already, and that one is not mounted so: mount $ROOT so, then run this again."
    return
  fi
  if [ -f "$FSTAB" ]; then entry=$(in_fstab "$SOURCE"); else entry=none; fi
  as=sudo
  if [ "$(id -u)" = 0 ]; then as=''; elif ! have sudo; then as=none; fi
  line=$(fstab_line "$SOURCE")

  if [ "$HARD" = yes ]; then
    # Only what a restart of the computer would forget. Without it all goes on, so nothing depends on it
    if [ -n "$entry" ] || [ "$as" = none ]; then return; fi
    choose "The folder is mounted with nosuid and nodev, as it has to be, but not by $FSTAB: after a restart of the computer it is a
plain folder again. This line at the end of $FSTAB, written with ${as:-root}, mounts it each time:
  $line
Add it? [y] yes  [N] no, go on without it:"
    case $answer in [Yy]) TODO=line ;; esac
    return
  fi

  why=''
  if [ -z "$HARD" ]; then why="How this folder is mounted cannot be told."
  elif [ "$PLACE" != in ]; then why="This one is a mount of its own, without them: add them to its options where it is mounted ($FSTAB), mount it again, then run this again."
  elif [ -n "$BELOW" ]; then why="In this one something else is mounted ($BELOW), so p9m does not change how it is mounted."
  elif [ "$entry" = other ]; then why="For this one $FSTAB has a line already, which does something else, so p9m leaves it alone."
  elif [ "$entry" = none ]; then why="There is no $FSTAB here to mount this one so."
  elif [ "$as" = none ]; then why="Only root can mount this one so, and there is no sudo here."; fi
  if [ -n "$why" ]; then read_only "$why"; return; fi

  if [ "$entry" = ours ]; then more="$FSTAB has the line for it already:
  $line"
  else more="and adds this line at the end of $FSTAB, which does it again at each start of the computer:
  $line"; fi
  instead="[r] read-only instead  "
  if [ -n "$BOX" ]; then instead=''; fi
  mounting="${as:+$as }mount -o bind,nosuid,nodev $(quoted "$SOURCE") $(quoted "$SOURCE")"
  choose "A sandbox may change files only in a folder that is mounted with nosuid and nodev, two options without which its
programs could get rights on this computer.${BOX:+ The sandbox $BOX may change this one, which is not mounted so (any more).}
This mounts the folder over itself with them, as root:
  $mounting
$more
The files stay where they are. While it is mounted the folder cannot be renamed or deleted. To undo it, once no sandbox has
this folder any more (archive the sandbox in the console, or remove the folder from it): delete the line, then
  ${as:+$as }umount $(quoted "$SOURCE")
Go on? [y] yes  ${instead}[N] no:"
  case $answer in
    [Yy]) TODO='mount'; return ;;
    [Rr]) if [ -z "$BOX" ]; then READONLY=--readonly; return; fi ;;
  esac
  [ -z "$BOX" ] || not_opened "The folder is not mounted with nosuid and nodev. This does it: $mounting"
  die "Nothing was made."
}

# What was said yes to in ask_mount. With the lock
mount_it() {
  case $TODO in '') return ;; line) add_line; return ;; esac
  # Another window may have done it meanwhile
  look_at_mount "$SOURCE"
  if [ "$HARD" != yes ]; then
    LEFT="The folder may be mounted over itself already. To undo it, once no sandbox has it any more: ${as:+$as }umount $(quoted "$SOURCE")
$GO_ON"
    # The mount before the line: a line that does not work is of no use
    ${as:+"$as"} mount -o bind,nosuid,nodev "$SOURCE" "$SOURCE" || die "The folder was not mounted (above), and nothing else was done. $GO_ON"
    stays "the folder is mounted over itself. To undo it, once no sandbox has it any more: ${as:+$as }umount $(quoted "$SOURCE")"
    look_at_mount "$SOURCE"
    [ "$HARD" = yes ] || die "The folder was mounted, but not with nosuid and nodev, so no sandbox may change its files.$AGAIN"
  fi
  [ "$entry" = ours ] || add_line
}

# Once more looked at as root, and never put behind a last line that has no end
add_line() {
  LEFT="$LEFT
The line may be in $FSTAB already."
  # shellcheck disable=SC2016 # for root's shell, as it is
  ${as:+"$as"} sh -c 'grep -Fqxe "$2" "$1" || { [ -z "$(tail -c 1 "$1")" ] || echo >> "$1"; printf "%s\n" "$2" >> "$1"; }' sh "$FSTAB" "$line" \
    && grep -Fqxe "$line" "$FSTAB" || die "The line could not be added to $FSTAB (above): look at its end.$AGAIN"
  stays "$FSTAB has this line at its end. To undo it, delete the line:
      $line"
}

# child_of PID: is that process, which started this one, still there? One whose parent ended gets another parent at once,
# so a number that a new process has by now is no answer here
child_of() {
  if { IFS= read -r stat < "$PROC/$$/stat"; } 2>/dev/null; then stat=${stat##*) } stat=${stat#* } parent=${stat%% *}
  else parent=$(ps -o ppid= -p $$ | tr -d ' '); fi
  [ "$parent" = "$1" ]
}

# born PID: when that process began, by which it is told from a later one with its number. Nothing: there is none, or it has
# ended and is only still on the list (Z)
born() {
  if [ -d "$PROC/$$" ]; then
    { IFS= read -r stat < "$PROC/$1/stat"; } 2>/dev/null || return 0
    # Its name may have spaces in it. The 22nd word of all
    # shellcheck disable=SC2086 # a word each
    set -- ${stat##*) }
    case $1 in Z) ;; *) echo "${20}" ;; esac
  else
    case $(ps -o stat= -p "$1") in Z*) return ;; esac
    # In the words and the time zone of no window
    TZ=UTC0 LC_ALL=C ps -o lstart= -p "$1" | LC_ALL=C tr -cd '0-9A-Za-z'
  fi
}
lives() { born_then=${1#*-}; [ -n "$born_then" ] && [ "$(born "${1%%-*}")" = "$born_then" ]; }

# hold LINK: takes that lock, or fails: then somebody has it, or had it, and it is to be tried again. A link is made in one
# step with its holder in it (PID-born), so no lock is without one. That of a dead holder is taken away only by who has the
# lock LINK.HOLDER, else a second window could take away the first one's new lock
hold() {
  ln -s "$ME" "$1" 2>/dev/null && return
  holder=$(readlink "$1") && [ -n "$holder" ] || return 1
  if lives "$holder"; then return 1; fi
  (hold "$1.$holder") || return 1
  if [ "$(readlink "$1")" = "$holder" ]; then rm -f "$1"; fi
  rm -f "$1.$holder"
  return 1
}

# lock: what changes .env or fstab, starts the services or makes a sandbox is done by one window at a time. A grant would
# be lost else, and one window's start would cut off what the other one makes
lock() {
  LOCK=$DIR/.sbx.lock ME=$$-$(born $$) said='' waits=0 failed=0
  until hold "$LOCK"; do
    other=$(readlink "$LOCK")
    if lives "$other"; then
      [ "$other" = "$said" ] || waits=0
      # Again every 30 s. Without -9 it would end only when what it runs does, which is what hangs
      [ $((waits % 30)) != 0 ] || step "another p9m sbx . (process ${other%%-*}) is at work: waiting for it. If it hangs: Ctrl+C in its window, or kill -9 ${other%%-*}"
      said=$other waits=$((waits + 1)) failed=0
      sleep 1
    else
      failed=$((failed + 1))
      [ $failed -lt 10 ] || die "Nothing can be written to $DIR.$AGAIN"
      [ $failed -lt 4 ] || sleep 1
    fi
  done
}
unlock() { if [ "$(readlink "$LOCK")" = "$ME" ]; then rm -f "$LOCK"; fi; ME=''; }

# keep_awake NAME PID: a process of its own (p9m __awake) that starts the sandbox's sleep countdown over as long as the p9m
# with the terminal, PID, lives and its window is there. One that sleeps all the same is not woken: somebody put it to sleep
keep_awake() {
  trap - EXIT HUP TERM
  trap '' INT
  while :; do
    child_of "$2" && terminal || return 0
    seconds=20
    if out=$(script sbx.mjs awake "$1"); then seconds=$(number "$(value NEXT "$out")"); fi
    [ ${#seconds} -le 4 ] && [ "$seconds" -le 3600 ] || seconds=3600
    [ "$seconds" -ge 20 ] || seconds=20
    while [ "$seconds" -gt 0 ]; do
      child_of "$2" && terminal || return 0
      sleep 5
      seconds=$((seconds - 5))
    done
  done
}

# find_box: BOX: the sandbox that has this folder, or empty: none has. WRITES: yes: it may change the files
find_box() {
  # Not none: a second one would be made
  out=$(script sbx.mjs find --source "$SOURCE") || die "Whether this folder has a sandbox could not be told (above).$AGAIN"
  # shellcheck disable=SC2046 # one word per name
  set -- $(printf '%s\n' "$out" | sandbox_names)
  BOX='' WRITES=''
  case $# in 0) return ;; 1) BOX=$1 ;; *) which_sandbox "$@" ;; esac
  if printf '%s\n' "$out" | grep -Fqx "WRITES=$BOX"; then WRITES=yes; fi
}

# others_made [TEXT]: waits until no sandbox is being made, also by the console: with a new folder in .env the services are
# made anew, in the middle of that. TEXT: what else to say when it does not end
others_made() {
  script sbx.mjs settled >/dev/null || die "The services have to start again for this folder, which cuts off a sandbox that is being made, and whether one is, or its end, is not known (above).${1:-}$AGAIN"
}

# A new one, into BOX, with MADE. Without: another window made one meanwhile
new_sandbox() {
  choose "The sandbox may read and CHANGE the files in $FOLDER.
Go on? [y] yes  [r] read-only  [N] no:"
  case $answer in
    [Yy]) if [ "$ENGINE" = linux ]; then ask_mount; fi ;;
    [Rr]) READONLY=--readonly ;;
    *) die "Nothing was made." ;;
  esac
  lock
  # The question may have stood there for long, or another window was waited for
  find_box
  if [ -n "$BOX" ]; then
    unlock
    if [ -z "$READONLY" ] || [ -z "$WRITES" ]; then note "another window made $BOX for this folder meanwhile: this opens it"; return; fi
    choose "Another window made $BOX for this folder meanwhile, and $BOX may CHANGE the files in it.
Open it all the same? [y] yes  [N] no:"
    case $answer in [Yy]) return ;; *) die "Nothing was opened, and no read-only sandbox was made." ;; esac
  fi
  others_made " Nothing was changed."
  mount_it
  allowed="the folder is in HOST_MOUNT_ROOTS in $DIR/.env, so sandboxes may be given it. To undo it: delete it there, then p9m start"
  LEFT="This may stay:$DONE
  - $allowed
$GO_ON"
  out=$(image allow --source "$SOURCE" --p9m "$DIR" --docker "$DATA") || die "The folder could not be allowed (above).$AGAIN"
  if [ "$(value ADDED "$out")" = yes ]; then stays "$allowed"; else LEFT=${AGAIN# }; fi
  # Once more, as the mount may have waited for a password. Also when it was in there: a run that was cut off may have left
  # it so, without the services knowing
  others_made
  bring_up
  step "making the sandbox: a new one takes 2 to 4 minutes, as its image is put into it; after that this folder opens in seconds"
  before=$LEFT
  LEFT="The sandbox may still be being made. That goes on by itself: the console and p9m logs show how it gets on, and p9m sbx . in this
folder waits for it and opens it. $before"
  out=$(script sbx.mjs create --source "$SOURCE" ${READONLY:+"$READONLY"}) || die "There is no sandbox to open (above).$AGAIN"
  unlock
  BOX=$(printf '%s\n' "$out" | sandbox_names | head -n 1)
  [ -n "$BOX" ] || die "The sandbox was made, but not named.$AGAIN"
  MADE=yes
  ok "sandbox $BOX, $(value URL "$out")"
}

# Before BOX, which may change the files, is woken on Docker Engine: its folder has to be mounted as when it was made, and
# one that runs already goes on with the mount it was started with
see_to_mount() {
  ask_mount
  if [ -n "$TODO" ]; then lock; mount_it; unlock; fi
  on_plain "$ROOT" "$OWN"
  if [ -z "$NAMES" ]; then return; fi
  list=$NAMES
  choose "The folder is mounted with nosuid and nodev now. What ran before goes on without them until all of it has slept: $list
This puts it to sleep, which ends the programs in it (their files stay), and then opens $BOX.
Go on? [y] yes  [N] no:"
  case $answer in [Yy]) ;; *) not_opened "Programs in $list could get rights on this computer through the folder." "Put to sleep in the console: $list" ;; esac
  for name in $list; do
    step "putting $name to sleep"
    script sbx.mjs sleep "$name" >/dev/null || die "$name could not be put to sleep (above), so $BOX was not opened. $GO_ON"
  done
  on_plain "$ROOT" "$OWN"
  [ -z "$NAMES" ] || die "This still runs with the folder as it was mounted before, so $BOX was not opened: $NAMES. Put it to sleep in the console. $GO_ON"
}

# Only what can be one goes on to a command
sandbox_names() { LC_ALL=C sed -n 's/^NAME=\([a-z0-9][a-z0-9_-]*\)$/\1/p'; }

# There may be several, made in the console
which_sandbox() {
  n=0 names=''
  for name; do
    n=$((n + 1)) names="$names
  $n  $name"
  done
  choose "This folder is in $n sandboxes:$names
Which one? [1-$n], Enter for none:"
  n=0
  for name; do n=$((n + 1)); if [ "$answer" = $n ]; then BOX=$name; fi; done
  [ -n "$BOX" ] || die "Nothing was opened."
}

sbx() {
  terminal || die "p9m sbx . opens a terminal in the sandbox, and there is no terminal here."
  if [ "$(id -u)" = 0 ] && [ -n "${SUDO_USER:-}" ]; then die "Run this without sudo: where root is needed it asks."; fi
  [ -n "${HOME:-}" ] || die "HOME is not set, so nobody can tell whether this folder is your home, which no sandbox gets."
  this_folder
  case $SYSTEM in Darwin) os=macos ;; *) os=linux ;; esac
  # Its refusals are said by itself
  out=$(image folder --os "$os" --path "$FOLDER" --home "$(physical "$HOME")" --p9m "$DIR" --docker "$DATA") || exit 1
  SOURCE=$(value SOURCE "$out")
  [ -n "$SOURCE" ] || die "What Docker calls this folder could not be told. Nothing was made."
  # Here Docker calls a folder what the computer does. Bytes that are no UTF-8 come back as others
  [ "$SOURCE" = "$FOLDER" ] || die "The name of this folder, or of one it is in, is not written in UTF-8, so Docker would be given another folder. Rename it, then run this again. Nothing was made."
  if [ -n "$(not_ready)" ]; then
    # Another window may be making them anew just now
    lock
    if [ -n "$(not_ready)" ]; then start; fi
    unlock
  fi
  GO_ON="Run p9m sbx . again in this folder: it goes on from there."
  LEFT="Nothing was made." AGAIN=" $GO_ON"
  find_box
  [ -n "$BOX" ] || new_sandbox
  if [ -z "$MADE" ]; then
    LEFT="The sandbox $BOX was not opened. $GO_ON"
    if [ -z "$WRITES" ]; then note "$BOX has this folder read-only: it cannot change the files here"
    elif [ "$ENGINE" = linux ]; then see_to_mount; fi
  fi
  LEFT="The sandbox $BOX stays, and falls asleep by itself. p9m sbx . in this folder opens it again."
  AGAIN=" $LEFT"
  if [ -z "$MADE" ]; then
    script sbx.mjs wake "$BOX" >/dev/null || die "The sandbox $BOX could not be started (above)."
    ok "sandbox $BOX"
  fi
  open_terminal
}

open_terminal() {
  TTY=$(stty -g </dev/tty 2>/dev/null)
  sh "$DIR/bin/p9m" __awake "$BOX" "$$" </dev/null >/dev/null 2>&1 &
  KEEPER=$!
  before=$LEFT
  LEFT="$LEFT
If its terminal is still being made, that goes on by itself: the sandbox's page in the console has the container workspace then."
  out=$(script sbx.mjs shell "$BOX") || die "The terminal did not open (above).$AGAIN"
  LEFT=$before
  set --
  while IFS= read -r line; do
    case $line in ARG=*) set -- "$@" "${line#ARG=}" ;; esac
  done <<END
$out
END
  # These words are run, so they have to be of this sandbox
  { [ $# -gt 4 ] && [ "$1 $2 $3 $4" = "exec -i -t $BOX" ]; } || die "Purgatorium does not say how the terminal is opened.$AGAIN"
  docker "$@" </dev/tty
  code=$?
  # Cut off, as by a sandbox that was put to sleep: a program in it may have left the screen, the cursor or the mouse to itself
  if [ $code -gt 128 ]; then printf '\033[?1047l\033[?25h\033[?1000l\033[?1002l\033[?1003l\033[?1006l\033[0m\n' >/dev/tty; fi
  exit $code
}

# --- Update

is_version() { printf '%s\n' "$1" | LC_ALL=C grep -Eqx '[0-9]+[.][0-9]+[.][0-9]+'; }

# The version in .env, which a step that did not get to its end may have written already
env_version() { sed -n 's/^P9M_VERSION=\([^@]*\).*/\1/p' "$DIR/.env" | tail -n 1 | clean; }

# NEXT: the version after INSTALLED, by GitHub's list of releases and the image's rule; empty: there is none
look_next() {
  out=$(NET=bridge; image next --installed "$INSTALLED") || return 1
  NEXT=$(value NEXT "$out")
  [ -z "$NEXT" ] || is_version "$NEXT" || { note "what should be the next version is none"; return 1; }
}

sha256() { if have sha256sum; then sha256sum <"$1"; else shasum -a 256 <"$1"; fi | cut -d' ' -f1; }

# WORK: an empty temporary folder, in place of one that is there
new_work() { tidy; WORK=$(mktemp -d "${TMPDIR:-/tmp}/p9m.XXXXXX") || die "No temporary folder could be made.$AGAIN"; }

# The release of the p9m command in the folder. It is saved last, so that is the last step that got to its end
saved_version() { sed -n 's/^P9M_RELEASE=v//p' "$DIR/bin/p9m" 2>/dev/null | head -n 1 | clean; }

# between NEW OLD: the new files are there, and it is not known of which version the services are
between() { AGAIN=" The files in $DIR are those of $1 already, and the services may still be those of $2. There is no way back: p9m update goes on from there."; LEFT=${AGAIN# }; }

# where_it_is: at which version a step ends that has not changed anything yet
where_it_is() {
  saved=$(saved_version)
  if [ "$saved" = "$INSTALLED" ]; then AGAIN=" Purgatorium is still at $INSTALLED: p9m update goes on from there."; LEFT=${AGAIN# }
  else between "$INSTALLED" "${saved:-an older version}"; fi
}

# go_to VERSION: that release's own launcher does the step. This one ends here, so nothing is written over a script that a
# shell still reads
go_to() {
  where_it_is
  new_work
  step "getting the p9m command of $1"
  for file in SHA256SUMS install.sh; do
    curl -fsSL "$RELEASES/download/v$1/$file" -o "$WORK/$file" || die "$file of $1 could not be downloaded.$AGAIN"
  done
  # One line for just this name, else it is not known what the file should be
  wanted=$(LC_ALL=C sed -n 's/^\([0-9a-f]*\) [ *]install\.sh$/\1/p' "$WORK/SHA256SUMS")
  { [ ${#wanted} = 64 ] && [ "$(sha256 "$WORK/install.sh")" = "$wanted" ]; } \
    || die "The install.sh of $1 is not the one that its SHA256SUMS names, so it was not run.$AGAIN"
  { grep -Fqx "P9M_RELEASE=v$1" "$WORK/install.sh" && [ "$(tail -n 1 "$WORK/install.sh")" = 'main "$@"; }' ]; } \
    || die "The install.sh of $1 is not whole, or of another release, so it was not run.$AGAIN"
  { mkdir -p "$DIR/bin" && mv -f "$WORK/install.sh" "$DIR/bin/next.sh"; } || die "Nothing could be written to $DIR/bin.$AGAIN"
  # An exec leaves the trap behind
  tidy
  exec sh "$DIR/bin/next.sh" --update "$DIR" ${OPEN:+--open} ${YES:+--yes}
}

# --open is the install line's: then open it, also where there is nothing newer, or a no to it. A step that fails ends before that
update_options() {
  for a; do
    case $a in
      --yes | -y) YES=yes ;;
      --open) OPEN=yes ;;
      *) say "How to use it: p9m update [--yes]" >&2; exit 2 ;;
    esac
  done
}

update() {
  settings
  if [ "$INSTALLED" != "$VERSION" ]; then
    # .env is a step ahead of this command: that step did not get to its end. It was asked for, and has no way back
    say "The update to $INSTALLED did not get to its end: it goes on."
    is_version "$INSTALLED" || die "$DIR/.env has no version in P9M_VERSION. Nothing was changed."
    # A newer patch of it may be what puts it right. A later minor version has to wait until this one ran
    if look_next; then case $NEXT in "${INSTALLED%.*}".*) go_to "$NEXT" ;; esac; fi
    go_to "$INSTALLED"
  fi
  if ! look_next; then
    [ -n "$OPEN" ] || die "Whether there is a newer version could not be told (above). Nothing was changed."
  elif [ -z "$NEXT" ]; then
    say "Purgatorium $INSTALLED is the newest version."
  elif [ -n "$OPEN" ] && [ -z "$YES" ] && ! terminal; then
    note "$NEXT is out: p9m update installs it"
  elif ask "Purgatorium $INSTALLED is installed, and $NEXT is out. The update goes to the newest version, one minor version at a time.
There is no way back to an older one."; then
    go_to "$NEXT"
  else
    say "Nothing was changed."
  fi
  if [ -n "$OPEN" ]; then open_page; fi
}

# One step of an update: the launcher before this one ended with it (go_to). It was asked there, so nothing is asked here
update_here() {
  [ -n "$P9M_RELEASE" ] || die "This install.sh belongs to no release."
  DIR=${1:-}
  [ $# = 0 ] || shift
  update_options "$@"
  { [ -n "$DIR" ] && [ "$(physical "$DIR")" = "$DIR" ] && ours; } || die "There is no Purgatorium in ${DIR:-no folder}. Nothing was changed."
  LOGS="p9m logs"
  # The image of this version is not here yet, so .env is read here
  INSTALLED=$(env_version)
  where_it_is
  say "Purgatorium $INSTALLED: update to $VERSION"
  find_docker
  new_work
  copy_self
  rm -f "${DIR:?}/bin/next.sh"
  get_image
  only_ours "Nothing was changed."
  settings
  ports_free
  # Without --gvisor: that stays as it is. So do the ports and the secrets of an .env that is there
  image setup --engine "$ENGINE" --http "$HTTP" --https "$HTTPS" --api "$API" --addresses "$(host_addresses)" \
    --version "$VERSION" ${P9M_DIGEST:+--digest "$P9M_DIGEST"} >/dev/null || die "The folder $DIR could not be set up (above).$AGAIN"
  between "$VERSION" "${saved:-$INSTALLED}"
  STARTED=" Purgatorium is at $VERSION now, and there is no way back: p9m update goes on from there."
  settings
  bring_up
  wake_sandboxes
  save_command
  AGAIN='' LEFT='' STARTED=''
  ok "Purgatorium is at $VERSION"
  if ! look_next; then note "whether there is a newer version could not be told (above): p9m update looks again"
  elif [ -n "$NEXT" ]; then go_to "$NEXT"
  else say "Purgatorium $VERSION is the newest version."; fi
  if [ -n "$OPEN" ]; then open_page; fi
}

# --- Uninstall

# FOUND: how much of the user's there is, and the names of what Docker holds for this install, by the image
# (services/local/inventory.ts). The sandboxes' files are root's and other users': it is root here, in a folder it can only
# read, with the one right to pass over whose the files are. PREFIX: SANDBOX_PREFIX as the image reads it, which docker
# compose does too: this file's own reading of .env would be a second one
look_inside() {
  FOUND=$(AS=0:0 RIGHT=DAC_OVERRIDE MOUNT=,readonly; image inventory) || return 1
  # Whole: a list cut short would look like a computer without sandboxes
  for key in SANDBOXES ARCHIVES BACKUPS PREFIX VOLUME; do [ -n "$(value "$key" "$FOUND")" ] || return 1; done
  PREFIX=$(value PREFIX "$FOUND")
  printf '%s\n' "$PREFIX" | LC_ALL=C grep -Eqx '[a-z0-9][a-z0-9_-]*' || { note "SANDBOX_PREFIX in $DIR/.env cannot begin a sandbox's name: correct it"; return 1; }
}

listed() { printf '%s\n' "$FOUND" | LC_ALL=C sed -n "s/^$1=//p"; }

# The volume of a host folder, or of a base that system folders lie over
BASE='p9m_base_sha256[.][0-9a-f]{64}[.][0-9]+[.][0-9]+'
FULL="p9m_host_[0-9a-f]{12}|$BASE"

# names KIND: of the names on stdin those that are ours by their form. What is removed goes by them, so they are not trusted
# blindly: only a sandbox's (it begins with SANDBOX_PREFIX) or Purgatorium's own, a host folder's or a base's volume only in
# full, and nothing that could be an option or a pattern
names() {
  case $1 in
    CONTAINER) LC_ALL=C grep -Ex "$PREFIX-[a-z0-9_-]+" ;;
    NETWORK) LC_ALL=C grep -Ex "$PREFIX-[a-z0-9_-]+_[a-z0-9_-]+" ;;
    IMAGE) LC_ALL=C grep -Ex '[a-z0-9][A-Za-z0-9._/:@-]*' ;;
    *) LC_ALL=C sed -En -e "/^($FULL)\$/p" -e "/^p9m_(host|base)_/d" -e "/^(p9m_[a-z0-9_-]+|$PREFIX-[a-z0-9_-]+_[a-z0-9_-]+)\$/p" ;;
  esac
}

# in_docker KIND: all that Docker has of it, as "<compose project>|<name>" lines
in_docker() {
  case $1 in
    CONTAINER) docker ps -a --format '{{.Label "com.docker.compose.project"}}|{{.Names}}' ;;
    NETWORK) docker network ls --format '{{.Label "com.docker.compose.project"}}|{{.Name}}' ;;
    VOLUME) docker volume ls --format '{{.Label "com.docker.compose.project"}}|{{.Name}}' ;;
  esac || die "Docker does not say what it has (above).$AGAIN"
}

# of_sandboxes [own]: of such lines on stdin the names that belong to a sandbox, by the compose project, which is the name of
# its folder: so whatever its file says, and if nobody can read it. The container that holds its system folders has no
# project, but its name. own: only those with a name of that sandbox
of_sandboxes() {
  { listed PROJECT; echo '|'; cat; } | LC_ALL=C awk -v own="${1:-}" '
    !body { if ($0 == "|") body = 1; else ours[$0] = 1; next }
    {
      at = index($0, "|"); project = substr($0, 1, at - 1); name = substr($0, at + 1)
      if (project == "" && name ~ /-holder$/) project = substr(name, 1, length(name) - 7)
      if (!(project in ours)) next
      if (own == "" || name == project || index(name, project "-") == 1 || index(name, project "_") == 1) print name
    }'
}

# there KIND: what is removed: ours by the list or by its sandbox, by its form too, and in Docker, compared whole
there() {
  has=$(in_docker "$1") || exit 1
  { { listed "$1"; printf '%s\n' "$has" | of_sandboxes own; } | names "$1" | sort -u
    printf '%s\n' "$has" | sed 's/^[^|]*|//' | sort -u; } | sort | uniq -d
}

# still_there KIND: what Docker has of the sandboxes after that
still_there() {
  has=$(in_docker "$1") || exit 1
  printf '%s\n' "$has" | of_sandboxes
}

# helpers VOLUME...: Purgatorium's helper containers (label p9m.helper) that hold one of these volumes. Docker compares the names whole
helpers() {
  set -- "$@" --
  while [ "$1" != -- ]; do set -- "$@" --filter "volume=$1"; shift; done
  shift
  # Without a volume it would be all of them, those of another Purgatorium too
  [ $# != 0 ] || return 0
  docker ps -a --filter label=p9m.helper "$@" --format '{{.Names}}' || die "Docker does not say what it has (above).$AGAIN"
}

# What is large and may be of use to another Purgatorium on this Docker, or to nobody: nothing says which. So it is named,
# and stays. A base that a container uses is not named
others_may_use() {
  names=$(in_docker VOLUME 2>/dev/null | sed 's/^[^|]*|//' | LC_ALL=C grep -Ex "p9m-restic-cache|$BASE")
  for name in $names; do
    case $name in p9m-restic-cache) what="the cache of the backups" ;; *) what="the system folders of an image" ;; esac
    users=$(docker ps -a -q --filter "volume=$name" 2>/dev/null) && [ -z "$users" ] || continue
    say "Still in Docker, and maybe large: $what. If no other Purgatorium on this Docker needs it: docker volume rm $name"
  done
}

# Helpers that were at work when the server was stopped: a measurement of the disk, a backup, a copy. Nobody waits for them
# any more, and one that has ended may stay for good. It keeps its volumes and Purgatorium's image from being removed. They
# have no name to know them by, only what they hold
remove_helpers() {
  volumes=$(there VOLUME) || exit 1
  # shellcheck disable=SC2086 # one word per name
  ids=$(helpers $volumes) || exit 1
  [ -n "$ids" ] || return 0
  # Stopped first: a backup then takes its lock off the repository, for which it gets the 20 seconds that
  # the server gives it. Most go by themselves after that, maybe just as they are removed here, so what counts is not how
  # that ended but what is there after it
  # shellcheck disable=SC2086 # one word per name
  { docker stop -t 20 $ids; docker rm -f -v $ids; } >/dev/null 2>&1
  # shellcheck disable=SC2086 # one word per name
  ids=$(helpers $volumes) || exit 1
  [ -n "$ids" ] || return 0
  sleep 1
  # shellcheck disable=SC2086 # one word per name
  ids=$(helpers $volumes) || exit 1
  [ -n "$ids" ] || return 0
  NOT_ALL=yes
  note "a helper container of Purgatorium's could not be removed. Try it yourself: docker rm -f $(printf '%s\n' "$ids" | tr '\n' ' ' | clean)"
}

# Is the folder one that may be deleted whole? Else says why not
own_folder_only() {
  case $DIR in
    /*/p9m | /p9m) ;;
    *) die "The folder $DIR is not called p9m, so it is not deleted. Nothing was removed." ;;
  esac
  { ours && [ ! -L "$DIR" ] && [ "$(physical "$DIR")" = "$DIR" ]; } || die "The folder $DIR is not the one of the install. Nothing was removed."
  case $(physical "${HOME:-}")/ in
    "$DIR"/*) die "Your home folder is in $DIR, so that is not deleted. Nothing was removed." ;;
  esac
}

# All in the folder but what p9m uninstall needs to run again: .env, the command, and every compose file, the user's too, as
# docker compose does nothing without one that COMPOSE_FILE names. By a container: the files are root's and other users' too,
# hence its two rights. It goes into nothing that is mounted there from elsewhere, and follows no link. find takes a name for
# a pattern
empty_folder() {
  set --
  for file in "$DIR"/*.yml "$DIR"/*.yaml; do
    [ ! -f "$file" ] || set -- "$@" ! -path "/p9m/$(printf '%s\n' "${file##*/}" | LC_ALL=C sed 's/[][*?\\]/\\&/g')"
  done
  docker run --rm --pull never --network none --log-driver none --read-only --cap-drop ALL --cap-add DAC_OVERRIDE --cap-add FOWNER \
    --security-opt no-new-privileges --user 0:0 --mount "type=bind,source=${DIR:?},target=/p9m,bind-recursive=disabled" --entrypoint find "$IMAGE" \
    /p9m -xdev -mindepth 1 ! -path /p9m/.env ! -path /p9m/bin ! -path /p9m/bin/p9m "$@" -delete
}

# What empty_folder left. docker-compose.yml first: without it an uninstall that goes on asks docker compose for nothing
rest_of_folder() {
  rm -f "${DIR:?}/docker-compose.yml" || return 1
  for file in "$DIR"/*.yml "$DIR"/*.yaml; do [ ! -f "$file" ] || rm -f "$file" || return 1; done
  rm -f "${DIR:?}/.env" "${DIR:?}/bin/p9m" && rmdir "${DIR:?}/bin" && rmdir "${DIR:?}"
}

# Does Docker have a container of the project, or a network? In doubt yes: then docker compose says what is wrong
has_container() { ids=$(docker ps -a -q --filter "$OURS") || return 0; [ -n "$ids" ]; }
has_network() { ids=$(docker network ls -q --filter "$OURS") || return 0; [ -n "$ids" ]; }

# The images of the release's own compose files. One that only a file of the user's names may be made here, and nobody could
# have it back
own_images() {
  set --
  for file in docker-compose.yml docker-compose.desktop.yml docker-compose.local.yml; do [ ! -f "$DIR/$file" ] || set -- "$@" -f "$file"; done
  compose "$@" config --images 2>/dev/null
}

# By its id, and never by force: an image that has another name too, or a container of the user's, stays
remove_image() {
  id=$(docker image inspect -f '{{.Id}}' "$1" 2>/dev/null) || return 0
  docker image rm "$id" >/dev/null 2>&1 || note "the image $1 stays: something else uses it"
}

many() { if [ "$1" = 1 ]; then echo "1 $2"; else echo "$1 $3"; fi; }

uninstall() {
  terminal || die "p9m uninstall asks whether the sandboxes go too, and there is no terminal to ask on. Nothing was removed."
  # Not in a folder that goes
  cd / || exit 1
  if ! docker image inspect "$IMAGE" >/dev/null 2>&1; then get_image; fi
  look_inside || die "What there is could not be listed (above). Nothing was removed."
  INSTALLED=$(env_version)
  sandboxes=$(number "$(value SANDBOXES "$FOUND")") archives=$(number "$(value ARCHIVES "$FOUND")") backups=
  if [ "$(value BACKUPS "$FOUND")" = yes ]; then backups=", and backups on this computer"; fi
  say "This removes Purgatorium $INSTALLED from this computer: its containers, networks and images, and the p9m command.
It has $(many "$sandboxes" sandbox sandboxes) and $(many "$archives" "archived sandbox" "archived sandboxes")$backups.

Press Enter to keep them: their files stay in Docker's volumes and in $DIR, and a new install finds them.
Type delete to remove them too, with all that is in $DIR. Nobody can bring them back."
  printf '> ' >/dev/tty
  IFS= read -r word </dev/tty || { say; die "Nothing was removed."; }
  case $word in
    '') ;;
    delete) own_folder_only ;;
    *) die "That was neither Enter nor the word delete. Nothing was removed." ;;
  esac

  # Once more: the question may have stood there for long
  only_ours "Nothing was removed."
  AGAIN=" Run p9m uninstall again: it goes on from there."
  LEFT="A part of Purgatorium may be removed already.$AGAIN"
  images='' nothing="Nothing was removed."
  # An uninstall that was cut off may have deleted it
  if [ -f "$DIR/docker-compose.yml" ]; then
    images=$(own_images)
    if [ -z "$word" ] && runs; then put_to_sleep "a new install" "is stopped with the others"; fi
    # Not without need: an uninstall that was cut off may have deleted a compose file of the user's in a subfolder, and
    # without that docker compose does nothing. Then no container is left
    if has_container; then
      compose stop || die "Purgatorium could not be stopped (above), so nothing was removed.$AGAIN"
      nothing="The services were stopped, and nothing was removed."
    fi
  fi
  # Once more: while the question stood there, a sandbox may have been made
  look_inside 2>/dev/null || die "What there is could not be listed. $nothing$AGAIN"
  only_ours "$nothing"
  strange=$(for kind in CONTAINER NETWORK VOLUME; do { listed $kind; listed $kind | names $kind; } | sort | uniq -u; done | tr '\n' ' ' | clean)
  if [ -n "$strange" ]; then note "not of this install by their names, so they stay: ${strange% }"; fi

  step "removing the containers and networks"
  containers=$(there CONTAINER) || exit 1
  # shellcheck disable=SC2086 # one word per name
  if [ -n "$containers" ]; then
    # Files that stay are closed in good order first. -v: only the volumes without a name go with their container
    if [ -z "$word" ]; then docker stop $containers >/dev/null && docker rm $containers >/dev/null
    else docker rm -f -v $containers >/dev/null; fi || NOT_ALL=yes
  fi
  remove_helpers
  networks=$(there NETWORK) || exit 1
  # shellcheck disable=SC2086 # one word per name
  if [ -n "$networks" ]; then docker network rm $networks >/dev/null || NOT_ALL=yes; fi
  if [ -f "$DIR/docker-compose.yml" ] && { has_container || has_network; }; then compose down --remove-orphans || NOT_ALL=yes; fi
  if [ -n "$word" ]; then
    step "removing the volumes"
    volumes=$(there VOLUME) || exit 1
    # shellcheck disable=SC2086 # one word per name
    if [ -n "$volumes" ]; then docker volume rm $volumes >/dev/null || NOT_ALL=yes; fi
  fi
  [ -z "$NOT_ALL" ] || die "Not all of it could be removed (above). $DIR and the p9m command are still here: put it right, then run p9m uninstall again."

  # All of the list is gone. What project p9m still has is from a compose file of the user's own, and no fault
  own=''
  if [ -n "$word" ]; then
    has=$(in_docker VOLUME) || exit 1
    own=$(printf '%s\n' "$has" | sed -n 's/^p9m|//p' | one_line)
  fi

  # What is there all the same: said, not guessed at
  left='' of_folder='' roots='' unread_roots=$(listed ROOTS)
  for kind in CONTAINER NETWORK ${word:+VOLUME}; do
    rest=$(still_there $kind) || exit 1
    if [ -n "$rest" ]; then of_folder=yes; fi
    if [ $kind = VOLUME ]; then
      # Those of HOST_MOUNT_ROOTS as it is now are gone. It may have had other folders once, or it could not be read
      has=$(in_docker VOLUME) || exit 1
      roots=$(printf '%s\n' "$has" | sed 's/^[^|]*|//' | LC_ALL=C grep -Ex 'p9m_host_[0-9a-f]{12}')
      rest="$rest
$roots"
    fi
    if [ $kind = NETWORK ]; then
      stack=$(docker network ls --filter "$OURS" --format '{{.Name}}') || die "Docker does not say what it has (above).$AGAIN"
      rest="$rest
$stack"
    fi
    rest=$(printf '%s\n' "$rest" | sort -u | tr '\n' ' ' | clean) rest=${rest# } rest=${rest% }
    # Docker removes no network that a container is in
    if [ $kind = NETWORK ]; then
      for net in $rest; do
        for who in $(docker network inspect -f '{{range .Containers}}{{println .Name}}{{end}}' "$net" 2>/dev/null); do
          left="$left
  $net is in use by the container $who: first stop it, or: docker network disconnect $net $who"
        done
      done
    fi
    case $kind in CONTAINER) remove="docker rm -f" ;; NETWORK) remove="docker network rm" ;; *) remove="docker volume rm" ;; esac
    if [ -n "$rest" ]; then left="$left
  $remove $rest"; fi
  done
  unread=$(listed UNREAD | while IFS= read -r at; do printf '  %s/%s\n' "$DIR" "$at"; done)
  if [ -n "$left$unread" ]; then
    die "Purgatorium is not removed whole.${left:+
Docker still has this, under names that Purgatorium does not give, or in use by something else. If you do not need it, remove it yourself:$left${of_folder:+
If it belongs to a folder that Purgatorium did not make, move that folder out of $DIR/opt/sandboxes instead.}${roots:+
A p9m_host_ volume only points at a folder of yours, which stays, with its files.${unread_roots:+ You can also correct HOST_MOUNT_ROOTS in $DIR/.env: the next p9m uninstall then removes those of its folders.}}}${unread:+
This could not be read, so Docker may still have what belongs to it. Look with docker ps -a and docker volume ls, then delete it yourself, or move it out of $DIR/opt/sandboxes if Purgatorium did not make it:
$unread}
$DIR and the p9m command are still here. After that run p9m uninstall again."
  fi

  step "removing the images"
  # Compose names an image once for each service of it
  images=$(for name in $images $(listed IMAGE | names IMAGE); do echo "$name"; done | sort -u)
  for name in $images; do
    case $name in ghcr.io/csakaszamok/p9m:*) ;; *) remove_image "$name" ;; esac
  done
  if [ -n "$word" ]; then
    step "deleting $DIR"
    empty_folder || die "Not all of $DIR could be deleted (above).$AGAIN"
  fi
  # The last image that is needed: Purgatorium's own, of this version and older ones
  for name in $(docker image ls -q --no-trunc ghcr.io/csakaszamok/p9m | sort -u); do remove_image "$name"; done

  link=${HOME:-}/.local/bin/p9m
  if [ -L "$link" ] && [ "$(physical "$(dirname "$(readlink "$link")")")" = "$DIR/bin" ]; then rm -f "$link"; fi
  if [ -n "$word" ]; then
    rest_of_folder || die "The folder $DIR is left (above): delete it yourself."
  else
    rm -f "${DIR:?}/bin/p9m" "${DIR:?}/bin/next.sh" && rmdir "${DIR:?}/bin" 2>/dev/null
  fi
  LEFT=
  if [ -n "$word" ]; then
    say "Purgatorium is removed, with its sandboxes and their files."
    if [ -n "$own" ]; then say "Still in Docker, as it is from a compose file of your own: the volume $own"; fi
    others_may_use
  else
    parent=${DIR%/p9m}
    if [ "$parent" = "$(physical "${HOME:-}")" ]; then parent=; else parent="P9M_HOME=$(quoted "${parent:-/}") "; fi
    say "Purgatorium is removed. The sandboxes' files are still in Docker's volumes and in $DIR. This has all of it back:
  curl -fsSL $RELEASES/download/v$INSTALLED/install.sh | ${parent}sh"
  fi
  if [ "$ENGINE" = desktop ]; then say "Docker Desktop forgets gVisor at its next restart."; return; fi
  case " $RUNTIMES " in *" gvisor "*) ;; *) return ;; esac
  say "gVisor is still in Docker. If nothing else of yours runs on it, this removes it:"
  # "runtimes" stays, if empty: only then does Docker forget one at a reload
  # shellcheck disable=SC2016 # for root's shell, as it is
  say '  sudo sh -c '\''f=/etc/docker/daemon.json; new=$(jq "del(.runtimes.gvisor)" $f) && [ -n "$new" ] && printf "%s\n" "$new" > $f && systemctl reload docker && rm -rf /opt/gvisor'\'
}

# The folder this command is in: the link in ~/.local/bin leads there
own_folder() {
  self=$0
  while [ -L "$self" ]; do
    to=$(readlink "$self")
    case $to in /*) self=$to ;; *) self=$(dirname "$self")/$to ;; esac
  done
  DIR=$(CDPATH='' cd -- "$(dirname "$self")/.." && pwd -P) || exit 1
  ours || die "There is no Purgatorium in $DIR: run the install line first ($RELEASES)."
}

command_p9m() {
  verb=${1:-help}
  [ $# = 0 ] || shift
  case $verb in
    help | -h | --help | open | password | start | stop | status | logs | uninstall)
      [ $# = 0 ] || { say "p9m $verb takes nothing after it." >&2; exit 2; } ;;
    ports) ;;
    update) update_options "$@" ;;
    sbx) { [ $# = 1 ] && [ "$1" = . ]; } || { say "How to use it: p9m sbx . in the folder that the sandbox gets." >&2; exit 2; } ;;
    # p9m sbx calls it, nobody else
    __awake) [ $# = 2 ] || exit 2 ;;
    *) say "There is no p9m $(printf '%s' "$verb" | clean). p9m help names what there is." >&2; exit 2 ;;
  esac
  own_folder
  case $verb in help | -h | --help) help; return ;; __awake) keep_awake "$@"; return ;; esac
  find_docker
  only_ours "$(if [ "$verb" = uninstall ]; then echo Nothing was removed.; else echo Nothing was changed.; fi)"
  LOGS="p9m logs" HOW="p9m update --yes"
  case $verb in open) open_page ;; *) "$verb" "$@" ;; esac
}

tidy() {
  if [ -n "$KEEPER" ]; then kill "$KEEPER"; wait "$KEEPER"; KEEPER=''; fi 2>/dev/null
  if [ -n "$TTY" ]; then stty "$TTY" </dev/tty 2>/dev/null; fi
  if [ -n "$ME" ]; then unlock; fi
  if [ -n "$WORK" ]; then rm -rf "$WORK"; fi
}
interrupted() {
  # Once is enough: what follows has to come to its end
  trap '' HUP INT TERM
  echo
  printf 'Interrupted.%s\n' "${LEFT:+ $LEFT}" >&2
  # Ports may be open since the services began to start, and nobody looked yet. This may end here, so it comes last
  if [ -n "$UP" ]; then check_bindings; fi
  exit "$1"
}

main() {
  # For our own tests only, which try it on Linux with a real Docker
  [ "${P9M_UNRELEASED:-}" = 1 ] || die "Purgatorium's install for your own computer is for Windows only yet. On a Linux server: https://csakaszamok.github.io/p9m/latest/install/#on-a-server"
  # Nothing here reads stdin, and what it runs shall not either: piped into sh, it is this file
  exec </dev/null
  trap tidy EXIT
  trap 'interrupted 129' HUP
  trap 'interrupted 130' INT
  trap 'interrupted 143' TERM
  # Under its installed name it is the command, under any other (sh, install.sh) the installer
  if [ "${0##*/}" = p9m ]; then command_p9m "$@"
  elif [ "${1:-}" = --update ]; then shift; update_here "$@"
  else install "$@"; fi
}

main "$@"; }
