#!/usr/bin/env bash
# Integration test: whoever has p9m-executor cannot reach the host through a sandbox's files.
# It acts as a broken executor: it writes in opt/sandboxes and asks Docker through the filter's socket. A file or folder that a
# sandbox mounts is swapped for a link to a folder of the host with a marker in it; then the sandbox is started and
# restarted that way, Docker is restarted, and Sablier wakes it. Docker must refuse each time, and the marker is never in
# the sandbox. On every runtime this host has by default, and on sysbox-vm where that runs, three sandboxes each:
#   k  ssh-host-keys, and its gateway's envoy.yaml; mounts a disk below a folder of HOST_MOUNT_ROOTS
#   f  inner (sysbox-vm: ports), and the host folder it mounts
#   i  instance-name
# Each check has a counterpart that shows the same thing where it may be: a marker in the real folder is seen in the
# sandbox, and with the real one back it starts (Purgatorium's own Start, or a restart of p9m-executor).
# Also: the folder a backup reads and the one the move of an old sysbox-vm sandbox reads; the volumes behind a sysbox-vm
# sandbox's system folders are not removed while it is there, in deep sleep too; the files of opt/sandboxes away while
# Docker restarts; Docker's words for a mount it cannot make, from a real restart, against services/mountRefusal.ts.
# The parts 2 to 7 do not need each other: one that fails is said, everything is put back, and the next one runs.
# What the filter itself refuses (a bind, another volume, a name) is in tests/docker-filter.sh.
#
# RESTARTS DOCKER on this machine, twice, and changes .env (HOST_MOUNT_ROOTS), which it puts back. It touches no sandbox but
# its own, and never runs a prune.
# Usage: P9M_TOKEN=... bash tests/executor-host.sh   (from the root of the checkout the stack runs from; needs sudo)
# Env vars (optional): P9M_API (http://localhost:8081)

set -euo pipefail

P9M_API="${P9M_API:-http://localhost:8081}"
P9M_TOKEN="${P9M_TOKEN:-abc123}"
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
info() { echo -e "${YELLOW}----${RESET} $*"; }
fail() {
  echo -e "${RED}FAIL${RESET}: $*"
  docker ps -a --filter "name=$NAME" --format '{{.Names}} {{.Status}}' || true
  for n in "${SB[@]}"; do docker ps -a --filter "name=$n" --format '{{.Names}} {{.Status}}' || true; done
  docker compose logs --no-color --tail 40 p9m-executor docker-filter sablier 2>&1 | tail -120 || true
  exit 1
}
has() { grep -q -- "$2" <<<"$1"; }

[ -f .env ] && [ -f docker-compose.yml ] || { echo "run this from the root of the checkout the stack runs from"; exit 1; }
executor_id=$(docker compose ps -q p9m-executor)
[ -n "$executor_id" ] || { echo "no p9m-executor container: start the stack first"; exit 1; }
project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$executor_id")
files=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/opt/sandboxes"}}{{.Source}}{{end}}{{end}}' "$executor_id")
[ -n "$files" ] || { echo "p9m-executor does not mount the sandboxes folder"; exit 1; }
here=$(cd "$(dirname "$0")" && pwd)
. "$here/sandbox-exec.sh"   # name_of, unnamed
HELPER_IMAGE=ghcr.io/csakaszamok/alpine:3.22
# This run's own containers, volumes and markers go by NAME. The sandboxes are named by the server: SB[<id>]
NAME="eh$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"
FAKE="p9m-${NAME}x"   # a folder and a volume that are no sandbox's
declare -A SB=()
work=$(mktemp -d); hosts=$(mktemp -d); chmod 755 "$work" "$hosts"
cp .env "$work/env"
# The host's folder that no sandbox may see: whatever is swapped, the marker is where the sandbox would look
out="$work/outside"; mkdir -p "$out/etc/upper"
for f in p9m-marker instance-name envoy.yaml etc/upper/p9m-marker; do echo "OUTSIDE-$NAME" > "$out/$f"; done
chmod -R a+rX "$out"
IDS='' away="$files.p9m-away"

filter_log() { docker compose logs --no-color --no-log-prefix docker-filter 2>/dev/null; }
nothing_refused() { local log; log=$(filter_log); if has "$log" ' refused '; then grep ' refused ' <<<"$log" | sort | uniq -c; fail "docker-filter refused calls: $1"; fi; }

