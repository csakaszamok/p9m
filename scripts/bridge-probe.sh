#!/usr/bin/env bash
# Why does a container on a gVisor sandbox's inner Docker network send out so slowly, when the inner network and the way out
# are each several times faster? One iperf3 stream with one thing changed at a time, about a minute and a half in all.
# Spike only, for a throw-away machine and a new, empty sandbox: it leaves its containers and two firewall rules in the sandbox.
# Usage: sudo bash scripts/bridge-probe.sh SANDBOX [ROUNDS]
set -uo pipefail
S=$1 ROUNDS=${2:-3} SECS=3
PEER_NET=198.18.77.0/28 PEER=198.18.77.1 PORT=15201
BASE=$(sed -n "s/^BASE=//p" "$(dirname "$0")/sandbox-bench.sh" | tr -d "'\"" | cut -d' ' -f1)
TMP=$(mktemp -d)
fail() { echo "bridge-probe: $*" >&2; exit 1; }
[ -n "$BASE" ] || fail "no base image in sandbox-bench.sh"
in_() { timeout 60 docker exec "$S" "$@" </dev/null; }

docker build -q -t bridge-probe - <<DOCKERFILE || fail "no image"
FROM $BASE
RUN apk add --no-cache iperf3 jq
DOCKERFILE
docker save bridge-probe | docker exec -i "$S" docker load >/dev/null || fail "could not load the image"
docker network create --subnet "$PEER_NET" --gateway "$PEER" bridge-probe >/dev/null || fail "no network"
serve='while :; do iperf3 -s -p "$0" ${1:+-B $1}; sleep 0.2; done'
docker run -d --name bridge-probe-peer --network host bridge-probe sh -c "$serve" "$PORT" "$PEER" >/dev/null || fail "no server"
in_ docker network create one >/dev/null && in_ docker network create two >/dev/null || fail "no inner networks"
in_ docker run -d --name cli --network one bridge-probe sleep 1000000 >/dev/null || fail "no cli"
in_ docker run -d --name srvtwo --network two bridge-probe sh -c "$serve" 5201 >/dev/null || fail "no srvtwo"
in_ docker run -d --name clihost --network host bridge-probe sleep 1000000 >/dev/null || fail "no clihost"
sleep 2

ID=$(docker inspect -f '{{.Id}}' "$S")
CPU=/sys/fs/cgroup/system.slice/docker-$ID.scope/cpu.stat
usec() { awk '$1 == "usage_usec" { print $2 }' "$CPU"; }
again() { in_ docker exec "$1" awk '$1 == "Tcp:" && $13 ~ /^[0-9]+$/ { print $13 }' /proc/net/snmp; }

# probe NAME CLIENT HOST PORT [IPERF_OPTION...]
probe() {
  local name=$1 cli=$2 host=$3 port=$4 r a b ra rb mbit rtt; shift 4
  for r in $(seq "$ROUNDS"); do
    ra=$(again "$cli"); a=$(usec)
    read -r mbit rtt < <(in_ docker exec "$cli" iperf3 -J -c "$host" -p "$port" -t "$SECS" "$@" 2>>"$TMP/errors" |
      jq -r '"\(.end.sum_received.bits_per_second // 0 | . / 1e6 | floor) \([.end.streams[]?.sender.mean_rtt // 0] | max // 0)"')
    b=$(usec); rb=$(again "$cli")
    awk -v n="$name" -v r="$r" -v m="${mbit:--}" -v u="$((b - a))" -v s="$SECS" -v t="${rtt:-0}" -v x="$((${rb:-0} - ${ra:-0}))" \
      'BEGIN { printf "PROBE\t%-40s\t%d\t%8s Mbit/s\t%5.2f CPUs\t%6d sent again\t%7d us there and back\n", n, r, m, u / 1e6 / s, x, t }'
  done
}
two=$(in_ docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' srvtwo)

echo "== One thing changed at a time"
probe "sandbox's own network > out" clihost "$PEER" "$PORT"
in_ cat /proc/net/dev >"$TMP/dev-before"
probe "inner network > out" cli "$PEER" "$PORT"
in_ cat /proc/net/dev >"$TMP/dev-after"
probe "inner network > out, window 128K" cli "$PEER" "$PORT" -w 128K
probe "inner network > out, window 1M" cli "$PEER" "$PORT" -w 1M
probe "inner network > out, 4 streams" cli "$PEER" "$PORT" -P 4
# Passed on inside the sandbox, without the way out: first with the address translation, then without it
in_ iptables-legacy -I FORWARD 1 -j ACCEPT
probe "inner network > another one" cli "$two" 5201
in_ iptables-legacy -t nat -I POSTROUTING 1 -j ACCEPT
probe "inner network > another one, no NAT" cli "$two" 5201
in_ iptables-legacy -t nat -D POSTROUTING 1
echo "== The sandbox's interfaces before and after 'inner network > out'"; cat "$TMP/dev-before" "$TMP/dev-after"

# What gVisor's threads wait for while they pass packets on (the runtime needs --profile)
if docker info --format '{{json (index .Runtimes "gvisor").Args}}' | grep -q -- --profile; then
  RUNSC=$(docker info --format '{{(index .Runtimes "gvisor").Path}}')
  ROOT=$(dirname "$(find /run/docker /run/containerd -maxdepth 6 -name "*$ID*.state" 2>/dev/null | head -n 1)")
  GOTOOLCHAIN=$(go version "$RUNSC" | grep -o 'go1[0-9.]*' | tail -n 1); export GOTOOLCHAIN
  echo "== Trace, with $GOTOOLCHAIN"
  in_ docker exec cli iperf3 -c "$PEER" -p "$PORT" -t 8 >/dev/null 2>&1 &
  sleep 3
  "$RUNSC" --root="$ROOT" debug --trace="$TMP/trace" --duration=1s "$ID" 2>&1 | tail -n 2
  wait
  for kind in sched syscall sync; do
    go tool trace -pprof=$kind "$TMP/trace" >"$TMP/$kind.pprof" 2>"$TMP/$kind.err" || { tail -n 3 "$TMP/$kind.err"; continue; }
    echo "== Waiting: $kind"; go tool pprof -top -cum -nodecount=40 "$TMP/$kind.pprof" 2>&1 | cut -c1-170
  done
fi
[ ! -s "$TMP/errors" ] || { echo "== What iperf3 complained about"; sort "$TMP/errors" | uniq -c | head -20; }
rm -rf "$TMP"
