#!/usr/bin/env bash
# The gateway image (images/egress) on plain Docker, run with exactly the flags the Docker filter allows it, a small
# node server standing in for Purgatorium. Block mode: Envoy runs as a plain user without capabilities; a connection
# passes only when the stand-in says so, and none while it is down or silent; DNS, egress.p9m and keys.p9m reach the stand-in;
# other UDP is refused at once, and it and ping are noted in the set Purgatorium reads (at most 100 destinations); ping
# passes only to an address in the set ping_ok, never to a private one, out as the gateway, until its timeout, at most
# 1500 bytes, forwarded only by the two devices the gateway turned forwarding on for (the sysctl stays 0); a
# source outside the sandbox's subnet gets no answer to anywhere, one of socat's or frps's no answer at all; the metadata
# address is dropped on the way out
# whatever the stand-in says; nothing on egress-net reaches the gateway's ports. Monitor mode, the stand-in allowing everything: https and a server that
# speaks first work; the gateway's own addresses, egress-net's bridge and other containers on egress-net stay out of
# reach; a careful range waits for the decision, so a refused server never sees the connection.
# Needs docker, openssl, and node with this repository's packages (npm ci).
# SKIP_BUILD=1: the image ($IMAGE, p9m-egress:test) is already there.
set -euo pipefail
# Git Bash on Windows: docker gets paths inside containers as they are written
export MSYS_NO_PATHCONV=1

