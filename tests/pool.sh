#!/usr/bin/env bash
# Integration test: ready sandboxes (SANDBOX_POOL). One that already runs, without an owner, is given to whoever creates
# a sandbox with the default settings (nobody names one: the server does). In this order: nobody sees a ready one, the admin neither; it is given, and is its owner's
# alone; no two share an identity, and no log had one's secrets; creates at once; a given one lives like any other (app,
# sleep, deep sleep, backup, restore as new, delete); restarts; Purgatorium killed in a hand-out, right after one and in
# a refill; SANDBOX_POOL=0. The times of creates with and without the pool are printed (docs/resources.md has them).
#
# Usage: sudo -E P9M_TOKEN=... bash tests/pool.sh   (from the root of the checkout the stack runs from; about 45 minutes)
#
# As root: it reads the sandboxes' folders. It changes .env (the pool, the console for users, backups to a local S3
# server) and puts it back at the end. On a test stack only: it kills p9m-executor many times.
#
# Env vars (all optional): RUNTIME (made the default one; else the server's), ROUNDS (creates measured, 10), KILLS (10),
# P9M_API (http://localhost:8081), HOST_DOMAIN (lvh.me), UI_HOST, POOL_PART (a part alone, each on a stack of its own: life,
# which is 0 to 6 and the times, or restarts, 7 to 9; empty: both)

