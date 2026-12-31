#!/usr/bin/env bash
# Integration test: GET /metrics for Prometheus (docs/metrics.md), with a real sandbox and a scrape every 2 seconds.
# Fails on the first of these that is not so:
#   - without METRICS_TOKEN there is no such address; with it only that token opens it;
#   - Prometheus' own parser (promtool) finds nothing wrong in it;
#   - a create is counted, and the sandbox's memory, CPU and limits are there by its name (METRICS_SANDBOXES=true);
#   - the scrapes keep no sandbox awake: it falls asleep after its idle timeout, and its own values are gone;
#   - they wake none: it sleeps on;
#   - a wake is counted, and not one scrape failed on the way.
# It sets METRICS_TOKEN and METRICS_SANDBOXES in .env, and puts .env back at the end.
#
# Run it from the root of the checkout the stack runs from (its .env names the compose files, COMPOSE_FILE).
# Usage: P9M_TOKEN=... bash tests/metrics.sh   (needs docker, openssl)
# Env vars (optional): P9M_API (http://localhost:8081), PROMETHEUS_IMAGE

set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"   # name_of, unnamed

: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
[ -f .env ] && [ -f docker-compose.yml ] || { echo "run this from the root of the checkout the stack runs from"; exit 1; }
API="${P9M_API:-http://localhost:8081}"
PROMETHEUS_IMAGE="${PROMETHEUS_IMAGE:-prom/prometheus:v3.17.0}"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
info() { echo -e "${YELLOW}----${RESET} $*"; }
# To stderr: value is called inside $(...)
fail() {
  {
    echo -e "${RED}FAIL${RESET}: $*"
    # As they are now, not at the last look
    [ -z "$METRICS" ] || scrape -H "Authorization: Bearer $METRICS" >/dev/null
    grep '^p9m_' "$work/metrics" 2>/dev/null | grep -v '_bucket' | head -60 || true
    docker compose logs --no-color --tail 40 p9m p9m-executor 2>&1 | cut -c1-300 || true
  } >&2
  exit 1
}

