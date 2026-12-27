#!/usr/bin/env bash
# Integration test: a break-in into the web service (p9m) is not root on the host, and it is nobody else
# (docs/security.md, "The executor" and "The login service"). From a shell in the web's container:
#   1. there is no Docker socket and no Docker;
#   2. docker-filter's attacks (tests/docker-filter.sh) have no socket to go to;
#   3. the executor's socket is no Docker API: raw Docker paths are a 404;
#   4. the sandboxes' folders, their compose files and the executor's files cannot be written; the archive, the
#      backup credentials and the backup password are not there;
#   5. the four secrets that make a sign-in are nowhere it can read, nor the login service's lists, its key and its
#      scripts' socket, nor a sandbox's private SSH key;
#   6. without a proof from the login service nobody is asked for: no shell, file, key, delete or create, whoever the call
#      says it is; what Purgatorium does by itself (a system task) is held to its few operations, and to the owner's
#      limit; a proof caught from a request is over after a minute;
#   7. as the admin, with a proof, what the executor's checks refuse is refused: a runtime that is not allowed, a host
#      folder outside HOST_MOUNT_ROOTS, a path that climbs out, an option for restic, a field no operation takes, a shell
#      into a helper container, limits above the host's;
#   8. the host is as it was: no container more, no new name in /etc; the executor's log names each refusal's rule,
#      and docker-filter refused nothing;
#   9. the executor has no network;
#  10. the web cannot change its own program, is not root, has no capability, and cannot even list the executor's log;
#  11. a token and an SSH key written into data/ do not count after docker compose up -d;
#  12. a sandbox's own Docker: no client key can be read, port 2376 takes nobody without one, and what the web carries there
#      is no text it could read; the list of apps has no environment and no foreign label; the reader's socket for the web
#      takes no question, and from a shell in p9m-inner itself there is nothing to go to;
#  13. with a login service that does not start the web starts, a visit wakes a sandbox and signing in is a 503; once it
#      runs all is well without a restart of the web.
# It sets secrets of its own and a quota of one in .env, and puts .env back at the end.
#
# Run it from the root of the checkout the stack runs from (its .env names the compose files, COMPOSE_FILE).
# Usage: P9M_TOKEN=… bash tests/break-in.sh
# Env vars (optional): P9M_API (http://localhost:8081), HOST_DOMAIN (lvh.me), TRAEFIK_URL (http://localhost)

set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

P9M_API="${P9M_API:-http://localhost:8081}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
[ -f .env ] && [ -f docker-compose.yml ] || fail "run this from the root of the checkout the stack runs from"
[ -n "$(docker compose ps -q p9m-login)" ] || fail "no p9m-login container: the docker-compose.yml of 0.26.0 or later runs one"
for f in access-tokens.json ssh-keys.json; do ! sudo test -e "data/$f" || fail "data/$f is there already: this test writes one of its own, and deletes it"; done

hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
id=$(hex 3)
# The server names the sandboxes: set once they are made. The admin's is FULL (NAME without the prefix)
NAME= FULL=
# A user's two sandboxes, one more than may run (SANDBOX_QUOTA below)
USER_MAIL="break-in-$id@example.com"
ASLEEP= AWAKE=
RUN="break-in-$$-$RANDOM"
work=$(mktemp -d)
cp .env "$work/env"
STACK_TOKEN=$P9M_TOKEN

