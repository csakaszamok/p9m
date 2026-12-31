#!/usr/bin/env bash
# How fast a sandbox is inside, on the stack's default runtime: scripts/sandbox-bench.sh in a new, empty sandbox, beside
# plain Docker and the machine itself. Its tables go to the log and to the run's summary, every single number to the log.
# On the way: it refuses a sandbox that holds something, every part of it is measured, and after it, or after one stopped
# half-way, nothing of it is left and nothing else is gone.
# By hand only, never in a whole round: Actions > the runtime's workflow > only: sandbox-bench.sh. About 40 minutes, most of
# them the measurement (3 targets, 3 rounds): fewer rounds would say less, and two at once would slow each other.
#
# Usage: as root, P9M_TOKEN=… P9M_PASSWORD=… (ADMIN_LOGIN=on) [P9M_API=http://localhost:8081] [ROUNDS=3] bash tests/sandbox-bench.sh
set -euo pipefail
cd "$(dirname "$0")/.."
export LC_ALL=C
# sbx, name_of, unnamed
. tests/sandbox-exec.sh
pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; exit 1; }
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
: "${P9M_PASSWORD:?set P9M_PASSWORD to the ADMIN_PASSWORD of the stack}"
API=${P9M_API:-http://localhost:8081}
bench() { bash scripts/sandbox-bench.sh --sandbox "$full" "$@"; }

out=$(mktemp -d) full='' pid=''
cleanup() {
  if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; wait "$pid" || true; fi
  [ -z "$full" ] || curl -s -m 300 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$API/sandboxes/$full" || true
  rm -rf "$out"
}
trap cleanup EXIT

answer=$(curl -s -m 900 -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' -d '{"template":"empty","idle_timeout":"3h"}' "$API/sandboxes") || true
full=$(name_of "$answer") || { unnamed create; fail "create answered: ${answer:0:500}"; }
runtime=$(docker inspect -f '{{index .Config.Labels "p9m.runtime"}}' "$full")
for _ in $(seq 90); do sbx "$full" docker info >/dev/null 2>&1 && break; sleep 2; done
pass "created $full on $runtime"

# What goes out is measured to a server on this host, at an address and ports of the script's own: an admin allows them, as
# on the Outgoing tab
read -r peer web iperf < <(sed -n 's/^PEER_NET=.* PEER=\([0-9.]*\)$/\1/p; s/^PEER_WEB=\([0-9]*\) PEER_IPERF=\([0-9]*\)$/\1 \2/p' scripts/sandbox-bench.sh | paste -sd ' ')
[ -n "$iperf" ] || fail "the script's address and ports were not found in it"
cookie=$(curl -s -m 30 -D - -o /dev/null -H "Origin: $API" --data-urlencode username=admin --data-urlencode "password=$P9M_PASSWORD" "$API/login" |
  tr -d '\r' | sed -n 's/^[Ss]et-[Cc]ookie: \([^;]*p9m_session=[^;]*\).*/\1/p' | head -1)
[ -n "$cookie" ] || fail "no admin session"
code=$(curl -s -m 60 -o "$out/allowed" -w '%{http_code}' -H "Cookie: $cookie" -H "Origin: $API" -H 'Content-Type: application/json' \
  -d "{\"entries\":[{\"host\":\"$peer\",\"port\":$web},{\"host\":\"$peer\",\"port\":$iperf}]}" "$API/sandboxes/$full/egress/entries") || true
[ "$code" = 200 ] || fail "allowing $peer answered $code: $(head -c 300 "$out/allowed")"

# --- It refuses a sandbox that holds something -------------------------------------------------------------------------
sbx "$full" docker volume create somebodys >/dev/null
if bench >"$out/refused" 2>&1; then fail "it measured in a sandbox with a volume of its own"; fi
grep -q 'measure only in a new, empty sandbox' "$out/refused" || fail "refused, but not for the volume: $(tail -n 3 "$out/refused")"
sbx "$full" docker volume inspect somebodys >/dev/null || fail "the volume it refused for is gone"
sbx "$full" docker volume rm somebodys >/dev/null
pass "it refuses a sandbox that holds something, and leaves that alone"

# --- What is there, on this host and in the sandbox ---------------------------------------------------------------------
host() {
  # Without Purgatorium's own short-lived helpers, which come and go; a volume without a name may be one's of them
  docker ps -a --format '{{if not (.Label "p9m.helper")}}container {{.Names}}{{end}}' | sed '/^$/d'
  docker volume ls --format 'volume {{.Name}}' | sed -E 's/^volume ([0-9a-f]{64})$/nameless \1/'
  docker network ls --format 'network {{.Name}}'
  docker images --no-trunc --format 'image {{.ID}} {{.Repository}}:{{.Tag}}'
  systemctl list-units --all --plain --no-legend 'p9mbench*' | sed 's/^/unit /'
  find "${TMPDIR:-/tmp}" -maxdepth 1 -name 'p9mbench.*' | sed 's/^/folder /'
}
inside() {
  sbx "$full" docker ps -a --format 'container {{.Names}}'
  sbx "$full" docker volume ls --format 'volume {{.Name}}'
  sbx "$full" docker network ls --format 'network {{.Name}}'
  sbx "$full" docker images --format 'image {{.Repository}}:{{.Tag}}'
  sbx "$full" sh -c 'ls -A /srv 2>/dev/null || true'
}
host | sort >"$out/host"
inside | sort >"$out/inside"
as_before() { # WHEN
  local lost left
  inside | sort >"$out/inside.now"
  diff "$out/inside" "$out/inside.now" || fail "$1: the sandbox is not as it was before"
  # Purgatorium may have made a container of its own meanwhile: of what is new only the script's own, images and nameless
  # volumes count, and these only if they stay
  for _ in $(seq 10); do
    host | sort >"$out/host.now"
    lost=$(comm -23 "$out/host" "$out/host.now" | grep -v '^nameless ' || true)
    left=$(comm -13 "$out/host" "$out/host.now" | grep -E 'p9mbench|^image |^nameless ' || true)
    [ -n "$lost$left" ] || break
    sleep 3
  done
  [ -z "$lost$left" ] || fail "$1: gone: [$lost], left behind: [$left]"
  pass "$1: nothing of it is left, and nothing else is gone"
}

# --- Stopped half-way ---------------------------------------------------------------------------------------------------
# As with "2>&1 | tee log" and Ctrl-C: who reads its output is gone as well, and it cleans up all the same.
# Not through bench: the pid is to be the script's own
mkfifo "$out/pipe"
cat <"$out/pipe" >"$out/stopped" & reader=$!
bash scripts/sandbox-bench.sh --sandbox "$full" --native --only cpu,db >"$out/pipe" 2>&1 & pid=$!
for _ in $(seq 300); do
  if [ -n "$(sbx "$full" docker ps -q 2>/dev/null)" ]; then break; fi
  kill -0 "$pid" 2>/dev/null || break
  sleep 1
done
[ -n "$(sbx "$full" docker ps -q)" ] || { cat "$out/stopped"; fail "it started nothing in the sandbox"; }
sleep 3
kill "$reader"; wait "$reader" || true
kill -TERM "$pid" 2>/dev/null || true
code=0; wait "$pid" || code=$?
pid=''
# 141: it was just about to write
[ "$code" = 143 ] || [ "$code" = 141 ] || { cat "$out/stopped"; fail "stopped, it ended with $code"; }
as_before "stopped half-way"

# --- The measurement ----------------------------------------------------------------------------------------------------
bench --native --rounds "${ROUNDS:-3}" --out "$out/numbers" | tee "$out/report"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then cat "$out/report" >>"$GITHUB_STEP_SUMMARY"; fi
echo "::group::Every number"
cat "$out/numbers"
echo "::endgroup::"

# One number of each part at least, for whom it is measured
has() { awk -F'\t' -v w="$1" -v n="$2" '$1 == w && $3 == n && $4 > 0 { found = 1 } END { exit !found }' "$out/numbers"; }
missing=''
for n in rest_mem cpu_1 copy_1 call lan_rps out_rps net_rps in_rps frp_rps vol_write layer_write db_write db_read; do has "$runtime" "$n" || missing+=" $n"; done
for n in cpu_1 copy_1 call lan_rps out_rps in_rps vol_write db_read; do
  has 'plain Docker' "$n" || missing+=" $n (plain Docker)"
  has 'the machine itself' "$n" || missing+=" $n (the machine itself)"
done
# From the disk, so its file was out of the cache
has 'plain Docker' vol_cold || missing+=' vol_cold (plain Docker)'
for n in cpu_1 call vol_create; do has "$runtime, the sandbox itself" "$n" || missing+=" $n (the sandbox itself)"; done
[ -z "$missing" ] || fail "not measured:$missing"
pass "every part is measured"
as_before "after the measurement"
