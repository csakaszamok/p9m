#!/usr/bin/env bash
# The gateway image (images/egress) on plain Docker, run with exactly the flags the Docker filter allows it, a small
# node server standing in for Purgatorium: Envoy runs as a plain user without capabilities; a connection passes only
# when the stand-in says so, and none while it is down; DNS and egress.p9m reach the stand-in; other UDP is refused at
# once; the metadata address is dropped on the way out whatever the stand-in says; nothing on egress-net reaches the
# gateway's ports. Needs docker, and node with this repository's packages (npm ci).
# SKIP_BUILD=1: the image ($IMAGE, p9m-egress:test) is already there.
set -euo pipefail
# Git Bash on Windows: docker gets paths inside containers as they are written
export MSYS_NO_PATHCONV=1

root=$(cd "$(dirname "$0")/.." && pwd)
image=${IMAGE:-p9m-egress:test}
n=p9m-egress-test-$$
# The sandbox's /28 (.1 the sandbox's gateway, .3 the gateway, the rest Docker's) and egress-net
SB=10.213.240 OUT=10.214.240
VIP=$SB.1 SB_IP=$SB.3 CLIENT=$SB.8 OUT_VIA=$OUT.1 PURG=$OUT.2 WEB=$OUT.3 OUT_IP=$OUT.10
work=$(mktemp -d)
built=
cleanup() {
  docker rm -f "$n-gw" "$n-purg" "$n-web" "$n-client" >/dev/null 2>&1 || true
  docker network rm "$n-sb" "$n-out" >/dev/null 2>&1 || true
  docker volume rm "$n-conf" >/dev/null 2>&1 || true
  docker rmi "$n-standin" >/dev/null 2>&1 || true
  [ -z "$built" ] || docker rmi "$image" >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; echo "--- gateway log" >&2; docker logs "$n-gw" 2>&1 | tail -30 >&2; echo "--- stand-in log" >&2; docker logs "$n-purg" 2>&1 | tail -30 >&2; exit 1; }
ok() { echo "ok: $*"; }

if [ -z "${SKIP_BUILD:-}" ]; then
  (cd "$root/images/egress" && docker build -q -t "$image" . >/dev/null)
  built=1
fi

# The stand-in for Purgatorium (authz refuses port 7001 and logs each check; DNS and egress.p9m answer with a word), a
# server outside, and the probes: one image, node and the repository's gRPC packages
cp "$root/services/egress/proto/authz.proto" "$work/"
grpc=$(cd "$root" && node -p "require('./package-lock.json').packages['node_modules/@grpc/grpc-js'].version")
loader=$(cd "$root" && node -p "require('./package-lock.json').packages['node_modules/@grpc/proto-loader'].version")
cat > "$work/Dockerfile" <<EOF
FROM node:22-slim
WORKDIR /s
RUN npm install --no-audit --no-fund --no-save @grpc/grpc-js@$grpc @grpc/proto-loader@$loader >/dev/null
COPY authz.proto standin.js probe.js ./
EOF
cat > "$work/standin.js" <<'EOF'
const net = require('net'), dgram = require('dgram')
const answer = (port, word) => net.createServer(c => c.once('data', () => c.end(word + '\n'))).listen(port)
if (process.argv[2] === 'web') {
  for (const p of [7000, 7001, 7443]) answer(p, `hello ${p}`)
} else {
  const grpc = require('@grpc/grpc-js'), loader = require('@grpc/proto-loader')
  const pkg = grpc.loadPackageDefinition(loader.loadSync('/s/authz.proto', { keepCase: true, defaults: true }))
  const srv = new grpc.Server()
  srv.addService(pkg.envoy.service.auth.v3.Authorization.service, {
    Check: (call, cb) => {
      const a = call.request.attributes, d = a.destination.address.socket_address
      const allow = d.port_value !== 7001
      console.log(`check ${d.address}:${d.port_value} sni=${a.tls_session?.sni || ''} ${allow ? 'allow' : 'deny'}`)
      cb(null, { status: { code: allow ? 0 : 7 } })
    },
  })
  srv.bindAsync('0.0.0.0:9001', grpc.ServerCredentials.createInsecure(), e => { if (e) throw e; console.log('up') })
  answer(53, 'dns tcp'); answer(9003, 'inside')
  const u = dgram.createSocket('udp4'); u.on('message', (m, r) => u.send('dns udp\n', r.port, r.address)); u.bind(53)
}
EOF
cat > "$work/probe.js" <<'EOF'
// probe.js tcp|tls|connect|udp HOST PORT [SECONDS]: the first line that came back, or connected, closed, refused, timeout
const [kind, host, port, secs = '5'] = process.argv.slice(2)
const done = s => { console.log(s); process.exit(0) }
setTimeout(() => done('timeout'), secs * 1000)
const fails = e => done(e.code === 'ECONNREFUSED' ? 'refused' : 'closed')
if (kind === 'udp') {
  const s = require('dgram').createSocket('udp4')
  s.on('message', m => done(String(m).split('\n')[0])).on('error', fails)
  s.connect(+port, host, () => s.send('hi\n'))
} else if (kind === 'tls') {
  require('tls').connect({ host, port: +port, servername: 'allowed.test' }).on('error', fails).on('close', () => done('closed'))
} else {
  let got = ''
  const c = require('net').connect(+port, host, () => kind === 'connect' ? done('connected') : c.write('hi\n'))
  c.on('data', d => { got += d; if (got.includes('\n')) done(got.split('\n')[0]) }).on('error', fails).on('close', () => done('closed'))
}
EOF
(cd "$work" && docker build -q -t "$n-standin" . >/dev/null)