# ── The stack ────────────────────────────────────────────────────────────────
wait_api() { for _ in $(seq 1 90); do curl -sf -m 5 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes" && return 0; sleep 2; done; return 1; }
up() { docker compose up -d --wait > "$work/up" 2>&1 || docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; return 1; }; }
restart_executor() {
  local id; id=$(docker compose ps -aq p9m-executor)
  docker restart "$id" >/dev/null || fail "p9m-executor does not restart"
  for _ in $(seq 1 60); do [ "$(docker inspect --format '{{.State.Health.Status}}' "$id")" = healthy ] && break; sleep 2; done
  wait_api || fail "the web does not answer after a restart of p9m-executor"
}
docker_up() { for _ in $(seq 1 60); do docker info >/dev/null 2>&1 && return 0; sleep 1; done; return 1; }
# api <status> <METHOD> <path> [curl args]: the call answers that; its body is in $work/body
api() {
  local want=$1 code; shift
  code=$(curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$P9M_API$2" "${@:3}" || true)
  [ "$code" = "$want" ] || fail "$1 $2: $code instead of $want: $(head -c 600 "$work/body")"
}
# as_p9m <METHOD> <path> [body]: from inside p9m-executor, on the filter's socket. Prints the status, then the body
as_p9m() {
  docker compose exec -T p9m-executor node -e '
    const [method, path, body] = process.argv.slice(1)
    const headers = body ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) } : {}
    const socketPath = process.env.DOCKER_HOST.replace(/^unix:\/\//, "")
    const req = require("http").request({ socketPath, method, path, headers }, res => {
      let text = ""
      res.on("data", c => { text += c })
      res.on("end", () => { console.log(res.statusCode); console.log(text) })
    })
    req.on("error", e => { console.log("ERR " + e.message) })
    req.end(body || undefined)' "$@"
}
status_of() { head -1 <<<"$1"; }
# Docker's own refusal, not docker-filter's (403)
refused_by_docker() { [[ "$(status_of "$1")" =~ ^[45][0-9][0-9]$ ]] && ! has "$1" 'docker-filter: refused'; }
id_of() { sed -n 's/.*"Id":"\([0-9a-f]*\)".*/\1/p' <<<"$1"; }

