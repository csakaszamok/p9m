#!/usr/bin/env bash
# Integration test: scheduled backups with restic, against a local S3 server. A sandbox is backed up and answers again;
# restored in place and as a new sandbox; visited while it is backed up; Purgatorium killed during a backup and during a
# restore; deleted, its name refused to a create and given back by a restore under its old name; and brought back by restore-backups.mjs after its volumes and its folder
# in opt/sandboxes are gone. No claude_secrets in the repository. A restored sandbox's Docker still pulls and runs images. Where sysbox-vm can
# run, a VM sandbox's whole disk is backed up (without its apt cache) and restored in place.
#
# Usage: bash tests/backup.sh   (from the root of the checkout the stack runs from; about 20-40 minutes)
#
# It turns backups on for the running stack: BACKUP_REPOSITORY and BACKUP_PASSWORD go into .env and the storage's keys
# into backup/storage.env, and p9m is recreated; at the end .env is put back and p9m recreated again. It refuses a stack
# whose backups are set up already. The S3 server (versitygw) runs in a container of its own, on Docker's default bridge,
# where restic's containers reach it; it and its data are removed at the end.
#
# On a stack whose default runtime is qemu (backups of qemu sandboxes are not available yet) it checks only that: a new
# sandbox's backups cannot be turned on, backed up now or restored in place (403, with the text), and stops there.
#
# Env vars (all optional): P9M_API (http://localhost:8081), P9M_TOKEN (abc123), HOST_DOMAIN (lvh.me),
# TRAEFIK_URL (http://localhost)

set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"   # name_of, unnamed
P9M_API="${P9M_API:-http://localhost:8081}"
P9M_TOKEN="${P9M_TOKEN:-abc123}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"
# An S3 server in one small container (Apache-2.0): its posix backend keeps the objects as files
S3_IMAGE='ghcr.io/csakaszamok/versitygw:v1.12.0@sha256:6c597c8e9f7aa4ea25ebc1c414349949d1b385a08eac84705e1ec2a876bb8158'
RESTIC_IMAGE=$(sed -n "s/^export const RESTIC_IMAGE = '\([^']*\)'.*/\1/p" services/backup/restic.ts)

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
# With Purgatorium's log so far: the cleanup makes its container anew, and the log is gone with the old one
fail() {
  echo -e "${RED}FAIL${RESET}: $*"
  echo "Purgatorium's log until then:"
  docker compose logs --no-color --no-log-prefix --timestamps --tail=80 p9m-executor p9m 2>&1 || true
  docker compose logs --no-color --no-log-prefix --timestamps docker-filter 2>/dev/null | grep ' refused ' | tail -20 || true
  local mine; mine=$(sort -u "${TMP:-/nonexistent}/made" 2>/dev/null | paste -sd '|' - || true); mine="(${mine:-none-was-made})"
  echo "The sandboxes' containers:"
  docker ps -a --format '{{.Names}} {{.Status}}' 2>/dev/null | grep -E "^$mine" || true
  for c in $(docker ps -a --format '{{.Names}}' 2>/dev/null | grep -E "^$mine.*-egress$"); do
    echo "=== $c: $(docker inspect --format '{{.State.Status}} health={{if .State.Health}}{{.State.Health.Status}}{{end}}' "$c" 2>&1)"
    docker inspect --format '{{range .State.Health.Log}}{{.Output}}{{end}}' "$c" 2>/dev/null | tail -5 || true
    docker logs --tail=30 "$c" 2>&1 || true
  done
  echo "What Docker did to the sandboxes' containers in the last 10 minutes:"
  timeout 20 docker events --since 10m --until "$(date +%s)" --filter type=container --format '{{.Time}} {{.Action}} {{.Actor.Attributes.name}}' 2>&1 | grep -E " $mine" | grep -vE ' (exec_|health_status|top|attach|resize)' | tail -80 || true
  for c in $(docker ps -a --filter label=p9m.managed=true --format '{{.Names}}' 2>/dev/null | grep -E "^$mine"); do
    echo "=== $c: $(docker inspect --format 'status={{.State.Status}} exit={{.State.ExitCode}} oom={{.State.OOMKilled}} started={{.State.StartedAt}} finished={{.State.FinishedAt}} error={{.State.Error}}' "$c" 2>&1)"
    docker logs --tail=25 "$c" 2>&1 | tail -25 || true
  done
  echo "The docker-filter's lines for the sandboxes:"
  docker compose logs --no-color --no-log-prefix --timestamps docker-filter 2>/dev/null | grep -E "$mine" | tail -20 || true
  echo "The executor's processes:"
  docker compose exec -T p9m-executor sh -c 'ps -ef 2>/dev/null | grep -v " ps " | tail -15' 2>&1 || true
  exit 1
}
info() { echo -e "${YELLOW}----${RESET} $*"; }

command -v jq >/dev/null || fail "jq is needed"
[ -n "$RESTIC_IMAGE" ] || fail "restic's image not found in services/backup/restic.ts"
[ -f .env ] || fail "no .env here: run this from the root of the checkout the stack runs from"
[ -z "$(sed -n 's/^BACKUP_REPOSITORY=//p' .env | tail -1)" ] || fail "this stack has backups set up already: run the test on a test stack"
[ ! -e backup/storage.env ] || fail "backup/storage.env exists: run the test on a test stack"

ID=$(printf '%x' $((RANDOM * RANDOM)) | tail -c 6)
GRANT="bg$ID"
# The server names the sandboxes: the full names and the ones without the prefix, set once a create or restore answered.
# Every one made is also a line in $TMP/made (the cleanup removes those, and nothing else)
SB="" NEW="" SB_RAW="" NEW_RAW=""
S3="p9m-test-s3-$ID"; BUCKET="p9m-test-$ID"
MARKER="backed-up-$RANDOM"; LATER="changed-$RANDOM"; FINAL="final-$RANDOM"
A="Authorization: Bearer $P9M_TOKEN"
TMP=$(mktemp -d)
: > "$TMP/made"
ENV_SAVE="$TMP/env"
cp .env "$ENV_SAVE"
# Secrets: in the environment and files only, never on a command line or in the output
S3_KEY="p9mtest$ID"; S3_SECRET=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
export RESTIC_PASSWORD; RESTIC_PASSWORD=$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')
export RESTIC_REPOSITORY

# ---- Helpers