set -Eeuo pipefail
P9M_API="${P9M_API:-http://localhost:8081}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
UI_HOST="${UI_HOST:-p9m.$HOST_DOMAIN}"
ROUNDS="${ROUNDS:-10}"
KILLS="${KILLS:-10}"
POOL_PART="${POOL_PART:-}"
case "$POOL_PART" in '' | life | restarts) ;; *) echo "POOL_PART is life, restarts or empty, not $POOL_PART"; exit 2 ;; esac
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
S3_IMAGE='ghcr.io/csakaszamok/versitygw:v1.12.0@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158'
ALPINE=ghcr.io/csakaszamok/alpine:3.22
export LC_ALL=C
. tests/sandbox-exec.sh

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
info() { echo -e "${YELLOW}----${RESET} $*"; }
# A command that ends the script without a fail says where
trap '[ "$BASH_SUBSHELL" != 0 ] || echo -e "${RED}FAIL${RESET}: line $LINENO ended the test: $BASH_COMMAND" >&2' ERR
# To stderr: many are called inside $(...)
fail() {
  exec >&2
  echo -e "${RED}FAIL${RESET}: $*"
  for d in opt/sandboxes/Pool/*/; do [ ! -d "$d" ] || echo "$d $(jq -c '{state,failures,error}' "$d/pool.json" 2>/dev/null || echo 'no marker')"; done
  docker ps -a --filter label=p9m.owner=p9m-pool --format '{{.Names}} {{.Status}}' || true
  docker compose logs --no-color --no-log-prefix --timestamps --tail=100 p9m-executor p9m 2>&1 | cut -c1-400 || true
  exit 1
}

[ "$(id -u)" = 0 ] || { echo "run it as root (sudo -E)"; exit 2; }
[ -f .env ] || { echo "no .env here: run this from the root of the checkout the stack runs from"; exit 2; }
[ -z "$(sed -n 's/^BACKUP_REPOSITORY=//p' .env | tail -1)" ] && [ ! -e backup/storage.env ] || { echo "this stack has backups set up already: run the test on a test stack"; exit 2; }
PASSWORD=$(sed -n 's/^ADMIN_PASSWORD=//p' .env | tail -1)
[ -n "$PASSWORD" ] || { echo "ADMIN_PASSWORD is not in .env"; exit 2; }
SECRET=$(sed -n 's/^SESSION_SECRET=//p' .env | tail -1)
[ -n "$SECRET" ] || { echo "SESSION_SECRET is not in .env"; exit 2; }

ID=$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')
ANN="ann-$ID@example.com" BOB="bob-$ID@example.com"
S3="p9m-test-s3-$ID"
work=$(mktemp -d)
cp -p .env "$work/env"
POOL=opt/sandboxes/Pool

# ---- Helpers

now() { echo "$EPOCHREALTIME"; }
since() { awk -v a="$1" -v b="$EPOCHREALTIME" 'BEGIN { printf "%.2f", b - a }'; }
over() { awk -v a="$1" -v b="$2" 'BEGIN { exit !(a > b) }'; }
median() { sort -n "$1" | awk '{ v[NR] = $1 } END { if (!NR) print "-"; else printf "%.2f (worst %.2f, of %d)", NR % 2 ? v[(NR + 1) / 2] : (v[NR / 2] + v[NR / 2 + 1]) / 2, v[NR], NR }'; }
# with TOKEN METHOD PATH [BODY]: the status; the answer is in $work/body
with() { curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$2" -H "Authorization: Bearer $1" -H 'Content-Type: application/json' ${4:+-d "$4"} "$P9M_API$3" || echo 000; }
said() { head -c 400 "$work/body"; }
admin() { with "$P9M_TOKEN" "$@"; }
detail() { admin GET "/sandboxes/$1" > "$work/code"; [ "$(cat "$work/code")" = 200 ] && jq -r ".$2 // \"\"" "$work/body"; }
api_up() { local i; for i in $(seq 1 100); do [ "$(admin GET /sandboxes/summary)" = 200 ] && return 0; sleep 2; done; return 1; }
wait_for() { local end=$(($(date +%s) + $1)) what=$2; shift 2; until "$@"; do [ "$(date +%s)" -lt "$end" ] || fail "$what"; sleep 1; done; }
# settings KEY=VALUE...: .env as it was, with these, and the stack brought up with it
settings() {
  local kv f="$work/new"
  cp "$work/env" "$f"
  for kv in "$@"; do { grep -v "^${kv%%=*}=" "$f" || true; } > "$f.2"; echo "$kv" >> "$f.2"; mv "$f.2" "$f"; done
  cat "$f" > .env
  docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d"; }
  api_up || fail "the API does not answer"
}

raw() { echo "${1#p9m-}"; }
dir() { ls -d "opt/sandboxes"/*/"$1" 2>/dev/null | head -1; }
state() { jq -r .state "$POOL/$1/pool.json" 2>/dev/null || true; }
# The ready one, or nothing
ready() { local d; for d in "$POOL"/*/; do [ -d "$d" ] || continue; [ "$(state "$(basename "$d")")" = ready ] && { basename "$d"; return 0; }; done; return 1; }
is_ready() { ready >/dev/null; }
# Its executor has just started: it is in its folder at once, and in the executor's list a moment later
listed() { wait_for 90 "no ready sandbox after 90 s" is_ready; sleep "${1:-0}"; ready; }
# Nothing when it has no such file: one just being made
owner_in_file() { { sed -n '/^x-p9m:/,/^[^ ]/s/^  owner: "\(.*\)"$/\1/p' "$1/docker-compose.yml" 2>/dev/null || true; } | head -1; }
all_run() { local s; s=$(docker ps -a --filter "label=com.docker.compose.project=$1" --format '{{.State}}'); [ -n "$s" ] && ! grep -qv running <<<"$s" && docker inspect -f '{{.State.Health.Status}}' "$1-socat" 2>/dev/null | grep -qx healthy; }

# left_of SANDBOX: its containers, volumes and networks; it fails when Docker does not answer
left_of() { local p="label=com.docker.compose.project=$1"; docker ps -aq --filter "$p" && docker volume ls -q --filter "$p" && docker network ls -q --filter "$p"; }
gone() { local l; l=$(left_of "$1") && [ -z "$l" ] && [ -z "$(dir "$1")" ]; }
has_containers() { local l; l=$(docker ps -aq --filter "label=com.docker.compose.project=$1") && [ -n "$l" ]; }
no_containers() { local l; l=$(docker ps -aq --filter "label=com.docker.compose.project=$1") && [ -z "$l" ]; }

# create TOKEN BODY FILE: the answer in FILE, its status in FILE.code, the seconds it took in FILE.time, its start in FILE.t0
create() {
  local t0; t0=$(now); echo "$t0" > "$3.t0"
  curl -s -m 600 -o "$3" -w '%{http_code}' -X POST -H "Authorization: Bearer $1" -H 'Content-Type: application/json' -d "$2" "$P9M_API/sandboxes" > "$3.code" || true
  since "$t0" > "$3.time"
}
made() { [ "$(cat "$1.code")" = 201 ] || fail "create: $(cat "$1.code") $(head -c 400 "$1")"; jq -r .name "$1"; }
delete() { [[ "$(admin DELETE "/sandboxes/$1")" == 2* ]] || fail "deleting $1: $(said)"; }

# login KEYFILE SANDBOX: over SSH, as its owner does, through Traefik
login() {
  timeout 15 ssh -i "$1" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=10 \
    -o ProxyCommand='openssl s_client -quiet -connect 127.0.0.1:443 -servername %h' "root@$(raw "$2")-shell-tcp.$HOST_DOMAIN" true </dev/null >/dev/null 2>"$work/ssh.err"
}
# keys FILE: the Docker client's certificates out of a create's answer, into FILE.d
keys() { mkdir -p "$1.d"; for k in ca:ca_cert cert:client_cert key:client_key; do jq -r ".${k#*:}" "$1" > "$1.d/${k%%:*}.pem"; done; }
inner() { timeout 10 docker -H "tcp://$(raw "$2")-docker.$HOST_DOMAIN:443" --tlsverify --tlscacert "$1.d/ca.pem" --tlscert "$1.d/cert.pem" --tlskey "$1.d/key.pem" version --format '{{.Server.Version}}' >/dev/null 2>&1; }
# answers FILE KEYFILE: until SSH and its Docker answer, both from the request on: FILE.ssh and FILE.docker
answers() {
  local n t0; n=$(made "$1"); t0=$(cat "$1.t0"); keys "$1"
  # A try each 0.2 s only until the first login: sshd shuts an address out after a few refused ones, and none is refused here
  ( for _ in $(seq 1 150); do login "$2" "$n" && { since "$t0" > "$1.ssh"; break; }; sleep 0.2; done ) &
  local a=$!
  # sysbox-vm has no Docker
  [ -n "$DOCKER" ] || echo - > "$1.docker"
  ( [ -n "$DOCKER" ] || exit 0; for _ in $(seq 1 300); do inner "$1" "$n" && { since "$t0" > "$1.docker"; break; }; sleep 0.1; done ) &
  wait $a $!
  [ -s "$1.ssh" ] || fail "$n: no SSH login: $(cat "$work/ssh.err")"
  [ -s "$1.docker" ] || fail "$n: its Docker does not answer"
}
# sample GROUP FILE
sample() { local w; for w in time ssh docker; do grep -vx -- - "$2.$w" >> "$work/$1.$w" || true; done; echo "  $1: the answer $(cat "$2.time") s, SSH $(cat "$2.ssh") s, its Docker $(cat "$2.docker") s"; }

# whole SANDBOX OWNER: everything of it is one owner's
whole() {
  local d own other; d=$(dir "$1")
  own=$ANN other=$BOB; [ "$2" = "$ANN" ] || { own=$BOB other=$ANN; }
  [ "$(detail "$1" owner)" = "$2" ] || fail "$1: Purgatorium answered $(cat "$work/code") $(said), not that it is $2's"
  grep -qF "$(cut -d' ' -f2 "$work/$own.pub")" "$d/authorized_keys" || fail "$1: the key of $own is not in it"
  ! grep -qF "$(cut -d' ' -f2 "$work/$other.pub")" "$d/authorized_keys" || fail "$1: the key of $other is in it"
}

cleanup() {
  local r=$?
  trap - ERR
  set +e
  info "Cleanup"
  cat "$work/env" > .env
  rm -f backup/storage.env
  docker compose up -d --wait >/dev/null 2>&1 || docker compose up -d --wait || r=1
  api_up || r=1
  admin GET /sandboxes >/dev/null
  for n in $(jq -r --arg a "$ANN" --arg b "$BOB" '.[] | select(.owner == $a or .owner == $b) | .name' "$work/body"); do admin DELETE "/sandboxes/$n" >/dev/null; done
  # (sysbox-vm: its holder too, which keeps the volume of its system folders, and by which the next start would take
  # opt/sandboxes for a missing disk)
  [ -z "${STRAY:-}" ] || { docker rm -f "$STRAY-holder"; docker volume rm $(docker volume ls -q --filter "label=com.docker.compose.project=$STRAY"); docker network rm $(docker network ls -q --filter "label=com.docker.compose.project=$STRAY"); } >/dev/null 2>&1
  docker rm -fv "$S3" >/dev/null 2>&1
  rm -rf "${work:?}"
  exit "$r"
}
trap cleanup EXIT

# ---- The stack, two users, a storage for the backups

info "Two users, and a local S3 server for the backups"
b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
session() {
  local t data; t=$(date +%s)
  data=$(printf '{"sub":"%s","role":"user","exp":%s,"seen":%s}' "$1" $((t + 3600)) "$t" | b64url)
  printf 'p9m_session=%s.%s' "$data" "$(printf '%s' "$data" | openssl dgst -sha256 -hmac "$SECRET" -binary | b64url)"
}
# signed_in USER METHOD PATH [BODY]: as with, in that user's browser session
signed_in() { curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$2" -H "Host: $UI_HOST" -H "Origin: http://$UI_HOST" -H "Cookie: $(session "$1")" -H 'Content-Type: application/json' ${4:+-d "$4"} "$P9M_API$3" || echo 000; }
S3_KEY="p9mtest$ID" S3_SECRET=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
ROOT_ACCESS_KEY_ID=$S3_KEY ROOT_SECRET_ACCESS_KEY=$S3_SECRET docker run -d --name "$S3" --label p9m.test=pool -e ROOT_ACCESS_KEY_ID -e ROOT_SECRET_ACCESS_KEY -v /data "$S3_IMAGE" --port :9000 posix /data >/dev/null
docker exec "$S3" mkdir /data/pool
S3_IP=$(docker inspect -f '{{with index .NetworkSettings.Networks "bridge"}}{{.IPAddress}}{{end}}' "$S3")
( umask 077; printf 'AWS_ACCESS_KEY_ID=%s\nAWS_SECRET_ACCESS_KEY=%s\n' "$S3_KEY" "$S3_SECRET" > backup/storage.env )
# The disk: a runner has little free, and a ready one is made only where a whole one fits
COMMON=(${RUNTIME:+"DEFAULT_RUNTIME=$RUNTIME"} USER_CONSOLE=advanced SANDBOX_QUOTA=60 SANDBOX_DISK=5g SANDBOX_MEMORY=2g "BACKUP_REPOSITORY=s3:http://$S3_IP:9000/pool" "BACKUP_PASSWORD=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')")
settings "${COMMON[@]}" SANDBOX_POOL=0
RUNTIME_IS=$(curl -sf -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/runtimes" | jq -r '[.[] | select(.default)][0].name')
RUNTIME="${RUNTIME:-$RUNTIME_IS}"
[ "$RUNTIME" = "$RUNTIME_IS" ] || fail "RUNTIME=$RUNTIME, but new sandboxes are $RUNTIME_IS here"
DOCKER=1; [ "$RUNTIME" != sysbox-vm ] || DOCKER=''

declare -A TOKEN
for u in "$ANN" "$BOB"; do
  ssh-keygen -q -t ed25519 -N '' -C "$u" -f "$work/$u"
  code=$(signed_in "$u" POST /tokens '{"name":"pool","expires_in":"30d"}')
  [ "$code" = 201 ] || fail "a token for $u: $code $(said)"
  TOKEN[$u]=$(jq -r .token "$work/body")
  [ "$(with "${TOKEN[$u]}" POST /ssh-keys "{\"key\":$(jq -Rs 'rtrimstr("\n")' "$work/$u.pub")}")" = 201 ] || fail "the SSH key of $u: $(said)"
done

[ ! -d "$POOL" ] || [ -z "$(ls -A "$POOL")" ] || fail "opt/sandboxes/Pool is not empty"
if [ "$POOL_PART" = restarts ]; then
  info "The images, pulled by a first create, and then SANDBOX_POOL=1"
  create "${TOKEN[$ANN]}" '{}' "$work/images"; answers "$work/images" "$work/$ANN"; delete "$(made "$work/images")"
  settings "${COMMON[@]}" SANDBOX_POOL=1
fi

# The parts are not indented, each up to its fi
if [ "$POOL_PART" != restarts ]; then
# ---- 0. Creates without a pool, to compare with

info "0. Creates with SANDBOX_POOL=0 (the first one is not counted: it pulls images)"
for i in $(seq 0 "$ROUNDS"); do
  f="$work/plain$i"; create "${TOKEN[$ANN]}" '{}' "$f"; answers "$f" "$work/$ANN"
  [ "$i" = 0 ] || sample plain "$f"
  n=$(made "$f"); case "$(dir "$n")" in */Pool/*) fail "$n comes from a pool that is off" ;; esac
  [ "$i" = "$ROUNDS" ] || delete "$n"
done
PLAIN=$n; whole "$PLAIN" "$ANN"

# ---- 1. A ready one is there, and nobody sees it

info "1. SANDBOX_POOL=1"
admin GET /sandboxes/summary >/dev/null; COUNTS=$(jq -c '{total, running, asleep, deep_sleep}' "$work/body")
settings "${COMMON[@]}" SANDBOX_POOL=1
t=$(now); FIRST=$(listed); pass "A ready one, $(since "$t") s after the start: $FIRST"
all_run "$FIRST" || fail "$FIRST does not run whole"
[ "$(admin GET /sandboxes)" = 200 ] && jq -e --arg n "$PLAIN" 'any(.[]; .name == $n)' "$work/body" >/dev/null || fail "$PLAIN is not in the admin's list, so it says nothing: $(said)"
! grep -qF "$(raw "$FIRST")" "$work/body" || fail "$FIRST is in the admin's list"
admin GET /sandboxes/summary >/dev/null; [ "$(jq -c '{total, running, asleep, deep_sleep}' "$work/body")" = "$COUNTS" ] || fail "the counts were $COUNTS, and are $(said)"
pass "It is in neither the list nor the counts of the admin"

# ---- 2. Not even the admin gets at it

info "2. A ready one is nobody's"
for what in "GET /sandboxes/$FIRST" "GET /sandboxes/$FIRST/ssh-key" "GET /sandboxes/$FIRST/containers" "GET /sandboxes/$FIRST/files?path=/root" "GET /sandboxes/$FIRST/compose" "POST /sandboxes/$FIRST/start" "POST /sandboxes/$FIRST/stop" "POST /sandboxes/$FIRST/deep-sleep" "DELETE /sandboxes/$FIRST"; do
  code=$(admin ${what% *} "${what#* }"); [ "$code" = 404 ] || fail "$what as the admin: $code $(said)"
done
# A terminal is a browser session's only
cookie=$(curl -s -m 30 -D - -o /dev/null -H "Origin: $P9M_API" --data-urlencode "username=admin" --data-urlencode "password=$PASSWORD" "$P9M_API/login" | sed -n 's/^[Ss]et-[Cc]ookie: \(p9m_session=[^;]*\).*/\1/p' | tr -d '\r')
[ -n "$cookie" ] || fail "no session from POST /login"
code=$(curl -s -m 30 -o /dev/null -w '%{http_code}' -H "Cookie: $cookie" "$P9M_API/sandboxes/$FIRST/terminal"); [ "$code" = 404 ] || fail "the page of its terminal as the admin: $code"
terminal() { docker compose exec -T p9m node -e "$(cat tests/terminal-client.cjs)" "$P9M_API" "$1" - $((100000 + RANDOM)) 1 <<<"$cookie" > "$work/terminal" 2>&1; }
! terminal "$FIRST" && grep -q '^FAILED the terminal is refused: 40' "$work/terminal" || fail "a terminal in it as the admin: $(tail -3 "$work/terminal")"
IP=$(docker inspect -f '{{(index .NetworkSettings.Networks "traefik-net").IPAddress}}' "$FIRST-frps")
[ -z "$DOCKER" ] || openssl s_client -connect "$IP:2376" </dev/null 2>/dev/null | grep -q 'BEGIN CERTIFICATE' || fail "its Docker's port does not answer: the next check would say nothing"
! curl -sfk -m 10 "https://$IP:2376/_ping" >/dev/null 2>&1 || fail "its Docker answers without a client certificate"
# No key opens it. Straight at its sshd: its address outside leads nowhere yet
[ -f "$(dir "$FIRST")/authorized_keys" ] && [ ! -s "$(dir "$FIRST")/authorized_keys" ] || fail "its authorized_keys is not there, or not empty"
! timeout 15 ssh -i "$work/$ANN" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=10 "root@$IP" true </dev/null >/dev/null 2>"$work/ssh.err" || fail "a key opens it"
grep -q 'Permission denied' "$work/ssh.err" || fail "its sshd does not refuse a key, but: $(cat "$work/ssh.err")"
! login "$work/$ANN" "$FIRST" || fail "its address outside leads to it"
[ "$(state "$FIRST")" = ready ] && all_run "$FIRST" || fail "$FIRST is not as it was"
pass "Details, SSH key, files, terminal, start, stop and delete: not found; its Docker wants a certificate, and no SSH key opens it"

# Its secrets, and what was written down before it is somebody's
env_of() { docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$1" | sed -n "s/^$2=//p"; }
middle() { awk '{ l[NR] = $0 } END { print l[int(NR / 2) + 1] }' "$1"; }
{ env_of "$FIRST" FRP_TOKEN; env_of "$FIRST-socat" FRPS_API_AUTH | cut -d: -f2-; for k in ${DOCKER:+server client}; do middle "$(dir "$FIRST")/certs/$k/key.pem"; done
  for k in "$(dir "$FIRST")"/ssh-host-keys/*_key; do middle "$k"; done; } > "$work/secrets"
[ "$(grep -cE '.{16,}' "$work/secrets")" -ge "$([ -n "$DOCKER" ] && echo 5 || echo 3)" ] && ! grep -qvE '.{16,}' "$work/secrets" || fail "its secrets were not found, so the logs say nothing"
{ for c in $(docker ps -a --filter "label=com.docker.compose.project=$FIRST" --format '{{.Names}}'); do docker logs "$c" 2>&1; done; docker compose logs --no-color; } > "$work/logs"
[ "$(wc -l < "$work/logs")" -gt 50 ] || fail "no logs"
! grep -qFf "$work/secrets" "$work/logs" || fail "a secret of $FIRST is in a log"
pass "None of its $(wc -l < "$work/secrets") secrets is in a log"

MACHINE=$(sbx "$FIRST" cat /etc/machine-id 2>/dev/null | tr -d '\r' || true)
[ "$RUNTIME" != sysbox-vm ] || [[ "$MACHINE" =~ ^[0-9a-f]{32}$ ]] || fail "the ready $FIRST has no machine-id: $MACHINE"

# ---- 3. Given

info "3. A create with the default settings"
f="$work/first"; create "${TOKEN[$ANN]}" '{}' "$f"; G=$(made "$f"); [ "$G" = "$FIRST" ] || fail "got $G, not the ready $FIRST"
answers "$f" "$work/$ANN"; whole "$G" "$ANN"
echo "  the answer $(cat "$f.time") s, SSH $(cat "$f.ssh") s, its Docker $(cat "$f.docker") s"
over "$(cat "$f.time")" 3 && fail "the answer took over 3 s"
over "$(cat "$f.ssh")" 5 && fail "the SSH login took over 5 s"
! login "$work/$BOB" "$G" || fail "another user's key logs in"
jq -r .ssh_private_key "$f" > "$work/generated"; chmod 600 "$work/generated"
login "$work/generated" "$G" || fail "the generated key does not log in: $(cat "$work/ssh.err")"
signin() { curl -s -m 30 -o /dev/null -w '%{http_code}' -G -u "$1:$2" --data-urlencode "service=registry.$HOST_DOMAIN" --data-urlencode "scope=repository:$1/app:pull,push" "$P9M_API/v2/auth"; }
[ "$(signin "$(jq -r .registry_username "$f")" "$(jq -r .registry_password "$f")")" = 200 ] || fail "the registry password does not work"
[ "$(signin "$(jq -r .registry_username "$f")" wrong)" = 401 ] || fail "the registry takes a wrong password"
terminal "$G" || fail "a terminal in it as the admin, now that it is given: $(tail -3 "$work/terminal")"
[ "$(with "${TOKEN[$BOB]}" GET "/sandboxes/$G")" = 404 ] || fail "another user sees it"
pass "$G is given: its owner's key, the generated one and the registry password work, another user's key does not"

[ "$(sbx "$G" cat /etc/machine-id 2>/dev/null | tr -d '\r' || true)" = "$MACHINE" ] || fail "the hand-out changed its machine-id"

# ---- 4. The next one shares nothing with it

info "4. Another ready one, and what the sandboxes share"
t=$(now); SECOND=$(listed); pass "Another one is ready after $(since "$t") s: $SECOND"
f="$work/second"; create "${TOKEN[$BOB]}" '{}' "$f"; [ "$(made "$f")" = "$SECOND" ] || fail "got $(made "$f"), not $SECOND"
answers "$f" "$work/$BOB"; whole "$SECOND" "$BOB"
in_it() { sbx "$1" sh -c "$2" 2>/dev/null | tr -d '\r' || true; }
identity() {
  local d; d=$(dir "$1")
  echo "machine-id|$(in_it "$1" 'cat /etc/machine-id')"
  echo "dbus machine-id|$(in_it "$1" 'cat /var/lib/dbus/machine-id')"
  echo "random seed|$(in_it "$1" 'sha256sum < /var/lib/systemd/random-seed')"
  echo "journal folder|$(in_it "$1" 'ls /var/log/journal /run/log/journal' | grep -E '^[0-9a-f]{32}$' | paste -sd ' ')"
  echo "cloud-init instance|$(in_it "$1" 'cat /var/lib/cloud/data/instance-id')"
  echo "DHCP leases|$(in_it "$1" 'cat /var/lib/dhcp/*.leases /run/systemd/netif/leases/*' | sha256sum | grep -v "$(sha256sum </dev/null | cut -c1-64)")"
  echo "host name|$(in_it "$1" hostname)"
  [ -z "$DOCKER" ] || echo "Docker's ID|$(in_it "$1" 'docker info --format "{{.ID}}"')"
  echo "frp token|$(env_of "$1" FRP_TOKEN)"
  echo "password of frps's API|$(env_of "$1-socat" FRPS_API_AUTH)"
  for k in ssh-key ssh-key.pub registry.hash incarnation ${DOCKER:+certs/server/key.pem certs/server/cert.pem certs/client/key.pem certs/client/cert.pem certs/client/ca.pem} $(cd "$d" && ls ssh-host-keys/*); do
    echo "$k|$([ ! -s "$d/$k" ] || sha256sum < "$d/$k")"
  done
}
for n in "$G" "$SECOND" "$PLAIN"; do identity "$n" > "$work/id-$n"; done
SHARED=''
while IFS='|' read -r what a; do
  b=$(sed -n "s#^$what|##p" "$work/id-$SECOND"); c=$(sed -n "s#^$what|##p" "$work/id-$PLAIN")
  case "$what" in
    # Not every runtime has these
    machine-id|"dbus machine-id"|"random seed"|"journal folder"|"cloud-init instance"|"DHCP leases") ;;
    *) [ -n "$a" ] && [ -n "$b" ] && [ -n "$c" ] || fail "$what was not read from all three" ;;
  esac
  if [ -z "$a$b$c" ]; then echo "  $what: there is none"
  elif { [ -n "$a" ] && { [ "$a" = "$b" ] || [ "$a" = "$c" ]; }; } || { [ -n "$b" ] && [ "$b" = "$c" ]; }; then echo "  $what: SHARED"; SHARED="$SHARED, $what"
  else echo "  $what: differs"; fi
done < "$work/id-$G"
[ -z "$SHARED" ] || fail "two sandboxes have the same${SHARED#,}"
[ "$(cut -d'|' -f1 "$work/id-$G")" = "$(cut -d'|' -f1 "$work/id-$PLAIN")" ] || fail "an ordinary one has other files"
pass "Two from the pool and an ordinary one have nothing of these in common"

# ---- 5. Several at once

info "5. Three creates at once, one of them with an idle time of its own, and one is ready"
listed >/dev/null
# The third is never a ready one: its idle time is not the pool's
create "${TOKEN[$ANN]}" '{}' "$work/at1" & create "${TOKEN[$BOB]}" '{}' "$work/at2" & create "${TOKEN[$ANN]}" '{"idle_timeout":"7h"}' "$work/at3" &
wait %1 %2 %3 2>/dev/null || wait
A1=$(made "$work/at1") A2=$(made "$work/at2") A3=$(made "$work/at3")
[ "$A1" != "$A2" ] && [ "$A3" != "$A1" ] && [ "$A3" != "$A2" ] && [ ! -d "$POOL/$A3" ] || fail "they got $A1, $A2 and $A3"
[ "$(ls -d "$POOL/$A1" "$POOL/$A2" 2>/dev/null | wc -l)" = 1 ] || fail "not exactly one of $A1 and $A2 is from the pool"
answers "$work/at1" "$work/$ANN"; answers "$work/at2" "$work/$BOB"
whole "$A1" "$ANN"; whole "$A2" "$BOB"; whole "$A3" "$ANN"
info "...and two at once with two ready"
settings "${COMMON[@]}" SANDBOX_POOL=2
two() { [ "$(grep -l '"ready"' "$POOL"/*/pool.json 2>/dev/null | wc -l)" = 2 ]; }
wait_for 180 "no two ready ones" two; sleep 5
create "${TOKEN[$ANN]}" '{}' "$work/at4" & create "${TOKEN[$BOB]}" '{}' "$work/at5" & wait
B1=$(made "$work/at4") B2=$(made "$work/at5")
[ "$B1" != "$B2" ] && [ -d "$POOL/$B1" ] && [ -d "$POOL/$B2" ] || fail "two at once got $B1 and $B2, not two from the pool"
answers "$work/at4" "$work/$ANN"; answers "$work/at5" "$work/$BOB"; whole "$B1" "$ANN"; whole "$B2" "$BOB"
pass "Each got a sandbox of its own: $A1, $A2, $A3, then $B1 and $B2 from the pool"
settings "${COMMON[@]}" SANDBOX_POOL=1
for n in "$A1" "$A2" "$A3" "$B1" "$B2" "$SECOND" "$PLAIN"; do delete "$n"; done
info "...and a create with a name is refused, and takes none"
R=$(listed)
code=$(with "${TOKEN[$ANN]}" POST /sandboxes "{\"name\":\"named$ID\"}")
[ "$code" = 400 ] && grep -q 'name is not taken' "$work/body" || fail "a create with a name: $code $(said)"
[ "$(with "${TOKEN[$ANN]}" GET "/sandboxes/p9m-named$ID")" = 404 ] && [ "$(listed)" = "$R" ] && [ -z "$(dir "p9m-named$ID")" ] \
  || fail "the refused create made something, or took $R"
pass "A create with a name: 400, nothing made, $R still ready"

# ---- 6. A given one lives like any other

info "6. The life of $G"
APP_HOST="-web${DOCKER:+-port8080}.$HOST_DOMAIN" HOST="$(raw "$G")$APP_HOST"
visit() { curl -s -m 20 -H "Host: ${1:-$HOST}" http://localhost/ 2>/dev/null || true; }
says() { [ "$(visit "${2:-}")" = "$1" ]; }
is() { [ "$(detail "$1" status)" = "$2" ]; }
asleep() { local s; s=$(detail "$1" status); [ -n "$s" ] && [ "$s" != running ] && ! docker inspect -f '{{.State.Running}}' "$1" | grep -q true; }
# Without a Docker: a service of its systemd, on a port its owner declares
app_in_vm() {
  sbx "$G" sh -c "apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3-minimal >/dev/null && mkdir -p /srv/www && echo pool-$ID > /srv/www/index.html &&
    printf '[Service]\nWorkingDirectory=/srv/www\nExecStart=/usr/bin/python3 -m http.server 8080\n[Install]\nWantedBy=multi-user.target\n' > /etc/systemd/system/web.service" >/dev/null 2>&1 || fail "it installs nothing"
  t=$(now); sbx "$G" systemctl enable -q --now web.service || fail "web.service"
  [ "$(with "${TOKEN[$ANN]}" PUT "/sandboxes/$G/ports" '{"ports":[{"port":8080,"name":"web","type":"http","access":"public"}]}')" = 200 ] || fail "its port: $(said)"
}
app_in_docker() {
  sbx "$G" docker volume create data >/dev/null
  sbx "$G" docker run --rm -v data:/d "$ALPINE" sh -c "echo pool-$ID > /d/index.html" >/dev/null 2>&1 || fail "its Docker runs nothing"
  sbx "$G" docker pull -q ghcr.io/csakaszamok/python:3-alpine >/dev/null 2>&1 || fail "its Docker pulls nothing"
  t=$(now); sbx "$G" docker run -d --restart unless-stopped --name web -l p9m.access=public -p 8080:8080 -v data:/www ghcr.io/csakaszamok/python:3-alpine python3 -m http.server 8080 -d /www >/dev/null
}
if [ -n "$DOCKER" ]; then app_in_docker; else app_in_vm; fi
for _ in $(seq 1 300); do says "pool-$ID" && break; sleep 0.1; done
APP=$(since "$t"); over "$APP" 10 && fail "its first app answered after $APP s, or never: $(visit | head -c 200)"
pass "Its first app answers $APP s after its start"
C=$(docker inspect -f '{{.Id}}' "$G")
same() { [ "$(docker inspect -f '{{.Id}}' "$G")" = "$C" ] || fail "$1 made its container anew"; whole "$G" "$ANN"; }
[ "$(with "${TOKEN[$ANN]}" PATCH "/sandboxes/$G" '{"idle_timeout":"3h"}')" = 200 ] || fail "its idle time: $(said)"
same "The changed idle time"
docker compose exec -T p9m-executor docker compose -f "/opt/sandboxes/Pool/$G/docker-compose.yml" up -d > "$work/up" 2>&1 || fail "docker compose up -d of it: $(cat "$work/up")"
same "docker compose up -d"
pass "Its idle time is changed and its project brought up again, in the same container"
[[ "$(with "${TOKEN[$ANN]}" POST "/sandboxes/$G/stop")" == 2* ]] || fail "stop: $(said)"
wait_for 240 "it does not go to sleep" asleep "$G"; whole "$G" "$ANN"
wait_for 180 "a visit does not wake it" says "pool-$ID"; whole "$G" "$ANN"
pass "Asleep, and awake after a visit"
[[ "$(with "${TOKEN[$ANN]}" POST "/sandboxes/$G/deep-sleep")" == 2* ]] || fail "deep sleep: $(said)"
wait_for 240 "it does not go to deep sleep" is "$G" deep_sleep
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$G")" ] || fail "in deep sleep it has containers"
whole "$G" "$ANN"
# The pool's round goes by meanwhile, and touches nothing of it
sleep 65; [ -f "$(dir "$G")/docker-compose.yml" ] || fail "its folder is gone in deep sleep"
wait_for 240 "a visit does not wake it from deep sleep" says "pool-$ID"; whole "$G" "$ANN"
wait_for 60 "no login after deep sleep" login "$work/$ANN" "$G"
pass "In deep sleep, and awake after a visit, with its data and its owner's key"

if [ "$RUNTIME" = qemu ]; then info "No backups of qemu sandboxes yet (tests/backup.sh)"; else
backups() { admin GET "/sandboxes/$G/backups" >/dev/null; jq -r "$1" "$work/body"; }
ended() { [ "$(backups "$1 // \"\"")" != "$2" ] && [ "$(jq -r '.doing // ""' "$work/body")" = '' ] && [ "$(jq '.being_made | length' "$work/body")" = 0 ]; }
# Its backups are its owner's, signed in, and what is made from one belongs to who asks
[ "$(signed_in "$ANN" PUT "/sandboxes/$G/backups" '{"enabled":true,"cron":"0 3 * * *","time_zone":"UTC"}')" = 200 ] || fail "turning its backups on: $(said)"
B4=$(backups '.last.at // ""'); [ "$(signed_in "$ANN" POST "/sandboxes/$G/backups")" = 202 ] || fail "back up now: $(said)"
wait_for 600 "the backup does not end" ended .last.at "$B4"
[ "$(backups .last.result)" = ok ] || fail "the backup: $(said)"
SNAP=$(backups '[.backups[] | select(.safety_until == null)][0].id')
B4=$(backups '.last_restore.at // ""'); [ "$(signed_in "$ANN" POST "/sandboxes/$G/backups/$SNAP/restore" "{\"as_new\":true}")" = 202 ] || fail "restore: $(said)"
wait_for 900 "the restore does not end" ended .last_restore.at "$B4"
[ "$(backups .last_restore.result)" = ok ] || fail "the restore: $(said)"
NEW=$(backups '.last_restore.as // ""'); [[ "$NEW" == p9m-?* ]] && [ "$NEW" != "$G" ] || fail "the restore as a new one does not say its name: $(said)"
[[ "$(admin POST "/sandboxes/$NEW/start")" == 2* ]] || fail "starting $NEW: $(said)"
case "$(dir "$NEW")" in */Pool/*) fail "a restore took a ready sandbox" ;; esac
wait_for 240 "the restored one's app does not answer" says "pool-$ID" "$(raw "$NEW")$APP_HOST"
whole "$NEW" "$ANN"; whole "$G" "$ANN"
pass "Backed up, and restored as a new one of the same owner"
delete "$NEW"
fi
delete "$G"
gone "$G" || fail "something of $G is left: $(dir "$G") $(left_of "$G" | paste -sd ' ')"
pass "Deleted, with nothing of it left"
# The commands themselves, with its names in them
A=$(ls -d "opt/archive/$ANN/$G"-* | tail -1)
awk '/^```/ { if (on && b ~ /\nA=opt\/archive\//) { printf "%s", b; exit } on = !on; b = ""; next } on { b = b $0 "\n" }' docs/archive.md |
  sed "s#^A=.*#A=$A#; s#alice@example\.com#$ANN#g; s#p9m-alice#$G#g" > "$work/by-hand"
grep -q 'up -d' "$work/by-hand" || fail "docs/archive.md has no commands to restore by hand"
t=$(now); bash "$work/by-hand" > "$work/up" 2>&1 </dev/null || { cat "$work/up"; fail "the commands of docs/archive.md"; }
api_up; [ "$(dir "$G")" = "$POOL/$G" ] || fail "it was put into $(dir "$G")"
wait_for 240 "the app of the one put back by hand does not answer" says "pool-$ID"; whole "$G" "$ANN"
wait_for 60 "no login after it was put back by hand" login "$work/$ANN" "$G"
pass "Put back by hand from its archive, as docs/archive.md says, in $(since "$t") s"
delete "$G"; gone "$G" || fail "something of $G is left: $(dir "$G") $(left_of "$G" | paste -sd ' ')"

# ---- The times

info "Times of $ROUNDS creates each: a ready one; one that is none, for its own idle time; and one that finds none, a moment after a hand-out"
for i in $(seq 1 "$ROUNDS"); do
  R=$(listed); f="$work/pool$i" e="$work/empty$i" m="$work/named$i"
  create "${TOKEN[$ANN]}" '{}' "$f"; [ "$(made "$f")" = "$R" ] || fail "got $(made "$f"), not $R"; answers "$f" "$work/$ANN"; sample pool "$f"
  # It takes none of the pool's: what the pool itself costs a create
  R=$(listed 5); create "${TOKEN[$ANN]}" '{"idle_timeout":"7h"}' "$m"; answers "$m" "$work/$ANN"; sample named "$m"
  [ "$(listed)" = "$R" ] && [ ! -d "$POOL/$(made "$m")" ] || fail "a create with its own idle time took $R"
  # Used up first: the one measured finds none, and the refill still waits
  create "${TOKEN[$BOB]}" '{}' "$f.2"; create "${TOKEN[$ANN]}" '{}' "$e"; answers "$e" "$work/$ANN"; sample empty "$e"
  [ ! -d "$POOL/$(made "$e")" ] || fail "$(made "$e") is from the pool, which was empty"
  listed >/dev/null; for x in "$f" "$f.2" "$e" "$m"; do delete "$(made "$x")"; done
done
echo
echo "Seconds from the request, median ($RUNTIME)"
{
  echo '| | the answer | SSH login | its Docker answers |'; echo '|---|---|---|---|'
  for g in plain:"SANDBOX_POOL=0" pool:"a ready one" named:"not from it (own idle time)" empty:"none is ready"; do echo "| ${g#*:} | $(median "$work/${g%%:*}.time") | $(median "$work/${g%%:*}.ssh") | $(median "$work/${g%%:*}.docker") |"; done
} | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
fi

if [ "$POOL_PART" != life ]; then
# ---- 7. Restarts

info "7. Restarts"
R=$(listed); docker compose restart p9m-executor >/dev/null 2>&1; api_up; sleep 10
[ "$(ready)" = "$R" ] && all_run "$R" || fail "after a restart of p9m-executor $(ready || echo nothing) is ready, not $R"
pass "p9m-executor restarted: the same one is ready"
docker compose restart sablier >/dev/null 2>&1; sleep 15
wait_for 90 "$R does not run 90 s after Sablier's restart" all_run "$R"
[ "$(ready)" = "$R" ] || fail "after Sablier's restart $(ready || echo nothing) is ready, not $R"
pass "Sablier restarted: it runs"
# Its status says little: a network the sandboxes are on stays
docker compose down > "$work/down" 2>&1 || true
STILL=$(docker compose ps -aq) && [ -z "$STILL" ] || fail "docker compose down left something: $(cat "$work/down")"
docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d"; }
api_up
# Sablier, which starts too, may stop it once: it is in the executor's list again when it has started
wait_for 90 "$R does not run 90 s after docker compose down and up -d" all_run "$R"; sleep 5
[ "$(ready)" = "$R" ] || fail "after docker compose down and up -d $(ready || echo nothing) is ready, not $R"
f="$work/after"; create "${TOKEN[$ANN]}" '{}' "$f"; [ "$(made "$f")" = "$R" ] || fail "got $(made "$f"), not $R"
answers "$f" "$work/$ANN"; whole "$R" "$ANN"
pass "docker compose down and up -d: the same one is ready, and is given"
delete "$R"

# ---- 8. p9m-executor killed

revive() {
  # Docker may still say the killed one runs
  for _ in $(seq 1 50); do [ "$(docker inspect -f '{{.State.Pid}}' "$(docker compose ps -aq p9m-executor)")" != "$PID" ] && break; sleep 0.1; done
  docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "p9m-executor does not start again"; }
  api_up || fail "the API does not come back"
}
# Its first process, looked up before: docker kill takes longer than a whole hand-out
aim() { PID=$(docker inspect -f '{{.State.Pid}}' "$(docker compose ps -q p9m-executor)") && [ "$PID" -gt 1 ] || fail "p9m-executor does not run"; }
kill_it() { kill -KILL "$PID"; }
# until_says STATE FILE SECONDS: at once when the marker says so
until_says() { local j end=$((SECONDS + $3)); while [ "$SECONDS" -lt "$end" ]; do j=''; { read -r -d '' j < "$2"; } 2>/dev/null || true; case "$j" in *"\"$1\""*) return 0 ;; esac; done; return 1; }
# each_is_one_owners: every sandbox in Pool is nobody's with a marker, or one user's and whole
each_is_one_owners() {
  local d n o
  for d in "$POOL"/*/; do
    [ -d "$d" ] || continue
    n=$(basename "$d"); o=$(owner_in_file "$d")
    [ ! -f "$d/pool.json" ] || { [ "$(state "$n")" != claimed ] || fail "$n still says claimed"; continue; }
    # Removed since the loop looked
    [ -n "$o" ] || [ -d "$d" ] || continue
    [ -n "$o" ] || fail "$n has neither a marker nor an owner"
    [ -s "$d/incarnation" ] && [ -s "$d/registry.hash" ] && [ -s "$d/ssh-key" ] || fail "$n is $o's, but not whole"
    whole "$n" "$o"
  done
}
info "8. p9m-executor killed during $KILLS creates"
GAVE=0 UNANSWERED=0 CLAIMED=0
# Up to the answer, which on a kernel of its own (OWN_KERNEL, services/executor/pool/give.ts) waits until it sees the keys
LATEST=140; case "$RUNTIME" in kata|qemu|gvisor) LATEST=1100 ;; esac
for i in $(seq 1 "$KILLS"); do
  listed 5 >/dev/null; u=$ANN; [ $((i % 2)) = 1 ] || u=$BOB
  W=$(ready); f="$work/kill$i"; aim
  create "${TOKEN[$u]}" '{}' "$f" &
  if [ $((i % 2)) = 1 ]; then when="as it said claimed"; until_says claimed "$POOL/$W/pool.json" 5 || when="too late: it was not seen to say claimed"
  else ms=$((20 + RANDOM % LATEST)); when="after $ms ms"; sleep "$(printf '0.%03d' "$ms")"; fi
  kill_it; SAID=$(state "$W"); wait
  revive; sleep 5
  if [ -f "$POOL/$W/docker-compose.yml" ] && [ ! -f "$POOL/$W/pool.json" ]; then o=given; GAVE=$((GAVE + 1)); [ "$(owner_in_file "$POOL/$W")" = "$u" ] || fail "$W is not $u's"; else o="not given"; fi
  echo "  killed $when: its marker says ${SAID:-nothing, it is gone}, the answer $(cat "$f.code"), $W $o"
  if [ "$(cat "$f.code")" = 201 ]; then n=$(jq -r .name "$f"); [ -n "$(dir "$n")" ] || fail "$n was answered, and is gone"; [ "$n" != "$W" ] || [ "$o" = given ] || fail "$n was answered, but is not given"; else UNANSWERED=$((UNANSWERED + 1)); fi
  [ "$SAID" != claimed ] || CLAIMED=$((CLAIMED + 1))
  [ "$SAID" != claimed ] || [ "$o" = given ] || wait_for 60 "$W, which was claimed, is not gone" gone "$W"
  each_is_one_owners
done
[ "$UNANSWERED" -gt 0 ] || fail "every create was answered before the kill: these say nothing about a hand-out cut short"
[ "$CLAIMED" -gt 0 ] || fail "none was killed while the marker said claimed: these say nothing about a hand-out cut short"
pass "Killed at $KILLS moments ($CLAIMED while claimed, $UNANSWERED creates not answered, $GAVE given): none with two owners' keys, none without a marker and an owner"
info "...right after a hand-out, and in the middle of the refill"
filling() { { grep -l '"filling"' "$POOL"/*/pool.json 2>/dev/null || true; } | xargs -r -n1 dirname | xargs -r -n1 basename; }
refills() { [ -n "$(filling)" ]; }
for i in 1 2 3; do
  W=$(listed 5); f="$work/right$i"; aim; create "${TOKEN[$ANN]}" '{}' "$f"
  # The refill begins some seconds after the create
  [ "$i" = 1 ] || { wait_for 40 "no refill 40 s after a create" refills; sleep $((i * 3 - 5)); }
  kill_it; HALF=$(filling | paste -sd ' ')
  [ "$(made "$f")" = "$W" ] || fail "got $(made "$f"), not $W"
  [ "$i" = 1 ] || [ -n "$HALF" ] || fail "no refill was under way"
  echo "  killed with ${HALF:-none} half made"
  revive; whole "$W" "$ANN"; answers "$f" "$work/$ANN"
  N=$(listed); for h in $HALF; do [ "$h" != "$N" ] || fail "the half made $h is ready"; wait_for 60 "something of the half made $h is left" gone "$h"; done
  each_is_one_owners
done
HIDDEN=$(ls -A "$POOL") || fail "$POOL cannot be read"; ! grep '^\.' <<<"$HIDDEN" || fail "folders that were half made or half removed are left in $POOL"
pass "The given one is whole, the half made one is gone with its volumes and networks, and another is ready"
admin GET /sandboxes >/dev/null; for n in $(jq -r --arg a "$ANN" --arg b "$BOB" --arg w "$W" '.[] | select((.owner == $a or .owner == $b) and .name != $w) | .name' "$work/body"); do delete "$n"; done

# ---- 9. A folder removed by hand, and SANDBOX_POOL=0

info "9. A ready one's folder is removed by hand"
STRAY=$(listed); rm -rf "${POOL:?}/$STRAY"
wait_for 150 "the containers of $STRAY still run" no_containers "$STRAY"
[[ "$(docker volume ls -q --filter "label=com.docker.compose.project=$STRAY")" == *sandbox_root* ]] || fail "its volumes are gone too"
has_containers "$W" && whole "$W" "$ANN" || fail "$W, which was given, is not as it was"
pass "Its containers are removed within two minutes, its volumes stay; the given one is untouched"
info "...and SANDBOX_POOL=0"
R=$(listed); settings "${COMMON[@]}" SANDBOX_POOL=0
none_left() { ! ls "$POOL"/*/pool.json >/dev/null 2>&1 && gone "$R"; }
wait_for 120 "a sandbox of the pool is left" none_left
[ "$(ls -A "$POOL")" = "$W" ] || fail "in Pool are: $(ls -A "$POOL" | paste -sd ' ')"
[ "$(docker ps -a --filter label=p9m.owner=p9m-pool --format '{{.Label "com.docker.compose.project"}}' | sort -u)" = "$W" ] || fail "containers of the pool are left"
whole "$W" "$ANN"; login "$work/$ANN" "$W" || fail "$W: no login"
f="$work/off"; create "${TOKEN[$ANN]}" '{}' "$f"; [ ! -d "$POOL/$(made "$f")" ] || fail "a create still takes from the pool"
pass "Nothing of the pool is left but the given one, which works"
fi

echo; pass "The pool"
