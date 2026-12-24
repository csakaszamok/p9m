#!/usr/bin/env bash
# Integration test: the upgrade from 0.25.1 with sandboxes of every state. This release makes each anew once, since
# docker-filter takes no path of the host any more (services/subpathMigration.ts, docs/upgrading.md).
# Made by the released 0.25.1, with its docker-compose.yml: three that run (one with a host folder), two that run and
# cannot be made anew (a disk below its host folder; a service added to its file by hand), one stopped by hand, one that fell asleep when idle, one in deep
# sleep. Each has an app that answers and data in its volumes. Then this checkout's files, and p9m-executor is killed
# twice, each time inside a sandbox (its containers gone or going, the new ones not up): one that ran, then one that was
# stopped. There is no "between two": the round begins the next in the same moment. Started again it goes on:
#   - each is as it was: running, asleep or without containers; its data, SSH host key, Docker keys, settings and its
#     app's address. No container of one has a path of the host;
#   - the one that cannot be made anew was not touched, not even restarted; it says why, and a restart moves it once the
#     disk is gone;
#   - the one with a service of its own runs on, that container too, and says which rule keeps it;
#   - another start of p9m-executor touches none.
# Three sysbox-vm sandboxes too, one that runs and two in deep sleep (one of them is deleted right after its move), whose
# system folders (a file and a package more, files and a folder of the image deleted, capabilities) go into volumes; p9m-executor is killed a third time during that copy.
# And the sign-in's data: a token, an SSH key and a browser session of 0.25.1 work afterwards; with a damaged list the
# upgrade does not start, says which, and changes neither.
# It prints how long each running one was away, from its container's end to its app's next answer.
# The stack is put back at the end, with this checkout's compose files, also when a check fails.
#
# Run it from the root of the checkout the stack runs from (its .env names the compose files, COMPOSE_FILE). It mounts a
# tmpfs below a folder it makes (sudo).
# Usage: P9M_TOKEN=... P9M_PASSWORD=... bash tests/subpath-upgrade.sh
# Env vars (optional): P9M_API (http://localhost:8081), HOST_DOMAIN (lvh.me), TRAEFIK_URL (http://localhost),
#   OLD_TAG (v0.25.1: the release it comes from)

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
info() { echo -e "${YELLOW}----${RESET} $*"; }
fail() {
  echo -e "${RED}FAIL${RESET}: $*"
  docker compose ps -a 2>&1 | cut -c1-200 || true
  docker ps -a --filter "name=$FULL" --format '{{.Names}} {{.Status}}' || true
  echo "moving.json: $(moving)"
  docker compose logs --no-color --tail 60 p9m p9m-login p9m-login-data p9m-executor docker-filter 2>&1 | tail -200 || true
  exit 1
}

P9M_API="${P9M_API:-http://localhost:8081}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"
OLD_TAG="${OLD_TAG:-v0.25.1}"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
: "${P9M_PASSWORD:?set P9M_PASSWORD to the ADMIN_PASSWORD of the stack}"
[ -f .env ] && [ -f docker-compose.yml ] || { echo "run this from the root of the checkout the stack runs from"; exit 1; }
web_id=$(docker compose ps -q p9m)
[ -n "$web_id" ] || { echo "no p9m container: start the stack first"; exit 1; }
# The two images told apart by their id, the one under test kept under a tag of its own
image=$(docker inspect --format '{{.Config.Image}}' "$web_id")
new_id=$(docker inspect --format '{{.Image}}' "$web_id")
RELEASED="ghcr.io/csakaszamok/p9m:${OLD_TAG#v}"
KEEP_NEW=ghcr.io/csakaszamok/p9m:upgrade-new
KEEP_OLD=ghcr.io/csakaszamok/p9m:upgrade-old
NAME="su$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"
FULL="p9m-$NAME"
# In the order the round takes them: those that run first, each group by name
PLAIN=1 MOUNTED=2 LAST=3 STUCK=4 STOPPED=5 ASLEEP=6 DEEP=7 HAND=8
RUNNING="$PLAIN $MOUNTED $LAST $STUCK $HAND" ALL="$PLAIN $MOUNTED $LAST $STUCK $HAND $STOPPED $ASLEEP $DEEP"
# The sysbox-vm ones: the last of those that run, the first in deep sleep, and one there that is deleted right after its move
VM=9 VMDEEP=0 VMGONE=a
work=$(mktemp -d); hosts=$(mktemp -d); chmod 755 "$hosts"
cp .env "$work/env"
# In the checkout's root: the old file's relative paths (./data, ./opt/sandboxes) are the stack's own
OLD=.upgrade-compose.yml
overrides=()
for f in tests/compose/hostname-not-id.yml tests/compose/loopback-443.yml; do
  [[ ":$(sed -n 's/^COMPOSE_FILE=//p' .env):" == *":$f:"* ]] && overrides+=(-f "$f")
done
old() { P9M_VERSION="${KEEP_OLD##*:}" docker compose -f "$OLD" "${overrides[@]}" "$@"; }
# Lists of an older release in data/: the upgrade would move them, and the cleanup delete them
for f in access-tokens.json ssh-keys.json access-tokens.json.moved ssh-keys.json.moved; do ! sudo test -e "data/$f" || { echo "data/$f is there: move it away first"; exit 1; }; done
KEPT=.upgrade-login
! sudo test -e "$KEPT" || { echo "$KEPT is there, left by a run that was killed: it is data/login"; exit 1; }

