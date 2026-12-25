#!/usr/bin/env bash
# Integration test: the Claude desktop app's sessions in a sandbox's claude-code container. Over HTTP as
# p9m-desktop.ps1 does it, and over SSH through the TCP gateway as its proxy does:
#   - a creator token from the device flow, as the install line gets one (approved with the admin's session);
#   - POST /desktop/sessions with the item's key; another user's session sees nothing on the chooser and cannot approve
#     (404, the request stays pending); another token cannot poll it; the token does not reach the sandbox before;
#   - the owner picks a sandbox of theirs; the poll gets ready with the container's address and host key; SSH as agent
#     with that host key pinned: claude and docker on the PATH of a plain command (not a login shell), the container's
#     docker is the sandbox's, ~/project is the sandbox's /root/project, CLAUDE.md in place; the container is no app in
#     the sandbox's record, and its SSH address is not among its TCP addresses;
#   - a long-lived Claude login in the container (a made-up one): the sandbox's record says so, without the login;
#     one without a refresh token is not reported; DELETE /sandboxes/:name/claude-login removes it;
#   - `docker rm -f p9m-claude-code` in the sandbox: POST /sandboxes/:name/claude-code (the proxy's call before each
#     connection) brings it back, with the same host key and the same home;
#   - a second computer (another creator token, another key) picks the same sandbox while it sleeps: it is woken, and
#     both keys get in;
#   - put to sleep, the proxy's call and one connection take at most 120 s;
#   - the second computer signs out (DELETE /tokens/self): after the proxy's call its key no longer gets in, the
#     first one's still does;
#   - New sandbox on the chooser: created as the owner and put on the token's list, with the key in its container.
#
# The image is built from images/claude-code-ssh on this machine and loaded into each sandbox's own Docker, and
# Purgatorium is set to it (P9M_CLAUDE_CODE_IMAGE): the release image is not published before its release. When the
# server's P9M_CLAUDE_CODE_IMAGE differs, it goes into .env and p9m is recreated; .env is put back at the end and p9m
# recreated again. A New sandbox's first bring-up starts before the test can load the image into it: when it fails
# for that, the image is loaded and the proxy's call brings the container up, as it would for the user.
#
# Usage: bash tests/claude-code-container.sh   (from the root of the checkout the stack runs from; needs docker, jq,
# ssh, openssl, and SESSION_SECRET in .env: the test signs the browser sessions with it)
# Env vars (all optional): P9M_API (http://localhost:8081), P9M_TOKEN (abc123), HOST_DOMAIN (lvh.me),
# TCP_GATEWAY (127.0.0.1:443), CLAUDE_CODE_IMAGE (p9m-claude-code-ssh:e2e), SKIP_BUILD=1 (the image is there already)
set -euo pipefail
# A failure inside $(...) ends the function it is in, too
shopt -s inherit_errexit
ROOT=$(cd "$(dirname "$0")/.." && pwd)
cd "$ROOT"
# sbx: a command in a sandbox, also in one that is a VM (qemu)
. tests/sandbox-exec.sh