FULL='' scraper='' METRICS=''
work=$(mktemp -d)
cp .env "$work/env"
api_up() { for _ in $(seq 1 90); do curl -sf -m 5 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$API/sandboxes" && return 0; sleep 2; done; return 1; }
cleanup() {
  local r=$?
  set +e
  [ -z "$scraper" ] || kill "$scraper" 2>/dev/null
  if [ -n "$FULL" ]; then
    info "cleanup: deleting $FULL"
    curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$API/sandboxes/$FULL"
  fi
  info "cleanup: .env put back"
  cat "$work/env" > .env
  docker compose up -d --wait >/dev/null 2>&1 || docker compose up -d --wait || r=1
  api_up || r=1
  rm -rf "${work:?}"
  exit "$r"
}
trap cleanup EXIT

# scrape [curl arguments]: the status; what came is in $work/metrics
scrape() { curl -s -m 20 -o "$work/metrics" -w '%{http_code}' "$@" "$API/metrics" || true; }
# value SERIES: its value now, nothing when it is not there. SERIES as in the output, labels too
value() {
  local code
  code=$(scrape -H "Authorization: Bearer $METRICS")
  [ "$code" = 200 ] || fail "GET /metrics answered $code"
  awk -v s="$1" 'index($0, s " ") == 1 { print substr($0, length(s) + 2) }' "$work/metrics"
}
# until_so SECONDS WHAT SERIES TEST: until awk's TEST holds of the value v ("" when it is not there)
until_so() {
  local deadline=$(( $(date +%s) + $1 )) v=''
  while [ "$(date +%s)" -lt "$deadline" ]; do
    v=$(value "$3")
    awk -v v="$v" "BEGIN { exit !($4) }" && { info "$3 $v"; return 0; }
    sleep 3
  done
  fail "$2: $3 is '$v' after $1 s"
}
status() { curl -s -m 30 -H "Authorization: Bearer $P9M_TOKEN" "$API/sandboxes/$FULL" | grep -o '"status":"[^"]*"' | head -1 | cut -d'"' -f4 || true; }

echo ""
echo "=== Metrics for Prometheus integration test ==="

# ── Off, then on ─────────────────────────────────────────────────────────────
! grep -q '^METRICS_TOKEN=.' .env || fail "METRICS_TOKEN is set in .env already"
code=$(scrape); [ "$code" = 404 ] || fail "without METRICS_TOKEN GET /metrics answered $code (404 expected)"
pass "without METRICS_TOKEN there is no such address"

METRICS=$(openssl rand -hex 32)
printf '\nMETRICS_TOKEN=%s\nMETRICS_SANDBOXES=true\n' "$METRICS" >> .env
docker compose up -d --wait >/dev/null 2>&1 || fail "the stack does not start with METRICS_TOKEN"
api_up || fail "the API does not answer with METRICS_TOKEN set"
code=$(scrape); [ "$code" = 401 ] || fail "without a token GET /metrics answered $code (401 expected)"
code=$(scrape -H "Authorization: Bearer $P9M_TOKEN"); [ "$code" = 401 ] || fail "ADMIN_TOKEN: GET /metrics answered $code (401 expected)"
until_so 60 "the sandboxes are not collected" 'p9m_metrics_collect_success{part="sandboxes"}' 'v == 1'
until_so 90 "the disks are not collected" 'p9m_metrics_collect_success{part="disk"}' 'v == 1'
pass "on: only METRICS_TOKEN opens it, and the values are collected"

# ── A sandbox, scraped every 2 seconds from now on ───────────────────────────
( while :; do curl -s -m 10 -o /dev/null -w '%{http_code}\n' -H "Authorization: Bearer $METRICS" "$API/metrics" >> "$work/scrapes" || true; sleep 2; done ) &
scraper=$!
made=$(curl -s -m 600 -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' -d '{"template":"starter","idle_timeout":"1m"}' "$API/sandboxes" || true)
FULL=$(name_of "$made") || { FULL=''; unnamed "create"; fail "POST /sandboxes: $(head -c 300 <<<"$made")"; }
until_so 10 "the create is not counted" p9m_sandbox_create_duration_seconds_count 'v == 1'
until_so 60 "its memory is not there" "p9m_sandbox_memory_used_bytes{sandbox=\"$FULL\"}" 'v != "" && v > 0'
until_so 10 "its CPU is not there" "p9m_sandbox_cpu_used_cores{sandbox=\"$FULL\"}" 'v != "" && v >= 0'
limit=$(docker inspect -f '{{.HostConfig.Memory}}' "$FULL")
until_so 10 "its memory limit is not its container's ($limit)" "p9m_sandbox_memory_limit_bytes{sandbox=\"$FULL\"}" "v == $limit"
until_so 10 "it is not counted as running" 'p9m_sandboxes{state="running"}' 'v >= 1'
until_so 10 "all running ones use no memory" p9m_sandboxes_memory_used_bytes 'v > 0'
docker run --rm -i --entrypoint promtool "$PROMETHEUS_IMAGE" check metrics < "$work/metrics" || fail "promtool finds fault with it"
pass "$FULL: its create, memory, CPU and limit are there, and promtool finds nothing wrong"

# ── The scrapes keep nothing awake, and wake nothing ─────────────────────────
# The API calls one asleep 'exited', the metrics asleep
for _ in $(seq 1 80); do s=$(status); case "$s" in exited|deep_sleep) break;; esac; sleep 3; done
case "$s" in exited|deep_sleep) ;; *) fail "after 4 minutes without a visitor it is '$s': do the scrapes keep it awake?";; esac
until_so 60 "asleep, its own values are still there" "p9m_sandbox_memory_used_bytes{sandbox=\"$FULL\"}" 'v == ""'
until_so 60 "it is not counted as asleep" "p9m_sandboxes{state=\"${s/exited/asleep}\"}" 'v >= 1'
sleep 45
s=$(status); case "$s" in exited|deep_sleep) ;; *) fail "the scrapes woke it: '$s'";; esac
pass "it fell asleep under the scrapes, and sleeps on"

# ── A wake ───────────────────────────────────────────────────────────────────
code=$(curl -s -m 300 -o "$work/body" -w '%{http_code}' -X POST -H "Authorization: Bearer $P9M_TOKEN" "$API/sandboxes/$FULL/start" || true)
[ "$code" = 200 ] || fail "start answered $code: $(head -c 300 "$work/body")"
from='sleep'; [ "$s" = exited ] || from='deep_sleep'
until_so 30 "its wake is not counted" "p9m_sandbox_wake_duration_seconds_count{from=\"$from\"}" 'v == 1'
until_so 10 "a wake failed" p9m_sandbox_wakes_failed_total 'v == 0'
pass "its wake is counted"

kill "$scraper"; wait "$scraper" 2>/dev/null || true; scraper=''
n=$(wc -l < "$work/scrapes"); bad=$(grep -vc '^200$' "$work/scrapes" || true)
[ "$n" -ge 50 ] && [ "$bad" = 0 ] || fail "of $n scrapes $bad did not answer 200"
pass "all $n scrapes answered"

echo ""
echo "=== All checks passed ==="