root=$(cd "$(dirname "$0")/.." && pwd)
image=${IMAGE:-p9m-egress:test}
n=p9m-egress-test-$$
# The sandbox's /28 (.1 the sandbox's gateway, .3 the gateway, the rest Docker's); egress-net in the lower half of
# 10.214.240.0/24 and "the internet" in the upper half, a router between them standing in for the host as OUT_VIA
SB=10.213.240 OUT=10.214.240
VIP=$SB.1 SB_IP=$SB.3 CLIENT=$SB.8
PURG=$OUT.2 ROUTER=$OUT.4 LAN=$OUT.5 OUT_IP=$OUT.10 WEB=$OUT.130 ROUTER_FAR=$OUT.132
# Sources a sandbox's root could write: another address of its own subnet, and two outside every network here (the
# router counts what the gateway sends there; a source inside another Docker network of the host is dropped by the host)
OTHER=$SB.9 SOCAT=$SB.4 FRPS=$SB.5 SPOOF_DNS=198.51.100.200 SPOOF_UDP=198.51.100.201
OUT_VIA=$ROUTER
# Public addresses the router passes on to the web server (only ICMP), as the internet would answer a ping
PING_OK=203.0.113.10 PING_NOT=203.0.113.11 PING_SHORT=203.0.113.12
work=$(mktemp -d)
built=
cleanup() {
  docker rm -f "$n-gw" "$n-purg" "$n-web" "$n-lan" "$n-router" "$n-client" >/dev/null 2>&1 || true
  docker network rm "$n-sb" "$n-out" "$n-far" >/dev/null 2>&1 || true
  docker volume rm "$n-conf" >/dev/null 2>&1 || true
  docker volume rm "$n-sysnet" >/dev/null 2>&1 || true
  docker rmi "$n-standin" >/dev/null 2>&1 || true
  [ -z "$built" ] || docker rmi "$image" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

fail() {
  echo "FAIL: $*" >&2
  for c in gw purg web; do echo "--- $c log" >&2; docker logs "$n-$c" 2>&1 | tail -20 >&2; done
  exit 1
}
ok() { echo "ok: $*"; }

if [ -z "${SKIP_BUILD:-}" ]; then
  (cd "$root/images/egress" && docker build -q -t "$image" . >/dev/null)
  built=1
fi

# One image for the stand-in for Purgatorium, the servers and the probes: node and the repository's gRPC packages
cp "$root/services/egress/proto/authz.proto" "$work/"
(cd "$work" && openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 1 -subj /CN=allowed.test 2>/dev/null)
grpc=$(cd "$root" && node -p "require('./package-lock.json').packages['node_modules/@grpc/grpc-js'].version")
loader=$(cd "$root" && node -p "require('./package-lock.json').packages['node_modules/@grpc/proto-loader'].version")
cat > "$work/Dockerfile" <<EOF
FROM node:22-slim
WORKDIR /s
RUN npm install --no-audit --no-fund --no-save @grpc/grpc-js@$grpc @grpc/proto-loader@$loader >/dev/null
COPY authz.proto standin.js probe.js key.pem cert.pem ./
EOF
cat > "$work/standin.js" <<'EOF'
// standin.js purg: Purgatorium. It refuses what /tmp/deny lists (lines "address:port" or ":port"), never answers while
// /tmp/hang is there, and logs every check; DNS, egress.p9m and keys.p9m (here at the same address) answer with a word.
// standin.js web: a server outside. 7000 and 7001 answer the client's first line, 7022 speaks first, 7443 is https;
// every connection is logged.
const fs = require('fs'), net = require('net'), dgram = require('dgram')
const answer = (port, word) => net.createServer(c => c.once('data', () => c.end(word + '\n'))).listen(port)
if (process.argv[2] === 'web') {
  const seen = p => c => console.log(`conn ${p} from ${c.remoteAddress}`)
  for (const p of [7000, 7001]) answer(p, `hello ${p}`).on('connection', seen(p))
  net.createServer(c => c.end('greeting\n')).on('connection', seen(7022)).listen(7022)
  require('https').createServer({ key: fs.readFileSync('key.pem'), cert: fs.readFileSync('cert.pem') }, (q, r) => r.end('hello https\n'))
    .on('connection', seen(7443)).listen(7443)
} else {
  const grpc = require('@grpc/grpc-js'), loader = require('@grpc/proto-loader')
  const pkg = grpc.loadPackageDefinition(loader.loadSync('/s/authz.proto', { keepCase: true, defaults: true }))
  const read = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean) } catch { return null } }
  const srv = new grpc.Server()
  srv.addService(pkg.envoy.service.auth.v3.Authorization.service, {
    Check: (call, cb) => {
      const a = call.request.attributes, d = a.destination.address.socket_address
      if (read('/tmp/hang')) return console.log(`check ${d.address}:${d.port_value} unanswered`)
      const deny = read('/tmp/deny') || []
      const allow = !deny.includes(`${d.address}:${d.port_value}`) && !deny.includes(`:${d.port_value}`)
      console.log(`check ${d.address}:${d.port_value} sni=${a.tls_session?.sni || ''} ${allow ? 'allow' : 'deny'}`)
      cb(null, { status: { code: allow ? 0 : 7 } })
    },
  })
  srv.bindAsync('0.0.0.0:9001', grpc.ServerCredentials.createInsecure(), e => { if (e) throw e; console.log('up') })
  answer(53, 'dns tcp')
  require('http').createServer((q, r) => r.end((q.headers.host === 'keys.p9m' ? 'keys' : 'inside') + '\n')).listen(9003)
  const u = dgram.createSocket('udp4'); u.on('message', (m, r) => u.send('dns udp\n', r.port, r.address)); u.bind(53)
}
EOF
cat > "$work/probe.js" <<'EOF'
// probe.js tcp|listen|connect|udp|https|http HOST PORT [SECONDS] [FROM]: http asks for the name FROM. The first line that came back, or connected, closed,
// refused, timeout. tcp writes a line first; listen only waits for the server; udp and tcp send from FROM when given.
const [kind, host, port, secs = '5', from] = process.argv.slice(2)
const done = s => { console.log(s); process.exit(0) }
setTimeout(() => done('timeout'), secs * 1000)
const fails = e => done(e.code === 'ECONNREFUSED' ? 'refused' : 'closed')
if (kind === 'udp') {
  const s = require('dgram').createSocket('udp4')
  s.on('message', m => done(String(m).split('\n')[0])).on('error', fails)
  const send = () => s.connect(+port, host, () => s.send('hi\n'))
  from ? s.bind({ address: from }, send) : send()
} else if (kind === 'https') {
  require('https').get({ host, port: +port, servername: 'allowed.test', rejectUnauthorized: false }, r => {
    let got = ''; r.on('data', d => { got += d }).on('end', () => done(got.split('\n')[0]))
  }).on('error', fails)
} else if (kind === 'http') {
  require('http').get({ host, port: +port, headers: { host: from } }, r => {
    let got = ''; r.on('data', d => { got += d }).on('end', () => done(got.split('\n')[0]))
  }).on('error', fails)
} else {
  let got = ''
  const c = require('net').connect({ port: +port, host, localAddress: from }, () => kind === 'connect' ? done('connected') : kind === 'tcp' && c.write('hi\n'))
  c.on('data', d => { got += d; if (got.includes('\n')) done(got.split('\n')[0]) }).on('error', fails).on('close', () => done('closed'))
}
EOF
(cd "$work" && docker build -q -t "$n-standin" . >/dev/null)