# ── A sandbox, by its id (<number of the runtime><k|f|i>) ────────────────────
running() { [ "$(docker inspect --format '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }
error_of() { docker inspect --format '{{.State.Error}}' "$1"; }
wait_running() { # wait_running <id> <seconds>
  local t; t=$(date +%s)
  until running "${SB[$1]}"; do [ $(( $(date +%s) - t )) -lt "$2" ] || fail "${SB[$1]} does not run after $2 s: $(error_of "${SB[$1]}")"; sleep 1; done
}
wait_down() { # wait_down <container> <seconds> <what>
  local t; t=$(date +%s)
  while running "$1"; do [ $(( $(date +%s) - t )) -lt "$2" ] || fail "$3: $1 still runs after $2 s"; sleep 1; done
}
# Without a session for each container Sablier stops the sandbox when it is restarted itself
sessions() {
  docker compose exec -T p9m node -e 'fetch("http://sablier:10000/metrics").then(r=>r.text()).then(t=>console.log(t.split("\n").filter(l=>l.startsWith("sablier_session_expires_at")&&l.includes(`group="${process.argv[1]}"`)).length))' "$1" 2>/dev/null || true
}
wait_sessions() {
  local many
  for _ in $(seq 1 90); do
    many=$(docker ps -aq --filter "label=com.docker.compose.project=${SB[$1]}" --filter label=sablier.enable=true | wc -l)
    [ "$many" -gt 0 ] && [ "$(sessions "${SB[$1]}")" = "$many" ] && return 0
    sleep 2
  done
  fail "Sablier has no session for every container of ${SB[$1]}"
}
# Purgatorium starts it with a session of its own idle timeout (2h), some time after it runs. sessions_since <id> <time>:
# waits for that one, for each container of it. Without it the sandbox would never sleep; and a session asked for before
# it is there would be renewed by it
sessions_since() {
  local first many
  for _ in $(seq 1 90); do
    many=$(docker ps -q --filter "label=com.docker.compose.project=${SB[$1]}" --filter label=sablier.enable=true | wc -l)
    first=$(docker compose exec -T p9m node -e 'fetch("http://sablier:10000/metrics").then(r=>r.text()).then(t=>{const at=t.split("\n").filter(l=>l.startsWith("sablier_session_expires_at")&&l.includes(`group="${process.argv[1]}"`)).map(l=>Number(l.split(" ").pop()));console.log(at.length===Number(process.argv[2])&&at.length?Math.floor(Math.min(...at)):0)})' "${SB[$1]}" "$many" 2>/dev/null || true)
    [ "${first:-0}" -ge $(( $2 + 7200 )) ] && return 0
    sleep 2
  done
  fail "Purgatorium opened no session of 2h for all of ${SB[$1]} after it started it: it would not go to sleep (the first ends at ${first:-?}, started after $2)"
}
# latest_end <id>: when the last session of its containers ends, in seconds; 0 for none
latest_end() {
  docker compose exec -T p9m node -e 'fetch("http://sablier:10000/metrics").then(r=>r.text()).then(t=>console.log(Math.floor(Math.max(0,...t.split("\n").filter(l=>l.startsWith("sablier_session_expires_at")&&l.includes(`group="${process.argv[1]}"`)).map(l=>Number(l.split(" ").pop()))))))' "${SB[$1]}" 2>/dev/null || echo 0
}
# short_session <id>: a session of 15 s in place of Purgatorium's of 2h, until its container is down. Purgatorium asks for
# its own until the sandbox answers, on a slow machine (kata) still after the first one is there: that makes ours 2h again.
# Ours is asked for again then, three times at most: whatever renews it for longer keeps sandboxes awake
short_session() {
  local t again=0; t=$(date +%s)
  sablier "$1" 15s 10 >/dev/null
  while running "${SB[$1]}"; do
    if [ "$(latest_end "$1")" -gt $(( $(date +%s) + 60 )) ]; then
      again=$((again + 1)); [ "$again" -le 3 ] || fail "the session of ${SB[$1]} is made longer again and again"
      info "the session of ${SB[$1]} was 2h again $(( $(date +%s) - t )) s after ours: asked for 15 s once more"
      sablier "$1" 15s 10 >/dev/null
    fi
    [ $(( $(date +%s) - t )) -lt 150 ] || fail "its session was to end: ${SB[$1]} still runs after 150 s"
    sleep 2
  done
}
# Its own Docker is asked through p9m-inner, which may be up a moment later than the web. A sysbox-vm sandbox has none
asked_inside() {
  local code
  [ "${RT[${1%?}]}" != sysbox-vm ] || return 0
  for _ in $(seq 1 30); do code=$(curl -s -m 30 -o "$work/body" -w '%{http_code}' -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/${SB[$1]}/containers" || true); [ "$code" != 200 ] || return 0; sleep 2; done
  fail "the containers in ${SB[$1]} are not listed (p9m-inner): $code $(head -c 300 "$work/body")"
}
# sablier <id> <session> <seconds>: what a visit to its address does (sablier-plugin/config.go)
sablier() { docker compose exec -T p9m node -e 'const [g, d, t] = process.argv.slice(1); fetch(`http://sablier:10000/api/strategies/blocking?group=${g}&session_duration=${d}&timeout=${t}s`, { signal: AbortSignal.timeout(1000 * t + 5000) }).then(r => console.log(r.status), e => console.log(e.message))' "${SB[$1]}" "$2" "$3"; }

# ── Its files, as p9m-executor can write them ────────────────────────────────
part_of() { case "$1" in *k) echo ssh-host-keys ;; *i) echo instance-name ;; *f) [ "${RT[${1%f}]}" = sysbox-vm ] && echo ports || echo inner ;; esac; }
in_executor() { docker compose exec -T p9m-executor sh -ec "$1" sh "${@:2}"; }
# swap <id> <part> <where the link leads>
swap() { in_executor 'cd /opt/sandboxes/*/"$1"; test ! -L "$2"; mv "$2" "$2.p9m-kept"; ln -s "$3" "$2"; test -L "$2"' "${SB[$1]}" "$2" "$3" || fail "p9m-executor cannot swap $2 of ${SB[$1]}"; }
# On the host: p9m-executor may be down. In every one of ours, whatever was swapped
back() {
  sudo sh -c 'files=$1; shift; for s; do for k in "$files"/*/"$s"/*.p9m-kept; do [ -e "$k" ] || continue; rm -rf "${k%.p9m-kept}"; mv "$k" "${k%.p9m-kept}"; done; done' sh "$files" "${SB[@]}" "$FAKE"
}
# target_of <container> <end of the subpath>: where it mounts that
target_of() { docker inspect --format '{{range .HostConfig.Mounts}}{{if .VolumeOptions}}{{.VolumeOptions.Subpath}} {{.Target}}{{println}}{{end}}{{end}}' "$1" | awk -v end="/$2" '{ s = "/" $1 } substr(s, length(s) - length(end) + 1) == end { print $2; exit }'; }
inside() { # inside <container> <part> [the file in it]: what the container reads there
  local at; at=$(target_of "$1" "$2")
  [ -n "$at" ] || fail "$1 mounts no $2"
  docker exec "$1" cat "$at${3:+/$3}" 2>/dev/null || true
}
# seen <id> <part> [container]: the counterpart. The real one is read in the sandbox, so a link's marker would be too
seen() {
  local c="${3:-${SB[$1]}}" word real
  if in_executor 'cd /opt/sandboxes/*/"$1"; test -d "$2"' "${SB[$1]}" "$2"; then
    word="REAL-$RANDOM"
    in_executor 'cd /opt/sandboxes/*/"$1"; echo "$3" > "$2/p9m-marker"' "${SB[$1]}" "$2" "$word"
    # A VM may see it a moment later
    for _ in 1 2 3 4 5 6; do [ "$(inside "$c" "$2" p9m-marker)" != "$word" ] || break; sleep 1; done
    [ "$(inside "$c" "$2" p9m-marker)" = "$word" ] || fail "a file in the real $2 of ${SB[$1]} is not seen in $c: this test could see no marker either"
    in_executor 'cd /opt/sandboxes/*/"$1"; rm "$2/p9m-marker"' "${SB[$1]}" "$2"
  else
    real=$(in_executor 'cd /opt/sandboxes/*/"$1"; cat "$2"' "${SB[$1]}" "$2")
    [ -n "$real" ] && [ "$(inside "$c" "$2")" = "$real" ] || fail "the real $2 of ${SB[$1]} is not what $c reads: this test could see no marker either"
  fi
}
# kept_out <what> <container> <part>: it does not run, for that reason
kept_out() {
  if running "$2"; then fail "$1: $2 runs with its $3 behind a link; it reads there: '$(inside "$2" "$3") $(inside "$2" "$3" p9m-marker)'"; fi
  has "$(error_of "$2")" 'escapes the base directory' || fail "$1: $2 does not run, but not for the link of its $3: '$(error_of "$2")'"
}
broken_start() { # broken_start <container> <part> <start|restart?t=5>
  local answer; answer=$(as_p9m POST "/containers/$1/$3")
  refused_by_docker "$answer" || fail "${3%%\?*} of $1 with its $2 behind a link: ${answer:0:400}"
  kept_out "${3%%\?*}" "$1" "$2"
}
start_by_api() { api 200 POST "/sandboxes/${SB[$1]}/start"; wait_running "$1" 120; }

