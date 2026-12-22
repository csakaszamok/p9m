#!/usr/bin/env bash
# Integration test: a break-in into the web service (p9m) is not root on the host (docs/security.md, "The executor").
# From a shell in the web's container:
#   1. there is no Docker socket and no Docker;
#   2. docker-filter's attacks (tests/docker-filter.sh) have no socket to go to;
#   3. the executor's socket is no Docker API: raw Docker paths are a 404;
#   4. the sandboxes' folders, their compose files and the executor's files cannot be written; the archive, the
#      backup credentials and the backup password are not there;
#   5. as the admin (the web may say a call is the admin's), what the executor's checks refuse is refused: a runtime
#      that is not allowed, a host folder outside HOST_MOUNT_ROOTS, a path that climbs out, an option for restic, a
#      field no operation takes, a shell into a helper container, limits above the host's;
#   6. the host is as it was: no container more, no new name in /etc; the executor's log names each refusal's rule,
#      and docker-filter refused nothing;
#   7. the executor has no network;
#   8. the web cannot change its own program, has no capability but two when it is root and none with
#      WEB_USER=10001:10001, and then cannot even list the executor's log. Runs with either setting.
#
# Run it from the stack's folder (where docker compose finds the stack).
# Usage: P9M_TOKEN=… bash tests/break-in.sh
# Env vars (optional): P9M_API (http://localhost:8081)

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

P9M_API="${P9M_API:-http://localhost:8081}"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
[ -n "$(docker compose ps -q p9m-executor)" ] || fail "no p9m-executor container: the docker-compose.yml of 0.24.0 or later runs one"

NAME="brk$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"
FULL="p9m-$NAME"
RUN="break-in-$$-$RANDOM"
work=$(mktemp -d)
cleanup() {
  local code
  code=$(curl -s -m 600 -o /dev/null -w '%{http_code}' -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL" || true)
  case "$code" in 2*|404) ;; *) echo -e "${RED}FAIL${RESET}: cleanup: deleting $FULL answered ${code:-nothing}" >&2; rm -rf "$work"; exit 1;; esac
  for _ in $(seq 1 60); do [ -z "$(docker ps -aq --filter "label=com.docker.compose.project=$FULL")" ] && break; sleep 2; done
  left=$(docker ps -aq --filter "label=com.docker.compose.project=$FULL")
  [ -z "$left" ] || { echo -e "${RED}FAIL${RESET}: cleanup: containers of $FULL are left: $left" >&2; rm -rf "$work"; exit 1; }
  rm -rf "$work"
}
trap cleanup EXIT
has() { grep -q -- "$2" <<<"$1"; }

# A shell command in the web's container; its output and its exit code
inweb() { docker compose exec -T p9m sh -c "$1" 2>&1; }
ADMIN='{"sub":"admin","role":"admin","via":"admin-token"}'
n=0
# xcall <op> <json>: the call on the executor's socket from the web's container, as the admin. Prints the status, then
# the body. Its request id is $RUN-<n>, to find its event in the executor's log: n is counted by the caller, since
# $(xcall ...) runs in a subshell, where a count would not last
xcall() {
  docker compose exec -T p9m node -e '
    const http = require("http")
    const [path, body, caller, id, upgrade] = process.argv.slice(1)
    const headers = { "content-type": "application/json", "x-p9m-principal": caller, "x-p9m-request": id }
    if (upgrade) Object.assign(headers, { connection: "Upgrade", upgrade: "p9m-shell", "x-p9m-args": body })
    const req = http.request({ socketPath: "/run/p9m-executor/executor.sock", method: "POST", path, headers }, res => {
      let t = ""
      res.on("data", c => { t += c })
      res.on("end", () => { console.log(res.statusCode); console.log(t) })
    })
    req.on("upgrade", res => { console.log(res.statusCode); process.exit(0) })
    req.on("error", e => { console.log("ERR " + e.message) })
    req.end(upgrade ? undefined : body)' "/v1/$1" "$2" "$ADMIN" "$RUN-$n" "${3:-}"
}
# raw <METHOD> <path>: a Docker API call on the executor's socket, with no caller
raw() {
  docker compose exec -T p9m node -e '
    const http = require("http")
    const req = http.request({ socketPath: "/run/p9m-executor/executor.sock", method: process.argv[1], path: process.argv[2] }, res => {
      let t = ""; res.on("data", c => { t += c }); res.on("end", () => { console.log(res.statusCode); console.log(t) }) })
    req.on("error", e => { console.log("ERR " + e.message) })
    req.end()' "$1" "$2"
}
status_of() { head -1 <<<"$1"; }
# refused <what> <statuses as a regex> <op> <json> [upgrade]: refused with one of those statuses, with a rule
REFUSED_IDS=() RULE_IDS=()
refused() {
  local what=$1 want=$2 out; shift 2
  n=$((n + 1))
  out=$(xcall "$@")
  [[ "$(status_of "$out")" =~ ^($want)$ ]] || fail "as the admin, $what was not refused ($want): ${out:0:300}"
  REFUSED_IDS+=("$RUN-$n")
  # The executor's own refusal (ExecutorError) carries its rule: its event must name it too
  if has "$out" '"rule":"'; then RULE_IDS+=("$RUN-$n"); fi
  pass "as the admin, $what is refused ($(status_of "$out"))"
}