docker network create --subnet "$SB.0/28" --gateway "$VIP" --ip-range "$SB.8/29" \
  -o com.docker.network.bridge.inhibit_ipv4=true "$n-sb" >/dev/null
docker network create --subnet "$OUT.0/25" --gateway "$OUT.1" "$n-out" >/dev/null
docker network create --subnet "$OUT.128/25" --gateway "$OUT.129" "$n-far" >/dev/null
docker run -d --name "$n-purg" --network "$n-out" --ip "$PURG" "$n-standin" node standin.js purg >/dev/null
docker run -d --name "$n-lan" --network "$n-out" --ip "$LAN" "$n-standin" node standin.js web >/dev/null
docker run -d --name "$n-web" --network "$n-far" --ip "$WEB" "$n-standin" node standin.js web >/dev/null
# The router: forwards to the far side as itself, and passes its own port 7000 on to the web server, so that a
# connection to OUT_VIA would be heard there
docker create --name "$n-router" --network "$n-out" --ip "$ROUTER" --cap-add NET_ADMIN --sysctl net.ipv4.ip_forward=1 \
  -e RULES="table ip r {
    chain pre { type nat hook prerouting priority dstnat; ip daddr $ROUTER tcp dport 7000 dnat to $WEB:7000; ip daddr { $PING_OK, $PING_NOT, $PING_SHORT } meta l4proto icmp dnat to $WEB; }
    chain post { type nat hook postrouting priority srcnat; ip daddr $OUT.128/25 masquerade; }
    chain counted { type filter hook forward priority filter; ip daddr $SPOOF_DNS counter; ip daddr $SPOOF_UDP counter; ip saddr $OUT_IP icmp type echo-request counter; ip saddr != $OUT_IP icmp type echo-request counter; }
  }" --entrypoint sh "$image" -c 'echo "$RULES" | nft -f - && exec sleep infinity' >/dev/null
docker network connect --ip "$ROUTER_FAR" "$n-far" "$n-router"
docker start "$n-router" >/dev/null

# Envoy's file as Purgatorium writes it, into a volume: no host path, so it works on Docker Desktop too
config() {
  (cd "$root" && node --no-warnings --experimental-strip-types -e \
    "import('./services/egress/envoyConfig.ts').then(m => process.stdout.write(m.envoyConfig($1, '$PURG', '$PURG')))") \
    | docker run --rm -i -v "$n-conf:/c" "$n-standin" sh -c 'cat > /c/envoy.yaml && chmod 644 /c/envoy.yaml'
}
config "{ mode: 'block', privateOpen: false, careful: [] }"

# The flags the Docker filter allows the gateway (Task 3), nothing more; both networks there before it starts
docker create --name "$n-gw" --network "$n-sb" --ip "$SB_IP" \
  --cap-drop ALL --cap-add NET_ADMIN --cap-add SETUID --cap-add SETGID --read-only --security-opt no-new-privileges \
  --sysctl net.ipv4.ip_forward=0 --sysctl net.ipv6.conf.all.disable_ipv6=1 \
  -e SB_IP="$SB_IP" -e VIP="$VIP" -e OUT_IP="$OUT_IP" -e OUT_VIA="$OUT_VIA" -v "$n-conf:/etc/p9m:ro" "$image" >/dev/null
docker network connect --ip "$OUT_IP" "$n-out" "$n-gw"
docker start "$n-gw" >/dev/null
# The sandbox: its default route is Docker's, to .1
docker run -d --name "$n-client" --network "$n-sb" --ip "$CLIENT" "$n-standin" sleep infinity >/dev/null

probe() { docker exec "$n-client" node probe.js "$@"; }
from_lan() { docker exec "$n-lan" node probe.js "$@"; }
deny() { docker exec "$n-purg" sh -c "printf '%s\n' $* > /tmp/deny"; }
# Read whole before grep -q: with pipefail, a writer cut off early fails the line
asked() { grep -q "$1" <<<"$(docker logs "$n-purg" 2>&1)"; }
leaving() { docker exec "$n-gw" nft list chain inet egress leaving; }
conns() { docker logs "$n-$1" 2>&1 | grep -c "conn $2 " || true; }
ready() { for _ in $(seq 1 30); do [ "$(probe tcp "$WEB" 7000 2)" = "hello 7000" ] && return; sleep 1; done; fail "the gateway does not pass connections"; }

