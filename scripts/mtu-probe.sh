#!/usr/bin/env bash
# Do packets of every size arrive when the inner networks of a gVisor sandbox take 65000 bytes and the way out 1500? The same
# transfers from a network as before (mtu 1500), from one made with the runtime's setting, and from docker0; about two minutes.
# Spike only, for a throw-away machine and a new, empty sandbox: it leaves its containers in it.
# Usage: sudo bash scripts/mtu-probe.sh SANDBOX [far]     far: also a server behind a way that takes 1400 (no firewall)
set -uo pipefail
S=$1 FAR=${2:-}
BASE=$(sed -n "s/^BASE=//p" "$(dirname "$0")/sandbox-bench.sh" | tr -d "'\"" | cut -d' ' -f1)
fail() { echo "mtu-probe: $*" >&2; exit 1; }
in_() { timeout 150 docker exec "$S" "$@" </dev/null; }
D=$(mktemp -d); trap 'rm -rf "$D"' EXIT

cat >"$D/p.py" <<'PY'
import socket, subprocess, sys, threading, time
MB = 40
def tcp(c):
    with c:
        kind = c.recv(1)
        if kind == b'D': c.sendall(bytes(MB << 20)); return
        n = 0
        while b := c.recv(1 << 18): n += len(b)
        c.sendall(b'%d' % n)
def serve():
    u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); u.bind(('0.0.0.0', 7001))
    def echo():
        while True:
            b, a = u.recvfrom(65535)
            try: u.sendto(b, a)
            except OSError as e: print('echo', len(b), e, flush=True)
    threading.Thread(target=echo, daemon=True).start()
    s = socket.create_server(('0.0.0.0', 7000), backlog=64)
    while True: threading.Thread(target=tcp, args=(s.accept()[0],), daemon=True).start()
def timed(what, f):
    t = time.time()
    try: r = f()
    except Exception as e: r = f'FAILED {type(e).__name__} {e}'
    print(f'{sys.argv[3]}\t{sys.argv[4]}\t{what}\t{r}\t{time.time() - t:.1f} s', flush=True)
def up(h, p):
    with socket.create_connection((h, p), 8) as c:
        c.settimeout(20); t = time.time(); c.sendall(b'U' + bytes(MB << 20)); c.shutdown(socket.SHUT_WR)
        got = int(c.recv(32)); mss = c.getsockopt(6, 2)
        return f'{"ok" if got == MB << 20 else "FAILED"} {got * 8 / (time.time() - t) / 1e6:.0f} Mbit/s, pieces of {mss}'
def down(h, p):
    with socket.create_connection((h, p), 8) as c:
        c.settimeout(20); t = time.time(); c.sendall(b'D'); n = 0
        while b := c.recv(1 << 18): n += len(b)
        return f'{"ok" if n == MB << 20 else "FAILED"} {n * 8 / (time.time() - t) / 1e6:.0f} Mbit/s'
def udp(h, p, size, whole):
    u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); u.settimeout(2)
    u.setsockopt(0, 10, 2 if whole else 0) # IP_MTU_DISCOVER: DO, DONT
    good, why = 0, ''
    for i in range(5):
        b = bytes([i]) * size
        try:
            u.sendto(b, (h, p)); good += u.recv(65535) == b
        except OSError as e: why = f' {type(e).__name__} {e}'
        if i == 1 and not good: return f'NONE of 2 came back{why}'
    return f'{"ok" if good == 5 else "SOME"} {good} of 5{why}'
def ping(h, size, whole):
    r = subprocess.run(['ping', '-n', '-c', '3', '-i', '0.2', '-W', '2', '-s', str(size), '-M', 'do' if whole else 'dont', h], capture_output=True, text=True)
    return ' '.join([l for l in r.stdout.split('\n') if 'received' in l] + sorted({l for l in (r.stdout + r.stderr).split('\n') if 'too long' in l or 'needed' in l}))
def ask(h, tcpp, udpp, kinds):
    if 't' in kinds:
        timed('TCP, sending', lambda: up(h, tcpp)); timed('TCP, receiving', lambda: down(h, tcpp))
    if 'u' in kinds:
        for size in (1400, 8000, 60000):
            for whole in (False, True): timed(f'UDP {size}{", not to be cut" if whole else ""}', lambda: udp(h, udpp, size, whole))
    if 'p' in kinds:
        for size in (1400, 8000): timed(f'ping {size}', lambda: ping(h, size, False))
