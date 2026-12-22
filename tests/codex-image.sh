#!/usr/bin/env bash
# The codex template's image: Codex of the version in its label, not signed in, its own sandbox off (and why: bubblewrap
# does not work in a container), Docker, git and sudo for the agent, AGENTS.md in place. p9m-mcp with a made-up server
# and tokens: http only on this machine; a refused token, a server that is not there and settings Codex cannot read change
# nothing; a token for all sandboxes needs a typed yes; a good one is only in a file of the agent's, Codex reaches the
# server with it before anyone signed in, and remove takes both away.
# Needs docker. SKIP_BUILD=1 IMAGE=<image>: tests that one. No account, no real key or token.
set -euo pipefail
export MSYS_NO_PATHCONV=1

root=$(cd "$(dirname "$0")/.." && pwd)
image=${IMAGE:-p9m-codex:test}
cid= srv=
# Both run with --rm
cleanup() { docker kill $srv $cid >/dev/null 2>&1 || true; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok: $*"; }

[ -n "${SKIP_BUILD:-}" ] || docker build "$root/images/codex" -t "$image"

# Started as the template does it: the docker group gets the socket's number
cid=$(docker run -d --rm --init --label p9m.purpose=unit-tests -v /var/run/docker.sock:/var/run/docker.sock --entrypoint bash "$image" \
  -c 'g=$(stat -c %g /var/run/docker.sock); [ "$(getent group docker | cut -d: -f3)" = "$g" ] || sudo groupmod -o -g "$g" docker; exec sleep infinity')
in_c() { docker exec -i "$cid" bash -c "$1"; }

want=$(docker inspect -f '{{index .Config.Labels "dev.p9m.codex.version"}}' "$image")
got=$(in_c 'codex --version')
[ -n "$want" ] && [ "$got" = "codex-cli $want" ] && ok "$got" || fail "codex --version: $got, the label: $want"

[ "$(in_c 'id -un; pwd' | paste -sd' ')" = "agent /home/agent/workspace" ] || fail "user or folder: $(in_c 'id -un; pwd')"
in_c 'docker compose version && docker buildx version && git --version && sudo -n true' >/dev/null || fail "docker, git or sudo is missing"
for _ in $(seq 20); do in_c 'docker version' >/dev/null 2>&1 && break; sleep 0.5; done
in_c 'docker version' >/dev/null || fail "no Docker through the socket"
in_c '[ -O ~/.codex ] && [ -O ~/.codex/AGENTS.md ] && [ ! -e ~/.codex/auth.json ] && [ ! -e ~/.codex/config.toml ]' || fail "~/.codex: $(in_c 'ls -la ~/.codex')"
ok "agent, docker, git, sudo, AGENTS.md; no sign-in and no settings of a user"

out=$(in_c 'codex login status' 2>&1) && fail "signed in: $out"
grep -qi 'not logged in' <<<"$out" || fail "codex login status: $out"
in_c 'codex doctor' > /tmp/codex-doctor.$$ 2>&1 || true
grep -q 'filesystem unrestricted' /tmp/codex-doctor.$$ || { cat /tmp/codex-doctor.$$; fail "codex does not say its sandbox is off"; }
rm -f /tmp/codex-doctor.$$
ok "not signed in; Codex reads /etc/codex/config.toml: its own sandbox is off"
# The reason it is off. When this starts to work, the setting can be thought over
if out=$(in_c 'codex sandbox -- true' 2>&1); then echo "note: Codex's own sandbox works in this container"
elif grep -qi 'namespace' <<<"$out"; then ok "Codex's own sandbox cannot run here: no namespaces"
else fail "Codex's own sandbox failed for another reason than namespaces: $out"; fi

# A made-up MCP server that takes one made-up token, in the same network namespace; it prints the methods it answered
token=p9m_made-up-for-this-test
all=p9m_made-up-for-all-sandboxes
# With TLS too, its certificate from a CA made here that nothing else trusts
in_c 'cd /tmp && openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/CN=p9m test CA" -keyout ca.key -out ca.pem &&
  openssl req -newkey rsa:2048 -nodes -subj /CN=localhost -keyout tls.key -out tls.csr &&
  printf "subjectAltName=DNS:localhost\n" > ext && openssl x509 -req -in tls.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 -extfile ext -out tls.pem &&
  cat /etc/ssl/certs/ca-certificates.crt ca.pem > bundle.pem' >/dev/null 2>&1 || fail "no test certificate"
srv=$(docker run -d --rm --init --label p9m.purpose=unit-tests --network "container:$cid" -e "ONE=$token" -e "ALL=$all" -e "KEY=$(in_c 'cat /tmp/tls.key')" -e "CERT=$(in_c 'cat /tmp/tls.pem')" ghcr.io/csakaszamok/node:22.23.4-alpine node -e '
const serve = (q, r) => { let b = ""; q.on("data", d => b += d).on("end", () => {
  const all = q.headers.authorization === "Bearer " + process.env.ALL
  if (!all && q.headers.authorization !== "Bearer " + process.env.ONE) { r.writeHead(401).end(); return }
  if (q.method !== "POST") { r.writeHead(405).end(); return }
  const m = JSON.parse(b); console.log(m.method)
  if (m.id === undefined) { r.writeHead(202).end(); return }
  const result = m.method === "initialize" ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "p9m", version: "1" } }
    : m.method === "tools/list" ? { tools: ["list_sandboxes", "create_sandbox_folder", ...(all ? ["create_sandbox"] : [])].map(name => ({ name, description: "x", inputSchema: { type: "object" } })) } : {}
  const answer = JSON.stringify({ jsonrpc: "2.0", id: m.id, result })
  // Both forms an MCP server may answer in
  if (all) r.writeHead(200, { "content-type": "text/event-stream" }).end("event: message\ndata: " + answer + "\n\n")
  else r.writeHead(200, { "content-type": "application/json" }).end(answer)
}) }
require("https").createServer({ key: process.env.KEY, cert: process.env.CERT }, serve).listen(9443, "127.0.0.1", () =>
  require("http").createServer(serve).listen(9000, "127.0.0.1", () => console.log("listening")))')