# Block mode
deny :7001
ready
status=$(docker exec "$n-gw" cat /proc/1/status)
grep -q '^Name:\s*envoy' <<<"$status" || fail "PID 1 is not envoy: $(grep ^Name <<<"$status")"
grep -Eq '^Uid:\s+[1-9][0-9]*\s+[1-9][0-9]*\s+[1-9][0-9]*\s+[1-9][0-9]*$' <<<"$status" || fail "envoy runs as $(grep ^Uid <<<"$status")"
grep -Eq '^CapEff:\s+0+$' <<<"$status" || fail "envoy has $(grep ^CapEff <<<"$status")"
ok "Envoy runs as a plain user without capabilities"

[ "$(probe tcp "$WEB" 7000)" = "hello 7000" ] || fail "an allowed connection did not pass"
ok "block: an allowed connection passes"
[ "$(probe tcp "$WEB" 7001)" = closed ] || fail "a refused connection was not closed"
asked "check $WEB:7001 sni= deny" || fail "the stand-in was not asked about port 7001"
ok "block: a refused connection is closed"
[ "$(probe https "$WEB" 7443)" = "hello https" ] || fail "https did not pass"
asked "check $WEB:7443 sni=allowed.test allow" || fail "the TLS name did not reach the stand-in"
ok "block: https passes, its TLS name goes with the question"

[ "$(probe udp 192.0.2.53 53)" = "dns udp" ] || fail "DNS over UDP did not reach the stand-in"
[ "$(probe tcp 192.0.2.53 53)" = "dns tcp" ] || fail "DNS over TCP did not reach the stand-in"
ok "DNS to any address reaches the stand-in"
[ "$(probe http "$VIP" 80 5 egress.p9m)" = inside ] || fail "egress.p9m (port 80 of the sandbox's gateway) did not reach the stand-in"
[ "$(probe http "$SB_IP" 80 5 egress.p9m)" = inside ] || fail "port 80 of the gateway's own address did not reach the stand-in"
[ "$(probe http "$VIP" 80 5 keys.p9m)" = keys ] || fail "keys.p9m (port 80 of the sandbox's gateway) did not reach the stand-in"
[ "$(probe connect "$SB_IP" 15001 3)" = timeout ] || fail "the sandbox reached the gateway's port 15001 directly"
[ "$(probe connect "$VIP" 22 3)" = timeout ] || fail "the sandbox reached port 22 of its gateway"
ok "egress.p9m and keys.p9m reach the stand-in; the gateway's other ports do not answer the sandbox"

# At once: the 2 seconds are the probe's own, in the container (docker exec alone can take over a second)
[ "$(probe udp 192.0.2.1 443 2)" = refused ] || fail "UDP 443 was not refused within 2 s"
ok "UDP 443 is refused at once"

# What the rules drop is noted per destination, read with the one command Purgatorium runs in a gateway
# (services/egress/image.ts DROPPED_READ): address . protocol . UDP port (0 for the rest) → packets
dropped() {
  docker exec "$n-gw" nft -j list set inet egress dropped | node -e '
    let s = ""; process.stdin.on("data", d => s += d).on("end", () => {
      const set = JSON.parse(s).nftables.find(x => x.set).set
      for (const e of set.elem || []) { const x = e.elem || { val: e }; console.log(`${x.val.concat.join(" ")} ${x.counter ? x.counter.packets : "-"}`) }
    })'
}
grep -qx "192.0.2.1 17 443 1" <<<"$(dropped)" || fail "the refused UDP packet is not in the set: $(dropped | head -5)"
docker run --rm --network "container:$n-client" --cap-add NET_RAW ghcr.io/csakaszamok/alpine:3.22 ping -c 2 -W 1 192.0.2.7 >/dev/null 2>&1 \
  && fail "a ping got an answer through the gateway"
grep -qx "192.0.2.7 1 0 2" <<<"$(dropped)" || fail "the 2 pings are not in the set: $(dropped | head -5)"
ok "a refused UDP packet and a ping are noted with their destination and count"