if sys.argv[1] == 'serve': serve()
else: ask(sys.argv[2], int(sys.argv[5]), int(sys.argv[6]), sys.argv[7])
PY
cat >"$D/Dockerfile" <<DOCKERFILE
FROM $BASE
RUN apk add --no-cache python3 iputils iproute2
COPY p.py /p.py
CMD ["python3", "/p.py", "serve"]
DOCKERFILE
docker build -q -t mtu-probe "$D" >/dev/null || fail "no image"
docker save mtu-probe | docker exec -i "$S" docker load >/dev/null || fail "could not load the image"

in_ docker network create -o com.docker.network.driver.mtu=1500 before >/dev/null && in_ docker network create now >/dev/null || fail "no inner networks"
for n in before now bridge; do in_ docker run -d --name "c$n" --network "$n" mtu-probe >/dev/null || fail "no container on $n"; done
in_ docker run -d --name sbefore --network before -p 7100:7000 -p 7101:7001/udp mtu-probe >/dev/null || fail "no server on before"
in_ docker run -d --name snow --network now -p 7200:7000 -p 7201:7001/udp mtu-probe >/dev/null || fail "no server on now"
in_ docker run -d --name sbridge mtu-probe >/dev/null || fail "no server on docker0"

# Beside the sandbox, on its own network of 1500: a usual server, and one that says it takes pieces of 8960 (the way does not)
net=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' "$S")
docker run -d --name mtu-peer --network "$net" mtu-probe >/dev/null || fail "no server beside the sandbox"
docker run -d --name mtu-jumbo --cap-add NET_ADMIN --network "$net" mtu-probe >/dev/null || fail "no second server beside the sandbox"
docker exec mtu-jumbo sh -c 'set -- $(ip -4 route show scope link | head -1); ip route change "$@" advmss 8960; ip route show' || fail "no large pieces"
at() { docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"; }
inner() { in_ docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$1"; }
if [ "$FAR" = far ]; then
  ip netns add far && ip link add vfar type veth peer name eth0 netns far && ip addr add 198.18.78.1/24 dev vfar && ip link set vfar up &&
    ip -n far addr add 198.18.78.2/24 dev eth0 && ip -n far link set eth0 up && ip -n far route add default via 198.18.78.1 &&
    ip route add 198.18.78.2/32 dev vfar mtu 1400 || fail "no far server"
  command -v python3 >/dev/null || fail "no python3 on the host"
  ip netns exec far python3 "$D/p.py" serve & FARPID=$!
fi
sleep 2

echo "== The packet sizes"
for n in before now bridge; do echo "$n: $(in_ docker exec "c$n" ip -o link show eth0 | grep -o 'mtu [0-9]*'), its options $(in_ docker network inspect -f '{{json .Options}}' "$n")"; done
echo "sandbox: $(docker exec "$S" ip -o link show eth0 | grep -o 'mtu [0-9]*'); beside it: $(docker exec mtu-peer ip -o link show eth0 | grep -o 'mtu [0-9]*')"
own=$(at "$S")

echo "== The transfers"
# go CLIENT TO HOST TCP_PORT UDP_PORT KINDS
go() { in_ docker exec "c$1" python3 /p.py ask "$3" "$1" "$2" "$4" "$5" "$6" || echo "$1 $2: the client ended with $?"; }
for n in before now bridge; do
  go $n "beside the sandbox" "$(at mtu-peer)" 7000 7001 tup
  go $n "one that says 8960" "$(at mtu-jumbo)" 7000 7001 t
  go $n "container beside it" "$(inner "s$n")" 7000 7001 tup
  go $n "published, on before" "$own" 7100 7101 tu
  go $n "published, on now" "$own" 7200 7201 tu
  [ "$FAR" != far ] || go $n "far, through 1400" 198.18.78.2 7000 7001 tup
done
echo "== From the Internet"
for n in before now bridge; do echo "$n: $(in_ docker exec "c$n" sh -c 'apk add --no-cache git >/dev/null 2>&1 && git --version || echo FAILED')"; done
printf 'FROM mtu-probe\nRUN apk add --no-cache curl && curl --version | head -1\n' | timeout 150 docker exec -i "$S" docker build --progress=plain - 2>&1 | grep -E 'curl [0-9]|ERROR|rror:' | head -3
echo "== What the servers complained about"; docker logs mtu-peer 2>&1 | sort | uniq -c; in_ docker logs snow 2>&1 | sort | uniq -c; in_ docker logs sbefore 2>&1 | sort | uniq -c
[ -z "${FARPID:-}" ] || kill "$FARPID"
true
