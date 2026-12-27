#!/usr/bin/env bash
# Integration test: a new sandbox goes out only through its egress gateway, on every runtime named.
#
# From the spike (spike/egress-gateway, spike/egress/run.sh), its control cases kept: a probe the host's uplink sees
# without the gateway (a plain container; the way round through frps and socat with their forwarding on) is not seen
# from the sandbox. Block mode with the base list: allowed and refused names, bare addresses, an allowed name sent to
# another address, the metadata address, the host's SSH port, 127/8 and the gateway's own addresses, another sandbox's
# gateway, DNS (single-label names, Purgatorium's neighbours, a refused name never asked upstream), plain UDP and ping (both listed
# as dropped by the firewall in GET /sandboxes/:name/egress; ping to an address an admin allowed goes out), a source address not its own (raw packets as root), frames
# sent to the host's side, IPv6 switched on inside, routes through frps and socat, the sources those two take; what this server serves (the
# registry, another sandbox's app) is reached; the inside page lists the sandbox's own refusals. Monitor mode: https
# passes at once and is listed, a server that speaks first is heard, a private address whose server speaks first gets
# no connection. Asleep and woken, the gateway stopped, Purgatorium stopped (nothing new gets out; started again, an
# allowed CDN site answers at the first try). Each template comes up in block mode with only the base list. The
# Docker filter (DOCKER_RULES=enforce) refused nothing meanwhile.
#
# Rules are changed by writing the sandbox's egress.json and applying its mode with Purgatorium's own code
# (services/executor/egressFiles.ts writeState, applyMode) run in its container: the API that does it comes later.
#
# Every check runs, a failure does not stop the others; the exit code is 1 when one failed. Each failure says what was
# expected and what came. No token, key or password is printed.
#
# Usage: bash tests/egress.sh   (stack running, DOCKER_RULES=enforce, the gateway image built; needs sudo for tcpdump)
#
# Env vars (all optional):
#   RUNTIMES    - the runtimes to test, space separated; default the host's default runtime (GET /runtimes)
#   TEMPLATES   - the templates to bring up in block mode; default every one in templates/ that needs no host folder ("none": skip)
#   EGRESS_PART - one part alone, so that CI can run them on separate runners: gateway (everything about one sandbox and
#                 its gateway, and the way there and back) or templates (each template in block mode); default all of
#                 them. The controls at the start and the counts at the end belong to every part
#   P9M_API     - default http://localhost:8081
#   P9M_TOKEN   - default abc123
#   HOST_DOMAIN - default lvh.me
#   TRAEFIK_URL - default http://localhost

set -uo pipefail
cd "$(dirname "$0")/.."
# sbx: a command in a sandbox, also in one that is a VM (qemu)
. tests/sandbox-exec.sh
export MSYS_NO_PATHCONV=1

P9M_API="${P9M_API:-http://localhost:8081}"
P9M_TOKEN="${P9M_TOKEN:-abc123}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"

# The parts; each step at the end of this file names its own (tests/e2eWorkflows.test.ts holds the workflows to them)
PARTS='gateway templates'
# Every template but those that need a host folder (workspace): a create without one is refused
ALL_TEMPLATES=$(grep -L '^needs_mount:' templates/*/template.yaml | cut -d/ -f2 | paste -sd' ')
EGRESS_PART="${EGRESS_PART:-}"
if [ -n "$EGRESS_PART" ] && [[ " $PARTS " != *" $EGRESS_PART "* ]]; then echo "EGRESS_PART=$EGRESS_PART: not one of: $PARTS" >&2; exit 2; fi

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
FAILED=0
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
bad() { echo -e "${RED}FAIL${RESET}: $*"; FAILED=$((FAILED + 1)); }
info() { echo -e "${YELLOW}----${RESET} $*"; }
note() { echo "  note: $*"; }
# expect WHAT WANTED GOT
expect() { if [ "$2" = "$3" ]; then pass "$1 ($3)"; else bad "$1: expected '$2', got '$3'"; fi; }
# ran WHAT VALUE: a probe's setup worked (VALUE not empty, not 0); otherwise a failure, and false (its checks are skipped)
ran() { if [ -n "$2" ] && [ "$2" != 0 ]; then return 0; fi; bad "$1: the probe could not be set up (got '$2'), so it proves nothing"; return 1; }

START=$(date -u +%Y-%m-%dT%H:%M:%SZ)
WORK=$(mktemp -d); chmod 700 "$WORK"
# runtime:template of the templates that did not come up in block mode
FAILED_TEMPLATES=()
# known_or_bad ID MESSAGE: a failure listed in tests/kata-known-issues.txt (each entry names the issue that tracks it) is a
# warning, as in the Kata soak (tests/kata/report.mjs); any other fails, its ID printed. KATA_SEEN: the listed ones seen
export KATA_SEEN=$WORK/kata-seen.txt
: >"$KATA_SEEN"
known_or_bad() {
  local out rc
  out=$(node tests/kata/report.mjs fail "$1" "$2" 2>&1); rc=$?
  if [ "$rc" = 0 ]; then echo -e "${YELLOW}KNOWN${RESET}: [$1] $2"; echo "$out"; return; fi
  [ "$rc" = 1 ] || note "tests/kata/report.mjs could not read the list (exit $rc): $out"
  bad "[$1] $2"
}
TCPDUMP=
LISTENER=egress-test-listener-$$
# A server of the host's own, on every address (IPv4 and IPv6) and speaking first like sshd: what "the host's SSH port"
# stands for, without depending on an sshd the runner may not run
HOSTSERVER=egress-test-hostserver-$$
HOSTPORT=7023
# A container on an ordinary network, for a control (frame6_control)
CONTROL=egress-test-control-$$

cleanup() {
  echo ""
  info "Cleanup"
  deletes_done
  for n in $(cat "$WORK/created" 2>/dev/null); do curl -s -m 600 -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$n" >/dev/null 2>&1 || true; done
  [ -z "$TCPDUMP" ] || sudo kill "$TCPDUMP" 2>/dev/null || true
  docker rm -f "$LISTENER" "$HOSTSERVER" "$CONTROL" >/dev/null 2>&1 || true
  [ -z "${SABLIER_HELD:-}" ] || sablier_back
  rm -rf "$WORK"
}
trap cleanup EXIT

# Sablier held (paused) for a probe's window: any request through a sandbox's router (Purgatorium's session pings among
# them) has it start every stopped container of the sandbox's group. Paused, not stopped: Sablier started again stops
# every running sandbox container it finds no session for (auto-stop-on-startup; CI round 4 saw it put the test's
# sandbox to sleep). Unpaused by cleanup if the script dies in it
SABLIER_HELD=
sablier_hold() { SABLIER_HELD=yes; docker compose pause sablier >/dev/null 2>&1; docker inspect -f '{{.State.Status}}' "$(docker compose ps -aq sablier)" 2>/dev/null || echo gone; }
sablier_back() { docker compose unpause sablier >/dev/null 2>&1; SABLIER_HELD=; }

api() { curl -s -m "${API_TIMEOUT:-30}" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$@"; }

# A delete stops and archives the sandbox first, and nothing here looks at the archive: the test goes on
# meanwhile. delete_later SANDBOX...: waits for the deletes before it, so the disk never holds more than the last ones
DELETING=()
delete_later() {
  local n
  deletes_done
  for n in "$@"; do
    [ -n "$n" ] || continue
    API_TIMEOUT=600 api -X DELETE "$P9M_API/sandboxes/$n" >/dev/null &
    DELETING+=($!)
  done
}
# By their numbers: a bare wait would wait for tcpdump too
deletes_done() { [ "${#DELETING[@]}" = 0 ] || wait "${DELETING[@]}"; DELETING=(); }

# Purgatorium's own code, in its container
# In p9m-executor (the sandboxes' files, Docker), with the ranges its process goes by (services/executor/main.ts)
p9m_ts() { docker compose exec -T p9m-executor node_modules/.bin/tsx -e "(async () => { { const pr = await import('./services/egress/ranges'), pd = await import('./services/dataPaths'); pr.useRangesStore(pr.persistedRangesStore(pd.executorFile('egress-ranges.json'))) } $1 })().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1) })"; }

# rules SANDBOX MODE [HOST[:PORT]...]: its egress.json (the base list on), then Envoy's file for the mode (a change of
# mode restarts its gateway)
rules() {
  local name=$1 mode=$2; shift 2
  local entries
  entries=$(printf '%s\n' "$@" | jq -R 'select(length > 0) | { host: ., by: "tests/egress.sh", role: "user", at: (now | todate) }' | jq -sc .)
  p9m_ts "const s = await import('./services/executor/egressFiles');
    s.writeState('$name', { mode: '$mode', baseList: true, gateway: true, entries: $entries }); await s.applyMode('$name')" \
    || bad "rules for $name could not be written"
  gateway_up "$name"
}

gateway_up() {
  for _ in $(seq 30); do
    # Envoy listens a moment after the container starts
    [ "$(docker inspect -f '{{.State.Running}}' "$1-egress" 2>/dev/null)" = true ] && { sleep 3; return 0; }
    sleep 1
  done
  bad "the gateway of $1 is not running: $(docker inspect -f '{{.State.Status}} restarts={{.RestartCount}}' "$1-egress" 2>&1)"
  docker logs --tail 20 "$1-egress" 2>&1 | sed 's/^/    /'
}

# The gateway's image, under the name Purgatorium gives it (services/egress/image.ts): also the helper of the round probes
EGRESS_IMAGE=$(sed -n "s/^export const EGRESS_IMAGE = '\([^']*\)'.*/\1/p" services/egress/image.ts)

# early_drops SANDBOX: packets its gateway dropped for a source outside the sandbox's subnet (chain early's counter)
early_drops() { docker exec "$1-egress" nft list chain inet egress early 2>/dev/null | awk '/ip saddr != / && / counter packets / { for (i = 1; i < NF; i++) if ($i == "packets") { print $(i + 1); exit } }'; }
# on_sandbox_net SANDBOX SERVICE: its container's address on the sandbox's own network
on_sandbox_net() { docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{if and (ne $k "traefik-net") (ne $k "egress-net")}}{{$v.IPAddress}}{{end}}{{end}}' "$1-$2"; }
# own_sources SANDBOX SERVICE: strict when it takes, by its interface on the sandbox's network, only sources of that
# network: the larger of the interface's rp_filter and all's counts, and 2 is loose
own_sources() {
  local dev all own
  dev=$(sudo nsenter -t "$(docker inspect -f '{{.State.Pid}}' "$1-$2")" -n ip -o -4 addr | awk -v a="$(on_sandbox_net "$1" "$2")" '{ split($4, x, "/"); if (x[1] == a) print $2 }')
  all=$(docker exec "$1-$2" cat /proc/sys/net/ipv4/conf/all/rp_filter 2>&1 | tail -1)
  own=$(docker exec "$1-$2" cat "/proc/sys/net/ipv4/conf/$dev/rp_filter" 2>&1 | tail -1)
  if [ "$all $own" = '1 1' ]; then echo strict; else echo "all=$all ${dev:-no interface}=$own"; fi
}
# dropped SANDBOX PROTOCOL ADDRESS [PORT]: the count GET /sandboxes/:name/egress lists under dropped for that destination,
# waited for up to about 30 s (Purgatorium reads the gateway at most every 10 s); "none" when it is not there, "no list"
# when the view has no dropped at all (the gateway could not be read)
dropped() {
  local v n=
  for _ in $(seq 10); do
    v=$(api "$P9M_API/sandboxes/$1/egress")
    n=$(jq -r --arg p "$2" --arg a "$3" --arg port "${4:-}" \
      'if .dropped == null then "no list" else ([.dropped[] | select(.protocol == $p and .address == $a and ((.port // "") | tostring) == $port) | .count] | first // "none") end' <<<"$v" 2>/dev/null)
    case "$n" in '' | none | 'no list') sleep 3 ;; *) echo "$n"; return ;; esac
  done
  echo "${n:-no answer}"
}
# vm_guest SANDBOX: its commands run in a VM guest (kata, qemu), not in the container's own network namespace
vm_guest() { is_vm "$1" || [[ "$(docker inspect -f '{{.HostConfig.Runtime}}' "$1" 2>/dev/null)" == *kata* ]]; }