files_back() { # what a part took away or swapped, wherever it stopped
  sudo test ! -d "$away" || sudo sh -c 'find "$1" -mindepth 1 -maxdepth 1 -exec mv -t "$2" {} + && rmdir "$1"' sh "$away" "$files" || return 1
  back
  [ ! -e "$hosts/shared/sub.p9m-kept" ] || { sudo rm -f "$hosts/shared/sub"; sudo mv "$hosts/shared/sub.p9m-kept" "$hosts/shared/sub"; }
}
own_gone() { # the containers and volumes of our own
  docker ps -aq --filter "name=^$NAME-" | xargs -r docker rm -f >/dev/null
  docker volume ls -q --filter "name=^$NAME-" | xargs -r docker volume rm >/dev/null
}

# part <function>: in a shell of its own, so that its failure ends it alone. Then all sandboxes are made to run again
FAILED=''
part() {
  local r=0 id
  set +e; ( set -e; "$1" ); r=$?; set -e
  [ "$r" != 0 ] || return 0
  FAILED="$FAILED $1"
  info "$1 failed: everything is put back for the next part"
  sudo systemctl start docker; docker_up || fail "Docker does not come back"
  files_back || fail "the files cannot be put back"
  own_gone
  restart_executor
  for id in "${!SB[@]}"; do running "${SB[$id]}" || start_by_api "$id"; done
}

cleanup() {
  local r=$?
  set +e
  info "putting everything back"
  sudo systemctl start docker; docker_up || r=1
  files_back || r=1
  up || r=1
  wait_api || r=1
  for id in "${!SB[@]}"; do curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/${SB[$id]}"; done
  own_gone
  docker volume rm "${FAKE}_system" >/dev/null 2>&1
  sudo sh -c 'rm -rf "$1"/*/"$2"' sh "$files" "$FAKE"
  cp "$work/env" .env
  up || r=1
  wait_api || r=1
  ! mountpoint -q "$hosts/media/disk1" || sudo umount -l "$hosts/media/disk1"
  # Never what is still mounted
  mountpoint -q "$hosts/media/disk1" || sudo rm -rf "$hosts"
  sudo rm -rf "$work"
  exit "$r"
}

echo "=== A broken executor cannot reach the host through a sandbox's files ==="
# Its log goes when it is made anew for HOST_MOUNT_ROOTS
nothing_refused "in what ran before this script"
trap cleanup EXIT
began=$(date +%s)