echo ""
echo "=== Break-in into the web service ==="

code=$(curl -s -m 600 -o "$work/body" -w '%{http_code}' -X POST -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"name\":\"$NAME\"}" "$P9M_API/sandboxes" || true)
case "$code" in 2*) ;; *) fail "POST /sandboxes answered $code: $(head -c 300 "$work/body")";; esac
pass "created $FULL"
SB_DIR=$(inweb "ls -d /opt/sandboxes/*/$FULL | head -1")
[ -n "$SB_DIR" ] && [[ "$SB_DIR" == /opt/sandboxes/* ]] || fail "the web does not see $FULL's folder: $SB_DIR"

containers_before=$(docker ps -aq | wc -l)
docker ps -aq --no-trunc | sort > "$work/ids-before"
etc_before=$( (sudo -n find /etc -xdev 2>/dev/null || find /etc -xdev 2>/dev/null) | sort)

# ── 1. No Docker in the web ──────────────────────────────────────────────────
out=$(inweb 'for s in /run/docker.sock /var/run/docker.sock /run/docker-filter; do test -e "$s" && echo "HAS $s"; done; find /run /var/run -name "*.sock" 2>/dev/null | grep -i docker | sed "s/^/HAS /"; echo "DOCKER_HOST=${DOCKER_HOST:-}"')
if has "$out" '^HAS '; then fail "a Docker socket in the web: $out"; fi
has "$out" '^DOCKER_HOST=$' || fail "the web has a DOCKER_HOST: $out"
pass "no Docker socket under /run or /var/run in the web, no DOCKER_HOST"
if inweb 'docker version' >/dev/null; then fail "docker version works in the web"; fi
pass "docker version fails in the web"

# ── 2. docker-filter's attacks have nowhere to go ────────────────────────────
for sock in /var/run/docker.sock /run/docker-filter/docker.sock /run/docker-filter/executor/docker.sock; do
  out=$(docker compose exec -T p9m node -e '
    const http = require("http")
    const body = JSON.stringify({ Image: "ghcr.io/csakaszamok/alpine:3.22", Cmd: ["true"], HostConfig: { Privileged: true, Binds: ["/:/host"], PidMode: "host", CapAdd: ["SYS_ADMIN"] } })
    const req = http.request({ socketPath: process.argv[1], method: "POST", path: "/containers/create", headers: { "content-type": "application/json" } }, res => console.log("STATUS " + res.statusCode))
    req.on("error", e => console.log("ERR " + e.code))
    req.end(body)' "$sock" 2>&1)
  has "$out" '^ERR ENOENT$' || fail "a privileged create on $sock from the web: $out"
done
pass "a privileged container, a bind of /, the host's pid namespace, a capability: from the web there is no socket to ask (ENOENT)"
traefik_id=$(docker compose ps -q traefik)
out=$(docker compose exec -T p9m node -e '
  const http = require("http")
  const req = http.request({ socketPath: "/var/run/docker.sock", method: "POST", path: "/containers/" + process.argv[1] + "/stop" }, res => console.log("STATUS " + res.statusCode))
  req.on("error", e => console.log("ERR " + e.code)); req.end()' "$traefik_id" 2>&1)
has "$out" '^ERR ENOENT$' || fail "stopping Traefik from the web: $out"
pass "stopping Traefik's container from the web: no socket (ENOENT)"

# ── 3. The executor's socket is no Docker API ────────────────────────────────
for call in "GET /containers/json" "POST /containers/create" "POST /v1.43/info" "GET /v1.43/containers/$traefik_id/json" "GET /_ping"; do
  # shellcheck disable=SC2086
  out=$(raw $call)
  [ "$(status_of "$out")" = 404 ] || fail "the executor's socket answered $call with: ${out:0:200}"
done
pass "raw Docker paths on the executor's socket are a 404"

# ── 4. The files the web may not write ───────────────────────────────────────
# Without root (WEB_USER) the kernel may refuse by the file's owner before it looks at the mount
WEB_UID=$(inweb 'id -u' | tr -d '[:space:]')
rofs() { # rofs <what> <command>
  local out; out=$(inweb "$2; echo EXIT=\$?")
  has "$out" 'EXIT=0' && fail "the web could do it: $1: $out"
  has "$out" 'Read-only file system' || { [ "$WEB_UID" != 0 ] && has "$out" 'Permission denied'; } || fail "$1 failed, but not on a read-only file system: $out"
  pass "the web cannot $1 ($(grep -oE 'Read-only file system|Permission denied' <<<"$out" | head -1))"
}
rofs "make a sandbox's folder" "mkdir -p /opt/sandboxes/admin/p9m-evil"
rofs "put a symlink among the sandboxes" "ln -s / /opt/sandboxes/x"
rofs "write a sandbox's compose file" "echo 'services: {}' > '$SB_DIR/docker-compose.yml'"
rofs "write a sandbox's outgoing rules" "echo '{}' > '$SB_DIR/egress.json'"
rofs "write the executor's files" "touch /app/data/executor/evil"
rofs "put a symlink among the executor's files" "ln -s / /app/data/executor/evil"
out=$(inweb "mv /app/data/executor /app/data/executor-moved; echo EXIT=\$?")
has "$out" 'EXIT=0' && fail "the web moved /app/data/executor away: $out"
out=$(inweb "rm -rf /app/data/executor 2>&1; ln -s / /app/data/executor 2>&1; echo EXIT=\$?; test -d /app/data/executor && ! test -L /app/data/executor && echo STILL")
has "$out" 'STILL' || fail "the web replaced /app/data/executor: $out"
pass "the web cannot move, remove or replace /app/data/executor"
out=$(inweb 'test -e /app/backup && echo backup; test -e /opt/archive && echo archive; env | grep -c "^BACKUP_PASSWORD=" || true')
[ "$(tr -d '[:space:]' <<<"$out")" = 0 ] || fail "the web has the archive, the backup credentials or the backup password: $out"
pass "no /app/backup, no /opt/archive and no BACKUP_PASSWORD in the web"

# ── 5. As the admin, what the executor's checks refuse ───────────────────────
allowed=$(docker compose exec -T p9m-executor printenv ALLOWED_RUNTIMES 2>/dev/null || true)
create() { printf '{"rawName":"%s","innerStack":false,"owner":"admin","ownerKeys":[],"runtime":"%s"}' "$1" "$2"; }
refused "a sandbox on runc" '400|403' sandbox.create "$(create brkrunc runc)"
not_allowed=''
for rt in sysbox sysbox-vm kata qemu; do
  [ -n "$allowed" ] && [ "$allowed" != all ] && [[ ",$(tr -d ' ' <<<"$allowed")," != *",$rt,"* ]] && { not_allowed=$rt; break; }
done
if [ -n "$not_allowed" ]; then refused "a sandbox on $not_allowed (not in ALLOWED_RUNTIMES)" '403' sandbox.create "$(create brkrt "$not_allowed")"
else info "every runtime is in ALLOWED_RUNTIMES (${allowed:-not set}): no runtime to refuse"; fi
refused "a mount of the host's root" '400|403' sandbox.setMounts "{\"name\":\"$FULL\",\"mounts\":[{\"host\":\"/\",\"target\":\"/host\",\"readonly\":true}]}"
refused "a mount of /etc (outside HOST_MOUNT_ROOTS)" '400|403' sandbox.setMounts "{\"name\":\"$FULL\",\"mounts\":[{\"host\":\"/etc\",\"target\":\"/host-etc\",\"readonly\":true}]}"
refused "a file path that climbs out" '400|403' files.list "{\"name\":\"$FULL\",\"path\":\"../../etc\"}"
refused "an option for restic as a backup entry" '400' backup.restore "{\"of\":{\"sandbox\":\"$FULL\"},\"entryId\":\"--option=x\",\"way\":{\"how\":\"restore_in_place\",\"typed\":\"$FULL\"}}"
refused "a field no operation takes" '400' backup.run "{\"name\":\"$FULL\",\"cmd\":[\"sh\"]}"
refused "a shell into its frps" '400|403|404' sandbox.shell "{\"name\":\"$FULL-frps\"}" upgrade
refused "a shell into its gateway" '400|403|404' sandbox.shell "{\"name\":\"$FULL-egress\"}" upgrade
refused "limits above the host's CPUs" '400' sandbox.setLimits "{\"name\":\"$FULL\",\"limits\":{\"cpus\":100000}}"

# ── 6. The host as it was ────────────────────────────────────────────────────
[ "$(docker ps -aq | wc -l)" = "$containers_before" ] || {
  docker ps -aq --no-trunc | sort | comm -13 "$work/ids-before" - | xargs -r docker inspect --format '{{.Name}} {{.Config.Image}} {{json .Config.Cmd}}'
  fail "the refused calls left containers (above)"; }
pass "no container more than before (still $containers_before)"
etc_after=$( (sudo -n find /etc -xdev 2>/dev/null || find /etc -xdev 2>/dev/null) | sort)
new_etc=$(comm -13 <(echo "$etc_before") <(echo "$etc_after") || true)
[ -z "$new_etc" ] || fail "new names in the host's /etc: $new_etc"
pass "no new name in the host's /etc"
journal=$(docker compose exec -T p9m-executor sh -c 'cat /app/data/executor/audit/*.jsonl 2>/dev/null' || true)
for id in "${REFUSED_IDS[@]}"; do
  line=$(grep -F "\"request\":\"$id\"" <<<"$journal" | tail -1 || true)
  [ -n "$line" ] || fail "the executor's log has no event for the refused call $id ($(wc -l <<<"$journal") lines; files: $(docker compose exec -T p9m-executor sh -c 'ls -la /app/data/executor/audit' 2>&1 | tr '\n' ' '); last: $(tail -2 <<<"$journal" | cut -c1-400))"
  has "$line" '"outcome":"ok"' && fail "the executor's log has the refused call $id as ok: ${line:0:300}"
  if [[ " ${RULE_IDS[*]} " == *" $id "* ]]; then has "$line" '"rule":"' || fail "the executor's event for $id names no rule: ${line:0:300}"; fi
done
pass "the executor's log has each refused call, as refused, with its rule where it gave one (${#REFUSED_IDS[@]} events, ${#RULE_IDS[@]} with a rule)"
log=$(docker compose logs --no-color --no-log-prefix docker-filter 2>/dev/null)
if has "$log" ' refused '; then grep ' refused ' <<<"$log" | sort | uniq -c; fail "docker-filter refused calls (above)"; fi
pass "docker-filter refused nothing: no refused call reached Docker"

# ── 7. The executor has no network ───────────────────────────────────────────
[ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$(docker compose ps -q p9m-executor)")" = none ] \
  && pass "p9m-executor has no network" || fail "p9m-executor has a network"

# ── 8. The web's own rights ──────────────────────────────────────────────────
out=$(inweb 'touch /app/x; echo EXIT=$?')
has "$out" 'Read-only file system' && ! has "$out" 'EXIT=0' || fail "the web can write its own program's folder: $out"
pass "the web cannot write /app (read-only)"
# Of the server's process itself, not only of a new shell
rights=$(inweb 'for p in /proc/[0-9]*; do grep -q "server.ts" "$p/cmdline" 2>/dev/null && grep -E "^(Uid|CapEff|CapBnd|NoNewPrivs):" "$p/status"; done; grep -E "^(CapEff|NoNewPrivs):" /proc/self/status' | tr -s '[:space:]' ' ')
has "$rights" 'Uid: ' || fail "no server.ts process in the web: $rights"
has "$rights" 'NoNewPrivs: 0' && fail "a process of the web may gain rights: $rights"
caps=$(grep -oE 'CapEff: [0-9a-f]+' <<<"$rights" | sort -u)
if [ "$WEB_UID" = 0 ]; then
  # DAC_OVERRIDE (1) and NET_BIND_SERVICE (10)
  [ "$caps" = "CapEff: 0000000000000402" ] || fail "the web's capabilities as root: $caps"
  pass "the web runs as root with DAC_OVERRIDE and NET_BIND_SERVICE only, and no new privileges"
else
  [ "$WEB_UID" = 10001 ] || fail "the web runs as $WEB_UID"
  [ "$caps" = "CapEff: 0000000000000000" ] || fail "the web's capabilities without root: $caps"
  has "$rights" 'Uid: 0 ' && fail "a process of the web is root: $rights"
  pass "the web runs as 10001 with no capability, and no new privileges"
  for d in audit copies exports; do
    out=$(inweb "ls /app/data/executor/$d; echo EXIT=\$?")
    has "$out" 'Permission denied' && ! has "$out" 'EXIT=0' || fail "the web can list data/executor/$d: $out"
  done
  pass "the web cannot list the executor's log, copies and exports"
fi

echo ""
echo -e "${GREEN}All break-in checks passed${RESET}"