wait_api() { for _ in $(seq 1 90); do curl -sf -m 5 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes" && return 0; sleep 2; done; return 1; }
watchers=()
disk_off() { ! mountpoint -q "$hosts/media/disk1" || sudo umount -l "$hosts/media/disk1"; }
kept_back() {
  sudo test -e "$KEPT" || return 0
  docker compose rm -sf p9m p9m-login p9m-login-data >/dev/null 2>&1
  sudo sh -c "rm -rf data/login data/access-tokens.json data/ssh-keys.json data/access-tokens.json.moved data/ssh-keys.json.moved data/.ssh-keys-right.json && mv '$KEPT' data/login"
}
cleanup() {
  local r=$? n
  set +e
  [ "${#watchers[@]}" = 0 ] || kill "${watchers[@]}" 2>/dev/null
  info "putting the stack back with this checkout's compose files, and archiving the sandboxes"
  if docker image inspect "$KEEP_NEW" >/dev/null 2>&1; then docker tag "$KEEP_NEW" "$image" || r=1; fi
  kept_back || r=1
  # The sandboxes go first, while the root of their host folders is still named
  docker compose up -d --wait --remove-orphans >/dev/null 2>&1 || docker compose up -d --wait --remove-orphans || r=1
  wait_api || r=1
  for n in $ALL $VM $VMDEEP $VMGONE; do curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL$n"; done
  cp "$work/env" .env
  docker compose up -d --wait --remove-orphans >/dev/null 2>&1 || r=1
  wait_api || r=1
  rm -f "$OLD"
  docker rmi "$KEEP_OLD" "$KEEP_NEW" >/dev/null 2>&1
  disk_off
  # Never what is still mounted
  mountpoint -q "$hosts/media/disk1" || sudo rm -rf "$hosts"
  rm -rf "$work"
  exit "$r"
}

# ── One sandbox, by its number ───────────────────────────────────────────────
# api <status> <METHOD> <path> [curl args]: the call answers that; its body is in $work/body
api() {
  local want=$1 code; shift
  code=$(curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$P9M_API$2" "${@:3}" || true)
  [ "$code" = "$want" ] || fail "$1 $2: $code instead of $want: $(head -c 600 "$work/body")"
}
status() { curl -s -m 30 -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL$1" | jq -r '.status // empty' 2>/dev/null || true; }
wait_status() { # wait_status <number> <status> <seconds>
  local t; t=$(date +%s)
  until [ "$(status "$1")" = "$2" ]; do [ $(( $(date +%s) - t )) -lt "$3" ] || fail "$FULL$1 is not $2 after $3 s but '$(status "$1")'"; sleep 3; done
}
app() { curl -s -m 10 -H "Host: $NAME$1-inner-http-echo-port5678.$HOST_DOMAIN" "$TRAEFIK_URL/" 2>/dev/null | head -c 5 | tr -d '\0\n' || true; }
wait_app() { # wait_app <number> <seconds>
  local t; t=$(date +%s)
  until [ "$(app "$1")" = hello ]; do [ $(( $(date +%s) - t )) -lt "$2" ] || fail "the app of $FULL$1 does not answer after $2 s: '$(app "$1")'"; sleep 2; done
}
machine() { docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$FULL$1" 2>/dev/null || echo none; }
containers() { docker ps -aq --filter "label=com.docker.compose.project=$FULL$1"; }
binds() { local ids; ids=$(containers "$1"); [ -z "$ids" ] || docker inspect --format '{{$n := .Name}}{{range .Mounts}}{{if eq .Type "bind"}}{{$n}}:{{.Source}} {{end}}{{end}}' $ids | tr -d '\n'; }
sessions() {
  docker compose exec -T p9m node -e 'fetch("http://sablier:10000/metrics").then(r=>r.text()).then(t=>console.log(t.split("\n").filter(l=>l.startsWith("sablier_session_expires_at")&&l.includes(`group="${process.argv[1]}"`)).map(l=>/instance="([^"]*)"/.exec(l)[1]).join("\n")))' "$1" 2>/dev/null | sort || true
}
# As on a server in use: without a session for each container Sablier stops the sandbox when it is restarted
wait_sessions() {
  local names='' have=''
  for _ in $(seq 1 90); do
    names=$(docker ps -a --filter "label=com.docker.compose.project=$FULL$1" --format '{{.Names}}' | sort); have=$(sessions "$FULL$1")
    [ -n "$names" ] && [ "$have" = "$names" ] && return 0
    sleep 2
  done
  fail "Sablier has no session for every container of $FULL$1 after 3 minutes: '$(tr '\n' ' ' <<<"$have")'"
}
write_data() {
  docker exec "$FULL$1" sh -c "echo home-$1 > /home/p9m-kept && docker volume create kept >/dev/null && echo inner-$1 > /var/lib/docker/volumes/kept/_data/file" || fail "cannot write into $FULL$1"
}
has_data() {
  local got; got=$(docker exec "$FULL$1" sh -c 'cat /home/p9m-kept /var/lib/docker/volumes/kept/_data/file' 2>&1 | tr '\n' ' ' || true)
  [ "$got" = "home-$1 inner-$1 " ] || fail "$FULL$1 does not have its data: '$got'"
}
# created_at as the moment it is: 0.25 answered as Docker's label has it (2026-12-24 11:01:38.392 +0000 UTC), now it is
# the text of its file (2026-12-24T11:01:38.392Z). The label has no zeros at the end of the fraction (.22 for .220).
# What must be the same after: its settings and Docker keys as the API says them, its SSH host key
facts() {
  api 200 GET "/sandboxes/$FULL$1?include_keys=true"
  jq -S '{name, owner, runtime, template, compose, ssh, idle_timeout, deep_sleep_after, created_at, ca_cert, client_cert, client_key}
    | .created_at |= sub("^(?<d>[-0-9]+) (?<t>[0-9:.]+) \\+0000 UTC$"; "\(.d)T\(.t)Z")
    | .created_at |= (sub("(?<f>\\.[0-9]*?)0*Z$"; "\(.f)Z") | sub("\\.Z$"; "Z"))' "$work/body" > "$2"
  jq -e '.client_key and .runtime and .idle_timeout and .created_at' "$2" >/dev/null || fail "$FULL$1: the API does not say what is compared here: $(jq 'keys' -c "$work/body")"
  sudo sh -c "cat opt/sandboxes/*/$FULL$1/ssh-host-keys/ssh_host_ed25519_key" | sha256sum >> "$2" || fail "$FULL$1 has no SSH host key"
  api 200 GET "/sandboxes/$FULL$1/mounts"; jq -S .mounts "$work/body" >> "$2"
}
same_facts() {
  facts "$1" "$work/after$1"
  # Not their text: a private key is in it
  cmp -s "$work/before$1" "$work/after$1" || fail "$FULL$1 is not what it was, lines $(diff "$work/before$1" "$work/after$1" | grep -E '^[0-9]' | tr '\n' ' ')of: $(sed 's/"client_key".*/(client_key)/; s/\(_cert"\).*/\1/' "$work/after$1" | tr '\n' ' ')"
}

# ── The sysbox-vm ones ───────────────────────────────────────────────────────
vm_state() { docker exec "$FULL$1" systemctl is-system-running 2>/dev/null || true; }
wait_vm() { # wait_vm <number>
  local t; t=$(date +%s)
  until [[ "$(vm_state "$1")" =~ ^(running|degraded)$ ]]; do [ $(( $(date +%s) - t )) -lt 240 ] || fail "the machine $FULL$1 is not up after 240 s: '$(vm_state "$1")'"; sleep 3; done
}
# A new file, a package, a file with capabilities, a file of the image deleted, a folder of it deleted and made again
# (opaque), and with <MB> as much more, so that the copy takes a while
vm_write() { # vm_write <number> <MB>
  docker exec "$FULL$1" sh -ec "echo etc-$1 > /etc/p9m-kept; chown 1000:1000 /etc/p9m-kept; chmod 640 /etc/p9m-kept
    apt-get update -qq; DEBIAN_FRONTEND=noninteractive apt-get install -y -qq tree libcap2-bin >/dev/null
    cp /usr/bin/true /usr/local/bin/p9m-cap; setcap cap_net_raw+ep /usr/local/bin/p9m-cap
    test -e /usr/bin/which; rm /usr/bin/which; test -e /etc/skel/.profile; rm -r /etc/skel; mkdir /etc/skel; echo mine > /etc/skel/mine
    head -c $(($2 * 1000000)) /dev/urandom > /opt/p9m-big; sync" || fail "cannot write into $FULL$1"
}
vm_data() {
  docker exec "$FULL$1" sh -c 'cat /etc/p9m-kept; stat -c "%u:%g %a %n" /etc/p9m-kept /etc/shadow /usr/bin/passwd; dpkg -s tree | grep ^Status; tree --version | head -c 4; echo
    getcap /usr/local/bin/p9m-cap; ls -d /usr/bin/which 2>/dev/null || echo no which; ls -A /etc/skel; sha256sum < /opt/p9m-big' 2>&1 || true
}
vm_has_data() {
  vm_data "$1" > "$work/vm-after$1"
  cmp -s "$work/vm$1" "$work/vm-after$1" || fail "the machine $FULL$1 is not what it was: $(diff "$work/vm$1" "$work/vm-after$1" | head -20)"
}
vm_folder() { sudo sh -c "ls -d opt/sandboxes/*/$FULL$1"; }
vm_options() { local o; o=$(docker volume inspect --format '{{.Options.o}}' "$FULL$1_system_etc" 2>/dev/null) || o=none; echo "$o"; }
# vm_moved <number>: its file, and what Docker has of its overlays, name its volume
vm_moved() {
  local o; o=$(vm_options "$1")
  ! sudo grep -q '/\.Bases/' "$(vm_folder "$1")/docker-compose.yml" || fail "the file of $FULL$1 still names its older system folders"
  # In deep sleep too: a delete or a backup reads its system folders through it
  [[ "$o" = *"/$FULL$1_system/_data/etc/upper"* ]] || fail "the overlay of $FULL$1 is not on its volume: $o"
  docker inspect "$FULL$1-holder" >/dev/null 2>&1 || fail "$FULL$1 has no holder"
}
no_older_folders() { ! sudo test -e "$(vm_folder "$1")/system"; }
copying() { [ -n "$(docker ps -q --filter label=p9m.helper=system-move --filter "volume=$FULL$1_system")" ]; }

# ── The sign-in's data ───────────────────────────────────────────────────────
login_token='' cookie=''
login_data() { # login_data <who>: the token, the SSH key and the session of the release before work
  local code
  code=$(curl -s -m 30 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $login_token" "$P9M_API/sandboxes" || true)
  [ "$code" = 200 ] || fail "$1: the access token made under $OLD_TAG answers $code"
  api 200 GET /ssh-keys; grep -q "\"$NAME-key\"" "$work/body" || fail "$1: the SSH key added under $OLD_TAG is not in the list"
  code=$(curl -s -m 30 -o /dev/null -w '%{http_code}' -H "Cookie: $cookie" "$P9M_API/me" || true)
  [ "$code" = 200 ] || fail "$1: the session made under $OLD_TAG answers $code"
}

# ── The executor's round ─────────────────────────────────────────────────────
# What it noted before it took containers down: {"<name>":"running"}
moving() { sudo cat data/executor/moving.json 2>/dev/null || true; }
names_moving() { jq -e --arg n "$FULL$1" 'has($n)' >/dev/null 2>&1 <<<"$(moving)"; }
since=''
kill_executor() {
  docker kill "$(docker compose ps -aq p9m-executor)" >/dev/null || fail "p9m-executor could not be killed"
}
up() { docker compose up -d --remove-orphans > "$work/up" 2>&1; }
start_again() {
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  up || { cat "$work/up"; fail "docker compose up -d after p9m-executor was killed"; }
}
wait_round() {
  for _ in $(seq 1 300); do
    grep -q '\[subpaths\] done: ' <<<"$(docker compose logs --no-color --since "$since" p9m-executor 2>/dev/null)" && return 0
    sleep 2
  done
  fail "p9m-executor's round was not through after 10 minutes"
}
# until_true <seconds> <what> <command...>: looked at as often as it goes: the moments to hit are short
until_true() {
  local t what=$2 most=$1; t=$(date +%s); shift 2
  until "$@"; do [ $(( $(date +%s) - t )) -lt "$most" ] || fail "$what: not within $most s"; sleep 0.05; done
}
inside() { names_moving "$1" && ! docker inspect "$FULL$1" >/dev/null 2>&1; }
# state_of <number>: of its container, 'gone' for none (docker inspect prints an empty line then)
state_of() { local s; s=$(docker inspect --format '{{.State.Status}}' "$FULL$1" 2>/dev/null) || s=gone; echo "$s"; }
# away <number>: seconds from the first end of its container since the upgrade began to its app's next answer
away() {
  awk -v name="$FULL$1" 'NR == FNR { if (!t && $2 == "die" && $3 == name) t = $1 / 1e9; next } t && $2 == "hello" && $1 > t { printf "%.0f", $1 - t; exit }' "$work/events" "$work/probe$1"
}

echo "=== From $OLD_TAG to this checkout, with sandboxes of every state ==="
git fetch -q --depth=1 origin tag "$OLD_TAG" 2>/dev/null || true
git show "$OLD_TAG:docker-compose.yml" > "$OLD" || { rm -f "$OLD"; echo "no docker-compose.yml at $OLD_TAG"; exit 1; }
docker rmi "$KEEP_OLD" "$KEEP_NEW" >/dev/null 2>&1 || true
trap cleanup EXIT
id_of() { local c; c=$(docker create --network none "$1") || return 1; docker inspect --format '{{.Image}}' "$c"; docker rm -v "$c" >/dev/null; }
docker tag "$image" "$KEEP_NEW" || fail "cannot tag the image under test ($image)"
docker pull -q "$RELEASED" >/dev/null || fail "cannot pull $RELEASED"
docker tag "$RELEASED" "$KEEP_OLD"; docker tag "$KEEP_NEW" "$image"
[ "$(id_of "$image")" = "$new_id" ] || fail "$image is not the image under test any more"
[ "$(id_of "$KEEP_OLD")" != "$new_id" ] || fail "the image under test is the released one of $OLD_TAG"

# ── [1/4] The release before, and its sandboxes ──────────────────────────────
mkdir -p "$hosts/shared" "$hosts/media/disk1"; echo shared > "$hosts/shared/file"
sudo mount -t tmpfs p9m-upgrade "$hosts/media/disk1"; sudo sh -c "echo disk > '$hosts/media/disk1/file'; chmod 755 '$hosts/media/disk1'"
{ grep -v '^HOST_MOUNT_ROOTS=' "$work/env"; echo "HOST_MOUNT_ROOTS=$hosts"; } > .env
old up -d --wait --remove-orphans > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d with the file of $OLD_TAG"; }
wait_api || fail "the web of $OLD_TAG does not answer"
# As on a server that never had this release
sudo mv data/login "$KEPT" || fail "data/login could not be moved away"
sudo rm -f data/executor/version.json data/executor/moving.json
info "[1/4] eight sandboxes under $OLD_TAG"
for n in $ALL; do
  idle=2h; [ "$n" != "$ASLEEP" ] || idle=1m
  api 201 POST /sandboxes -d "{\"name\":\"$NAME$n\",\"template\":\"starter\",\"idle_timeout\":\"$idle\"}"
done
api 200 POST "/sandboxes/$FULL$MOUNTED/mounts" -d "{\"host\":\"$hosts/shared\",\"target\":\"/mnt/x\",\"readonly\":true}"
api 200 POST "/sandboxes/$FULL$STUCK/mounts" -d "{\"host\":\"$hosts/media\",\"target\":\"/mnt/x\",\"readonly\":true}"
for n in $ALL; do wait_app "$n" 300; write_data "$n"; has_data "$n"; done
[ "$(docker exec "$FULL$MOUNTED" cat /mnt/x/file)" = shared ] || fail "$OLD_TAG: the host folder is not in $FULL$MOUNTED"
[ "$(docker exec "$FULL$STUCK" cat /mnt/x/disk1/file)" = disk ] || fail "$OLD_TAG: the disk below its host folder is not in $FULL$STUCK"
api 200 POST "/sandboxes/$FULL$STOPPED/stop"; wait_status "$STOPPED" exited 120
api 200 POST "/sandboxes/$FULL$DEEP/deep-sleep"; wait_status "$DEEP" deep_sleep 120
wait_status "$ASLEEP" exited 400
info "three sysbox-vm sandboxes under $OLD_TAG, each with changes in its system folders"
for n in "$VM" "$VMDEEP" "$VMGONE"; do api 201 POST /sandboxes -d "{\"name\":\"$NAME$n\",\"runtime\":\"sysbox-vm\",\"template\":\"empty\",\"idle_timeout\":\"2h\"}"; done
wait_vm "$VM"; vm_write "$VM" 600; wait_vm "$VMDEEP"; vm_write "$VMDEEP" 1; wait_vm "$VMGONE"; vm_write "$VMGONE" 1
for n in "$VM" "$VMDEEP" "$VMGONE"; do
  vm_data "$n" > "$work/vm$n"
  grep -q '^Status: install ok installed' "$work/vm$n" && grep -q cap_net_raw "$work/vm$n" && grep -qx 'no which' "$work/vm$n" && grep -qx mine "$work/vm$n" || fail "$FULL$n does not have what was written into it: $(cat "$work/vm$n")"
  [[ "$(vm_options "$n")" = */.Bases/* ]] || fail "$OLD_TAG: $FULL$n has its system folders elsewhere: there is nothing to move: $(vm_options "$n")"
done
for n in "$VMDEEP" "$VMGONE"; do api 200 POST "/sandboxes/$FULL$n/deep-sleep"; wait_status "$n" deep_sleep 120; done

api 201 POST /tokens -d "{\"name\":\"$NAME-token\"}"; login_token=$(jq -r .token "$work/body")
ssh-keygen -q -t ed25519 -N '' -C "$NAME-key" -f "$work/key" < /dev/null
api 201 POST /ssh-keys -d "$(jq -nc --arg k "$(cat "$work/key.pub")" --arg n "$NAME-key" '{key: $k, name: $n}')"
cookie=$(curl -s -m 30 -D - -o /dev/null -H "Origin: $P9M_API" --data-urlencode "username=admin" --data-urlencode "password=$P9M_PASSWORD" "$P9M_API/login" \
  | tr -d '\r' | sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*p9m_session=[^;]*\).*/\1/p' | head -1 || true)
[ -n "$cookie" ] || fail "no session from POST /login (ADMIN_LOGIN=on, P9M_PASSWORD?)"
login_data "$OLD_TAG"
for f in access-tokens.json ssh-keys.json; do sudo test -s "data/$f" || fail "$OLD_TAG keeps no data/$f"; done

for n in $ALL; do
  facts "$n" "$work/before$n"
  if [ "$n" = "$DEEP" ]; then [ -z "$(containers "$n")" ] || fail "$FULL$n has containers in deep sleep"
  else [ -n "$(binds "$n")" ] || fail "$FULL$n has no path of the host under $OLD_TAG: there is nothing to move, and this test shows nothing"; fi
done
for n in $RUNNING $VM; do wait_sessions "$n"; done
# A service added to its file by hand, and its container as compose makes it. After the sessions: Sablier has none for it
extra="$FULL$HAND-extra"; extra_image=$(docker inspect --format '{{.Config.Image}}' "$FULL$HAND-socat")
file=$(sudo sh -c "ls opt/sandboxes/*/$FULL$HAND/docker-compose.yml")
sudo sed -i "s|^services:\$|services:\n  extra:\n    image: $extra_image\n    container_name: $extra\n    entrypoint: [sleep]\n    command: ['1000000']\n    network_mode: none|" "$file"
sudo grep -q "container_name: $extra" "$file" || fail "no service was added to $file"
docker run -d --name "$extra" --network none --label "com.docker.compose.project=$FULL$HAND" --label com.docker.compose.service=extra \
  --label "com.docker.compose.project.working_dir=/$(dirname "$file")" --entrypoint sleep "$extra_image" 1000000 >/dev/null || fail "the container of the added service does not run"
EXTRA=$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$extra")
declare -A MACHINE=()
for n in $RUNNING; do MACHINE[$n]=$(machine "$n"); done
pass "$OLD_TAG: five run, one is stopped, one asleep, one in deep sleep; their files are mounted by the host's paths"

# A list that cannot be read: no start, and the other one stays where it is too
old stop p9m p9m-executor >/dev/null 2>&1 || fail "docker compose stop"
sudo cp -p data/ssh-keys.json data/.ssh-keys-right.json
echo '[{"id":' | sudo tee data/ssh-keys.json >/dev/null
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
if up; then fail "the upgrade goes through with a damaged list"; fi
log=$(docker compose logs --no-color --no-log-prefix --since "$since" p9m-login-data 2>/dev/null)
grep -q 'ssh-keys.json cannot be taken (not JSON); no list was changed' <<<"$log" || { cat "$work/up"; fail "p9m-login-data does not name the damaged list: $(tail -5 <<<"$log")"; }
sudo test -s data/access-tokens.json && ! sudo test -e data/access-tokens.json.moved && ! sudo test -e data/login/access-tokens.json || fail "the good list was moved although the start was refused"
[ -z "$(moving)" ] || fail "sandboxes are moved although the start was refused: $(moving)"
sudo mv data/.ssh-keys-right.json data/ssh-keys.json
pass "with a damaged list the upgrade stops, names it, and moves neither"

# ── [2/4] The upgrade, killed three times ────────────────────────────────────
docker events --filter type=container --filter event=die --filter event=start --format '{{.TimeNano}} {{.Action}} {{index .Actor.Attributes "name"}}' > "$work/events" & watchers+=($!)
for n in $RUNNING; do (while :; do a=$(app "$n"); echo "$(date +%s.%N) ${a:-none}"; sleep 1; done > "$work/probe$n") & watchers+=($!); done
info "[2/4] this checkout's files; p9m-executor is killed inside $FULL$PLAIN"
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
# Not waited for: the round begins as soon as the web has spoken
up & up_pid=$!
until_true 420 "the round begins with $FULL$PLAIN and takes its containers down" inside "$PLAIN"
kill_executor
wait "$up_pid" || info "docker compose up -d ended with an error, since p9m-executor was killed"
names_moving "$PLAIN" || fail "nothing says that $FULL$PLAIN ran, after p9m-executor was killed inside it"
[ "$(machine "$MOUNTED")" = "${MACHINE[$MOUNTED]}" ] || fail "$FULL$MOUNTED was touched before $FULL$PLAIN was through"
pass "killed inside $FULL$PLAIN: its container is '$(state_of "$PLAIN")', and moving.json says that it ran"
# Only p9m-executor is started, at once: the round may be further than the moment to hit when docker compose is through
docker start "$(docker compose ps -aq p9m-executor)" >/dev/null || fail "p9m-executor does not start again"
until_true 600 "the system folders of $FULL$VM are copied" copying "$VM"
kill_executor
names_moving "$VM" || fail "nothing says that $FULL$VM ran, after p9m-executor was killed while its system folders were copied"
sudo grep -q '/\.Bases/' "$(vm_folder "$VM")/docker-compose.yml" && ! no_older_folders "$VM" || fail "$FULL$VM was to be killed during the copy, but its file is the new one"
pass "killed while the system folders of $FULL$VM were copied: its container is '$(state_of "$VM")', its file and its older folders are there"
docker start "$(docker compose ps -aq p9m-executor)" >/dev/null || fail "p9m-executor does not start again"
until_true 600 "the round comes to $FULL$STOPPED" names_moving "$STOPPED"
kill_executor
# Wherever it fell: usually in that one still, or in the next one that sleeps
second=$(jq -r 'keys[0] // empty' <<<"$(moving)"); second=${second#"$FULL"}
[ "$second" = "$STOPPED" ] || [ "$second" = "$ASLEEP" ] || fail "p9m-executor was to be killed inside a sandbox that sleeps, but moving.json says: '$(moving)'"
[ "$(jq -r --arg n "$FULL$second" '.[$n]' <<<"$(moving)")" = stopped ] || fail "$FULL$second slept, but moving.json says: $(moving)"
for n in "$PLAIN" "$MOUNTED" "$LAST"; do
  [ "$(state_of "$n")" = running ] || fail "$FULL$n was made anew before p9m-executor was killed again, but is '$(state_of "$n")'"
  MACHINE[$n]=$(machine "$n")
done
pass "killed inside $FULL$second: its container is '$(state_of "$second")', and moving.json says that it was stopped"
start_again
wait_round
wait_api || fail "the web does not answer after the upgrade"
[ -z "$(moving)" ] || fail "the round is through, but moving.json still names: $(moving)"

# ── [3/4] Each as it was ─────────────────────────────────────────────────────
info "[3/4] each as it was before"
for n in $RUNNING; do wait_status "$n" running 60; wait_app "$n" 180; done
# Its own Docker is asked through p9m-inner, which 0.25 did not have: in the new containers, and in the old ones of those left
for n in $RUNNING; do
  for _ in $(seq 1 30); do
    code=$(curl -s -m 30 -o "$work/body" -w '%{http_code}' -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL$n/containers" || true)
    [ "$code" != 200 ] || break
    sleep 2
  done
  [ "$code" = 200 ] && jq -e '.containers | length > 0' "$work/body" >/dev/null || fail "the containers in $FULL$n are not listed after the upgrade: $code $(head -c 300 "$work/body")"
done
for n in "$STOPPED" "$ASLEEP"; do
  s=$(status "$n"); [[ "$s" = exited || "$s" = created ]] || fail "$FULL$n was asleep and is now '$s'"
  [ -n "$(containers "$n")" ] || fail "$FULL$n was asleep and has no containers now"
done
for n in "$PLAIN" "$MOUNTED" "$LAST"; do [ "$(machine "$n")" = "${MACHINE[$n]}" ] || fail "$FULL$n was through before p9m-executor was killed again, and was touched once more"; done
[ "$(status "$DEEP")" = deep_sleep ] && [ -z "$(containers "$DEEP")" ] || fail "$FULL$DEEP was in deep sleep and is now '$(status "$DEEP")'"
sleep 3 # one more probe of each
kill "${watchers[@]}" 2>/dev/null || true; watchers=()
for n in $ALL; do
  same_facts "$n"
  [ "$n" = "$STUCK" ] || [ "$n" = "$HAND" ] || [ -z "$(binds "$n")" ] || fail "$FULL$n still has paths of the host: $(binds "$n")"
done
for n in $RUNNING; do has_data "$n"; done
wait_status "$VM" running 60; wait_vm "$VM"; vm_moved "$VM"; vm_has_data "$VM"
until_true 120 "the older system folders of $FULL$VM go" no_older_folders "$VM"
grep -q "$FULL$VM: its system folders, .* are copied into its volume" <<<"$(docker compose logs --no-color p9m-executor 2>/dev/null)" || fail "p9m-executor's log does not say that the system folders of $FULL$VM are copied"
[ "$(status "$VMDEEP")" = deep_sleep ] && ! docker inspect "$FULL$VMDEEP" >/dev/null 2>&1 || fail "$FULL$VMDEEP was in deep sleep and is now '$(status "$VMDEEP")'"
vm_moved "$VMDEEP"; ! no_older_folders "$VMDEEP" || fail "the older system folders of $FULL$VMDEEP are gone before it has started on its volume"
api 200 POST "/sandboxes/$FULL$VMDEEP/start"; wait_status "$VMDEEP" running 180; wait_vm "$VMDEEP"; vm_moved "$VMDEEP"; vm_has_data "$VMDEEP"
until_true 120 "the older system folders of $FULL$VMDEEP go" no_older_folders "$VMDEEP"
pass "the sysbox-vm ones: files, a package, owners, capabilities and what was deleted are as before, on their volumes; the older folders are gone"
# Never started since its move: the archive is all that is left of it
vm_moved "$VMGONE"; api 200 DELETE "/sandboxes/$FULL$VMGONE"
archive=$(sudo sh -c "ls -d opt/archive/*/$FULL$VMGONE-*") || fail "$FULL$VMGONE was deleted and has no archive"
[ "$(sudo tar -xzOf "$archive/volumes/$FULL${VMGONE}_system_etc.tar.gz" ./p9m-kept)" = "etc-$VMGONE" ] || fail "the archive of $FULL$VMGONE does not have its /etc: $(sudo ls "$archive/volumes" | tr '\n' ' ')"
[ "$(sudo tar -xzOf "$archive/volumes/$FULL${VMGONE}_system_opt.tar.gz" ./p9m-big | wc -c)" = 1000000 ] || fail "the archive of $FULL$VMGONE does not have its /opt"
! docker volume inspect "$FULL${VMGONE}_system" >/dev/null 2>&1 || fail "$FULL$VMGONE is deleted, but its volume is there"
pass "one deleted right after its move, in deep sleep: its archive has its system folders"
login_data "after the upgrade"
for f in access-tokens.json ssh-keys.json; do ! sudo test -e "data/$f" && sudo test -s "data/$f.moved" && sudo test -s "data/login/$f" || fail "data/$f was not moved"; done
grep -q 'moved into .*access-tokens.json.*ssh-keys.json' <<<"$(docker compose logs --no-color --no-log-prefix p9m-login-data 2>/dev/null)" || fail "p9m-login-data does not say that it moved the lists"
for _ in $(seq 1 60); do sudo test -s data/executor/version.json && break; sleep 2; done
[ "$(sudo jq -r .version data/executor/version.json)" = "$(jq -r .version package.json)" ] || fail "data/executor/version.json does not name this release's version"
pass "the access token, the SSH key and the session of $OLD_TAG work, and its lists are moved"
[ "$(docker exec "$FULL$MOUNTED" cat /mnt/x/file)" = shared ] || fail "the host folder is not in $FULL$MOUNTED any more"
pass "states, settings, Docker keys and SSH host keys are what they were; no path of the host is mounted"

[ "$(machine "$STUCK")" = "${MACHINE[$STUCK]}" ] || fail "$FULL$STUCK, which cannot be made anew, was touched"
[ "$(docker exec "$FULL$STUCK" cat /mnt/x/disk1/file)" = disk ] || fail "$FULL$STUCK does not see its disk any more"
says_why() {
  api 200 GET "/sandboxes/$FULL$STUCK"
  grep -qF "$hosts/media/disk1" <<<"$(jq -r '.not_moved // empty' "$work/body")" || fail "$FULL$STUCK does not say that the disk keeps it from being made anew: $(jq -c '{status, not_moved}' "$work/body")"
}
says_why
code=$(curl -s -m 120 -o "$work/body" -w '%{http_code}' -X POST -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL$STUCK/deep-sleep")
[ "$code" != 200 ] && grep -qF "$hosts/media/disk1" "$work/body" || fail "$FULL$STUCK was put into deep sleep, or the refusal does not say why: $code $(head -c 400 "$work/body")"
pass "the one with a disk below its host folder ran on untouched, and says why"
hand_kept() {
  [ "$(machine "$HAND")" = "${MACHINE[$HAND]}" ] || fail "$FULL$HAND, which has a service added by hand, was touched: docker-filter lets it not be made again"
  [ "$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$extra" 2>/dev/null)" = "$EXTRA" ] || fail "the added container of $FULL$HAND was touched"
  api 200 GET "/sandboxes/$FULL$HAND"
  grep -q 'container extra .*only the containers' <<<"$(jq -r '.not_moved // empty' "$work/body")" || fail "$FULL$HAND does not say that its added service keeps it: $(jq -c '{status, not_moved}' "$work/body")"
}
hand_kept
grep -q "$FULL$HAND: NOT made anew.*container extra" <<<"$(docker compose logs --no-color p9m-executor 2>/dev/null)" || fail "p9m-executor's log does not name $FULL$HAND"
pass "the one with a service added by hand runs on, that container too, and says why"

for n in "$STOPPED" "$ASLEEP" "$DEEP"; do wait_app "$n" 300; has_data "$n"; [ -z "$(binds "$n")" ] || fail "$FULL$n has paths of the host after its wake: $(binds "$n")"; done
pass "the sleeping ones and the one in deep sleep wake at a visit, with their data"

# ── [4/4] Once only, and the way out ─────────────────────────────────────────
info "[4/4] another start touches none; the last one is moved once its disk is gone"
for n in $RUNNING; do MACHINE[$n]=$(machine "$n"); done
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
docker compose restart p9m-executor > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose restart p9m-executor"; }
wait_round
for n in $RUNNING; do [ "$(machine "$n")" = "${MACHINE[$n]}" ] || fail "$FULL$n was touched by another start of p9m-executor"; done
wait_api || fail "the web does not answer after p9m-executor's restart"
says_why; hand_kept
pass "another start touches no sandbox, and the two left still say why"
disk_off
api 200 POST "/sandboxes/$FULL$STUCK/restart"
wait_app "$STUCK" 180
[ -z "$(binds "$STUCK")" ] || fail "$FULL$STUCK has paths of the host after its restart: $(binds "$STUCK")"
api 200 GET "/sandboxes/$FULL$STUCK"
[ "$(jq -r '.not_moved // empty' "$work/body")" = '' ] || fail "$FULL$STUCK was made anew and still says why not: $(jq -r .not_moved "$work/body")"
has_data "$STUCK"; same_facts "$STUCK"
pass "with the disk gone a restart makes it anew, with its data"

# What the move asked of Docker was never refused, and no file was
log=$(docker compose logs --no-color --no-log-prefix docker-filter 2>&1 | grep ' refused ' || true)
[ -z "$log" ] || { tail -20 <<<"$log"; fail "docker-filter refused calls"; }
log=$(docker compose logs --no-color --no-log-prefix p9m p9m-executor 2>&1 | grep -E 'EACCES|EPERM|FATAL' || true)
[ -z "$log" ] || { tail -20 <<<"$log"; fail "a file was refused"; }

echo ""
echo "Seconds each running sandbox was away, from its container's end to its app's next answer:"
for n in "$PLAIN" "$MOUNTED" "$LAST"; do
  s=$(away "$n"); [ -n "$s" ] || fail "no time for $FULL$n: $(grep -c . "$work/events") events, last probe '$(tail -1 "$work/probe$n")'"
  what='sysbox, starter'; [ "$n" != "$MOUNTED" ] || what='sysbox, starter with a host folder'
  [ "$n" != "$PLAIN" ] || what="$what; p9m-executor was killed inside it, its restart included"
  echo "  $FULL$n: $s s ($what)"
done
# It has no app to ask: until its container starts for the last time, before its system is up
s=$(awk -v name="$FULL$VM" '$3 == name { if ($2 == "die" && !t) t = $1 / 1e9; if ($2 == "start" && t) up = $1 / 1e9 } END { if (up) printf "%.0f", up - t }' "$work/events")
[ -n "$s" ] || fail "no time for $FULL$VM: $(grep -c "$FULL$VM" "$work/events") events of it"
log=$(docker compose logs --no-color --no-log-prefix p9m-executor 2>/dev/null)
echo "  $FULL$VM: $s s until its container ran again (sysbox-vm; p9m-executor was killed during the copy, so it was made twice, that restart included)"
sed -n "s/.*$FULL$VM: \(its system folders, .*\), are copied.*/    \1/p" <<<"$log" | tail -1
echo ""
echo -e "${GREEN}The upgrade from $OLD_TAG with sandboxes of every state: passed${RESET}"