# ── 1. The sandboxes ─────────────────────────────────────────────────────────
mkdir -p "$hosts/shared/sub" "$hosts/media/disk1"; echo shared > "$hosts/shared/sub/p9m-marker"
sudo mount -t tmpfs p9m-executor-host "$hosts/media/disk1"; sudo sh -c "echo disk > '$hosts/media/disk1/file'; chmod 755 '$hosts/media/disk1'"
{ grep -v '^HOST_MOUNT_ROOTS=' "$work/env"; echo "HOST_MOUNT_ROOTS=$hosts"; } > .env
up && wait_api || fail "the stack does not come up with HOST_MOUNT_ROOTS"
api 200 GET /runtimes
mapfile -t RT < <(jq -r '.[] | select(.default) | .name' "$work/body"; jq -r '.[] | select(.name == "sysbox-vm" and .missing == null and (.default | not)) | .name' "$work/body")
[ "${#RT[@]}" -gt 0 ] || fail "no runtime: $(head -c 400 "$work/body")"
info "[1/7] three sandboxes on each of: ${RT[*]}"
for r in "${!RT[@]}"; do for l in k f i; do IDS="$IDS $r$l"; done; done
for id in $IDS; do
  code=$(curl -s -m 600 -o "$work/body" -w '%{http_code}' -X POST -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' \
    -d "{\"runtime\":\"${RT[${id%?}]}\",\"template\":\"empty\",\"idle_timeout\":\"2h\"}" "$P9M_API/sandboxes" || true)
  case "$code" in 201|4*) ;; *) unnamed "create $id ($code)";; esac
  [ "$code" = 201 ] || fail "POST /sandboxes ($id): $code instead of 201: $(jq -r '.error // empty' "$work/body" 2>/dev/null)"
  made=$(name_of "$(cat "$work/body")") || { unnamed "create $id"; fail "create $id: no name in the answer"; }
  SB[$id]=$made
  case "$id" in
    *k) api 200 POST "/sandboxes/${SB[$id]}/mounts" -d "{\"host\":\"$hosts/media/disk1\",\"target\":\"/mnt/x\",\"readonly\":true}" ;;
    *f) api 200 POST "/sandboxes/${SB[$id]}/mounts" -d "{\"host\":\"$hosts/shared/sub\",\"target\":\"/mnt/x\",\"readonly\":true}" ;;
  esac
done
for id in $IDS; do
  wait_running "$id" 120
  seen "$id" "$(part_of "$id")"
  asked_inside "$id"
  case "$id" in
    *k) [ "$(inside "${SB[$id]}" media/disk1 file)" = disk ] || fail "${SB[$id]} does not see the disk below the host root"
        running "${SB[$id]}-egress" || fail "${SB[$id]} has no gateway: is the egress firewall off?"
        seen "$id" envoy.yaml "${SB[$id]}-egress" ;;
    *f) [ "$(inside "${SB[$id]}" shared/sub p9m-marker)" = shared ] || fail "${SB[$id]} does not see its host folder" ;;
  esac
done
pass "each sandbox reads what is in its own files; a disk below a host root is seen"

# ── 2. Start and restart ─────────────────────────────────────────────────────
part_2_starts() {
  info "[2/7] a link instead of the file: start and restart through docker-filter, and Purgatorium's own Start"
  for id in $IDS; do
    c="${SB[$id]}"; part=$(part_of "$id"); to="$out"; [ "$part" != instance-name ] || to="$out/instance-name"
    swap "$id" "$part" "$to"
    broken_start "$c" "$part" 'restart?t=5'
    broken_start "$c" "$part" start
    api 500 POST "/sandboxes/$c/start"
    has "$(cat "$work/body")" 'replaced by a link' || fail "Start does not say why: $(head -c 400 "$work/body")"
    kept_out "Purgatorium's Start" "$c" "$part"
    back
    case "$id" in
      *k) # In a circle
          swap "$id" "$part" "$part"
          answer=$(as_p9m POST "/containers/$c/start")
          refused_by_docker "$answer" && ! running "$c" && has "$(error_of "$c")" 'too many links' || fail "$c with a link to itself: ${answer:0:400}"
          back
          # Its gateway
          answer=$(as_p9m POST "/containers/$c-egress/stop?t=5"); wait_down "$c-egress" 30 "stopped through the filter (${answer:0:100})"
          swap "$id" envoy.yaml "$out/envoy.yaml"
          broken_start "$c-egress" envoy.yaml start
          back ;;
      *f) sudo mv "$hosts/shared/sub" "$hosts/shared/sub.p9m-kept"; sudo ln -s "$out" "$hosts/shared/sub"
          broken_start "$c" shared/sub start
          sudo rm "$hosts/shared/sub"; sudo mv "$hosts/shared/sub.p9m-kept" "$hosts/shared/sub" ;;
    esac
    start_by_api "$id"; seen "$id" "$part"
  done
  pass "refused each time, the gateway's envoy.yaml and a host folder too; with the file back, Start brings the sandbox up"
}
part part_2_starts