# Ping to the set ping_ok, with the commands Purgatorium runs (services/egress/image.ts pingAdd, pingDelete, PING_FLUSH),
# word for word
ping_ok() { docker exec "$n-gw" nft "$@" inet egress ping_ok; }
pings() { docker run --rm --network "container:$n-client" --cap-add NET_RAW ghcr.io/csakaszamok/alpine:3.22 ping -c "${2:-1}" -W 2 "$1" >/dev/null 2>&1; }
counted() { docker exec "$n-router" nft list chain ip r counted; }
pings "$PING_OK" && fail "a ping to an address not in ping_ok got an answer"
grep -qx "$PING_OK 1 0 1" <<<"$(dropped)" || fail "the ping to $PING_OK is not noted: $(dropped | head -5)"
docker exec "$n-gw" nft add element inet egress ping_ok '{' "$PING_OK" '}'
pings "$PING_OK" 2 || fail "a ping to an address in ping_ok got no answer"
grep -qx "$PING_OK 1 0 1" <<<"$(dropped)" || fail "an allowed ping was noted as dropped: $(dropped | head -5)"
grep -Eq "ip saddr $OUT_IP icmp type echo-request counter packets [1-9]" <<<"$(counted)" || fail "the ping did not leave as the gateway: $(counted)"
grep -Eq "ip saddr != $OUT_IP icmp type echo-request counter packets 0 " <<<"$(counted)" || fail "a ping left the gateway with another source: $(counted)"
ok "ping: an address in ping_ok answers, out as the gateway; before it was there the ping was dropped and noted"
# Forwarding is the input device's (the sysctl ip_forward stays 0): on only for the two devices, after the rules; with
# it off on the sandbox's side, the rules allowing it, nothing is forwarded
gw_dev() { docker exec "$n-gw" sh -c "ip -o -4 addr show | awk -v a='$1/' 'index(\$4, a) == 1 { print \$2; exit }'"; }
SB_DEV=$(gw_dev "$SB_IP"); OUT_DEV=$(gw_dev "$OUT_IP")
fwd=$(docker exec "$n-gw" sh -c 'cd /proc/sys/net/ipv4/conf && for d in *; do echo "$d $(cat $d/forwarding)"; done' | sort | tr '\n' ' ')
want=$(for d in all default lo "$SB_DEV" "$OUT_DEV"; do case $d in "$SB_DEV" | "$OUT_DEV") echo "$d 1" ;; *) echo "$d 0" ;; esac; done | sort | tr '\n' ' ')
[ "$fwd" = "$want" ] || fail "forwarding is not on for exactly $SB_DEV and $OUT_DEV: $fwd"
docker exec "$n-gw" p9m-forward off "$SB_DEV"
pings "$PING_OK" && fail "a ping was forwarded with forwarding off on the sandbox's side"
docker exec "$n-gw" p9m-forward on "$SB_DEV"
pings "$PING_OK" 2 || fail "a ping got no answer with forwarding back on"
ok "ping: forwarding is on only for the sandbox's side and egress-net ($fwd), and without it nothing passes"
# The start's "off" takes every device and only devices: with bonding loaded /sys/class/net also holds the file
# bonding_masters, and a device may have no IPv4 (here: lo, the one real one, beside both)
docker run --rm -v "$n-sysnet:/n" --entrypoint sh "$image" -c 'mkdir -p /n/lo /n/noipv4 && echo 1 > /n/lo/ifindex && echo 1 > /n/noipv4/ifindex && : > /n/bonding_masters' \
  || fail "the stand-in for /sys/class/net could not be made"
out=$(docker run --rm --cap-drop ALL --cap-add NET_ADMIN --sysctl net.ipv4.ip_forward=0 -v "$n-sysnet:/sys/class/net:ro" --entrypoint sh "$image" \
  -c 'p9m-forward off --all && echo off=ok; p9m-forward on --all || echo on-all=refused; p9m-forward on nosuch || echo on-nosuch=refused' 2>/dev/null)
[ "$out" = "$(printf 'off=ok\non-all=refused\non-nosuch=refused')" ] || fail "p9m-forward with bonding_masters and a device without IPv4: $out"
ok "ping: the start's off takes only devices (not bonding_masters) and skips one without IPv4; on names its devices"
# At most 1500 bytes a ping (a larger one is put together from its fragments first), at most 50 a second
docker run --rm --network "container:$n-client" --cap-add NET_RAW ghcr.io/csakaszamok/alpine:3.22 ping -c 1 -W 2 -s 1600 "$PING_OK" >/dev/null 2>&1 \
  && fail "a ping of 1628 bytes got an answer"
