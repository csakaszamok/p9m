#!/usr/bin/env bash
# Integration test: the one-line install on Docker Engine, as somebody on a Linux desktop runs it, and the p9m command it
# leaves. It has the image of this checkout under the release's tag, and port 80 taken by another program. Then: signing
# in with the password it shows, a sandbox and its app, nothing open to other computers, p9m stop, start, password and
# ports, and the install line once more. Then p9m update to a second version made of the same checkout, p9m uninstall that
# keeps the sandbox and an install that finds it, and p9m uninstall that deletes: nothing of Purgatorium's is left, and all
# that was there before is. gVisor is installed by the install itself, where it is missing.
#
# Only on a throw-away computer (a GitHub runner): it installs gVisor with sudo and leaves it there. It needs ports 80,
# 443, 8081 and 8099 free, and python3, jq, script and sudo without a password.
# Usage: bash tests/local-install.sh
set -euo pipefail
# install.sh and the p9m command it leaves refuse without it: they are not for users yet
export P9M_UNRELEASED=1
cd "$(dirname "$0")/.."
. tests/sandbox-exec.sh   # name_of, unnamed
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

if [ -n "$(docker ps -aq --filter label=p9m.managed=true)$(docker ps -aq --filter label=com.docker.compose.project=p9m)" ] \
  || docker network inspect traefik-net >/dev/null 2>&1; then
  fail "this Docker already runs Purgatorium: only on a throw-away computer"
fi

# What the last uninstall has to leave: this, and what the test itself puts beside it
docker volume ls -q | sort > /tmp/volumes-before
docker network ls --format '{{.Name}}' | sort > /tmp/networks-before