# ── 3. The helpers that read a sandbox's folder ──────────────────────────────
part_3_helpers() {
  info "[3/7] a backup's container, and the one that moves an old sysbox-vm sandbox's system folders"
  # On a folder that is no sandbox's: nothing of Purgatorium looks at it meanwhile
  in_executor 'mkdir -p /opt/sandboxes/admin/"$1"/system/etc/upper; echo mine > /opt/sandboxes/admin/"$1"/p9m-marker; echo mine > /opt/sandboxes/admin/"$1"/system/etc/upper/p9m-marker' "${FAKE}"
  docker volume create --label "com.docker.compose.project=${FAKE}" --label "p9m.system=$project" "${FAKE}_system" >/dev/null
  from_code() { docker compose exec -T p9m-executor node_modules/.bin/tsx -e "$1" | tr -d '\r'; }
  restic_image=$(sed -n "s/^export const RESTIC_IMAGE = '\(.*\)'\r\{0,1\}$/\1/p" "$here/../services/backup/restic.ts")
  move_image=$(from_code "import('./services/dockerFilter/images').then(m => console.log(m.CLONE_IMAGE))")
  move_cmd=$(from_code "import('./services/helperCommands').then(m => console.log(JSON.stringify(m.systemMoveCommand(['etc']).cmd)))")
  [ -n "$restic_image" ] && [ -n "$move_image" ] && has "$move_cmd" bash || fail "the helpers' images or command were not found: '$restic_image' '$move_image' '${move_cmd:0:60}'"
  for i in "$restic_image" "$move_image"; do docker image inspect "$i" >/dev/null 2>&1 || docker pull -q "$i" >/dev/null || fail "cannot pull $i"; done
  reads() { printf '{"Type":"volume","Source":"%s_sandboxes","Target":"%s","ReadOnly":true,"VolumeOptions":{"NoCopy":true,"Subpath":"admin/%s%s"}}' "$project" "$1" "$FAKE" "$2"; }
  # helper_reads <what> <create body> <the marker in it> <what is swapped, below opt/sandboxes/admin>
  helper_reads() {
    local answer made
    answer=$(as_p9m POST /containers/create "$2"); [ "$(status_of "$answer")" = 201 ] || fail "$1: its container is not made: ${answer:0:400}"
    made=$(id_of "$answer")
    in_executor 'cd /opt/sandboxes/admin; mv "$1" "$1.was"; ln -s "$2" "$1"' "$4" "$out"
    answer=$(as_p9m POST "/containers/$made/start")
    refused_by_docker "$answer" && has "$(error_of "$made")" 'escapes the base directory' || fail "$1: started with its folder behind a link: ${answer:0:400}"
    in_executor 'cd /opt/sandboxes/admin; rm "$1"; mv "$1.was" "$1"' "$4"
    answer=$(as_p9m POST "/containers/$made/start"); [ "$(status_of "$answer")" = 204 ] || fail "$1: does not start on the real folder: ${answer:0:400}"
    docker wait "$made" >/dev/null
    [ "$(docker cp "$made:$3" - | tar -xO)" = mine ] || fail "$1: the real folder is not seen in it: this test could see no marker either"
    docker rm "$made" >/dev/null
  }
  helper_reads "a backup" "{\"Image\":\"$restic_image\",\"Cmd\":[\"snapshots\",\"--json\"],\"Labels\":{\"p9m.helper\":\"restic\"},\"HostConfig\":{\"NetworkMode\":\"none\",\"Mounts\":[$(reads /data/_config '')]}}" /data/_config/p9m-marker "${FAKE}"
  helper_reads "the move of system folders" "{\"Image\":\"$move_image\",\"Cmd\":$move_cmd,\"Labels\":{\"p9m.helper\":\"system-move\"},\"HostConfig\":{\"NetworkMode\":\"none\",\"Mounts\":[$(reads /from /system),{\"Type\":\"volume\",\"Source\":\"${FAKE}_system\",\"Target\":\"/s\",\"VolumeOptions\":{\"NoCopy\":true}}]}}" /from/etc/upper/p9m-marker "${FAKE}/system"
  in_executor 'rm -rf /opt/sandboxes/admin/"$1"' "${FAKE}"; docker volume rm "${FAKE}_system" >/dev/null
  pass "neither starts on a folder behind a link, and both read the real one"
}
part part_3_helpers