docker network create --subnet "$SB.0/28" --gateway "$VIP" --ip-range "$SB.8/29" \
  -o com.docker.network.bridge.inhibit_ipv4=true "$n-sb" >/dev/null
docker network create --subnet "$OUT.0/24" --gateway "$OUT_VIA" "$n-out" >/dev/null
docker run -d --name "$n-purg" --network "$n-out" --ip "$PURG" "$n-standin" node standin.js purg >/dev/null
docker run -d --name "$n-web" --network "$n-out" --ip "$WEB" "$n-standin" node standin.js web >/dev/null

# Envoy's file as Purgatorium writes it (block mode), into a volume: no host path, so it works on Docker Desktop too
(cd "$root" && node --no-warnings --experimental-strip-types -e \
  "import('./services/egress/envoyConfig.ts').then(m => process.stdout.write(m.envoyConfig({ mode: 'block', privateOpen: false, careful: [] }, '$PURG')))") \
  | docker run --rm -i -v "$n-conf:/c" "$n-standin" sh -c 'cat > /c/envoy.yaml && chmod 644 /c/envoy.yaml'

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
outside() { docker exec "$n-web" node probe.js "$@"; }

for _ in $(seq 1 30); do [ "$(probe tcp "$WEB" 7000 2)" = "hello 7000" ] && break; sleep 1; done
[ "$(docker inspect -f '{{.State.Running}}' "$n-gw")" = true ] || fail "the gateway is not running"

status=$(docker exec "$n-gw" cat /proc/1/status)
grep -q '^Name:\s*envoy' <<<"$status" || fail "PID 1 is not envoy: $(grep ^Name <<<"$status")"
grep -Eq '^Uid:\s+[1-9][0-9]*\s+[1-9][0-9]*\s+[1-9][0-9]*\s+[1-9][0-9]*$' <<<"$status" || fail "envoy runs as $(grep ^Uid <<<"$status")"
grep -Eq '^CapEff:\s+0+$' <<<"$status" || fail "envoy has $(grep ^CapEff <<<"$status")"
ok "Envoy runs as a plain user without capabilities"

[ "$(probe tcp "$WEB" 7000)" = "hello 7000" ] || fail "an allowed connection did not pass"
ok "an allowed connection passes"
[ "$(probe tcp "$WEB" 7001)" = closed ] || fail "a refused connection was not closed"
docker logs "$n-purg" 2>&1 | grep -q "check $WEB:7001 sni= deny" || fail "the stand-in was not asked about port 7001"
ok "a refused connection is closed"
probe tls "$WEB" 7443 >/dev/null
docker logs "$n-purg" 2>&1 | grep -q "check $WEB:7443 sni=allowed.test allow" || fail "the TLS name did not reach the stand-in"
ok "the TLS name goes with the question"

[ "$(probe udp 192.0.2.53 53)" = "dns udp" ] || fail "DNS over UDP did not reach the stand-in"
[ "$(probe tcp 192.0.2.53 53)" = "dns tcp" ] || fail "DNS over TCP did not reach the stand-in"
ok "DNS to any address reaches the stand-in"
[ "$(probe tcp "$VIP" 80)" = inside ] || fail "egress.p9m (port 80 of the sandbox's gateway) did not reach the stand-in"
[ "$(probe tcp "$SB_IP" 80)" = inside ] || fail "port 80 of the gateway's own address did not reach the stand-in"
[ "$(probe connect "$SB_IP" 15001 3)" = timeout ] || fail "the sandbox reached the gateway's port 15001 directly"
[ "$(probe connect "$VIP" 22 3)" = timeout ] || fail "the sandbox reached port 22 of its gateway"
ok "egress.p9m reaches the stand-in; the gateway's other ports do not answer the sandbox"

t=$SECONDS
[ "$(probe udp 192.0.2.1 443 3)" = refused ] || fail "UDP 443 was not refused"
[ $((SECONDS - t)) -le 2 ] || fail "UDP 443 was refused only after $((SECONDS - t)) s"
ok "UDP 443 is refused at once"

r=$(probe tcp 169.254.169.254 80 15)
docker logs "$n-purg" 2>&1 | grep -q "check 169.254.169.254:80 sni= allow" || fail "the stand-in was not asked about the metadata address"
[ "$r" = closed ] || [ "$r" = timeout ] || fail "the metadata address answered: $r"
docker exec "$n-gw" nft list chain inet egress leaving | grep -Eq 'counter packets [1-9]' || fail "the metadata rule dropped nothing"
ok "the metadata address is dropped although the stand-in allows it"

for p in 15001 15053 15080; do
  [ "$(outside connect "$OUT_IP" "$p" 3)" = timeout ] || fail "egress-net reached the gateway's TCP port $p"
done
[ "$(outside udp "$OUT_IP" 15053 3)" = timeout ] || fail "egress-net reached the gateway's UDP port 15053"
ok "egress-net reaches none of 15001, 15053, 15080"

docker stop -t 1 "$n-purg" >/dev/null
[ "$(probe tcp "$WEB" 7000 10)" = closed ] || fail "with the stand-in stopped a connection was not closed"
ok "the stand-in stopped: refused"

echo "egress image: all checks passed"
