#!/usr/bin/env bash
# Integration test: the audit log (docs/audit-log.md) of a running stack.
#   1. a personal token is made over the API; with it a sandbox is created over MCP (through Traefik, as an agent
#      reaches it), a file written and read back, the sandbox stopped; a web request to its app (a secret-looking value
#      in its query) wakes it; a sign-in with a wrong admin password; a call on the API port with a forged X-Real-Ip; a
#      token limited to the sandbox is refused its events; the sandbox is deleted, its owner's token reads its events;
#      the token is revoked
#   2. GET /audit holds those acts in that order, with who, how, from where and on what; exactly one sandbox.wake, the
#      forged address not believed
#   3. GET /audit/verify is ok; the month files in data/audit/ are 0600
#   4. the JSONL export up to a time is the files' lines up to it; the CSV has the header and as many records
#   5. a copy of data/audit/ verifies with scripts/verify-audit.mjs; one character changed in it, it names the line
#   6. neither ADMIN_TOKEN, nor the token of step 1, nor the wrong password, nor the wake's query value is anywhere
#      under data/audit/ (searched again at the end, after step 7)
#   7. AUDIT_SYSLOG=tcp://… to a collector in a container on the stack's network: the events arrive there, octet-counted
#      RFC 5424 lines, the same as in the file (.env is changed for it and put back, Purgatorium recreated twice, and
#      its API waited for each time)
#
# Run it from the stack's folder (where docker compose finds the stack), with node on the host (an auditor's check
# runs scripts/verify-audit.mjs there).
# Usage: P9M_TOKEN=… [P9M_API=http://localhost:8081] [APP_BASE=http://localhost] bash tests/audit.sh
#
# Env vars (optional):
#   SYSLOG_CHECK - 1 (default): step 7; 0: skip it (.env is not touched, nothing is recreated)

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
API=${P9M_API:-http://localhost:8081} APP=${APP_BASE:-http://localhost} DOMAIN=${HOST_DOMAIN:-lvh.me}
UI_HOST=${P9M_UI_HOST:-p9m.$DOMAIN}
here=$(cd "$(dirname "$0")" && pwd)
. "$here/sandbox-exec.sh"   # unnamed
command -v node >/dev/null || fail "no node on this host: the log's copy is checked with scripts/verify-audit.mjs, as an auditor would"
# The checks that read JSON, CSV and the log (tests/audit/check.mjs): each prints what it found, or why not
check() { node "$here/audit/check.mjs" "$@"; }
# has <text> <pattern>: the text in a variable, never a pipe into grep -q (with pipefail the writer's broken pipe
# would fail the check)
has() { grep -q -- "$2" <<<"$1"; }

p9m_id=$(docker compose ps -q p9m)
[ -n "$p9m_id" ] || fail "no p9m container: run this where docker compose finds the stack"
image=$(docker inspect --format '{{.Config.Image}}' "$p9m_id")
project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$p9m_id")

work=$(mktemp -d)
token='' token_id='' revoke='' made='' listener='' env_save=''
# Also when a step fails: the sandbox, the tokens, the collector, .env (and Purgatorium recreated with it)
cleanup() {
  set +e
  [ -z "$made" ] || curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$API/sandboxes/$made"
  for id in $revoke; do
    curl -s -m 30 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$API/tokens/$id"
  done
  [ -z "$listener" ] || docker rm -f "$listener" >/dev/null 2>&1
  if [ -n "$env_save" ] && [ -f "$env_save" ]; then
    cp "$env_save" .env
    timeout 300 docker compose up -d --wait p9m >/dev/null 2>&1 && api_up || echo "WARN: Purgatorium did not come back with .env put back"
  fi
  rm -rf "$work"
}
trap cleanup EXIT

# req <token> <METHOD> <url> [curl args]: prints the status (000: no answer); the body is in $work/body. A body can hold
# a secret (a new token, a sandbox's keys): it is never printed whole, only its error field (err)
req() {
  local tok=$1 method=$2 url=$3
  shift 3
  rm -f "$work/body"
  curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$method" -H "Authorization: Bearer $tok" "$@" "$url" || true
}
err() { check error "$work/body"; }
hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
# Its healthcheck only looks for two files that are there since the stack's first start: --wait is satisfied before
# the new server listens (as tests/backup.sh). A route that is not audited, until it answers; 1 when it never does
api_up() {
  local i
  for i in $(seq 1 100); do
    [ "$(curl -s -m 5 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $P9M_TOKEN" "$API/sandboxes/summary" || true)" = 200 ] && return 0
    sleep 3
  done
  return 1
}
# recreate_p9m <why>: Purgatorium recreated with .env as it is now, healthy and answering
recreate_p9m() {
  timeout 300 docker compose up -d --wait p9m >/dev/null 2>&1 \
    || { docker compose logs --no-color --tail=50 p9m || true; fail "the stack did not come back healthy $1"; }
  api_up || fail "Purgatorium's API does not answer within 5 minutes $1"
}
# copy_log <dest>: data/audit/ as an auditor would get it (docker cp writes it as the host user). An event written
# meanwhile may be caught half-way: copied again, up to three times, until every month file ends with its newline
copy_log() {
  local i
  for i in 1 2 3; do
    rm -rf "$1"
    docker cp "$(docker compose ps -q p9m):/app/data/audit" "$1" >/dev/null || fail "cannot copy /app/data/audit out of the p9m container"
    check whole "$1" >/dev/null && return 0
    sleep 1
  done
  fail "the copy of data/audit/: $(check whole "$1")"
}

echo ""
echo "=== Audit log integration test ==="

# Everything this script does is recorded after this time (the host's clock is the container's)
start=$(date -u -d '2 seconds ago' +%Y-%m-%dT%H:%M:%SZ)

# ── 1. The acts ──────────────────────────────────────────────────────────────
tname="audit-e2e-$$-$(hex 2)"
code=$(req "$P9M_TOKEN" POST "$API/tokens" -H 'Content-Type: application/json' -d "{\"name\":\"$tname\",\"expires_in\":\"30d\"}")
[ "$code" = 201 ] || fail "POST /tokens answered $code: $(err)"
token=$(check get "$work/body" token) && token_id=$(check get "$work/body" id) || fail "POST /tokens: an answer without token and id"
[ -n "$token" ] && [ -n "$token_id" ] || fail "POST /tokens: an answer without token and id"
revoke=$token_id
rm -f "$work/body"
pass "a personal token is made over the API (id $token_id)"

# Over MCP, through Traefik like any agent: the event's ip is the client's, as Traefik passes it on. The starter
# template: its app (http-echo) is the address a web request wakes it by below
rm -f "$work/body"
code=$(curl -s -m 600 --noproxy '*' -o "$work/body" -w '%{http_code}' -H "Host: $UI_HOST" -H "Authorization: Bearer $token" \
  -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' \
  -d "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"tools/call\",\"params\":{\"name\":\"create_sandbox\",\"arguments\":{\"template\":\"starter\"}}}" \
  "$APP/mcp") || true
[ "$code" = 200 ] || { unnamed "create_sandbox over MCP"; fail "POST /mcp (through Traefik, Host $UI_HOST) answered $code: $(err)"; }
# The answer holds the sandbox's keys: only its name is taken
full=$(check mcp-name "$work/body") || { unnamed "create_sandbox over MCP"; fail "create_sandbox over MCP: $full"; }
rm -f "$work/body"
made=$full
pass "a sandbox is created with it over MCP: $full"

fpath=/root/audit-e2e.txt
printf 'audit e2e %s ő\n' "$$" > "$work/file"
fsize=$(wc -c < "$work/file" | tr -d ' ')
# Just made, its own Docker may not answer for a few seconds (409, reason docker_starting): each try is recorded
for i in $(seq 1 30); do
  code=$(req "$token" PUT "$API/sandboxes/$full/files/content?path=$fpath" -H 'Content-Type: application/octet-stream' --data-binary "@$work/file")
  [ "$code" = 409 ] && [ "$(check get "$work/body" reason 2>/dev/null)" = docker_starting ] && [ "$i" -lt 30 ] || break
  sleep 2
done
[ "$code" = 201 ] || fail "writing $fpath answered $code: $(err)"
code=$(req "$token" GET "$API/sandboxes/$full/files/content?path=$fpath")
[ "$code" = 200 ] || fail "reading $fpath answered $code: $(err)"
cmp -s "$work/body" "$work/file" || fail "the file read back is not the one written"
pass "a file is written into it and read back ($fsize bytes)"
# A large one, read slower than the sandbox sends it: Purgatorium pauses the sandbox's tar meanwhile, and loses nothing
head -c 50000000 /dev/urandom > "$work/big"
code=$(req "$token" PUT "$API/sandboxes/$full/files/content?path=/root/audit-e2e-big.bin" -H 'Content-Type: application/octet-stream' --data-binary "@$work/big")
[ "$code" = 201 ] || fail "writing a 50 MB file answered $code: $(err)"
code=$(req "$token" GET "$API/sandboxes/$full/files/content?path=/root/audit-e2e-big.bin" --limit-rate 10M)
[ "$code" = 200 ] || fail "reading the 50 MB file answered $code: $(err)"
cmp -s "$work/body" "$work/big" || fail "the 50 MB file read back slowly is not the one written"
rm -f "$work/big" "$work/body"
pass "a 50 MB file is read back slowly, whole"

code=$(req "$token" POST "$API/sandboxes/$full/stop")
[ "$code" = 200 ] || fail "POST /sandboxes/$full/stop answered $code: $(err)"
# Until it reads as stopped, then a few seconds more: Traefik may still hold its router for a moment, and a request
# then makes Sablier start it by itself, with no sandbox.wake
for i in $(seq 1 30); do
  code=$(req "$P9M_TOKEN" GET "$API/sandboxes/$full")
  [ "$code" = 200 ] && [ "$(check get "$work/body" status 2>/dev/null)" = exited ] && break
  [ "$i" -lt 30 ] || fail "$full does not read as stopped 60 s after POST stop (status $code)"
  sleep 2
done
sleep 5
pass "it is stopped over REST"

# A visitor's request to its app wakes it (APPS_ACCESS_DEFAULT=public on CI; otherwise a sign-in page answers and
# nothing wakes). The query holds a secret-looking value that must not reach the log; the polls while it wakes (the
# waiting page) must not add a wake each
wake_host="${full#p9m-}-inner-http-echo-port5678.$DOMAIN"
wake_ua="p9m-audit-e2e/$$"
wake_secret="wake-secret-$(hex 12)"
wake() { curl -s -m 10 --noproxy '*' -A "$wake_ua" -H "Host: $wake_host" "$APP/?access_token=$wake_secret" || true; }
# The first answer is Purgatorium's waiting page: this request is the one that wakes it (as tests/sablier-wake.sh)
body=$(wake)
has "$(tr '[:upper:]' '[:lower:]' <<<"$body")" 'waking up' || fail "the first request to $wake_host did not get the waiting page: $(head -c 200 <<<"$body" | tr '\n' ' ')"
woke=''
for i in $(seq 1 45); do
  body=$(wake)
  if has "$body" hello; then woke=1; break; fi
  sleep 2
done
[ -n "$woke" ] || fail "a request to $wake_host did not wake it within 90 s (last answer: $(head -c 200 <<<"$body" | tr '\n' ' '))"
pass "a web request to its app wakes it ($i requests until the app answered)"

# One wrong password from this address: five are free per address (services/loginGuard.ts), thirty an hour for the
# admin from all addresses together, so neither the admin nor the scripts after this one are locked out. The Origin
# is the API's own: a cross-site sign-in is refused before it is even looked at (and not recorded)
wrong="wrong-$(hex 12)"
code=$(curl -s -m 30 -o /dev/null -w '%{http_code}' -H "Origin: $API" --data-urlencode 'username=admin' \
  --data-urlencode "password=$wrong" "$API/login") || true
[ "$code" = 303 ] || fail "POST /login answered $code (303 back to the sign-in page expected)"
pass "a sign-in with a wrong admin password is tried"

# On the API port nobody's X-Real-Ip or X-Forwarded-For is believed: the event gets the connection's address
forged=203.0.113.99
ipmark="audit-e2e-ip-$$-$(hex 3)"
code=$(req "$P9M_TOKEN" GET "$API/audit?limit=1&action=$ipmark" -H "X-Real-Ip: $forged" -H "X-Forwarded-For: $forged")
[ "$code" = 200 ] || fail "GET /audit with a forged X-Real-Ip answered $code: $(err)"
pass "a call on the API port with a forged X-Real-Ip ($forged) is made"

code=$(req "$P9M_TOKEN" POST "$API/tokens" -H 'Content-Type: application/json' \
  -d "{\"name\":\"$tname-scoped\",\"expires_in\":\"30d\",\"sandbox\":\"$full\"}")
[ "$code" = 201 ] || fail "POST /tokens for one sandbox answered $code: $(err)"
scoped=$(check get "$work/body" token) && scoped_id=$(check get "$work/body" id) || fail "POST /tokens: an answer without token and id"
[ -n "$scoped" ] && [ -n "$scoped_id" ] || fail "POST /tokens: an answer without token and id"
revoke="$token_id $scoped_id"
rm -f "$work/body"
code=$(req "$scoped" GET "$API/sandboxes/$full/audit")
[ "$code" = 403 ] || fail "a token limited to the sandbox got $code on /sandboxes/$full/audit (403 expected)"
code=$(req "$P9M_TOKEN" DELETE "$API/tokens/$scoped_id")
[ "$code" = 200 ] || fail "revoking the limited token answered $code: $(err)"
scoped='' revoke=$token_id
pass "a token limited to the sandbox gets 403 on its events"

code=$(req "$token" DELETE "$API/sandboxes/$full")
[ "$code" = 200 ] || fail "DELETE /sandboxes/$full answered $code: $(err)"
made=''
pass "it is deleted (archived)"

# Its owner's token: the sandbox's events, also after it was deleted. An event is written just after its answer:
# a few tries until the delete is there
for i in $(seq 1 15); do
  code=$(req "$token" GET "$API/sandboxes/$full/audit?limit=100")
  [ "$code" = 200 ] && check has-action "$work/body" sandbox.delete >/dev/null && break
  [ "$i" -lt 15 ] || fail "its owner's token: /sandboxes/$full/audit answered $code, without its delete"
  sleep 1
done
out=$(SANDBOX=$full check owner-view "$work/body") || fail "its owner's token on /sandboxes/$full/audit: $out"
pass "its owner's personal token reads its events, after the delete too ($out)"

code=$(req "$P9M_TOKEN" DELETE "$API/tokens/$token_id")
[ "$code" = 200 ] || fail "revoking the token answered $code: $(err)"
revoke=''
code=$(req "$token" GET "$API/me")
[ "$code" = 401 ] || fail "the revoked token still works (GET /me: $code)"
pass "the token is revoked"

# ── 2. What GET /audit holds ─────────────────────────────────────────────────
for i in $(seq 1 15); do
  code=$(req "$P9M_TOKEN" GET "$API/audit?from=$start&limit=500")
  [ "$code" = 200 ] || fail "GET /audit answered $code: $(err)"
  out=$(TOKEN_NAME=$tname TOKEN_ID=$token_id SANDBOX=$full FILE_PATH=$fpath FILE_SIZE=$fsize WAKE_HOST=$wake_host check order "$work/body") && break
  [ "$i" -lt 15 ] || fail "GET /audit: $out"
  sleep 1
done
pass "GET /audit holds them in this order: $out"
out=$(SANDBOX=$full WAKE_HOST=$wake_host WAKE_UA=$wake_ua check wake "$work/body") || fail "sandbox.wake: $out"
pass "exactly one sandbox.wake for it: $out"
out=$(MARKER=$ipmark FORGED=$forged check ip "$work/body") || fail "the call with a forged X-Real-Ip: $out"
pass "the call with a forged X-Real-Ip is recorded with the connection's address ($out), not $forged"

# ── 3. The chain, the files' mode ────────────────────────────────────────────
code=$(req "$P9M_TOKEN" GET "$API/audit/verify")
[ "$code" = 200 ] || fail "GET /audit/verify answered $code: $(err)"
[ "$(check get "$work/body" ok)" = true ] || fail "GET /audit/verify: not ok: $(tr -d '\n' < "$work/body" | head -c 300)"
pass "GET /audit/verify is ok ($(check get "$work/body" events) events)"
# Written 0600 by the server (root in its container): asked inside it, the host user may not enter the folder
modes=$(docker exec "$p9m_id" node -e '
  const fs = require("fs"), dir = "/app/data/audit"
  console.log("dir " + (fs.statSync(dir).mode & 0o777).toString(8))
  for (const f of fs.readdirSync(dir).filter(n => /^\d{4}-\d{2}\.jsonl$/.test(n))) console.log(f + " " + (fs.statSync(dir + "/" + f).mode & 0o777).toString(8))')
files=$(grep -v '^dir ' <<<"$modes" || true)
[ -n "$files" ] || fail "no month file in data/audit/"
if grep -v ' 600$' <<<"$files"; then fail "a month file in data/audit/ is not 0600 (above)"; fi
pass "the month files are 0600 ($(tr '\n' ' ' <<<"$files")); the folder is $(grep '^dir ' <<<"$modes" | cut -d' ' -f2)"

# ── 4. The export, up to a fixed time ────────────────────────────────────────
# Every GET /audit and export is itself recorded, so "the whole log" grows with each look: the range ends at the newest
# event now. Its time is the upper bound (to); events are written in seq order, each stamped when written, so every
# later one has a time from this one on, and those of the same millisecond are already written when the export runs
code=$(req "$P9M_TOKEN" GET "$API/audit?limit=1")
[ "$code" = 200 ] || fail "GET /audit answered $code: $(err)"
newest=$(check newest "$work/body") || fail "GET /audit: $newest"
to=${newest#* }
for f in jsonl csv; do
  code=$(req "$P9M_TOKEN" GET "$API/audit/export?format=$f&to=$to")
  [ "$code" = 200 ] || fail "GET /audit/export?format=$f answered $code: $(err)"
  mv "$work/body" "$work/export.$f"
done

# ── 5. A copy of the folder, as an auditor would get it ──────────────────────
# After the export: every event up to $to is in it
copy_log "$work/audit"
out=$(node "$here/../scripts/verify-audit.mjs" "$work/audit") || fail "scripts/verify-audit.mjs on the copy: $out"
pass "a copy of data/audit/ verifies with scripts/verify-audit.mjs: $(tail -n 1 <<<"$out")"
cp -r "$work/audit" "$work/tampered"
where=$(check tamper "$work/tampered") || fail "could not change the copy: $where"
rc=0
out=$(node "$here/../scripts/verify-audit.mjs" "$work/tampered") || rc=$?
[ "$rc" = 1 ] || fail "one character changed in ${where% *} line ${where#* }: verify-audit.mjs exited $rc: $out"
has "$out" "in ${where% *} at line ${where#* } " || fail "verify-audit.mjs does not name ${where% *} line ${where#* }: $out"
pass "one character changed in the copy: it exits 1 and names ${where% *} line ${where#* }"

out=$(check export-jsonl "$work/audit" "$work/export.jsonl" "$to") || fail "format=jsonl&to=$to: $out"
pass "the JSONL export up to $to is the files' lines up to it ($out)"
out=$(check export-csv "$work/export.csv" "$work/export.jsonl") || fail "format=csv&to=$to: $out"
pass "the CSV export has the header and as many records, in the same order ($out)"

# ── 6. No secret in the log ──────────────────────────────────────────────────
admin_token=$(sed -n 's/^ADMIN_TOKEN=//p' .env 2>/dev/null | tail -n 1 | tr -d '"'"'" || true)
# no_secret <copy> <when>
no_secret() {
  local out
  out=$(SECRET_1=$P9M_TOKEN SECRET_2=$token SECRET_3=$wrong SECRET_4=$admin_token SECRET_5=$wake_secret check secrets "$1") \
    || fail "a secret is in data/audit/ $2 (1: P9M_TOKEN, 2: the personal token, 3: the wrong password, 4: .env's ADMIN_TOKEN, 5: the wake's query value): $out"
  pass "neither ADMIN_TOKEN, nor the personal token, nor the wrong password, nor the wake's query value is under data/audit/ $2"
}
no_secret "$work/audit" "(the copy above)"

# ── 7. Forwarding to a syslog collector ──────────────────────────────────────
if [ "${SYSLOG_CHECK:-1}" = 1 ]; then
  [ -f .env ] || fail "no .env here: run this from the root of the checkout the stack runs from"
  # The stack's own network, which Purgatorium is on: the collector is reached by its container name. Started with the
  # host's docker, which does not go through docker-filter (only Traefik, Sablier and Purgatorium do)
  net="${project}_default"
  has "$(docker inspect --format '{{range $k, $v := .NetworkSettings.Networks}}{{println $k}}{{end}}' "$p9m_id")" "^$net\$" \
    || fail "Purgatorium is not on $net"
  listener="p9m-audit-collector-$$"
  docker run -d --name "$listener" --network "$net" -v "$here/audit:/t:ro" --entrypoint node "$image" /t/listener.mjs 5140 >/dev/null \
    || fail "the collector container did not start"
  for i in $(seq 1 30); do
    if has "$(docker logs "$listener" 2>&1)" '^listening '; then break; fi
    [ "$i" -lt 30 ] || fail "the collector does not listen after 30 s: $(docker logs --tail 5 "$listener" 2>&1)"
    sleep 1
  done
  info "AUDIT_SYSLOG=tcp://$listener:5140"
  env_save="$work/env"
  cp .env "$env_save"
  { grep -v '^AUDIT_SYSLOG=' "$env_save" || true; printf 'AUDIT_SYSLOG=tcp://%s:5140\n' "$listener"; } > .env
  recreate_p9m "with AUDIT_SYSLOG"
  [ "$(docker compose exec -T p9m printenv AUDIT_SYSLOG)" = "tcp://$listener:5140" ] \
    || fail "Purgatorium's container has no AUDIT_SYSLOG: docker-compose.yml must pass it to p9m"
  # An act with a mark of its own: a read whose filter is recorded in its event. The ő makes its line longer in bytes
  # than in characters: a frame counted in characters would break the next one
  mark="audit-e2e-$$-$(hex 3)"
  code=$(req "$P9M_TOKEN" GET "$API/audit?limit=1&action=$mark-%C5%91")
  [ "$code" = 200 ] || fail "GET /audit answered $code: $(err)"
  # A collector that was not there yet is tried again after 5 s, 10 s, 20 s… (services/audit/syslog.ts)
  for i in $(seq 1 90); do
    docker logs "$listener" > "$work/frames.log" 2>&1
    out=$(MARKER="$mark-ő" check frames "$work/frames.log") && break
    [ "$i" -lt 90 ] || { docker compose logs --no-color p9m 2>/dev/null | grep '\[audit\]' | tail -n 10 || true; fail "the collector: $out"; }
    sleep 1
  done
  seq=${out% *} hash=${out#* }
  code=$(req "$P9M_TOKEN" GET "$API/audit?action=audit.read&limit=50")
  [ "$code" = 200 ] || fail "GET /audit answered $code: $(err)"
  [ "$(check event-hash "$work/body" "$seq")" = "$hash" ] || fail "the event the collector got (#$seq) is not the one in the file"
  pass "the events reach the collector as octet-counted RFC 5424 lines: audit.head at start, then the act (#$seq), as in the file"

  info "AUDIT_SYSLOG put back"
  cp "$env_save" .env
  env_save=''
  recreate_p9m "with .env put back"
  [ "$(docker compose exec -T p9m printenv AUDIT_SYSLOG || true)" != "tcp://$listener:5140" ] \
    || fail "with .env put back Purgatorium still forwards to the collector"
  docker rm -f "$listener" >/dev/null
  listener=''
  pass "with .env put back Purgatorium is recreated without the collector, and its API answers"
fi

# Again at the end: what the syslog part and the recreates wrote too
copy_log "$work/audit-end"
no_secret "$work/audit-end" "at the end"
token=''

echo ""
echo -e "${GREEN}=== Audit log test passed ===${RESET}"
