#!/usr/bin/env bash
# Integration test: the reader of the sandboxes' own Docker (p9m-inner; docs/security.md) and what its trouble does to
# the rest of Purgatorium:
#   - a terminal in a Debian and in an Alpine container, and the shell in it ends when the terminal is closed;
#   - a sandbox whose Docker answers without end, a byte in each chunk: another one's containers, logs and terminals go on;
#   - the reader paused: a create, a wake and a sandbox's own terminal work without it;
#   - the reader killed: back within 10 s; what was open says so and can be opened again; the round that reads the apps
#     goes on, and a closed app stays closed.
# It prints four figures, into the job's summary too: the reader's memory at rest, the time to the first log line, a key's
# echo in a container, and the time until it is back.
#
# Each part runs also when one before it failed; the script fails at the end then, and names them.
#
# Run it from the root of the checkout the stack runs from. On sysbox and gVisor.
# Usage: P9M_TOKEN=… P9M_PASSWORD=… (ADMIN_LOGIN=on) bash tests/inner-reader.sh
# Env vars (optional): P9M_API (http://localhost:8081), HOST_DOMAIN (lvh.me), TRAEFIK_URL (http://localhost)

set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"   # name_of, unnamed

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
info() { echo -e "${YELLOW}----${RESET} $*"; }
fail() {
  echo -e "${RED}FAIL${RESET}: $*"
  docker compose logs --no-color --tail 40 p9m p9m-executor p9m-inner 2>&1 | cut -c1-300 || true
  exit 1
}
figure() { info "FIGURE $1: $2"; [ -z "${GITHUB_STEP_SUMMARY:-}" ] || echo "- p9m-inner, $1: $2" >> "$GITHUB_STEP_SUMMARY"; }

P9M_API="${P9M_API:-http://localhost:8081}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
: "${P9M_PASSWORD:?set P9M_PASSWORD to the ADMIN_PASSWORD of the stack}"
ALPINE=ghcr.io/csakaszamok/alpine:3.22

