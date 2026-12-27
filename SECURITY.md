# Security policy

## Reporting a vulnerability

Please do not open a public issue for a security problem. Report it privately through GitHub: **Security** tab → **Report a vulnerability** ([direct link](https://github.com/csakaszamok/p9m/security/advisories/new)).

Include what you found, how to reproduce it, and which version or commit you ran. You will get an answer within a few days; once a fix is out, the advisory is published with credit to you, unless you prefer otherwise.

## Supported versions

Fixes go to the latest release series (e.g. 0.13.x) and to `main`. Purgatorium is before 1.0: upgrade to the latest release to get a fix, [one minor version at a time](docs/upgrading.md).

## Security model

In short (the details: [Security](https://csakaszamok.github.io/p9m/latest/security/) in the documentation):

- **Purgatorium controls every sandbox, and is one step from the host.** It no longer mounts the host's Docker socket: what it asks Docker goes through `docker-filter`, which refuses a privileged container, a host folder outside the listed ones and anything done to containers that are not a sandbox's. That narrows what a break-in into Purgatorium gives; it does not make Purgatorium harmless (the limits, the backup helpers' `CAP_SYS_ADMIN` among them, are listed on the Security page). Run it on a server dedicated to it, best behind a VPN or with the sign-in limited to your domain, and keep it up to date.
- **Sandboxes are containers, not VMs, unless you opt in.** The default is the `gvisor` runtime, wherever Docker has it: it puts a kernel in user space between a sandbox and the host's, and separates more than `sysbox`, less than a VM. The `sysbox` runtime (unprivileged, its own user namespace; optional, and what new sandboxes run on where a server has no gVisor) shares the host's kernel. Both keep a team's mistakes apart; neither is a boundary against hostile code. For code from strangers use the `kata` runtime (a VM per sandbox, on a host with KVM; its residual risk, virtiofsd running as host root, is described in the [Security](https://csakaszamok.github.io/p9m/latest/security/) page) or a microVM-based sandbox.
- **Closed by default.** `docker compose` does not start without an `ADMIN_TOKEN` (`setup.sh` generates one); the plain-HTTP API port `8081` listens on the host only; with OIDC on, the login service (`p9m-login`) does not start until `OIDC_ALLOWED_DOMAINS` or `OIDC_ALLOWED_EMAILS` says who may sign in (or `OIDC_ALLOW_ANYONE=true`), and with an `https://` `PUBLIC_URL` it does not start with example secrets: nobody can sign in or use the API then, while the sandboxes run on. `check-host.sh`, run in the install directory, lists what is still open.
- **What it is built on.** The image is built on [`rododentron`](https://github.com/csakaszamok/rododentron) (Node.js base with the MCP server core), sandboxes run [`foxglove`](https://github.com/csakaszamok/foxglove); both are open source, and every release image is scanned with Trivy. `setup.sh` can be read before running it, or skipped: see [Install](https://csakaszamok.github.io/p9m/latest/install/).

## Check what you install

From 0.26.0 on, on the [Releases page](https://github.com/csakaszamok/p9m/releases) and in the images:

- **Signatures.** A release's files and the images built for it are signed by the release workflow on GitHub (Cosign); no signing key is stored anywhere.
- **SBOM.** The list of the packages in an image (SPDX): in the image, and among the release's files as `<image>.spdx.json`.
- **Provenance.** Which workflow run built it, and from what. We claim no SLSA level.

How to check them, and what that proves and does not: [Check what you install](docs/verify.md).

## Scope

What the Security page lists as not covered by the Docker filter's rules is a documented limitation, not a vulnerability; a way around a rule it does describe is in scope. So are reports about escaping a `sysbox`, `gvisor` or `kata` sandbox, bypassing sign-in or tokens, reaching another user's sandbox, or anything else the documentation says Purgatorium prevents.
