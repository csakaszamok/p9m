# Codex in a sandbox

The `codex` [template](runtimes-templates.md) puts OpenAI's Codex CLI into a sandbox, next to the sandbox's own Docker: Codex builds and runs your app there, and what it publishes gets an address. To use Codex on your own computer instead, and only deploy to a sandbox, see [With any agent](tutorials/other-agents.md).

You need an account at OpenAI, or an API key of theirs. Purgatorium is not affiliated with OpenAI.

## Start

1. Make a sandbox with the template `codex`.
2. In block mode (the default), allow the hosts Codex needs on the sandbox's **Outgoing** tab: see [below](#the-hosts-it-needs).
3. Open the sandbox's terminal in the `codex` container and sign in: `codex login --device-auth`. It prints an address and a code for the browser on your computer. OpenAI calls this way of signing in beta: it has to be enabled in your ChatGPT security settings, or in a workspace by its admin.
   With an API key instead: `codex login --with-api-key` reads it from its input. Do not put the key on the command line: `read -rs K && printf %s "$K" | codex login --with-api-key; unset K` asks for it without showing it.
4. Run `codex`. It runs commands **without asking** you first: see [below](#codexs-own-sandbox-is-off).

The home folder is a volume: the sign-in, Codex's settings and `~/workspace` survive sleep and a restart.

**The sign-in stays in the sandbox**, in plain text in `~/.codex/auth.json`. Everything that runs in the sandbox can read it: Codex, the packages it installs, the containers it starts. `codex logout` removes it.

**It also goes into archives and backups**, with the rest of the home volume, and so does the token of [`p9m-mcp`](#purgatoriums-tools-mcp). Deleting a sandbox [archives it](archive.md), so before you delete one, run `codex logout` and `p9m-mcp remove` in it. A [backup](backups.md) made earlier still holds both: revoke the token in Purgatorium, and an API key at OpenAI.

Not yet: a notice of a stored Codex sign-in on the sandbox's panel, as there is for [a Claude login](claude-desktop.md#a-claude-login-in-a-sandbox).

## Codex's own sandbox is off

Codex normally runs each command in a sandbox of its own, made with bubblewrap. That needs Linux namespaces, which Docker does not let a container make, so here every command would fail (`bwrap: No permissions to create a new namespace`). The image therefore sets `sandbox_mode = "danger-full-access"` in `/etc/codex/config.toml`. OpenAI [describes this](https://learn.chatgpt.com/docs/agent-approvals-security.md) for a container that is itself the boundary, with a warning: a hostile project can then send out everything in the container, Codex's credentials too. Use it with projects you trust.

- **The boundary is the p9m sandbox**: [its runtime](security.md) keeps it from the host and from the other sandboxes, [the gateway](egress.md) limits what it sends out.
- **Inside it nothing holds Codex back.** It runs commands **without asking**, but for a few it takes for dangerous, and reaches the network as the sandbox does. It has the sandbox's Docker, so it can read, change and delete everything in that sandbox. Give each project a sandbox of its own, so that one cannot reach the files of another.
- Turning Codex's sandbox on again in `~/.codex/config.toml` does not work in this container.

## The hosts it needs

They are **not on the base list** yet, so a sandbox in block mode refuses them until its owner allows them (or an admin adds them to the base list). OpenAI publishes no list for the Codex CLI. This is what its documentation names, and what Codex 0.179.0 looked up when started without a sign-in:

| Host | For |
|------|-----|
| `auth.openai.com` | signing in with ChatGPT, and renewing that sign-in |
| `chatgpt.com` | the model, with a ChatGPT sign-in (HTTPS and WebSocket, port 443) |
| `api.openai.com` | the model, with an API key; looked up without one too |
| `releases.openai.com` | `codex update` by hand (its installer comes from `chatgpt.com`); without it the installer takes the files from GitHub, which is on the base list |

The image turns off two things in `/etc/codex/config.toml`; `~/.codex/config.toml` can turn them on again:

- usage figures (`[analytics]`, `enabled = false`): Codex then no longer looked up `ab.chatgpt.com`;
- the check for a new version at each start (`check_for_update_on_startup = false`): run `codex update` when you want one.

A signed-in Codex may need more: what was refused is on the **Outgoing** tab. An allowed host can also receive data from the sandbox.

## Purgatorium's tools (MCP)

Codex needs no token for the sandbox's Docker. With Purgatorium's [MCP server](mcp.md) it can also ask for its app's address, for instance, or for an outgoing host. In the `codex` container:

```bash
p9m-mcp https://p9m.example.com
```

It asks for a token, tries it, and adds the server to `~/.codex/config.toml`; `/mcp` in Codex shows its tools. This works before you sign in to Codex too. The address has to be `https://`. Use a token **limited to this sandbox**: **Token for this sandbox…** on the sandbox's **Access** tab, or, where you do not have that, `P9M_TOKEN` in the `.p9m/p9m.env` that [`/p9m:init`](claude-plugin.md) or the zip gave you. With a token for all your sandboxes, whatever runs in this one could change and delete the others: `p9m-mcp` says so, and takes it only after a typed `yes`.

Where Purgatorium's certificate is from a CA of your own, set `SSL_CERT_FILE` to a PEM file with the system's certificates and that CA's, for `p9m-mcp` and for `codex` (`CODEX_CA_CERTIFICATE`, for Codex only, comes before it).

The token is kept in `~/.codex/p9m-token`, readable by the container's user only, and Codex gets it from there for each connection. It is not in the image, the template, `config.toml`, a variable, a log or a command line. As with the sign-in, whatever runs in the sandbox can read the file. `p9m-mcp remove` takes the server and the file away; revoke the token in Purgatorium.

## The image

`ghcr.io/csakaszamok/p9m-codex`, built from `images/codex`: Codex, the Docker CLI with compose and buildx, git and little else. Built weekly when a new Codex is out, with that exact version, and tagged `:codex-<version>` too. A tag can move to a newer build of the same version: to pin one, use its digest (`@sha256:…`). A sandbox keeps the Codex it was made with, in its home volume; `codex update` updates it there. It takes about 1.3 GB of disk per sandbox. `~/.codex/AGENTS.md` tells Codex where it runs; the file is yours to change.
