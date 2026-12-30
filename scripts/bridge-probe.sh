#!/usr/bin/env bash
# Why is a gVisor sandbox's inner Docker network slow? One iperf3 stream over each piece of the way, beside each other: how
# much gets through, how many CPUs the sandbox used for it, what was sent again, and how big the pieces are that leave it.
# Spike only, for a throw-away machine and a new, empty sandbox: it leaves its containers in the sandbox.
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
RUN apk add --no-cache iperf3 jq iproute2
DOCKERFILE
docker save bridge-probe | docker exec -i "$S" docker load >/dev/null || fail "could not load the image"
docker network create --subnet "$PEER_NET" --gateway "$PEER" bridge-probe >/dev/null || fail "no network"
serve='while :; do iperf3 -s -p "$0" ${1:+-B $1}; sleep 0.2; done'
docker run -d --name bridge-probe-peer --network host bridge-probe sh -c "$serve" "$PORT" "$PEER" >/dev/null || fail "no server"

# n1500 is as Docker makes it; the others only have bigger packets
for mtu in 1500 9000 65000; do
  in_ docker network create -o com.docker.network.driver.mtu=$mtu n$mtu >/dev/null || fail "no network n$mtu"
  in_ docker run -d --name srv$mtu --network n$mtu bridge-probe sh -c "$serve" 5201 >/dev/null || fail "no srv$mtu"
  in_ docker run -d --name cli$mtu --network n$mtu bridge-probe sleep 1000000 >/dev/null || fail "no cli$mtu"
done
in_ docker run -d --name srvhost --network host bridge-probe sh -c "$serve" 5301 >/dev/null || fail "no srvhost"
in_ docker run -d --name clihost --network host bridge-probe sleep 1000000 >/dev/null || fail "no clihost"
sleep 3

ID=$(docker inspect -f '{{.Id}}' "$S")
CPU=/sys/fs/cgroup/system.slice/docker-$ID.scope/cpu.stat
GATEWAY=$(docker inspect -f '{{.State.Pid}}' "$S-egress" 2>/dev/null)
usec() { awk '$1 == "usage_usec" { print $2 }' "$CPU"; }
# How big the packets are that came into the egress gateway, on the interface that got the most. One that the sandbox handed
# over whole counts as one, however big
came() { nsenter -t "$GATEWAY" -n cat /proc/net/dev | awk 'NR > 2 { sub(/:/, " "); if ($1 != "lo") print $1, $2, $3 }' >"$TMP/$1"; }
size() { awk 'NR == FNR { b[$1] = $2; p[$1] = $3; next } $2 - b[$1] > most { most = $2 - b[$1]; n = $3 - p[$1] } END { printf "%d", (n > 0 ? most / n : 0) }' "$TMP/before" "$TMP/after"; }
again() { in_ docker exec "$1" awk '$1 == "Tcp:" && $13 ~ /^[0-9]+$/ { print $13 }' /proc/net/snmp; }

# probe NAME CLIENT HOST PORT [IPERF_OPTION...]
probe() {
  local name=$1 cli=$2 host=$3 port=$4 r a b ra rb mbit; shift 4
  for r in $(seq "$ROUNDS"); do
    ra=$(again "$cli"); came before; a=$(usec)
    mbit=$(in_ docker exec "$cli" iperf3 -J -c "$host" -p "$port" -t "$SECS" "$@" 2>>"$TMP/errors" | jq -r '.end.sum_received.bits_per_second // empty | . / 1e6 | floor')
    b=$(usec); came after; rb=$(again "$cli")
    awk -v n="$name" -v r="$r" -v m="${mbit:--}" -v u="$((b - a))" -v s="$SECS" -v p="$(size)" -v x="$((${rb:-0} - ${ra:-0}))" \
      'BEGIN { printf "PROBE\t%-44s\t%d\t%8s Mbit/s\t%5.2f CPUs\t%6d sent again\t%7.0f bytes a packet at the gateway\n", n, r, m, u / 1e6 / s, x, p }'
    sleep 0.5
  done
}
ip_of() { in_ docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"; }
bridge_of() { in_ docker network inspect -f '{{(index .IPAM.Config 0).Gateway}}' "$1"; }

all() {
  probe "sandbox's own network > out" clihost "$PEER" "$PORT"
  for mtu in 1500 9000 65000; do
    probe "bridge $mtu > out" cli$mtu "$PEER" "$PORT"
    probe "bridge $mtu > the sandbox itself" cli$mtu "$(bridge_of n$mtu)" 5301
    probe "the sandbox itself > bridge $mtu" clihost "$(ip_of srv$mtu)" 5201
    probe "bridge $mtu > a container beside it" cli$mtu "$(ip_of srv$mtu)" 5201
  done
  probe "bridge 1500 > out, 4 streams" cli1500 "$PEER" "$PORT" -P 4
  probe "out > sandbox's own network" clihost "$PEER" "$PORT" -R
  for mtu in 1500 9000 65000; do probe "out > bridge $mtu" cli$mtu "$PEER" "$PORT" -R; done
  probe "sandbox's own network > loopback" clihost 127.0.0.1 5301
}
echo "== The rules the inner Docker made (packets forwarded pass FORWARD and the nat table)"
in_ iptables-legacy -S 2>&1 | head -60; in_ iptables-legacy -t nat -S 2>&1 | head -30
in_ ip -d link 2>&1 | head -60
echo "== Each piece of the way"; all
echo "== The same way out with the first rule of FORWARD letting everything through"
in_ iptables-legacy -I FORWARD 1 -j ACCEPT && probe "bridge 1500 > out, short rules" cli1500 "$PEER" "$PORT"
in_ iptables-legacy -D FORWARD 1

# Where the time goes: gVisor's own profile of its kernel (the runtime needs --profile)
RUNSC=$(docker info --format '{{(index .Runtimes "gvisor").Path}}')
ROOT=$(dirname "$(find /run/docker /run/containerd -maxdepth 6 -name "*$ID*.state" 2>/dev/null | head -n 1)")
profile() { # NAME CLIENT HOST PORT
  in_ docker exec "$2" iperf3 -c "$3" -p "$4" -t 12 >/dev/null 2>&1 &
  sleep 2
  "$RUNSC" --root="$ROOT" debug --profile-cpu="$TMP/$1.pprof" --duration=6s "$ID" 2>&1 | tail -n 3
  wait
  echo "== Profile: $1, by function"; go tool pprof -top -nodecount=45 "$TMP/$1.pprof" 2>&1 | cut -c1-170
  echo "== Profile: $1, with what each calls"; go tool pprof -top -cum -nodecount=90 "$TMP/$1.pprof" 2>&1 | cut -c1-170
}
if docker info --format '{{json (index .Runtimes "gvisor").Args}}' | grep -q -- --profile; then
  profile bridge-out cli1500 "$PEER" "$PORT"
  profile own-network-out clihost "$PEER" "$PORT"
  profile bridge-to-bridge cli1500 "$(ip_of srv1500)" 5201
fi
[ ! -s "$TMP/errors" ] || { echo "== What iperf3 complained about"; sort "$TMP/errors" | uniq -c | head -20; }
rm -rf "$TMP"
