# MCP

The same API is an MCP server at `/mcp` (Streamable HTTP): each endpoint is a tool, such as `list_sandboxes`, `create_sandbox`, `wake_sandbox`, `sleep_sandbox`, `get_sandbox` (with its app links), `set_sleep_settings`, and for the sandbox's files `list_sandbox_files`, `read_sandbox_file`, `write_sandbox_file`, `create_sandbox_folder`, `delete_sandbox_file` and `list_sandbox_volumes` (the apps' volumes, whose paths the other file tools take), and for a VM sandbox (no Docker) `get_ports` and `set_ports`, the ports that get addresses. `get_sandbox_egress` and `request_sandbox_egress` show what a sandbox's outgoing traffic refused and ask for an address (see below). A tool call runs the endpoint with the caller's token, so it can do exactly what that token can do on the REST API; a token limited to one sandbox stays limited to it, and is offered only the tools it may call (no `create_sandbox`, no token or SSH key management). Only tokens are accepted (not a browser session). `create_sandbox` takes no name: the server gives it, and the answer has it. Restoring a backup is not an MCP tool, so nothing over MCP names a sandbox.

For Claude Code, add it by hand (the [p9m plugin](claude-plugin.md) is a deploy skill and does not add it):

```bash
claude mcp add --transport http p9m https://p9m.example.com/mcp --header "Authorization: Bearer p9m_…"
```

Other clients take the same URL and header, e.g. `{"mcpServers": {"p9m": {"type": "http", "url": "https://p9m.example.com/mcp", "headers": {"Authorization": "Bearer p9m_…"}}}}`. Left out: the log stream (it never ends) and the zip export (a file a tool result cannot carry).

A client that can only start a local process (stdio) can use `scripts/mcp-stdio.mjs` from this repository: it needs only Node.js 18+, no packages, and passes each message to the server's `/mcp` with your token:

```json
{"mcpServers": {"p9m": {"command": "node", "args": ["/path/to/p9m/scripts/mcp-stdio.mjs"], "env": {"P9M_URL": "https://p9m.example.com", "P9M_TOKEN": "p9m_…"}}}}
```

A server that [asks for client certificates](web-ui.md#programs) asks an MCP client for one too. Use `scripts/mcp-stdio.mjs` for it, with one more variable: `"P9M_CERT": "/path/to/program.pem"`. In a sandbox an agent with a token for that sandbox needs none.

Under the hood it is JSON-RPC over HTTP: one `POST /mcp` per call, no session to open first, so even `curl` can call a tool (`tools/list`, then `tools/call` with the tool's `name` and `arguments`):

<video controls preload="none" playsinline poster="../media/mcp-rpc-poster.webp" src="../media/mcp-rpc.mp4" aria-label="The MCP server called with curl: tools/list, then create_sandbox, in real time" style="width:100%;max-width:960px;border-radius:8px"></video>

Recorded with 0.26. Since 0.27 the server names the sandbox: leave `name` out, a request with one is refused.

## When an outgoing connection fails

A sandbox's outgoing connections are filtered: in block mode (the default) only what is allowed gets out, in monitor mode most of it does and is recorded. A refused connection fails at once, with "could not resolve host" or a closed connection; nothing is held open.

When that happens:

- Look at `http://egress.p9m` (it works only inside a sandbox): what was refused lately, and how to ask. Outside a sandbox, use the MCP tool `get_sandbox_egress` (`GET /sandboxes/:name/egress`).
- Ask once for what you need, with host, port and a reason: `POST http://egress.p9m/requests` with `{"host": "registry.npmjs.org", "port": 443, "reason": "npm install"}`, or the MCP tool `request_sandbox_egress` (`POST /sandboxes/:name/egress/requests`).
- Tell the user what you asked for and why. The request waits for them in Purgatorium → the sandbox → **Outgoing**. Go on with other work.
- Do not retry a refused connection in a loop: it fails until the user allows it. Asking is limited too: 20 requests can wait at a time. What `get_sandbox_egress` lists under `refused` was refused by hand: ask for it again only with a new reason.
- Some addresses only an admin can allow (private ones, the host's own) and some nobody can (the admin's never list). `get_sandbox_egress` shows it as `needs: "admin"` on a waiting line; otherwise the user will tell you. Then do not ask again: tell the user an admin must allow it.
- Never look for a way round: no other DNS server, tunnel or proxy, do not connect to an IP address to get round a refused name. Do not ask the user to turn the firewall off.
- Ping passes only to the names and addresses an admin allowed ping to, UDP other than DNS never: do not rely on either; ask for a TCP address instead.
