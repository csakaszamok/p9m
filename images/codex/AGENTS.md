# Purgatorium sandbox

You run in a container of a Purgatorium (p9m) sandbox, a machine of its own with its own Docker; the user is on another computer.

- `docker` and `docker compose` here drive the sandbox's Docker. This container is one of its containers (`codex`): do not remove it.
- Build and run apps in containers, not in this one: a program started here cannot be reached from outside.
- What the user should open has its port published on all interfaces (`-p 8080:8080`, not `127.0.0.1:8080:8080`), and listens on 0.0.0.0 in its container. It then gets a public address, shown on the sandbox's **App ports** tab in Purgatorium.
- Never give the user a localhost or 127.0.0.1 address, nor a container's IP: their browser cannot reach them.
- Bind mounts are paths of the sandbox, not of this container: for files from here, build an image or use a volume.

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