# call METHOD PATH [BODY]: the status; the answer in $TMP/body
call() { curl -s -m 60 -o "$TMP/body" -w '%{http_code}' -X "$1" -H "$A" -H 'Content-Type: application/json' ${3:+-d "$3"} "$P9M_API$2" || echo 000; }
body() { cat "$TMP/body"; }
# create BODY: makes a sandbox; prints the name the answer has, and notes it for the cleanup
create() {
  local answer name
  answer=$(curl -sf -X POST -H "Content-Type: application/json" -H "$A" -d "$1" "$P9M_API/sandboxes") && name=$(name_of "$answer") || { unnamed "create"; return 1; }
  echo "$name" >> "$TMP/made"
  echo "$name"
}
status() { curl -sf -H "$A" "$P9M_API/sandboxes/$1" | jq -r .status; }
# del NAME: goes on when it fails (the caller looks whether it is gone), but says what the answer was
del() {
  [ -n "${1:-}" ] || return 0
  local code rc=0
  : > "$TMP/deleted"
  code=$(curl -sS -m 600 -o "$TMP/deleted" -w '%{http_code}' -X DELETE -H "$A" "$P9M_API/sandboxes/$1") || rc=$?
  [ "$code" = 200 ] || info "deleting $1: HTTP ${code:-none}, curl exit $rc, $(head -c 500 "$TMP/deleted" 2>/dev/null || true)"
}
start() { curl -sf -m 300 -X POST -H "$A" "$P9M_API/sandboxes/$1/start" >/dev/null; }
bk() { curl -sf -m 30 -H "$A" "$P9M_API/sandboxes/$1/backups"; }
# The sandboxes' folders, the archive and the executor's files: in p9m-executor since 0.24.0
p9m() { docker compose exec -T p9m-executor "$@"; }
fetch() { curl -s -m 10 -H "Host: $1" "$TRAEFIK_URL/" 2>/dev/null || true; }
app() { echo "$1-web-port8080.$HOST_DOMAIN"; }
wait_docker() { for _ in $(seq 1 60); do docker exec "$1" docker info >/dev/null 2>&1 && return; sleep 3; done; fail "$1: its Docker did not start"; }
wait_app() { for _ in $(seq 1 60); do [ "$(fetch "$1")" = "$2" ] && return 0; sleep 3; done; return 1; }
wait_api() { for _ in $(seq 1 100); do curl -sf -m 5 -H "$A" "$P9M_API/sandboxes/summary" >/dev/null 2>&1 && return; sleep 3; done; fail "Purgatorium's API did not come back"; }
# The sandbox's directory in the executor's container (/opt/sandboxes/<owner>/<name>)
dir() { p9m sh -c "ls -d /opt/sandboxes/*/$1 2>/dev/null | head -1"; }
in_dir() { p9m sh -c "cat \"\$(ls -d /opt/sandboxes/*/$1 2>/dev/null | head -1)/$2\" 2>/dev/null" || true; }
# --retry-lock as Purgatorium's own calls: its upkeep (the first one right after the first backup) locks the repository
restic_() { docker run --rm --network bridge -e AWS_ACCESS_KEY_ID -e AWS_SECRET_ACCESS_KEY -e RESTIC_PASSWORD -e RESTIC_REPOSITORY "$RESTIC_IMAGE" --no-cache --retry-lock 5m "$@"; }
restore_backups() { docker compose exec -T p9m-executor node /app/scripts/restore-backups.mjs "$@"; }
recreate_p9m() { docker compose up -d --wait p9m-executor p9m >/dev/null 2>&1 || docker compose up -d --wait p9m-executor p9m; wait_api; }

# wait_for SECONDS what COMMAND...: until COMMAND succeeds
wait_for() { local n=$(($1 / 3)) what=$2; shift 2; for _ in $(seq 1 "$n"); do "$@" && return 0; sleep 3; done; fail "$what"; }

