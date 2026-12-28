# Let your agent deploy

Give a coding agent (Claude Code, Codex, Cursor…) a personal access token and a sandbox, and it can ship your app there on its own: wake the sandbox, deploy a compose project to the sandbox's own Docker daemon, build images inside it, read the logs and roll out new versions. The app gets its public URL from the tunnel.

1. In the UI: create a sandbox (say `shop`), then in its panel's **Access** tab **Token for this sandbox…** — a token that works only for that sandbox.
1. **Download p9m.env** in the token's dialog and save it in your project folder (keep it out of git), then tell the agent: *Deploy this app to my Purgatorium sandbox — settings in p9m.env.* The file holds `P9M_URL`, `P9M_TOKEN`, `P9M_SANDBOX` and `P9M_AGENT_GUIDE`. Or tell the agent everything yourself, for example:

> Deploy this repo to my Purgatorium sandbox `p9m-shop` at `https://p9m.example.com` with the token `p9m_…`. Follow https://csakaszamok.github.io/p9m/latest/agent-guide/index.md.

[docs/agent-guide.md](https://csakaszamok.github.io/p9m/0.29/agent-guide/index.md) is written for the agent: every call it needs, tried against a live Purgatorium. A token limited to one sandbox keeps the agent away from your other sandboxes; a token for all your sandboxes (Access tokens → + New token) acts as you.

An agent with MCP can also use Purgatorium as an MCP server with the same token: see [MCP](https://csakaszamok.github.io/p9m/0.29/mcp/index.md). In Claude Code, the [p9m plugin](https://csakaszamok.github.io/p9m/0.29/claude-plugin/index.md) needs no token typed in: install it once (`/plugin marketplace add p9m-team/p9m`, `/plugin install p9m@p9m`), then run `/p9m:init <address>` in the project (a new sandbox; `/p9m:init <address> <sandbox>` for one you have), approve in the browser and paste back the code it shows.

## Docker, registry, export

A coding agent (Claude Code, Codex…) can work on a sandbox with plain `docker` commands:

- **Docker from outside:** `<raw>-docker.<domain>:443` (the server may have [another port](https://csakaszamok.github.io/p9m/0.29/configuration/#other-ports-than-80-and-443)) reaches the sandbox's own Docker daemon. Purgatorium does not open that TLS: it only reads the name and passes the connection through, so the Docker command line and the sandbox talk to each other with the sandbox's own certificates (only whoever holds its client key gets in). It does not wake a sleeping sandbox (wake it first: **Wake**, `POST /sandboxes/:name/start`, or the MCP tool `wake_sandbox`); traffic on the connection keeps a running one awake, a connection that is only open (e.g. Docker Desktop keeping a context connected) does not.
- **Let your agent deploy…**, on a sandbox's **App ports** tab (and in the Advanced view also at the top of its **Access** tab), is the same window in both views. For the [Claude Code plugin](https://csakaszamok.github.io/p9m/0.29/claude-plugin/index.md): the two lines that install it (once), and the `/p9m:init <address> <sandbox>` line to paste into Claude Code in the project; you approve in the browser, and the project gets its `.p9m` folder with a token for the sandbox. For other agents: **Download** gives `p9m-<raw>.zip`, with a `.p9m` folder to unpack in the project's root folder (its own `.gitignore` of `*` keeps it out of git; add `.p9m` to `.dockerignore` too, so that a build never copies it into an image), and what to tell the agent (*set up the p9m zip from my Downloads in this project and deploy*). Before a sandbox has Docker access it offers to enable it, or to export without the Docker keys. In the Advanced view the window has **Options**: the token's name and expiry (for the zip), a zip without the Docker keys, and **Copy as .env**, which puts `p9m.env` (a new token for the sandbox) on the clipboard. When the sandbox's Portainer is public, both also carry `P9M_PORTAINER_URL` and a Portainer API token (`P9M_PORTAINER_TOKEN`, sent as `X-API-Key`), made for the export, so the agent never gets the Portainer admin password; making it wakes the sandbox. That token does not expire and revoking the Purgatorium token does not revoke it: delete it in the sandbox's Portainer (My account → Access tokens). The `.p9m` folder holds `p9m.env` (with a new token limited to the sandbox, `P9M_DOCKER_HOST`, `P9M_REGISTRY`), the Docker client keys and a README with the `docker context create` command for Windows and macOS/Linux. It is a secret; **Rotate Docker keys…** makes the keys of earlier exports useless.
- **Where [nobody gets in without a certificate](https://csakaszamok.github.io/p9m/0.29/web-ui/#let-nobody-in-without-one)** the same window has one way for every agent, **Connect a project**: **Get the command**, and run it in a terminal in the project's folder, within 5 minutes. It makes the `.p9m` folder there, with a token (90 days) and a client certificate (a year) for this sandbox alone, and a README that says how to use them. There are no Docker keys in it, as the sandbox's Docker takes no connection from outside in this mode: the agent has the API, MCP and the registry.
- **Registry:** (where the server asks for client certificates, [put one into Docker's `certs.d`](https://csakaszamok.github.io/p9m/0.29/web-ui/#programs) first; a sandbox's own Docker needs none) `docker login registry.<domain>` with a Purgatorium token as the password (a token limited to a sandbox pushes to `<raw>/…`, a personal one to its owner's sandboxes); the password returned at create still works. After ten wrong passwords for a sandbox in a minute a login is answered `429` until the minute is over; a password that was right before goes on working, but after a restart of Purgatorium (an upgrade too) only once it was used again, and somebody outside can keep it from that. A token always works: prefer it. What `docker login` got from Purgatorium for a push or a pull holds for up to 5 minutes, also when the token or the sandbox behind it is taken away meanwhile. The images of a deleted sandbox stay in the registry, and its name stays its owner's ([Security](https://csakaszamok.github.io/p9m/0.29/security/#a-removed-sandboxs-name-and-images)).
- **Secret scan, and anonymous pull where it is on:** every push is scanned (files such as `.env`, private keys, and well-known key formats, in every layer and in the image config, where Dockerfile `ENV` lines end up). Pulling needs a login, unless the admin sets `REGISTRY_PUBLIC_PULL=true`. Anonymous pull is then decided per repository: one whose versions are all clean — and that has nothing in the registry Purgatorium has not scanned — can be pulled by anyone without logging in; one flagged, unscanned or failed version keeps the whole repository private until it is deleted. The registry tells Purgatorium about pushes with a secret Purgatorium generates (`data/registry-notify.secret`). Garbage collection runs weekly; a push at that very moment may fail and needs a retry. The **Registry** tab shows the images, the scan results (masked) and a Delete button.

## An agent inside a sandbox

A coding agent can also run inside one sandbox (say, in a VS Code or code-server container there) and deploy to another: give it that other sandbox's access as usual (the [Claude Code plugin](https://csakaszamok.github.io/p9m/0.29/claude-plugin/index.md) with `/p9m:init` for that sandbox, or its zip). It needs two names to reach from inside the sandbox: Purgatorium's (`p9m.<domain>`, the API and MCP) and the other sandbox's Docker address (`<sandbox>-docker.<domain>`), plus its apps' addresses if it opens them.

**With a real domain** (a wildcard DNS record for `*.<domain>`), these names point at the server from inside a sandbox too: nothing to set. The server must reach its own public address from inside, which it usually does ("hairpin NAT"; most clouds and Docker do it).

**On a local development stack on `lvh.me`** they do not: `lvh.me` names point at `127.0.0.1`, which inside a sandbox's container is that container itself, not Purgatorium. With Docker Desktop (Windows, macOS), point them at the host, `192.168.65.254` (what `host.docker.internal` resolves to; a fixed address), with `extra_hosts` on the agent's service in that sandbox's compose file:

```
    extra_hosts:
      - "p9m.lvh.me:192.168.65.254"
      - "shop-docker.lvh.me:192.168.65.254"   # the other sandbox's Docker address
      - "shop-web.lvh.me:192.168.65.254"      # its app, if the agent opens it
```

It has to be an address: `extra_hosts` takes no names, and `host-gateway` inside a sandbox is the sandbox's own container, not the host. The names stay as they are, because the TLS certificates and Traefik's routing go by them. On a Linux host without Docker Desktop there is no such address: use a real domain there.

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