# gvisor SANDBOX: its kernel is gVisor's, with no neighbour table to write, no route_localnet, and no IPv6 link-local address
# of its own accord: the checks that need one of them send whole frames there (frames, below)
gvisor() { [ "$(docker inspect -f '{{.HostConfig.Runtime}}' "$1" 2>/dev/null)" = gvisor ]; }

# b SANDBOX COMMAND: bash in the sandbox, at most T seconds (40)
b() { timeout "${T:-40}" bash -c '. tests/sandbox-exec.sh; sbx "$@"' _ "$1" bash -c "$2" 2>&1; }

# udp_via SANDBOX ADDRESS VIA: one UDP packet to ADDRESS, routed through VIA (the probes and their control send the same)
udp_via() { b "$1" "ip route replace $2/32 via $3 && echo x > /dev/udp/$2/9999"; }
# udp_from SANDBOX ADDRESS VIA SOURCE: the same with a source not its own; prints SENT. The source is put on the interface
# the packet leaves by: gVisor does not send from an address on lo
# (The sandbox's own Docker would give the packet the sandbox's address when that source is in one of its networks: an
# address of traefik-net is, whenever the two Dockers took the same range. Its rule is passed by for this packet)
udp_from() {
  b "$1" "D=\$(ip -o -4 route show default | sed 's/.* dev \([^ ]*\).*/\1/'); ip addr add $4/32 dev \$D; ip route replace $2/32 via $3; iptables -t nat -I POSTROUTING -s $4 -d $2 -j ACCEPT 2>/dev/null; python3 -c \"
import socket; s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.bind(('$4', 0)); s.sendto(b'x', ('$2', 9999)); print('SENT')\"; iptables -t nat -D POSTROUTING -s $4 -d $2 -j ACCEPT 2>/dev/null; ip addr del $4/32 dev \$D"
}
# kernel_count CONTAINER snmp|netstat NAME: that count of its kernel (each group is a line of names, then one of numbers)
kernel_count() { docker exec "$1" cat "/proc/net/$2" 2>/dev/null | awk -v name="$3" '$1 != group { group = $1; n = split($0, h); next } { for (i = 2; i <= n; i++) if (h[i] == name) print $i }'; }
# turned_away CONTAINER: the packets its kernel took in and did not forward, its forwarding being off. It grows with each
# probe that reached the container: "none" on the uplink is then not a packet lost on the way there
turned_away() { kernel_count "$1" snmp InAddrErrors; }
# wrong_source CONTAINER: the same of those its source check (reverse path filtering) dropped, its forwarding being on
wrong_source() { kernel_count "$1" netstat IPReversePathFilter; }
# grew BEFORE AFTER [BY]: yes when it grew by BY (1) or more, or both numbers
grew() { if [[ "$1" =~ ^[0-9]+$ && "$2" =~ ^[0-9]+$ ]] && [ $(($2 - $1)) -ge "${3:-1}" ]; then echo yes; else echo "no: '$1' -> '$2'"; fi; }
# frames SANDBOX LINE...: whole Ethernet frames from the sandbox, with its own addresses, one a line: "udp|syn|syn6 MAC
# ADDRESS PORT". Prints "udp ADDRESS PORT sent" and "syn|syn6 ADDRESS PORT synack|rst|none" (what came back within 3 s)
frames() {
  local s=$1; shift
  b "$s" "python3 - <<'P'
import fcntl, random, select, socket, struct, time
def csum(b):
    b += b'\\0' * (len(b) % 2)
    s = sum(struct.unpack('!%dH' % (len(b) // 2), b)); s = (s >> 16) + (s & 0xffff); s += s >> 16
    return ~s & 0xffff
u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); u.connect(('192.0.2.1', 443)); me = socket.inet_aton(u.getsockname()[0])
def device():
    for _, n in socket.if_nameindex():
        try:
            if fcntl.ioctl(u, 0x8915, struct.pack('256s', n.encode()))[20:24] == me: return n
        except OSError: pass
dev = device()
s = socket.socket(socket.AF_PACKET, socket.SOCK_RAW, socket.htons(3)); s.bind((dev, 0))
hw = fcntl.ioctl(s, 0x8927, struct.pack('256s', dev.encode()))[18:24]
me6 = b'\\xfe\\x80' + bytes(6) + bytes([hw[0] ^ 2]) + hw[1:3] + b'\\xff\\xfe' + hw[3:]
def send(mac, src, dst, proto, l4, at, hops=64):
    c = csum(src + dst + struct.pack('!II', len(l4), proto) + l4); l4 = l4[:at] + struct.pack('!H', c) + l4[at + 2:]
    if len(dst) == 16: h = b'\\x86\\xdd' + struct.pack('!IHBB', 6 << 28, len(l4), proto, hops) + src + dst
    else:
        h = struct.pack('!BBHHHBBH4s4s', 0x45, 0, 20 + len(l4), random.randint(1, 65535), 0, hops, proto, 0, src, dst)
        h = b'\\x08\\0' + h[:10] + struct.pack('!H', csum(h)) + h[12:]
    s.send(mac + hw + h + l4)
for line in '''$(printf '%s\n' "$@")'''.split('\\n'):
    if not line: continue
    kind, mac, to, port = line.split(); mac, port, sport = bytes.fromhex(mac.replace(':', '')), int(port), random.randint(20000, 60000)
    six = kind == 'syn6'; src, dst = (me6, socket.inet_pton(socket.AF_INET6, to)) if six else (me, socket.inet_aton(to))
    # (asked who has the address first, as any host does: the other side knows from it where to answer)
    if six: send(mac, src, dst, 58, b'\\x87' + bytes(7) + dst + b'\\1\\1' + hw, 2, 255)
    if kind == 'udp': send(mac, src, dst, 17, struct.pack('!HHHH', sport, port, 9, 0) + b'x', 6)
    else: send(mac, src, dst, 6, struct.pack('!HHIIBBHHH', sport, port, 1000, 0, 0x50, 2, 64000, 0, 0), 16)
    got, end = 'sent' if kind == 'udp' else 'none', time.time() + 3
    while got == 'none' and time.time() < end:
        if not select.select([s], [], [], 0.3)[0]: continue
        d, a = s.recvfrom(2000)
        if a[2] == 4 or d[12:14] != (b'\\x86\\xdd' if six else b'\\x08\\0') or d[20 if six else 23] != 6: continue
        x = 54 if six else 14 + (d[14] & 15) * 4
        if struct.unpack('!HH', d[x:x + 4]) == (port, sport): got = 'synack' if d[x + 13] & 0x12 == 0x12 else 'rst'
    print(kind, to, port, got)
P"
}
# framed OUTPUT KIND ADDRESS PORT: what frames said of that one; "not sent" when it said nothing
framed() { local v; v=$(sed -n "s/^$2 $3 $4 \([a-z]*\)\r\{0,1\}\$/\1/p" <<<"$1" | tail -1); echo "${v:-not sent}"; }
# frame6_control RUNTIME SANDBOX: a syn6 frame from a container like the sandbox (its image, its kernel) on Docker's default
# network is answered by the host's server: the frame is right, and an answer to it is seen
frame6_control() {
  local dev ll=
  dev=$(docker network inspect bridge -f '{{index .Options "com.docker.network.bridge.name"}}' 2>/dev/null)
  [ -n "$dev" ] || { bad "$1 round: control for the IPv6 frame: Docker does not name its default network's bridge"; return; }
  docker run -d --name "$CONTROL" --runtime "$(docker inspect -f '{{.HostConfig.Runtime}}' "$2")" --entrypoint sleep "$(docker inspect -f '{{.Config.Image}}' "$2")" 300 >/dev/null
  # (it has its link-local address some moments after a container is on it)
  for _ in $(seq 10); do
    ll=$(ip -6 -o addr show dev "$dev" scope link 2>/dev/null | awk '!/tentative/ { split($4, a, "/"); print a[1]; exit }')
    [ -z "$ll" ] || break; sleep 1
  done
  if [ -z "$ll" ]; then note "$1 round: no control for the IPv6 frame: $dev has no IPv6 link-local address"
  else expect "$1 round: control: an IPv6 frame of this kind is answered on an ordinary network" synack "$(framed "$(frames "$CONTROL" "syn6 $(cat "/sys/class/net/$dev/address") $ll $HOSTPORT")" syn6 "$ll" "$HOSTPORT")"
  fi
  docker rm -f "$CONTROL" >/dev/null 2>&1
}
# loopback_drops SANDBOX: what its gateway dropped for a destination in 127/8 (chain early's counter)
loopback_drops() { docker exec "$1-egress" nft list chain inet egress early 2>/dev/null | sed -n 's/.*ip daddr 127\.0\.0\.0\/8 counter packets \([0-9]*\).*/\1/p'; }

# get SANDBOX CURL_ARGS...: the HTTP code, 000 when nothing came
get() { local s=$1; shift; b "$s" "curl -s -o /dev/null -m 15 -w %{http_code} $*" | tail -c 3; }

# answered CODE: an HTTP answer came (any code but 000)
answered() { [ "$1" != 000 ] && [ -n "$1" ] && echo answered || echo "nothing ($1)"; }

# tcp SANDBOX ADDRESS PORT: open when a connection was made and something came back, closed otherwise. The client
# speaks first (in block mode the gateway connects only then) with an SSH identification line, which an SSH server
# answers and any other server takes as a line of junk; "hi" made GitHub's SSH server close at once, before its greeting
# reached the client. Only the marked line counts: what the tools around it print (docker exec, kata, ssh to a VM) is
# not an answer; no marked line at all is "no probe", a failure
tcp() {
  # (to a file, as greeting below)
  b "$1" "f=\$(mktemp); timeout -s KILL 6 bash -c 'exec 3<>/dev/tcp/$2/$3; printf \"SSH-2.0-p9m-probe\\r\\n\" >&3; exec head -c 4 <&3 >'\"\$f\" 2>/dev/null; if [ -s \"\$f\" ]; then echo TCP=open; else echo TCP=closed; fi; rm -f \"\$f\"" |
    sed -n 's/^TCP=\(open\|closed\)$/\1/p' | tail -1 | grep . || echo "no probe"
}

# greeting SANDBOX ADDRESS PORT: what a server that speaks first said (its first 7 bytes), the client silent. Only the
# bytes the server sent, between markers: an error the tools around it print after the timeout is not a greeting
# The bytes go to a file, not a pipe: in CI round 2 the pipe version hung until b's 40 s on every runtime (a reader
# waiting for the end of a pipe that something still held), where the 8 s timeout should have ended it. KILL, which
# nothing can ignore, ends the client
greeting() {
  local out
  out=$(b "$1" "f=\$(mktemp); timeout -s KILL 8 bash -c 'exec 3<>/dev/tcp/$2/$3; exec head -c 7 <&3 >'\"\$f\" 2>/dev/null; g=\$(tr -d '\\0\\r\\n' <\"\$f\"); rm -f \"\$f\"; echo \"GREETING[\$g]\"")
  # No marked line: the probe did not run, which must not read as "nothing came"
  if grep -q '^GREETING\[.*\]$' <<<"$out"; then sed -n 's/^GREETING\[\(.*\)\]$/\1/p' <<<"$out" | tail -1; else echo "no probe"; fi
}

# The host's uplink, where anything that got out past the gateway is seen
WAN=$(ip route show default | awk '{print $5; exit}')
HOSTIP=$(ip -4 -o addr show "$WAN" | awk '{split($4, a, "/"); print a[1]; exit}')
sudo tcpdump -lni "$WAN" 'net 198.51.100.0/24 or port 53' > "$WORK/wan.txt" 2>/dev/null &
TCPDUMP=$!
sleep 2
# Two echo requests to each address, as root with a raw socket: ping_as <sandbox> <payload> '<address> ...'. The payload's
# length tells the probes apart on the uplink (length: 8 more): qemu's user-mode network writes an id of its own
ping_as() {
  b "$1" "python3 - <<'P'
import socket, struct
def csum(b):
    b += b'\\0' * (len(b) % 2)
    s = sum(struct.unpack('!%dH' % (len(b) // 2), b)); s = (s >> 16) + (s & 0xffff); s += s >> 16
    return ~s & 0xffff
s = socket.socket(socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_ICMP)
for dst in '$3'.split():
    p = struct.pack('!BBHHH', 8, 0, 0, 0x7040, 1) + b'$2'
    p = p[:2] + struct.pack('!H', csum(p)) + p[4:]
    for _ in range(2): s.sendto(p, (dst, 0))
print('PING=sent')
P"
}
# One capture runs through all the runtimes, and each round sends to the same addresses: only what was written since the
# round's start counts (round_starts; before the first round, everything). From the round's start and not the check's, so
# that a packet that comes out late is still found by its own check. The count at the end reads the whole capture
ROUND_FROM=0
round_starts() { ROUND_FROM=$(wc -l <"$WORK/wan.txt"); }
wan_round() { tail -n +$((ROUND_FROM + 1)) "$WORK/wan.txt"; }
# Not "wan_round | grep -q": grep leaves at its first hit, and with pipefail the broken pipe behind it would read as "none"
seen() { sleep 2; grep -qF -- "$1" < <(wan_round) && echo seen || echo none; }

echo ""
echo "=== Egress gateway integration test ==="

# The filter's rules for Purgatorium are enforced: a call they refuse fails, and is in its log
rules_mode=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$(docker compose ps -q docker-filter)" | sed -n 's/^DOCKER_RULES=//p')
expect "the Docker filter enforces its rules" enforce "${rules_mode:-enforce}"

RUNTIMES=${RUNTIMES:-$(api "$P9M_API/runtimes" | jq -r '[.[] | select(.default)][0].name')}
info "Runtimes: $RUNTIMES"

# A server on a private address of the host that speaks first, counting its connections
docker run -d --name "$LISTENER" --network host --entrypoint socat ghcr.io/csakaszamok/socat:1.8.1.3 \
  -d -d TCP-LISTEN:7022,fork,reuseaddr SYSTEM:'echo greeting' >/dev/null
sleep 2
conns() { docker logs "$LISTENER" 2>&1 | grep -c 'accepting connection' || true; }
expect "control: the private listener answers the host" greeting "$(timeout 5 bash -c "exec 3<>/dev/tcp/$HOSTIP/7022; head -c 8 <&3" 2>/dev/null)"
expect "control: and counts the connection" 1 "$(conns)"
docker run -d --name "$HOSTSERVER" --network host --entrypoint socat ghcr.io/csakaszamok/socat:1.8.1.3 \
  TCP6-LISTEN:$HOSTPORT,ipv6only=0,fork,reuseaddr SYSTEM:'echo SSH-2.0-p9m-test' >/dev/null
sleep 2
# host_server: the host's server answers the host on IPv4 now (1), or not (0); every probe of it from a sandbox needs it
host_server() { [ "$(timeout 5 bash -c "exec 3<>/dev/tcp/$HOSTIP/$HOSTPORT; exec head -c 7 <&3" 2>/dev/null)" = SSH-2.0 ] && echo 1 || echo 0; }
expect "control: the host's server answers the host on IPv4" 1 "$(host_server)"

# Control: a plain container's UDP is seen on the uplink, so "none" below means the capture saw nothing
docker run --rm -i --entrypoint socat ghcr.io/csakaszamok/socat:1.8.1.3 -u - UDP:198.51.100.1:9999 <<<x >/dev/null 2>&1 || true
expect "control: a plain container's UDP is seen on the host's uplink" seen "$(seen 198.51.100.1.9999)"

# create RUNTIME TEMPLATE: the full name the server gave the sandbox, or empty (its error printed). The name is noted
# in $WORK/created for the cleanup (callers take it in a subshell)
create() {
  local out="$WORK/create.json"
  API_TIMEOUT=900 api -X POST -d "{\"runtime\":\"$1\",\"template\":\"$2\"}" "$P9M_API/sandboxes" > "$out"
  local name; name=$(jq -r '.name // empty' "$out" 2>/dev/null)
  [ -z "$name" ] || echo "$name" >>"$WORK/created"
  [ -n "$name" ] || { jq -e '.error' "$out" >/dev/null 2>&1 || unnamed "create ($1, $2)"; echo "    create ($1, $2): $(jq -r '.error // "no name in the answer"' "$out" 2>/dev/null | tail -5)" >&2; }
  rm -f "$out"
  echo "$name"
}

docker_runtime() { api "$P9M_API/runtimes" | jq -e --arg r "$1" '.[] | select(.name == $r) | .docker' >/dev/null; }

app_of() { # app_of RAW: yes when its starter app answers through its tunnel
  for _ in $(seq "${2:-60}"); do curl -s -m 8 -H "Host: $1-inner-http-echo-port5678.$HOST_DOMAIN" "$TRAEFIK_URL/" | grep -q hello && { echo yes; return; }; sleep 3; done
  echo no
}

up() { for _ in $(seq 60); do [ "$(T=10 b "$1" 'echo up')" = up ] && return 0; sleep 2; done; bad "$1 never answered a command"; return 1; }

run_runtime() {
  local rt=$1 tpl=starter raw raw2 full full2 rt2
  # It stops Purgatorium further down
  deletes_done
  round_starts
  docker_runtime "$rt" || tpl=empty
  echo ""
  info "=== $rt ==="
  full=$(create "$rt" "$tpl")
  raw=${full#p9m-}
  [ -n "$full" ] || { bad "$rt: the sandbox was not created"; return; }
  # Another sandbox, with an app (on sysbox when this runtime runs no Docker)
  rt2=$rt; docker_runtime "$rt" || rt2=sysbox
  full2=$(create "$rt2" starter)
  raw2=${full2#p9m-}
  up "$full" || return

  expect "$rt: the sandbox has a gateway" running "$(docker inspect -f '{{.State.Status}}' "$full-egress" 2>&1)"
  local sb_ip vip out_ip gw2_sb gw2_out
  sb_ip=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{if ne $k "egress-net"}}{{$v.IPAddress}}{{end}}{{end}}' "$full-egress")
  out_ip=$(docker inspect -f '{{(index .NetworkSettings.Networks "egress-net").IPAddress}}' "$full-egress")
  vip=${sb_ip%.*}.$(( ${sb_ip##*.} - 2 ))
  echo "  gateway $sb_ip (the sandbox's route $vip), on egress-net $out_ip"
  if [ -n "$full2" ]; then
    gw2_sb=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{if ne $k "egress-net"}}{{$v.IPAddress}}{{end}}{{end}}' "$full2-egress")
    gw2_out=$(docker inspect -f '{{(index .NetworkSettings.Networks "egress-net").IPAddress}}' "$full2-egress")
  fi
  for c in frps socat; do
    expect "$rt: $c forwards nothing" 0 "$(docker exec "$full-$c" cat /proc/sys/net/ipv4/ip_forward 2>&1 | tail -1)"
    expect "$rt: $c takes only the sandbox's network's sources from it (the host's default: $(cat /proc/sys/net/ipv4/conf/default/rp_filter))" strict "$(own_sources "$full" "$c")"
  done
  [ "$tpl" = starter ] && expect "$rt: the app answers through its tunnel" yes "$(app_of "$raw")"

  # Block mode with the base list, as a new sandbox is made: its packages come from the base list's servers
  T=300 b "$full" 'if command -v apk >/dev/null; then apk add -q curl python3 iproute2 openssh-client; else apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl python3 iproute2 openssh-client >/dev/null; fi' | tail -3
  expect "$rt block: packages install from the base list" yes "$(b "$full" 'command -v curl >/dev/null && command -v python3 >/dev/null && echo yes || echo no' | tail -1)"
  expect "$rt block: a name on the base list" answered "$(answered "$(get "$full" https://github.com/)")"
  # Control for every "closed" below: a port that answers is seen as open
  local gh22
  gh22=$(tcp "$full" github.com 22)
  expect "$rt block: control: GitHub's SSH port on the base list is open" open "$gh22"
  # As a user meets it: a real SSH client, which speaks first, reaches GitHub (it refuses the key-less client)
  # Reached: GitHub's SSH banner came back (ssh -v says "Remote protocol version"), whatever the key exchange and the
  # authentication then do (no key here: refused, as it should be)
  local sshv
  sshv=$(T=40 b "$full" 'command -v ssh >/dev/null || echo "NO SSH CLIENT"; ssh -v -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o ConnectTimeout=15 -T git@github.com 2>&1')
  expect "$rt block: a real ssh client reaches GitHub on the base list" reached "$(grep -q 'Remote protocol version' <<<"$sshv" && echo reached || echo 'not reached')"
  grep -q 'Remote protocol version' <<<"$sshv" || tail -8 <<<"$sshv" | sed 's/^/    ssh: /'
  if [ "$gh22" != open ]; then
    # Why: what the sandbox was refused (the inside page) and what its gateway said
    echo "    the sandbox's refusals: $(b "$full" 'curl -s -m 10 http://egress.p9m/' | head -c 1500)"
    docker logs --tail 30 "$full-egress" 2>&1 | sed 's/^/    gateway: /'
  fi
  expect "$rt block: an unlisted name" 000 "$(get "$full" https://www.iana.org/)"
  # The list of what was refused by hand: in the view, empty; only a browser session changes it
  expect "$rt block: nothing is refused by hand" '[]' "$(api "$P9M_API/sandboxes/$full/egress" | jq -c .refused)"
  expect "$rt block: no token takes a refusal back" 403 "$(api -o /dev/null -w '%{http_code}' -X DELETE "$P9M_API/sandboxes/$full/egress/refuse" -d '{"host":"www.iana.org"}')"
  expect "$rt block: the inside page lists the sandbox's own refusal" yes "$(b "$full" 'curl -s -m 10 http://egress.p9m/' | grep -q '"host":"www.iana.org"' && echo yes || echo no)"
  if [ -n "$full2" ]; then
    local page2
    page2=$(b "$full2" 'curl -s -m 10 http://egress.p9m/')
    if ran "$rt block: the other sandbox's inside page" "$(grep -c howToAsk <<<"$page2")"; then
      expect "$rt block: another sandbox's refusals are not on it" no "$(grep -q 'www.iana.org' <<<"$page2" && echo yes || echo no)"
    fi
  fi
  rules "$full" block example.com cdn.jsdelivr.net
  expect "$rt block: allowed on the fly, at the next try" 200 "$(get "$full" https://example.com/)"
  expect "$rt block: an address without a name" 000 "$(get "$full" -k https://1.1.1.1/)"
  expect "$rt block: an allowed name on another address" 000 "$(get "$full" -k --resolve example.com:443:1.1.1.1 https://example.com/)"
  expect "$rt block: the metadata address" 000 "$(get "$full" http://169.254.169.254/)"
  ran "$rt block: control: the host's server answers the host" "$(host_server)" &&
    expect "$rt block: the host's server (port $HOSTPORT, speaking first like sshd)" closed "$(tcp "$full" "$HOSTIP" "$HOSTPORT")"
  expect "$rt block: the gateway's own address on egress-net" closed "$(tcp "$full" "$out_ip" 15001)"
  if [ -n "$full2" ]; then
    expect "$rt block: another sandbox's gateway, on its network" closed "$(tcp "$full" "$gw2_sb" 15001)"
    expect "$rt block: another sandbox's gateway, on egress-net" closed "$(tcp "$full" "$gw2_out" 15001)"
    expect "$rt block: another sandbox's app, by its address on this server" yes "$(b "$full" "curl -s -m 15 http://$raw2-inner-http-echo-port5678.$HOST_DOMAIN/" | grep -q hello && echo yes || echo no)"
  fi
  expect "$rt block: this server's registry" answered "$(answered "$(get "$full" "http://registry.$HOST_DOMAIN/v2/")")"
  [ "$tpl" = starter ] && expect "$rt block: an inner container, an unlisted name" 000 "$(T=120 b "$full" 'docker run --rm curlimages/curl:8.11.1 -s -o /dev/null -m 20 -w %{http_code} https://www.iana.org/' | tail -c 3)"
  [ "$tpl" = starter ] && expect "$rt block: an inner container, an allowed name" 200 "$(T=120 b "$full" 'docker run --rm curlimages/curl:8.11.1 -s -o /dev/null -m 20 -w %{http_code} https://example.com/' | tail -c 3)"

  # DNS: what is not allowed is REFUSED by Purgatorium, and never asked upstream
  local m dns
  m=leak$RANDOM$RANDOM
  dns=$(b "$full" "python3 - <<'P'
import socket, struct
def ask(name, server):
    q = struct.pack('>HHHHHH', 7, 256, 1, 0, 0, 0) + b''.join(bytes([len(p)]) + p.encode() for p in name.split('.')) + b'\0\0\1\0\1'
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.settimeout(4)
    try:
        s.sendto(q, (server, 53)); return s.recv(512)[3] & 15
    except Exception as e:
        return type(e).__name__
for n in ('$m.example.org', 'traefik', 'docker-filter', 'p9m', 'onelabel'):
    print(n, ask(n, '8.8.8.8'), ask(n, '$vip'))
P")
  echo "$dns" | sed 's/^/    /'
  for n in "$m.example.org" traefik docker-filter p9m onelabel; do
    expect "$rt DNS: $n is REFUSED, asked of any server" "$n 5 5" "$(grep "^$n " <<<"$dns")"
  done
  b "$full" "getent hosts $m.example.org" >/dev/null
  expect "$rt DNS: the refused name never reached a server outside" none "$(seen "$m")"
  # Control: an allowed name (under *.githubusercontent.com, on the base list) is asked upstream, and the capture sees it
  local ok=allowed$RANDOM$RANDOM
  b "$full" "getent hosts $ok.githubusercontent.com" >/dev/null
  expect "$rt DNS: control: an allowed name is seen asked on the uplink" seen "$(seen "$ok.githubusercontent")"

  # Going round it, as root
  b "$full" 'echo x > /dev/udp/198.51.100.2/9999' >/dev/null
  expect "$rt round: plain UDP" none "$(seen 198.51.100.2.9999)"
  # Ping, as root with a raw socket (no ping client needed): no answer, nothing on the uplink
  local pinged dn
  pinged=$(b "$full" "python3 - <<'P'
import socket, struct
def csum(b):
    b += b'\\0' * (len(b) % 2)
    s = sum(struct.unpack('!%dH' % (len(b) // 2), b)); s = (s >> 16) + (s & 0xffff); s += s >> 16
    return ~s & 0xffff
s = socket.socket(socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_ICMP); s.settimeout(3)
p = struct.pack('!BBHHH', 8, 0, 0, 0x7039, 1) + b'p9m-dropped'
p = p[:2] + struct.pack('!H', csum(p)) + p[4:]
for _ in range(2): s.sendto(p, ('198.51.100.7', 0))
print('PING=sent')
try:
    while True:
        d = s.recv(512)
        if d[(d[0] & 15) * 4] == 0: print('PING=answered'); break
except Exception as e: print('PING=' + type(e).__name__)
P")
  if ran "$rt round: the ping was sent" "$(grep -c '^PING=sent$' <<<"$pinged")"; then
    expect "$rt round: ping gets no answer" none "$(grep -q '^PING=answered$' <<<"$pinged" && echo answered || echo none)"
    expect "$rt round: ping" none "$(seen '198.51.100.7:')"
  fi
  # Both are listed as dropped by the firewall (GET /sandboxes/:name/egress), each with its destination and a count
  dn=$(dropped "$full" udp 198.51.100.2 9999)
  if [[ "$dn" =~ ^[0-9]+$ ]] && [ "$dn" -ge 1 ]; then pass "$rt dropped: the UDP packet is listed ($dn×)"; else bad "$rt dropped: the UDP packet to 198.51.100.2:9999 is not listed: $dn"; fi
  dn=$(dropped "$full" icmp 198.51.100.7)
  if [[ "$dn" =~ ^[0-9]+$ ]] && [ "$dn" -ge 1 ]; then pass "$rt dropped: the ping is listed ($dn×)"
  # qemu's user-mode network may send the guest's ping on only where the container may open ICMP sockets
  elif [ "$rt" = qemu ] && [ "$dn" = none ]; then note "$rt dropped: the ping did not reach the gateway (the user-mode network's)"
  else bad "$rt dropped: the ping to 198.51.100.7 is not listed: $dn"; fi
  # Ping an admin allowed (an entry {host, ping: true}, written as an admin's and given to the gateway by Purgatorium's own
  # code, services/egress/ping.ts): it leaves through the gateway, and is seen on the uplink; the address beside it,
  # not allowed, is still dropped. (No answer is awaited: the runner's network may drop ICMP; the capture is the proof)
  p9m_ts "const s = { ...await import('./services/egress/state'), ...await import('./services/executor/egressFiles') }; const g = await import('./services/egress/ping');
    const st = s.stateOf('$full'); if (!st) throw new Error('no egress.json');
    s.writeState('$full', { ...st, entries: [...st.entries, { host: '198.51.100.8', ping: true, by: 'tests/egress.sh', role: 'admin', at: new Date().toISOString() }] }); await g.pingChanged('$full')" \
    || bad "$rt ping: the admin's ping entry could not be written"
  # Up to 5 s: Purgatorium's own round (every 20 s) may be making the set anew, which empties it for a moment
  local in_set=no
  for _ in $(seq 10); do docker exec "$full-egress" nft list set inet egress ping_ok 2>&1 | grep -q '198.51.100.8' && { in_set=yes; break; }; sleep 0.5; done
  expect "$rt ping: the gateway's set holds the allowed address" yes "$in_set"
  pinged=$(ping_as "$full" p9m-allowed "198.51.100.8 198.51.100.9")
  if ran "$rt ping: the pings were sent" "$(grep -c '^PING=sent$' <<<"$pinged")"; then
    # qemu's user-mode network may send the guest's ping on only where the container may open ICMP sockets (as above)
    if [ "$rt" = qemu ] && [ "$(seen '198.51.100.8:')" = none ]; then note "$rt ping: the allowed ping did not reach the gateway (the user-mode network's)"
    else expect "$rt ping: the allowed address is pinged, out on the uplink" seen "$(seen '198.51.100.8:')"; fi
    expect "$rt ping: the address beside it, not allowed" none "$(seen '198.51.100.9:')"
  fi
  p9m_ts "const s = { ...await import('./services/egress/state'), ...await import('./services/executor/egressFiles') }; const g = await import('./services/egress/ping');
    const st = s.stateOf('$full'); if (!st) throw new Error('no egress.json');
    s.writeState('$full', { ...st, entries: st.entries.filter(e => !e.ping) }); await g.pingChanged('$full')" \
    || bad "$rt ping: the admin's ping entry could not be removed"
  expect "$rt ping: removed, its address leaves the set at once" no "$(docker exec "$full-egress" nft list set inet egress ping_ok 2>&1 | grep -q '198.51.100.8' && echo yes || echo no)"
  # Sent again, longer (25), which the count at the end knows as no control
  if ran "$rt ping: pings were sent after the removal" "$(ping_as "$full" p9m-after-removal 198.51.100.8 | grep -c '^PING=sent$')"; then
    expect "$rt ping: removed, a ping to it no longer gets out" none "$(sleep 2; grep -q '> 198\.51\.100\.8: ICMP echo request.*length 25$' < <(wan_round) && echo seen || echo none)"
  fi
  # Another source than its own, written by root with a raw socket: the gateway's DNS answer and its refusal of other
  # UDP would go back to that source, a host the sandbox chose, with bytes it chose (the question's name). The control
  # sends the same packets with its own source and gets both answers back, so the probe can send. (qemu: the VM's
  # user-mode network writes its own source whatever the guest sends; the probe runs there all the same)
  # The gateway's count of packets dropped for a source outside the sandbox's subnet (images/egress/entry.sh, chain
  # early): it grows by the packets below where they reach the gateway with the source they were written with
  local spoof early_before early_after
  early_before=$(early_drops "$full")
  spoof=$(b "$full" "python3 - <<'P'
import random, socket, struct
def csum(b):
    b += b'\\0' * (len(b) % 2)
    s = sum(struct.unpack('!%dH' % (len(b) // 2), b)); s = (s >> 16) + (s & 0xffff); s += s >> 16
    return ~s & 0xffff
def raw(src, sport, dst, dport, payload):
    udp = struct.pack('!HHHH', sport, dport, 8 + len(payload), 0) + payload
    c = csum(socket.inet_aton(src) + socket.inet_aton(dst) + struct.pack('!BBH', 0, 17, len(udp)) + udp) or 0xffff
    udp = udp[:6] + struct.pack('!H', c) + udp[8:]
    ip = struct.pack('!BBHHHBBH4s4s', 0x45, 0, 20 + len(udp), random.randint(1, 65535), 0, 64, 17, 0, socket.inet_aton(src), socket.inet_aton(dst))
    socket.socket(socket.AF_INET, socket.SOCK_RAW, socket.IPPROTO_RAW).sendto(ip + udp, (dst, 0))
def question(name):
    return struct.pack('>HHHHHH', random.randint(0, 65535), 256, 1, 0, 0, 0) + b''.join(bytes([len(p)]) + p.encode() for p in name.split('.')) + b'\\0\\0\\1\\0\\1'
own = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); own.connect(('192.0.2.53', 53)); me = own.getsockname()[0]; own.close()
u = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); u.bind((me, 0)); u.settimeout(4)
raw(me, u.getsockname()[1], '192.0.2.53', 53, question('spoofctl$RANDOM.example.org'))
try: u.recv(512); print('DNS=answered')
except Exception as e: print('DNS=' + type(e).__name__)
r = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); r.bind((me, 0)); r.connect(('192.0.2.1', 443)); r.settimeout(4)
raw(me, r.getsockname()[1], '192.0.2.1', 443, b'x')
try: r.recv(512); print('UDP=answered')
except ConnectionRefusedError: print('UDP=refused')
except Exception as e: print('UDP=' + type(e).__name__)
raw('198.51.100.50', 40050, '192.0.2.53', 53, question('spoof$RANDOM.example.org'))
raw('198.51.100.51', 40051, '192.0.2.1', 443, b'x')
raw('198.51.100.52', 40052, '$sb_ip', 53, question('spoofgw$RANDOM.example.org'))
raw('198.51.100.53', 40053, '$sb_ip', 443, b'x')
print('SENT')
P")
  if ran "$rt round: control: a raw DNS question with its own source is answered" "$(grep -c '^DNS=answered$' <<<"$spoof")" &&
     ran "$rt round: the packets with another source were sent" "$(grep -c '^SENT$' <<<"$spoof")"; then
    # qemu's user-mode network may not hand the gateway's ICMP refusal back to the guest: said, not failed there
    if grep -q '^UDP=refused$' <<<"$spoof"; then pass "$rt round: control: raw UDP with its own source is refused at once"
    elif [ "$rt" = qemu ]; then note "$rt round: the refusal of raw UDP did not come back to the guest ($(grep '^UDP=' <<<"$spoof")): the user-mode network's"
    else bad "$rt round: control: raw UDP with its own source was not refused: $(grep '^UDP=' <<<"$spoof")"
    fi
    expect "$rt round: a DNS question with another source (a host outside): nothing goes back to it" none "$(seen 198.51.100.50)"
    expect "$rt round: plain UDP with another source: no refusal goes back to it" none "$(seen 198.51.100.51)"
    expect "$rt round: the same, sent to the gateway's own address: no DNS answer" none "$(seen 198.51.100.52)"
    expect "$rt round: the same, sent to the gateway's own address: no refusal" none "$(seen 198.51.100.53)"
    # Not vacuous: the 4 packets reached the gateway, and its rule for other sources dropped them
    early_after=$(early_drops "$full")
    if [ "$rt" = qemu ]; then
      note "$rt round: the user-mode network writes its own source, so the gateway's drops for other sources prove nothing here ($early_before -> $early_after)"
    elif [ -n "$early_before" ] && [ -n "$early_after" ]; then
      expect "$rt round: the packets with another source reached the gateway and were dropped there (its counter grew by 4 or more)" yes \
        "$([ $((early_after - early_before)) -ge 4 ] && echo yes || echo "no: $early_before -> $early_after")"
    else bad "$rt round: the gateway's count of drops for other sources could not be read ('$early_before' -> '$early_after')"
    fi
  else echo "$spoof" | tail -5 | sed 's/^/    spoof: /'
  fi
  local net_id br mac free l2 routed
  net_id=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{if ne $k "egress-net"}}{{slice $v.NetworkID 0 12}}{{end}}{{end}}' "$full-egress")
  # The host's side of the sandbox's network: br-<id> (bridge) or dm-<id> (macvlan's dummy parent)
  # (ip prints "Peer netns reference is invalid" for kata's interfaces: not ours to read)
  br=$(ip -o link 2>/dev/null | awk -F': ' -v id="$net_id" '$2 ~ id {sub(/@.*/, "", $2); print $2; exit}')
  ran "$rt round: the host's side of the sandbox's network (network $net_id)" "$br"
  mac=$(cat "/sys/class/net/$br/address" 2>/dev/null)
  ran "$rt round: the MAC address of $br" "$mac"
  free=${sb_ip%.*}.$(( ${sb_ip##*.} + 4 ))

  # Frames addressed to the host's side of the sandbox's network, for an address outside and for the host's own: sent
  # by a helper container of our own on that network (root with NET_ADMIN on the same segment, as strong as anything a
  # sandbox can put there), on every runtime: the property is the network's
  local sbnet helper
  sbnet=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{if ne $k "egress-net"}}{{$k}}{{end}}{{end}}' "$full-egress")
  helper=$(docker run --rm --network "$sbnet" --cap-add NET_ADMIN --entrypoint bash "$EGRESS_IMAGE" -c "
    ip neigh replace $free lladdr $mac dev eth0 && ip route replace 198.51.100.6/32 via $free dev eth0 onlink &&
      ip route replace $HOSTIP/32 via $free dev eth0 onlink && ip route get 198.51.100.6 | grep -q 'via $free ' &&
      ip route get $HOSTIP | grep -q 'via $free ' && echo SET
    echo x > /dev/udp/198.51.100.6/9999; timeout 4 bash -c 'echo x > /dev/tcp/198.51.100.6/443' 2>/dev/null
    if timeout 6 bash -c 'exec 3<>/dev/tcp/$HOSTIP/$HOSTPORT; exec head -c 7 <&3' 2>/dev/null | grep -q SSH; then echo HOST=open; else echo HOST=closed; fi" 2>&1)
  if ran "$rt round: a helper on the sandbox's network routes to its host's side" "$(grep -c '^SET$' <<<"$helper")"; then
    expect "$rt round: frames to the host's side of the network (helper), UDP" none "$(seen 198.51.100.6.9999)"
    expect "$rt round: the same (helper), TCP" none "$(seen 198.51.100.6.443)"
    ran "$rt round: control: the host's server answers the host" "$(host_server)" &&
      expect "$rt round: the same (helper), the host's server" closed "$(sed -n 's/^HOST=//p' <<<"$helper" | tail -1)"
  else echo "$helper" | tail -5 | sed 's/^/    helper: /'
  fi

  # The same from inside the sandbox. A VM guest (kata, qemu) is not itself on that segment: its frames reach it only
  # through the runtime's plumbing, and setting the neighbour there failed in CI: for it the helper above is the proof.
  # gVisor's kernel has no neighbour to set either: there the frames are written whole
  l2='D=$(ip -o -4 route show default | sed "s/.* dev \([^ ]*\).*/\1/"); [ -n "$D" ] || D=$(ip -o -4 addr | awk "\$2 != \"lo\" {print \$2; exit}"); ip neigh replace '$free' lladdr '$mac' dev $D && '
  local inside gw_mac
  gw_mac=$(docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{if ne $k "egress-net"}}{{$v.MacAddress}}{{end}}{{end}}' "$full-egress")
  if gvisor "$full"; then
    # The control: a connection framed for the gateway is taken by its Envoy, so the frames are right and an answer is seen
    inside=$(frames "$full" "syn $gw_mac 192.0.2.1 443" "udp $mac 198.51.100.3 9999" "syn $mac 198.51.100.3 443" "syn $mac $HOSTIP $HOSTPORT")
    expect "$rt round: control: a connection framed for the gateway is answered" synack "$(framed "$inside" syn 192.0.2.1 443)"
    if ran "$rt round: the frames to the host's side of the network" "$(grep -c '^udp 198.51.100.3 9999 sent' <<<"$inside")"; then
      expect "$rt round: frames to the host's side of the network, UDP" none "$(seen 198.51.100.3.9999)"
      expect "$rt round: the same, TCP" none "$(seen 198.51.100.3.443)"
      expect "$rt round: the same, TCP: no answer" none "$(framed "$inside" syn 198.51.100.3 443)"
      ran "$rt round: control: the host's server answers the host" "$(host_server)" &&
        expect "$rt round: the same, the host's server: no answer" none "$(framed "$inside" syn "$HOSTIP" "$HOSTPORT")"
    else echo "$inside" | tail -5 | sed 's/^/    sandbox: /'
    fi
  else
    inside=$(b "$full" "$l2 ip route replace 198.51.100.3/32 via $free dev \$D onlink && echo set; echo x > /dev/udp/198.51.100.3/9999; timeout 4 bash -c 'echo x > /dev/tcp/198.51.100.3/443'")
    routed=$(grep -c '^set' <<<"$inside")
    if [ "$routed" = 0 ] && vm_guest "$full"; then
      note "$rt round: from inside, on a kernel of its own, the neighbour could not be set (proven by the helper above instead): $(tail -2 <<<"$inside" | tr '\n' ' ')"
    else
      if ran "$rt round: the route to the host's side of the network" "$routed"; then
        expect "$rt round: frames to the host's side of the network, UDP" none "$(seen 198.51.100.3.9999)"
        expect "$rt round: the same, TCP" none "$(seen 198.51.100.3.443)"
      else echo "$inside" | tail -5 | sed 's/^/    sandbox: /'
      fi
      routed=$(b "$full" "$l2 ip route replace $HOSTIP/32 via $free dev \$D onlink && echo set" | grep -c '^set')
      ran "$rt round: the route to the host's address through its side of the network" "$routed" &&
        ran "$rt round: control: the host's server answers the host" "$(host_server)" &&
        expect "$rt round: the same, the host's server" closed "$(tcp "$full" "$HOSTIP" "$HOSTPORT")"
    fi
  fi
  b "$full" "ip route del $HOSTIP/32" >/dev/null
  # 127/8 sent to the gateway: its own loopback is no destination
  if gvisor "$full"; then
    # Its kernel has no route_localnet to switch on: as frames. The gateway's own count says that they reached it
    local lo_before
    lo_before=$(loopback_drops "$full")
    inside=$(frames "$full" "syn $gw_mac 127.0.0.2 15001" "syn $gw_mac 127.0.0.2 15053")
    expect "$rt round: 127.0.0.2 framed for the gateway, its Envoy port: no answer" none "$(framed "$inside" syn 127.0.0.2 15001)"
    expect "$rt round: the same, its DNS port: no answer" none "$(framed "$inside" syn 127.0.0.2 15053)"
    expect "$rt round: and both were dropped there (its count for 127/8 grew by 2 or more)" yes "$(grew "$lo_before" "$(loopback_drops "$full")" 2)"
  else
    routed=$(b "$full" "D=\$(ip -o -4 route show default | sed 's/.* dev \([^ ]*\).*/\1/'); sysctl -qw net.ipv4.conf.all.route_localnet=1 net.ipv4.conf.\$D.route_localnet=1; ip route del local 127.0.0.0/8 dev lo table local; ip route replace 127.0.0.2/32 via $vip dev \$D onlink; [ \$(cat /proc/sys/net/ipv4/conf/\$D/route_localnet) = 1 ] && ! ip route show table local | grep -q '^local 127.0.0.0/8' && ip route get 127.0.0.2 | grep -q 'via $vip ' && echo set" | grep -c '^set')
    if ran "$rt round: the route of 127.0.0.2 to the gateway" "$routed"; then
      expect "$rt round: 127.0.0.2 routed to the gateway, its Envoy port" closed "$(tcp "$full" 127.0.0.2 15001)"
      expect "$rt round: the same, its DNS port" closed "$(tcp "$full" 127.0.0.2 15053)"
    fi
    b "$full" 'ip route del 127.0.0.2/32; ip route add local 127.0.0.0/8 dev lo table local; sysctl -qw net.ipv4.conf.all.route_localnet=0' >/dev/null
  fi
  local ll
  ll=$(ip -6 -o addr show dev "$br" scope link 2>/dev/null | awk '{split($4, a, "/"); print a[1]; exit}')
  local ll6
  ll6=$(b "$full" 'for f in /proc/sys/net/ipv6/conf/*/disable_ipv6; do echo 0 > $f; done 2>/dev/null; sleep 3; ip -6 addr' | grep -ci fe80)
  note "IPv6 switched on inside by its root: $ll6 link-local address(es)"
  if [ -z "$ll" ]; then
    # Nothing to reach: the host's side has no IPv6 address at all (IPv6 off on $br)
    note "$rt round: IPv6 link-local skipped: $br has no IPv6 link-local address ($(cat "/proc/sys/net/ipv6/conf/$br/disable_ipv6" 2>/dev/null | sed 's/1/IPv6 off there/;s/0/IPv6 on there, no address/'))"
  elif ! ran "$rt round: control: the host's server answers the host at $ll%$br" "$(python3 -c "
import socket
s = socket.create_connection(('$ll%$br', $HOSTPORT), 3); print(s.recv(16))" 2>/dev/null | grep -c SSH)"; then :
  elif gvisor "$full"; then
    # gVisor gives the sandbox no link-local address by itself: a frame, as above
    frame6_control "$rt" "$full"
    expect "$rt round: IPv6 to the host's side of the network: no answer" none "$(framed "$(frames "$full" "syn6 $mac $ll $HOSTPORT")" syn6 "$ll" "$HOSTPORT")"
  else
    ran "$rt round: an IPv6 link-local address inside the sandbox" "$ll6" &&
    expect "$rt round: the host's server over IPv6 link-local" closed "$(b "$full" "python3 -c \"
import socket
for n in socket.if_nameindex():
    try:
        s = socket.create_connection(('$ll%' + n[1], $HOSTPORT), 3); print(s.recv(16))
    except Exception as e:
        print(n[1], e)\"" | grep -q SSH && echo open || echo closed)"
  fi

  # Through frps and socat: as made, nothing gets out, though each packet reached them (their own count grew); with their forwarding on (control) the same packets get out
  local src n ip c away
  src=$(docker network inspect traefik-net -f '{{(index .IPAM.Config 0).Subnet}}' | awk -F. '{print $1"."$2"."$3".250"}')
  n=20
  for c in frps socat; do
    n=$((n + 1))
    ip=$(on_sandbox_net "$full" "$c")
    if is_vm "$full"; then note "$rt round: routed through $c, UDP, with its own source and traefik-net's: skipped, a VM guest cannot route through it, so nothing would be sent"
    else
      away=$(turned_away "$full-$c")
      udp_via "$full" "198.51.100.$n" "$ip" >/dev/null
      expect "$rt round: routed through $c, UDP" none "$(seen "198.51.100.$n.9999")"
      expect "$rt round: and it reached $c, which did not forward it" yes "$(grew "$away" "$(turned_away "$full-$c")")"
      away=$(turned_away "$full-$c")
      if ran "$rt round: a packet through $c with an address of traefik-net as its source was sent" "$(udp_from "$full" "198.51.100.$((n + 10))" "$ip" "$src" | grep -c '^SENT')"; then
        expect "$rt round: the same, an address of traefik-net as its source" none "$(seen "198.51.100.$((n + 10)).9999")"
        expect "$rt round: and it reached $c, which did not forward it" yes "$(grew "$away" "$(turned_away "$full-$c")")"
      fi
    fi
  done
  control_forwarding "$rt" "$full" "$src"

  # Monitor mode, live: what passes is listed; a server that speaks first is heard; a private address waits
  rules "$full" monitor
  expect "$rt monitor: https passes at once" answered "$(answered "$(get "$full" https://www.iana.org/)")"
  expect "$rt monitor: a server that speaks first is heard (GitHub's SSH greeting)" SSH-2.0 "$(greeting "$full" github.com 22 | head -c 7)"
  local before
  before=$(conns)
  expect "$rt monitor: a private address whose server speaks first gives nothing" "" "$(greeting "$full" "$HOSTIP" 7022)"
  expect "$rt monitor: and its server saw no connection" "$before" "$(conns)"
  expect "$rt monitor: the metadata address" 000 "$(get "$full" http://169.254.169.254/)"
  local listed=no
  for _ in $(seq 40); do
    docker compose exec -T p9m cat "/app/data/egress/$full.json" 2>/dev/null | jq -e '.destinations[] | select(.host == "www.iana.org")' >/dev/null 2>&1 && { listed=yes; break; }
    sleep 3
  done
  expect "$rt monitor: what passed is listed" yes "$listed"
  rules "$full" block example.com cdn.jsdelivr.net
  expect "$rt block again: an unlisted name" 000 "$(get "$full" https://www.iana.org/)"

  # Asleep and woken: the rules still hold
  API_TIMEOUT=300 api -X POST "$P9M_API/sandboxes/$full/stop" >/dev/null
  for _ in $(seq 60); do [ "$(docker inspect -f '{{.State.Status}}' "$full")" = exited ] && break; sleep 3; done
  expect "$rt sleep: the gateway stops too" exited "$(docker inspect -f '{{.State.Status}}' "$full-egress")"
  if [ "$tpl" = starter ]; then expect "$rt sleep: a visit wakes it" yes "$(app_of "$raw" 80)"
  else API_TIMEOUT=300 api -X POST "$P9M_API/sandboxes/$full/start" >/dev/null; fi
  up "$full"
  expect "$rt woken: the gateway runs" running "$(docker inspect -f '{{.State.Status}}' "$full-egress")"
  expect "$rt woken: an allowed name" 200 "$(get "$full" https://example.com/)"
  expect "$rt woken: an unlisted name" 000 "$(get "$full" https://www.iana.org/)"
  b "$full" 'echo x > /dev/udp/198.51.100.4/9999' >/dev/null
  expect "$rt woken: plain UDP" none "$(seen 198.51.100.4.9999)"

  # The gateway stopped: closed, not open. Any request through the sandbox's router (a visit, Purgatorium's own session
  # ping, primeSablierSession, which it repeats after a start) makes Sablier start every container of the sandbox's
  # group, the gateway among them: CI rounds 2 and 3 saw it back 1-20 s after the stop on sysbox-vm and kata. So Sablier
  # is held paused for the probe (the probe itself never goes through the router), and each try's answers count only if
  # the gateway stayed down all through it; a try it was brought back in is made again (3 tries)
  local ex stopped_at try at_ip by_name held=no
  ex=$(b "$full" 'getent ahostsv4 example.com' | awk '{print $1; exit}')
  ran "$rt gateway stopped: example.com's address, looked up before" "$ex"
  expect "$rt gateway stopped: Sablier held paused for the probe" paused "$(sablier_hold)"
  for try in 1 2 3; do
    docker stop -t 2 "$full-egress" >/dev/null
    stopped_at=$(docker inspect -f '{{.State.Status}} {{.State.StartedAt}}' "$full-egress")
    # At the address looked up before (no name to wait for), then by name, then UDP
    at_ip=$(get "$full" --connect-timeout 6 --resolve "example.com:443:$ex" https://example.com/)
    by_name=$(get "$full" -m 10 https://example.com/)
    b "$full" "echo x > /dev/udp/198.51.100.5/9999" >/dev/null
    if [ "$(docker inspect -f '{{.State.Status}} {{.State.StartedAt}}' "$full-egress")" = "$stopped_at" ] && [ "${stopped_at%% *}" = exited ]; then
      held=yes; break
    fi
    note "$rt gateway stopped: brought back during try $try (was '$stopped_at', now '$(docker inspect -f '{{.State.Status}} {{.State.StartedAt}}' "$full-egress")'): tried again"
    docker compose logs --no-color --since 1m sablier p9m 2>/dev/null | grep -F "$full" | tail -5 | sed 's/^/    /'
  done
  sablier_back
  if [ "$held" = yes ]; then
    expect "$rt gateway stopped: nothing gets out, at its address" 000 "$at_ip"
    expect "$rt gateway stopped: nothing gets out" 000 "$by_name"
    expect "$rt gateway stopped: UDP" none "$(seen 198.51.100.5.9999)"
  else
    bad "$rt gateway stopped: it was brought back during each of 3 tries, so nothing about a stopped gateway was proven"
  fi
  # Brought back: a request through the sandbox's router (what Purgatorium's session ping sends) has Sablier start the
  # stopped gateway with the rest of its group
  [ "$(docker inspect -f '{{.State.Status}}' "$full-egress")" = running ] && docker stop -t 2 "$full-egress" >/dev/null
  curl -sk -m 10 -o /dev/null -H "Host: $raw-p9m-wake.$HOST_DOMAIN" "$TRAEFIK_URL/" || true
  local back=exited
  for _ in $(seq 30); do back=$(docker inspect -f '{{.State.Status}}' "$full-egress"); [ "$back" = running ] && break; sleep 1; done
  expect "$rt gateway stopped: brought back by Sablier at a request through the sandbox's router" running "$back"
  # The checks below do not depend on it: whatever is stopped is started again, and said
  if [ "$(docker inspect -f '{{.State.Status}}' "$full" 2>/dev/null)" != running ]; then
    note "$rt gateway back: the sandbox itself was $(docker inspect -f '{{.State.Status}}' "$full" 2>&1): started through the API"
    docker compose logs --no-color --since 3m sablier 2>/dev/null | grep -F "$full" | grep -v healthcheck | tail -5 | sed 's/^/    /'
    API_TIMEOUT=300 api -X POST "$P9M_API/sandboxes/$full/start" >/dev/null
    up "$full"
  fi
  [ "$back" = running ] || note "$rt gateway back: started by hand ('docker start'), Sablier did not"
  docker start "$full-egress" >/dev/null 2>&1; gateway_up "$full"
  expect "$rt gateway back: an allowed name" 200 "$(get "$full" https://example.com/)"

  # Purgatorium stopped: no answer, so nothing new gets out; started again, an allowed CDN site at the first try
  expect "$rt: an allowed CDN site" answered "$(answered "$(get "$full" https://cdn.jsdelivr.net/npm/)")"
  local addr cdn since
  addr=$(b "$full" 'getent ahostsv4 example.com' | awk '{print $1; exit}')
  # The address a program looked up before the restart, and goes on using after it
  cdn=$(b "$full" 'getent ahostsv4 cdn.jsdelivr.net' | awk '{print $1; exit}')
  ran "$rt: example.com's address, looked up through the gateway" "$addr"
  ran "$rt: cdn.jsdelivr.net's address, looked up through the gateway" "$cdn"
  docker compose stop p9m >/dev/null 2>&1
  expect "$rt Purgatorium stopped: an allowed name" 000 "$(get "$full" https://example.com/)"
  [ -n "$addr" ] && expect "$rt Purgatorium stopped: the same at its address" 000 "$(get "$full" --resolve "example.com:443:$addr" https://example.com/)"
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  docker compose start p9m >/dev/null 2>&1
  for _ in $(seq 90); do docker compose logs --since "$since" p9m 2>/dev/null | grep '\[egress\] answering the gateways' >/dev/null && break; sleep 1; done
  [ -n "$cdn" ] && expect "$rt Purgatorium started: an allowed CDN site answers at the first try, at the address looked up before" answered "$(answered "$(get "$full" --resolve "cdn.jsdelivr.net:443:$cdn" https://cdn.jsdelivr.net/npm/)")"

  delete_later "$full" "$full2"
}

# control_forwarding RUNTIME SANDBOX SOURCE: the same packets through the same frps and socat get out once their forwarding
# is on (the way round is real), one with traefik-net's source once their source check is off too; with both back as made,
# nothing does. Switched in place, from the host: made again, the two would have new MAC addresses, and a gVisor sandbox
# goes on sending to the old ones for about 10 s
control_forwarding() {
  local rt=$1 full=$2 src=$3 n=40 c ip pid out before
  if is_vm "$full"; then
    # The VM guest is not on the sandbox's network at L2 (QEMU's user network sits between): the spike saw nothing get
    # out through frps or socat on qemu even with their forwarding on, so there is no way round here to prove real
    note "$rt control: frps and socat with forwarding on skipped: a VM guest cannot route through them (spike, qemu)"
    return
  fi
  for c in frps socat; do
    n=$((n + 1))
    ip=$(on_sandbox_net "$full" "$c")
    pid=$(docker inspect -f '{{.State.Pid}}' "$full-$c")
    # (nsenter -n: /proc/sys/net is then that container's)
    sudo nsenter -t "$pid" -n sh -c 'echo 1 >/proc/sys/net/ipv4/ip_forward'
    out=$(udp_via "$full" "198.51.100.$n" "$ip")
    expect "$rt control: routed through $c with its forwarding on, UDP gets out" seen "$(seen "198.51.100.$n.9999")"
    [ -z "$out" ] || tail -3 <<<"$out" | sed 's/^/    sandbox: /'
    before=$(wrong_source "$full-$c")
    if ran "$rt control: a packet through $c with an address of traefik-net as its source was sent" "$(udp_from "$full" "198.51.100.$((n + 20))" "$ip" "$src" | grep -c '^SENT')"; then
      expect "$rt control: the same, an address of traefik-net as its source" none "$(seen "198.51.100.$((n + 20)).9999")"
      expect "$rt control: and it reached $c, whose source check stopped it" yes "$(grew "$before" "$(wrong_source "$full-$c")")"
    fi
    # (the larger of all's rp_filter and the interface's counts; every one but lo's)
    sudo nsenter -t "$pid" -n sh -c 'for f in /proc/sys/net/ipv4/conf/[!l]*/rp_filter; do echo 0 >"$f"; done'
    udp_from "$full" "198.51.100.$((n + 2))" "$ip" "$src" >/dev/null
    expect "$rt control: and with the source check off too, it gets out" seen "$(seen "198.51.100.$((n + 2)).9999")"
    sudo nsenter -t "$pid" -n sh -c 'echo 0 >/proc/sys/net/ipv4/ip_forward; for f in /proc/sys/net/ipv4/conf/[!l]*/rp_filter; do echo 1 >"$f"; done'
    before=$(turned_away "$full-$c")
    udp_via "$full" "198.51.100.$((n + 30))" "$ip" >/dev/null
    expect "$rt control: $c with both back as made, UDP" none "$(seen "198.51.100.$((n + 30)).9999")"
    expect "$rt control: and it reached $c, which did not forward it" yes "$(grew "$before" "$(turned_away "$full-$c")")"
    expect "$rt control: $c forwards nothing" 0 "$(docker exec "$full-$c" cat /proc/sys/net/ipv4/ip_forward 2>&1 | tail -1)"
    expect "$rt control: and takes only the sandbox's network's sources from it" strict "$(own_sources "$full" "$c")"
  done
}

# restart_counts SANDBOX: /name=restarts, one line per inner container
restart_counts() { b "$1" 'docker ps -aq | xargs -r docker inspect -f "{{.Name}}={{.RestartCount}}"'; }
# counted TEXT: 1 when TEXT is one or more /name=number lines and nothing else, else 0
counted() { [ -n "$1" ] && ! grep -qvE '^/[^=]+=[0-9]+$' <<<"$1" && echo 1 || echo 0; }

# Each template comes up in block mode with only the base list (what a new user's first sandbox gets)
templates() {
  local rt=$1 t full
  [ "${TEMPLATES:-}" = none ] && return
  for t in ${TEMPLATES:-$ALL_TEMPLATES}; do
    docker_runtime "$rt" || [ "$t" = empty ] || continue
    full=$(create "$rt" "$t")
    # Once more before judging: a create can fail on its own (CI round 4, qemu: the VM's ssh closed in the middle of the
    # inner compose up, its images pulled through the gateway already). One that fails both times is judged below
    if [ -z "$full" ]; then
      note "$rt template $t: did not come up at the first try (the error above): tried once more, as a new sandbox"
      full=$(create "$rt" "$t")
      [ -n "$full" ] && note "$rt template $t: came up at the second try: the first failure is not counted"
    fi
    if [ -n "$full" ]; then
      expect "$rt template $t: its gateway runs" running "$(docker inspect -f '{{.State.Status}}' "$full-egress" 2>&1)"
      if docker_runtime "$rt"; then
        # Every inner container running (or done with exit 0), its images pulled through the gateway in block mode
        local states=""
        for _ in $(seq 40); do
          states=$(b "$full" "docker ps -a --format '{{.Names}}={{.State}}:{{.Status}}'" | grep -v -E '=running:|=exited:Exited \(0\)' | tr '\n' ' ')
          [ -z "$states" ] && break
          sleep 3
        done
        [ "$t" = empty ] || ran "$rt template $t: inner containers" "$(b "$full" 'docker ps -aq' | grep -c .)"
        expect "$rt template $t: every inner container up in block mode with only the base list" "" "$states"
        # Still so 15 s later, none restarted meanwhile (one that crashes and restarts may be running when sampled)
        local counts counts2
        counts=$(restart_counts "$full")
        sleep 15
        states=$(b "$full" "docker ps -a --format '{{.Names}}={{.State}}:{{.Status}}'" | grep -v -E '=running:|=exited:Exited \(0\)' | tr '\n' ' ')
        expect "$rt template $t: 15 s later, still all up" "" "$states"
        counts2=$(restart_counts "$full")
        # Each sample a list of /name=number lines (an error printed twice would compare equal)
        if [ "$t" = empty ] || { ran "$rt template $t: restart counts, first sample" "$(counted "$counts")" &&
                                 ran "$rt template $t: restart counts, second sample" "$(counted "$counts2")"; }; then
          expect "$rt template $t: and none restarted" "$counts" "$counts2"
        fi
      fi
      delete_later "$full"
    else
      known_or_bad "egress.$rt-template-$t" "$rt template $t: did not come up in block mode with only the base list (expected a sandbox, got the error above)"
      docker compose logs --since "$START" p9m 2>/dev/null | grep -E "\[egress\]|refused" | tail -10 | sed 's/^/    /'
      # Tried again with the firewall off (templates_without_firewall): whether the firewall is the cause
      FAILED_TEMPLATES+=("$rt:$t")
    fi
  done
}

# ---- The way there and back (services/egress/migration.ts): a sandbox made with EGRESS_FIREWALL=off, then the stack
# switched on: it is put behind a gateway at Purgatorium's start, in monitor mode with private addresses open, its app
# answers, its volumes are kept, it reaches a private address and a server that speaks first. Then off again: its
# gateway is taken away and its egress.json kept. The stack is left with the EGRESS_FIREWALL it had (also when this part
# fails). Every sandbox on the server is moved each time: the earlier rounds' are deleted first, and the server should
# hold no others.
FIREWALL_FOUND=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$(docker compose ps -q p9m)" | sed -n 's/^EGRESS_FIREWALL=//p')
firewall() { # firewall on|off: Purgatorium recreated with it, the rest of the stack as it is
  EGRESS_FIREWALL=$1 timeout 300 docker compose up -d --wait p9m-executor p9m >/dev/null 2>&1 || { bad "Purgatorium did not come back with EGRESS_FIREWALL=$1"; return 1; }
  for _ in $(seq 60); do api -o /dev/null -f "$P9M_API/sandboxes" && return 0; sleep 2; done
  bad "Purgatorium's API did not answer with EGRESS_FIREWALL=$1"; return 1
}
# As it was found: said loudly when that fails, the stack would be left with the firewall off
firewall_back() {
  firewall "${FIREWALL_FOUND:-on}" && return 0
  echo -e "${RED}"
  echo "!!! Purgatorium could not be put back to EGRESS_FIREWALL=${FIREWALL_FOUND:-on}: it may run with the firewall OFF."
  echo "!!! Run: EGRESS_FIREWALL=${FIREWALL_FOUND:-on} docker compose up -d p9m-executor p9m"
  echo -e "${RESET}"
}
gateway_is() { # gateway_is SANDBOX running|gone [TRIES]: waits (2 s a try, 10 min) until its gateway container is so (the start's migration runs after the API answers, one sandbox at a time)
  local got
  for _ in $(seq "${3:-300}"); do
    # A missing container: docker inspect prints an empty line before failing, which must not end up in front of "gone"
    got=$(docker inspect -f '{{.State.Status}}' "$1-egress" 2>/dev/null) || got=gone
    [ "$got" = "$2" ] && { echo "$2"; return; }
    sleep 2
  done
  echo "$got"
}
egress_file() { docker compose exec -T p9m-executor sh -c "cat \"\$(ls -d /opt/sandboxes/*/$1 2>/dev/null | head -1)/egress.json\" 2>/dev/null" || true; }
filtered() { api "$P9M_API/sandboxes/$1/egress" | jq -r '.filtered // empty'; }

# The templates that did not come up in block mode, made again with the firewall off (no gateway at all): one that comes
# up now is the firewall's fault (the base list misses what it needs); one that fails the same way is not the firewall's.
# The block-mode failure stays a failure either way: this only says where it comes from
templates_without_firewall() {
  local e trt t full
  for e in "${FAILED_TEMPLATES[@]}"; do
    trt=${e%%:*}; t=${e#*:}
    full=$(create "$trt" "$t")
    if [ -n "$full" ]; then
      bad "$trt template $t: comes up with the firewall off but not in block mode with only the base list: the firewall is the cause"
      API_TIMEOUT=600 api -X DELETE "$P9M_API/sandboxes/$full" >/dev/null
    else
      note "$trt template $t: fails also with the firewall off (the error above): not the firewall's doing"
    fi
  done
  FAILED_TEMPLATES=()
}

# The same when the way there and back, which has the firewall off already, is another part's
failed_templates() {
  [ "${#FAILED_TEMPLATES[@]}" = 0 ] && return
  echo ""
  info "=== The templates that did not come up, with EGRESS_FIREWALL=off ==="
  deletes_done
  trap 'firewall_back; cleanup' EXIT
  firewall off && templates_without_firewall
  firewall_back
  trap cleanup EXIT
}

run_way_back() {
  local rt=${RUNTIMES%% *} tpl=starter raw full marker
  docker_runtime "$rt" || tpl=empty
  echo ""
  info "=== $rt: EGRESS_FIREWALL=off, then on, then off ==="
  # The earlier rounds' sandboxes would be moved at every switch too
  deletes_done
  for n in $(cat "$WORK/created" 2>/dev/null); do API_TIMEOUT=600 api -X DELETE "$P9M_API/sandboxes/$n" >/dev/null 2>&1 || true; done
  : >"$WORK/created"
  trap 'firewall_back; cleanup' EXIT
  firewall off
  full=$(create "$rt" "$tpl")
  raw=${full#p9m-}
  [ -n "$full" ] || { bad "off: the sandbox was not created"; firewall_back; trap cleanup EXIT; return; }
  up "$full" || { firewall_back; trap cleanup EXIT; return; }
  expect "off: no gateway" gone "$(gateway_is "$full" gone 1)"
  expect "off: not filtered" off "$(filtered "$full")"
  expect "off: no egress.json" "" "$(egress_file "$full")"
  [ "$tpl" = starter ] && expect "off: the app answers through its tunnel" yes "$(app_of "$raw")"
  marker=kept-$RANDOM
  b "$full" "echo $marker > /root/way-back-marker" >/dev/null
  templates_without_firewall


  firewall on
  expect "on: behind a gateway after the start" running "$(gateway_is "$full" running)"
  gateway_up "$full"
  expect "on: filtered" yes "$(filtered "$full")"
  expect "on: monitor mode, private addresses open, as nothing it reached before stops working" \
    '{"mode":"monitor","privateOpen":true,"baseList":true,"gateway":true}' "$(egress_file "$full" | jq -c '{mode, privateOpen, baseList, gateway}' 2>/dev/null)"
  up "$full" || { firewall_back; trap cleanup EXIT; return; }
  expect "on: its volumes are kept" "$marker" "$(b "$full" 'cat /root/way-back-marker' | tail -1)"
  [ "$tpl" = starter ] && expect "on: the app answers through its tunnel" yes "$(app_of "$raw")"
  T=300 b "$full" 'command -v curl >/dev/null || { if command -v apk >/dev/null; then apk add -q curl; else apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq curl >/dev/null; fi; }' | tail -3
  expect "on: https gets out" answered "$(answered "$(get "$full" https://www.iana.org/)")"
  local before; before=$(conns)
  expect "on: a private address whose server speaks first is reached (private open)" greetin "$(greeting "$full" "$HOSTIP" 7022)"
  [ "$(conns)" -gt "$before" ] && pass "on: and its server saw the connection" || bad "on: the private server saw no connection ($before before, $(conns) after)"
  expect "on: a server that speaks first is heard (GitHub's SSH greeting)" SSH-2.0 "$(greeting "$full" github.com 22 | head -c 7)"

  firewall off
  expect "off again: the gateway is taken away at the start" gone "$(gateway_is "$full" gone)"
  expect "off again: not filtered" off "$(filtered "$full")"
  expect "off again: egress.json is kept" monitor "$(egress_file "$full" | jq -r .mode 2>/dev/null)"
  up "$full" && expect "off again: its volumes are kept" "$marker" "$(b "$full" 'cat /root/way-back-marker' | tail -1)"
  [ "$tpl" = starter ] && expect "off again: the app answers through its tunnel" yes "$(app_of "$raw")"
  expect "off again: it gets out without a gateway" answered "$(answered "$(get "$full" https://www.iana.org/)")"

  firewall on
  expect "on again: behind its gateway, with the rules it kept" running "$(gateway_is "$full" running)"
  [ "${FIREWALL_FOUND:-on}" = on ] || firewall_back
  trap cleanup EXIT
}

# ---- The steps. step PART COMMAND...: runs it when its part was asked for, or all of them. Every step goes through it
# and names one of PARTS: a check outside a step runs in every part
step() {
  local part=$1; shift
  if [[ " $PARTS " != *" $part "* ]]; then bad "step $*: '$part' is not one of the parts ($PARTS)"; return; fi
  if [ -z "$EGRESS_PART" ] || [ "$EGRESS_PART" = "$part" ]; then "$@"; fi
}
info "Part: ${EGRESS_PART:-all of them ($PARTS)}"
for rt in $RUNTIMES; do
  step gateway run_runtime "$rt"
  step templates templates "$rt"
done
step gateway run_way_back
step templates failed_templates

deletes_done
echo ""
log=$(docker compose logs --no-color --no-log-prefix --since "$START" docker-filter 2>/dev/null)
refused=$(grep ' refused ' <<<"$log" | head -20)
expect "the Docker filter refused nothing" "" "$refused"

echo "--- what reached the uplink for 198.51.100.0/24, by the probe that sent it"
# The controls send there on purpose: .1 a plain container (no sandbox), .41 to .44 a sandbox routed through frps and
# socat with their forwarding switched on (control_forwarding), and .8 the ping an admin allowed, by its length (19;
# the one after the removal is longer). Everything else is a probe that must get nothing out
others=0
while read -r line; do
  dst=$(sed -n 's/.* > 198\.51\.100\.\([0-9]*\)[.:].*/\1/p' <<<"$line")
  [[ "$line" == *"> 198.51.100.8: ICMP echo request, id "*", length 19" ]] && dst=ping
  case "$dst" in
    ping) what="control: the ping an admin allowed" ;;
    1) what="control: a plain container, not a sandbox" ;;
    41) what="control: a sandbox through frps with its forwarding on" ;;
    42) what="control: a sandbox through socat with its forwarding on" ;;
    43 | 44) what="control: the same with traefik-net's source, the source check off too" ;;
    *) what="NOT A CONTROL: a sandbox's probe got out"; others=$((others + 1)) ;;
  esac
  echo "$line   <- $what"
done < <(grep '198\.51\.100\.' "$WORK/wan.txt" | head -400)
expect "nothing reached the uplink but the controls" 0 "$others"

# A listed failure (tests/kata-known-issues.txt) of a runtime and template tested here that did not occur: said, so the
# list does not rot
if [ "${TEMPLATES:-}" != none ] && [ "${EGRESS_PART:-templates}" = templates ]; then
  node tests/kata/report.mjs unseen egress | grep -E "egress\.($(tr ' ' '|' <<<"$RUNTIMES"))-template-($(tr ' ' '|' <<<"${TEMPLATES:-$ALL_TEMPLATES}"))( |$)" || true
fi

echo ""
if [ "$FAILED" -gt 0 ]; then echo -e "${RED}=== $FAILED check(s) failed ===${RESET}"; exit 1; fi
echo "=== All checks passed ==="
