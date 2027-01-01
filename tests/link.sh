#!/usr/bin/env bash
# Integration test: the link between two Purgatoriums (docs/link.md), on Docker networks of its own and without a
# Purgatorium: Traefik with the entrances of docker-compose.yml and the routes of services/consoleTls.ts on both sides,
# server-link and server-link-to as docker-compose.yml has them, and in the place of a sandbox a web server behind the second.
#   - a sandbox of the main server (Traefik's inner entrance) reaches the other one's, whose TLS comes through unopened;
#   - so does what answers at a -tcp address there (a TLS server in the place of p9m-gateway), Postgres' way too: it asks
#     for TLS in a request of its own, before the server's name;
#   - from outside the main server there is no way to it, and the second one opens no port;
#   - a wrong key, a short one and a main server with another certificate make no link;
#   - strict here: the other server needs a client certificate for the link; strict there: a caller needs that server's;
#   - after a restart of either end the link comes back by itself.
# P9M_IMAGE: the image whose packages write the routes (default: the one docker-compose.yml names); the code is this checkout's.
# Usage: bash tests/link.sh   (needs Docker, openssl and npm ci)
set -euo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")/.."
HERE=$PWD; ! command -v cygpath >/dev/null || HERE=$(cygpath -m "$PWD")

P=p9mlinktest-$$
FAILED=0
pass() { echo "PASS: $1"; }
fail() { echo "FAIL: $1"; FAILED=1; }
compose() { node -e '
  const y = require("js-yaml").load(require("fs").readFileSync("docker-compose.yml", "utf8")).services
  const plain = s => s.replace(/\$\{[A-Z_0-9]+:-([^{}]*)\}/g, "$1")
  console.log(eval(process.argv[1]))' "$1"; }
TRAEFIK=$(compose 'y.traefik.image'); P9M=${P9M_IMAGE:-$(compose 'plain(y.p9m.image)')}
FRPS=$(compose 'plain(y["server-link"].image)'); FRPC=$(compose 'plain(y["server-link-to"].image)')
WHOAMI=ghcr.io/traefik/whoami:latest; TOOLS=ghcr.io/csakaszamok/alpine:3.22
FLAGS=$(compose 'y.traefik.command.filter(c => c.startsWith("--entrypoints.")).join("\n")')
KEY=$(openssl rand -hex 32)
W=$(mktemp -d); ! command -v cygpath >/dev/null || W=$(cygpath -m "$W")   # Git Bash: as openssl and node read it
cleanup() {
  docker ps -aq --filter "label=$P" | xargs -r docker rm -f >/dev/null 2>&1 || true
  docker network ls -q --filter "label=$P" | xargs -r docker network rm >/dev/null 2>&1 || true
  docker volume ls -q --filter "label=$P" | xargs -r docker volume rm >/dev/null 2>&1 || true
  rm -rf "$W"
}
trap cleanup EXIT

# --- certificates: one CA for both servers' addresses, one of each server for its visitors'
ca() { openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=$1" -keyout "$W/$1.key" -out "$W/$1.crt" 2>/dev/null; }
leaf() { # ca name san
  printf 'subjectAltName=%s\n' "$3" > "$W/$2.ext"
  openssl req -newkey rsa:2048 -nodes -subj "/CN=$2" -keyout "$W/$2.key" -out "$W/$2.csr" 2>/dev/null
  openssl x509 -req -in "$W/$2.csr" -CA "$W/$1.crt" -CAkey "$W/$1.key" -set_serial "0x$(openssl rand -hex 8)" -days 2 -extfile "$W/$2.ext" -out "$W/$2.crt" 2>/dev/null
  cat "$W/$2.crt" "$W/$2.key" > "$W/$2.pem"
}
ca web & ca other & ca visitors1 & ca visitors2 & wait
leaf web main 'DNS:*.main.test' & leaf web second 'DNS:*.second.test' &
leaf visitors1 linkcert 'DNS:link' & leaf visitors2 caller 'DNS:caller' & wait

# --- each server's dynamic/, with the routes as this checkout writes them
dynamic() { # dir certificate
  mkdir -p "$W/$1"; cp traefik/inside.yml traefik/errors.yml "$W/$1/"
  cp "$W/$2.crt" "$W/$1/tls.crt"; cp "$W/$2.key" "$W/$1/tls.key"
  printf 'tls:\n  stores:\n    default:\n      defaultCertificate: { certFile: /etc/traefik/dynamic/tls.crt, keyFile: /etc/traefik/dynamic/tls.key }\n' > "$W/$1/tls.yml"
}
dynamic main main; dynamic main-strict main; dynamic second second; dynamic second-strict second
docker run --rm --label "$P" --network none --user 0:0 -v "$HERE/services:/app/services:ro" -v "$W:/w" --entrypoint node_modules/.bin/tsx "$P9M" -e '
  import("./services/consoleTls").then(({ consoleYaml }) => {
    const fs = require("fs"), main = { HOST_DOMAIN: "main.test", LINK_DOMAIN: "second.test" }, second = { HOST_DOMAIN: "second.test" }
    for (const [dir, env, ca, mode] of [["main", main, 1, false], ["main-strict", main, 1, "strict"], ["second", second, 2, false], ["second-strict", second, 2, "strict"]])
      fs.writeFileSync(`/w/${dir}/console.yml`, consoleYaml(fs.readFileSync(`/w/visitors${ca}.crt`, "utf8"), mode, env))
  })'
# In the place of a sandbox
for d in second second-strict; do printf 'http:\n  routers:\n    app: { rule: "Host(`shop-web.second.test`)", entryPoints: [websecure], service: app, tls: {} }\n  services:\n    app: { loadBalancer: { servers: [{ url: "http://app:80" }] } }\n' > "$W/$d/app.yml"; done
mkdir -p "$W/link" "$W/certs"; cp link/* "$W/link/"; cp "$W/web.crt" "$W/other.crt" "$W/linkcert.pem" "$W/caller.pem" "$W/second.pem" "$W/certs/"

# --- networks as the servers have them; `out` is the internet between them
for n in inner1 link1 link2; do docker network create --internal --label "$P" "$P-$n" >/dev/null & done
for n in out inner2; do docker network create --label "$P" "$P-$n" >/dev/null & done; wait
docker volume create --label "$P" "$P-files" >/dev/null
tar -C "$W" -cf - main main-strict second second-strict link certs | docker run -i --name "$P-files" --label "$P" --network none -v "$P-files:/f" "$TOOLS" sh -c 'tar -C /f -xf - && chmod -R a+rX /f'

traefik() { # name dir network...
  local name=$1 dir=$2 first=$3; shift 3
  # On `out` each server's Traefik has its address only: `traefik` is the name inside
  # shellcheck disable=SC2046,SC2086
  docker create --name "$P-$name" --label "$P" --network "$P-$first" --network-alias "$name" --network-alias traefik --mount "type=volume,src=$P-files,dst=/etc/traefik/dynamic,volume-subpath=$dir,readonly" \
    "$TRAEFIK" $FLAGS --providers.file.directory=/etc/traefik/dynamic --log.level=ERROR >/dev/null
  local n; for n in "$@"; do docker network connect --alias "$name" $([ "$n" = out ] && echo "--alias $ALIAS" || echo '--alias traefik') "$P-$n" "$P-$name"; done
  docker start "$P-$name" >/dev/null
}
frps() { # container key network
  docker run -d --name "$P-$1" --label "$P" --user 10008:10008 --read-only --cap-drop ALL --security-opt no-new-privileges:true --network "$3" --network-alias link.p9m.internal \
    --mount "type=volume,src=$P-files,dst=/etc/server-link,volume-subpath=link,readonly" -e "LINK_KEY=$2" --entrypoint sh "$FRPS" /etc/server-link/start.sh frps -c /etc/server-link/frps.toml >/dev/null
}
frpc() { # container key [main server's name, CA, client certificate]
  docker create --name "$P-$1" --label "$P" --user 10009:10009 --read-only --cap-drop ALL --security-opt no-new-privileges:true --network "$P-link2" \
    --mount "type=volume,src=$P-files,dst=/etc/server-link,volume-subpath=link,readonly" --mount "type=volume,src=$P-files,dst=/certs,volume-subpath=certs,readonly" \
    -e "LINK_KEY=$2" -e "LINK_TO=${3:-link.main.test}" -e LINK_TO_PORT=8443 -e "LINK_CA=/certs/${4:-web.crt}" -e "LINK_CERT=${5:-}" \
    --entrypoint sh "$FRPC" /etc/server-link/start.sh frpc -c /etc/server-link/frpc.toml >/dev/null
  docker network connect "$P-out" "$P-$1"; docker start "$P-$1" >/dev/null
}
# As a sandbox's socat: to the main server's traefik:443; from `out` to the entrance the network has. Prints the web
# server's answer, or curl's reason. With TRIES more than one: until it is there
CURL=curlimages/curl:8.11.1
caller() { # network
  docker run -d --name "$P-on-$1" --label "$P" --network "$P-$1" --mount "type=volume,src=$P-files,dst=/certs,volume-subpath=certs,readonly" --entrypoint sleep "$CURL" 3600 >/dev/null
}
TRIES=1
ask() { # network port host [curl options]
  local net=$1 port=$2 host=$3; shift 3
  docker exec "$P-on-$net" sh -c 'tries=$1 name=$2 port=$3; shift 3
    for _ in $(seq "$tries"); do
      out=$(curl -sS -m 5 --cacert /certs/web.crt --connect-to "$name:$port:main:$port" "$@" "https://$name:$port/" 2>&1); case $out in *"X-Forwarded-Host: $name"*) break;; esac
      [ "$tries" = 1 ] || sleep 0.3
    done; echo "$out"' - "$TRIES" "$host" "$port" "$@" || true
}
reached() { grep -q '^X-Forwarded-Host: shop-web.second.test'; }
until_up() { TRIES=${WAIT:-40} ask inner1 443 shop-web.second.test "$@" | reached; }
log_has() { local i; for i in $(seq 20); do docker logs "$P-$1" 2>&1 | grep -qiE "$2" && return 0; sleep 0.4; done; docker logs --tail 5 "$P-$1" 2>&1 | sed 's/^/    /'; return 1; }
# frpc says why, or only that the connection closed: which of the two is chance
refused() { log_has "$1" 'connect to server error' && ! docker logs "$P-$1" 2>&1 | grep -q 'login to server success'; }

# What a Postgres client sends first, before any TLS
PG='const net = require("net"), tls = require("tls"), ASK = Buffer.from([0, 0, 0, 8, 4, 210, 22, 47]);'
docker run -d --name "$P-app" --label "$P" --network "$P-inner2" --network-alias app "$WHOAMI" >/dev/null &
docker run -d --name "$P-gateway" --label "$P" --network "$P-inner2" --network-alias gateway.p9m.internal --mount "type=volume,src=$P-files,dst=/certs,volume-subpath=certs,readonly" --entrypoint node "$P9M" -e "$PG"'
  const pem = require("fs").readFileSync("/certs/second.pem")
  tls.createServer({ cert: pem, key: pem }, s => s.on("error", () => {}).end("tcp-ok\n")).on("tlsClientError", () => {}).listen(4444, "127.0.0.1")
  net.createServer(s => s.on("error", () => {}).once("data", d => {
    s.pause()
    const inner = net.connect(4444, "127.0.0.1").on("error", () => s.destroy())
    if (d.equals(ASK)) s.write("S"); else inner.write(d)
    s.pipe(inner).pipe(s)
  })).listen(4443)' >/dev/null &
ALIAS=link.main.test traefik main main inner1 link1 out & traefik second second inner2 link2 & frps frps "$KEY" "$P-link1" & caller inner1 & caller out & wait

# Those that must not get in, first: nothing else is there to answer for them
frpc wrong "$(openssl rand -hex 32)" & frpc short short & frps nokey '' "$P-link2" & frpc other-ca "$KEY" link.main.test other.crt & frpc other-name "$KEY" main & wait
log_has wrong "token.*(match|doesn)" && pass "a wrong key is refused" || fail "a wrong key"
log_has short 'at least 32' && pass "a short key does not start (the other server)" || fail "a short key, frpc"
log_has nokey 'at least 32' && pass "no key does not start (the main server)" || fail "no key, frps"
refused other-ca && pass "a main server with a certificate of another CA does not get the key" || fail "another CA"
refused other-name && pass "nor one with a certificate for another name" || fail "another name"
docker logs "$P-frps" 2>&1 | grep -q 'new proxy' && fail "one of them made a link" || pass "none of them made a link"
docker rm -f "$P-wrong" "$P-short" "$P-nokey" "$P-other-ca" "$P-other-name" >/dev/null

frpc frpc "$KEY"
until_up && pass "a sandbox of the main server reaches the other one's, with that server's own certificate" \
  || { fail "through the link"; for c in frpc frps main second; do echo "--- $c"; docker logs --tail 15 "$P-$c" 2>&1; done; ask inner1 443 shop-web.second.test; exit 1; }
docker logs "$P-frps" 2>&1 | grep -q 'new proxy' || fail "server-link's log says something else than this test looks for"
ask inner1 443 shop-db-tcp.second.test --http0.9 | grep -q '^tcp-ok' && pass "and its -tcp addresses" || { fail "a -tcp address"; ask inner1 443 shop-db-tcp.second.test --http0.9; docker logs --tail 5 "$P-gateway"; }
docker run --rm --label "$P" --network "$P-inner1" --mount "type=volume,src=$P-files,dst=/certs,volume-subpath=certs,readonly" --entrypoint node "$P9M" -e "$PG"'
  const s = net.connect(443, "main", () => s.write(ASK)).setTimeout(8000, () => s.destroy()).on("error", e => console.log(e.message)).once("data", d => {
    if (String(d) !== "S") return console.log("no S"), s.destroy()
    tls.connect({ socket: s, servername: "shop-db-tcp.second.test", ca: require("fs").readFileSync("/certs/web.crt") }).on("error", e => console.log(e.message)).pipe(process.stdout) })' \
  | grep -q '^tcp-ok' && pass "Postgres' way of asking for TLS too" || fail "Postgres' way of asking for TLS"
ask out 8443 shop-web.second.test -k | reached && fail "from outside the main server too" || pass "not from outside the main server"
[ -z "$(docker port "$P-frpc")$(docker port "$P-frps")" ] && pass "neither end publishes a port" || fail "a published port"
docker restart -t 1 "$P-frps" >/dev/null; until_up && pass "back after a restart of the main server's end" || fail "after a restart of server-link"

# Strict on both: Traefik reads its files again
docker run --rm --label "$P" --network none -v "$P-files:/f" "$TOOLS" sh -c 'for s in main second; do cp /f/$s-strict/console.yml /f/$s/.new && mv /f/$s/.new /f/$s/console.yml; done'
# Each at its own time, and the checks below are about one of them each: wait for both
strict() { local i; for i in $(seq 25); do ask "$@" | grep -qi 'certificate required' && return 0; sleep 0.3; done; return 1; }
strict inner1 443 shop-web.second.test || true; strict out 8443 link.main.test || echo "the main server's Traefik did not turn strict"
ask inner1 443 shop-web.second.test | grep -qi 'certificate required' && pass "strict on the other server: a caller needs a certificate of that server" || fail "strict on the other server"
docker rm -f "$P-frpc" >/dev/null; frpc bare "$KEY"
refused bare && pass "strict on the main server: no link without a client certificate" || fail "strict on the main server"
docker rm -f "$P-bare" >/dev/null; frpc frpc "$KEY" link.main.test web.crt /certs/linkcert.pem
until_up --cert /certs/caller.pem && pass "strict on both: with their certificates the link and the caller get in" || { fail "strict, with certificates"; docker logs --tail 8 "$P-frpc"; }

exit "$FAILED"
