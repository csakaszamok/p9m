# Claude desktop app

On Windows, the Claude desktop app can open its sessions in a Purgatorium sandbox: **Create p9m session (local)** in the environment menu, under the prompt box. Your browser asks which sandbox, a new one or one of yours, and the session runs over SSH in that sandbox's claude-code container, which has Claude Code and the sandbox's own Docker.

On a server that [asks for client certificates](https://csakaszamok.github.io/p9m/0.29/web-ui/#certificates), install yours on this computer first: the menu item finds it in Windows' own list, and sends it. An item installed from a version before 0.29.3 does not: run the install line again ([of a preview](#set-up), its own). Where the server [lets nobody in without one](https://csakaszamok.github.io/p9m/0.29/web-ui/#let-nobody-in-without-one), the app's sessions show it too, with an item installed from 0.29.8 or newer. It has to be your own: one for a single sandbox does not work here, since the item makes new ones.

## Set up

Once on your computer. You need Windows' own OpenSSH Client (9.4 or later), and the app from its download page, not from the Microsoft Store.

In PowerShell, one line. For a Purgatorium on this computer (`http://localhost:8081`):

```
irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1 | iex
```

For one elsewhere, with its address, as in your browser:

```
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1))) -Url https://p9m.example.com
```

The line prints a link and a code, and opens the link in your browser. Sign in to Purgatorium there if you have not, and approve the code. The page then shows a confirmation code: type it into PowerShell. No token to make first.

The token the line gets stays on your computer, encrypted by Windows for your account. It can only make sandboxes, and reach, sleep, wake and delete the ones it made or you opened with it. It lasts 90 days; then run the line again (it keeps the sandboxes it made).

For a server that runs a preview (its About page says `-preview`), `main` has the scripts of the last final release, which lack what is new in the preview. Take them from the server's own version, in both places:

```
$v = 'v0.29.8-preview'; & ([scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/$v/scripts/p9m-desktop.ps1))) -Url https://p9m.example.com -Source https://raw.githubusercontent.com/csakaszamok/p9m/$v
```

Each address is a menu item of its own, so a laptop can have both: *Create p9m session (local)* and *Create p9m session (p9m.example.com)*. `-Name "office"` at the end gives an item another name; the app puts *Create* in front of it. The same address again replaces its item (a new sign-in, a newer script), and takes out the items an older install made for that address (*Create local p9m sbx*, `p9m: <name>`).

What it changes: an `sshHostCommands` entry in `~/.claude/settings.json` (the file as it was is kept as `settings.json.p9m-backup`), an `Include` on top of `~/.ssh/config`, and a folder of its own in `~/.p9m-desktop`, with an SSH key made there and the token. To take an item out, the same line with its `-Url` and `-Action uninstall`:

```
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1))) -Action uninstall -Url http://localhost:8081
```

Uninstalling revokes the item's token in Purgatorium itself, when the item signed in through the browser (a token given as `P9M_TOKEN` stays; delete it in Purgatorium). If revoking fails (Purgatorium is not running), it says so; ask your Purgatorium's admin to delete the token, or it expires by itself after 90 days. The sandboxes stay; the item's key goes out of their claude-code containers with the token. The sessions the app saved stay too: an `Include` of `~/.ssh/p9m-desktop-removed` on top of `~/.ssh/config` makes them fail with *p9m was removed from this computer: delete this saved session in the Claude app* instead of reaching anything else. Installing the item again takes it out.

If the install line stops with an error right after you approved it in the browser, run it again: an approval counts once, and its answer may have been lost on the way.

The install line from `main` needs a Purgatorium of the same release or newer. Against an older one it stops after the sign-in, changes nothing in the app (the item you have keeps working, with the new sign-in, which `-Action uninstall` revokes or which expires after 90 days), and prints the install line of that server's own release, with its version in the address (`…/csakaszamok/p9m/v<version>/scripts/p9m-desktop.ps1`); the version is also on the server's About page.

### A VPN on the same computer

For a Purgatorium on this computer, the script also compares Docker's address ranges with Windows' routes (`Get-NetRoute`), leaving out the default route and the routes of Docker's, WSL's and Hyper-V's own interfaces. It only warns and changes nothing. Two ranges count:

- **Docker Desktop's subnet**, `192.168.65.0/24` unless changed under **Settings → Resources → Network → Docker subnet**. All traffic from containers toward Windows and beyond goes through it. Docker Desktop keeps a changed value as `VpnkitCIDR` in `%APPDATA%\Docker\settings-store.json` (an administrator's locked `vpnkitCIDR` in `%ProgramData%\DockerDesktop\admin-settings.json` wins).
- **Docker's address pools**, which every sandbox's network is taken from: `default-address-pools` under **Settings → Docker Engine** (`~/.docker/daemon.json`). Without it Docker uses its own, which take `192.168.0.0/16` once `172.17`–`172.31` are used up.

A VPN that routes part of these ranges (OpenVPN often routes many `192.168.x.0/24`) makes sandboxes time out on those addresses, while the browser on the same computer opens them. The warning names each range, the route it overlaps and that route's interface, and suggests ranges that overlap none of the computer's routes nor each other, never in `192.168` (which VPNs and home networks fill), for example:

```
Warning: Docker's address ranges overlap this computer's routes (a VPN's, for example):
  Docker subnet 192.168.65.0/24 overlaps 192.168.65.0/24 of OpenVPN TAP-Windows6
  Docker's default address pool 192.168.0.0/16 overlaps 192.168.3.0/24, 192.168.4.0/24, 192.168.5.0/24 and 51 more of OpenVPN TAP-Windows6; 192.168.100.0/24 of Wi-Fi
Containers and sandboxes time out on addresses there, though the browser reaches them. Nothing was changed; in Docker Desktop:
  Settings > Resources > Network > Docker subnet: 10.80.0.0/24, for example
  Settings > Docker Engine: "default-address-pools": [{"base": "10.64.0.0/12", "size": 28}] (networks that exist keep their addresses)
  then Apply & restart.
```

Change them in Docker Desktop and **Apply & restart**; networks that exist keep their addresses. The script sees only the routes there are while it runs: run it with the VPN connected. What it cannot read (a settings file that is not valid JSON) it says in a line, and the setup goes on.

## Use

Open the environment menu and choose **Create p9m session (local)**. Your browser opens Purgatorium's **Open a Claude session** page (sign in first if you have not): pick **New sandbox**, or one of your own sandboxes, running or asleep. The page lists only your own sandboxes, also for an admin, and only for the account the item signed in with: to anyone else the link shows nothing. It works for 10 minutes; the item waits 9 for your pick.

Then the item's SSH key goes into that sandbox's claude-code container, the item's token reaches the sandbox, and the container is started; a sleeping sandbox is woken first. The first time in a sandbox, its Docker pulls the container's image, which takes a minute or two. Then the app asks whether you trust the folder (`~/project`), and the session runs. **Create another p9m session (local)** opens the page again, for another session in the same sandbox or in another one; the sessions that run go on.

If it fails, **View details** says why in its last line: for example Purgatorium's own message when you have as many sandboxes running as you may, that the sign-in expired (run the install line again), or that no sandbox was picked in time (choose the item again).

### The claude-code container

Each sandbox the app opens gets one: `p9m-claude-code`, a container on the sandbox's own Docker, from Purgatorium's image `ghcr.io/csakaszamok/p9m-claude-code-ssh`. That is Docker's `docker/sandbox-templates:claude-code` (Claude Code, the Docker command line, git, gh, Node.js, Python, Go and Java) with an SSH server added. In it:

- You are `agent`, with `sudo` and no password.
- `docker` is the sandbox's own Docker: what the agent runs is a container of the sandbox, and a port it publishes on all interfaces (`-p 8080:8080`) gets the sandbox's public address, as any app's port does ([App access](https://csakaszamok.github.io/p9m/0.29/app-access/index.md)).
- `~/project` is the sandbox's `/root/project`, which the console's [files](https://csakaszamok.github.io/p9m/0.29/files/index.md) and the sandbox's other containers see too.
- `/etc/claude-code/CLAUDE.md`, which Claude Code reads in every session, tells the agent that you are on another computer: never a `localhost` address but the app's public address, and how a port gets one.

What is kept: `~/project` is the sandbox's own folder, and the rest of the home folder is a volume of the container (`p9m-claude_home`), kept when the container is made again: Claude Code's settings, a login you made in it (see [below](#a-claude-login-in-a-sandbox)), the app's remote server, shell history, tool caches. Claude Code itself, `~/.local/bin/claude`, is in that volume too and updates itself. Anything else the agent changes in the container itself (a package installed with `apt`) is gone once the container is made again. Sleep keeps it all: the container stops and starts with the sandbox.

Files in `~/project` that are root's (made as root in the sandbox, before the container or since) become `agent`'s each time the container starts, so the agent can edit them without `sudo`. Files of another user keep their owner (a database's data folder, for example, stays the database's). Nothing is moved or deleted, a symbolic link is changed itself, never what it points at, and a file that cannot be changed does not stop the container.

The container's image follows Purgatorium's minor release (`ghcr.io/csakaszamok/p9m-claude-code-ssh:<major>.<minor>`). After Purgatorium is upgraded to a new minor release, the next connection to a sandbox makes its container again from the new image; a session running in it then ends (reconnect it). The home volume and `~/project` stay.

The sandbox's own Docker pulls that image, through the sandbox's [outgoing firewall](https://csakaszamok.github.io/p9m/0.29/egress/index.md). In block mode with the base list turned off, allow `ghcr.io` and `pkg-containers.githubusercontent.com` (port 443) under the sandbox's **Outgoing**. Until the image can be pulled, a container that runs goes on with the one it has: only the first connection waits for the failed pull (about 20 seconds), and Purgatorium tries again after an hour, at the next connection. The log of `p9m-executor` says once which image it was and why (a full disk, for example, is no matter of the firewall). When no container runs, there is nothing to connect to: the session does not start, and the error says which hosts to allow.

The container is not among the sandbox's apps in the console. Removing it (`docker rm -f p9m-claude-code` in the sandbox) does no harm: the next connection brings it back.

### A Claude login in a sandbox

`/login` in a sandbox (in its terminal, for example) stores your Claude login in `~/.claude/.credentials.json` there, with a token that renews it. It stays through sleep and upgrades, and everything that runs in the sandbox can read it: the agent, the packages it installs, the containers it starts.

Purgatorium looks for such a login in the `p9m-claude-code` container and in one named `claude` (`/p9m:teleport` and the `claude-code` templates), about once a minute while the sandbox runs and someone looks at it. The check runs in the sandbox and answers only yes or no; the login itself never reaches Purgatorium. When there is one:

- The sandbox's panel in the console (the admin's, and the owner's where [users may use it](https://csakaszamok.github.io/p9m/0.29/web-ui/#the-console-for-users)) says so, and **Remove…** deletes the file. Asleep, it shows what the last check found.
- `claude_login` in the sandbox's details (`GET /sandboxes/:name`, or `get_sandbox` from Claude Code) says it to the owner too, and `DELETE /sandboxes/:name/claude-login` removes it ([API](https://csakaszamok.github.io/p9m/0.29/api/index.md)).

Claude Code then asks you to sign in again, and to its MCP servers too, whose logins are in the same file. Settings and conversations stay. End running Claude sessions first: they can write the login back. A container that is stopped is left as it is: start it, then remove the login.

What it does not do:

- It does not sign out a login that was already copied. If someone else may have had access, sign that login out in your claude.ai account settings too.
- It does not find a login kept elsewhere: another container, another `CLAUDE_CONFIG_DIR`, the volume of a container that was removed. Nor an API key, in a variable or saved by a sign-in to the Claude Console.
- It is a notice, not a protection: root in the sandbox can hide the file.
- It does not report a sign-in without a token that renews it: that one ends by itself.

### SSH

The app connects to `agent@<sandbox>-claude-code-tcp.<domain>`, the container's own SSH address, on port 443 (or the server's [other port](https://csakaszamok.github.io/p9m/0.29/configuration/#other-ports-than-80-and-443)) through Purgatorium's TLS gateway. The item's SSH config, included on top of `~/.ssh/config`, carries every such name there, also for a session whose sandbox's entry is missing: no p9m session name ever reaches port 22 of what `*.<domain>` points at, the Purgatorium server itself, whose SSH would ask for its own sign-in.

Before each connection the SSH proxy asks Purgatorium (with the item's sign-in, over Purgatorium's own HTTPS) to wake the sandbox if it sleeps and to start the container if it is not running, and takes the container's SSH host key into the item's `known_hosts`. So there is no host key to confirm, and no changed-key error for a sandbox put back from an archive. A sleeping sandbox connects this way within two minutes.

The container takes keys only: those of the items that opened the sandbox and whose token still works. A second computer's item adds its own, and neither replaces the other. When an item's token is revoked (uninstall, **Revoke** under Access tokens in the console), its key leaves every container at once (one that cannot be updated just then is named, and tried again every minute); when it expires, at the next connection. An item that signs in again keeps its key in its sandboxes. Root cannot log in. Do not add a sandbox in the app by hand (**Add SSH connection**): open it from the menu item.

Sessions started by an older install go on as long as the item's SSH config has their entry: `agent@<sandbox>-claude.<domain>.invalid` (0.21.21, moved to the new address by the install), and `root@<sandbox>-claude-code.<domain>.invalid` or, before 0.21.19, `root@<sandbox>-claude-code.<domain>` (in the sandbox itself). One without its entry fails with *p9m: this saved session is from an older p9m install, or its sandbox is gone*: archive it in the app and start a new one from the menu item. Sessions of 0.21.10-0.21.12 (`root@<sandbox>-shell-tcp.<domain>`) are left alone, since you may have SSH entries of your own for those names; archive them in the app.

The app never deletes a sandbox. Before you delete one, archive its sessions in the app, or the app keeps trying to connect to it.

## Your sandboxes

The same script lists and manages the sandboxes the item made or opened, and no others. Use the item's own `-Url` (leave it out for `http://localhost:8081`). The line for a Purgatorium elsewhere, shortened here to `$p9m`:

```
$p9m = [scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1))
& $p9m -Action list -Url https://p9m.example.com
& $p9m -Action sleep -Sandbox shop -Url https://p9m.example.com
& $p9m -Action wake -Sandbox shop -Url https://p9m.example.com
& $p9m -Action delete -Sandbox shop -Url https://p9m.example.com
```

`list` prints each sandbox's name, its state and the name the app connects to. `-Sandbox` takes the name `list` shows. `delete` asks first (`-Yes` does not), and archives the sandbox as Purgatorium does ([Delete = archive](https://csakaszamok.github.io/p9m/0.29/archive/index.md)).

You may have only so many sandboxes running at once (your limit in Purgatorium). At the limit, a new one is refused, and so is waking one; put another to sleep with `sleep`, and its place is free. A sleeping sandbox keeps its files.