for _ in $(seq 20); do docker logs "$srv" 2>&1 | grep -q listening && break; sleep 0.5; done

for bad in nonsense p9m_wrong; do
  in_c 'p9m-mcp http://127.0.0.1:9000' <<<"$bad" >/dev/null 2>&1 && fail "p9m-mcp took the token $bad"
done
in_c '[ ! -e ~/.codex/config.toml ] && [ ! -e ~/.codex/p9m-token ]' || fail "a refused token left something behind"
ok "p9m-mcp: a refused token changes nothing"

untouched() { in_c '[ ! -e ~/.codex/p9m-token ] && ! grep -qs p9m ~/.codex/config.toml'; }
out=$(in_c 'p9m-mcp http://p9m.example.com' <<<"$token" 2>&1) && fail "p9m-mcp took http:// for another machine"
grep -q 'https://' <<<"$out" || fail "p9m-mcp http://: $out"
out=$(in_c 'p9m-mcp http://127.0.0.1:9001' <<<"$token" 2>&1) && fail "p9m-mcp took a server that is not there"
grep -q 'could not be reached' <<<"$out" && grep -q '^curl: ' <<<"$out" && grep -q SSL_CERT_FILE <<<"$out" || fail "p9m-mcp, no server: $out"
untouched || fail "p9m-mcp left something behind"
ok "p9m-mcp: http only on this machine; a server that is not there is said so"

for no in '' no y; do
  out=$(in_c 'p9m-mcp http://127.0.0.1:9000' <<<"$all"$'\n'"$no" 2>&1) && fail "p9m-mcp took a token for all sandboxes at: '$no'"
  grep -q 'not limited to one sandbox' <<<"$out" && untouched || fail "p9m-mcp, a token for all sandboxes: $out"
done
in_c 'p9m-mcp http://127.0.0.1:9000' <<<"$all"$'\nyes' >/dev/null && in_c 'grep -qx p9m_made-up-for-all-sandboxes ~/.codex/p9m-token' || fail "p9m-mcp, a token for all sandboxes and yes"
in_c 'p9m-mcp remove' >/dev/null && untouched || fail "p9m-mcp remove"
ok "p9m-mcp: a token for all sandboxes only with a typed yes"

in_c 'echo "broken = [" > ~/.codex/config.toml'
out=$(in_c 'p9m-mcp http://127.0.0.1:9000' <<<"$token" 2>&1) && fail "p9m-mcp went on with settings Codex cannot read"
grep -q 'cannot read its settings' <<<"$out" && untouched && [ "$(in_c 'cat ~/.codex/config.toml')" = "broken = [" ] || fail "p9m-mcp, broken settings: $out"
ok "p9m-mcp: settings Codex cannot read are left alone"

# An older entry, written the other ways TOML has. In a table it is replaced; in one line nothing can be added after it:
# then the settings are as they were, the older entry too, and no token is kept
in_c 'printf "[mcp_servers]\np9m = { url = \"http://127.0.0.1:9000/old\" }\n" > ~/.codex/config.toml'
out=$(in_c 'p9m-mcp http://127.0.0.1:9000' <<<"$token" 2>&1) || fail "p9m-mcp over an entry in a table: $out"
in_c '! grep -q /old ~/.codex/config.toml && codex mcp get p9m | grep -q "url: http://127.0.0.1:9000/mcp"' || fail "the older entry was not replaced: $(in_c 'cat ~/.codex/config.toml')"
in_c 'p9m-mcp remove' >/dev/null && in_c '! codex mcp get p9m' >/dev/null 2>&1 || fail "p9m-mcp remove"
was='mcp_servers = { p9m = { url = "http://127.0.0.1:9000/old" } }'
in_c 'cat > ~/.codex/config.toml' <<<"$was"
out=$(in_c 'p9m-mcp http://127.0.0.1:9000' <<<"$token" 2>&1) && fail "p9m-mcp added to servers written in one line"
grep -q 'it is as it was' <<<"$out" && [ "$(in_c 'cat ~/.codex/config.toml')" = "$was" ] && in_c '[ ! -e ~/.codex/p9m-token ] && ! ls ~/.codex/.config.* 2>/dev/null' ||
  fail "p9m-mcp, servers in one line: $out; $(in_c 'ls -A ~/.codex; cat ~/.codex/config.toml')"