# A preview has no launcher, which takes a final version only: its files are tried under the number alone
VERSION=$(sed -n 's/^  "version": "\([0-9.]*\)\(-preview\)\{0,1\}",$/\1/p' package.json)
[ -n "$VERSION" ] || fail "no version in package.json"
info "building the images of this checkout"
docker build -q -t "ghcr.io/csakaszamok/p9m:$VERSION" . >/dev/null
egress=$(sed -n "s/^export const EGRESS_IMAGE = '\(.*\)'$/\1/p" services/egress/image.ts)
[ -n "$egress" ] || fail "no EGRESS_IMAGE"
docker build -q -t "$egress" images/egress >/dev/null
# The next version: the same, but for its number. The second names keep the images that nobody could download again
NEXT=${VERSION%.*}.$((${VERSION##*.} + 1))
printf 'FROM ghcr.io/csakaszamok/p9m:%s\nUSER 0:0\nRUN sed -i "s/\\"version\\": \\"%s[^\\"]*\\"/\\"version\\": \\"%s\\"/" /app/p9m/package.json && grep -q "\\"version\\": \\"%s\\"" /app/p9m/package.json\nUSER 10001:10001\n' \
  "$VERSION" "$VERSION" "$NEXT" "$NEXT" | docker build -q -t "ghcr.io/csakaszamok/p9m:$NEXT" - >/dev/null
docker tag "ghcr.io/csakaszamok/p9m:$NEXT" p9m-test-keep:p9m
docker tag "$egress" p9m-test-keep:egress

base=$(mktemp -d); holder='' lister=''
export P9M_HOME=$base
cleanup() {
  local rc=$?
  # The logs name nothing secret: the password and the tokens are only in .env
  if [ "$rc" != 0 ]; then docker compose -p p9m ps -a || true; docker compose -p p9m logs --no-color --tail 40 || true; fi
  [ -z "$holder" ] || sudo kill "$holder" 2>/dev/null || true
  [ -z "$lister" ] || kill "$lister" 2>/dev/null || true
  [ ! -x "$base/p9m/bin/p9m" ] || "$base/p9m/bin/p9m" stop || true
  exit $rc
}
trap cleanup EXIT

# The release's file: its tag in it, and no digest, so the image built above is taken
sed "s/^P9M_RELEASE=\$/P9M_RELEASE=v$VERSION/" install.sh > "$base/install.sh"
grep -qx "P9M_RELEASE=v$VERSION" "$base/install.sh" || fail "no P9M_RELEASE= line to fill in"
# A page on the runner's own 127.0.0.1:80
sudo python3 -m http.server 80 --bind 127.0.0.1 --directory "$(mktemp -d)" >/dev/null 2>&1 &
holder=$!
for _ in $(seq 1 20); do curl -s -o /dev/null -m 2 http://127.0.0.1/ && break; sleep 0.5; done
curl -s -o /dev/null -m 2 http://127.0.0.1/ || fail "nothing holds port 80"

out=$base/out
# run WHAT COMMAND...: its output is kept, and shown without the password
run() {
  local what=$1 rc=0; shift
  "$@" > "$out" 2>&1 || rc=$?
  sed 's/^\( *Password: *\)[^ ]*/\1(not shown here)/' "$out"
  [ "$rc" = 0 ] || fail "$what: exit status $rc"
}
shown() { sed -n 's/^ *Password: *\([^ ]*\).*/\1/p' "$out" | head -1; }
setting() { sed -n "s/^$1=//p" "$base/p9m/.env" | head -1; }
# signs_in PASSWORD JAR: 303 to the first page (a refused one goes back to /login), with a session in JAR. The password goes in on stdin
signs_in() { [ "$(printf '%s' "$1" | curl -s -m 20 -o /dev/null -w '%{http_code} %{redirect_url}' -c "$2" -H "Origin: $URL" --data-urlencode username=admin --data-urlencode password@- "$URL/login")" = "303 $URL/" ]; }
# session JAR: what the list of sandboxes answers to it
session() { curl -s -m 20 -o /dev/null -w '%{http_code}' -b "$1" "$URL/sandboxes"; }
api() { curl -sf -H "Authorization: Bearer $(setting ADMIN_TOKEN)" -H 'Content-Type: application/json' "$@"; }

info "the install line where a server was taken down, and a sandbox of it is left"
mkdir -p "$base/other/p9m/opt/sandboxes"
docker volume create --label com.docker.compose.project=p9m p9m_registry_data >/dev/null
docker volume create --opt type=none --opt o=bind --opt device="$base/other/p9m/opt/sandboxes" p9m_sandboxes >/dev/null
docker run -d --name p9m-old --label com.docker.compose.project=p9m-old --label com.docker.compose.project.working_dir=/opt/sandboxes/p9m-old -v p9m_sandboxes:/files ghcr.io/csakaszamok/alpine:3.22 sleep 3600 >/dev/null
docker run -d --name p9m-old-frps --label com.docker.compose.project=p9m-old --label com.docker.compose.project.working_dir=/opt/sandboxes/p9m-old ghcr.io/csakaszamok/alpine:3.22 sleep 3600 >/dev/null
if (run "install" sh "$base/install.sh" --yes) >/dev/null; then fail "it took over what a server left"; fi
grep -qxF "Its sandboxes were in $base/other/p9m/opt/sandboxes." "$out" && grep -qx 'These sandboxes of it are still there: p9m-old' "$out" && [ ! -e "$base/p9m" ] \
  && pass "refused, and nothing is made" || fail "what a server left: $(cat "$out")"
sed -n 's/^  docker /docker /p' "$out" > "$base/way"
sh -e "$base/way" >/dev/null && [ -z "$(docker ps -aq --filter name=p9m-old)$(docker volume ls -q --filter name=p9m_)" ] && pass "the commands it prints remove that" || fail "the printed commands: $(cat "$base/way")"

info "the install line"
start=$SECONDS
run "install" sh "$base/install.sh" --yes
info "installed in $((SECONDS - start)) s"
grep -q 'port 80 is taken by .*: using 8080' "$out" && pass "port 80 is taken: it says so and takes 8080" || fail "port 80"
URL=http://p9m.lvh.me:8080
grep -qF "Address:   $URL" "$out" || fail "the address is not $URL"
first=$(shown); [ -n "$first" ] || fail "no password shown"
[ "$(stat -c %a "$base/p9m/.env")" = 600 ] && pass ".env is the user's only" || fail ".env: $(stat -c %a "$base/p9m/.env")"
[ "$(stat -c %u "$base/p9m/.env")" = "$(id -u)" ] && pass "the folder is the user's" || fail ".env is not the user's"
docker info --format '{{range $n, $r := .Runtimes}}{{$n}} {{end}}' | grep -qw gvisor && pass "Docker has gVisor" || fail "no gVisor"

signs_in "$first" "$base/jar" && [ "$(session "$base/jar")" = 200 ] && pass "the password shown signs in" || fail "the password shown does not sign in"
signs_in "not-$first" "$base/none" && fail "a wrong password signs in" || pass "a wrong password is refused"
[ "$(session "$base/none")" = 200 ] && fail "no session lists the sandboxes" || pass "nothing without signing in"

# Only this computer: by its own addresses nothing answers, on any of the ports
closed() {
  local ip port code listening beyond
  for ip in $(hostname -I); do
    case $ip in *:*) ip="[$ip]" ;; esac
    for port in "$@"; do
      code=0; curl -s -o /dev/null -m 5 "http://$ip:$port/" || code=$?
      [ "$code" != 0 ] && [ "$code" != 52 ] || fail "$ip:$port answers"
    done
  done
  for port in "$@"; do
    # Every address of 127.0.0.0/8 is this computer's alone: some of GitHub's runners have a proxy of their own on 127.0.0.2:443
    listening=$(sudo ss -Hltn "sport = :$port" | awk '{ print $4 }')
    beyond=$(grep -v '^127\.[0-9]*\.[0-9]*\.[0-9]*:' <<<"$listening" || true)
    [ -z "$beyond" ] || fail "port $port is open beyond this computer: $beyond"
    ! grep -v '^127\.0\.0\.1:' <<<"$listening" || info "port $port: beside 127.0.0.1 also the above"
    curl -s -o /dev/null -m 5 --noproxy '*' "http://127.0.0.1:$port/" || [ $? != 7 ] || fail "nothing on 127.0.0.1:$port"
  done
  pass "ports $* answer on 127.0.0.1 only"
}
closed 8080 443 8081

info "a sandbox and its app"
made=$(api -m 600 -d '{"template":"starter","create_inner_stack":true,"idle_timeout":"off"}' http://localhost:8081/sandboxes) || { unnamed create; fail "create"; }
box=$(name_of "$made") || { unnamed create; fail "create gave no name"; }
[ "$(docker inspect -f '{{.HostConfig.Runtime}}' "$box")" = gvisor ] && pass "$box runs on gVisor" || fail "$box does not run on gVisor"
# As a browser that is signed in opens it: the way by Purgatorium's sign-in back to the app
app_answers() {
  local host="http://${box#p9m-}-inner-http-echo-port5678.lvh.me:${URL##*:}/"
  for _ in $(seq 1 60); do
    curl -s -L -m 10 -b "$1" -c "$1" "$host" | grep -q hello && return 0
    sleep 3
  done
  return 1
}
app_answers "$base/jar" && pass "its app opens" || fail "its app does not open"
status_of() { api "http://localhost:8081/sandboxes/$box" | jq -r .status; }
running() { for _ in $(seq 1 60); do [ "$(status_of)" = running ] && return 0; sleep 2; done; return 1; }

p9m=$base/p9m/bin/p9m
id=$(docker inspect -f '{{.Id}}' "$box")
info "p9m stop, p9m start"
run "p9m stop" "$p9m" stop
grep -q '1 sandbox put to sleep' "$out" || fail "it does not say what it put to sleep"
[ "$(docker inspect -f '{{.State.Running}}' "$box")" = false ] && pass "the sandbox sleeps" || fail "the sandbox still runs"
[ -z "$(docker ps -q --filter label=com.docker.compose.project=p9m)" ] && pass "all services are stopped" || fail "services run"
run "p9m start" "$p9m" start
running && [ "$(docker inspect -f '{{.State.Running}}' "$box")" = true ] && [ "$(docker inspect -f '{{.Id}}' "$box")" = "$id" ] \
  && pass "the same sandbox runs again" || fail "the sandbox is $(status_of)"
app_answers "$base/jar" && pass "its app opens again" || fail "its app does not open again"

info "p9m password"
[ "$(session "$base/jar")" = 200 ] || fail "the session did not outlast a stop"
run "p9m password" "$p9m" password
second=$(shown); [ -n "$second" ] && [ "$second" != "$first" ] || fail "no new password"
[ "$(session "$base/jar")" != 200 ] && pass "who was signed in is out" || fail "the old session goes on"
signs_in "$first" "$base/none" && fail "the old password still signs in" || pass "the old password is refused"
signs_in "$second" "$base/jar" && pass "the new one signs in" || fail "the new password does not sign in"

info "p9m ports"
run "p9m ports" "$p9m" ports 8180 8543
URL=http://p9m.lvh.me:8180
grep -qF "$URL" "$out" || fail "it does not say the new address"
signs_in "$second" "$base/jar" && pass "the new address signs in" || fail "the new address"
curl -s -o /dev/null -m 5 http://127.0.0.1:8080/ && fail "the old port still answers" || pass "the old port is free"
closed 8180 8543 8081
running && app_answers "$base/jar" && pass "the app opens at the new port" || fail "the app at the new port"

# GitHub as the launcher sees it: each version's files, and the list of releases, which has the first one only for now.
# curl and docker are the real ones but for these two questions
mkdir -p "$base/releases/v$VERSION" "$base/releases/v$NEXT" "$base/list" "$base/tools"
cp "$base/install.sh" "$base/releases/v$VERSION/install.sh"
sed "s/^P9M_RELEASE=\$/P9M_RELEASE=v$NEXT/" install.sh > "$base/releases/v$NEXT/install.sh"
for v in "$VERSION" "$NEXT"; do (cd "$base/releases/v$v" && sha256sum install.sh > SHA256SUMS); done
listed() { printf '%s\n' "$@" | jq -R '{tag_name: ., draft: false, prerelease: false}' | jq -s . > "$base/list/releases.json"; }
listed "v$VERSION"
bridge=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
python3 -m http.server 8099 --bind "$bridge" --directory "$base/list" >/dev/null 2>&1 &
lister=$!
cat > "$base/tools/curl" <<END
#!/bin/sh
# curl -fsSL URL -o FILE is how the launcher downloads
case \${2:-} in https://github.com/csakaszamok/p9m/releases/download/*) exec cp "$base/releases/\${2#https://github.com/csakaszamok/p9m/releases/download/}" "\$4" ;; esac
exec $(command -v curl) "\$@"
END
cat > "$base/tools/docker" <<END
#!/bin/sh
case " \$* " in *" services/local/run.ts next "*) shift; exec $(command -v docker) run -e P9M_RELEASES_URL=http://$bridge:8099/releases.json "\$@" ;; esac
exec $(command -v docker) "\$@"
END
chmod 755 "$base/tools/curl" "$base/tools/docker"
PATH=$base/tools:$PATH

info "the install line again"
run "install again" sh "$base/install.sh" --yes
grep -q 'installed already' "$out" || fail "it does not say that it is installed"
signs_in "$second" "$base/jar" && pass "the same password" || fail "the password changed"
run "p9m status" "$p9m" status
grep -q "Purgatorium $VERSION runs" "$out" && grep -q '1 running' "$out" && pass "p9m status" || fail "p9m status"

info "p9m update, $VERSION to $NEXT"
sbx "$box" sh -c 'echo kept > /root/kept.txt'
kept() { [ "$(sbx "$box" cat /root/kept.txt 2>/dev/null)" = kept ]; }
listed "v$VERSION" "v$NEXT"
run "p9m update" "$p9m" update --yes
grep -q "Purgatorium is at $NEXT" "$out" && [ "$(setting P9M_VERSION)" = "$NEXT" ] && pass "it is at $NEXT" || fail "P9M_VERSION is $(setting P9M_VERSION)"
[ "$(docker inspect -f '{{.Config.Image}}' "$(docker ps -q --filter label=com.docker.compose.project=p9m --filter label=com.docker.compose.service=p9m)")" = "ghcr.io/csakaszamok/p9m:$NEXT" ] \
  && pass "the services run on it" || fail "the services run on another image"
grep -qx "P9M_RELEASE=v$NEXT" "$p9m" && [ "$(ls "$base/p9m/bin")" = p9m ] && pass "so does the p9m command" || fail "the p9m command is another version's"
signs_in "$second" "$base/jar" && pass "the same password" || fail "the password changed"
running && kept && app_answers "$base/jar" && pass "the sandbox, its file and its app are there" || fail "the sandbox after the update"
run "p9m update again" "$p9m" update
grep -q "$NEXT is the newest version" "$out" && pass "nothing newer: said, not asked" || fail "a second update"

# The runner's own, with names close to Purgatorium's
docker volume create p9m_mine >/dev/null; docker volume create p9m-mine_docker_data >/dev/null; docker network create p9m-mine_default >/dev/null
docker run -d --name p9m-mine --network p9m-mine_default -v p9m-mine_docker_data:/data ghcr.io/csakaszamok/alpine:3.22 sleep 3600 >/dev/null
mine() { [ "$(docker inspect -f '{{.State.Running}}' p9m-mine)" = true ] && docker volume inspect p9m_mine p9m-mine_docker_data >/dev/null && docker network inspect p9m-mine_default >/dev/null; }
# uninstall WHAT ANSWER: on a terminal, with ANSWER typed
uninstall() { run "$1" sh -c 'printf "%s\n" "$1" | script -qec "$2 uninstall" /dev/null' sh "$2" "$p9m"; }
no_containers() { [ -z "$(docker ps -aq --filter label=com.docker.compose.project=p9m)$(docker ps -a --format '{{.Names}}' | grep -E "^$box(-|\$)" || true)" ]; }

info "p9m uninstall, and Enter"
uninstall "p9m uninstall" ''
grep -q 'It has 1 sandbox and 0 archived' "$out" || fail "it does not count the sandbox"
no_containers && ! docker network inspect traefik-net >/dev/null 2>&1 && pass "no container and no network is left" || fail "left: $(docker ps -a --format '{{.Names}}' | tr '\n' ' ')"
[ ! -e "$p9m" ] && [ ! -L "$HOME/.local/bin/p9m" ] && pass "the command is gone" || fail "the command is still there"
! docker image inspect "ghcr.io/csakaszamok/p9m:$VERSION" >/dev/null 2>&1 && pass "so is the older image" || fail "the image of $VERSION is still there"
docker volume inspect "${box}_sandbox_root" p9m_sandboxes >/dev/null && [ "$(setting P9M_VERSION)" = "$NEXT" ] && pass "the volumes and the folder stay" || fail "files that should stay are gone"
mine && pass "what is not Purgatorium's stays" || fail "something of the runner's is gone"

info "the install line after it"
run "install after uninstall" sh "$base/releases/v$NEXT/install.sh" --yes
[ "$(shown)" = "$second" ] && pass "the same password" || fail "another password"
URL=$(sed -n 's/^ *Address: *//p' "$out" | head -1)
signs_in "$second" "$base/jar" || fail "the password does not sign in"
# It slept when it was uninstalled, and its images have to come again
for _ in 1 2 3 4; do running && break; done
running && kept && app_answers "$base/jar" && pass "the sandbox is back, with its file and its app" || fail "the sandbox is $(status_of)"

info "p9m uninstall where Docker's p9m is another folder's"
docker run -d --name other-p9m --label com.docker.compose.project=p9m --label com.docker.compose.project.working_dir=/srv/other/p9m ghcr.io/csakaszamok/alpine:3.22 sleep 3600 >/dev/null
if (uninstall "p9m uninstall" delete) >/dev/null; then fail "it removed a server of another folder"; fi
grep -q /srv/other/p9m "$out" && running && docker volume inspect p9m_sandboxes >/dev/null && pass "refused, and nothing is removed" || fail "the other folder's p9m"
docker rm -f other-p9m >/dev/null

# A sandbox whose compose file nobody can read. What Docker has of it goes by the project's label, so all of it is real here
mkdir "$base/nofile"
printf 'services: { sandbox: { image: "ghcr.io/csakaszamok/alpine:3.22", container_name: p9m-nofile, command: sleep 3600, volumes: ["docker_data:/data"] } }\nvolumes: { docker_data: {} }\n' > "$base/nofile/docker-compose.yml"
docker compose -p p9m-nofile -f "$base/nofile/docker-compose.yml" up -d
sudo mkdir -p "$base/p9m/opt/sandboxes/admin/p9m-nofile"; echo 'services: 5' | sudo tee "$base/p9m/opt/sandboxes/admin/p9m-nofile/docker-compose.yml" >/dev/null

info "p9m uninstall, and delete"
docker rmi p9m-test-keep:p9m p9m-test-keep:egress >/dev/null
uninstall "p9m uninstall" delete
no_containers && [ -z "$(docker ps -aq --filter name=p9m-nofile)" ] && pass "no container is left" || fail "left: $(docker ps -a --format '{{.Names}}' | tr '\n' ' ')"
[ ! -e "$base/p9m" ] && [ ! -L "$HOME/.local/bin/p9m" ] && pass "the folder is gone" || fail "the folder: $(sudo find "$base/p9m" | head -20)"
[ -z "$(docker image ls -q ghcr.io/csakaszamok/p9m)" ] && pass "its images are gone" || fail "an image is left"
mine && pass "what is not Purgatorium's stays" || fail "something of the runner's is gone"
docker rm -f p9m-mine >/dev/null; docker volume rm p9m_mine p9m-mine_docker_data >/dev/null; docker network rm p9m-mine_default >/dev/null
docker volume ls -q | sort | diff /tmp/volumes-before - && pass "the volumes are those from before" || fail "the volumes (above)"
docker network ls --format '{{.Name}}' | sort | diff /tmp/networks-before - && pass "the networks too" || fail "the networks (above)"
tail -n 1 "$out" | grep -q 'rm -rf /opt/gvisor' && pass "the last line removes gVisor" || fail "the last line: $(tail -n 1 "$out")"
pass "all"
