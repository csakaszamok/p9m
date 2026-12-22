# Codex in a sandbox

The `codex` [template](runtimes-templates.md) puts OpenAI's Codex CLI into a sandbox, next to the sandbox's own Docker: Codex builds and runs your app there, and what it publishes gets an address. To use Codex on your own computer instead, and only deploy to a sandbox, see [With any agent](tutorials/other-agents.md).

You need an account at OpenAI, or an API key of theirs. Purgatorium is not affiliated with OpenAI.

## Start

1. Make a sandbox with the template `codex`.
2. In block mode (the default), allow the hosts Codex needs on the sandbox's **Outgoing** tab: see [below](#the-hosts-it-needs).
3. Open the sandbox's terminal in the `codex` container and sign in: `codex login --device-auth`. It prints an address and a code for the browser on your computer. OpenAI calls this way of signing in beta: it has to be enabled in your ChatGPT security settings, or by your workspace's admin.
   With an API key instead: `codex login --with-api-key` reads it from its input. Do not put the key on the command line: `read -rs K && printf %s "$K" | codex login --with-api-key; unset K` asks for it without showing it.
4. Run `codex`.

The home folder is a volume: the sign-in, Codex's settings and `~/workspace` survive sleep and a restart.

**The sign-in stays in the sandbox**, in plain text in `~/.codex/auth.json`. Everything that runs in the sandbox can read it: Codex, the packages it installs, the containers it starts. `codex logout` removes it. Purgatorium does not show it on the sandbox's panel, as it does [a Claude login](claude-desktop.md#a-claude-login-in-a-sandbox).

## Codex's own sandbox is off

Codex normally runs each command in a sandbox of its own, made with bubblewrap. That needs Linux namespaces, which Docker does not let a container make, so here every command would fail (`bwrap: No permissions to create a new namespace`). The image therefore sets `sandbox_mode = "danger-full-access"` in `/etc/codex/config.toml`, as [OpenAI advises](https://learn.chatgpt.com/docs/agent-approvals-security.md) for a container that is itself the boundary.

- **The boundary is the p9m sandbox**: [its runtime](security.md) keeps it from the host and from the other sandboxes, [the gateway](egress.md) limits what it sends out.
- **Inside it nothing holds Codex back.** It runs commands **without asking**, but for a few it takes for dangerous, and reaches the network as the sandbox does. It has the sandbox's Docker, so it can read, change and delete everything in that sandbox. Give a project you do not trust a sandbox of its own.
- Turning Codex's sandbox on again in `~/.codex/config.toml` does not work in this container.

## The hosts it needs

They are **not on the base list** yet, so a sandbox in block mode refuses them until its owner allows them (or an admin adds them to the base list). OpenAI publishes no list for the Codex CLI. This is what its documentation names, and what Codex 0.179.0 looked up when started without a sign-in:

| Host | For |
|------|-----|
| `auth.openai.com` | signing in with ChatGPT, and renewing that sign-in |
| `chatgpt.com` | the model, with a ChatGPT sign-in (HTTPS and WebSocket, port 443) |
| `api.openai.com` | the model, with an API key; looked up without one too |
| `ab.chatgpt.com` | looked up at start; most likely usage figures, which `[analytics]` `enabled = false` in `~/.codex/config.toml` is to turn off |
| `releases.openai.com` | `codex update` (its installer comes from `chatgpt.com`); without it the installer takes the files from GitHub, which is on the base list |

A signed-in Codex may need more: what was refused is on the **Outgoing** tab. An allowed host can also receive data from the sandbox.

## Purgatorium's tools (MCP)

Codex needs no token for the sandbox's Docker. With Purgatorium's [MCP server](mcp.md) it can also ask for its app's address, for instance, or for an outgoing host. In the `codex` container:

```bash
p9m-mcp https://p9m.example.com
```

It asks for a token, tries it, and adds the server to `~/.codex/config.toml`; `/mcp` in Codex shows its tools. This works before you sign in to Codex too. Use a token **limited to this sandbox**: **Token for this sandbox…** on the sandbox's **Access** tab, or, where you do not have that, `P9M_TOKEN` in the `.p9m/p9m.env` that [`/p9m:init`](claude-plugin.md) or the zip gave you.

The token is kept in `~/.codex/p9m-token`, readable by the container's user only, and Codex gets it from there for each connection. It is not in the image, the template, `config.toml`, a variable, a log or a command line. As with the sign-in, whatever runs in the sandbox can read the file. `p9m-mcp remove` takes the server and the file away; revoke the token in Purgatorium.

## The image

`ghcr.io/csakaszamok/p9m-codex`, built from `images/codex`: Codex, the Docker CLI with compose and buildx, git and little else. Built weekly when a new Codex is out, with that exact version; `:codex-<version>` pins one build. A sandbox keeps the Codex it was made with, in its home volume; `codex update` updates it there. It takes about 1.3 GB of disk per sandbox. `~/.codex/AGENTS.md` tells Codex where it runs; the file is yours to change.