API=${P9M_API:-http://localhost:8081}
P9M_TOKEN=${P9M_TOKEN:-abc123}
DOMAIN=${HOST_DOMAIN:-lvh.me}
GATEWAY=${TCP_GATEWAY:-127.0.0.1:443}
IMAGE=${CLAUDE_CODE_IMAGE:-p9m-claude-code-ssh:e2e}
WAKE_BOUND=120

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
# To stderr: also seen when it ends a command substitution
fail() { echo -e "${RED}FAIL${RESET}: $*" >&2; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

for c in docker jq ssh ssh-keygen openssl; do command -v "$c" >/dev/null || fail "$c is needed"; done
[ -f .env ] || fail "no .env here: run this from the root of the checkout the stack runs from"
SESSION_SECRET=$(sed -n 's/^SESSION_SECRET=//p' .env | tail -1)
[ -n "$SESSION_SECRET" ] || fail "no SESSION_SECRET in .env: the test signs its browser sessions with it"

ID=$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')
# The sandbox and its name without the prefix, from the create's answer
RAW=""
SB="" NEW="" NEW_RAW="" BUILT="" ENV_CHANGED=""
TMP=$(mktemp -d)
chmod 700 "$TMP"

# ---- Helpers

A="Authorization: Bearer $P9M_TOKEN"
p9m() { docker compose exec -T p9m "$@"; }
wait_api() { for _ in $(seq 1 100); do curl -sf -m 5 -H "$A" "$API/sandboxes/summary" >/dev/null 2>&1 && return; sleep 3; done; fail "Purgatorium's API did not come back"; }
server_image() { p9m sh -c 'printf %s "${P9M_CLAUDE_CODE_IMAGE:-}"' 2>/dev/null || true; }
recreate_p9m() { docker compose up -d --wait p9m-executor p9m >/dev/null 2>&1 || docker compose up -d --wait p9m-executor p9m; wait_api; }
status() { curl -sf -m 30 -H "$A" "$API/sandboxes/$1" | jq -r .status; }
# state_of SANDBOX: whether its container was killed or restarted, for the log when a connection to it is lost
state_of() {
  [ -n "${1:-}" ] || { echo "no sandbox"; return 0; }
  docker inspect -f 'running={{.State.Running}} oom_killed={{.State.OOMKilled}} restarts={{.RestartCount}} exit_code={{.State.ExitCode}} started={{.State.StartedAt}}' "$1" 2>&1 || true
}
# wait_docker SANDBOX [SECONDS]: until its Docker answers (300 s at most unless said)
wait_docker() {
  local end=$((SECONDS + ${2:-300}))
  while [ "$SECONDS" -lt "$end" ]; do sbx "$1" docker info >/dev/null 2>&1 && return; sleep 3; done
  fail "$1: its Docker did not answer within ${2:-300} s; its container: $(state_of "$1")"
}

# as TOKEN METHOD PATH [BODY]: the status; the answer in $TMP/body
as() { curl -s -m 600 -o "$TMP/body" -w '%{http_code}' -X "$2" -H "Authorization: Bearer $1" -H 'Content-Type: application/json' ${4:+-d "$4"} "$API$3" || echo 000; }
body() { cat "$TMP/body"; }

# cookie SUB ROLE: a browser session, signed as Purgatorium signs one (under both names: __Host- over https)
b64url() { base64 -w0 | tr '+/' '-_' | tr -d '='; }
cookie() {
  local t data sig
  t=$(date +%s)
  data=$(printf '{"sub":"%s","role":"%s","exp":%d,"seen":%d}' "$1" "$2" $((t + 3600)) "$t" | b64url)
  sig=$(printf '%s' "$data" | openssl dgst -sha256 -hmac "$SESSION_SECRET" -binary | b64url)
  echo "p9m_session=$data.$sig; __Host-p9m_session=$data.$sig"
}
ADMIN="admin admin" BOB="bob-$ID@example.com user"
# page WHO PATH [curl args]: a page on the users' address (USER_HOST, where the chooser and /activate are), signed in
# as WHO; the status; the page in $TMP/page
UHOST=""
page() {
  local who=$1 p=$2; shift 2
  # shellcheck disable=SC2086
  curl -s -m 900 -o "$TMP/page" -w '%{http_code}' -H "Host: $UHOST" -H "Origin: http://$UHOST" -H "Cookie: $(cookie $who)" "$@" "$API$p" || echo 000
}
text() { sed 's/<[^>]*>/ /g' "$TMP/page" | tr -s ' \n' ' ' | head -c 400; }

# creator_token: the Claude desktop app's token, as its install line gets it (approved by the admin in the browser)
creator_token() {
  local dev code confirm got
  dev=$(curl -sf -m 30 -X POST -H 'Content-Type: application/json' -d '{"desktop":true}' "$API/device/code") || fail "POST /device/code"
  UHOST=$(jq -r .verification_uri <<<"$dev" | sed -E 's#^https?://([^/]+).*#\1#')
  code=$(page "$ADMIN" /activate -X POST --data-urlencode "code=$(jq -r .user_code <<<"$dev")" --data-urlencode decision=approve)
  confirm=$(sed -n 's/.*data-confirm>\([^<]*\)<.*/\1/p' "$TMP/page" | head -1)
  [ "$code" = 200 ] && [ -n "$confirm" ] || fail "approving the desktop code: $code $(text)"
  got=$(curl -sf -m 30 -X POST -H 'Content-Type: application/json' \
    -d "$(jq -nc --arg d "$(jq -r .device_code <<<"$dev")" --arg c "$confirm" '{device_code: $d, code: $c}')" "$API/device/token") || fail "POST /device/token"
  jq -r .token <<<"$got"
}

# start_session TOKEN KEYFILE: POST /desktop/sessions as the menu item does; sets SID and UHOST
start_session() {
  local code
  code=$(as "$1" POST /desktop/sessions "$(jq -nc --rawfile k "$2.pub" '{ssh_key: ($k | rtrimstr("\n"))}')")
  [ "$code" = 201 ] || fail "POST /desktop/sessions: $code $(body)"
  SID=$(jq -r .id "$TMP/body")
  UHOST=$(jq -r .url "$TMP/body" | sed -E 's#^https?://([^/]+).*#\1#')
  jq -e --arg id "$SID" '.url | endswith("/desktop/choose?id=" + $id)' "$TMP/body" >/dev/null || fail "the session request's url: $(body)"
}
# session_status TOKEN ID: pending, preparing, ready or failed; the answer in $TMP/session
session_status() {
  local code
  code=$(as "$1" GET "/desktop/sessions/$2")
  [ "$code" = 200 ] || fail "GET /desktop/sessions: $code $(body)"
  cp "$TMP/body" "$TMP/session"
  jq -r .status "$TMP/session"
}
# wait_session TOKEN ID [SECONDS]: polls as the script does, until ready or failed
wait_session() {
  local end=$((SECONDS + ${3:-480})) st=""
  while [ "$SECONDS" -lt "$end" ]; do
    st=$(session_status "$1" "$2")
    case $st in ready|failed) echo "$st"; return 0 ;; esac
    sleep 3
  done
  fail "the session request is still $st after ${3:-480} s"
}

# ssh_config RAW HOSTKEY: the entry p9m-desktop.ps1 writes (the -claude-code-tcp address itself, no alias, agent, the
# host key pinned), with openssl as the TLS proxy
ssh_config() {
  local host="$1-claude-code-tcp.$DOMAIN"
  printf '%s %s\n' "$host" "$2" > "$TMP/$1.known"
  cat > "$TMP/$1.config" <<EOF
Host $host
  HostName $host
  User agent
  UserKnownHostsFile $TMP/$1.known
  StrictHostKeyChecking yes
  ProxyCommand openssl s_client -quiet -servername %h -connect $GATEWAY
EOF
}
# on RAW KEYFILE CMD: a command over SSH, as the app runs one (not a login shell)
on() {
  local raw=$1 key=$2; shift 2
  timeout 180 ssh -F "$TMP/$raw.config" -i "$key" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=90 -o LogLevel=ERROR "$raw-claude-code-tcp.$DOMAIN" "$@"
}
# connect RAW KEYFILE: the first connection after a bring-up (the gateway learns the port within seconds)
connect() {
  local i
  for i in $(seq 1 20); do
    [ "$(on "$1" "$2" 'id -un' 2>"$TMP/ssh.err")" = agent ] && return 0
    sleep 3
  done
  fail "no SSH session as agent in $1: $(tail -3 "$TMP/ssh.err"); its sandbox's container: $(state_of "p9m-$1")"
}

# load_image SANDBOX: the image into the sandbox's own Docker (docker load takes it gzipped). A sandbox just made can
# drop the connection while it still starts (a VM's guest, under qemu): its Docker waited for (180 s at most), and one
# more try after a failure, with what its container says (running, OOM-killed, restarts) in the log
load_image() {
  local try
  for try in 1 2; do
    wait_docker "$1" 180
    if docker save "$IMAGE" | gzip -1 | sbx -i "$1" docker load >/dev/null; then return 0; fi
    info "Loading $IMAGE into $1 failed (try $try); its container: $(state_of "$1")"
  done
  fail "loading $IMAGE into $1"
}
# unload SANDBOX: the container, its home and the image out of the sandbox (its archive stays small)
unload() { sbx "$1" sh -c "docker rm -f p9m-claude-code; docker volume rm -f p9m-claude_home; docker rmi -f '$IMAGE'" >/dev/null 2>&1 || true; }
# sleep_sandbox SANDBOX: put to sleep, as Sleep in the console
sleep_sandbox() {
  curl -sf -m 300 -X POST -H "$A" "$API/sandboxes/$1/stop" >/dev/null || fail "stop $1"
  local s
  for _ in $(seq 1 100); do
    s=$(status "$1" || true)
    [ -n "$s" ] && [ "$s" != running ] && return 0
    sleep 3
  done
  fail "$1 did not go to sleep"
}
hostkey() { jq -r '.claude_code.host_keys[0] // empty' "$1"; }

cleanup() {
  local rc=$?
  set +e
  if [ "$rc" != 0 ]; then
    # Whatever failed: a step that lost its connection says only that
    for s in $SB $NEW; do echo "=== $s: its container: $(state_of "$s")"; done
    for s in $SB $NEW; do echo "=== $s: p9m-claude-code"; sbx "$s" docker logs --tail 50 p9m-claude-code 2>&1; done
    docker compose logs --no-color --tail 80 p9m 2>&1 | grep -iE 'claude|desktop' | tail -30
  fi
  for s in $SB $NEW; do unload "$s"; curl -s -m 600 -X DELETE -H "$A" "$API/sandboxes/$s" >/dev/null 2>&1; done
  if [ -n "$ENV_CHANGED" ]; then cp "$TMP/env" .env; recreate_p9m; fi
  [ -n "$BUILT" ] && docker rmi "$IMAGE" >/dev/null 2>&1
  rm -rf "$TMP"
}
trap cleanup EXIT

# ---- 0. The image, Purgatorium set to it, a sandbox with it

if [ -z "${SKIP_BUILD:-}" ]; then
  # The base by the digest the ghcr.io mirror pins (from Docker Hub: the mirror gets it only on the release branch)
  BASE=$(awk '$1 ~ /^docker\/sandbox-templates:claude-code@sha256:/ { print $1 }' .github/mirror-images.txt | head -1)
  [ -n "$BASE" ] || fail "docker/sandbox-templates:claude-code is not in .github/mirror-images.txt"
  info "Building $IMAGE from images/claude-code-ssh..."
  docker build -q --build-arg "BASE=$BASE" -t "$IMAGE" images/claude-code-ssh >/dev/null || fail "docker build"
  BUILT=1
fi
docker image inspect "$IMAGE" >/dev/null 2>&1 || fail "no image $IMAGE"

if [ "$(server_image)" != "$IMAGE" ]; then
  info "Purgatorium's P9M_CLAUDE_CODE_IMAGE set to $IMAGE (p9m recreated)..."
  cp .env "$TMP/env"; ENV_CHANGED=1
  printf '\nP9M_CLAUDE_CODE_IMAGE=%s\n' "$IMAGE" >> .env
  recreate_p9m
  [ "$(server_image)" = "$IMAGE" ] || fail "p9m does not have P9M_CLAUDE_CODE_IMAGE=$IMAGE"
fi

info "A sandbox, with the image in its Docker..."
created=$(curl -sf -m 600 -X POST -H "$A" -H 'Content-Type: application/json' -d '{"create_inner_stack":false}' "$API/sandboxes") \
  || { unnamed "the create"; fail "the create"; }
SB=$(name_of "$created") || { SB=""; unnamed "the create"; fail "the create: no name in the answer"; }
RAW=${SB#p9m-}
load_image "$SB"
pass "$SB made, $IMAGE loaded into its Docker"

for k in key1 key2; do ssh-keygen -q -t ed25519 -N '' -C "p9m-e2e-$k" -f "$TMP/$k"; done
T1=$(creator_token); [ -n "$T1" ] && [ "$T1" != null ] || fail "no creator token"
T2=$(creator_token); [ -n "$T2" ] && [ "$T2" != null ] || fail "no second creator token"
pass "Two creator tokens from the device flow (two computers' install lines)"

# ---- 1. A session request, approved for a sandbox of the owner's

info "1. A session request, picked on the chooser..."
start_session "$T1" "$TMP/key1"; S1=$SID
[ "$(session_status "$T1" "$S1")" = pending ] && pass "POST /desktop/sessions: 201, pending" || fail "after POST: $(cat "$TMP/session")"
[ "$(as "$T2" GET "/desktop/sessions/$S1")" = 404 ] && pass "Another creator token cannot poll it (404)" || fail "another token polls it: $(body)"
[ "$(as "$T1" POST "/sandboxes/$SB/claude-code")" = 404 ] && pass "The token does not reach the sandbox before it is picked (404)" || fail "POST claude-code before the pick: $(body)"

code=$(page "$BOB" "/desktop/choose?id=$S1")
# It says who is signed in and offers Sign out (back here); none of the owner's sandboxes, no form that picks
[ "$code" = 403 ] && grep -q "bob-$ID@example.com" "$TMP/page" && grep -q 'action="/logout"' "$TMP/page" && ! grep -q "$SB" "$TMP/page" && ! grep -q 'action="/desktop/choose"' "$TMP/page" \
  && pass "Another user's chooser: 403, says who is signed in, Sign out; no sandbox, no pick form" || fail "another user's chooser: $code $(text)"
[ "$(page "$BOB" /desktop/choose -X POST --data-urlencode "id=$S1" --data-urlencode new=1)" = 403 ] || fail "another user's New sandbox: $(text)"
[ "$(page "$BOB" /desktop/choose -X POST --data-urlencode "id=$S1" --data-urlencode "sandbox=$SB")" = 403 ] || fail "another user's pick: $(text)"
[ "$(session_status "$T1" "$S1")" = pending ] && pass "...cannot approve it (403), and it stays pending" || fail "after another user's clicks: $(cat "$TMP/session")"

code=$(page "$ADMIN" "/desktop/choose?id=$S1")
[ "$code" = 200 ] && grep -q "value=\"$SB\"" "$TMP/page" && grep -q 'New sandbox' "$TMP/page" && pass "The owner's chooser lists New sandbox and $RAW" || fail "the owner's chooser: $code $(text)"
code=$(page "$ADMIN" /desktop/choose -X POST --data-urlencode "id=$S1" --data-urlencode "sandbox=$SB")
[ "$code" = 200 ] && grep -q "Starting the session in $RAW" "$TMP/page" && pass "Picked: $(text)" || fail "the pick: $code $(text)"
[ "$(page "$ADMIN" /desktop/choose -X POST --data-urlencode "id=$S1" --data-urlencode "sandbox=$SB")" = 409 ] && pass "A second click: 409" || fail "a second click: $(text)"

st=$(wait_session "$T1" "$S1")
[ "$st" = ready ] || fail "the session request: $(cat "$TMP/session")"
jq -e --arg sb "$SB" --arg raw "$RAW" --arg addr "$RAW-claude-code-tcp.$DOMAIN:443" \
  '.sandbox == $sb and .name == $raw and .claude_code.address == $addr and .claude_code.user == "agent" and (.claude_code.host_keys | length) >= 1' "$TMP/session" >/dev/null \
  || fail "the ready answer: $(cat "$TMP/session")"
HK=$(hostkey "$TMP/session")
pass "Ready: $(jq -c '{sandbox, name, address: .claude_code.address, user: .claude_code.user}' "$TMP/session")"

# ---- 2. In the container over SSH, as the app

info "2. Over SSH through the TCP gateway, the host key pinned..."
ssh_config "$RAW" "$HK"
connect "$RAW" "$TMP/key1"
pass "agent@$RAW-claude-code-tcp.$DOMAIN (port 443), host key checked"
out=$(on "$RAW" "$TMP/key1" 'command -v claude && command -v docker && docker ps --format "{{.Names}}"') || fail "claude or docker over a plain SSH command: $out (PATH: $(on "$RAW" "$TMP/key1" 'echo "$PATH"'))"
grep -qx p9m-claude-code <<<"$out" && pass "claude and docker on the PATH of a plain SSH command; its docker sees the sandbox's containers" || fail "docker ps in the container: $out"
on "$RAW" "$TMP/key1" 'docker run --rm ghcr.io/csakaszamok/alpine:3.22 true' >/dev/null 2>&1 && pass "docker run in the sandbox's Docker" || fail "docker run from the container"
on "$RAW" "$TMP/key1" "touch ~/project/from-claude-$ID && echo kept > ~/.p9m-e2e" || fail "writing in ~/project and ~ over SSH"
sbx "$SB" test -f "/root/project/from-claude-$ID" && pass "~/project/from-claude-$ID is the sandbox's /root/project/from-claude-$ID" || fail "the file is not in the sandbox's /root/project"
grep -q 'another computer' <<<"$(on "$RAW" "$TMP/key1" 'cat /etc/claude-code/CLAUDE.md')" && pass "/etc/claude-code/CLAUDE.md in place" || fail "no CLAUDE.md"

curl -sf -m 30 -H "$A" "$API/sandboxes/$SB" > "$TMP/record" || fail "GET /sandboxes/$SB"
[ "$(hostkey "$TMP/record")" = "$HK" ] && jq -e --arg addr "$RAW-claude-code-tcp.$DOMAIN:443" '.claude_code.address == $addr' "$TMP/record" >/dev/null \
  && pass "Its record has claude_code, with the same host key" || fail "claude_code in the record: $(jq -c .claude_code "$TMP/record")"
for _ in 1 2 3; do
  curl -sf -m 30 -H "$A" "$API/sandboxes/$SB" > "$TMP/record" || fail "GET /sandboxes/$SB"
  jq -e --arg h "$RAW-claude-code." '[.apps[]? | tostring | select(contains($h) or contains("p9m-claude"))] | length == 0' "$TMP/record" >/dev/null \
    || fail "the container is an app in the record: $(jq -c .apps "$TMP/record")"
  # Its SSH address is in claude_code, not a row of App ports
  jq -e --arg h "$RAW-claude-code-tcp." '[(.tcp_addresses[]?.address), (.tcp_urls[]?) | select(contains($h))] | length == 0' "$TMP/record" >/dev/null \
    || fail "the container's SSH address is among the TCP addresses: $(jq -c '{tcp_addresses, tcp_urls}' "$TMP/record")"
  sleep 5
done
pass "The container is not among the sandbox's apps, nor its SSH address among the TCP addresses"

# ---- 2b. A long-lived Claude login in it: said in the record, removed on request (made-up logins)

info "2b. A long-lived Claude login stored in the container..."
FAKE="sk-ant-ort01-FAKE-$ID"
put_login() { on "$RAW" "$TMP/key1" "mkdir -p ~/.claude && cat > ~/.claude/.credentials.json && chmod 600 ~/.claude/.credentials.json" || fail "writing the made-up login"; }
# The first check after this moment (at most one a minute, started by looking at the sandbox)
login_after() {
  local since=$1 end=$((SECONDS + 190))
  while [ "$SECONDS" -lt "$end" ]; do
    curl -sf -m 30 -H "$A" "$API/sandboxes/$SB" > "$TMP/record" || fail "GET /sandboxes/$SB"
    # By the second, and later than it: a check of that very second may have read the old file
    if jq -e --arg t "$since" '(.claude_login.checked_at // "")[0:19] > $t' "$TMP/record" >/dev/null; then jq -r .claude_login.stored "$TMP/record"; return 0; fi
    sleep 3
  done
  fail "no check of the Claude login within 190 s: $(jq -c .claude_login "$TMP/record")"
}
utc() { date -u +%Y-%m-%dT%H:%M:%S; }
put_login <<<"{\"claudeAiOauth\":{\"accessToken\":\"$FAKE-a\",\"expiresAt\":1,\"scopes\":[\"user:inference\"]},\"mcpOAuth\":{\"x\":{\"refreshToken\":\"$FAKE-m\"}}}"
[ "$(login_after "$(utc)")" = false ] && pass "A short-lived sign-in and an MCP server's login: not reported" || fail "a login without a refresh token is reported"
put_login <<<"{\"claudeAiOauth\":{\"accessToken\":\"$FAKE-a\",\"refreshToken\":\"$FAKE-r\",\"expiresAt\":1,\"scopes\":[\"user:inference\"]}}"
on "$RAW" "$TMP/key1" '[ -f ~/.claude/settings.json ] || echo "{}" > ~/.claude/settings.json'
[ "$(login_after "$(utc)")" = true ] && pass "A login with a refresh token: claude_login.stored is true" || fail "the long-lived login is not reported"
grep -q "$FAKE" "$TMP/record" && fail "the login itself is in the sandbox's record"
code=$(as "$P9M_TOKEN" DELETE "/sandboxes/$SB/claude-login")
[ "$code" = 200 ] && jq -e '.claude_login.stored == false' "$TMP/body" >/dev/null || fail "DELETE claude-login: $code $(body)"
on "$RAW" "$TMP/key1" '[ ! -e ~/.claude/.credentials.json ] && [ -f ~/.claude/settings.json ]' && pass "DELETE claude-login: the login is gone, the settings stay" || fail "after DELETE claude-login: $(on "$RAW" "$TMP/key1" 'ls -A ~/.claude')"
docker compose logs --no-color p9m > "$TMP/p9m.log" 2>&1 || fail "Purgatorium's log"
! grep -q "$FAKE" "$TMP/p9m.log" && pass "The login is not in Purgatorium's log" || fail "the login is in Purgatorium's log"

# ---- 3. Removed by hand, brought back by the proxy's call

info "3. docker rm -f p9m-claude-code in the sandbox, then the proxy's call..."
sbx "$SB" docker rm -f p9m-claude-code >/dev/null || fail "docker rm -f in the sandbox"
code=$(as "$T1" POST "/sandboxes/$SB/claude-code")
[ "$code" = 200 ] && [ "$(hostkey "$TMP/body")" = "$HK" ] && pass "POST /sandboxes/$SB/claude-code: 200, the same host key" || fail "the proxy's call: $code $(body)"
[ "$(sbx "$SB" docker inspect -f '{{.State.Running}}' p9m-claude-code 2>/dev/null)" = true ] || fail "the container is not running again"
connect "$RAW" "$TMP/key1"
[ "$(on "$RAW" "$TMP/key1" 'cat ~/.p9m-e2e')" = kept ] && pass "Connected again, the host key unchanged; its home is kept" || fail "the home volume after the container came back"

# ---- 4. A second computer picks the same sandbox while it sleeps

info "4. A second computer (another token, another key) picks it asleep..."
sleep_sandbox "$SB"
start_session "$T2" "$TMP/key2"; S2=$SID
code=$(page "$ADMIN" /desktop/choose -X POST --data-urlencode "id=$S2" --data-urlencode "sandbox=$SB")
[ "$code" = 200 ] && grep -q "Waking $RAW" "$TMP/page" && pass "Picked asleep: $(text)" || fail "the pick of a sleeping sandbox: $code $(text)"
st=$(wait_session "$T2" "$S2")
[ "$st" = ready ] && [ "$(hostkey "$TMP/session")" = "$HK" ] || fail "the second request: $(cat "$TMP/session")"
[ "$(status "$SB")" = running ] && pass "Woken, ready, the same host key" || fail "it says $(status "$SB")"
connect "$RAW" "$TMP/key2"
connect "$RAW" "$TMP/key1"
pass "Both keys get in: the second did not replace the first"

# ---- 5. Asleep: the proxy's call wakes it, within the bound

info "5. Asleep again: the proxy's call and one connection, timed..."
sleep_sandbox "$SB"
t0=$SECONDS
code=$(as "$T1" POST "/sandboxes/$SB/claude-code")
[ "$code" = 200 ] || fail "the proxy's call on a sleeping sandbox: $code $(body)"
connect "$RAW" "$TMP/key1"
took=$((SECONDS - t0))
[ "$took" -le "$WAKE_BOUND" ] && pass "Woken and connected in ${took} s (at most $WAKE_BOUND)" || fail "waking and connecting took ${took} s, over $WAKE_BOUND"
[ "$(hostkey "$TMP/body")" = "$HK" ] || fail "the host key changed after the wake"

# ---- 5b. The second computer signs out: its key goes

info "5b. The second token revoked (DELETE /tokens/self, as uninstall does), then the proxy's call..."
[ "$(as "$T2" DELETE /tokens/self)" = 200 ] || fail "DELETE /tokens/self with the second token: $(body)"
code=$(as "$T1" POST "/sandboxes/$SB/claude-code")
[ "$code" = 200 ] || fail "the proxy's call after the revoke: $code $(body)"
# A qemu VM sees /inner through virtiofsd --cache=auto: a name it looked up stays cached up to about 1 s, so the
# file the revoke replaced can still be read there for that long. Up to 10 s, then the login itself must fail.
gone=
for _ in $(seq 1 10); do
  if ! sbx "$SB" grep -q p9m-e2e-key2 /inner/claude-code/authorized_keys; then gone=1; break; fi
  sleep 1
done
[ -n "$gone" ] || fail "the revoked token's key is still in authorized_keys after 10 s"
if on "$RAW" "$TMP/key2" true 2>/dev/null; then fail "the revoked token's key still logs in"; fi
connect "$RAW" "$TMP/key1"
pass "The revoked token's key no longer gets in; the first one's still does"
# Its image out again: one copy of it in a sandbox at a time on the runner's disk
unload "$SB"

# ---- 6. New sandbox on the chooser

info "6. New sandbox on the chooser..."
start_session "$T1" "$TMP/key1"; S3=$SID
code=$(page "$ADMIN" /desktop/choose -X POST --data-urlencode "id=$S3" --data-urlencode new=1)
# The token's list first: a sandbox made is removed at the end, also when the page is wrong
[ "$(as "$T1" GET /sandboxes)" = 200 ] || fail "GET /sandboxes with the token: $(body)"
NEW=$(jq -r --arg sb "$SB" '[.[] | .name | select(. != $sb)][0] // empty' "$TMP/body")
[ "$code" = 200 ] || fail "New sandbox: $code $(text)"
[ -n "$NEW" ] || fail "no new sandbox on the token's list: $(jq -c '[.[].name]' "$TMP/body")"
NEW_RAW=${NEW#p9m-}
grep -q "Starting the session in $NEW_RAW" "$TMP/page" && pass "Created $NEW, on the token's list: $(text)" || fail "the New sandbox page: $(text)"
[ "$(curl -sf -m 30 -H "$A" "$API/sandboxes/$NEW" | jq -r .owner)" = admin ] && pass "...owned by the user who picked" || fail "the new sandbox's owner"
st=$(wait_session "$T1" "$S3" 600)
if [ "$st" = failed ]; then
  # Expected here: its bring-up started before this test could load the image (not published) into its Docker
  info "Its first bring-up: $(jq -r .error "$TMP/session" | tail -1)"
  load_image "$NEW"
  code=$(as "$T1" POST "/sandboxes/$NEW/claude-code")
  [ "$code" = 200 ] || fail "the proxy's call on the new sandbox: $code $(body)"
  cp "$TMP/body" "$TMP/session"
  pass "The proxy's call brought its container up once the image was there"
else
  pass "Ready"
fi
jq -e --arg addr "$NEW_RAW-claude-code-tcp.$DOMAIN:443" '.claude_code.address == $addr' "$TMP/session" >/dev/null || fail "the new sandbox's claude_code: $(cat "$TMP/session")"
ssh_config "$NEW_RAW" "$(hostkey "$TMP/session")"
connect "$NEW_RAW" "$TMP/key1"
on "$NEW_RAW" "$TMP/key1" 'command -v claude >/dev/null && docker ps >/dev/null' && pass "The key gets into the new sandbox's container, claude and docker there" || fail "claude or docker in the new sandbox's container"
[ "$(hostkey "$TMP/session")" != "$HK" ] || fail "the new sandbox has the first one's host key"

echo
pass "Claude desktop sessions in the claude-code container work end to end"
