# SSH, terminal and logs

## SSH into a sandbox

Every sandbox runs an sshd: root, keys only, at `<name>-shell-tcp.<domain>:443` (the same TLS gateway as the TCP addresses). Add your public keys under **Settings → SSH keys** in the left menu (`/settings/ssh-keys`, API `GET/POST/DELETE /ssh-keys`): they let you into all your sandboxes, and a change takes effect at once. A create request can add keys for that sandbox only (`ssh_keys`, or **Advanced → Extra SSH public keys**). Inside, `docker` talks to the sandbox's own Docker. In the [strict mode](https://csakaszamok.github.io/p9m/0.29/web-ui/#let-nobody-in-without-one) of the client certificates `openssl` has to show one too: yours, or one for [a program](https://csakaszamok.github.io/p9m/0.29/web-ui/#programs) in that sandbox, with `-cert ~/client.pem` at the end of its command. Windows' own `ssh` shows yours with the script below.

```
ssh -o ProxyCommand="openssl s_client -quiet -connect %h:443 -servername %h" root@<name>-shell-tcp.<domain>
```

On Windows, `openssl` is usually missing, and Git's hangs with Windows' own `ssh`. Purgatorium serves a small PowerShell script that does its part; get it once, in PowerShell (your Purgatorium's address):

```
mkdir -Force "$HOME/.ssh" | Out-Null
iwr -UseBasicParsing https://p9m.example.com/assets/p9m-ssh.ps1 -OutFile "$HOME/.ssh/p9m-ssh.ps1"
```

and put this in `~/.ssh/config`, for all your sandboxes at once; then `ssh <name>-shell-tcp.<domain>`:

```
Host *-shell-tcp.<domain>
  User root
  ProxyCommand powershell -NoProfile -InputFormat None -ExecutionPolicy Bypass -Command "& ~/.ssh/p9m-ssh.ps1 %h"
```

In the [strict mode](https://csakaszamok.github.io/p9m/0.29/web-ui/#let-nobody-in-without-one) the script shows your client certificate, once its `.p12` file is installed on this computer, as for the browser. With two accounts' certificates there it tries them in turn. A script from a version before 0.29.8 does not: get it again. The download needs the certificate too: **Connect…** in the sandbox's panel has the command. One for a program is a `.pem` file, which Windows' list does not have: use WSL with that one.

While something goes through the connection, the sandbox stays awake ([Sleep and wake](https://csakaszamok.github.io/p9m/0.29/sleep-wake/index.md)).

Each new sandbox also has a key of its own: **Download key** in its panel (API `GET /sandboxes/:name/ssh-key`; `POST` makes one for an SSH sandbox that has none yet), so nobody has to make or upload a key first. The **Connect…** recipe then reads `ssh -i ~/Downloads/<name>.key …`.

The name `shell` is reserved: an inner service with `p9m.subdomain: shell` gets no TCP address.

## Terminal in the browser

**Terminal** in a sandbox's panel opens a root shell in the sandbox in a new tab: nothing to install, no key. It wakes the sandbox if it is asleep, and keeps it awake while the tab is open. Inside, `docker` talks to the sandbox's own Docker. Only the sandbox's owner (and the admin) can open it, from the Purgatorium pages themselves (signed in; not with a token); at most 5 at once per user.

**Copying:** what you select is on the clipboard as soon as you let go of the mouse button; Ctrl+C copies a selection too, and interrupts when nothing is selected. Where a program takes the mouse (Claude Code, vim), select the way that program does, or hold Shift to select over it (not on a Mac). What a program copies itself reaches your clipboard too (Claude Code, tmux: the sequence OSC 52), and the top bar then says *Copied by the program*. The browser allows it only within seconds of your last key or click, and no program can read your clipboard. Any program in the sandbox can do it, so look at what you paste into a terminal elsewhere. It works without HTTPS too.

## Terminal in a container

The **Containers** tab of a sandbox's panel (not in Simple) lists the containers in the sandbox's own Docker: name, compose project and service, image, state (API `GET /sandboxes/:name/containers`). **Terminal** next to a running one opens the same browser terminal, in that container: as the container's own user (its `user:`), in its working directory, with that user's login shell (else bash, else sh). That is the way into an app that only has a console, e.g. Claude Code in a devcontainer.

Users have this terminal too, for their own sandboxes only, without the rest of the UI: `/sandboxes/<name>/terminal?container=<container>` on the users' address (signed out, it goes through sign-in and comes back). They also open it, and the logs, from the console's Advanced view, unless `USER_CONSOLE` takes that from them ([The console for users](https://csakaszamok.github.io/p9m/0.29/web-ui/#the-console-for-users)). With `&resume=<conversation id>&dir=/home/agent/workspace/<folder>` it runs `claude --resume <id>` in that folder, then leaves a shell: the link [`/p9m:teleport`](https://csakaszamok.github.io/p9m/0.29/claude-plugin/index.md) ends with. Only those two values, strictly checked (a UUID and a teleported project's folder), so a link someone sends can at most open a conversation in your own container, never run a command. The websocket takes the same session, same-origin only, at most 5 terminals per user. The rules are the terminal's above; closing the tab ends the shell and what runs in it (Claude Code keeps its conversations: `claude --continue` picks up again), unless the container keeps its terminal:

### Claude's questions, read aloud

The terminal can speak when Claude needs you: choose a voice at **Questions: silent** in its top bar. From then on this browser reads aloud what Claude asks at the end of its work, the questions of its question window, and that it waits for a permission. Pressing a key stops it. It is silent until you choose, works while the terminal's tab is open (it may be in the background), and the choice is there only when the browser has voices. The voices are the browser's and your system's own; some browsers send the text to their maker's service for some voices (in Chrome, those named *Google …*).

The `claude` container of the `claude-code` template does this: its image has a Claude Code hook for it, in `/etc/claude-code/managed-settings.d/50-p9m.json`. A container made from an older image has it when it is made again from the new one. Any program can speak too, by writing the notification sequence `OSC 777`: `printf '\033]777;notify;build;The build is done\007'` (inside `tmux`, such as the `claude` container's terminal, wrapped for it: `printf '\033Ptmux;\033\033]777;notify;build;The build is done\007\033\\'`).

### Work that goes on with the tab closed

In the `claude` container of the `claude-code` template, closing the tab ends nothing: Claude works on, and the next **Terminal** comes back to it, with the lines from before (the last 2000). After much output at once, scrolling up brings the last 5000. Two tabs show the same terminal. Typing `exit` ends it.

While something works there, the sandbox stays awake too, for at most 12 hours after the last terminal was closed (`SANDBOX_WORK_AWAKE`, [Settings](https://csakaszamok.github.io/p9m/0.29/configuration/index.md)); then, or once the work is done, its usual idle time runs and it falls asleep. Sleep ends what runs in the terminal; the conversation is kept (`claude --continue`).

*Works* means that something was written to the terminal in the last minute. Claude Code does that all the time it works and not while it waits for you. A command that says nothing for minutes, started without Claude, does not count; one that goes on writing, such as `top`, does.

Any container of yours can have this: give it the label `p9m.terminal: tmux` and have `tmux` in its image. Without `tmux` its terminal is an ordinary one. It runs in a `tmux` server of its own (`tmux -L p9m`), apart from yours. A container made before this version, or from a template without the label, gets it when it is made again with the label.

A container can also say itself that somebody uses it, when no request would show it: with the label `p9m.heartbeat: /path/of/a/file` the sandbox stays awake while its app goes on writing to that file (once every two minutes at least).

## App logs

**Logs** in a sandbox's panel opens, in a new tab, what the apps in the sandbox write: the last 100 lines of every container (time, service name; errors in red), then new lines as they come. A filter shows one service; Pause holds new lines, Clear empties the view. It does not wake the sandbox or keep it awake: a sleeping one says *asleep* with a **Start** button. With a token: `curl -N -H "Authorization: Bearer $TOKEN" https://p9m.example.com/sandboxes/p9m-shop/logs/stream`. At most 5 viewers per sandbox at once, which follow at most 100 containers together: with more, the status line says how many are not shown.