# A backup or restore that was asked for has ended: its time differs from before, and nothing is under way
ended() { local j; j=$(bk "$1") || return 1; [ "$(jq -r "$2 // \"\"" <<<"$j")" != "$3" ] && [ "$(jq -r '.doing // ""' <<<"$j")" = "" ] && [ "$(jq '.being_made | length' <<<"$j")" = 0 ]; }
# back_up NAME: Back up now, waits for it; the result (ok, failed)
back_up() {
  local before; before=$(bk "$1" | jq -r '.last.at // ""')
  [ "$(call POST "/sandboxes/$1/backups")" = 202 ] || fail "Back up now of $1: $(body)"
  wait_for 900 "the backup of $1 did not end" ended "$1" .last.at "$before"
  bk "$1" | jq -r .last.result
}
# restore NAME BODY: a restore through the API, waits for it; its result
restore() {
  local before entry=$3; before=$(bk "$1" | jq -r '.last_restore.at // ""')
  [ "$(call POST "/sandboxes/$1/backups/$entry/restore" "$2")" = 202 ] || fail "restore of $1: $(body)"
  # A restore as new: the answer names the sandbox it makes
  case "$2" in *'"as_new"'*) jq -r .name "$TMP/body" >> "$TMP/made";; esac
  wait_for 1200 "the restore of $1 did not end" ended "$1" .last_restore.at "$before"
  bk "$1" | jq -r .last_restore.result
}
newest() { bk "$1" | jq -r '[.backups[] | select(.safety_until == null)][0].id'; }
hold() { in_dir "$1" hold.json; }
# A visit to the app (RAW: the name without the prefix): the held page, a waking page or the app
seen_held() { fetch "$(app "$1")" | grep -q "being backed up"; }
# The inner Docker pulls an image it does not have (with symlinks in its layers) and runs it
pulls() {
  docker exec "$1" docker rmi -f ghcr.io/csakaszamok/alpine:3.22 >/dev/null 2>&1 || true
  docker exec "$1" sh -c 'docker pull -q ghcr.io/csakaszamok/alpine:3.22 && docker run --rm ghcr.io/csakaszamok/alpine:3.22 true' >/dev/null 2>&1 && pass "$2: its Docker pulls and runs a fresh image" || fail "$2: its Docker cannot pull and run ghcr.io/csakaszamok/alpine:3.22"
}
# Purgatorium is killed, then started again: the executor, which does the backup or restore since 0.24.0, and the web
kill_p9m() { docker kill "$(docker compose ps -q p9m-executor)" "$(docker compose ps -q p9m)" >/dev/null; recreate_p9m; }
# Gone as with a lost server: containers, volumes, networks and its folder, without Purgatorium knowing (it is stopped)
lose() {
  local name=$1 owner_dir
  owner_dir=$(dir "$name" | cut -d/ -f4)
  [ -n "$owner_dir" ] || fail "$name has no folder"
  # As a server that is lost while it runs: not while it is still starting (a backup has just started it again). A Kata
  # sandbox killed while its VM boots is left a zombie that holds its volumes until the shim lets go
  [ "$(status "$name")" != running ] || wait_docker "$name"
  docker compose stop p9m >/dev/null 2>&1
  local left
  for _ in $(seq 1 24); do
    left=$(docker ps -aq --filter "label=com.docker.compose.project=$name")
    [ -z "$left" ] && break
    docker rm -f $left >/dev/null 2>&1 || sleep 5
  done
  [ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$name")" ] || fail "$name's containers could not be removed: $(docker ps -a --filter "label=com.docker.compose.project=$name" --format '{{.Names}} {{.Status}}' | paste -sd ' ')"
  # The executor goes on running, and may just be measuring this sandbox's disk use: that container holds the volumes
  # for a moment. One that keeps them longer is a fault, and is named
  local volumes
  for _ in $(seq 1 30); do
    volumes=$(docker volume ls -q --filter "label=com.docker.compose.project=$name")
    [ -n "$volumes" ] || break
    docker volume rm $volumes >/dev/null 2>&1 && break
    sleep 2
  done
  [ -z "$(docker volume ls -q --filter "label=com.docker.compose.project=$name")" ] || fail "$name's volumes could not be removed, held by: $(for v in $volumes; do docker ps -a --filter "volume=$v" --format '{{.Names}} {{.Image}} {{.Command}} {{.Status}}'; done | sort -u | paste -sd ';' -)"
  docker network rm $(docker network ls -q --filter "label=com.docker.compose.project=$name") >/dev/null 2>&1 || true
  docker run --rm -v "$PWD/opt/sandboxes:/s" ghcr.io/csakaszamok/alpine:3.22 rm -rf "/s/$owner_dir/$name"
  docker compose start p9m >/dev/null 2>&1
  wait_api
  [ -z "$(dir "$name")" ] && [ -z "$(docker volume ls -q --filter "label=com.docker.compose.project=$name")" ] || fail "$name is not gone"
}

# Revokes the token registry_login made (section 5)
token_gone() { curl -s -m 30 -o /dev/null -X DELETE -H @"$TMP/token.h" "$P9M_API/tokens/self" || true; rm -f "$TMP/token.h"; }

cleanup() {
  set +e
  info "Cleanup"
  docker compose up -d --wait p9m-executor p9m >/dev/null 2>&1
  # Section 5 stopped half way: its token and its image, here and in the registry
  [ ! -s "$TMP/token.h" ] || token_gone
  [ -z "${KEPT:-}" ] || docker rmi -f "$KEPT" >/dev/null 2>&1
  [ -z "${KEPT_DIGEST:-}" ] || call DELETE "/sandboxes/$NEW/registry/kept/$KEPT_DIGEST" >/dev/null
  local n
  for n in $(grep -E '^p9m-[a-z0-9]+$' "$TMP/made" 2>/dev/null | sort -u); do
    del "$n"
    p9m sh -c "rm -rf /opt/archive/*/$n-20*" >/dev/null 2>&1
  done
  cp "$ENV_SAVE" .env
  docker run --rm -v "$PWD/backup:/b" ghcr.io/csakaszamok/alpine:3.22 rm -f /b/storage.env >/dev/null 2>&1
  docker compose up -d --wait p9m-executor p9m >/dev/null 2>&1
  docker rm -fv "$S3" >/dev/null 2>&1
  rm -rf "$TMP"
}
trap cleanup EXIT

# ---- The storage, and backups turned on

info "A local S3 server, and backups turned on..."
export ROOT_ACCESS_KEY_ID="$S3_KEY" ROOT_SECRET_ACCESS_KEY="$S3_SECRET" AWS_ACCESS_KEY_ID="$S3_KEY" AWS_SECRET_ACCESS_KEY="$S3_SECRET"
docker run -d --name "$S3" --label p9m.test=backup -e ROOT_ACCESS_KEY_ID -e ROOT_SECRET_ACCESS_KEY -v /data "$S3_IMAGE" --port :9000 posix /data >/dev/null
# restic waits for a bucket that is not there: it must exist (an S3 server's admin makes it); restic makes the repository in it
docker exec "$S3" mkdir "/data/$BUCKET"
S3_IP=$(docker inspect -f '{{with index .NetworkSettings.Networks "bridge"}}{{.IPAddress}}{{end}}' "$S3")
[ -n "$S3_IP" ] || fail "the S3 server has no address on the default bridge"
RESTIC_REPOSITORY="s3:http://$S3_IP:9000/$BUCKET"
wait_for 60 "the S3 server did not answer" sh -c "docker logs '$S3' 2>&1 | grep -q ':9000'"
printf 'AWS_ACCESS_KEY_ID=%s\nAWS_SECRET_ACCESS_KEY=%s\n' "$S3_KEY" "$S3_SECRET" | docker run --rm -i -v "$PWD/backup:/b" ghcr.io/csakaszamok/alpine:3.22 sh -c 'umask 077; cat > /b/storage.env'
printf '\nBACKUP_REPOSITORY=%s\nBACKUP_PASSWORD=%s\n' "$RESTIC_REPOSITORY" "$RESTIC_PASSWORD" >> .env
recreate_p9m
curl -sf -H "$A" "$P9M_API/sandboxes/summary" | jq -e 'has("backups")' >/dev/null && pass "Backups are on (the summary has backups)" || fail "backups are not on"

# ---- A stack whose sandboxes run under qemu: their backups are refused, nothing else is tried

if [ "$(curl -sf -H "$A" "$P9M_API/runtimes" | jq -r '[.[] | select(.default)][0].name')" = qemu ]; then
  QEMU_NO='Backups of qemu sandboxes are not available yet'
  refused() { [ "$1" = 403 ] && [ "$(jq -r .error "$TMP/body")" = "$QEMU_NO" ]; }
  info "qemu is the default runtime: only the refusal is checked..."
  SB=$(create '{"create_inner_stack":false}') || fail "create"
  SB_RAW=${SB#p9m-}
  [ "$(docker inspect -f '{{index .Config.Labels "p9m.runtime"}}' "$SB")" = qemu ] || fail "$SB does not run under qemu"
  refused "$(call PUT "/sandboxes/$SB/backups" '{"enabled":true,"cron":"0 3 * * *","time_zone":"UTC"}')" && pass "Turning its backups on: 403, $QEMU_NO" || fail "turning backups on: $(body)"
  [ -z "$(in_dir "$SB" backup.json)" ] || fail "turning them on was refused, but it has a backup.json"
  # As if it had backups from before (a state with one backup in it), so that Back up now and the restore reach the check
  # An id of the form restic gives (64 hex digits): the executor refuses any other before it looks at the sandbox
  SNAP=$(printf "0123456789abcdef%.0s" 1 2 3 4)
  STATE="{\"backupId\":\"qemu-$ID\",\"enabled\":true,\"enabledAt\":\"2026-12-01T00:00:00.000Z\",\"schedule\":{\"cron\":\"0 3 * * *\",\"timeZone\":\"UTC\"},\"backups\":[{\"id\":\"$SNAP\",\"at\":\"2026-12-01T03:00:00.000Z\",\"stoppedMs\":1000}]}"
  echo "$STATE" | p9m sh -c "umask 077; cat > \"\$(ls -d /opt/sandboxes/*/$SB | head -1)/backup.json\""
  refused "$(call POST "/sandboxes/$SB/backups")" && pass "Back up now: 403, $QEMU_NO" || fail "Back up now: $(body)"
  refused "$(call POST "/sandboxes/$SB/backups/$SNAP/restore" "{\"in_place\":true,\"confirm\":\"$SB_RAW\"}")" && pass "Restore in place: 403, $QEMU_NO" || fail "restore in place: $(body)"
  bk "$SB" | jq -e '.can.enable == false and .can.back_up_now == false and .can.restore_in_place == false' >/dev/null && pass "...and its backups say it may do none of them" || fail "can: $(bk "$SB" | jq -c .can)"
  echo
  pass "The backups of a qemu sandbox are refused"
  exit 0
fi

info "A sandbox with an app, a volume, an image built in layers, teleported secrets and an SSH key..."
ssh-keygen -q -t ed25519 -N '' -C "backup-test" -f "$TMP/key"
SB=$(create "{\"create_inner_stack\":false,\"ssh_keys\":[$(jq -Rs 'rtrimstr("\n")' "$TMP/key.pub")]}") || fail "create"
SB_RAW=${SB#p9m-}
wait_docker "$SB"
docker exec "$SB" docker volume create appdata >/dev/null
docker exec "$SB" docker run --rm -v appdata:/d ghcr.io/csakaszamok/alpine:3.22 sh -c "echo $MARKER > /d/index.html" >/dev/null 2>&1
printf 'FROM alpine\nRUN mkdir /o && touch /o/old\nRUN rm -rf /o && mkdir /o && touch /o/new\n' | docker exec -i "$SB" docker build --progress plain -t layered - >"$TMP/build" 2>&1 || { cat "$TMP/build"; fail "build"; }
docker exec "$SB" docker run -d --restart unless-stopped --name web -l p9m.access=public -p 8080:8080 -v appdata:/www ghcr.io/csakaszamok/python:3-alpine python3 -m http.server 8080 -d /www >/dev/null 2>&1
docker exec "$SB" docker volume create claude_secrets >/dev/null
docker exec "$SB" docker run --rm -v claude_secrets:/d ghcr.io/csakaszamok/alpine:3.22 sh -c 'echo secret > /d/key' >/dev/null 2>&1
docker exec "$SB" sh -c "echo $MARKER > /root/marker"
[ "$(call PUT "/sandboxes/$SB/app-names" "{\"names\":[\"$GRANT\"]}")" = 200 ] || fail "app name: $(body)"
wait_app "$(app "$SB_RAW")" "$MARKER" || fail "the app never answered"
# Its outgoing rules: an owner's entry and an admin's, private addresses open (written with Purgatorium's own code)
docker compose exec -T p9m-executor node_modules/.bin/tsx -e "(async () => {
  const s = await import('./services/executor/egressFiles'), at = new Date().toISOString()
  s.writeState('$SB', { mode: 'monitor', privateOpen: true, baseList: false, gateway: true, entries: [
    { host: 'example.org', by: 'tests/backup.sh', role: 'user', at }, { host: '10.0.0.5', port: 5432, by: 'admin', role: 'admin', at }] })
})().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1) })" || fail "its outgoing rules"
RULES_BEFORE=$(in_dir "$SB" egress.json | jq -S -c .)
pass "Sandbox ready"

