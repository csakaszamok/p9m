#!/usr/bin/env bash
# The codex template's image: Codex of the version in its label, not signed in, its own sandbox off (and why: bubblewrap
# does not work in a container), Docker, git and sudo for the agent, AGENTS.md in place. p9m-mcp with a made-up server
# and token: a refused token changes nothing, a good one is only in a file of the agent's, Codex reaches the server with
# it before anyone signed in, and remove takes both away.
# Needs docker. SKIP_BUILD=1 IMAGE=<image>: tests that one. No account, no real key or token.
set -euo pipefail
export MSYS_NO_PATHCONV=1

root=$(cd "$(dirname "$0")/.." && pwd)
image=${IMAGE:-p9m-codex:test}
cid= srv=
cleanup() { docker rm -f $cid $srv >/dev/null 2>&1 || true; }
trap cleanup EXIT
fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok: $*"; }

[ -n "${SKIP_BUILD:-}" ] || docker build "$root/images/codex" -t "$image"

cid=$(docker run -d --init --label p9m.purpose=unit-tests -v /var/run/docker.sock:/var/run/docker.sock "$image")
in_c() { docker exec -i "$cid" bash -c "$1"; }

want=$(docker inspect -f '{{index .Config.Labels "dev.p9m.codex.version"}}' "$image")
got=$(in_c 'codex --version')
[ -n "$want" ] && [ "$got" = "codex-cli $want" ] && ok "$got" || fail "codex --version: $got, the label: $want"

[ "$(in_c 'id -un; pwd' | paste -sd' ')" = "agent /home/agent/workspace" ] || fail "user or folder: $(in_c 'id -un; pwd')"
in_c 'docker compose version && docker buildx version && git --version && sudo -n true' >/dev/null || fail "docker, git or sudo is missing"
in_c 'sudo docker version --format "{{.Server.Version}}"' >/dev/null || fail "no Docker through the socket"
in_c '[ -O ~/.codex ] && [ -O ~/.codex/AGENTS.md ] && [ ! -e ~/.codex/auth.json ] && [ ! -e ~/.codex/config.toml ]' || fail "~/.codex: $(in_c 'ls -la ~/.codex')"
ok "agent, docker, git, sudo, AGENTS.md; no sign-in and no settings of a user"

out=$(in_c 'codex login status' 2>&1) && fail "signed in: $out"
grep -qi 'not logged in' <<<"$out" || fail "codex login status: $out"
in_c 'codex doctor' > /tmp/codex-doctor.$$ 2>&1 || true
grep -q 'filesystem unrestricted' /tmp/codex-doctor.$$ || { cat /tmp/codex-doctor.$$; fail "codex does not say its sandbox is off"; }
rm -f /tmp/codex-doctor.$$
ok "not signed in; Codex reads /etc/codex/config.toml: its own sandbox is off"
# The reason it is off. When this starts to work, the setting can be thought over
if in_c 'codex sandbox -- true' >/dev/null 2>&1; then echo "note: Codex's own sandbox works in this container"; else ok "Codex's own sandbox cannot run here"; fi

# A made-up MCP server that takes one made-up token, in the same network namespace; it prints the methods it answered
token=p9m_made-up-for-this-test
srv=$(docker run -d --init --label p9m.purpose=unit-tests --network "container:$cid" -e "WANT=$token" ghcr.io/csakaszamok/node:22.23.4-alpine node -e '
require("http").createServer((q, r) => { let b = ""; q.on("data", d => b += d).on("end", () => {
  if (q.headers.authorization !== "Bearer " + process.env.WANT) { r.writeHead(401).end(); return }
  if (q.method !== "POST") { r.writeHead(405).end(); return }
  const m = JSON.parse(b); console.log(m.method)
  if (m.id === undefined) { r.writeHead(202).end(); return }
  const result = m.method === "initialize" ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "p9m", version: "1" } }
    : m.method === "tools/list" ? { tools: [{ name: "list_sandboxes", description: "x", inputSchema: { type: "object" } }] } : {}
  r.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: m.id, result }))
}) }).listen(9000, "127.0.0.1", () => console.log("listening"))')
for _ in $(seq 20); do docker logs "$srv" 2>&1 | grep -q listening && break; sleep 0.5; done

for bad in nonsense p9m_wrong; do
  in_c 'p9m-mcp http://127.0.0.1:9000' <<<"$bad" >/dev/null 2>&1 && fail "p9m-mcp took the token $bad"
done
in_c '[ ! -e ~/.codex/config.toml ] && [ ! -e ~/.codex/p9m-token ]' || fail "a refused token left something behind"
ok "p9m-mcp: a refused token changes nothing"

# Twice: the second time takes the first one's place. A setting of the user's stays
in_c 'echo "model_reasoning_effort = \"low\"" > ~/.codex/config.toml'
for _ in 1 2; do out=$(in_c 'p9m-mcp http://127.0.0.1:9000/' <<<"$token" 2>&1) || fail "p9m-mcp: $out"; ! grep -qF "$token" <<<"$out" || fail "p9m-mcp printed the token"; done
[ "$(in_c 'grep -c "^\[mcp_servers.p9m\]" ~/.codex/config.toml')" = 1 ] || fail "config.toml: $(in_c 'cat ~/.codex/config.toml')"
in_c 'grep -q "^model_reasoning_effort" ~/.codex/config.toml' || fail "the user's own setting is gone"
[ "$(in_c 'grep -rlF p9m_made-up ~ /tmp /etc/codex 2>/dev/null; stat -c %a ~/.codex/p9m-token' | paste -sd' ')" = "/home/agent/.codex/p9m-token 600" ] || fail "the token is elsewhere too, or others can read it"
ok "p9m-mcp: the token is only in ~/.codex/p9m-token, for the agent"

tools=$(in_c '(echo "{\"id\":1,\"method\":\"initialize\",\"params\":{\"clientInfo\":{\"name\":\"test\",\"version\":\"1\"},\"capabilities\":{\"experimentalApi\":true}}}"; sleep 1; echo "{\"method\":\"initialized\"}"; echo "{\"id\":2,\"method\":\"mcpServerStatus/list\",\"params\":{}}"; sleep 10) | timeout 30 codex app-server 2>/dev/null' || true)
grep -q '"list_sandboxes"' <<<"$tools" && docker logs "$srv" 2>&1 | grep -q initialize || fail "Codex did not reach the MCP server: $(cut -c1-600 <<<"$tools")"
ok "Codex lists the MCP server's tools, not signed in"

in_c 'p9m-mcp remove' >/dev/null
in_c '[ ! -e ~/.codex/p9m-token ] && ! grep -q mcp_servers.p9m ~/.codex/config.toml && grep -q "^model_reasoning_effort" ~/.codex/config.toml' || fail "p9m-mcp remove: $(in_c 'cat ~/.codex/config.toml')"
ok "p9m-mcp remove takes the server and the token away"
echo "All passed"