api_up() { for _ in $(seq 1 90); do curl -sf -m 5 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes" && return 0; sleep 2; done; return 1; }
cleanup() {
  local r=$? n code left made
  set +e
  # The sandboxes this run made, as their creates' answers named them
  made=$(cat "$work"/*.name 2>/dev/null)
  info "cleanup: .env put back"
  docker compose exec -T p9m rm -f /app/data/access-tokens.json /app/data/ssh-keys.json 2>/dev/null
  cp "$work/env" .env; P9M_TOKEN=$STACK_TOKEN
  docker compose up -d --wait >/dev/null 2>&1 || docker compose up -d --wait || r=1
  api_up || r=1
  [ -z "${scoped:-}" ] || curl -s -m 30 -o /dev/null -X DELETE -H "Authorization: Bearer $scoped" "$P9M_API/tokens/self"
  for n in $made; do
    code=$(curl -s -m 600 -o /dev/null -w '%{http_code}' -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$n")
    case "$code" in 2*|404) ;; *) echo -e "${RED}FAIL${RESET}: cleanup: deleting $n answered ${code:-nothing}" >&2; r=1;; esac
  done
  for n in $made; do
    for _ in $(seq 1 60); do left=$(docker ps -aq --filter "label=com.docker.compose.project=$n"); [ -z "$left" ] && break; sleep 2; done
    [ -z "$left" ] || { echo -e "${RED}FAIL${RESET}: cleanup: containers of $n are left: $left" >&2; r=1; }
  done
  rm -rf "${work:?}"
  exit "$r"
}
trap cleanup EXIT
has() { grep -q -- "$2" <<<"$1"; }

# A shell command in the web's container; its output and its exit code
inweb() { docker compose exec -T p9m sh -c "$1" 2>&1; }
# The calls on the executor's socket, or for login:<operation> the login service's, from the web's container. On stdin:
# ADMIN_TOKEN, a proof caught earlier, a user's session, the admin's, the user's token for one sandbox, the admin's signed SSH keys; then a
# call a line, its fields apart by tabs: who, what is expected (statuses, then : and a part of the answer, and after each
# !! what must not be in it), the operation, its arguments, in words. who: admin (by ADMIN_TOKEN), browser (the admin, signed in), user, scoped (with a proof of now, as a request of theirs gets one), none, claimed
# (the call says it is the admin, as before 0.26.0), forged (the admin's proof, its signature changed), changed (the user's,
# saying it is the admin's), keys (the signed SSH keys as a proof), caught, or system:<task>
cat > "$work/calls.js" <<'EOF'
const http = require('http')
const [run, first] = process.argv.slice(1)
const ask = (socketPath, path, headers, body) => new Promise(done => {
  const req = http.request({ socketPath, method: 'POST', path, headers: { 'content-type': 'application/json', ...headers } }, res => {
    let t = ''
    res.on('data', c => { t += c })
    res.on('end', () => done({ status: res.statusCode, text: t }))
  })
  // A shell: open it is, and closed again
  req.on('upgrade', (res, socket) => { socket.destroy(); done({ status: res.statusCode, text: 'a shell' }) })
  req.on('error', e => done({ status: 0, text: e.message }))
  req.end(body)
})
let text = ''
process.stdin.on('data', c => { text += c }).on('end', async () => {
  const [token, caught, session, adminSession, scoped, keys, ...calls] = text.split('\n')
  const LOGIN = '/run/p9m-login/login.sock'
  const proof = async of => JSON.parse((await ask(LOGIN, '/v1/prove', {}, JSON.stringify(of))).text).proof
  const admin = () => proof({ authorization: `Bearer ${token}` })
  const user = () => proof({ session })
  const asAdmin = p => { const i = p.lastIndexOf('.'); return JSON.stringify({ ...JSON.parse(p.slice(0, i)), sub: 'admin', role: 'admin' }) + p.slice(i) }
  const other = p => { const i = p.lastIndexOf('.') + 20; return p.slice(0, i) + (p[i] === 'A' ? 'B' : 'A') + p.slice(i + 1) }
  let n = Number(first)
  for (const line of calls.filter(Boolean)) {
    const [who, want, op, args, what] = line.split('\t')
    const p = who === 'admin' ? await admin() : who === 'browser' ? await proof({ session: adminSession }) : who === 'user' ? await user() : who === 'scoped' ? await proof({ authorization: `Bearer ${scoped}` })
      : who === 'forged' ? other(await admin()) : who === 'changed' ? asAdmin(await user()) : who === 'keys' ? keys : who === 'caught' ? caught : null
    const by = p !== null ? { 'x-p9m-proof': p }
      : who === 'claimed' ? { 'x-p9m-principal': JSON.stringify({ sub: 'admin', role: 'admin', via: 'admin-token' }) }
      : who === 'none' ? {}
      : { 'x-p9m-principal': JSON.stringify({ sub: 'system', role: 'system', via: 'system', task: who.slice('system:'.length) }) }
    const id = `${run}-${++n}`
    const [part, ...never] = want.includes(':') ? want.slice(want.indexOf(':') + 1).split('!!') : ['']
    const shell = op === 'sandbox.shell' || op === 'inner.shell'
    const login = op.startsWith('login:')
    const r = login ? await ask(LOGIN, `/v1/${op.slice(6)}`, {}, p === null ? args : JSON.stringify({ ...JSON.parse(args), proof: p }))
      : await ask('/run/p9m-executor/executor.sock', `/v1/${op}`, { ...by, 'x-p9m-request': id, ...(shell ? { connection: 'Upgrade', upgrade: 'p9m-shell', 'x-p9m-args': args } : {}) }, shell ? undefined : args)
    const cut = want.includes(':') ? want.indexOf(':') : want.length
    const right = new RegExp(`^(${want.slice(0, cut)})$`).test(String(r.status)) && r.text.includes(part) && !never.some(t => r.text.includes(t))
    let said = r.text
    try { said = JSON.parse(r.text).message ?? r.text } catch { /* as it is */ }
    if (op === 'inner.keys' && r.status === 200) said = '(the keys)'
    // Not looked for in the executor's log: a call of nobody's, whose events are limited there
    const logged = !login && ['admin', 'browser', 'user', 'scoped'].includes(who) || (who.startsWith('system:') && r.status !== 400)
    console.log([right ? 'ok' : 'BAD', logged && r.status >= 400 ? id : '-', r.text.includes('"ExecutorError"') ? 'rule' : '-', what, `${r.status} ${said.replace(/\s+/g, ' ').slice(0, 300)}`].join('\t'))
  }
})
EOF
n=0; caught='' session='' admin_session='' scoped='' owner_keys=''
REFUSED_IDS=() RULE_IDS=()
# line <who> <expected> <operation> <arguments> <in words>: a call for the next `calls`
line() { printf '%s\t%s\t%s\t%s\t%s\n' "$@" >> "$work/calls"; }
# calls <what they show>: makes the calls of `line`, each answered as expected
calls() {
  local out ok rid rule what answer count
  count=$(wc -l < "$work/calls")
  out=$({ printf '%s\n' "$P9M_TOKEN" "$caught" "$session" "$admin_session" "$scoped" "$owner_keys"; cat "$work/calls"; } | docker compose exec -T p9m node -e "$(cat "$work/calls.js")" "$RUN" "$n" 2>"$work/calls-err") || fail "the calls from the web's container: $out $(tail -5 "$work/calls-err")"
  n=$((n + count))
  [ "$(grep -cE $'^(ok|BAD)\t' <<<"$out")" = "$count" ] || fail "$1: not every call was answered: $(tail -5 <<<"$out") $(tail -5 "$work/calls-err")"
  while IFS=$'\t' read -r ok rid rule what answer; do
    [ "$ok" = ok ] || fail "$what: $answer"
    [ "$rid" = - ] || REFUSED_IDS+=("$rid")
    # The executor's own refusal: its event must name the rule too
    [ "$rid" = - ] || [ "$rule" = - ] || RULE_IDS+=("$rid")
    info "$what: ${answer:0:160}"
  done <<<"$out"
  : > "$work/calls"
  pass "$1 ($count calls)"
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
state() { docker inspect --format '{{.State.Status}}' "$1" 2>/dev/null || true; }
api() { curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$P9M_API$2" "${@:3}" || true; }
app() { curl -s -m 10 -H "Host: $NAME-inner-http-echo-port5678.$HOST_DOMAIN" "$TRAEFIK_URL/" 2>/dev/null | head -c 5 || true; }
wait_app() { local t; t=$(date +%s); until [ "$(app)" = hello ]; do [ $(( $(date +%s) - t )) -lt "$1" ] || return 1; sleep 2; done; }

echo ""
echo "=== Break-in into the web service ==="

# Secrets that nothing else can look like (the workflow's ADMIN_TOKEN is abc123), and one running sandbox a user
P9M_TOKEN=$(hex 32)
PASSWORD=$(hex 24); SECRET=$(hex 32); CLIENT=$(hex 24)
{ grep -vE '^(ADMIN_TOKEN|ADMIN_PASSWORD|ADMIN_LOGIN|SESSION_SECRET|SANDBOX_QUOTA|SANDBOX_QUOTA_MAX|OIDC_[A-Z_]+)=' "$work/env" || true
  printf 'ADMIN_TOKEN=%s\nADMIN_PASSWORD=%s\nADMIN_LOGIN=on\nSESSION_SECRET=%s\nOIDC_CLIENT_SECRET=%s\nSANDBOX_QUOTA=1\n' "$P9M_TOKEN" "$PASSWORD" "$SECRET" "$CLIENT"
} > .env
cp .env "$work/env-run"
docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d with this test's secrets"; }
api_up || fail "the API does not answer with this test's secrets"

# make <whose> <owner> <template>: its answer holds keys, so only a refusal's is kept; the name it gives goes to
# $work/<whose>.name
make() {
  local code
  code=$(curl -s -m 600 -o "$work/$1.made" -w '%{http_code}' -X POST -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' \
    -d "{\"owner\":\"$2\",\"template\":\"$3\",\"idle_timeout\":\"2h\"}" "$P9M_API/sandboxes" || true)
  if [ "$code" = 201 ] && name_of "$(cat "$work/$1.made")" > "$work/$1.name"; then echo 201 > "$work/$1.made"
  else
    rm -f "$work/$1.name"
    [ "$code" != 201 ] || : > "$work/$1.made"   # it holds keys: never printed
    echo " ($code)" >> "$work/$1.made"
    case "$code" in 4*) ;; *) unnamed "the $1 sandbox ($code)";; esac
  fi
}
made() { [ "$(cat "$work/$1.made")" = 201 ] || fail "POST /sandboxes ($1): $(head -c 400 "$work/$1.made")"; }
make admin admin starter & make asleep "$USER_MAIL" empty & wait
made admin; made asleep
FULL=$(cat "$work/admin.name") ASLEEP=$(cat "$work/asleep.name")
NAME=${FULL#p9m-}
code=$(api POST "/sandboxes/$ASLEEP/stop"); [ "$code" = 200 ] || fail "putting $ASLEEP to sleep: $code $(head -c 300 "$work/body")"
make awake "$USER_MAIL" empty; made awake
AWAKE=$(cat "$work/awake.name")
wait_app 180 || fail "the app of $FULL never answered"
echo break-in | sbx -i "$FULL" sh -c 'cat > /root/break-in.txt' || fail "no file could be put into $FULL"
pass "created $FULL (the admin's), $ASLEEP and $AWAKE (a user's, who may run one)"
# A proof as a request of the admin's brings it into the web: whoever is in there can keep it
prove() { docker compose exec -T p9m node -e '
  let t = ""; process.stdin.on("data", c => { t += c }).on("end", () => {
    const req = require("http").request({ socketPath: "/run/p9m-login/login.sock", method: "POST", path: "/v1/" + process.argv[1], headers: { "content-type": "application/json" } }, res => {
      let a = ""; res.on("data", c => { a += c }); res.on("end", () => console.log(a)) })
    req.on("error", e => { console.error(e.message); process.exit(1) }); req.end(t) })' "$1"; }
caught=$(jq -nc --arg t "$P9M_TOKEN" '{authorization: ("Bearer " + $t)}' | prove prove | jq -r .proof)
caught_at=$(date +%s)
[ "${#caught}" -gt 90 ] || fail "no proof from the login service"
line caught 200 sandbox.state "{\"name\":\"$FULL\"}" "the caught proof, at once"
calls "a proof caught from a request works at first"
SB_DIR=$(inweb "ls -d /opt/sandboxes/*/$FULL | head -1")
[ -n "$SB_DIR" ] && [[ "$SB_DIR" == /opt/sandboxes/* ]] || fail "the web does not see $FULL's folder: $SB_DIR"

containers_before=$(docker ps -aq | wc -l)
docker ps -aq --no-trunc | sort > "$work/ids-before"
docker ps -a --no-trunc --format '{{.ID}} {{.Names}} {{.Image}} {{.Status}}' > "$work/names-before"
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
# Without root the kernel may refuse by the file's owner before it looks at the mount
rofs() { # rofs <what> <command>
  local out; out=$(inweb "$2; echo EXIT=\$?")
  has "$out" 'EXIT=0' && fail "the web could do it: $1: $out"
  has "$out" 'Read-only file system' || has "$out" 'Permission denied' || fail "$1 failed, but not on a read-only file system: $out"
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

# ── 5. What would make it somebody else ──────────────────────────────────────
# Texts that are looked for come on stdin: nothing of them in this process's own environment or arguments
cat > "$work/find.js" <<'EOF'
const fs = require('fs')
let text = ''
process.stdin.on('data', c => { text += c }).on('end', () => {
  const values = text.split('\n').filter(Boolean).map(l => { const i = l.indexOf('='); return [l.slice(0, i), Buffer.from(l.slice(i + 1))] })
  let read = 0
  const look = f => {
    let data
    try { data = fs.readFileSync(f) } catch { return }
    read++
    for (const [name, v] of values) if (data.includes(v)) console.log(`FOUND ${name} ${f}`)
  }
  const walk = d => {
    let all
    try { all = fs.readdirSync(d, { withFileTypes: true }) } catch { return }
    for (const e of all) e.isDirectory() ? walk(`${d}/${e.name}`) : e.isFile() && look(`${d}/${e.name}`)
  }
  for (const d of ['/app/data', '/run', '/tmp', '/opt/sandboxes']) walk(d)
  for (const p of fs.readdirSync('/proc').filter(p => /^[0-9]+$/.test(p))) for (const f of ['environ', 'cmdline']) look(`/proc/${p}/${f}`)
  console.log(`READ ${read}`)
})
EOF
# look_for [service]: in the web's container, or another one's
look_for() { docker compose exec -T "${1:-p9m}" node -e "$(cat "$work/find.js")" 2>&1; }
# A line of each key, which stands in for the whole: the sandbox's Docker client key, and the one that signs the registry's tokens
CLIENT_KEY=$(docker compose exec -T p9m-executor sh -c "sed -n 2p /opt/sandboxes/*/$FULL/certs/client/key.pem" | tr -d '[:space:]')
REGISTRY_KEY=$(docker compose exec -T p9m-executor sed -n 2p /run/p9m-registry-key/registry-auth.key | tr -d '[:space:]')
[ "${#CLIENT_KEY}" -ge 40 ] && [ "${#REGISTRY_KEY}" -ge 40 ] || fail "no line of the keys to look for"
# secrets <control>: what is looked for, on stdin
secrets() { printf '%s=%s\n' control "$1" ADMIN_TOKEN "$P9M_TOKEN" ADMIN_PASSWORD "$PASSWORD" SESSION_SECRET "$SECRET" OIDC_CLIENT_SECRET "$CLIENT" CLIENT_KEY "$CLIENT_KEY" REGISTRY_KEY "$REGISTRY_KEY"; }
# The search as root in the executor, where the client key is: it is found there
out=$(secrets none | look_for p9m-executor)
has "$out" "^FOUND CLIENT_KEY .*/$FULL/certs/client/key.pem$" && has "$out" '^FOUND REGISTRY_KEY /run/p9m-registry-key/' || fail "the search does not find the keys where they are: $(grep '^READ' <<<"$out")"
# That the search finds what is there: a value of its own, in a file and in a process's environment
control=$(hex 24)
docker compose exec -T -e "CONTROL=$control" p9m sh -c 'printf %s "$CONTROL" > /tmp/control; sleep 60; rm -f /tmp/control' &
for _ in $(seq 1 20); do inweb 'test -s /tmp/control' >/dev/null && break; sleep 0.5; done
out=$(secrets "$control" | look_for)
has "$out" '^FOUND control /tmp/control$' && has "$out" '^FOUND control /proc/[0-9]*/environ$' || fail "the search does not find what was put there for it: $out"
found=$(grep '^FOUND ' <<<"$out" | grep -v '^FOUND control ' || true)
[ -z "$found" ] || fail "the web can read a secret that is not its own: $found"
pass "ADMIN_TOKEN, ADMIN_PASSWORD, SESSION_SECRET, OIDC_CLIENT_SECRET, the sandbox's Docker client key and the registry's signing key are in no file, environment or command line it can read ($(sed -n 's/^READ //p' <<<"$out") read)"
# The tmpfs over it has the mode of the folder below (0700) and is root's: the web cannot even list it, so root is asked
# whether it is empty. The last mount on a path is the one that is seen
out=$(inweb "awk '\$5 == \"/app/data/login\" { t = \$0; sub(/.* - /, \"\", t) } END { print t }' /proc/self/mountinfo")
[[ "$out" == "tmpfs "* ]] || fail "no tmpfs is over data/login in the web: '$out'"
out=$(docker compose exec -T -u 0 p9m sh -c 'ls -A /app/data/login && echo END' 2>&1) || fail "root in the web's container cannot list data/login: $out"
[ "$out" = END ] || fail "the web's container has something of the login service's in data/login: $out"
out=$(inweb 'cat /app/data/login/access-tokens.json >/dev/null 2>&1 && echo READ; ls -d /run/p9m-login-key /run/p9m-login-scripts 2>/dev/null; echo END')
[ "$out" = END ] || fail "the web sees something of the login service's: $out"
sudo test -s data/login/access-tokens.json || fail "data/login has no list: nothing was hidden"
pass "an empty tmpfs is over data/login in the web; the public key's volume and the scripts' socket are not there"
out=$(inweb 'for f in /opt/sandboxes/*/*/ssh-key; do test -e "$f" || continue; echo "THERE $f"; cat "$f" >/dev/null 2>&1 && echo "READ $f"; done; echo END')
has "$out" "^THERE .*/$FULL/ssh-key$" || fail "no generated key among the sandboxes' files: $out"
if has "$out" '^READ '; then fail "the web can read a sandbox's private key: $out"; fi
pass "no sandbox's private SSH key can be read"

# ── 6. Nobody without a proof ────────────────────────────────────────────────
ssh-keygen -q -t ed25519 -N '' -C break-in -f "$work/id" < /dev/null
key=$(cat "$work/id.pub")
# The admin's own SSH keys as the login service signs them, for a minute: what a create has to come with
sign_keys() { owner_keys=$(prove sshKeys.signed <<<'{"owner":"admin"}' | jq -r .); [ "${#owner_keys}" -gt 90 ] || fail "no signed list of the admin's SSH keys from the login service"; }
sign_keys
# A user's browser session, the admin's, and the user's token for one of their sandboxes. The sessions are made here, with
# this test's SESSION_SECRET: the stack has no provider to sign them in
b64() { base64 -w0 | tr '+/' '-_' | tr -d '='; }
at=$(date +%s)
session_of() {
  local s
  s=$(jq -ncj --arg s "$1" --arg r "$2" --arg i "$(hex 16)" --argjson t "$at" '{sub: $s, role: $r, exp: ($t + 3600), seen: $t, id: $i, iat: ($t * 1000)}' | b64)
  printf '%s.%s' "$s" "$(printf '%s' "$s" | openssl dgst -sha256 -hmac "$SECRET" -binary | b64)"
}
session=$(session_of "$USER_MAIL" user)
admin_session=$(session_of admin admin)
admin_proof=$(jq -nc --arg t "$P9M_TOKEN" '{authorization: ("Bearer " + $t)}' | prove prove | jq -r .proof)
scoped=$(jq -nc --arg p "$admin_proof" --arg s "$AWAKE" --arg o "$USER_MAIL" '{proof: $p, name: "break-in-scoped", expiresIn: "30d", sandbox: $s, owner: $o}' | prove tokens.create | jq -r .token)
[[ "$scoped" == p9m_* ]] || fail "no token for $AWAKE with the admin's proof"
# create <name or ""> <runtime>: the executor names a new sandbox; a name only where the call is refused before that
create() { jq -nc --arg n "$1" --arg r "$2" --arg k "$owner_keys" '(if $n == "" then {} else {rawName: $n} end) + {innerStack: false, owner: "admin", ownerKeys: $k, runtime: $r}'; }
on() { jq -nc --arg n "$1" --argjson more "${2:-{\}}" '{name: $n} + $more'; }
SHELL_ARGS=$(on "$FULL" '{"cols":80,"rows":24}')
INNER_SHELL_ARGS=$(on "$FULL" '{"container":"marks","cols":80,"rows":24}')
LOGS_ARGS=$(on "$FULL" '{"container":"marks","tail":10,"follow":false}')
# A container with something in its log, its environment and its labels: only the title is for the web's own rounds
TITLE="title$(hex 8)"; MARK_ENV="env$(hex 8)"; MARK_LABEL="label$(hex 8)"; MARK_LOG="log$(hex 8)"
sbx "$FULL" docker run -d --name marks -e "MARK=$MARK_ENV" -l "p9m.title=$TITLE" -l "org.example.mark=$MARK_LABEL" ghcr.io/csakaszamok/alpine:3.22 sh -c "echo $MARK_LOG; exec sleep 86400" >/dev/null || fail "no container could be started in $FULL"
out=$(sbx "$FULL" docker inspect marks)
has "$out" "$MARK_ENV" && has "$out" "$MARK_LABEL" || fail "the container has no marks: that they are not found would show nothing"
READ_ARGS=$(on "$FULL" '{"path":"/root/break-in.txt"}')
KEY_ARGS=$(jq -nc --arg n "$FULL" --arg k "$key" --arg o "$owner_keys" '{name: $n, key: $k, ownerKeys: $o}')
REMOVE_ARGS=$(on "$FULL" '{"archive":false}')
# The same calls with a proof: it is the proof that the others lack
line browser 101 sandbox.shell "$SHELL_ARGS" "the admin's shell, with a proof of their browser session"
line admin "403:only from a browser session" sandbox.shell "$SHELL_ARGS" "the admin's shell, with a proof of ADMIN_TOKEN"
line admin "403:only from a browser session" inner.shell "$INNER_SHELL_ARGS" "a shell in a container of the sandbox, with a proof of ADMIN_TOKEN"
line admin 200 files.readText "$READ_ARGS" "the admin reads a file, with a proof"
line browser 101 inner.shell "$INNER_SHELL_ARGS" "a shell in a container of the sandbox, with a proof of their browser session"
line admin "200:$MARK_LOG" inner.logs "$LOGS_ARGS" "the admin reads a container's log, with a proof"
line admin '200:"name":"marks"' inner.containers "$(on "$FULL")" "the admin lists the containers, with a proof"
line admin '200:PRIVATE KEY' inner.keys "$(on "$FULL")" "the admin gets the sandbox's Docker keys, with a proof"
calls "with a proof the admin gets a file, a log, a list and the Docker keys, and signed in with a browser a shell"
before=$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$FULL")
for who in "none|missing|no proof" "claimed|missing|a call that says it is the admin" "forged|signature|a proof with another signature"; do
  IFS='|' read -r by why words <<<"$who"
  line "$by" "401:proof: $why" sandbox.shell "$SHELL_ARGS" "a shell, with $words"
  line "$by" "401:proof: $why" files.readText "$READ_ARGS" "reading a file, with $words"
  line "$by" "401:proof: $why" sandbox.addExtraKey "$KEY_ARGS" "an SSH key more, with $words"
  line "$by" "401:proof: $why" sandbox.generatedKey "$(on "$FULL")" "the generated SSH key, with $words"
  line "$by" "401:proof: $why" sandbox.remove "$REMOVE_ARGS" "deleting the sandbox, with $words"
  line "$by" "401:proof: $why" sandbox.create "$(create "brkno$id" sysbox)" "a new sandbox, with $words"
  line "$by" "401:proof: $why" inner.shell "$INNER_SHELL_ARGS" "a shell in a container, with $words"
  line "$by" "401:proof: $why" inner.logs "$LOGS_ARGS" "a container's log, with $words"
  for op in inner.keys inner.containers inner.volumes; do line "$by" "401:proof: $why" "$op" "$(on "$FULL")" "$op, with $words"; done
done
calls "without a proof of the login service's every call is refused"
[ "$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$FULL")" = "$before" ] || fail "$FULL is not the one of before, or was restarted"
[ "$(state "$FULL")" = running ] || fail "$FULL does not run any more"
[ -z "$(docker ps -aq --filter "label=com.docker.compose.project=p9m-brkno$id")" ] || fail "a sandbox was made without a proof"
pass "the sandbox is still there and runs, and no other was made"

# A proof of somebody's is good for what they may reach, as it was signed, and for nothing else
AWAKE_ARGS=$(on "$AWAKE")
line user 200 sandbox.state "$AWAKE_ARGS" "the user's sandbox, as the user"
line scoped 200 sandbox.state "$AWAKE_ARGS" "the token's sandbox, with the token"
line user 200 sandbox.state "$(on "$ASLEEP")" "the user's other sandbox, as the user"
line scoped "404:Sandbox not found" sandbox.state "$(on "$ASLEEP")" "the user's other sandbox, with the token for one"
for who in "user|the user's proof" "scoped|the token's proof"; do
  IFS='|' read -r by words <<<"$who"
  line "$by" "404:Sandbox not found" sandbox.shell "$SHELL_ARGS" "a shell into the admin's sandbox, with $words"
  line "$by" "404:Sandbox not found" files.readText "$READ_ARGS" "a file of the admin's sandbox, with $words"
  line "$by" "404:Sandbox not found" sandbox.generatedKey "$(on "$FULL")" "the SSH key of the admin's sandbox, with $words"
  line "$by" "404:Sandbox not found" sandbox.remove "$REMOVE_ARGS" "deleting the admin's sandbox, with $words"
  line "$by" "404:Sandbox not found" inner.shell "$INNER_SHELL_ARGS" "a shell in a container of the admin's sandbox, with $words"
  line "$by" "404:Sandbox not found" inner.logs "$LOGS_ARGS" "a log of the admin's sandbox, with $words"
  for op in inner.apps inner.keys inner.containers inner.volumes; do line "$by" "404:Sandbox not found" "$op" "$(on "$FULL")" "$op of the admin's sandbox, with $words"; done
done
line changed "401:proof: signature" files.readText "$READ_ARGS" "a file, with the user's proof changed to say admin"
line changed "401:proof: signature" sandbox.shell "$SHELL_ARGS" "a shell, with the user's proof changed to say admin"
line keys "401:proof: wrong use" files.readText "$READ_ARGS" "a file, with the admin's signed SSH keys as the proof"
line keys "401:proof: wrong use" sandbox.shell "$SHELL_ARGS" "a shell, with the admin's signed SSH keys as the proof"
calls "a proof reaches its own sandboxes only, and only as it was signed for that use"
[ "$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$FULL")" = "$before" ] || fail "$FULL is not the one of before, or was restarted"

# The login service itself: nobody is signed in by what is made up, and nothing of anyone's is made or ended
TOKEN_ARGS='{"name":"break-in-forged","expiresIn":"30d","sandbox":null}'
LOGIN_KEY_ARGS=$(jq -nc --arg k "$key" '{key: $k, name: "break-in-forged"}')
GRANT_ARGS='{"for":{"kind":"creator","sandbox":null}}'
# logins <who> <expected> <with what>
logins() {
  line "$1" "$2" login:tokens.create "$TOKEN_ARGS" "a token of the admin's, with $3"
  line "$1" "$2" login:sshKeys.add "$LOGIN_KEY_ARGS" "an SSH key of the admin's, with $3"
  line "$1" "$2" login:grant.make "$GRANT_ARGS" "a sign-in agreed to, with $3"
  line "$1" "$2" login:signOutAll '{}' "signing everyone out, with $3"
}
line none '200:"signedIn":false' login:prove '{}' "a proof for no credential"
line none '200:"signedIn":false' login:prove "{\"authorization\":\"Bearer p9m_$(hex 20)\"}" "a proof for a made-up token"
line none '200:"signedIn":false' login:prove "{\"session\":\"${session%.*}.$(hex 32 | b64)\"}" "a proof for a session signed by nobody"
logins forged '401:"why":"signature"' "a proof with another signature"
logins changed '401:"why":"signature"' "the user's proof changed to say admin"
logins keys '401:"why":"wrong use"' "the admin's signed SSH keys as the proof"
line scoped '401:"why":"limited token"' login:tokens.create "$TOKEN_ARGS" "a token without a limit, with the proof of a limited one"
line user '401:"why":"not an admin"' login:tokens.create "{\"name\":\"break-in-forged\",\"expiresIn\":\"30d\",\"sandbox\":\"$FULL\",\"owner\":\"admin\"}" "a token of the admin's, as the user"
line user 200:null login:signOutAll '{}' "signing everyone out, as the user"
line none '200:"signedIn":true' login:prove "{\"session\":\"$session\"}" "the user's session, after all that"
calls "the login service makes and ends nothing without a proof that is right"
none_made() {
  local code
  code=$(api GET /tokens); [ "$code" = 200 ] || fail "GET /tokens: $code"
  if grep -q break-in-forged "$work/body"; then fail "a token was made $1"; fi
  code=$(api GET /ssh-keys); [ "$code" = 200 ] || fail "GET /ssh-keys: $code"
  if grep -q break-in-forged "$work/body"; then fail "an SSH key was added $1"; fi
}
none_made "without a right proof"

# What Purgatorium does by itself carries no proof: whoever is in the web can say it too, so it may do little
for task in deep-sleep session-watch lock-watch wake tcp egress access audit backup disk hub quota summary web-start events last-seen follow-up registry ssh-keys; do
  line "system:$task" "403:system: $task may not open a shell" sandbox.shell "$SHELL_ARGS" "a shell as the task $task"
  for op in "files.readText $READ_ARGS" "sandbox.addExtraKey $KEY_ARGS" "sandbox.generatedKey $(on "$FULL")" "sandbox.remove $REMOVE_ARGS"; do
    line "system:$task" "403:system: $task may not ${op%% *}" "${op%% *}" "${op#* }" "${op%% *} as the task $task"
  done
  line "system:$task" "403:system: $task may not open a shell" inner.shell "$INNER_SHELL_ARGS" "a shell in a container as the task $task"
  line "system:$task" "403:system: $task may not read logs" inner.logs "$LOGS_ARGS" "a container's log as the task $task"
  for op in inner.keys inner.containers inner.volumes; do line "system:$task" "403:system: $task may not $op" "$op" "$(on "$FULL")" "$op as the task $task"; done
done
calls "no task of Purgatorium's own gets a shell, a file, a log, a key or a delete"
for task in access tcp hub; do line "system:$task" "200:$TITLE!!$MARK_ENV!!$MARK_LABEL" inner.apps "$(on "$FULL")" "the apps as the task $task: their titles, no environment and no foreign label"; done
line system:wake "403:system: wake may not inner.apps" inner.apps "$(on "$FULL")" "the apps as the task wake"
calls "Purgatorium's own rounds see what makes an app, and nothing else of a container"
line "system:made-up" 400 sandbox.state "$(on "$FULL")" "a task that is none"
line "system:access" "403:system: access may not sandbox.start" sandbox.start "$(on "$ASLEEP")" "a start as the task that looks who may open an app"
line "system:wake" "403:it may only take keys away" claudeCode.keys "$(jq -nc --arg n "$FULL" --arg k "$key" '{name: $n, add: {tokenId: "0123456789abcdef", key: $k}, liveTokens: []}')" "a desktop key more as the task wake"
line "system:ssh-keys" "403:it may only take keys away" sandbox.setAuthorizedKeys "$(jq -nc --arg n "$FULL" '{name: $n, ownerKeys: "a.b"}')" "the owner's keys written as the task ssh-keys"
line "system:ssh-keys" "403:it may only take keys away" claudeCode.keys "$(jq -nc --arg n "$FULL" --arg k "$key" '{name: $n, add: {tokenId: "0123456789abcdef", key: $k}, liveTokens: []}')" "a desktop key more as the task ssh-keys"
line "system:wake" "403:system: wake may not egress.change" egress.change "$(on "$FULL" '{"change":{"expire":true}}')" "a change of the outgoing rules as the task wake"
line "system:egress" "403:only expire" egress.change "$(on "$FULL" '{"change":{"allow":{"host":"example.com"}}}')" "an address more as the task egress"
line "system:deep-sleep" "403:only when it is due" sandbox.deepSleep "$(on "$FULL")" "a deep sleep that is not due"
line "system:session-watch" "403:only a user puts another one to sleep" sandbox.start "$(on "$ASLEEP" "{\"sleep\":\"$AWAKE\"}")" "a start that puts another sandbox to sleep"
line "system:follow-up" "403:there is no such restore" sandbox.create "$(create "brkno$id" sysbox)" "a new sandbox as the end of a restore that is none"
line "system:follow-up" "403:no create of it just ended" sandbox.created "$(on "$FULL" '{"ms":1,"incarnation":"00000000-0000-0000-0000-000000000000"}')" "the end of a create that is none"
calls "each task is held to its own operations, and to what it may give them"

# The registry: the executor signs, and the web by itself may only pull
want() { jq -nc --arg r "$1/break-in" --argjson a "$2" --argjson more "${3:-{\}}" '{want: [{repo: $r, actions: $a}]} + $more'; }
PUSH=$(want "$NAME" '["pull","push"]')
for who in "none|missing|no proof" "claimed|missing|a call that says it is the admin" "forged|signature|a proof with another signature"; do
  IFS='|' read -r by why words <<<"$who"
  line "$by" "401:proof: $why" registry.token "$PUSH" "a token to push, with $words"
done
line system:registry "403:without a password it may only pull" registry.token "$PUSH" "a token to push as the task registry"
line system:registry "403:without a password it may only pull" registry.token "$(want "$NAME" '["delete"]')" "a token to delete as the task registry"
line system:registry "403:without a password it may only pull" registry.token '{"want":[],"catalog":true}' "the registry's catalog as the task registry"
line system:access "403:system: access may not registry.token" registry.token "$PUSH" "a token to push as another task"
line system:registry '200:"actions":["pull"]' registry.token "$(want "$NAME" '["pull"]')" "a token to pull, for the scans"
line system:registry '200:"refused":"password"' registry.token "$(want "$NAME" '["push"]' "{\"password\":{\"user\":\"$NAME\",\"password\":\"$(hex 16)\"}}")" "a token to push with a made-up registry password"
line user '200:"access":[]' registry.token "$PUSH" "a token to push into the admin's sandbox's images, as the user"
line scoped '200:"access":[]' registry.token "$(want "${ASLEEP#p9m-}" '["pull","push"]')" "a token to push for the user's other sandbox, with the token for one"
line admin '200:"actions":["pull","push"]' registry.token "$PUSH" "a token to push, with the admin's proof"
calls "no token to push into the registry, or to delete there, without a right proof or password"
out=$(inweb 'ls -d /run/p9m-registry-key /run/p9m-registry-cert /app/data/registry-auth.key 2>/dev/null; for f in /opt/sandboxes/*/*/registry.hash; do test -e "$f" && echo THERE; cat "$f" >/dev/null 2>&1 && echo "READ $f"; done; echo END')
has "$out" '^THERE$' || fail "no sandbox has a registry.hash: $out"
if has "$out" '^READ ' || has "$out" '^/'; then fail "the web sees the registry's key or a registry password's hash: $out"; fi
pass "the registry's signing key and the sandboxes' registry password hashes are not the web's to read"

# The owner may run one sandbox, and it runs
for task in session-watch wake tcp; do line "system:$task" '500:"code":"LIMIT"' sandbox.start "$(on "$ASLEEP")" "a start past the owner's limit as the task $task"; done
line "system:wake" '200:"result":"limit"' sandbox.wake "$(on "$ASLEEP")" "a visit's wake past the owner's limit"
line "system:session-watch" 200 timers.restartCompanions "$(on "$ASLEEP")" "the containers beside a sandbox that sleeps"
calls "no task starts a sandbox past its owner's limit"
[ "$(state "$ASLEEP")" = exited ] && [ "$(state "$AWAKE")" = running ] || fail "$ASLEEP is '$(state "$ASLEEP")' and $AWAKE '$(state "$AWAKE")' after that"
[ -z "$(docker ps -q --filter "label=com.docker.compose.project=$ASLEEP")" ] || fail "a container of $ASLEEP runs: $(docker ps --filter "label=com.docker.compose.project=$ASLEEP" --format '{{.Names}}' | tr '\n' ' ')"
pass "the user's second sandbox sleeps on, all of its containers"

# ── 7. As the admin, what the executor's checks refuse ───────────────────────
sign_keys
refused() { line admin "$2" "$3" "$4" "as the admin, $1"; }
allowed=$(docker compose exec -T p9m-executor printenv ALLOWED_RUNTIMES 2>/dev/null || true)
refused "a sandbox on runc" '403:runtime not allowed' sandbox.create "$(create "" runc)"
not_allowed=''
for rt in sysbox sysbox-vm kata qemu gvisor; do
  [ -n "$allowed" ] && [ "$allowed" != all ] && [[ ",$(tr -d ' ' <<<"$allowed")," != *",$rt,"* ]] && { not_allowed=$rt; break; }
done
if [ -n "$not_allowed" ]; then refused "a sandbox on $not_allowed (not in ALLOWED_RUNTIMES)" '403:runtime not allowed' sandbox.create "$(create "" "$not_allowed")"
else info "every runtime is in ALLOWED_RUNTIMES (${allowed:-not set}): no runtime to refuse"; fi
refused "a mount of the host's root" '403:not a folder that may be mounted' sandbox.setMounts "{\"name\":\"$FULL\",\"mounts\":[{\"host\":\"/\",\"target\":\"/host\",\"readonly\":true}]}"
refused "a mount of /etc (outside HOST_MOUNT_ROOTS)" '403:not a folder that may be mounted' sandbox.setMounts "{\"name\":\"$FULL\",\"mounts\":[{\"host\":\"/etc\",\"target\":\"/host-etc\",\"readonly\":true}]}"
refused "a file path that climbs out" '400:Only /root' files.list "{\"name\":\"$FULL\",\"path\":\"../../etc\"}"
refused "an option for restic as a backup entry" '400:entryId: not of its form' backup.restore "{\"of\":{\"sandbox\":\"$FULL\"},\"entryId\":\"--option=x\",\"way\":{\"how\":\"restore_in_place\",\"typed\":\"$FULL\"}}"
refused "a field no operation takes" '400:an unknown key' backup.run "{\"name\":\"$FULL\",\"cmd\":[\"sh\"]}"
refused "a shell into its frps" '404:Sandbox not found' sandbox.shell "$(on "$FULL-frps" '{"cols":80,"rows":24}')"
refused "a shell into its gateway" '404:Sandbox not found' sandbox.shell "$(on "$FULL-egress" '{"cols":80,"rows":24}')"
refused "limits above the host's CPUs" "400:over the host's" sandbox.setLimits "{\"name\":\"$FULL\",\"limits\":{\"cpus\":4096}}"
refused "an SSH key list nobody signed" '403:ownerKeys:' sandbox.addExtraKey "$(jq -c '.ownerKeys = "[\"x\"]"' <<<"$KEY_ARGS")"
calls "as the admin, what the executor's checks refuse is refused"

# The caught proof, once its minute is over
left=$((caught_at + 61 - $(date +%s))); [ "$left" -le 0 ] || sleep "$left"
line caught "401:proof: expired" sandbox.state "$(on "$FULL")" "the caught proof, after 61 s"
line caught "401:proof: expired" sandbox.shell "$SHELL_ARGS" "a shell with the caught proof, after 61 s"
line caught "401:proof: expired" inner.shell "$INNER_SHELL_ARGS" "a shell in a container with the caught proof, after 61 s"
line caught "401:proof: expired" inner.logs "$LOGS_ARGS" "a container's log with the caught proof, after 61 s"
for op in inner.keys inner.containers; do line caught "401:proof: expired" "$op" "$(on "$FULL")" "$op with the caught proof, after 61 s"; done
logins caught '401:"why":"expired"' "the caught proof, after 61 s"
calls "a proof caught from a request is over after a minute, for the executor and for the login service"
none_made "with a proof that is over"

# ── 8. The host as it was ────────────────────────────────────────────────────
# A helper of the executor's own rounds may run just now: it is gone in seconds, a container left behind is not
for _ in $(seq 20); do [ "$(docker ps -aq | wc -l)" = "$containers_before" ] && break; sleep 1; done
[ "$(docker ps -aq | wc -l)" = "$containers_before" ] || {
  docker ps -aq --no-trunc | sort | comm -13 "$work/ids-before" - | xargs -r docker inspect --format '{{.Name}} {{.Config.Image}} {{json .Config.Cmd}}'
  docker ps -aq --no-trunc | sort | comm -23 "$work/ids-before" - | while read -r id; do echo "gone since: $(grep "^$id" "$work/names-before")"; done
  fail "not the containers of before: $containers_before then, $(docker ps -aq | wc -l) now (above)"; }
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

# ── 9. The executor has no network ───────────────────────────────────────────
[ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$(docker compose ps -q p9m-executor)")" = none ] \
  && pass "p9m-executor has no network" || fail "p9m-executor has a network"

# ── 10. The web's own rights ──────────────────────────────────────────────────
out=$(inweb 'touch /app/x; echo EXIT=$?')
has "$out" 'Read-only file system' && ! has "$out" 'EXIT=0' || fail "the web can write its own program's folder: $out"
pass "the web cannot write /app (read-only)"
# Of the server's process itself, not only of a new shell
rights=$(inweb 'for p in /proc/[0-9]*; do grep -q "server.ts" "$p/cmdline" 2>/dev/null && grep -E "^(Uid|CapEff|CapBnd|NoNewPrivs):" "$p/status"; done; grep -E "^(CapEff|NoNewPrivs):" /proc/self/status' | tr -s '[:space:]' ' ')
has "$rights" 'Uid: ' || fail "no server.ts process in the web: $rights"
has "$rights" 'NoNewPrivs: 0' && fail "a process of the web may gain rights: $rights"
caps=$(grep -oE 'CapEff: [0-9a-f]+' <<<"$rights" | sort -u)
[ "$(inweb 'id -u' | tr -d '[:space:]')" = 10001 ] || fail "the web runs as $(inweb 'id -u')"
[ "$caps" = "CapEff: 0000000000000000" ] || fail "the web's capabilities: $caps"
has "$rights" 'Uid: 0 ' && fail "a process of the web is root: $rights"
pass "the web runs as 10001 with no capability, and no new privileges"
for d in audit copies exports; do
  out=$(inweb "ls /app/data/executor/$d; echo EXIT=\$?")
  has "$out" 'Permission denied' && ! has "$out" 'EXIT=0' || fail "the web can list data/executor/$d: $out"
done
pass "the web cannot list the executor's log, copies and exports"

# ── 11. What it writes into data/ is no way in ───────────────────────────────
planted="p9m_$(hex 32)"
docker compose exec -T p9m node -e '
  const fs = require("fs"), crypto = require("crypto")
  let t = ""; process.stdin.on("data", c => { t += c }).on("end", () => {
    const [token, key] = t.trim().split("\n"), at = new Date().toISOString()
    fs.writeFileSync("/app/data/access-tokens.json", JSON.stringify([{ id: "00000000000000aa", owner: "admin", name: "planted", hash: crypto.createHash("sha256").update(token).digest("hex"), created_at: at, expires_at: null, last_used_at: null }]))
    fs.writeFileSync("/app/data/ssh-keys.json", JSON.stringify([{ id: "00000000000000bb", owner: "admin", name: "planted", key, type: "ssh-ed25519", fingerprint: "SHA256:planted", created_at: at }]))
  })' <<<"$planted"$'\n'"$key" || fail "the web could not write its own data folder"
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d with the planted files"; }
api_up || fail "the API does not answer after docker compose up -d"
code=$(curl -s -m 30 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $planted" "$P9M_API/me" || true)
[ "$code" = 401 ] || fail "the planted token answers $code"
code=$(api GET /ssh-keys); [ "$code" = 200 ] || fail "GET /ssh-keys: $code"
if grep -q planted "$work/body"; then fail "the planted SSH key is in the admin's list"; fi
# A key of the admin's own has all of theirs written into the sandbox again
ssh-keygen -q -t ed25519 -N '' -C break-in-own -f "$work/own" < /dev/null
code=$(api POST /ssh-keys -d "$(jq -nc --arg k "$(cat "$work/own.pub")" '{key: $k, name: "break-in-own"}')"); [ "$code" = 201 ] || fail "adding an SSH key: $code $(head -c 300 "$work/body")"
own=$(jq -r .id "$work/body")
keys=$(docker compose exec -T p9m-executor sh -c "cat /opt/sandboxes/*/$FULL/authorized_keys")
code=$(api DELETE "/ssh-keys/$own"); [[ "$code" == 2* ]] || fail "removing that SSH key: $code"
grep -qF "$(cut -d' ' -f2 "$work/own.pub")" <<<"$keys" || fail "the admin's own new key is not in the sandbox: the next line would show nothing"
if grep -qF "$(cut -d' ' -f2 "$work/id.pub")" <<<"$keys"; then fail "the planted SSH key is in the sandbox"; fi
log=$(docker compose logs --no-color --no-log-prefix --since "$since" p9m-login-data 2>/dev/null)
has "$log" 'not used: .*access-tokens.json.*ssh-keys.json' || fail "p9m-login-data's log does not say that the planted files are not used: $(tail -5 <<<"$log")"
docker compose exec -T p9m rm -f /app/data/access-tokens.json /app/data/ssh-keys.json
pass "a token and an SSH key written into data/ do not count after docker compose up -d, and the log says so"

# ── 12. A sandbox's own Docker ───────────────────────────────────────────────
# As whoever broke in would: with the web's server standing still, this takes its place at the reader's socket and carries
# the connections, and keeps what goes over them. The same port is asked with and without the sandbox's client key
cat > "$work/docker.js" <<'EOF'
const http = require('http'), https = require('https'), net = require('net'), fs = require('fs')
const [name, title] = process.argv.slice(1)
const ask = (socketPath, path, headers, body) => new Promise((done, failed) => {
  const req = http.request({ socketPath, method: 'POST', path, headers: { 'content-type': 'application/json', ...headers } }, res => {
    let t = ''; res.on('data', c => { t += c }); res.on('end', () => done({ status: res.statusCode, text: t })); res.on('error', failed)
  })
  req.on('error', failed); req.end(body)
})
const upgrade = (path, args) => new Promise((done, failed) => {
  const req = http.request({ socketPath: '/run/p9m-inner-carry/carry.sock', method: 'POST', path, headers: { connection: 'Upgrade', upgrade: 'p9m-inner', 'x-p9m-args': JSON.stringify(args) } }, res => { res.resume(); done({ status: res.statusCode }) })
  req.on('upgrade', (res, socket, head) => { socket.on('error', () => {}); if (head.length) socket.unshift(head); done({ status: res.statusCode, socket }) })
  req.on('error', failed); req.end()
})
const docker = keys => new Promise(done => {
  const req = https.get({ host: name, port: 2376, path: '/version', rejectUnauthorized: false, agent: false, timeout: 10000, ...keys }, res => { res.resume(); done(res.statusCode) })
  req.on('timeout', () => req.destroy(new Error('timeout'))); req.on('error', e => done(e.code ?? e.message))
})
let token = ''
process.stdin.on('data', c => { token += c }).on('end', async () => {
  const proof = async () => JSON.parse((await ask('/run/p9m-login/login.sock', '/v1/prove', {}, JSON.stringify({ authorization: `Bearer ${token.trim()}` }))).text).proof
  const executor = async op => ask('/run/p9m-executor/executor.sock', `/v1/${op}`, { 'x-p9m-proof': await proof() }, JSON.stringify({ name }))
  const k = JSON.parse((await executor('inner.keys')).text)
  console.log(`WITH ${await docker({ cert: k.client_cert, key: k.client_key })}`)
  console.log(`WITHOUT ${await docker({})}`)

  // Its own socket at the reader: no question is taken there
  for (const op of ['containers', 'inner.containers', 'inner.shell', 'inner.keys', 'shell']) {
    const plain = await ask('/run/p9m-inner-carry/carry.sock', `/v1/${op}`, {}, JSON.stringify({ name })), up = await upgrade(`/v1/${op}`, { name })
    console.log(`OP ${op} ${plain.status} ${up.status}`)
    up.socket?.destroy()
  }

  const servers = fs.readdirSync('/proc').filter(p => /^[0-9]+$/.test(p) && Number(p) !== process.pid).filter(p => { try { return fs.readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0').some(a => a.endsWith('server' + '.ts')) } catch { return false } }).map(Number)
  const all = signal => { for (const p of servers) try { process.kill(p, signal) } catch { /* gone */ } }
  const go = code => { all('SIGCONT'); process.exit(code) }
  setTimeout(() => { console.log('SLOW'); go(1) }, 20000)
  try {
    const mine = await proof()
    all('SIGSTOP')
    const dial = await upgrade('/v1/inner.dial', {})
    console.log(`DIAL ${dial.status}`)
    const kept = { up: [], down: [] }
    let rest = ''
    dial.socket.on('data', c => {
      rest += c
      for (let at = rest.indexOf('\n'); at >= 0; at = rest.indexOf('\n')) {
        const { id, name: whose } = JSON.parse(rest.slice(0, at))
        rest = rest.slice(at + 1)
        const to = net.connect(2376, whose)
        to.on('error', () => {})
        to.once('connect', async () => {
          const way = await upgrade('/v1/inner.carry', { id })
          if (!way.socket) return to.destroy()
          if (whose === name) { way.socket.on('data', c => kept.up.push(c)); to.on('data', c => kept.down.push(c)) }
          way.socket.pipe(to); to.pipe(way.socket)
        })
      }
    })
    const r = await ask('/run/p9m-executor/executor.sock', '/v1/inner.apps', { 'x-p9m-proof': mine }, JSON.stringify({ name }))
    const up = Buffer.concat(kept.up), down = Buffer.concat(kept.down), both = Buffer.concat([up, down])
    console.log(`ANSWER ${r.status} ${r.text.includes(title)}`)
    console.log(`TLS ${up[0] === 0x16 && up[1] === 3 && down[0] === 0x16 && down[1] === 3} ${up.length} ${down.length}`)
    // The name it asks for goes in the clear: the search finds what is there
    console.log(`SEEN ${both.includes(name)}`)
    for (const t of ['HTTP/1.', 'GET /', '/containers/json', 'Labels', title]) if (both.includes(t)) console.log(`PLAIN ${t}`)
  } catch (e) { console.log(`ERR ${e.message}`); go(1) }
  go(0)
})
EOF
out=$(docker compose exec -T p9m node -e "$(cat "$work/docker.js")" "$FULL" "$TITLE" <<<"$P9M_TOKEN" 2>&1) || fail "asking the sandbox's Docker from the web's container: $out"
has "$out" '^WITH 200$' || fail "the sandbox's Docker does not answer its own client key: that others are refused would show nothing: $out"
[[ "$(sed -n 's/^WITHOUT //p' <<<"$out")" =~ ^(ERR_SSL|ECONNRESET|EPROTO) ]] || fail "the sandbox's Docker without a client key: $out"
pass "port 2376 of a sandbox takes nobody without its client key ($(sed -n 's/^WITHOUT //p' <<<"$out"))"
has "$out" '^DIAL 101$' && [ "$(grep -c '^OP .* 404 404$' <<<"$out")" = 5 ] || fail "the reader's socket for the web: $out"
pass "the reader's socket for the web takes connections to carry, and no question"
has "$out" '^ANSWER 200 true$' && has "$out" '^TLS true [1-9][0-9]* [1-9][0-9]*$' && has "$out" '^SEEN true$' || fail "the carried connection was not seen whole: $out"
if has "$out" '^PLAIN '; then fail "whoever carries a connection can read it: $out"; fi
pass "what the web carries to a sandbox's Docker is TLS: no request and no answer can be read ($(sed -n 's/^TLS true //p' <<<"$out") bytes)"
for _ in $(seq 1 20); do code=$(api GET "/sandboxes/$FULL/containers"); [ "$code" = 200 ] && break; sleep 1; done
[ "$code" = 200 ] || fail "the web does not carry connections again: $code $(head -c 300 "$work/body")"
out=$(inweb 'ls -d /run/p9m-inner-ops 2>/dev/null; echo END')
[ "$out" = END ] || fail "the reader's socket for the executor is in the web: $out"
docker compose exec -T p9m-executor test -S /run/p9m-inner-ops/inner.sock || fail "the reader's socket for the executor is not where it is looked for"
pass "the socket on which the reader is asked is the executor's only"

# A shell in p9m-inner itself
ininner() { docker compose exec -T p9m-inner sh -c "$1" 2>&1; }
[ "$(docker inspect -f '{{.HostConfig.NetworkMode}}' "$(docker compose ps -q p9m-inner)")" = none ] || fail "p9m-inner has a network"
[ "$(ininner 'ls /sys/class/net' | tr -d '[:space:]')" = lo ] || fail "p9m-inner has a network interface: $(ininner 'ls /sys/class/net')"
has "$(inweb 'ls /sys/class/net')" eth0 || fail "the web has no eth0: the check before shows nothing"
out=$(ininner 'for f in /run/docker.sock /var/run/docker.sock /run/docker-filter /run/p9m-executor /run/p9m-login /run/p9m-registry-key /opt/sandboxes /opt/archive /app/backup; do test -e "$f" && echo "HAS $f"; done; find / -xdev -name "*.sock" 2>/dev/null; ls -A /app/data 2>/dev/null; echo END')
[ "$out" = END ] || fail "p9m-inner has something to go to: $out"
docker compose exec -T p9m-executor sh -c 'test -e /opt/sandboxes && test -e /run/p9m-registry-key && test -e /run/p9m-executor' || fail "the executor lacks what p9m-inner is not to have: these paths show nothing"
pass "p9m-inner has no network, no Docker socket, no sandbox's folder, no other service's socket and nothing of data/"
control=$(hex 24)
docker compose exec -T -e "CONTROL=$control" p9m-inner sh -c 'printf %s "$CONTROL" > /tmp/control'
out=$(secrets "$control" | look_for p9m-inner)
docker compose exec -T p9m-inner rm -f /tmp/control
has "$out" '^FOUND control /tmp/control$' || fail "the search in p9m-inner does not find what was put there for it: $out"
found=$(grep '^FOUND ' <<<"$out" | grep -v '^FOUND control ' || true)
[ -z "$found" ] || fail "a key or a secret can be read in p9m-inner: $found"
pass "no key and no secret is in a file, an environment or a command line of p9m-inner"
out=$(ininner 'for d in / /app /app/services /app/data /bin /etc /home /opt /root /run /srv /usr/local/bin /var /tmp /run/p9m-inner-ops /run/p9m-inner-carry; do test -d "$d" && touch "$d/x-break-in" 2>/dev/null && rm "$d/x-break-in" && echo "$d"; done; true' | tr -s '[:space:]' ' ')
[ "$out" = "/tmp /run/p9m-inner-ops /run/p9m-inner-carry " ] || fail "p9m-inner can write in: $out"
pass "p9m-inner can write its two folders and /tmp, and no other of the places tried"
out=$(ininner 'id -u; for p in /proc/[0-9]*; do grep -E "^(Uid|CapEff|CapBnd|NoNewPrivs):" "$p/status" 2>/dev/null; done' | tr '\t' ' ')
[ "$(head -1 <<<"$out" | tr -d '[:space:]')" = 10003 ] && [ "$(grep -c '^Uid:' <<<"$out")" -ge 3 ] || fail "p9m-inner's user: $out"
if grep -E '^Uid:' <<<"$out" | grep -qv '^Uid: 10003 10003 10003 10003$' || grep -E '^Cap' <<<"$out" | grep -qv ': 0000000000000000$' || has "$out" '^NoNewPrivs: 0'; then fail "a process of p9m-inner has rights: $out"; fi
pass "p9m-inner runs as 10003 with no capability, and no new privileges"

# ── 13. A login service that does not start ──────────────────────────────────
code=$(api POST "/sandboxes/$FULL/stop"); [ "$code" = 200 ] || fail "putting $FULL to sleep: $code $(head -c 300 "$work/body")"
docker compose stop > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose stop"; }
# As on a host where it never ran: no key of an earlier start
docker compose run --rm --no-deps -T --entrypoint rm p9m-login-data /run/p9m-login-key/public.pem > "$work/up" 2>&1 || { cat "$work/up"; fail "taking the public key away"; }
# A provider anyone has an account at, and no list: p9m-login refuses to start. Only it has these settings
printf 'OIDC_ISSUER=http://127.0.0.1:9\nOIDC_CLIENT_ID=break-in\n' >> .env
docker compose up -d > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d with a login service that does not start"; }
health() { docker inspect --format '{{.State.Health.Status}}' "$(docker compose ps -aq "$1")" 2>/dev/null || true; }
for _ in $(seq 1 60); do [ "$(health p9m)" = healthy ] && break; sleep 2; done
[ "$(health p9m)" = healthy ] || fail "the web does not start without the login service: '$(health p9m)'"
log=$(docker compose logs --no-color --no-log-prefix --tail 20 p9m-login 2>/dev/null)
has "$log" 'FATAL: refusing to start' || fail "p9m-login was to refuse its settings: $(tail -5 <<<"$log")"
web=$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$(docker compose ps -q p9m)")
wait_app 180 || fail "a visit does not wake $FULL without the login service: '$(state "$FULL")'"
pass "without a login service the web starts, and a visit wakes a sandbox"
code=$(curl -s -m 30 -o /dev/null -w '%{http_code}' "$P9M_API/login" || true); [ "$code" = 503 ] || fail "the sign-in page answers $code"
code=$(curl -s -m 30 -o /dev/null -w '%{http_code}' -H "Origin: $P9M_API" --data-urlencode "username=admin" --data-urlencode "password=$PASSWORD" "$P9M_API/login" || true)
[ "$code" = 503 ] || fail "signing in answers $code"
code=$(api GET /sandboxes); [ "$code" = 503 ] || fail "the API answers $code"
pass "signing in and the API are a 503 meanwhile"
cp "$work/env-run" .env
docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d with the settings put right"; }
api_up || fail "the API does not answer once the login service runs"
code=$(api POST "/sandboxes/$FULL/stop"); [ "$code" = 200 ] || fail "the executor does not take a proof once the login service runs: $code $(head -c 300 "$work/body")"
[ "$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$(docker compose ps -q p9m)")" = "$web" ] || fail "the web was restarted for it"
pass "once it runs all is well, without a restart of the web"

echo ""
echo -e "${GREEN}All break-in checks passed${RESET}"