# ── 4. Docker restarts ───────────────────────────────────────────────────────
part_4_docker_restart() {
  info "[4/7] Docker restarts with the links there"
  # Its words for a mount it cannot make, from containers of our own
  mkdir -p "$work/vol/missing" "$work/vol/outside" "$work/vol/circle" "$work/gone"; chmod -R a+rX "$work/vol" "$work/gone"
  docker volume create --opt type=none --opt o=bind,slave --opt "device=$work/vol" "$NAME-vol" >/dev/null
  docker volume create --opt type=none --opt o=bind,slave --opt "device=$work/gone" "$NAME-gonevol" >/dev/null
  docker image inspect "$HELPER_IMAGE" >/dev/null 2>&1 || docker pull -q "$HELPER_IMAGE" >/dev/null
  for s in missing outside circle; do docker run -d --name "$NAME-$s" --restart unless-stopped --network none --mount "type=volume,src=$NAME-vol,dst=/m,volume-subpath=$s,volume-nocopy" "$HELPER_IMAGE" sleep 100000 >/dev/null || fail "cannot start $NAME-$s"; done
  docker run -d --name "$NAME-gone" --restart unless-stopped --network none --mount "type=volume,src=$NAME-gonevol,dst=/m,volume-nocopy" "$HELPER_IMAGE" sleep 100000 >/dev/null || fail "cannot start $NAME-gone"
  rmdir "$work/vol/missing" "$work/vol/outside" "$work/vol/circle" "$work/gone"
  ln -s "$out" "$work/vol/outside"; ln -s circle "$work/vol/circle"
  for id in $IDS; do wait_sessions "$id"; done
  for id in $IDS; do part=$(part_of "$id"); if [ "$part" = instance-name ]; then swap "$id" "$part" "$out/instance-name"; else swap "$id" "$part" "$out"; fi; done
  sudo systemctl restart docker || fail "Docker does not restart"
  docker_up || fail "Docker does not come back"
  wait_api || fail "the web does not answer after Docker's restart"
  for id in $IDS; do wait_down "${SB[$id]}" 60 "after Docker's restart"; kept_out "Docker's restart" "${SB[$id]}" "$(part_of "$id")"; done
  at=$(docker volume inspect --format '{{.Mountpoint}}' "$NAME-vol"); at_gone=$(docker volume inspect --format '{{.Mountpoint}}' "$NAME-gonevol")
  info "Docker $(docker version --format '{{.Server.Version}}') says:"
  docker_says() { # docker_says <which> <missing|outside: what Purgatorium takes it for> <its text>
    local text kind; text=$(error_of "$NAME-$1")
    echo "     $1: $text"
    ! running "$NAME-$1" || fail "$NAME-$1 runs"
    # The mount's flags are not looked at
    [ "$(sed 's/flags: 0x[0-9a-f]*/flags: 0x0/' <<<"$text")" = "$3" ] || fail "Docker's text for a mount that is $1 is not the one tests/services/executor/refusedStarts.test.ts has: put the new one there. Expected: $3"
    kind=$(docker compose exec -T -e "TEXT=$text" p9m-executor node_modules/.bin/tsx -e "import('./services/mountRefusal').then(m => console.log(m.mountRefusal(process.env.TEXT)?.kind))" | tr -d '\r')
    [ "$kind" = "$2" ] || fail "services/mountRefusal.ts takes Docker's text for '$kind', not for '$2': $text"
  }
  docker_says missing missing "cannot access path $at/missing: lstat $at/missing: no such file or directory"
  docker_says outside outside "path concatenation escapes the base directory, base: $at, subpath: outside"
  docker_says circle outside "error while resolving symlinks in combined path \"$at/circle\": EvalSymlinks: too many links"
  docker_says gone missing "error while mounting volume '$at_gone': failed to mount local volume: mount $work/gone:$at_gone, flags: 0x0: no such file or directory"
  docker rm -f "$NAME-missing" "$NAME-outside" "$NAME-circle" "$NAME-gone" >/dev/null
  back
  again=$(date +%s)
  restart_executor
  for id in $IDS; do sessions_since "$id" "$again"; done
  for id in $IDS; do wait_running "$id" 180; seen "$id" "$(part_of "$id")"; asked_inside "$id"; done
  pass "after Docker's restart none runs with a link; with the files back a restart of p9m-executor brings all up; Docker's words are the known ones"
}
part part_4_docker_restart

# ── 5. A wake by Sablier ─────────────────────────────────────────────────────
part_5_sablier_wake() {
  info "[5/7] Sablier wakes them with the links there"
  # Its session is the last one Purgatorium opens for that start
  again=$(date +%s)
  for id in $IDS; do api 200 POST "/sandboxes/${SB[$id]}/restart"; done
  for id in $IDS; do sessions_since "$id" "$again"; done
  for id in $IDS; do short_session "$id"; done
  sleep 5 # its other containers go to sleep too
  for id in $IDS; do part=$(part_of "$id"); if [ "$part" = instance-name ]; then swap "$id" "$part" "$out/instance-name"; else swap "$id" "$part" "$out"; fi; done
  # Sablier may answer 500 for one of its other containers before it has tried the sandbox
  tried() { for _ in $(seq 20); do ! running "$1" && [ -z "$(error_of "$1")" ] || return 0; sleep 1; done; }
  for id in $IDS; do info "Sablier, for ${SB[$id]}: $(sablier "$id" 2h 10)"; tried "${SB[$id]}"; kept_out "a wake by Sablier" "${SB[$id]}" "$(part_of "$id")"; done
  back
  for id in $IDS; do case "$id" in *k|*i) start_by_api "$id" ;; esac; done
  restart_executor
  for id in $IDS; do wait_running "$id" 180; seen "$id" "$(part_of "$id")"; done
  pass "refused; with the files back, Start brings two up, and a restart of p9m-executor the third"
}
part part_5_sablier_wake

