# Claude desktop app

On Windows, the Claude desktop app can make a sandbox and work in it: **Create local p9m sbx** in the environment menu, under the prompt box. The agent then runs in the sandbox, over SSH.

## Set up

Once on your computer. You need Windows' own OpenSSH Client (9.4 or later), and the app from its download page, not from the Microsoft Store.

In PowerShell, one line. For a Purgatorium on this computer (`http://localhost:8081`):

```powershell
irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1 | iex
```

For one elsewhere, with its address, as in your browser:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1))) -Url https://p9m.example.com
```

The line prints a link and a code, and opens the link in your browser. Sign in to Purgatorium there if you have not, and approve the code. The page then shows a confirmation code: type it into PowerShell. No token to make first.

The token the line gets stays on your computer, encrypted by Windows for your account. It can only make sandboxes, and reach, sleep, wake and delete the ones it made. It lasts 90 days; then run the line again (it keeps the sandboxes it made).

Each address is a menu item of its own, so a laptop can have both: *Create local p9m sbx* and *Create p9m sbx (p9m.example.com)*. `-Name "office sbx"` at the end gives an item another name; the app puts *Create* in front of it. The same address again replaces its item (a new sign-in, a newer script).

What it changes: an `sshHostCommands` entry in `~/.claude/settings.json` (the file as it was is kept as `settings.json.p9m-backup`), an `Include` on top of `~/.ssh/config`, and a folder of its own in `~/.p9m-desktop`, with an SSH key made there and the token. To take an item out, the same line with its `-Url` and `-Action uninstall`:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1))) -Action uninstall -Url http://localhost:8081
```

Uninstalling revokes the item's token in Purgatorium itself, when the item signed in through the browser (a token given as `P9M_TOKEN` stays; delete it in Purgatorium). If revoking fails (Purgatorium is not running), it says so; ask your Purgatorium's admin to delete the token, or it expires by itself after 90 days. The sandboxes stay.

### A VPN on the same computer

For a Purgatorium on this computer, the script also compares Docker's address ranges with Windows' routes (`Get-NetRoute`), leaving out the default route and the routes of Docker's, WSL's and Hyper-V's own interfaces. It only warns and changes nothing. Two ranges count:

- **Docker Desktop's subnet**, `192.168.65.0/24` unless changed under **Settings → Resources → Network → Docker subnet**. All traffic from containers toward Windows and beyond goes through it. Docker Desktop keeps a changed value as `VpnkitCIDR` in `%APPDATA%\Docker\settings-store.json` (an administrator's locked `vpnkitCIDR` in `%ProgramData%\DockerDesktop\admin-settings.json` wins).
- **Docker's address pools**, which every sandbox's network is taken from: `default-address-pools` under **Settings → Docker Engine** (`~/.docker/daemon.json`). Without it Docker uses its own, which take `192.168.0.0/16` once `172.17`–`172.31` are used up.

A VPN that routes part of these ranges (OpenVPN often routes many `192.168.x.0/24`) makes sandboxes time out on those addresses, while the browser on the same computer opens them. The warning names each range, the route it overlaps and that route's interface, and suggests ranges that overlap none of the computer's routes nor each other, never in `192.168` (which VPNs and home networks fill), for example:

```text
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

Open the environment menu and choose **Create local p9m sbx**. It takes a minute or two; then the app asks whether you trust the folder (`~/project`). The sandbox's SSH host key is not asked about: it comes from Purgatorium, and the SSH proxy asks Purgatorium again before each connection (`p9m-desktop.ps1 -Action hostkeys`, with the item's sign-in, over Purgatorium's own HTTPS), so a sandbox put back from an archive or made again with new keys connects without a changed-key error. An item installed before 0.21.18 does this once its install line is run again. The app connects to `root@<sandbox>-claude-code.<domain>.invalid`: a name only in the item's own SSH config, which carries it to the sandbox's SSH address (`<sandbox>-shell-tcp.<domain>`). No DNS answers a `.invalid` name, so a connection that does not go through that config fails instead of reaching what `*.<domain>` points at, the Purgatorium server itself. Sandboxes made before 0.21.19 keep their `<sandbox>-claude-code.<domain>` name, and their sessions go on. Do not add a sandbox in the app by hand (**Add SSH connection**): open it as below. The sandbox gets `/etc/claude-code/CLAUDE.md`, which Claude Code reads in every session: the user's browser cannot reach the sandbox's `localhost`, so it gives the app's public address and says how a port gets one. **Create another local p9m sbx** makes the next one; sessions in the earlier ones go on.

### A sandbox you already have

A sandbox the item did not make, e.g. one from the console or `/p9m:init`, gets a menu item of its own once you open it, in PowerShell, with the item's `-Url` and the sandbox's name as the console shows it:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1))) -Action attach -Sandbox shop -Url https://p9m.example.com
```

The browser asks you to approve it (a code, as at install). Approving gives the item's token this sandbox too and puts the item's SSH key into it (beside your account's keys; deleting the key from the sandbox's `ssh-extra-keys` takes it out). Then **p9m: shop** is in the environment menu: choosing it wakes the sandbox if it sleeps and starts a session there, and every session after that, in any folder of the sandbox. `list`, `sleep`, `wake` and `delete` know it from then on; `delete` and `uninstall` take its menu item out too. You can open only your own sandboxes (an admin: any).

The app never deletes a sandbox. Before you delete one, archive its sessions in the app, or the app keeps trying to connect to it.

## Your sandboxes

The same script lists and manages the sandboxes the item made or opened, and no others. Use the item's own `-Url` (leave it out for `http://localhost:8081`). The line for a Purgatorium elsewhere, shortened here to `$p9m`:

```powershell
$p9m = [scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1))
& $p9m -Action list -Url https://p9m.example.com
& $p9m -Action sleep -Sandbox shop -Url https://p9m.example.com
& $p9m -Action wake -Sandbox shop -Url https://p9m.example.com
& $p9m -Action delete -Sandbox shop -Url https://p9m.example.com
```

`list` prints each sandbox's name, its state and the name the app connects to. `-Sandbox` takes the name `list` shows. `delete` asks first (`-Yes` does not), and archives the sandbox as Purgatorium does ([Delete = archive](archive.md)).

You may have only so many sandboxes running at once (your limit in Purgatorium). At the limit, a new one is refused, and so is waking one; put another to sleep with `sleep`, and its place is free. A sleeping sandbox keeps its files.

If the item is there but fails, **View details** says why, e.g. that Purgatorium is not running, the sign-in expired (run the install line again), or you have as many sandboxes as you may.