in_c 'p9m-mcp remove' >/dev/null && in_c '! codex mcp get p9m' >/dev/null 2>&1 || fail "p9m-mcp remove left an entry written in one line"
# One that p9m-mcp cannot take out: for the whole machine
in_c 'rm ~/.codex/config.toml; sudo cp /etc/codex/config.toml /tmp/etc.toml; printf "[mcp_servers.p9m]\nurl = \"http://127.0.0.1:9000/old\"\n" | sudo tee -a /etc/codex/config.toml' >/dev/null
out=$(in_c 'p9m-mcp http://127.0.0.1:9000' <<<"$token" 2>&1) && fail "p9m-mcp went on beside an entry of the whole machine"
in_c '[ ! -e ~/.codex/p9m-token ] && [ ! -e ~/.codex/config.toml ]' || fail "p9m-mcp, an entry of the whole machine: $out"
in_c 'sudo cp /tmp/etc.toml /etc/codex/config.toml'
ok "p9m-mcp: an older entry is replaced however it is written, or everything is as it was"

# Twice: the second time takes the first one's place. A setting of the user's stays
in_c 'echo "model_reasoning_effort = \"low\"" > ~/.codex/config.toml'
for _ in 1 2; do out=$(in_c 'p9m-mcp http://127.0.0.1:9000/' <<<"$token" 2>&1) || fail "p9m-mcp: $out"; ! grep -q 'not limited' <<<"$out" || fail "a token for one sandbox is taken for one for all"; ! grep -qF "$token" <<<"$out" || fail "p9m-mcp printed the token"; done
[ "$(in_c 'grep -c "^\[mcp_servers.p9m\]" ~/.codex/config.toml')" = 1 ] || fail "config.toml: $(in_c 'cat ~/.codex/config.toml')"
in_c 'grep -q "^model_reasoning_effort" ~/.codex/config.toml' || fail "the user's own setting is gone"
[ "$(in_c 'grep -rlF p9m_made-up ~ /tmp /etc/codex 2>/dev/null; stat -c %a ~/.codex/p9m-token' | paste -sd' ')" = "/home/agent/.codex/p9m-token 600" ] || fail "the token is elsewhere too, or others can read it"
ok "p9m-mcp: the token is only in ~/.codex/p9m-token, for the agent"

asked=$(cat <<'EOS'
(echo "{\"id\":1,\"method\":\"initialize\",\"params\":{\"clientInfo\":{\"name\":\"test\",\"version\":\"1\"},\"capabilities\":{\"experimentalApi\":true}}}"; sleep 1; echo "{\"method\":\"initialized\"}"; echo "{\"id\":2,\"method\":\"mcpServerStatus/list\",\"params\":{}}"; sleep 10) | timeout 30 codex app-server 2>/dev/null
EOS
)
tools=$(in_c "$asked" || true)
grep -q '"list_sandboxes"' <<<"$tools" && docker logs "$srv" 2>&1 | grep -q initialize || fail "Codex did not reach the MCP server: $(cut -c1-600 <<<"$tools")"
ok "Codex lists the MCP server's tools, not signed in"

# A CA of one's own: only with SSL_CERT_FILE, for p9m-mcp and for Codex's MCP connection
out=$(in_c 'p9m-mcp https://localhost:9443' <<<"$token" 2>&1) && fail "p9m-mcp trusted an unknown CA"
grep -q SSL_CERT_FILE <<<"$out" || fail "p9m-mcp, an unknown CA: $out"
out=$(in_c 'SSL_CERT_FILE=/tmp/bundle.pem p9m-mcp https://localhost:9443' <<<"$token" 2>&1) || fail "p9m-mcp with SSL_CERT_FILE: $out"
! grep -q '"list_sandboxes"' <<<"$(in_c "$asked" || true)" || fail "Codex trusted an unknown CA"
grep -q '"list_sandboxes"' <<<"$(in_c "export SSL_CERT_FILE=/tmp/bundle.pem; $asked" || true)" || fail "Codex did not reach the MCP server with SSL_CERT_FILE"
ok "a CA of one's own: with SSL_CERT_FILE, for p9m-mcp and for Codex"

in_c 'p9m-mcp remove' >/dev/null
in_c '[ ! -e ~/.codex/p9m-token ] && ! grep -q mcp_servers.p9m ~/.codex/config.toml && grep -q "^model_reasoning_effort" ~/.codex/config.toml' || fail "p9m-mcp remove: $(in_c 'cat ~/.codex/config.toml')"
ok "p9m-mcp remove takes the server and the token away"
echo "All passed"
