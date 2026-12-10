# Claude desktop app

On Windows, the Claude desktop app can make a sandbox and work in it: **Create local p9m sbx** in the environment menu, under the prompt box. The agent then runs in the sandbox, over SSH.

## Set up

Once on your computer. You need Windows' own OpenSSH Client (9.4 or later), and the app from its download page, not from the Microsoft Store.

1. Make a token under **Settings → Access tokens** in the Purgatorium the sandboxes should be in (only its admin can, for now). Not one limited to a sandbox: it has to make new ones.
2. In PowerShell, one line; it asks for the token. For a Purgatorium on this computer (`http://localhost:8081`):

```powershell
irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1 | iex
```

For one elsewhere, with its address, as in your browser:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1))) -Url https://p9m.example.com
```

Each address is a menu item of its own, so a laptop can have both: *Create local p9m sbx* and *Create p9m sbx (p9m.example.com)*. `-Name "office sbx"` at the end gives an item another name; the app puts *Create* in front of it. The same address again replaces its item (a new token, a newer script).

What it changes: an `sshHostCommands` entry in `~/.claude/settings.json` (the file as it was is kept as `settings.json.p9m-backup`), an `Include` on top of `~/.ssh/config`, and a folder of its own in `~/.p9m-desktop`, with an SSH key made there and the token, encrypted by Windows for your account. To take an item out, the same line with its `-Url` and `-Action uninstall`:

```powershell
& ([scriptblock]::Create((irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1))) -Action uninstall -Url http://localhost:8081
```

Then delete its token in Purgatorium too.

## Use

Open the environment menu and choose **Create local p9m sbx**. It takes a minute or two; then the app asks whether you trust the folder (`~/project`). The sandbox's SSH host key is not asked about: it comes from Purgatorium. The app connects to `root@<sandbox>-claude-code.<domain>`: a name only in the item's own SSH config, which carries it to the sandbox's SSH address (`<sandbox>-shell-tcp.<domain>`). The sandbox gets `/etc/claude-code/CLAUDE.md`, which Claude Code reads in every session: the user's browser cannot reach the sandbox's `localhost`, so it gives the app's public address and says how a port gets one. **Create another local p9m sbx** makes the next one; sessions in the earlier ones go on.

The app never deletes a sandbox. Before you delete one in Purgatorium, archive its sessions in the app, or the app keeps trying to connect to it.

If the item is there but fails, **View details** says why, e.g. that Purgatorium is not running, the token expired, or you have as many sandboxes as you may.
