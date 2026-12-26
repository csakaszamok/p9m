# <img src="ui/logo.svg" alt="" width="40" align="top"> Purgatorium (p9m)

[![Docs](https://img.shields.io/badge/docs-csakaszamok.github.io%2Fp9m-ea580c)](https://csakaszamok.github.io/p9m/latest/) [![CI](https://github.com/csakaszamok/p9m/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/csakaszamok/p9m/actions/workflows/ci.yml) [![CodeQL](https://github.com/csakaszamok/p9m/actions/workflows/codeql.yml/badge.svg?branch=main)](https://github.com/csakaszamok/p9m/actions/workflows/codeql.yml) [![License](https://img.shields.io/badge/license-AGPL--3.0-blue)](LICENSE) [![OpenSSF Best Practices](https://www.bestpractices.dev/projects/18574/badge)](https://www.bestpractices.dev/projects/18574)

> [!NOTE]
> **Early, before 1.0.** It works and is tested (CI on every change, releases with a changelog), but expect rough edges, and breaking changes between minor versions.

**Self-hosted sandboxes for your team and their AI agents: everyone gets their own Docker, every app gets a URL, idle sandboxes sleep.**

Think of it as a self-hosted Vercel for the apps your team and its agents spin up. You deploy with `docker compose`, or your agent does.

**About 5 seconds** from *New sandbox* to your own Docker and a first app answering at its own public URL; a sleeping sandbox is back in under 10. (Measured with the `starter` template and the images already pulled: the first sandbox on a new server also downloads them.)

<a href="docs/media/demo.gif"><img src="docs/media/demo-thumb.webp" alt="Creating a sandbox and opening its app, in real time: about 4 seconds" width="100%"></a>

Recorded with 0.26. Since 0.27 the server names the sandbox, so the name field is gone.

- **Its own Docker daemon** for every sandbox (with a Portainer UI if you want one)
- **A public URL for every app**, and TLS addresses for Postgres, Redis and SSH
- **Sleeps when idle, wakes on the next request**; a delete archives, nothing is lost
- **Made for agents:** tokens limited to one sandbox, an [agent guide](docs/agent-guide.md), an MCP server and a [Claude Code plugin](https://csakaszamok.github.io/p9m/latest/claude-plugin/) (`/plugin marketplace add p9m-team/p9m`, then `/p9m:init <address>` gets each project a sandbox: users need no web UI; the admin can [give them one](docs/web-ui.md#the-console-for-users)). `p9m-team/p9m` is the official marketplace: it points at this repository's `plugins/p9m`, so use that name, not this repository's
- **An audit log:** who did what, from where and with what result ([for auditors](#for-auditors))

### Hide the complexity. Keep it simple. Focus on what matters.

Purgatorium abstracts away infrastructure complexity and operational overhead, providing an intuitive user experience that lets users focus on their work and business goals rather than managing the underlying technology.

**[Why Purgatorium, and how it compares](https://csakaszamok.github.io/p9m/latest/comparison/)** with a laptop, a cloud PaaS, a shared Docker host, Coolify and a VM for everyone · **[How it works](https://csakaszamok.github.io/p9m/latest/architecture.html)**: the components (Docker-in-Docker, frp, Traefik, Sablier), a sandbox's lifecycle and the path of a request

### The same from a script or an agent

All real runs, in real time; press one to watch it. Recorded with 0.26. Since 0.27 the server names the sandbox: leave `name` out, a request with one is refused.

<table><tr>
<td width="50%"><a href="docs/media/api-curl.gif"><img src="docs/media/api-curl-thumb.webp" alt="Creating a sandbox with curl and calling its app, in real time: about 2 seconds" width="100%"></a></td>
<td width="50%"><a href="docs/media/mcp-rpc.gif"><img src="docs/media/mcp-rpc-thumb.webp" alt="The MCP server called with curl: tools/list, then create_sandbox, in real time" width="100%"></a></td>
</tr></table>

With curl through the [API](https://csakaszamok.github.io/p9m/latest/api/), by an agent over the [MCP server](https://csakaszamok.github.io/p9m/latest/mcp/), and the MCP server by hand (JSON-RPC over HTTP, so even curl can call its tools).

## Try it on your laptop

With Docker Desktop on Windows (no KVM needed), or on Linux with Docker Engine, the compose plugin and [sysbox](https://github.com/nestybox/sysbox); ports 80 and 443 free (on Windows, in Git Bash or WSL). On Docker Desktop the sandboxes run on [gVisor](https://csakaszamok.github.io/p9m/latest/install/#windows-docker-desktop) (beta): for that, `setup.sh` adds a service that is **root in Docker Desktop's VM** and can so reach the folders shared into it (`bash -s -- --no-gvisor` leaves it out). A Mac is not supported yet.

```bash
mkdir p9m && cd p9m
curl -fsSLO https://github.com/csakaszamok/p9m/releases/download/v0.27.0/docker-compose.yml
curl -fsSL https://github.com/csakaszamok/p9m/releases/download/v0.27.0/setup.sh | bash   # prints the admin password
sed -i 's/^ADMIN_LOGIN=.*/ADMIN_LOGIN=on/' .env   # its sign-in is off by default, for servers
docker compose up -d
```

Open **http://p9m.lvh.me** (`lvh.me` and all its subdomains point to `127.0.0.1`, so no DNS to set up), sign in as administrator with the password `setup.sh` printed, and press **New sandbox**. The first one takes a minute or two while the images are pulled; after that a few seconds. Its app opens at its own `http://<name>-….lvh.me` address.

> **An app takes seconds to open the first time?** In Chrome, *Settings → Privacy and security → Security → Use secure DNS*: with "your current service provider" each new `*.lvh.me` name can wait for a slow or filtering resolver. Turn it off, or pick a provider such as Cloudflare (1.1.1.1).

To remove it: delete the sandboxes in the UI first (each is a compose project of its own, so the next step would leave them running), then `docker compose down -v` in the `p9m` directory, and delete the directory.

## Install

On a Linux host with Docker Engine, the compose plugin and [sysbox](https://github.com/nestybox/sysbox), no clone needed. First check the host; it changes nothing:

```bash
curl -fsSL https://github.com/csakaszamok/p9m/releases/download/v0.27.0/check-host.sh | bash -s -- dev.example.com
```

Then:

```bash
mkdir p9m && cd p9m
curl -fsSLO https://github.com/csakaszamok/p9m/releases/download/v0.27.0/docker-compose.yml
curl -fsSL https://github.com/csakaszamok/p9m/releases/download/v0.27.0/setup.sh | bash -s -- dev.example.com   # .env with your domain and random secrets
docker compose up -d
curl -fsSL https://github.com/csakaszamok/p9m/releases/download/v0.27.0/check-host.sh | bash   # again, in p9m: what is not secure yet
```

Then sign in at `http://p9m.<HOST_DOMAIN>` (by default `http://p9m.lvh.me`). Rather read the scripts before running them? Download them instead of piping them into `bash`: see [Install](https://csakaszamok.github.io/p9m/latest/install/).

### For auditors

Purgatorium records who got access and who lost it, who moved data, who changed a sandbox and what was refused, in a hash-chained file: you can filter it, export it (JSONL, CSV), check that nothing in it was changed, and forward it to your syslog collector. It can serve as evidence in an ISO 27001, SOC 2 or NIS2 audit; it does not make your company compliant by itself.

**[For an audit](https://csakaszamok.github.io/p9m/latest/audit-log/#for-an-audit)**: control by control, what the log gives and what stays your job · [what is recorded](https://csakaszamok.github.io/p9m/latest/audit-log/#what-is-recorded) · [what is not](https://csakaszamok.github.io/p9m/latest/audit-log/#what-is-not-recorded) · [checking the chain](https://csakaszamok.github.io/p9m/latest/audit-log/#checking-the-chain), also on a copy, without Purgatorium

## When to use something else

Purgatorium is for a team's apps and agents' deployments that should be up at a URL, cheaply, on your own server. For other jobs other tools fit better:

- **Production that must scale and stay up** → a cloud PaaS, or [Coolify](https://coolify.io) / [Dokploy](https://dokploy.com) on your own servers
- **Untrusted code from strangers** → a microVM sandbox such as [E2B](https://e2b.dev) or Docker Sandboxes (or Purgatorium's `kata` runtime on a host with KVM)
- **Writing code in a cloud IDE** → [Coder](https://coder.com) or GitHub Codespaces
- **An agent running short scripts from an SDK** → E2B or [Daytona](https://daytona.io)

More in [how it compares](https://csakaszamok.github.io/p9m/latest/comparison/).

## Documentation

**[csakaszamok.github.io/p9m](https://csakaszamok.github.io/p9m/latest/)**: [tutorials](https://csakaszamok.github.io/p9m/latest/tutorials/), [install](https://csakaszamok.github.io/p9m/latest/install/), [configuration](https://csakaszamok.github.io/p9m/latest/configuration/), [let your agent deploy](https://csakaszamok.github.io/p9m/latest/agents/), [MCP](https://csakaszamok.github.io/p9m/latest/mcp/), [API](https://csakaszamok.github.io/p9m/latest/api/), and [`llms-full.txt`](https://csakaszamok.github.io/p9m/latest/llms-full.txt) for agents.

> **Security:** on a server, sandboxes run under [sysbox](https://github.com/nestybox/sysbox), without a privileged container; install it there. [gVisor](https://csakaszamok.github.io/p9m/latest/security/) (beta) gives each sandbox a kernel of its own in user space, without KVM: it is the default on Docker Desktop and a choice on a server. For code you do not trust, the opt-in `kata` runtime (beta) runs each sandbox in its own VM (needs a host with KVM). No runtime it comes with runs a sandbox privileged; one left from the removed `dind` runtime still runs so. Web apps in a sandbox open only for its owner unless labelled otherwise. What a sandbox sends out goes through a gateway beside it: by default a new sandbox reaches only the addresses allowed, and its owner allows more in the web UI. The admin can turn that off, for one sandbox or for all; one left from `dind`, or on a runtime of your own without a gateway, is not filtered ([details](https://csakaszamok.github.io/p9m/latest/security/)).

> **Signed releases:** from 0.26.0 on, a release's files and the images built for it are signed, and each of these images comes with the list of its packages (SBOM) and how it was built (provenance). [Check what you install](https://csakaszamok.github.io/p9m/latest/verify/).

[Contributing](CONTRIBUTING.md) · [Security issues](SECURITY.md) · [AGPL-3.0](LICENSE)

Free to use, also commercially, on your own servers or for your customers. Changed it and people use it over the network? Then they get your changed source too, under the same license ([AGPL-3.0](LICENSE)). Every product built on Purgatorium says so: *Based on Purgatorium (p9m)*, in its About page and its docs, is marked as changed, and does not take the names "Purgatorium" or "p9m" ([NOTICE](NOTICE)). Versions up to 0.10.3 were released under Apache-2.0.