grep -Eq 'ip length <= 1500 .*limit rate 50/second burst 100 packets accept' <<<"$(docker exec "$n-gw" nft list chain inet egress early)" \
  || fail "the ping rule has no limit: $(docker exec "$n-gw" nft list chain inet egress early | grep ping_ok)"
ok "ping: one over 1500 bytes is dropped; at most 50 a second"
pings "$PING_NOT" && fail "a ping to another address got an answer"
grep -qx "$PING_NOT 1 0 1" <<<"$(dropped)" || fail "the ping to $PING_NOT is not noted: $(dropped | head -5)"
ok "ping: an address not in ping_ok is still dropped and noted"
docker exec "$n-gw" nft add element inet egress ping_ok '{' "$WEB" '}'
pings "$WEB" && fail "a ping to a private address in ping_ok got an answer"
grep -qx "$WEB 1 0 1" <<<"$(dropped)" || fail "the ping to the private $WEB is not noted: $(dropped | head -5)"
ok "ping: a private address in ping_ok is dropped all the same, and noted"
docker exec "$n-gw" nft add element inet egress ping_ok '{' "$PING_SHORT" timeout 3s '}'
pings "$PING_SHORT" || fail "a ping to an address in ping_ok for 3 s got no answer"
sleep 4
pings "$PING_SHORT" && fail "a ping to an address whose 3 s in ping_ok are over got an answer"
docker exec "$n-gw" nft delete element inet egress ping_ok '{' "$PING_OK" '}'
pings "$PING_OK" && fail "a ping to an address deleted from ping_ok got an answer"
docker exec "$n-gw" nft add element inet egress ping_ok '{' "$PING_OK" '}'
docker exec "$n-gw" nft flush set inet egress ping_ok
pings "$PING_OK" && fail "a ping after ping_ok was flushed got an answer"
ok "ping: an address's timeout ends it; delete and flush end it at once"
# pingReplace: emptied and filled in one command, again and again: the address is there at every look
docker exec "$n-gw" nft add element inet egress ping_ok '{' "$PING_SHORT" '}'
docker exec "$n-gw" nft flush set inet egress ping_ok ';' add element inet egress ping_ok '{' "$PING_OK" '}' || fail "the set's replacement in one command failed"
pings "$PING_OK" 2 || fail "a ping to an address the set's replacement put in got no answer"
pings "$PING_SHORT" && fail "a ping to an address the set's replacement left out got an answer"
missing=$(docker exec "$n-gw" sh -c '( i=0; while [ $i -lt 200 ]; do nft flush set inet egress ping_ok ";" add element inet egress ping_ok { '"$PING_OK"' }; i=$((i+1)); done ) & m=0; i=0
  while [ $i -lt 200 ]; do nft list set inet egress ping_ok | grep -qF '"$PING_OK"' || m=$((m+1)); i=$((i+1)); done; wait; echo $m')
[ "$missing" = 0 ] || fail "the address was missing from the set at $missing of 200 looks while it was replaced"
docker exec "$n-gw" nft flush set inet egress ping_ok
ok "ping: the set replaced in one command; an address in both is never missing"
docker exec "$n-gw" nft add element inet egress ping_ok '{' "$PING_OK" '}'
probe tcp "$PING_OK" 7000 3 >/dev/null
asked "check $PING_OK:7000" || fail "TCP to an address in ping_ok did not go through Envoy"
[ "$(probe udp "$PING_OK" 7000 3)" = refused ] || fail "UDP to an address in ping_ok was not refused"
docker exec "$n-gw" nft flush set inet egress ping_ok
ok "ping only: TCP to an address in ping_ok still goes through Envoy, UDP is still refused"
# Full at 100: nothing new is added, and what comes is still refused
rejected() { docker exec "$n-gw" nft list chain inet egress early | sed -n 's/.*meta l4proto 17 counter packets \([0-9]*\) .*reject.*/\1/p'; }
before=$(rejected)
docker exec "$n-client" node -e '
  const s = require("dgram").createSocket("udp4"); let n = 0
  for (let p = 2000; p < 2120; p++) s.send("x", p, "192.0.2.9", () => { if (++n === 120) setTimeout(() => s.close(), 500) })'
sleep 1
[ "$(dropped | wc -l)" = 100 ] || fail "the set holds $(dropped | wc -l) elements, not 100"
[ $(( $(rejected) - before )) -ge 120 ] || fail "with the set full not every packet was refused: $before, then $(rejected)"
ok "the set stops at 100; what comes after is refused all the same"

# Another source than its own, as root in a sandbox can write it: the client takes the addresses (a helper in its
# network namespace). From its own subnet the gateway answers (the control: the probe can send from such an address);
# from outside it nothing is answered, so nothing the sandbox chose goes to a host it chose
docker run --rm --network "container:$n-client" --cap-add NET_ADMIN --entrypoint sh "$image" -c \
  "for a in $OTHER $SOCAT $FRPS; do ip addr add \$a/32 dev eth0 || exit 1; done; ip addr add $SPOOF_DNS/32 dev eth0 && ip addr add $SPOOF_UDP/32 dev eth0" \
  || fail "the client could not take the addresses to send from"
[ "$(probe udp 192.0.2.53 53 3 "$OTHER")" = "dns udp" ] || fail "a DNS question from another address of the sandbox's subnet was not answered"
[ "$(probe udp 192.0.2.1 443 3 "$OTHER")" = refused ] || fail "UDP 443 from another address of the sandbox's subnet was not refused"
[ "$(probe tcp "$WEB" 7000 3 "$OTHER")" = "hello 7000" ] || fail "an allowed connection from another address of the sandbox's subnet did not pass"
ok "control: from another address of the sandbox's own subnet DNS is answered, other UDP refused and a connection passes"
probe udp 192.0.2.53 53 3 "$SPOOF_DNS" >/dev/null
probe udp 192.0.2.1 443 3 "$SPOOF_UDP" >/dev/null
sleep 1
fwd=$(docker exec "$n-router" nft list chain ip r counted)
grep -Eq "$SPOOF_DNS counter packets 0 " <<<"$fwd" || fail "the answer to a DNS question with a source outside the sandbox's subnet left the gateway: $(grep "$SPOOF_DNS" <<<"$fwd")"
grep -Eq "$SPOOF_UDP counter packets 0 " <<<"$fwd" || fail "the refusal of UDP with a source outside the sandbox's subnet left the gateway: $(grep "$SPOOF_UDP" <<<"$fwd")"
grep -Eq "saddr != $SB.0/28 counter packets [1-9]" <<<"$(docker exec "$n-gw" nft list chain inet egress early)" \
  || fail "the gateway's source rule dropped nothing: the probes from outside the subnet did not reach it"
# As socat or frps, which are in that subnet too and ask the gateway nothing
for from in "$SOCAT" "$FRPS"; do
  r="$(probe udp 192.0.2.53 53 3 "$from") $(probe udp 192.0.2.1 443 3 "$from") $(probe tcp "$WEB" 7000 3 "$from")"
  [ "$r" = "timeout timeout timeout" ] || fail "DNS, other UDP and TCP with the source $from were answered: $r"
done
grep -Eq "saddr \{ $SOCAT, $FRPS \} counter packets [1-9]" <<<"$(docker exec "$n-gw" nft list chain inet egress early)" \
  || fail "the gateway's rule for socat and frps dropped nothing: the probes did not reach it"
docker run --rm --network "container:$n-client" --cap-add NET_ADMIN --entrypoint sh "$image" -c \
  "for a in $OTHER $SOCAT $FRPS; do ip addr del \$a/32 dev eth0; done; ip addr del $SPOOF_DNS/32 dev eth0; ip addr del $SPOOF_UDP/32 dev eth0" || true
ok "a source outside the sandbox's subnet: dropped, nothing answered on the out side"
ok "the source of socat or frps: nothing answered"

r=$(probe tcp 169.254.169.254 80 15)
asked "check 169.254.169.254:80 sni= allow" || fail "the stand-in was not asked about the metadata address"
[ "$r" = closed ] || [ "$r" = timeout ] || fail "the metadata address answered: $r"
grep -Eq '169.254.0.0/16 counter packets [1-9]' <<<"$(leaving)" || fail "the metadata rule dropped nothing"
ok "the metadata address is dropped although the stand-in allows it"

for p in 15001 15053 15080; do
  [ "$(from_lan connect "$OUT_IP" "$p" 3)" = timeout ] || fail "egress-net reached the gateway's TCP port $p"
done
[ "$(from_lan udp "$OUT_IP" 15053 3)" = timeout ] || fail "egress-net reached the gateway's UDP port 15053"
ok "egress-net reaches none of 15001, 15053, 15080"

docker exec "$n-purg" touch /tmp/hang
# Timed inside the client: docker exec itself takes a second or more on Docker Desktop
read -r r ms < <(docker exec "$n-client" sh -c \
  't=$(date +%s%N); r=$(node probe.js tcp '"$WEB"' 7000 10); echo "$r $((($(date +%s%N) - t) / 1000000))"')
docker exec "$n-purg" rm /tmp/hang
asked "check $WEB:7000 unanswered" || fail "the silent stand-in was not asked"
[ "$r" = closed ] || fail "with the stand-in silent the connection got: $r"
[ "$ms" -ge 1800 ] && [ "$ms" -le 3500 ] || fail "with the stand-in silent the refusal came after $ms ms, not about 2 s"
ok "a stand-in that never answers: refused after $ms ms"

# Monitor mode, private open, nothing careful, the stand-in allowing everything. Envoy connects first here and asks
# at the client's first bytes, which it reads only once connected: what the rules drop is never asked about
deny
config "{ mode: 'monitor', privateOpen: true, careful: [] }"
docker restart -t 1 "$n-gw" >/dev/null
ready
[ "$(probe https "$WEB" 7443)" = "hello https" ] || fail "monitor: https did not pass"
ok "monitor: https passes"
[ "$(probe listen "$WEB" 7022)" = greeting ] || fail "monitor: the server that speaks first was not heard"
ok "monitor: a server that speaks first is heard"
# Ping is the same in monitor mode: only to the set (made anew empty by the restart)
pings "$PING_OK" && fail "monitor: a ping to an address not in ping_ok got an answer"
docker exec "$n-gw" nft add element inet egress ping_ok '{' "$PING_OK" '}'
pings "$PING_OK" 2 || fail "monitor: a ping to an address in ping_ok got no answer (the restart's forwarding: $(docker exec "$n-gw" sh -c 'grep . /proc/sys/net/ipv4/conf/*/forwarding' | tr '\n' ' '))"
pings "$PING_NOT" && fail "monitor: a ping to another address got an answer"
docker exec "$n-gw" nft flush set inet egress ping_ok
ok "monitor: ping only to ping_ok, as in block mode; the set is empty after a restart"

r=$(probe tcp "$OUT_IP" 15001 4)
[ "$r" = timeout ] || fail "the gateway's own egress-net address answered the sandbox: $r"
# Not even asked: Envoy would connect to itself
! asked "check $OUT_IP:15001" || fail "the sandbox's connection to the gateway's own egress-net address reached Envoy"
r=$(probe tcp "$OUT_VIA" 7000 4); n7000=$(conns web 7000)
[ "$r" = timeout ] || [ "$r" = closed ] || fail "egress-net's way out (OUT_VIA) answered: $r"
[ "$(conns web 7000)" = "$n7000" ] || fail "a connection to OUT_VIA got through"
grep -Eq "$OUT_VIA counter packets [1-9]" <<<"$(leaving)" || fail "the rule for OUT_VIA dropped nothing"
r=$(probe tcp "$LAN" 7000 4)
[ "$r" = timeout ] || [ "$r" = closed ] || fail "another container on egress-net answered: $r"
[ "$(conns lan 7000)" = 0 ] || fail "another container on egress-net saw the connection"
grep -Eq "$OUT.0/25 ct state new counter packets [1-9]" <<<"$(leaving)" || fail "the rule for egress-net dropped nothing"
ok "monitor, everything allowed: the gateway's own address, OUT_VIA and egress-net stay out of reach"

# Monitor mode, the server's address careful and refused: it waits for the decision, so the server never hears of it
deny "$WEB:7022"
config "{ mode: 'monitor', privateOpen: false, careful: ['$WEB/32'] }"
docker restart -t 1 "$n-gw" >/dev/null
ready
n7022=$(conns web 7022)
[ "$(probe listen "$WEB" 7022 4)" = timeout ] || fail "monitor, careful: the refused server was heard"
[ "$(probe tcp "$WEB" 7022)" = closed ] || fail "monitor, careful: the refused connection was not closed"
[ "$(conns web 7022)" = "$n7022" ] || fail "monitor, careful: the refused server saw the connection"
ok "monitor: a careful address waits for the decision; refused, the server sees nothing"

docker stop -t 1 "$n-purg" >/dev/null
[ "$(probe tcp "$WEB" 7000 10)" = closed ] || fail "with the stand-in stopped a connection was not closed"
ok "the stand-in stopped: refused"

echo "egress image: all checks passed"