# The sandboxes' names without the prefix, set once the server has named them
GOOD= BAD= LATER=
work=$(mktemp -d)
began=$(date +%s)
failed=()
cleanup() {
  local r=$?
  set +e
  docker unpause "$inner" >/dev/null 2>&1
  for n in $(cat "$work"/*.name 2>/dev/null); do curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$n" & done
  wait
  rm -rf "${work:?}"
  exit "$r"
}
inner=$(docker compose ps -q p9m-inner)
[ -n "$inner" ] || { echo "no p9m-inner container: the docker-compose.yml of 0.26.0 or later runs one"; exit 1; }
trap cleanup EXIT

# part <function> <in words>: in a shell of its own, which a fail ends; then the reader is there again for the next one
part() {
  local r=0
  echo ""; info "$2"
  # Not `( … ) || r=$?`: set -e counts for nothing in there
  set +e
  ( set -e; "$1" ); r=$?
  docker unpause "$inner" >/dev/null 2>&1
  for _ in $(seq 1 60); do [ "$(containers "$GOOD" 5)" = 200 ] && break; sleep 1; done
  set -e
  [ "$r" = 0 ] || failed+=("$2")
}

ms() { echo $(( $(date +%s%N) / 1000000 )); }
median() { sort -n | awk '{ a[NR] = $1 } END { print a[int((NR + 1) / 2)] }'; }
started() { docker inspect -f '{{.State.StartedAt}}' "$inner"; }
# api <METHOD> <path> [curl args]: the status; the body is in $work/body
api() { curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$P9M_API$2" "${@:3}" || true; }
containers() { api GET "/sandboxes/p9m-$1/containers" -m "${2:-20}"; }
app() { curl -s -m 5 -H "Host: $GOOD-$1.$HOST_DOMAIN" "$TRAEFIK_URL/" 2>/dev/null | head -c 5 || true; }
wait_app() { local t; t=$(date +%s); until [ "$(app "$1")" = hello ]; do [ $(( $(date +%s) - t )) -lt "$2" ] || return 1; sleep 1; done; }
# make <whose> <template>: the name the server gives it goes to $work/<whose>.name
make() {
  local code
  code=$(curl -s -m 600 -o "$work/$1.made" -w '%{http_code}' -X POST -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' \
    -d "{\"template\":\"$2\",\"idle_timeout\":\"2h\"}" "$P9M_API/sandboxes" || true)
  # Its answer holds keys: only a refusal's is kept
  if [ "$code" = 201 ] && name_of "$(cat "$work/$1.made")" > "$work/$1.name"; then echo 201 > "$work/$1.made"
  else
    [ "$code" != 201 ] || : > "$work/$1.made"   # it holds keys: never printed
    echo " ($code)" >> "$work/$1.made"
    case "$code" in 4*) ;; *) unnamed "the $1 sandbox ($code)";; esac
  fi
}
made() { [ "$(cat "$work/$1.made")" = 201 ] || fail "POST /sandboxes ($1): $(head -c 400 "$work/$1.made")"; }
raw_of() { sed 's/^p9m-//' "$work/$1.name"; }
state() { docker inspect -f '{{.State.Status}}' "p9m-$1" 2>/dev/null || true; }
inside() { docker exec "p9m-$1" "${@:2}"; }
# first_line: ms until the first line of a container's log is there
first_line() {
  local from l
  from=$(ms)
  while IFS= read -r l; do
    if [[ "$l" == 'event: line'* ]]; then echo $(( $(ms) - from )); return 0; fi
  done < <(curl -sN -m 20 -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/p9m-$GOOD/logs/stream" 2>/dev/null)
  return 1
}

# ── Terminals ────────────────────────────────────────────────────────────────
cookie=$(curl -s -m 30 -D - -o /dev/null -H "Origin: $P9M_API" --data-urlencode "username=admin" --data-urlencode "password=$P9M_PASSWORD" "$P9M_API/login" \
  | tr -d '\r' | sed -n 's/^[Ss]et-[Cc]ookie: \(p9m_session=[^;]*\).*/\1/p' | head -1 || true)
[ -n "$cookie" ] || fail "no session from POST /login (ADMIN_LOGIN=on, P9M_PASSWORD?)"
# client <file for its lines> <raw name> <container|-> <mark> <seconds|lost>
client() { docker compose exec -T p9m node -e "$(cat tests/terminal-client.cjs)" "$P9M_API" "p9m-$2" "$3" "$4" "$5" <<<"$cookie" > "$1" 2>&1; }
ready() {
  for _ in $(seq 1 200); do
    grep -q '^READY$' "$1" 2>/dev/null && return 0
    if grep -q '^FAILED ' "$1" 2>/dev/null; then break; fi
    sleep 0.5
  done
  fail "$2: $(tail -3 "$1")"
}
# running <container> <mark>: how many processes there run what the terminal left. The pattern does not find itself
running() {
  # shellcheck disable=SC2016
  inside "$GOOD" docker exec "$1" sh -c 'for p in /proc/[0-9]*/cmdline; do tr "\0" " " < "$p"; echo; done 2>/dev/null | grep -c "sleep [${1%?????}]${1#?}" || true' sh "$2" | tr -d '[:space:]'
}
# terminal <container>: opened, used and closed; its echo's median is in $work/echo
terminal() {
  local mark=$((100000 + RANDOM)) left='' seen='' pid
  client "$work/t" "$GOOD" "$1" "$mark" 5 & pid=$!
  ready "$work/t" "a terminal in $1"
  # The shell may not have started it yet; the terminal stays open for 5 seconds
  for _ in $(seq 1 8); do seen=$(running "$1" "$mark"); [ "$seen" = 1 ] && break; sleep 0.3; done
  [ "$seen" = 1 ] || fail "what the terminal in $1 started is not found ('$seen'): its end would show nothing"
  wait "$pid" || fail "the terminal in $1: $(tail -3 "$work/t")"
  for _ in $(seq 1 15); do left=$(running "$1" "$mark"); [ "$left" = 0 ] && break; sleep 1; done
  [ "$left" = 0 ] || fail "the shell in $1 runs on after its terminal was closed"
  sed -n 's/^ECHO //p' "$work/t" > "$work/echo"
}

echo ""
echo "=== The reader of the sandboxes' Docker ==="

figure "memory at rest" "$(docker stats --no-stream --format '{{.MemUsage}}' "$inner")"

make good starter & make bad empty & wait
made good; made bad
GOOD=$(raw_of good) BAD=$(raw_of bad)
wait_app inner-http-echo-port5678 180 || fail "the app of $GOOD never answered"
inside "$GOOD" docker run -d --name deb debian:13-slim sh -c 'while :; do echo tick; sleep 1; done' >/dev/null || fail "no Debian container in $GOOD"
inside "$GOOD" docker run -d --name alp "$ALPINE" sleep 86400 >/dev/null || fail "no Alpine container in $GOOD"
inside "$GOOD" docker run -d --name closed -p 5680:5678 -l p9m.access=owner hashicorp/http-echo -text=hello >/dev/null || fail "no closed app in $GOOD"
code=$(containers "$GOOD"); [ "$code" = 200 ] || fail "the containers of $GOOD: $code $(head -c 300 "$work/body")"
for c in deb alp http-echo; do jq -e --arg n "$c" '.containers | any(.name == $n and .state == "running")' "$work/body" >/dev/null || fail "$c is not among the containers of $GOOD"; done
pass "the containers of a sandbox are listed"

terminals_and_logs() {
  for c in deb alp; do
    terminal "$c"
    figure "a key's echo in a terminal in $c (median, 95th percentile)" "$(tr ' ' '/' < "$work/echo") ms"
    pass "a terminal in $c runs commands, and what runs in it ends when it is closed"
  done
  : > "$work/lines"
  for _ in 1 2 3 4 5; do first_line >> "$work/lines" || fail "no log line of $GOOD in 20 s"; sleep 1; done
  figure "the first log line (median of 5)" "$(median < "$work/lines") ms"
  pass "the containers' logs are shown"
}

# ── A sandbox's Docker that does not come to an end ──────────────────────────
# With its dockerd's own certificate, so the reader takes it for the sandbox's Docker
read -r -d '' SERVER <<'PY' || true
import socketserver, ssl
context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
context.load_cert_chain("/certs/cert.pem", "/certs/key.pem")
class H(socketserver.BaseRequestHandler):
    def handle(self):
        try:
            s = context.wrap_socket(self.request, server_side=True)
            print("ASKED", s.recv(65536).split(b"\r\n")[0].decode(), flush=True)
            s.sendall(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n1\r\n[\r\n")
            while True: s.sendall(b"1\r\n \r\n" * 500)
        except OSError: pass
class S(socketserver.ThreadingTCPServer):
    allow_reuse_address = True
    daemon_threads = True
S(("0.0.0.0", 9999), H).serve_forever()
PY
asked() { inside "$BAD" docker logs endless 2>/dev/null | grep -c '^ASKED ' || true; }
# <name>:2376, which the web dials, is a port of frps, and the tunnel's end in the sandbox (frpc) dials 127.0.0.1:2376
# there: so the rule is for what goes out from the sandbox itself. PREROUTING never sees it
taken() { tables -t nat "$1" OUTPUT -p tcp --dport 2376 -j REDIRECT --to-ports 9999; }
# iptables in $BAD. gVisor's kernel has only the legacy one, which the image keeps beside the other: its dockerd takes it
# by DOCKER_IPTABLES_LEGACY (runtimes/gvisor.yaml), and so does this
tables() {
  # shellcheck disable=SC2016
  inside "$BAD" sh -c '[ -z "${DOCKER_IPTABLES_LEGACY:-}" ] || PATH="/usr/local/sbin/.iptables-legacy:$PATH"; exec iptables "$@"' iptables "$@"
}
# How the port of $BAD is reached, when it is not as this test needs it
way_in() {
  echo "the answer: $(head -c 300 "$work/body")"
  { tables --version; tables -t nat -L -v -n; } 2>&1 | cut -c1-200 | head -40
  inside "$BAD" sh -c 'ss -tnp 2>/dev/null || netstat -tn; tail -n 5 /var/log/*frpc* 2>/dev/null' 2>&1 | cut -c1-200 | head -40
  echo "the test server: $(inside "$BAD" docker logs --tail 10 endless 2>&1)"
}
endless() {
  local code='' before since t slowest=0 line
  asking=()
  trap 'set +e; kill "${asking[@]}" 2>/dev/null; taken -D 2>/dev/null' EXIT
  for _ in $(seq 1 30); do code=$(containers "$BAD"); [ "$code" = 200 ] && break; sleep 2; done
  [ "$code" = 200 ] || fail "the containers of $BAD before its Docker is changed: $code"
  inside "$BAD" docker run -d --name endless --network host -v /certs/server:/certs:ro ghcr.io/csakaszamok/python:3-alpine python3 -u -c "$SERVER" >/dev/null || fail "no test server in $BAD"
  for _ in $(seq 1 20); do inside "$BAD" docker exec endless python3 -c 'import socket; socket.create_connection(("127.0.0.1", 9999), 2)' 2>/dev/null && break; sleep 0.5; done
  taken -I || fail "port 2376 of $BAD cannot be taken"
  # The rule is for new connections only, and those the reader keeps from before are in use every 10 s, so they never
  # go by themselves: a new reader has none
  docker restart -t 1 "$inner" >/dev/null || fail "p9m-inner cannot be restarted"
  for _ in $(seq 1 60); do code=$(containers "$GOOD" 5); [ "$code" = 200 ] && break; sleep 0.5; done
  [ "$code" = 200 ] || fail "the containers of $GOOD after a restart of the reader: $code"
  code=$(containers "$BAD" 40)
  [ "$code" != 200 ] || { way_in; fail "$BAD is still answered by its own Docker: what follows would show nothing"; }
  before=$(asked); [ "$before" -gt 0 ] || { way_in; fail "nobody asked the test server in $BAD ($code)"; }
  since=$(started)
  for _ in 1 2 3; do
    ( while :; do curl -s -m 40 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/p9m-$BAD/containers" || true; sleep 0.2; done ) & asking+=("$!")
  done
  sleep 2
  for _ in $(seq 1 10); do
    t=$(ms); code=$(containers "$GOOD"); t=$(( $(ms) - t ))
    [ "$code" = 200 ] || fail "the containers of $GOOD beside such a sandbox: $code after $t ms: $(head -c 300 "$work/body")"
    [ "$t" -le "$slowest" ] || slowest=$t
  done
  terminal alp
  line=$(first_line) || fail "no log line of $GOOD beside such a sandbox"
  kill "${asking[@]}" 2>/dev/null || true; wait "${asking[@]}" 2>/dev/null || true; asking=()
  [ "$(asked)" -gt "$before" ] || fail "nobody asked the test server in $BAD meanwhile: this shows nothing"
  [ "$(started)" = "$since" ] || fail "the reader ended because of $BAD: $(docker compose logs --no-color --tail 5 p9m-inner)"
  info "beside it: containers in $slowest ms at most, a key's echo $(cat "$work/echo") ms, the first log line $line ms"
  pass "a sandbox whose Docker answers without end holds up no other one's containers, logs and terminals"

}

# ── Paused ───────────────────────────────────────────────────────────────────
paused() {
  docker pause "$inner" >/dev/null
  code=$(containers "$GOOD" 5); [ "$code" != 200 ] || fail "the containers of $GOOD are listed with the reader paused: this shows nothing"
  make later empty; made later; LATER=$(raw_of later)
  [ "$(docker inspect -f '{{.State.Paused}}' "$inner")" = true ] || fail "the reader is not paused any more"
  pass "a sandbox is made while the reader stands still"
  code=$(api POST "/sandboxes/p9m-$LATER/stop"); [ "$code" = 200 ] || fail "putting $LATER to sleep with the reader paused: $code $(head -c 300 "$work/body")"
  for _ in $(seq 1 30); do [ "$(state "$LATER")" = exited ] && break; sleep 1; done
  [ "$(state "$LATER")" = exited ] || fail "$LATER does not sleep: $(state "$LATER")"
  code=$(api POST "/sandboxes/p9m-$LATER/start"); [ "$code" = 200 ] || fail "waking $LATER with the reader paused: $code $(head -c 300 "$work/body")"
  [ "$(state "$LATER")" = running ] || fail "$LATER does not run: $(state "$LATER")"
  client "$work/own" "$LATER" - $((100000 + RANDOM)) 1 || fail "the terminal of $LATER with the reader paused: $(tail -3 "$work/own")"
  grep -q '^READY$' "$work/own" || fail "the terminal of $LATER with the reader paused: $(tail -3 "$work/own")"
  [ "$(app inner-http-echo-port5678)" = hello ] || fail "the app of $GOOD does not answer with the reader paused"
  [ "$(docker inspect -f '{{.State.Paused}}' "$inner")" = true ] || fail "the reader is not paused any more"
  pass "a sleep, a wake, a sandbox's own terminal and the apps work while the reader stands still"
  docker unpause "$inner" >/dev/null
  for _ in $(seq 1 30); do code=$(containers "$GOOD" 5); [ "$code" = 200 ] && break; sleep 1; done
  [ "$code" = 200 ] || fail "the containers of $GOOD once the reader goes on: $code"

}

# ── Killed ───────────────────────────────────────────────────────────────────
closed() { curl -s -m 5 -o "$work/closed" -w '%{http_code}' -H "Host: $GOOD-closed-port5680.$HOST_DOMAIN" "$TRAEFIK_URL/" || true; }
is_closed() { code=$(closed); [[ "$code" =~ ^(30[1237]|401|403)$ ]] && ! grep -q '^hello' "$work/closed" || fail "the closed app of $GOOD $1: $code $(head -c 200 "$work/closed")"; }
killed() {
  is_closed "before the kill"
  client "$work/lost" "$GOOD" alp $((100000 + RANDOM)) lost & lost=$!
  ready "$work/lost" "a terminal in alp"
  curl -sN -m 60 -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/p9m-$GOOD/logs/stream" > "$work/stream" 2>/dev/null & stream=$!
  for _ in $(seq 1 20); do grep -q '^event: line' "$work/stream" && break; sleep 0.5; done
  grep -q '^event: line' "$work/stream" || fail "no log line of $GOOD before the kill"
  since=$(started)
  from=$(ms)
  # All but process 1, which ends with them: as when the kernel or the watchdog ends it. A docker kill is not started again
  docker exec "$inner" sh -c 'kill -9 -1' >/dev/null 2>&1 || true
  while :; do
    code=$(containers "$GOOD" 2)
    back=$(( $(ms) - from ))
    [ "$code" = 200 ] && [ "$(started)" != "$since" ] && break
    [ "$back" -lt 10000 ] || fail "the reader is not back 10 s after its end: $code $(head -c 300 "$work/body"); $(docker inspect -f '{{json .State}}' "$inner")"
    sleep 0.1
  done
  figure "back after its process was killed" "$back ms"
  is_closed "after the kill"
  [ "$(app inner-http-echo-port5678)" = hello ] || fail "the app of $GOOD does not answer after the kill"
  wait "$lost" || fail "the terminal that was open at the kill: $(tail -3 "$work/lost")"
  # That the shell ended, or that its connection was lost; never with a code, which nobody knows
  grep -qE '^LOST (exit *$|error )' "$work/lost" || fail "the terminal that was open at the kill does not say that it ended: $(tail -3 "$work/lost")"
  wait "$stream" || fail "the log that was open at the kill did not end"
  grep -q 'stopped following' "$work/stream" || fail "the log that was open at the kill does not say that it ended: $(tail -4 "$work/stream")"
  pass "the reader is back in $back ms; the terminal and the log that were open said that they ended"
}
afterwards() {
  [ "$(app late-port5681)" != hello ] || fail "an app answers that is not there yet: its opening would show nothing"
  terminal alp
  first_line >/dev/null || fail "no log line of $GOOD after the kill"
  pass "terminals and logs can be opened again"
  inside "$GOOD" docker run -d --name late -p 5681:5678 -l p9m.access=public hashicorp/http-echo -text=hello >/dev/null || fail "no new app in $GOOD"
  wait_app late-port5681 60 || fail "a new app of $GOOD is not opened after the kill: the round that reads the apps does not go on"
  is_closed "once the round went on"
  pass "the round that reads the apps goes on: a new public app opens, the closed one stays closed"
}

part terminals_and_logs "terminals and logs"
part endless "beside a sandbox whose Docker answers without end"
part paused "with the reader paused"
part killed "the reader killed"
part afterwards "after the kill"

echo ""
if [ "${#failed[@]}" -gt 0 ]; then
  printf -v said '%s; ' "${failed[@]}"
  echo -e "${RED}The reader of the sandboxes' Docker: failed${RESET}: ${said%; } ($(( $(date +%s) - began )) s)"
  exit 1
fi
echo -e "${GREEN}The reader of the sandboxes' Docker: passed${RESET} ($(( $(date +%s) - began )) s)"