# ---- 1. A backup of a running sandbox

info "1. Backing up the running sandbox..."
[ "$(call PUT "/sandboxes/$SB/backups" '{"enabled":true,"cron":"0 3 * * *","time_zone":"UTC"}')" = 200 ] || fail "turning backups on: $(body)"
body | jq -e '.enabled == true and .schedule.cron == "0 3 * * *"' >/dev/null && pass "Backups turned on (PUT)" || fail "after PUT: $(body)"
RESULT=$(back_up "$SB"); [ "$RESULT" = ok ] || fail "the backup: $RESULT: $(bk "$SB" | jq -c .last)"
FIRST=$(newest "$SB")
pass "Backed up: $(bk "$SB" | jq -r .last.text)"
[ "$(status "$SB")" = running ] && wait_app "$(app "$SB_RAW")" "$MARKER" && pass "It runs again, and its app answers" || fail "after the backup: $(status "$SB")"
restic_ ls --json "$FIRST" > "$TMP/ls" || fail "restic ls"
grep -q '"path":"/data/docker_data/volumes/appdata/_data/index.html"' "$TMP/ls" && pass "The repository has the app's volume" || fail "no appdata in the backup"
grep -q '"path":"/data/_config/backup-manifest.json"' "$TMP/ls" && pass "...and the sandbox's folder, with its manifest" || fail "no manifest in the backup"
# Until 0.26 the folder was mounted by its path. What restic goes by to leave an unchanged file unread has to be the same
STACK=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$(docker compose ps -q p9m-executor)")
BOXES=$(docker volume inspect -f '{{.Options.device}}' "${STACK}_sandboxes"); OWN=$(dir "$SB"); OWN=${OWN#/opt/sandboxes/}
seen() { docker run --rm --mount "$1" ghcr.io/csakaszamok/alpine:3.22 sh -c 'cd /c && find . -type f ! -name "hold.json" ! -name "lock.json" ! -name "backup*.json" ! -path "./system/*" -exec stat -c "%n %i %s %Y %Z" {} + | sort'; }
BY_PATH=$(seen "type=bind,src=$BOXES/$OWN,dst=/c,readonly"); BY_SUBPATH=$(seen "type=volume,src=${STACK}_sandboxes,dst=/c,readonly,volume-nocopy,volume-subpath=$OWN")
[ -n "$BY_PATH" ] && [ "$BY_PATH" = "$BY_SUBPATH" ] && pass "...whose files have the inode, size and times they had by their path: an upgrade reads none anew" \
  || fail "files differ by path and by subpath: $(diff <(echo "$BY_PATH") <(echo "$BY_SUBPATH") | head -5)"
# Paths only: the snapshot's own record lists what was excluded
! grep -q '"path":"[^"]*claude_secrets' "$TMP/ls" && grep -q '"excludes":\[[^]]*/data/docker_data/volumes/claude_secrets' "$TMP/ls" && pass "No claude_secrets in the repository" || fail "claude_secrets is in the backup, or not excluded: $(grep -o '"path":"[^"]*claude_secrets[^"]*"' "$TMP/ls" | head -5 | paste -sd ' ')"
! grep -q '"path":"/data/_config/ssh-host-keys/' "$TMP/ls" && ! grep -q '"path":"/data/_config/hold.json"' "$TMP/ls" && pass "...nor its SSH host keys or hold" || fail "host keys or hold in the backup"
[ "$(restic_ snapshots --json --host "$(in_dir "$SB" backup.json | jq -r .backupId)" | jq '[.[] | select(.tags | index("p9m:backup"))] | length')" -ge 1 ] && pass "Tagged with its backup id, not its name" || fail "no p9m:backup snapshot under its backup id: backup.json $(in_dir "$SB" backup.json | jq -c '{backupId}'), snapshots $(restic_ snapshots --json | jq -c '[.[] | {hostname, tags}]')"

# ---- 2. Restored in place, and as a new sandbox

info "2. Changing the data, then restoring in place..."
docker exec "$SB" docker run --rm -v appdata:/d ghcr.io/csakaszamok/alpine:3.22 sh -c "echo $LATER > /d/index.html" >/dev/null 2>&1
docker exec "$SB" sh -c "echo $LATER > /root/marker"
docker exec "$SB" docker run --rm -v claude_secrets:/d ghcr.io/csakaszamok/alpine:3.22 sh -c 'echo secret-now > /d/key' >/dev/null 2>&1
wait_app "$(app "$SB_RAW")" "$LATER" || fail "the change did not show"
[ "$(call POST "/sandboxes/$SB/backups/$FIRST/restore" '{"in_place":true,"confirm":"wrong"}')" = 400 ] && pass "A wrong name typed is refused" || fail "confirm: $(body)"
RESULT=$(restore "$SB" "{\"in_place\":true,\"confirm\":\"$SB_RAW\"}" "$FIRST"); [ "$RESULT" = ok ] || fail "restore in place: $(bk "$SB" | jq -c .last_restore)"
pass "Restored in place: $(bk "$SB" | jq -r .last_restore.text)"
[ "$(status "$SB")" = running ] || start "$SB"
wait_docker "$SB"
wait_app "$(app "$SB_RAW")" "$MARKER" && pass "The app's old data is back" || fail "the app says: $(fetch "$(app "$SB_RAW")" | head -c 200)"
[ "$(docker exec "$SB" cat /root/marker)" = "$MARKER" ] && pass "...and the sandbox's own files" || fail "/root/marker"
[ "$(docker exec "$SB" docker run --rm -v claude_secrets:/d ghcr.io/csakaszamok/alpine:3.22 cat /d/key 2>/dev/null)" = secret-now ] && pass "The teleported secrets are as they were just before (neither emptied nor loaded)" || fail "claude_secrets after the restore"
[ "$(docker exec "$SB" docker run --rm layered ls /o)" = new ] && pass "A file deleted in an image layer stays deleted" || fail "layered /o"
bk "$SB" | jq -e '[.backups[] | select(.safety_until != null)] | length >= 1' >/dev/null && pass "What it held before is kept as a backup, for seven days" || fail "no safety backup listed"
pulls "$SB" "Restored in place"
[ "$(in_dir "$SB" egress.json | jq -S -c .)" = "$RULES_BEFORE" ] && pass "Its outgoing rules are as they were" || fail "egress.json after the restore in place: $(in_dir "$SB" egress.json)"

info "2. Restoring as a new sandbox..."
[ "$(call POST "/sandboxes/$SB/backups/$FIRST/restore" "{\"as_new\":true,\"as\":\"given$ID\"}")" = 400 ] && grep -q "no name can be given" "$TMP/body" \
  && [ "$(call GET "/sandboxes/p9m-given$ID")" = 404 ] \
  && pass "A restore as new with a name is refused (400), and nothing is made" || fail "restore as new with a name: $(body)"
RESULT=$(restore "$SB" '{"as_new":true}' "$FIRST"); [ "$RESULT" = ok ] || fail "restore as new: $(bk "$SB" | jq -c .last_restore)"
NEW=$(bk "$SB" | jq -r .last_restore.as)
[[ "$NEW" =~ ^p9m-[a-z0-9]+$ ]] && [ "$NEW" != "$SB" ] && pass "Restored as $NEW" || fail "no new sandbox named in $(bk "$SB" | jq -c .last_restore)"
NEW_RAW=${NEW#p9m-}
[ "$(status "$NEW")" != running ] && pass "The new sandbox is left stopped" || fail "the new one runs"
RULES=$(in_dir "$NEW" egress.json | jq -c '{mode, privateOpen, baseList, gateway, hosts: [.entries[].host]}')
[ "$RULES" = '{"mode":"monitor","privateOpen":null,"baseList":false,"gateway":true,"hosts":["example.org"]}' ] \
  && pass "Its outgoing rules came without the admin's entry and private open" || fail "the new one's egress.json: $RULES"
start "$NEW"; wait_docker "$NEW"
wait_app "$(app "$NEW_RAW")" "$MARKER" && pass "It has the data too, at its own address" || fail "the new one's app: $(fetch "$(app "$NEW_RAW")" | head -c 200)"
[ "$(docker exec "$NEW" cat /root/marker)" = "$MARKER" ] && pass "...and the sandbox's own files" || fail "/root/marker in the new one"
docker exec "$NEW" sh -c 'test ! -e /var/lib/docker/volumes/claude_secrets/_data/key' && pass "No teleported secrets came with it" || fail "claude_secrets in the new one"
docker exec "$NEW" cat /etc/instance/name | grep -qx "$NEW_RAW" && pass "It has its own identity" || fail "instance name: $(docker exec "$NEW" cat /etc/instance/name)"
pulls "$NEW" "Restored as a new sandbox"

# ---- 3. A visit during a backup

info "3. A visit while it is backed up (asleep: the backup does not start it)..."
curl -sf -X POST -H "$A" "$P9M_API/sandboxes/$SB/stop" >/dev/null || fail "stop"
wait_for 120 "it did not go to sleep" sh -c "[ \"\$(curl -sf -H '$A' '$P9M_API/sandboxes/$SB' | jq -r .status)\" != running ]"
SEEN=""
for attempt in 1 2 3; do
  BEFORE=$(bk "$SB" | jq -r '.last.at // ""')
  [ "$(call POST "/sandboxes/$SB/backups")" = 202 ] || fail "Back up now: $(body)"
  for _ in $(seq 1 600); do
    if [ -n "$(hold "$SB")" ]; then
      seen_held "$SB_RAW" && { SEEN=yes; break; }
    fi
    ended "$SB" .last.at "$BEFORE" && break
    sleep 0.2
  done
  [ -n "$SEEN" ] && break
  wait_for 600 "the backup did not end" ended "$SB" .last.at "$BEFORE"
done
[ -n "$SEEN" ] && pass "A visit during the backup gets the waiting page (being backed up)" || fail "the waiting page was never seen during a backup"
wait_for 600 "the backup did not end" ended "$SB" .last.at "$BEFORE"
[ "$(bk "$SB" | jq -r .last.result)" = ok ] && pass "The backup went through" || fail "the backup: $(bk "$SB" | jq -c .last)"
wait_app "$(app "$SB_RAW")" "$MARKER" && pass "Afterwards the visited sandbox was woken, and its app answers" || fail "the app after the backup: $(fetch "$(app "$SB_RAW")" | head -c 200)"

# ---- 4. Purgatorium killed during a backup, and during a restore

info "4. Killing Purgatorium during a backup..."
HIT=""
for attempt in 1 2 3; do
  [ "$(status "$SB")" = running ] || { start "$SB"; wait_docker "$SB"; }
  BEFORE=$(bk "$SB" | jq -r '.last.at // ""')
  [ "$(call POST "/sandboxes/$SB/backups")" = 202 ] || fail "Back up now: $(body)"
  for _ in $(seq 1 1500); do
    [ "$(hold "$SB" | jq -r '.reason // ""' 2>/dev/null)" = backup ] && { kill_p9m; HIT=yes; break; }
    ended "$SB" .last.at "$BEFORE" && break
    sleep 0.2
  done
  [ -n "$HIT" ] && break
done
[ -n "$HIT" ] || fail "never caught it held for a backup"
# The executor (0.24.0) finds the backup under way, once the web told it the firewall's status
found=''
for _ in $(seq 1 60); do docker compose logs p9m-executor 2>/dev/null | grep "$SB: Purgatorium was stopped during its backup" >/dev/null && { found=yes; break; }; sleep 2; done
[ -n "$found" ] && pass "Killed while it was held for a backup" || fail "the restarted Purgatorium found no backup under way"
wait_for 300 "it did not run again after the restart" sh -c "[ \"\$(curl -sf -H '$A' '$P9M_API/sandboxes/$SB' | jq -r .status)\" = running ]"
wait_app "$(app "$SB_RAW")" "$MARKER" && pass "After the restart the sandbox runs, and its app answers" || fail "the app after the restart"
[ -z "$(hold "$SB")" ] && pass "Its hold is gone" || fail "hold.json is left: $(hold "$SB")"
wait_for 120 "a restic container is left" sh -c '[ -z "$(docker ps -aq --filter label=p9m.helper=restic)" ]'
pass "No restic container is left"

info "4. Killing Purgatorium during a restore in place..."
HIT=""
for attempt in 1 2; do
  BEFORE=$(bk "$SB" | jq -r '.last_restore.at // ""')
  [ "$(call POST "/sandboxes/$SB/backups/$(newest "$SB")/restore" "{\"in_place\":true,\"confirm\":\"$SB_RAW\"}")" = 202 ] || fail "restore: $(body)"
  for _ in $(seq 1 3000); do
    [ "$(hold "$SB" | jq -r '.reason // ""' 2>/dev/null)" = restore ] && { kill_p9m; HIT=yes; break; }
    ended "$SB" .last_restore.at "$BEFORE" && break
    sleep 0.2
  done
  [ -n "$HIT" ] && break
done
[ -n "$HIT" ] || fail "never caught it held for a restore"
hold "$SB" | jq -e '.reason == "restore" and (.failed | length > 0)' >/dev/null && pass "After the restart it is held, as a failed restore" || fail "hold after the restart: $(hold "$SB")"
bk "$SB" | jq -e '.restore_failed == true and .can.restore_in_place == true' >/dev/null && pass "The API says so, and offers a restore in place" || fail "after the restart: $(bk "$SB" | jq -c '{restore_failed, can, warnings}')"
CODE=$(curl -s -m 10 -o "$TMP/visit" -w '%{http_code}' -H "Host: $(app "$SB_RAW")" "$TRAEFIK_URL/")
[ "$CODE" = 409 ] && grep -q "restore did not finish" "$TMP/visit" && pass "A visit does not start it (409)" || fail "a visit got $CODE"
sleep 10
[ "$(status "$SB")" != running ] && pass "It stays stopped" || fail "it runs after a failed restore"
RESULT=$(restore "$SB" "{\"in_place\":true,\"confirm\":\"$SB_RAW\"}" "$(newest "$SB")"); [ "$RESULT" = ok ] || fail "restoring again: $(bk "$SB" | jq -c .last_restore)"
[ "$(status "$SB")" = running ] || start "$SB"
wait_docker "$SB"
wait_app "$(app "$SB_RAW")" "$MARKER" && pass "Restored again, and its app answers" || fail "the app after restoring again"

# ---- 5. A deleted sandbox's name: no create gets it; a restore under its old name does

info "5. Deleting a sandbox with backups, then asking for its name..."
[ "$(call PUT "/sandboxes/$NEW/backups" '{"enabled":true,"cron":"0 4 * * *","time_zone":"Europe/Budapest"}')" = 200 ] || fail "turning on: $(body)"
RESULT=$(back_up "$NEW"); [ "$RESULT" = ok ] || fail "backup of $NEW: $(bk "$NEW" | jq -c .last)"
NEW_ID=$(in_dir "$NEW" backup.json | jq -r .backupId)
NEW_SNAP=$(newest "$NEW")
# The restore under its old name needs the page's sign-in
ADMIN_PW=${P9M_PASSWORD:-$(sed -n 's/^ADMIN_PASSWORD=//p' .env | tail -1)}
OLD_WAY=; if grep -q '^ADMIN_LOGIN=on' .env && [ -n "$ADMIN_PW" ]; then OLD_WAY=1; fi
# Its images stay the owner's: one is pushed now, by the host's Docker, and looked for under the name after the restore
REG="registry.$HOST_DOMAIN" KEPT=
# registry_login SANDBOX: the host's docker signs in with a token for that sandbox
registry_login() {
  [ "$(call POST /tokens "{\"name\":\"backup-$ID-$RANDOM\",\"expires_in\":\"30d\",\"sandbox\":\"$1\"}")" = 201 ] || fail "a token for $1"
  body | jq -r '"Authorization: Bearer " + .token' > "$TMP/token.h"
  body | jq -r .token | DOCKER_CONFIG="$TMP/docker" timeout 60 docker login --username p9m --password-stdin "$REG" > "$TMP/login" 2>&1 || fail "docker login: $(tail -3 "$TMP/login")"
}
if [ -n "$OLD_WAY" ]; then
  KEPT="$REG/$NEW_RAW/kept:1"
  mkdir "$TMP/layer"; echo "$MARKER" > "$TMP/layer/marker"
  tar -C "$TMP/layer" -cf - . | docker import - "$KEPT" >/dev/null || fail "docker import"
  registry_login "$NEW"
  DOCKER_CONFIG="$TMP/docker" timeout 120 docker push "$KEPT" > "$TMP/push" 2>&1 || fail "docker push: $(tail -3 "$TMP/push")"
  KEPT_DIGEST=$(sed -n 's/.*digest: \(sha256:[0-9a-f]\{64\}\).*/\1/p' "$TMP/push" | tail -1)
  [ -n "$KEPT_DIGEST" ] || fail "docker push names no digest: $(tail -3 "$TMP/push")"
  docker rmi -f "$KEPT" >/dev/null || fail "$KEPT is still on this host"
  token_gone
fi
del "$NEW"
[ -z "$(dir "$NEW")" ] || fail "$NEW was not deleted"
curl -sf -H "$A" "$P9M_API/sandboxes/summary" | jq -e --arg n "$NEW" '.backups.deleted | any(.name == $n and .backups >= 1)' >/dev/null && pass "Deleted: its backups are kept, listed as a deleted sandbox's" || fail "summary: $(curl -sf -H "$A" "$P9M_API/sandboxes/summary" | jq -c .backups)"
[ "$(call POST /sandboxes "{\"name\":\"$NEW_RAW\",\"create_inner_stack\":false}")" = 400 ] && grep -q "name is not taken" "$TMP/body" && [ "$(call GET "/sandboxes/$NEW")" = 404 ] \
  && pass "A create with its name is refused (400), and nothing is made" || { jq -r '.name // empty' "$TMP/body" >> "$TMP/made"; fail "create with the deleted one's name: $(body)"; }
# Its own name back only by the box "Under its old name" on the /backups page, which is the owner's browser's alone
if [ -n "$OLD_WAY" ]; then
  COOKIE=$(curl -s -m 30 -D - -o /dev/null -H "Origin: $P9M_API" --data-urlencode "username=admin" --data-urlencode "password=$ADMIN_PW" "$P9M_API/login" \
    | tr -d '\r' | sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*p9m_session=[^;]*\).*/\1/p' | head -1)
  [ -n "$COOKIE" ] || fail "no session from POST /login"
  CODE=$(curl -s -m 60 -D "$TMP/posted" -o /dev/null -w '%{http_code}' -b "$COOKIE" -H "Origin: $P9M_API" --data-urlencode "deleted=$NEW_ID" --data-urlencode "entry=$NEW_SNAP" \
    --data-urlencode "do=restore" --data-urlencode "how=new" --data-urlencode "old=1" --data-urlencode "name=" "$P9M_API/backups")
  [ "$CODE" = 303 ] || fail "POST /backups answered $CODE"
  echo "$NEW" >> "$TMP/made"
  # 303 also when it refuses: what it did is the note on the page it sends to
  NOTE=$(tr -d '\r' < "$TMP/posted" | sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*\).*/\1/p' | paste -sd ';' -)
  curl -s -m 60 -o "$TMP/page" -b "$COOKIE; $NOTE" "$P9M_API/backups" || fail "GET /backups"
  grep -q "will be made from the backup" "$TMP/page" || fail "POST /backups did not take it: $(grep -o '<p class="bk-note[^>]*>[^<]*' "$TMP/page" | head -3)"
  back_under() { [ "$(call GET "/sandboxes/$NEW")" = 200 ] && [ -z "$(hold "$NEW")" ] && [ "$(status "$NEW")" != running ] && [ "$(bk "$NEW" | jq -r '.doing // ""')" = "" ]; }
  wait_for 1200 "no sandbox came back under the old name $NEW_RAW" back_under
  pass "Restored under its old name: $NEW_RAW is there again, left stopped"
  bk "$NEW" | jq -e '.enabled == false and (.backups | length) == 0 and .schedule == null' >/dev/null && pass "The new sandbox with that name sees none of the old one's backups" || fail "the new one sees: $(bk "$NEW" | jq -c .)"
  start "$NEW"; wait_docker "$NEW"
  [ "$(docker exec "$NEW" cat /root/marker)" = "$MARKER" ] && pass "...and it has the old one's files" || fail "/root/marker under the old name"
  if [ -n "$KEPT" ]; then
    [ "$(call GET "/sandboxes/$NEW/registry")" = 200 ] && body | jq -e --arg r "$NEW_RAW/kept" --arg d "$KEPT_DIGEST" 'any(.repos[] | select(.repo == $r) | .versions[]; .digest == $d)' >/dev/null \
      || fail "the image pushed before the delete is not listed: $(body)"
    registry_login "$NEW"
    DOCKER_CONFIG="$TMP/docker" timeout 120 docker pull "$KEPT" > "$TMP/push" 2>&1 || fail "docker pull: $(tail -3 "$TMP/push")"
    pass "Its owner finds the images again under the name: listed, and pulled"
    docker rmi -f "$KEPT" >/dev/null 2>&1 || true
    [ "$(call DELETE "/sandboxes/$NEW/registry/kept/$KEPT_DIGEST")" = 200 ] || fail "deleting the image again: $(body)"
    KEPT_DIGEST=
    token_gone
  fi
  del "$NEW"
  [ -z "$(dir "$NEW")" ] || fail "$NEW was not deleted"
else
  info "NOT CHECKED: a restore under the old name, and its images there, need ADMIN_LOGIN=on and ADMIN_PASSWORD in .env (the page's sign-in)"
fi

# ---- 6. A lost server: restore-backups.mjs

info "6. The sandbox's volumes and folder gone: restore-backups..."
docker exec "$SB" docker run --rm -v appdata:/d ghcr.io/csakaszamok/alpine:3.22 sh -c "echo $FINAL > /d/index.html" >/dev/null 2>&1
docker exec "$SB" sh -c "echo $FINAL > /root/marker"
RESULT=$(back_up "$SB"); [ "$RESULT" = ok ] || fail "the last backup: $(bk "$SB" | jq -c .last)"
SB_STATE=$(in_dir "$SB" backup.json)
SB_ID=$(jq -r .backupId <<<"$SB_STATE")
CERTS=$(p9m sh -c "cd \"\$(ls -d /opt/sandboxes/*/$SB)\" && find certs -type f | sort | xargs cat | sha256sum")
KEYS=$(in_dir "$SB" ssh-extra-keys)
lose "$SB"
pass "Gone: its containers, volumes and folder (Purgatorium was stopped meanwhile)"
OUT=$(restore_backups list 2>&1) || fail "list: $OUT"
echo "$OUT" | grep -E "^$SB +admin +[0-9T:.-]+Z +$SB_ID *$" >/dev/null && pass "list: $SB, its owner, newest backup and backup id, nothing here (run under tsx by node)" || fail "list said: $OUT"
echo "$OUT" | grep -E "^$NEW " | grep -q "$NEW_ID" && pass "list also shows the deleted sandbox's backups" || fail "list without the deleted one: $OUT"
set +e; OUT=$(restore_backups restore 2>&1); CODE=$?; set -e
[ "$CODE" = 2 ] && pass "A wrong command line: exit 2" || fail "got $CODE: $OUT"

info "6. A restore killed half way..."
set +e
OUT=$(docker compose exec -T p9m-executor sh -c "node /app/scripts/restore-backups.mjs restore $SB_RAW > /tmp/rb.out 2>&1 & p=\$!
  for i in \$(seq 1 1500); do [ -f /opt/sandboxes/admin/$SB/hold.json ] && break; sleep 0.2; done
  sleep 1; kill -TERM \$p; wait \$p; echo exit=\$?; cat /tmp/rb.out" 2>&1)
set -e
echo "$OUT" | grep -q '^exit=1$' && echo "$OUT" | grep -q "is there, held" && pass "Stopped with SIGTERM: exit 1, and it says the sandbox is left held" || fail "killed restore-backups said: $OUT"
hold "$SB" | jq -e '.reason == "restore" and (.failed | length > 0)' >/dev/null && pass "The sandbox is held, as failed" || fail "hold: $(hold "$SB")"
del "$SB"
[ -z "$(dir "$SB")" ] && pass "...and can be deleted" || fail "$SB was not deleted"
p9m sh -c "cat /app/data/executor/backups-deleted.json 2>/dev/null || echo []" | jq -e --arg id "$SB_ID" 'all(.backupId != $id)' >/dev/null && pass "Deleting one brought back from another server's backups records no deletion (they are not this server's to forget)" || fail "a deletion was recorded"

info "6. restore-backups restore, without --old-server-is-gone..."
OUT=$(restore_backups restore "$SB_RAW" 2>&1) || fail "restore: $OUT"
echo "$OUT" | grep -q "^$SB: Restored from its backup of .*, and left stopped" && pass "Restored: exit 0, left stopped" || fail "restore said: $OUT"
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$SB")" ] && pass "It has no containers" || fail "it has containers"
STATE=$(in_dir "$SB" backup.json)
jq -e --arg id "$SB_ID" '.backupId == $id and .enabled == false and .foreign.enabled == true and .schedule.cron == "0 3 * * *"' <<<"$STATE" >/dev/null && pass "backup.json: its backup id and schedule, off, marked as another server's" || fail "backup.json: $STATE"
[ "$(jq '.backups | length' <<<"$STATE")" -ge "$(jq '.backups | length' <<<"$SB_STATE")" ] && pass "It lists every backup the repository has" || fail "backups: $(jq -c .backups <<<"$STATE")"
[ "$(in_dir "$SB" ssh-extra-keys)" = "$KEYS" ] && [ -n "$KEYS" ] && pass "The SSH key it was made with came back" || fail "ssh-extra-keys"
in_dir "$SB" app-names.json | jq -e --arg g "$GRANT" '.names | index($g)' >/dev/null && pass "Its app name came back" || fail "app-names.json: $(in_dir "$SB" app-names.json)"
[ "$(in_dir "$SB" egress.json | jq -S -c .)" = "$RULES_BEFORE" ] && pass "Its outgoing rules came back as they were, the admin's entry too" || fail "egress.json after restore-backups: $(in_dir "$SB" egress.json)"
[ "$(p9m sh -c "cd \"\$(ls -d /opt/sandboxes/*/$SB)\" && find certs -type f | sort | xargs cat | sha256sum")" != "$CERTS" ] && pass "Its certificates are new" || fail "the same certificates"
COUNT=$(restic_ snapshots --json --host "$SB_ID" | jq length)
[ "$(call PUT "/sandboxes/$SB/backups" '{"enabled":true,"cron":"0 3 * * *","time_zone":"UTC"}')" = 403 ] && pass "Turning its backups on is refused (403)" || fail "PUT got: $(body)"
[ "$(call POST "/sandboxes/$SB/backups")" = 403 ] && pass "...and Back up now" || fail "POST got: $(body)"
bk "$SB" | jq -e '.notes | any(test("old server"))' >/dev/null && pass "The API says why" || fail "notes: $(bk "$SB" | jq -c .notes)"
start "$SB"; wait_docker "$SB"
wait_app "$(app "$SB_RAW")" "$FINAL" && pass "Started: its app answers with its last data" || fail "the app: $(fetch "$(app "$SB_RAW")" | head -c 200)"
[ "$(docker exec "$SB" cat /root/marker)" = "$FINAL" ] && pass "...and the sandbox's own files" || fail "/root/marker"
[ "$(docker exec "$SB" docker run --rm layered ls /o)" = new ] && pass "A file deleted in an image layer stays deleted" || fail "layered /o"
docker exec "$SB" sh -c 'test ! -e /var/lib/docker/volumes/claude_secrets/_data/key' && pass "No teleported secrets came back" || fail "claude_secrets"
pulls "$SB" "Brought back by restore-backups"
# A scheduler round (every minute) has passed since the restore
sleep 30
[ "$(restic_ snapshots --json --host "$SB_ID" | jq length)" = "$COUNT" ] && pass "This server wrote nothing to the repository for it meanwhile" || fail "snapshots of $SB_ID changed"
set +e; OUT=$(restore_backups restore "$SB_RAW" 2>&1); CODE=$?; set -e
[ "$CODE" = 1 ] && echo "$OUT" | grep -q "exists here" && pass "Again: exit 1, it exists here" || fail "got $CODE: $OUT"

info "6. old-server-is-gone..."
OUT=$(restore_backups old-server-is-gone "$SB_RAW" 2>&1) || fail "old-server-is-gone: $OUT"
echo "$OUT" | grep -q "Its backups are on, as on the old server" && pass "old-server-is-gone: its backups are on, as at its last backup" || fail "said: $OUT"
in_dir "$SB" backup.json | jq -e 'has("foreign") | not' >/dev/null && bk "$SB" | jq -e '.enabled == true' >/dev/null || fail "still marked: $(in_dir "$SB" backup.json)"
RESULT=$(back_up "$SB"); [ "$RESULT" = ok ] && pass "A backup on the new server goes through" || fail "backup after old-server-is-gone: $(bk "$SB" | jq -c .last)"

info "6. restore --all --old-server-is-gone (a deleted sandbox comes back too)..."
del "$NEW"
lose "$SB"
OUT=$(restore_backups restore --all --old-server-is-gone 2>&1) || fail "restore --all: $OUT"
echo "$OUT" | grep -q "^2 restored, 0 not\.$" && pass "--all restored both: the lost one and the one deleted earlier" || fail "restore --all said: $OUT"
for n in "$SB" "$NEW"; do
  in_dir "$n" backup.json | jq -e '.enabled == true and (has("foreign") | not)' >/dev/null && pass "$n: its backups are on, unmarked" || fail "$n backup.json: $(in_dir "$n" backup.json)"
done
[ "$(in_dir "$NEW" backup.json | jq -r .backupId)" = "$NEW_ID" ] && pass "The deleted one came back with its own backup id" || fail "$NEW's id"
start "$SB"; wait_docker "$SB"
wait_app "$(app "$SB_RAW")" "$FINAL" && pass "Its app answers" || fail "the app after --all"
pulls "$SB" "Brought back with --old-server-is-gone"


# ---- 7. A VM sandbox (no Docker, where sysbox-vm can run): its whole disk is backed up (its system folders as their
# upper folders over the shared base, a deleted file as its whiteout), without the apt cache, and restored in place

if curl -sf -H "$A" "$P9M_API/runtimes" | jq -e '.[] | select(.name == "sysbox-vm" and .missing == null)' >/dev/null; then
  info "7. A VM sandbox (sysbox-vm)..."
  VM_NEW=""
  VM=$(create '{"runtime":"sysbox-vm","template":"empty"}') || fail "create a VM sandbox"
  VM_RAW=${VM#p9m-}
  # is-system-running exits 1 for degraded: read its answer first (with pipefail the pipe would fail on that exit code)
  vm_up() { local state; state=$(docker exec "$VM" systemctl is-system-running 2>/dev/null) || true; [[ $state =~ ^(running|degraded)$ ]]; }
  # A marker in each part of the disk; a file in the apt cache, which is left out
  mark() { docker exec "$VM" sh -c "mkdir -p /usr/local/share/p9m /var/lib/p9m && for f in /etc/p9m-test /usr/local/share/p9m/test /var/lib/p9m/test /root/p9m-test; do echo $1 > \$f; done"; }
  marked() { [ "$(docker exec "$VM" sh -c 'cat /etc/p9m-test /usr/local/share/p9m/test /var/lib/p9m/test /root/p9m-test' 2>/dev/null | sort -u)" = "$1" ]; }
  wait_for 180 "the VM sandbox's systemd did not start" vm_up
  mark first
  VM_ID=$(docker exec "$VM" cat /etc/machine-id)
  # A file of the image deleted: a whiteout in /usr's upper folder, which the backup keeps
  docker exec "$VM" rm /usr/bin/which
  docker exec "$VM" sh -c 'mkdir -p /var/cache/apt/archives /var/log/journal && head -c 1048576 /dev/zero > /var/cache/apt/archives/p9m-test.deb'
  [ "$(call PUT "/sandboxes/$VM/backups" '{"enabled":true,"cron":"0 3 * * *","time_zone":"UTC"}')" = 200 ] || fail "turning the VM's backups on: $(body)"
  RESULT=$(back_up "$VM"); [ "$RESULT" = ok ] && pass "The VM sandbox is backed up" || fail "VM backup: $(bk "$VM" | jq -c .last)"
  VM_FIRST=$(newest "$VM")
  restic_ ls --json "$VM_FIRST" > "$TMP/vm-ls" || fail "restic ls of the VM's backup"
  for p in /data/system_etc/p9m-test /data/system_usr/local/share/p9m/test /data/system_var/lib/p9m/test /data/sandbox_root/p9m-test; do
    grep -q "\"path\":\"$p\"" "$TMP/vm-ls" || fail "$p is not in the VM's backup"
  done
  pass "...with /etc, /usr, /var and /root"
  grep '"path":"/data/system_usr/bin/which"' "$TMP/vm-ls" | grep -q '"type":"chardev"' && pass "...with the deleted /usr/bin/which as its whiteout" || fail "no whiteout of /usr/bin/which in the backup"
  ! grep -q '"path":"/data/system_usr/bin/bash"' "$TMP/vm-ls" && pass "...and not the image's own files (the base is not in it)" || fail "the base's /usr/bin/bash is in the backup"
  ! grep -q '"path":"/data/system_var/cache/apt/archives/p9m-test.deb"' "$TMP/vm-ls" && pass "...without the apt cache" || fail "the apt cache is in the backup"
  # Only the contents are left out: journald keeps a journal only in a /var/log/journal that is there
  grep -q '"path":"/data/system_var/log/journal"' "$TMP/vm-ls" && pass "...with the journal's folder" || fail "/var/log/journal itself is not in the backup"
  wait_for 180 "the VM did not start again after its backup" vm_up
  mark later
  docker exec "$VM" sh -c 'echo "#!/bin/sh" > /usr/bin/which'
  RESULT=$(restore "$VM" "{\"in_place\":true,\"confirm\":\"$VM_RAW\"}" "$VM_FIRST"); [ "$RESULT" = ok ] || fail "VM restore in place: $(bk "$VM" | jq -c .last_restore)"
  [ "$(status "$VM")" = running ] || start "$VM"
  wait_for 180 "the restored VM did not start" vm_up
  marked first && pass "Restored in place: /etc, /usr, /var and /root are as at the backup" || fail "after the restore: $(docker exec "$VM" sh -c 'cat /etc/p9m-test /usr/local/share/p9m/test /var/lib/p9m/test /root/p9m-test' 2>&1 | paste -sd ' ')"
  docker exec "$VM" test ! -e /usr/bin/which && pass "...and /usr/bin/which is deleted again" || fail "/usr/bin/which is back after the restore"
  [ "$(docker exec "$VM" stat -c %u:%g /etc/shadow /usr/bin/passwd | paste -sd ' ')" = "0:42 0:0" ] && [ "$(docker exec "$VM" stat -c %a /usr/bin/passwd)" = 4755 ] && pass "...owned by root inside (/etc/shadow of the group shadow), setuid kept" || fail "owners after the restore: $(docker exec "$VM" stat -c '%u:%g %a %n' /etc/shadow /usr/bin/passwd | paste -sd ' ')"
  [ "$(docker exec "$VM" cat /proc/1/comm)" = systemd ] && pass "...and systemd runs it" || fail "PID 1 after the restore: $(docker exec "$VM" cat /proc/1/comm)"
  [ "$(docker exec "$VM" cat /etc/machine-id)" = "$VM_ID" ] && pass "...with the machine-id it had" || fail "the machine-id after the restore: $(docker exec "$VM" cat /etc/machine-id), it was $VM_ID"
  RESULT=$(restore "$VM" '{"as_new":true}' "$VM_FIRST"); [ "$RESULT" = ok ] || fail "VM restore as new: $(bk "$VM" | jq -c .last_restore)"
  VM_NEW=$(bk "$VM" | jq -r .last_restore.as)
  start "$VM_NEW"
  VM_OLD=$VM VM=$VM_NEW
  wait_for 180 "the VM restored as a new sandbox did not start" vm_up
  marked first && NEW_ID=$(docker exec "$VM" cat /etc/machine-id) && [[ "$NEW_ID" =~ ^[0-9a-f]{32}$ ]] && [ "$NEW_ID" != "$VM_ID" ] \
    && pass "Restored as a new sandbox: the same disk, a machine-id of its own" || fail "the VM restored as new: machine-id '$NEW_ID', the source's $VM_ID"
  VM=$VM_OLD; del "$VM_NEW"
  del "$VM"
else
  info "NOT CHECKED here: the backup and restore of a VM sandbox (sysbox-vm cannot run on this host)"
fi

echo ""
echo "=== All checks passed ==="
