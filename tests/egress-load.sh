#!/usr/bin/env bash
# Load measurement of the egress firewall: N sandboxes on one host, measured with their gateways (block mode, the
# destination allowed by an admin), then the same sandboxes taken off them ("No gateway", PATCH {"gateway": false}),
# measured again. The two groups are measured in turn, never at the same time, so they do not compete. For each:
#   - memory per sandbox: the compose project's containers (the sandbox, frps, socat, and the gateway when it has one),
#     docker stats, running and idle, summed and divided by N; the gateway's own memory apart;
#   - the time of a wake: a sandbox put to sleep (POST /stop, as tests/egress.sh does), then from the first request
#     through its router (its starter app) until the first 200 with its answer; on LOAD_WAKES different sandboxes;
#   - Purgatorium's CPU: every sandbox opens new connections at LOAD_RATE a second to a small HTTP server of the host's
#     own (local, deterministic, allowed by an admin entry: no internet) for LOAD_SECONDS; docker stats samples of
#     Purgatorium's container, average and peak, and the rate reached. Scaled down once when the runner falls short;
#   - the time of a check: connect to first answer line, from inside one sandbox, to the same server, LOAD_CHECKS
#     connections at LOAD_CHECK_RATE a second; p50 and p95. The difference is what the gateway and Purgatorium's
#     decision cost (neither gives the decision time directly: Envoy has no admin port, Purgatorium logs none).
# A markdown table at the end (also to $GITHUB_STEP_SUMMARY when set), with the runner's CPUs and memory, N and the
# rates used.
#
# A measurement, not a test: exit 0 when it measured; 1 when something could not be measured (each such is said,
# the table printed all the same with what was measured); 2 when it could not start at all.
#
# Usage: P9M_PASSWORD=… bash tests/egress-load.sh   (stack running with the firewall on, ADMIN_LOGIN=on, the gateway
# image built; the admin's browser session is needed: allowing a private address and "No gateway" take no token)
#
# Env vars (all optional but P9M_PASSWORD):
#   LOAD_N          - sandboxes, default 20 (fewer are measured when fewer come up: said)
#   LOAD_RATE       - new connections a second from each sandbox during the CPU measurement, default 20
#   LOAD_SECONDS    - how long that lasts, default 60
#   LOAD_WAKES      - wakes timed per group, default 5
#   LOAD_CHECKS     - connections timed for the check, default 300, at LOAD_CHECK_RATE a second (default 10)
#   LOAD_SETTLE     - seconds of rest before memory is read, default 60
#   LOAD_PARALLEL   - sandboxes created (and switched) at a time, default 4
#   LOAD_PORT       - the host's HTTP server port, default 18080
#   LOAD_RUNTIME    - default sysbox; LOAD_TEMPLATE - default starter (the wake needs an app behind the router)
#   P9M_API (http://localhost:8081), P9M_TOKEN (abc123), HOST_DOMAIN (lvh.me), TRAEFIK_URL (http://localhost)

set -uo pipefail
cd "$(dirname "$0")/.."
. tests/sandbox-exec.sh
export MSYS_NO_PATHCONV=1

P9M_API="${P9M_API:-http://localhost:8081}"
P9M_TOKEN="${P9M_TOKEN:-abc123}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"
LOAD_N="${LOAD_N:-20}"
LOAD_RATE="${LOAD_RATE:-20}"
LOAD_SECONDS="${LOAD_SECONDS:-60}"
LOAD_WAKES="${LOAD_WAKES:-5}"
LOAD_CHECKS="${LOAD_CHECKS:-300}"
LOAD_CHECK_RATE="${LOAD_CHECK_RATE:-10}"
LOAD_SETTLE="${LOAD_SETTLE:-60}"
LOAD_PARALLEL="${LOAD_PARALLEL:-4}"
LOAD_PORT="${LOAD_PORT:-18080}"
LOAD_RUNTIME="${LOAD_RUNTIME:-sysbox}"
LOAD_TEMPLATE="${LOAD_TEMPLATE:-starter}"

YELLOW='\033[1;33m'; RED='\033[0;31m'; RESET='\033[0m'
info() { echo -e "${YELLOW}----${RESET} $*"; }
note() { echo "  note: $*"; NOTES+=("$*"); }
# missing WHAT: a value that could not be measured; the exit code becomes 1
missing() { echo -e "${RED}NOT MEASURED${RESET}: $*"; MISSING+=("$*"); }
die() { echo -e "${RED}CANNOT MEASURE${RESET}: $*"; exit 2; }
NOTES=(); MISSING=()

WORK=$(mktemp -d); chmod 700 "$WORK"
SERVER_PID=''; SAMPLER_PID=''; COOKIE=''