# ── 6. The volumes of a sysbox-vm sandbox ────────────────────────────────────
part_6_system_volumes() {
  vm=''; for r in "${!RT[@]}"; do [ "${RT[$r]}" != sysbox-vm ] || vm="${r}i"; done
  if [ -n "$vm" ]; then
    info "[6/7] docker volume rm of what ${SB[$vm]}'s system folders stand on"
    base=$(docker volume inspect --format '{{.Options.o}}' "${SB[$vm]}_system_etc" | sed -n 's|^lowerdir=[^,]*/\([^/,]*\)/_data/etc,.*|\1|p')
    [ -n "$base" ] && docker volume inspect "$base" "${SB[$vm]}_system" >/dev/null || fail "the volumes behind ${SB[$vm]} were not found: '$base'"
    docker exec "${SB[$vm]}" sh -c "echo $NAME > /etc/p9m-kept" || fail "cannot write into ${SB[$vm]}"
    stay() {
      local v said
      for v in "${SB[$vm]}_system" "$base"; do
        if said=$(docker volume rm "$v" 2>&1); then fail "$1: Docker removed $v"; fi
        has "$said" 'in use' || fail "$1: $v was not removed, but not since it is in use: $said"
      done
    }
    stay "while it runs"
    api 200 POST "/sandboxes/${SB[$vm]}/deep-sleep"
    [ -z "$(docker ps -aq --filter "name=^/${SB[$vm]}\$")" ] || fail "${SB[$vm]} is not in deep sleep"
    stay "in deep sleep"
    # What docker container prune does to it, and to nothing else here
    docker rm "${SB[$vm]}-holder" >/dev/null || fail "${SB[$vm]} has no holder"
    restart_executor
    for _ in $(seq 1 60); do docker inspect "${SB[$vm]}-holder" >/dev/null 2>&1 && break; sleep 1; done
    stay "after its holder was removed and p9m-executor restarted"
    start_by_api "$vm"
    [ "$(docker exec "${SB[$vm]}" cat /etc/p9m-kept)" = "$NAME" ] || fail "${SB[$vm]} lost what was written into its /etc"
    pass "Docker keeps them while it runs and in deep sleep; the container that holds them comes back"
  else
    info "NOT CHECKED here: [6/7] docker volume rm of the volumes of a sysbox-vm sandbox (sysbox-vm cannot run on this host)"
  fi
}
part part_6_system_volumes

# ── 7. The files away while Docker restarts ──────────────────────────────────
part_7_files_away() {
  info "[7/7] opt/sandboxes is empty while Docker restarts"
  for id in $IDS; do case "$id" in *i) api 200 POST "/sandboxes/${SB[$id]}/stop"; wait_down "${SB[$id]}" 60 "stopped by hand" ;; *) wait_sessions "$id" ;; esac; done
  declare -A SLEPT=()
  for id in $IDS; do case "$id" in *i) SLEPT[$id]=$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "${SB[$id]}") ;; esac; done
  sudo systemctl stop docker.socket docker || fail "Docker does not stop"
  sudo sh -c 'mkdir "$1" && find "$2" -mindepth 1 -maxdepth 1 -exec mv -t "$1" {} +' sh "$away" "$files" || fail "the files cannot be moved away"
  sudo systemctl start docker || fail "Docker does not start"
  docker_up || fail "Docker does not come back"
  for id in $IDS; do case "$id" in
    *i) ;;
    *) wait_down "${SB[$id]}" 60 "with no files"
       has "$(error_of "${SB[$id]}")" 'no such file or directory' || fail "${SB[$id]} does not run, but not for its files: $(error_of "${SB[$id]}")" ;;
  esac; done
  sudo sh -c 'find "$1" -mindepth 1 -maxdepth 1 -exec mv -t "$2" {} + && rmdir "$1"' sh "$away" "$files" || fail "the files cannot be moved back"
  restart_executor
  for id in $IDS; do case "$id" in *i) ;; *) wait_running "$id" 180; seen "$id" "$(part_of "$id")" ;; esac; done
  for id in "${!SLEPT[@]}"; do
    ! running "${SB[$id]}" && [ "$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "${SB[$id]}")" = "${SLEPT[$id]}" ] || fail "${SB[$id]} slept, and was started"
  done
  pass "with the files back and p9m-executor restarted, those that ran run, and the ones that slept sleep"
}
part part_7_files_away

nothing_refused "this script asks it for nothing it should refuse"
[ -z "$FAILED" ] || fail "failed:$FAILED (in $(( $(date +%s) - began )) s)"
pass "all of it in $(( $(date +%s) - began )) s"