api() { curl -s -m "${API_TIMEOUT:-30}" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$@"; }
# browser METHOD PATH [BODY]: as the admin's browser session; the HTTP code, the body in $WORK/body
browser() {
  curl -s -m "${API_TIMEOUT:-60}" -o "$WORK/body" -w '%{http_code}' -X "$1" -H "Cookie: $COOKIE" -H "Origin: $P9M_API" \
    -H 'Content-Type: application/json' ${3:+-d "$3"} "$P9M_API$2" || true
}
now_ms() { date +%s%3N; }

cleanup() {
  echo ""
  info "Cleanup"
  [ -z "$SAMPLER_PID" ] || { pkill -P "$SAMPLER_PID" 2>/dev/null; kill "$SAMPLER_PID" 2>/dev/null; }
  [ -z "$SERVER_PID" ] || kill "$SERVER_PID" 2>/dev/null
  # The sandboxes of this run, as their creates' answers named them; a create with no answer can only be told of
  local names f i
  names=$(cat "$WORK"/created.* 2>/dev/null | awk '{ print $2 }')
  for f in "$WORK"/started.*; do
    [ -f "$f" ] || continue
    i=${f##*.}
    [ -f "$WORK/created.$i" ] || [ -f "$WORK/refused.$i" ] || unnamed "create $i"
  done
  # shellcheck disable=SC2086
  [ -z "$names" ] || par delete_one $names
  rm -rf "$WORK"
}
trap cleanup EXIT

# par FUNC ARG...: FUNC ARG for each ARG, LOAD_PARALLEL at a time, in the background; returns when all are done
par() {
  local f=$1 a p; shift
  local pids=() live
  for a in "$@"; do
    while :; do
      live=()
      for p in "${pids[@]}"; do kill -0 "$p" 2>/dev/null && live+=("$p"); done
      pids=("${live[@]}")
      [ "${#pids[@]}" -lt "$LOAD_PARALLEL" ] && break
      sleep 1
    done
    "$f" "$a" &
    pids+=($!)
  done
  for p in "${pids[@]}"; do wait "$p"; done
}

delete_one() { API_TIMEOUT=600 api -X DELETE "$P9M_API/sandboxes/$1" >/dev/null 2>&1 || true; }

# pct FILE P: the P-th percentile of the microsecond values in FILE, in ms (empty for none)
pct() { sort -n "$1" | awk -v p="$2" '{ a[NR] = $1 } END { if (NR == 0) exit; i = int(p / 100 * NR + 0.999999); if (i < 1) i = 1; printf "%.1f", a[i] / 1000 }'; }
# median and max of numbers (ms), in seconds
median_max_s() { sort -n | awk '{ a[NR] = $1 } END { if (NR == 0) exit; m = NR % 2 ? a[(NR + 1) / 2] : (a[NR / 2] + a[NR / 2 + 1]) / 2; printf "%.1f %.1f", m / 1000, a[NR] / 1000 }'; }

# ---------------------------------------------------------------------------------------------------------------------
echo ""
echo "=== Egress firewall load measurement ==="

# (No apostrophe inside a ${...} word: in CI run 1 one opened a quote that swallowed the lines below, P9M_ID among them)
[ -n "${P9M_PASSWORD:-}" ] || die "set P9M_PASSWORD to the ADMIN_PASSWORD of the stack (the admin needs a browser session)"
api -o /dev/null -f "$P9M_API/sandboxes" || die "Purgatorium's API does not answer at $P9M_API"
P9M_ID=$(docker compose ps -q p9m | head -1)
[ -n "$P9M_ID" ] || die "Purgatorium's container not found (docker compose ps p9m)"
P9M_ID=$(docker inspect -f '{{.Id}}' "$P9M_ID" 2>/dev/null)
[ -n "$P9M_ID" ] || die "Purgatorium's container cannot be inspected"
[ "$(docker inspect -f '{{.State.Running}}' "$(docker compose ps -q sablier)" 2>/dev/null)" = true ] || note "Sablier does not seem to run: wakes may not be measured"
firewall=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$P9M_ID" | sed -n 's/^EGRESS_FIREWALL=//p')
[ "${firewall:-on}" != off ] || die "the stack runs with EGRESS_FIREWALL=off: no gateway to measure"

COOKIE=$(curl -s -m 30 -D - -o /dev/null -H "Origin: $P9M_API" --data-urlencode "username=admin" --data-urlencode "password=$P9M_PASSWORD" "$P9M_API/login" \
  | tr -d '\r' | sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*p9m_session=[^;]*\).*/\1/p' | head -1)
[ -n "$COOKIE" ] || die "no admin session from POST /login (ADMIN_LOGIN=on, P9M_PASSWORD?)"

CPUS=$(nproc)
MEM_GB=$(awk '/^MemTotal:/ { printf "%.1f", $2 / 1048576 }' /proc/meminfo)
WAN=$(ip route show default | awk '{print $5; exit}')
HOSTIP=$(ip -4 -o addr show "$WAN" | awk '{split($4, a, "/"); print a[1]; exit}')
[ -n "$HOSTIP" ] || die "the host's address on its uplink ($WAN) not found"
info "Runner: $CPUS CPUs, $MEM_GB GB; the destination: $HOSTIP:$LOAD_PORT (a server of the host's own)"

# The destination: an HTTP server on the host, any request answered at once with 200 and "ok", then closed
python3 - "$LOAD_PORT" >"$WORK/server.log" 2>&1 <<'PY' &
import asyncio, sys
async def handle(r, w):
    try:
        await asyncio.wait_for(r.readuntil(b"\r\n\r\n"), 10)
        w.write(b"HTTP/1.0 200 OK\r\nContent-Length: 3\r\nConnection: close\r\n\r\nok\n")
        await w.drain()
    except Exception:
        pass
    w.close()
async def main():
    s = await asyncio.start_server(handle, "0.0.0.0", int(sys.argv[1]), backlog=4096)
    async with s:
        await s.serve_forever()
asyncio.run(main())
PY
SERVER_PID=$!
sleep 1
[ "$(curl -s -m 5 "http://$HOSTIP:$LOAD_PORT/")" = ok ] || die "the host's HTTP server does not answer at $HOSTIP:$LOAD_PORT: $(cat "$WORK/server.log")"

# The client, run inside a sandbox: CLIENT HOST PORT RATE SECONDS OUT. A new connection every 1/RATE s (no burst when
# behind: the rate reached is what counts), each a GET; one line per connection to OUT: microseconds from the connect
# to the answer's first line, or "fail". Bash builtins only (no curl or python in the sandbox image needed)
cat >"$WORK/client.sh" <<'CLIENT'
H=$1 P=$2 RATE=$3 DUR=$4 OUT=$5
stamp() { if [ -n "${EPOCHREALTIME:-}" ]; then T=${EPOCHREALTIME//[.,]/}; else T=$(date +%s%6N); fi; }
: >"$OUT"
step=$((1000000 / RATE))
stamp; next=$T; end=$((T + DUR * 1000000))
while :; do
  stamp
  [ "$T" -ge "$end" ] && break
  if [ "$T" -lt "$next" ]; then
    printf -v s '%d.%06d' $(((next - T) / 1000000)) $(((next - T) % 1000000)); sleep "$s"
  elif [ "$T" -gt $((next + step)) ]; then
    next=$T
  fi
  stamp; t0=$T; line=''
  if { printf 'GET / HTTP/1.0\r\n\r\n' >&3; IFS= read -r -t 5 line <&3; } 2>/dev/null 3<>"/dev/tcp/$H/$P" && [[ $line == HTTP/* ]]; then
    stamp; echo $((T - t0)) >>"$OUT"
  else
    echo fail >>"$OUT"
  fi
  next=$((next + step))
done 2>/dev/null
CLIENT

# ---------------------------------------------------------------------------------------------------------------------
info "Creating $LOAD_N sandboxes ($LOAD_RUNTIME, $LOAD_TEMPLATE), $LOAD_PARALLEL at a time"
create_one() {
  local i=$1 out
  : >"$WORK/started.$i"
  # idle_timeout of its own: never a ready one from a pool (SANDBOX_POOL), whose create would not be a load
  out=$(API_TIMEOUT=900 api -X POST -d "{\"runtime\":\"$LOAD_RUNTIME\",\"template\":\"$LOAD_TEMPLATE\",\"idle_timeout\":\"3h\"}" "$P9M_API/sandboxes")
  local full; full=$(jq -r '.name // empty' <<<"$out" 2>/dev/null)
  if [ -n "$full" ]; then echo "${full#p9m-} $full" >"$WORK/created.$i"
  else
    ! jq -e '.error' <<<"$out" >/dev/null 2>&1 || : >"$WORK/refused.$i"
    echo "    create $i: $( (jq -r '.error // empty' <<<"$out" 2>/dev/null || true) | tail -3 | grep . || echo "${out:-no answer}" | head -c 300)" >"$WORK/failed.$i"
  fi
}
T0=$(now_ms)
par create_one $(seq 1 "$LOAD_N")
info "Created in $(( ($(now_ms) - T0) / 1000 )) s"
cat "$WORK"/failed.* 2>/dev/null

up() { for _ in $(seq "${2:-60}"); do [ "$(timeout 10 bash -c '. tests/sandbox-exec.sh; sbx "$1" echo up' _ "$1" 2>/dev/null)" = up ] && return 0; sleep 2; done; return 1; }
app_ok() { for _ in $(seq "${2:-60}"); do curl -s -m 8 -H "Host: $1-inner-http-echo-port5678.$HOST_DOMAIN" "$TRAEFIK_URL/" | grep -q hello && return 0; sleep 3; done; return 1; }

RAWS=(); FULLS=()
for i in $(seq 1 "$LOAD_N"); do
  [ -f "$WORK/created.$i" ] || continue
  read -r raw full <"$WORK/created.$i"
  if ! up "$full"; then note "$full came up but never answered a command: left out"; continue; fi
  if ! app_ok "$raw"; then note "$full: its app never answered through its router: left out"; continue; fi
  RAWS+=("$raw"); FULLS+=("$full")
done
N=${#FULLS[@]}
if [ "$N" -lt "$LOAD_N" ]; then
  note "only $N of the $LOAD_N sandboxes asked for came up on this runner ($CPUS CPUs, $MEM_GB GB): measured with $N"
fi
[ "$N" -ge 1 ] || die "no sandbox came up"
free -m | sed 's/^/    /'
# The client's clock: bash 5's EPOCHREALTIME, or a date that gives nanoseconds
sbx "${FULLS[0]}" bash -c '[ -n "${EPOCHREALTIME:-}" ] || date +%s%6N | grep -qE "^[0-9]+$"' ||
  die "the sandbox's bash has no EPOCHREALTIME and its date no %N: the client cannot time a connection"

project_of() {
  local p
  p=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$1" 2>/dev/null)
  [ "$p" = '<no value>' ] && p=''
  echo "$p"
}
# containers SANDBOX: its compose project's running containers (by name when it has no project label)
containers() {
  local p; p=$(project_of "$1")
  if [ -n "$p" ]; then docker ps -q --filter "label=com.docker.compose.project=$p"
  else docker ps --format '{{.ID}} {{.Names}}' | awk -v n="$1" '$2 == n || index($2, n "-") == 1 { print $1 }'; fi
}

# ---------------------------------------------------------------------------------------------------------------------
# Measurements of one group, the results in R_<what>_<group>

# mem_sample: "total_MiB gateways_MiB gateways" over every sandbox's project
mem_sample() {
  local ids=() s
  for s in "${FULLS[@]}"; do mapfile -t -O "${#ids[@]}" ids < <(containers "$s"); done
  [ "${#ids[@]}" -gt 0 ] || return 1
  docker stats --no-stream --format '{{.Name}}	{{.MemUsage}}' "${ids[@]}" | awk -F'\t' '
    function mib(s,  v, u, f) { v = s; sub(/[A-Za-z]+$/, "", v); u = substr(s, length(v) + 1)
      f = (u == "B") ? 1 / 1048576 : (u == "KiB" || u == "kB") ? 1 / 1024 : (u == "MiB" || u == "MB") ? 1 : (u == "GiB" || u == "GB") ? 1024 : (u == "TiB") ? 1048576 : 0
      return v * f }
    { split($2, m, " / "); x = mib(m[1]); t += x; if ($1 ~ /-egress$/) { g += x; gn++ } }
    END { printf "%.1f %.1f %d\n", t, g, gn }'
}

measure_memory() {
  local g=$1 out t=0 gw=0 gn=0 k=0 a b c
  info "[$g] memory: $LOAD_SETTLE s of rest, then 3 samples 10 s apart"
  sleep "$LOAD_SETTLE"
  for _ in 1 2 3; do
    out=$(mem_sample) || continue
    read -r a b c <<<"$out"
    t=$(awk -v x="$t" -v y="$a" 'BEGIN { print x + y }'); gw=$(awk -v x="$gw" -v y="$b" 'BEGIN { print x + y }'); gn=$c; k=$((k + 1))
    echo "    sample: all ${a} MiB, gateways ${b} MiB ($c)"
    sleep 10
  done
  if [ "$k" = 0 ]; then missing "[$g] memory: docker stats gave nothing"; return; fi
  printf -v "R_mem_$g" '%s' "$(awk -v t="$t" -v k="$k" -v n="$N" 'BEGIN { printf "%.0f", t / k / n }')"
  if [ "$gn" -gt 0 ]; then printf -v "R_gwmem_$g" '%s' "$(awk -v t="$gw" -v k="$k" -v n="$gn" 'BEGIN { printf "%.0f", t / k / n }')"; fi
  local m="R_mem_$g" gm="R_gwmem_$g"
  echo "    per sandbox: ${!m} MiB$([ -n "${!gm:-}" ] && echo ", its gateway ${!gm} MiB")"
}

# put_client SANDBOX: the client script in it (a sandbox made anew has lost it)
put_client() { sbx -i "$1" sh -c 'cat > /tmp/p9m-load-client.sh' <"$WORK/client.sh"; }

# reach SANDBOX: one request from it to the destination answers
reach() {
  put_client "$1" >/dev/null 2>&1
  timeout 30 bash -c '. tests/sandbox-exec.sh; sbx "$1" bash /tmp/p9m-load-client.sh "$2" "$3" 2 2 /tmp/p9m-reach.out >/dev/null 2>&1; sbx "$1" cat /tmp/p9m-reach.out' \
    _ "$1" "$HOSTIP" "$LOAD_PORT" 2>/dev/null | grep -qE '^[0-9]+$'
}

measure_check() {
  local g=$1 s=${FULLS[0]} secs out="$WORK/check.$1"
  secs=$(( (LOAD_CHECKS + LOAD_CHECK_RATE - 1) / LOAD_CHECK_RATE ))
  info "[$g] the time of a check: $LOAD_CHECKS connections from $s at $LOAD_CHECK_RATE a second"
  put_client "$s"
  # Warm: the first connection after a start or a change may be slower than the rest
  sbx "$s" bash /tmp/p9m-load-client.sh "$HOSTIP" "$LOAD_PORT" 5 1 /tmp/p9m-warm.out >/dev/null 2>&1
  timeout $((secs + 60)) bash -c '. tests/sandbox-exec.sh; sbx "$@"' _ "$s" bash /tmp/p9m-load-client.sh "$HOSTIP" "$LOAD_PORT" "$LOAD_CHECK_RATE" "$secs" /tmp/p9m-check.out
  sbx "$s" cat /tmp/p9m-check.out >"$out.all" 2>/dev/null
  grep -E '^[0-9]+$' "$out.all" >"$out"
  local ok fail; ok=$(wc -l <"$out"); fail=$(grep -c '^fail$' "$out.all")
  if [ "$ok" -lt 20 ]; then missing "[$g] the time of a check: only $ok answers ($fail failed)"; return; fi
  printf -v "R_p50_$g" '%s' "$(pct "$out" 50)"; printf -v "R_p95_$g" '%s' "$(pct "$out" 95)"
  printf -v "R_checks_$g" '%s' "$ok answered, $fail failed"
  local a="R_p50_$g" b="R_p95_$g"
  echo "    $ok answered, $fail failed: p50 ${!a} ms, p95 ${!b} ms, max $(pct "$out" 100) ms"
}

# cgroup_usec: Purgatorium's container's CPU time so far (cgroup v2), empty when it cannot be read
# Only a cgroup whose path names the container's full ID (docker-<id>.scope or docker/<id>): never the host's root one
# (CI run 1: an empty pid read /proc//cgroup, an empty path, and /sys/fs/cgroup/cpu.stat, the whole runner's)
cgroup_usec() {
  local pid path
  [ -n "${P9M_ID:-}" ] || return 0
  pid=$(docker inspect -f '{{.State.Pid}}' "$P9M_ID" 2>/dev/null)
  [[ "$pid" =~ ^[1-9][0-9]*$ ]] || return 0
  path=$(sed -n 's/^0::\(.*\)$/\1/p' "/proc/$pid/cgroup" 2>/dev/null)
  [[ "$path" == *"$P9M_ID"* ]] || return 0
  awk '$1 == "usage_usec" { print $2 }' "/sys/fs/cgroup$path/cpu.stat" 2>/dev/null
}
# cg_avg USEC0 USEC1 T0 T1: the CPU between the two readings, % of one CPU; empty when a reading is missing
cg_avg() { [ -n "$1" ] && [ -n "$2" ] && awk -v a="$1" -v b="$2" -v x="$3" -v y="$4" 'BEGIN { printf "%.1f", (b - a) / (y - x) * 100 }'; }

sampler_start() {
  # A failed docker stats waits a second (never a tight loop of errors); the caller counts the samples
  ( while :; do docker stats --no-stream --format '{{.CPUPerc}}' "$P9M_ID" 2>/dev/null | tr -d '%' | grep . || sleep 1; done ) >"$1" &
  SAMPLER_PID=$!
}
sampler_stop() { pkill -P "$SAMPLER_PID" 2>/dev/null; kill "$SAMPLER_PID" 2>/dev/null; wait "$SAMPLER_PID" 2>/dev/null; SAMPLER_PID=''; }
# avg_peak FILE: "average peak" of the samples
avg_peak() { awk '$1 ~ /^[0-9.]+$/ { s += $1; n++; if ($1 > p) p = $1 } END { if (n) printf "%.1f %.1f %d", s / n, p, n }' "$1"; }

# load_run GROUP RATE: every sandbox at RATE a second for LOAD_SECONDS; sets RUN_* (reached rate, CPU)
load_run() {
  local g=$1 rate=$2 s i=0 pids=() c0 c1 t0 t1
  for s in "${FULLS[@]}"; do put_client "$s" & pids+=($!); done
  for i in "${pids[@]}"; do wait "$i"; done
  pids=()
  sampler_start "$WORK/cpu.$g.$rate"
  c0=$(cgroup_usec); t0=$(date +%s%6N)
  for s in "${FULLS[@]}"; do
    timeout $((LOAD_SECONDS + 60)) bash -c '. tests/sandbox-exec.sh; sbx "$@"' _ "$s" bash /tmp/p9m-load-client.sh "$HOSTIP" "$LOAD_PORT" "$rate" "$LOAD_SECONDS" /tmp/p9m-load.out >/dev/null 2>&1 &
    pids+=($!)
  done
  for i in "${pids[@]}"; do wait "$i"; done
  c1=$(cgroup_usec); t1=$(date +%s%6N)
  sampler_stop
  : >"$WORK/load.$g.$rate.all"
  for s in "${FULLS[@]}"; do sbx "$s" cat /tmp/p9m-load.out >>"$WORK/load.$g.$rate.all" 2>/dev/null; done
  grep -E '^[0-9]+$' "$WORK/load.$g.$rate.all" >"$WORK/load.$g.$rate"
  RUN_OK=$(wc -l <"$WORK/load.$g.$rate"); RUN_FAIL=$(grep -c '^fail$' "$WORK/load.$g.$rate.all")
  RUN_RATE=$(awk -v n="$RUN_OK" -v s="$LOAD_SECONDS" 'BEGIN { printf "%.0f", n / s }')
  RUN_AVG=''; RUN_PEAK=''; RUN_SAMPLES=0
  read -r RUN_AVG RUN_PEAK RUN_SAMPLES <<<"$(avg_peak "$WORK/cpu.$g.$rate")"
  RUN_CG=$(cg_avg "$c0" "$c1" "$t0" "$t1")
  echo "    $RUN_OK answered ($RUN_RATE a second in all, target $((rate * N))), $RUN_FAIL failed; Purgatorium: average ${RUN_AVG:-?}%, peak ${RUN_PEAK:-?}% of one CPU (${RUN_SAMPLES:-0} docker stats samples)${RUN_CG:+, cgroup average $RUN_CG%}"
  echo "    under load, connect to first answer: p50 $(pct "$WORK/load.$g.$rate" 50) ms, p95 $(pct "$WORK/load.$g.$rate" 95) ms"
}

measure_cpu() {
  local g=$1 rate=$2 idle c0 c1 t0 t1 cgidle
  info "[$g] Purgatorium's CPU at rest (20 s)"
  c0=$(cgroup_usec); t0=$(date +%s%6N)
  sampler_start "$WORK/cpu.$g.idle"; sleep 20; sampler_stop
  c1=$(cgroup_usec); t1=$(date +%s%6N)
  idle=$(avg_peak "$WORK/cpu.$g.idle")
  cgidle=$(cg_avg "$c0" "$c1" "$t0" "$t1")
  printf -v "R_idle_$g" '%s' "${idle%% *}"; printf -v "R_cgidle_$g" '%s' "$cgidle"
  echo "    average ${idle%% *}% of one CPU by docker stats ($(wc -l <"$WORK/cpu.$g.idle") samples), ${cgidle:-not readable}% by its cgroup"
  # Purgatorium at rest is far under one CPU: a cgroup that says otherwise is not its own, and is not used
  CG_OK=yes
  if [ -z "$cgidle" ]; then CG_OK=no; note "[$g] Purgatorium's cgroup could not be read: no cgroup cross-check"
  elif awk -v x="$cgidle" 'BEGIN { exit !(x > 50) }'; then CG_OK=no; note "[$g] Purgatorium's cgroup says $cgidle% at rest: not trusted, no cgroup cross-check"; fi
  info "[$g] Purgatorium's CPU: $N sandboxes, $rate new connections a second each, $LOAD_SECONDS s"
  load_run "$g" "$rate"
  # The runner fell short (under 80% of the target): once more at what it reached, said
  if [ "$RUN_OK" -gt 0 ] && [ "$RUN_RATE" -lt $((rate * N * 8 / 10)) ]; then
    local lower=$((RUN_RATE / N)); [ "$lower" -ge 1 ] || lower=1
    if [ "$lower" -lt "$rate" ]; then
      note "[$g] the runner reached $RUN_RATE of $((rate * N)) connections a second: measured again at $lower a second per sandbox"
      rate=$lower
      load_run "$g" "$rate"
    fi
  fi
  # What the load reached counts whatever the CPU sampling gave (CI run 1 lost it all with the samples)
  printf -v "R_rate_$g" '%s' "$rate"; printf -v "R_reached_$g" '%s' "$RUN_RATE"; printf -v "R_fail_$g" '%s' "$RUN_FAIL"
  printf -v "R_loadp50_$g" '%s' "$(pct "$WORK/load.$g.$rate" 50)"; printf -v "R_loadp95_$g" '%s' "$(pct "$WORK/load.$g.$rate" 95)"
  RATE_USED=$rate
  [ "$CG_OK" = yes ] && printf -v "R_cg_$g" '%s' "$RUN_CG"
  if [ "$RUN_OK" = 0 ]; then missing "[$g] Purgatorium's CPU: no connection answered ($RUN_FAIL failed)"; return; fi
  if [ -z "${RUN_AVG:-}" ]; then missing "[$g] Purgatorium's CPU: no docker stats sample of its container"; return; fi
  printf -v "R_cpu_$g" '%s' "$RUN_AVG"; printf -v "R_cpupeak_$g" '%s' "$RUN_PEAK"
}

# wake_one INDEX: sleep (POST /stop), then from the first request through its router until 200 with its answer; ms
wake_one() {
  local raw=${RAWS[$1]} full=${FULLS[$1]} t0 code
  API_TIMEOUT=300 api -X POST "$P9M_API/sandboxes/$full/stop" >/dev/null
  for _ in $(seq 60); do [ "$(docker inspect -f '{{.State.Status}}' "$full")" = exited ] && break; sleep 3; done
  [ "$(docker inspect -f '{{.State.Status}}' "$full")" = exited ] || { echo "not asleep: $(docker inspect -f '{{.State.Status}}' "$full")"; return 1; }
  sleep 3
  t0=$(now_ms)
  while [ $(( $(now_ms) - t0 )) -lt 240000 ]; do
    code=$(curl -s -m 60 -o "$WORK/wake.body" -w '%{http_code}' -H "Host: $raw-inner-http-echo-port5678.$HOST_DOMAIN" "$TRAEFIK_URL/")
    if [ "$code" = 200 ] && grep -q hello "$WORK/wake.body"; then echo $(( $(now_ms) - t0 )); return 0; fi
    sleep 0.2
  done
  echo "no 200 in 240 s (last $code)"; return 1
}

measure_wakes() {
  local g=$1 k i ms gw
  : >"$WORK/wakes.$g"
  info "[$g] the time of a wake: $LOAD_WAKES sandboxes"
  for k in $(seq 0 $((LOAD_WAKES - 1))); do
    i=$((k % N))
    ms=$(wake_one "$i")
    if [[ "$ms" =~ ^[0-9]+$ ]]; then
      echo "$ms" >>"$WORK/wakes.$g"
      gw=$(docker inspect -f '{{.State.Status}}' "${FULLS[$i]}-egress" 2>/dev/null) || gw=none
      echo "    ${FULLS[$i]}: $ms ms (its gateway: $gw)"
    else
      note "[$g] wake of ${FULLS[$i]} not timed: $ms"
    fi
    up "${FULLS[$i]}" || note "[$g] ${FULLS[$i]} took long to answer commands after its wake"
  done
  if [ ! -s "$WORK/wakes.$g" ]; then missing "[$g] the time of a wake: none timed"; return; fi
  [ "$(wc -l <"$WORK/wakes.$g")" -ge 5 ] || note "[$g] only $(wc -l <"$WORK/wakes.$g") wakes timed"
  local mm; mm=$(median_max_s <"$WORK/wakes.$g")
  printf -v "R_wake_$g" '%s' "${mm%% *}"; printf -v "R_wakemax_$g" '%s' "${mm##* }"; printf -v "R_waken_$g" '%s' "$(wc -l <"$WORK/wakes.$g")"
}

measure_group() {
  local g=$1
  measure_memory "$g"
  if reach "${FULLS[0]}"; then
    measure_check "$g"
    measure_cpu "$g" "$2"
  else
    missing "[$g] the destination $HOSTIP:$LOAD_PORT is not reached from ${FULLS[0]}: no check time, no CPU under load"
  fi
  measure_wakes "$g"
}

# ---------------------------------------------------------------------------------------------------------------------
# Group A: with the gateway, block mode, the destination allowed by the admin
echo ""
info "=== With the gateway ==="
allow_one() {
  local code
  code=$(browser POST "/sandboxes/$1/egress/entries" "{\"entries\":[{\"host\":\"$HOSTIP\",\"port\":$LOAD_PORT}]}")
  [ "$code" = 200 ] || echo "    allow on $1: $code $(head -c 300 "$WORK/body")" >"$WORK/allowfail.$1"
}
# keep RAW FULL...: the arrays as given (pairs), N their count
keep() { RAWS=(); FULLS=(); while [ "$#" -gt 1 ]; do RAWS+=("$1"); FULLS+=("$2"); shift 2; done; N=${#FULLS[@]}; }
pairs=()
for i in "${!FULLS[@]}"; do
  s=${FULLS[$i]}
  st=$(api "$P9M_API/sandboxes/$s/egress" | jq -r '"\(.filtered) \(.mode)"' 2>/dev/null)
  [ "$st" = "yes block" ] || { note "$s: filtered and mode '$st' (yes block expected): left out"; continue; }
  [ "$(docker inspect -f '{{.State.Status}}' "$s-egress" 2>/dev/null)" = running ] || { note "$s: its gateway is not running: left out"; continue; }
  pairs+=("${RAWS[$i]}" "$s")
done
keep "${pairs[@]}"
[ "$N" -ge 1 ] || die "no sandbox is behind a running gateway in block mode (above)"
par allow_one "${FULLS[@]}"
pairs=()
for i in "${!FULLS[@]}"; do
  s=${FULLS[$i]}
  if [ -f "$WORK/allowfail.$s" ]; then cat "$WORK/allowfail.$s"; note "$s: the destination could not be allowed on it: left out"; continue; fi
  pairs+=("${RAWS[$i]}" "$s")
done
keep "${pairs[@]}"
[ "$N" -ge 1 ] || die "the destination could not be allowed by the admin on any sandbox (above)"
RATE_USED=$LOAD_RATE
measure_group A "$LOAD_RATE"
N_A=$N

# Group B: the same sandboxes, each taken off its gateway ("No gateway"; its containers are made anew)
echo ""
info "=== Without the gateway (\"No gateway\", PATCH {\"gateway\": false}, $LOAD_PARALLEL at a time) ==="
nogw_one() {
  local code
  for _ in 1 2 3 4 5; do
    code=$(API_TIMEOUT=600 browser PATCH "/sandboxes/$1/egress" '{"gateway":false}')
    [ "$code" = 200 ] && return 0
    [ "$code" = 409 ] || break
    sleep 10
  done
  echo "    No gateway for $1: $code $(head -c 300 "$WORK/body")" >"$WORK/nogwfail.$1"
}
T0=$(now_ms)
par nogw_one "${FULLS[@]}"
info "Switched in $(( ($(now_ms) - T0) / 1000 )) s"
cat "$WORK"/nogwfail.* 2>/dev/null
pairs=()
for i in "${!FULLS[@]}"; do
  s=${FULLS[$i]}
  [ -f "$WORK/nogwfail.$s" ] && { note "$s could not be taken off its gateway: left out of the group without it"; continue; }
  f=$(api "$P9M_API/sandboxes/$s/egress" | jq -r '.filtered' 2>/dev/null)
  [ "$f" = no-gateway ] || { note "$s: filtered '$f' after No gateway: left out"; continue; }
  docker inspect "$s-egress" >/dev/null 2>&1 && { note "$s: its gateway container is still there: left out"; continue; }
  up "$s" && app_ok "${RAWS[$i]}" || { note "$s did not come back after No gateway: left out"; continue; }
  pairs+=("${RAWS[$i]}" "$s")
done
keep "${pairs[@]}"
N_B=$N
if [ "$N" = 0 ]; then
  missing "[B] no sandbox could be taken off its gateway: nothing measured without it"
else
  [ "$N_B" = "$N_A" ] || note "without the gateway $N_B sandboxes, with it $N_A"
  measure_group B "$RATE_USED"
fi

# ---------------------------------------------------------------------------------------------------------------------
v() { local n="R_$1"; echo "${!n:-}"; }
# say KEY [UNIT]: the value with its unit, or "not measured" (never a blank)
say() { local x; x=$(v "$1"); if [ -n "$x" ]; then echo "$x${2:-}"; else echo "not measured"; fi; }
cell_mem() { [ -n "$(v "mem_$1")" ] || { echo "not measured"; return; }; echo "$(v "mem_$1") MiB$([ -n "$(v "gwmem_$1")" ] && echo " (its gateway $(v "gwmem_$1") MiB)")"; }
cell_wake() { [ -n "$(v "wake_$1")" ] && echo "$(v "wake_$1") s median, $(v "wakemax_$1") s max ($(v "waken_$1") wakes)" || echo "not measured"; }
cell_cpu() { [ -n "$(v "cpu_$1")" ] && echo "$(v "cpu_$1")% average, $(v "cpupeak_$1")% peak ($(v "reached_$1") connections a second reached)" || echo "not measured"; }
cell_check() { [ -n "$(v "p95_$1")" ] && echo "$(v "p95_$1") ms (p50 $(v "p50_$1") ms)" || echo "not measured"; }

report() {
  echo "## Egress firewall: load"
  echo ""
  echo "Runner: $CPUS CPUs, $MEM_GB GB of memory; runtime $LOAD_RUNTIME, template $LOAD_TEMPLATE; $N_A sandboxes with the gateway, ${N_B:-0} without it ($LOAD_N asked for)."
  echo ""
  echo "| | Without the gateway | With the gateway |"
  echo "|---|---|---|"
  echo "| Memory per sandbox | $(cell_mem B) | $(cell_mem A) |"
  echo "| Time of a wake | $(cell_wake B) | $(cell_wake A) |"
  echo "| Purgatorium's CPU, $N_A sandboxes, $(say rate_A) connections a second each (% of one CPU) | $(cell_cpu B) | $(cell_cpu A) |"
  echo "| A check, 95th percentile (connect to first answer) | $(cell_check B) | $(cell_check A) |"
  echo ""
  echo "- Rates: target $LOAD_RATE new connections a second per sandbox, used $(say rate_A) with the gateway and $(say rate_B) without, for $LOAD_SECONDS s; reached in all: $(say reached_A ' a second') with the gateway ($(say fail_A ' failed')), $(say reached_B ' a second') without it ($(say fail_B ' failed'))."
  echo "- Purgatorium at rest, % of one CPU: $(say idle_A %) with the gateways, $(say idle_B %) without (by its cgroup: $(say cgidle_A %), $(say cgidle_B %)); under load by its cgroup: $(say cg_A %) with, $(say cg_B %) without."
  echo "- Under load, connect to first answer: p50 $(say loadp50_A ' ms') / p95 $(say loadp95_A ' ms') with the gateway, p50 $(say loadp50_B ' ms') / p95 $(say loadp95_B ' ms') without."
  echo "- The check: $LOAD_CHECKS connections from one sandbox at $LOAD_CHECK_RATE a second, to an HTTP server of the host's own ($(say checks_A) with the gateway; $(say checks_B) without). The decision time alone is not given directly (Envoy has no admin port, Purgatorium logs none): the difference of the two columns is what the gateway and Purgatorium's decision cost."
  echo "- Memory: docker stats of each sandbox's compose project (the sandbox with its inner Docker, frps, socat, the gateway), running and idle after $LOAD_SETTLE s, average of 3 samples, divided by the sandboxes. The same sandboxes in both columns: measured first with their gateways, then taken off them (\"No gateway\")."
  local n
  for n in "${NOTES[@]}"; do echo "- Note: $n"; done
  for n in "${MISSING[@]}"; do echo "- **Not measured**: $n"; done
}

echo ""
report | tee "$WORK/report.md"
[ -z "${GITHUB_STEP_SUMMARY:-}" ] || cat "$WORK/report.md" >>"$GITHUB_STEP_SUMMARY"

if [ "${#MISSING[@]}" -gt 0 ]; then
  echo -e "${RED}=== ${#MISSING[@]} value(s) could not be measured (above) ===${RESET}"
  exit 1
fi
echo "=== Measured ==="
