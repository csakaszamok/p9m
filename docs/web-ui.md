# Web UI and sign-in

Purgatorium has a small web UI (`http://p9m.<HOST_DOMAIN>`, or `UI_HOST`) for creating and managing sandboxes without the API directly, alongside the REST API.

!!! note "For the users too, unless you close it"
    Users have the web UI too, for their own sandboxes ([The console for users](#the-console-for-users)), unless `USER_CONSOLE=false` leaves it to the admin. They get and use their sandboxes from Claude Code as well ([`/p9m:init`](claude-plugin.md)). On the users' own address a user who signs in sees only how to install the plugin and where the console is; the sign-in there is for approving `/p9m:init`, for the browser terminal of their own sandboxes' containers (the link [`/p9m:teleport`](claude-plugin.md) gives, see [Shell and logs](shell-and-logs.md)), for apps open only to signed-in people (see [App access](app-access.md)), and for the **Backups** page of their sandboxes (`/backups` on the users' address: turning backups on, and restoring one, see [Backups](backups.md)). With `USER_CONSOLE=false` a user's sign-in reaches no API either: users work with tokens. What follows is the admin's UI.

    The users have an address of their own, `sbx.<HOST_DOMAIN>` by default (`USER_HOST`, see [Configuration](configuration.md)): they sign in and approve `/p9m:init` there, and the web UI is on `UI_HOST` (with `USER_CONSOLE=false` the admin's only).

Two ways to sign in:

- **Admin**: a local account, set via `ADMIN_USER` / `ADMIN_PASSWORD`. Signs in with the "Administrator sign-in" form, which is there only with `ADMIN_LOGIN=on` (off by default: for emergencies), and sees every sandbox (Sandboxes + All sandboxes in the left menu). Everyday, the admin signs in with OIDC, from an address in `OIDC_ADMIN_EMAILS`.
- **Signed out for doing nothing**: after 30 minutes without a click, a key or a scroll (`SESSION_IDLE_TIMEOUT`), with a warning two minutes before; the account menu (the round button with your initials, top right) shows the time left under the account's name; the automatic refreshes of the list do not count, so a tab left open does not stay signed in.
- **Against guessing**: an address with 5 failed admin password sign-ins within 15 minutes has to wait 1 minute, then 2, 4… up to an hour after each further failure; after 30 failed admin passwords in an hour from all addresses together, the admin password is refused for everyone until the hour is over (OIDC still works). Failed OIDC sign-ins are only logged, never counted: a callback cannot be guessed, and a room behind one address (a workshop, an office) would lock itself out with a few wrong accounts. Every refusal is logged as `[login] <address>: …`, e.g. for fail2ban. The address is the one Traefik saw; the counts are kept in memory (a restart forgets them).
- **Everyone else**: OIDC (Google or any OpenID Connect provider). Configure `OIDC_ISSUER`, `OIDC_CLIENT_ID`, `OIDC_CLIENT_SECRET` and register the redirect URI `$PUBLIC_URL/auth/callback` (and the users' address's, `https://<USER_HOST>/auth/callback`, by default `https://sbx.<HOST_DOMAIN>/auth/callback`, too) with the provider — character for character (scheme, no trailing slash), under Google's *Authorized redirect URIs*, otherwise sign-in fails with `redirect_uri_mismatch`. Google accepts `http://` redirect URIs only for `localhost`, so with Google use an `https://` `PUBLIC_URL` (locally: a self-signed `*.lvh.me` certificate in `certs/` and `PUBLIC_URL=https://p9m.lvh.me`, see [HTTPS](https.md)). `OIDC_PROVIDER_NAME` labels the sign-in button (default `Google`). Signed-in users only see their own sandboxes.

`SESSION_SECRET` signs the session cookie — set it to a long random string; sessions issued under an old value stop working if it changes. **Sign out** ends the session of that browser at once, also for a copy of its cookie; other browsers stay signed in. Who is signed in is decided by a service of its own, `p9m-login` ([Security](security.md#the-login-service)): while it is down, signing in and the signed-in pages answer *Sign-in is not available* (`503`), and the sandboxes run, wake and sleep as before.

`OIDC_ALLOWED_DOMAINS` or `OIDC_ALLOWED_EMAILS` says who may sign in and create sandboxes (e.g. `example.com`): with OIDC on, `p9m-login` refuses to start without one of them (`docker compose logs p9m-login`), since with Google any Google account would get in. `OIDC_ALLOW_ANYONE=true` lets anyone with an account at the provider in, if that is what you want. An account not on the list is told so on the sign-in page; one taken off the list is signed out, and its tokens stop working, once `docker compose up -d` has given Purgatorium the new list. Each user may have `SANDBOX_QUOTA` sandboxes running at once (default 3, `0` = unlimited), guaranteed, and with `SANDBOX_QUOTA_MAX` more while the server has room to spare for the others' guarantees (*Running 4 / 3 · up to 10* beside **New sandbox**); asleep, deep-sleeping and archived ones are not counted, so letting a sandbox sleep frees its place, and the admin is not limited. At the limit a user can neither create a sandbox nor wake one, from sleep or deep sleep: its address shows *Running limit reached*, its address shows *Running limit reached* with the running sandboxes, and **Wake** in the panel lets the owner put one to sleep instead (`POST /sandboxes/:name/start` with `{"sleep": "<name>"}`). Purgatorium never puts a sandbox to sleep on its own. Running sandboxes' web addresses do not go through Purgatorium: they keep working while it is down; waking needs it, and so does a new connection to a TLS TCP address or a sandbox's Docker (an open one goes on). `SANDBOX_MAX_TOTAL` (default 200) caps the running sandboxes on the whole server, the admin's included (asleep ones take no place): when it is reached nobody but the admin can create one or wake one (*The server is full*). The sign-in page shows the sandbox places above the sign-in buttons (taken and free; `LOGIN_CAPACITY=off` hides them), and once signed in the app bar at the top does, on every page (e.g. *142 / 200 places*, the free ones on hover; orange from 90%, red when full). The **Overview** page shows the counts as cards: running of how many allowed, asleep, deep sleep and archived; for the admin the sandbox places used against the server limit (the admin's own sandboxes take places too), the host's CPU and memory (used now and reserved by running sandboxes), the disk use, a table per owner and a **Users** table. Users lists every account that has signed in (by e-mail; `admin` for the local admin): when it was last seen (a page load, at most every 10 minutes), its last sign-in and how many, its sandboxes now and created, and its last API use (its tokens); *no sandbox yet* marks someone who signed in but never created one. The rows are kept in `data/user-stats.json` until the admin deletes one (**Delete**: only the row; the account and its sandboxes stay). **Sign everyone out**, above the table, ends every sign-in to Purgatorium, the Hub and the apps, the admin's own too; access tokens keep working. Only the admin sees them (`GET /users`, `DELETE /users/:account`).

Users get their tokens from Claude Code: each `/p9m:init` approval makes one for that sandbox only, valid 90 days, in the project's `.p9m` folder. From **Settings → Access tokens** in the left menu (`/settings/tokens`), the admin can mint a personal access token (`p9m_…`) for agents to use as `Authorization: Bearer p9m_…`; the token acts as the admin for the API. The full token is shown once, at creation. Tokens can be set to expire in 30 days, 90 days, or never. The page lists every account's tokens, and the admin can revoke any of them, e.g. one a user lost: users cannot.

A token can also be limited to one sandbox (**Access** in the dialog, or **Token for this sandbox…** on a sandbox panel's **Access** tab). Such a token lists and opens only that sandbox, and can start, stop and restart it and change its sleep times; it cannot create or delete sandboxes or manage tokens (403), and any other sandbox answers 404. Deleting the sandbox leaves the token in place: if you restore the sandbox, it works again.

With such a token an agent can deploy and update apps in the user's sandbox: the Purgatorium API gives it the sandbox's Docker client certificates, and the `docker` command line reaches the sandbox's own Docker daemon (or, in a sandbox from the `portainer` template, the Portainer API). Step by step: [agent guide](agent-guide.md).

## Layout

The signed-in pages look like a cloud console. The **app bar** on top has the menu button (☰), the name and logo, a search field, the server's places, the GitHub card (the repository, its stars and forks, the version; not on a phone), the light / dark switch and the account menu (Simple | Advanced, About, Sign out). The **left menu** lists Overview, Sandboxes, All sandboxes (admin) and, under *Settings*, Access tokens, SSH keys and mTLS certificates; ☰ folds it to icons, remembered in that browser, and on a phone it slides in over the page. On a sandbox list the search filters the list as you type; on another page Enter opens *My sandboxes* filtered by what you typed (`/?q=…`). Clicking a sandbox (or Enter on its name) opens its details as a page of their own, in place of the list, its name in the breadcrumb: the tabs, and beside the open one its CPU, memory and disk use, its sleep times, warnings and last backup (below it, on a narrower screen). **← Back**, Esc, the breadcrumb's first part and the browser's own Back give the list again, filtered and scrolled as it was; when something you typed is not saved, it asks first. Going to another page of the console, reloading or closing the tab then makes the browser itself ask (a few phone browsers do not). The page has an address of its own, `/?open=<name>` with the full name (`/?open=p9m-shop`; `/admin?open=…` in *All sandboxes*), which can be reloaded, bookmarked and sent to someone who may see that sandbox. The terminal and log pages keep a bar of their own, without the menu.

Click a column's head to **sort** a table (the sandbox lists, the Overview's tables, access tokens, SSH keys, certificates): a second click turns the order round, a third gives the original one back. Sizes, counts and past dates start with the largest or newest, names with A, *Sleeps in* and *Expires* with the soonest; rows without a value come last, and *CPU · Mem* sorts by CPU. The choice is remembered for each table in that browser. The Audit log stays newest first.

**Several sandboxes at once:** tick them in the list (the box in the head ticks all that are shown), and **Wake**, **Sleep**, **Deep sleep** and **Archive…** appear above it. Each does what the same button on a sandbox's own page does. A number on a button means that it is only for some of the ticked ones: a running sandbox is not woken, a locked one that sleeps neither. Archive asks first and names them all. At most three run at a time, so keep the page open until it is done; what failed stays ticked, with the reason above the list. Archived ones are deleted for good [one by one](archive.md#deleting-an-archive-for-good).

A **long list** shows its first 20 rows, and **More (57)** under it shows 20 more with each click; 25 rows or fewer are all shown. A new sort or filter starts at 20 again. Shown wherever they stand: a sandbox being made, a ticked one, one you had open last and one with a warning, a container in trouble, a flagged image, and a key, token or allowed address added since the page was opened. The Backups page and the owner's Outgoing traffic page have one **More** for all the rest, which reads **Less** once open.

## Titles

A sandbox's name (`k3x9q2`) comes from Purgatorium and never changes: its addresses, commands and backups go by it. So that you need not remember it, give the sandbox a **title**: *Webshop, test*. Write it in **New sandbox**, or on the sandbox's page under **Details → Title**, where its owner or the admin changes it or takes it away at any time. Nothing restarts.

The title stands before the name in the lists, on the sandbox's page and in the questions before archiving or locking it; the search finds it, and the **Name** column sorts by it. It is one line of at most 60 characters, in any language, and two sandboxes may have the same one. It stays while the sandbox sleeps, and goes with its backups, copies and archive; a restore in place keeps the title of now. [`/p9m:init`](claude-plugin.md) gives a sandbox that has none the name of the project's folder.

## Simple and Advanced

The account menu has a **Simple | Advanced** switch, remembered for the admin (starting in Advanced). Simple is for when you only want apps online: the left menu shows *Sandboxes* only (and *All sandboxes* for the admin); the list shows the name, status, *Sleeps in* and age; a new sandbox asks for a template only (Purgatorium names it); a sandbox panel has **Wake** or **Sleep**, an **App ports** tab (the web address of each app and **Let your agent deploy…**: the Claude Code plugin or a zip for other agents, the same window as in Advanced, which adds its **Options**), the **Outgoing** ([firewall](egress.md)) and **Keys** ([tokens the sandbox never has](keys.md)) tabs, and a **Details** tab (when it last ran, the sleep times, warnings, the sandbox's [backups](backups.md) while they are set up on the server, archiving). Advanced shows everything: Overview, tokens, SSH keys, certificates, the Terminal and Logs, and the Containers, Access, Files, Resources and Registry tabs. For the admin Simple only hides: what the account may do is the same in both, and the API and MCP do not change. `PUT /me/view` with `{"view": "simple"}` or `{"view": "advanced"}` sets it; `GET /me` returns it as `view`, and whether the account may switch as `view_switch`.

## The console for users

Users, too, sign in on `UI_HOST`, so that they can create a sandbox without any coding agent. `USER_CONSOLE` in `.env` says how much of the web UI they have: `advanced` (the default) all of it for their own sandboxes, `true` only its Simple view, `false` nothing.

With `USER_CONSOLE=advanced` they start in the Advanced view, and may switch to Simple in the account menu (**View: Simple | Advanced**), as the admin does; the choice is kept for the account. Their browser session may call what their own access token may, on their own sandboxes only, checked by the same code: the terminal and the logs (in the console itself, not on the users' address), the Files, Containers and Registry tabs, the Overview of their sandboxes, their access tokens and SSH keys. Another's sandbox is as a missing one. What only the admin may do stays the admin's: All sandboxes, the Audit log, Settings → Outgoing traffic, private addresses and the gateway, host folders, app names, the disk limit, the users. As with `true`: only on `UI_HOST`, a change only from Purgatorium's own pages, and never the Docker keys in a sandbox's details (`include_keys`). `/mcp` still takes only tokens.

With `USER_CONSOLE=true` they see the Simple view of their own sandboxes, and cannot switch to Advanced:

- create a sandbox (from a template; Purgatorium names it), within the same limits as ever (`SANDBOX_QUOTA` and the rest);
- wake it, put it to sleep or into deep sleep, change its sleep times, archive it, and [delete an archived one for good](archive.md#deleting-an-archive-for-good);
- lock and unlock it;
- open its apps, and **Let your agent deploy…**;
- see and remove a [Claude login stored in it](claude-desktop.md);
- its [backups](backups.md), as on their own Backups page;
- make and revoke their own [client certificates](#certificates), and invitation links to one.

There is no terminal, log, file, token or SSH key in it. This is checked on the server, not only hidden: a user's browser session may call only what this view needs, and any other API call answers 403. Their access tokens are not affected.

The users' own address (`USER_HOST`) stays as it is, with its own sign-in. The OIDC provider needs `$PUBLIC_URL/auth/callback` registered, which the admin's sign-in uses already. Restart Purgatorium after changing it (`docker compose up -d`).

## Certificates

With client certificates a stolen password alone opens nothing: the console, the Hub and the sandboxes' apps then also need a certificate on the device. Nothing needs one until the admin turns it on. From the first certificate on, though, a browser that has one of this server may ask which one to use, at every address of it; a browser without one shows nothing.

**Settings → mTLS certificates** (`/settings/certificates`) lists yours, and for the admin everyone's. **+ New certificate** asks whom it is **For**. *A device of a user* opens everything; the admin can name another user. *A guest*, such as a customer, opens the apps of one sandbox and nothing else ([With a certificate](app-access.md#with-a-certificate)). *A program or an agent* works in one sandbox ([Programs](#programs)). There are two ways to get it onto the device:

- **Invitation link:** open the link on the device. It shows the steps for Windows, Mac, iPhone and Android, and gives the certificate with its password. It works once, within 24 hours, also while the server asks everyone for a certificate, and needs HTTPS (an `https://` `PUBLIC_URL`). While [nobody is let in without one](#let-nobody-in-without-one), it opens at an address of its own, `https://invite.<HOST_DOMAIN>`. A preview of the link in a chat program does not use it up. Whoever opens it first can take the certificate, so send it in a private message to that person only. If somebody says that their link was used already, and not by them, revoke the certificate it gave. **Open invitations** lists the links that nobody has used, with **Cancel** for each.
- **Create a file:** it gives, once, a `.p12` file and its password. Open the file on the device, and type the password there.

Purgatorium keeps neither the file nor the password. Users who may sign in to the console (`USER_CONSOLE`) make their own, for others the admin does. While the server asks everyone for a certificate, a user's first one comes from the admin.

A **green shield** beside the account button says that this browser came with a valid certificate of yours, whether or not the server asks for one: click it for the certificate's name and its last day, on the line *Client certificate (mTLS)*. It turns yellow 30 days before that. No shield: the browser came without one (close it completely after installing one, so that it asks).

On an iPhone only Safari can use a certificate, on Android Chrome can and Firefox cannot. Firefox on a computer has its own list of certificates, in its settings.

A certificate is for one device of one user, and is valid for a year. A user has at most 20 at a time, open invitations included. **Revoke** ends one for good, at once, for a lost device for example. One for a guest or a program in a sandbox ends when that sandbox is removed, and so do its open invitations. While the server asks everyone for a certificate, a terminal and a followed log that were opened with it end within 10 seconds, and in the [strict mode](#let-nobody-in-without-one) SSH too. A connection that a page of an app keeps open itself (a WebSocket) stays until the page is closed. A personal access token can neither make nor revoke one, nor an invitation.

**Two accounts on one computer** (two browser profiles, for example) need a certificate each: one counts only for the user it was made for. Install both. Chrome and Edge on Windows and Mac use the computer's list, so every profile sees both, and the browser asks which one to use: in each profile choose that of the account you sign in with there. The browser remembers it until it is closed. If you chose the wrong one, the sign-in page says whose it was: close all windows of the browser and open the page again.

**Whether the server asks for one** is a single setting of three levels, on **Settings → mTLS certificates**: **Do not ask for a certificate**, **Ask everyone for a certificate**, and the stricter **[Let nobody in without one](#let-nobody-in-without-one)**. The page shows which one is on, and asks before it changes.

**Turning it on** needs [HTTPS](https.md) with an `https://` `PUBLIC_URL`, and works only in a browser that has a certificate of the admin's own, so that you do not lock yourself out:

1. Make a certificate for yourself, and put it on this device.
2. Close the browser completely and open the console again over HTTPS. The browser asks which certificate to use: choose that one.
3. On **Settings → mTLS certificates** choose **Ask everyone for a certificate**

Give everyone who opens the console, the Hub or an app a certificate before that. For somebody without an account here, such as a guest of an `invited` app, the admin makes one with their e-mail address as the **User**. From then on, without a valid certificate every page says *This server asks for a certificate*:

- **The console** (`UI_HOST` and `USER_HOST`) **and the [Hub](hub.md):** a sign-in, a page and a terminal count only with a certificate of the same user.
- **An app that is not public** opens only with its viewer's own certificate, besides the sign-in.
- **A public app** opens with any valid certificate of this server, but one for the apps of a sandbox only in that sandbox. It is not open to the world while this is on.
- **A sleeping sandbox** is not woken by somebody without a certificate.

So these stop working for a program that has no certificate: every access token (below), a webhook or an API call to an app, the Hub's feeds in a reader, and an [app ticket](app-access.md#from-an-agent-a-script-or-ci) opened with `curl`. `curl` and many programs can be given one (`curl --cert`). An app's page that calls another app from the browser gets no answer either: browsers show no certificate in such a request, unless it is sent with credentials and needs no preflight. An app never sees the certificate.

- **Port 8081 is no way round it.** A browser cannot sign in there while it is on, not on the server either, and a script there that sends `ADMIN_TOKEN` to it has to use the `https://` address, with a certificate.
- **Programs need one too:** an access token and `ADMIN_TOKEN` count only with a certificate of the same user (`ADMIN_TOKEN`: the admin's), in the API, in MCP and in the Claude Code plugin. The [registry](agents.md) takes any user's certificate, besides the sign-in, and a program's with a sign-in of its own sandbox; also for the images that `REGISTRY_PUBLIC_PULL` lets anyone pull.
- **Inside a sandbox** its programs have no certificate. They reach the registry without one, and the API with a token limited to that same sandbox, at the console's own address. Any other token needs one there too.
- **Not covered:** SSH, and the TCP addresses of sandbox ports (`…-tcp`). A sandbox's Docker address (`…-docker`) has certificates of its own. A single-use link (an invitation, a project's `.p9m` folder) works without one. The [strict mode](#let-nobody-in-without-one) asks for one at SSH and the TCP addresses too, and closes the rest, but an invitation.
- **What cannot show one stops:** Purgatorium as a connector in claude.ai, and `p9m sbx`. The [Claude desktop app's menu item](claude-desktop.md) on Windows sends the certificate that is installed on the computer.

### Let nobody in without one

While the server only asks for a certificate, a stranger still reaches its sign-in page, which then refuses. In the **strict mode** a device that has none, or an expired one, gets no further than Traefik: `https://` addresses end the connection, and `http://` ones only send on to `https://`. So what Purgatorium's own code gets to see comes from devices with a certificate of this server only; one that was revoked is refused there ([Security](security.md#strict)).

Turn on **Ask everyone for a certificate** first, and let everybody try it. Then choose **Let nobody in without one** on the same page. More stops then than above:

- **SSH and the other `…-tcp` addresses without a certificate**, open connections at once. With yours, or with one for [a program](#programs) in that sandbox, they open: **Connect…** in the sandbox's panel shows the commands. On Windows the [SSH script](shell-and-logs.md) and the [Claude desktop app's menu item](claude-desktop.md) take yours from Windows' own list: get both again if they are from a version before 0.29.8. SSH to the server itself goes on as before;
- **the `…-docker` addresses**, with a certificate too. `docker` and `docker compose` from your computer work [at another address](agents.md#docker-with-a-client-certificate) with your certificate;
- **an invitation link made before you turned this on**, on a device that has no certificate yet: cancel it and make a new one;
- **whatever cannot show a certificate:** claude.ai's connector, webhooks from outside, a feed reader, a visitor of a public app;
- **a sandbox that calls another sandbox's app** at its public address;
- **`/p9m:init`** and the zip of **Let your agent deploy…**, and with them every way to a sandbox's Docker keys: [**Connect a project**](agents.md#docker-registry-export) in that window takes their place, and gives the project a certificate too.

It cannot be turned on while other machines reach a port of Purgatorium past the check, for example `8081` with `P9M_API_BIND=0.0.0.0`: the message names the port. **Ask everyone for a certificate** on the same page goes back to only asking, and **Do not ask for a certificate** turns both off. If no certificate works any more, the way back in is the one [below](#programs), on the server.

### Programs

On **Settings → mTLS certificates → + New certificate** choose **A program or an agent** and its sandbox, then **Create a file**, and download the `.pem` file (the page of an [invitation link](#certificates) gives it too, for who has no such page): the certificate and its key, without a password. It counts only in that sandbox:

- in the API and MCP with an [access token](#access-tokens) **limited to that sandbox**, which has to be one of the sandbox's owner, as the certificate is;
- in the registry with such a token or the sandbox's registry password: what may be pulled and pushed is as without a certificate;
- it opens the sandbox's `public` and `certificate` apps;
- it opens the sandbox's [Docker](agents.md#docker-with-a-client-certificate) at its `…-docker-tcp` address, without other keys;
- in the [strict mode](#let-nobody-in-without-one) it opens the sandbox's SSH and its other `…-tcp` addresses, where the service's own login still follows.

It opens no console, no Hub and no other sandbox, and no other token counts with it. A program that needs more, such as a script with `ADMIN_TOKEN` or a token for all your sandboxes, needs the `.pem` of a user's certificate: make one for *a device of a user*, and open **For a program** under the file. Whoever gets that one and the token can do all that the user can.

Keep it as a secret, readable by its user only (`chmod 600`), one file for each program, so that one can be revoked alone.

| Program | How |
|---|---|
| `curl`, scripts | `curl --cert program.pem -H "Authorization: Bearer p9m_…" https://p9m.example.com/sandboxes` |
| The Claude Code plugin | Save it as `.p9m/client.pem` in the project (in the strict mode **Let your agent deploy… → Connect a project** puts it there) |
| MCP | `scripts/mcp-stdio.mjs` with `P9M_CERT=/path/to/program.pem` ([MCP](mcp.md)) |
| `ssh`, `psql`, `redis-cli` in the strict mode | Save it as `~/client.pem`; **Connect…** in the sandbox's panel has the commands |
| `docker login`, `pull`, `push` | Save it twice, as `client.cert` and as `client.key`, in `/etc/docker/certs.d/registry.example.com/` (with the port, `registry.example.com:8443`, where it is not 443) on the machine with the Docker engine (rootless: `~/.config/docker/certs.d/…`; Docker Desktop: `~/.docker/certs.d/…`, then restart it) |

On Windows neither the `curl.exe` of Windows nor Git Bash's can use the file (`curl --version` says `Schannel`): use the `curl` of WSL, or a program of your own. Python reads it with `load_cert_chain('program.pem')` of an `ssl` context, Node's `https.request` takes the file's text as both `cert` and `key`.

Docker shows one certificate for each registry. So a computer whose Docker pushes to several of your sandboxes needs a user's certificate there.

**The way back in**, when no certificate of yours works any more: on the server, in the install directory,

```bash
docker compose exec p9m-executor node /app/scripts/certificates.mjs off
```

The password is then enough again, and the certificates stay as they are.

## Light and dark

The pages follow the device's light or dark setting until the account chooses one with the sun / moon button in the app bar; the choice is remembered for the account, so it holds on any computer. The sign-in page, before anyone is signed in, always follows the device. The page shown while a sandbox wakes up, the error pages, the terminal and the log view stay dark. `PUT /me/theme` with `{"theme": "light"}`, `"dark"` or `"system"` sets it; `GET /me` returns it as `theme` (`null`: the device decides).

## App names

A **VM (no Docker)** sandbox ([the `sysbox-vm` runtime](runtimes-templates.md#the-sysbox-vm-runtime-vm-no-docker)) has a **Ports** editor on its **App ports** tab: a row a port, with the port the app listens on in the machine, the name of its address, the type (`http`, or `tcp` for a TCP address too, which needs no sign-in) and who may open it (*Invited* asks for whom). **Save** applies them to a running sandbox at once; a wrong row is named in the error, and nothing changes. Its panel has no Containers tab, its Files show `/etc` too and no Volumes, and **Let your agent deploy…** is not offered. In the **New sandbox** form, choosing a VM runtime sets the template to `empty`.

On a sandbox panel's **Details** tab, the admin grants **App names**: names without the sandbox prefix (`shop`) or patterns (`shop-*`), comma-separated. An app whose `p9m.subdomain` one covers also answers there, and the **App ports** tab adds an *also at* link. A refused name is named in the error, and nothing changes. The owner sees them read-only. See [Names without the sandbox prefix](networking.md#names-without-the-sandbox-prefix).

## Host folders

The admin can mount folders of the host into a sandbox, e.g. a shared data folder, when `HOST_MOUNT_ROOTS` lists where they may come from (e.g. `HOST_MOUNT_ROOTS=/srv/shared`; see [Configuration](configuration.md)). On a sandbox panel's **Resources** tab, **Host folders** lists them, with **Remove** for each, and a form to add one: the host folder (at or under one of the roots), where it appears in the sandbox (empty: `/mnt/<last part of the host path>`) and **read-only**. The folder is mounted into the sandbox container, by its path below the root in `HOST_MOUNT_ROOTS` that holds it (the widest one: a folder of the list inside another one is mounted from the wider one), so the apps in the sandbox's own Docker can bind it from there too (e.g. `/mnt/shared:/data`). Over the [API](api.md) a new sandbox can have its folders from its start (`mounts`), by the same rules. On your own computer, [`p9m sbx .`](local-folder.md) does all of it for the folder you are in.

Adding or removing one recreates the sandbox container, after a confirmation: a running sandbox restarts (its apps are unreachable for a few seconds), an asleep one stays asleep, one in deep sleep gets the change when it wakes. Each folder is looked at first, and with a refusal nothing changes and nothing restarts. A host folder that does not exist is not created: the panel says so. So with a folder behind a symbolic link that is an absolute path or leads out of its root (a relative one Docker may just not find): mount the folder the link leads to, at or under a root. A relative link that stays inside the root works. A folder with a disk mounted somewhere below it is refused, since the sandbox would not see the disk: name that folder in `HOST_MOUNT_ROOTS` instead of the wider one, and the other folders one by one, and it is mounted whole. If a mounted folder is gone or became such a link later, a running sandbox runs on, but its mounts cannot be changed and it does not start again until the folder is back or unmounted. If several are, stop the sandbox and unmount them one by one. A root's folder that you rename and make anew is seen by new mounts only once no running sandbox has a folder of that root. A folder that is, holds or is inside `opt/sandboxes`, Purgatorium's own folder, its local backups, or Docker's or containerd's folder or socket is refused. A sandbox that has one from before 0.25.0 keeps it until its container is made anew, which then fails: a visitor sees only the waiting page, **Wake** and the log of `p9m-executor` say why. Remove the folder, and the sandbox works again with its data. Removing any folder of such a sandbox also removes its others that are no longer allowed, and the page names them. The target cannot be `/`, a system directory (`/etc`, `/usr`, `/proc`, `/dev`, `/run`…) or on, above or under one of the sandbox's own mounts (`/var/lib/docker`, `/opt`, `/root`, `/home`, `/srv`, …). The mounts are kept in the sandbox's compose file (and its `p9m.mounts` label), so they survive sleep, deep sleep and upgrades.

**A mount gives whoever owns the sandbox that host folder**, as root, and every app and agent in it: mount read-only what they need not change, and only what they may see.

**A new read-write folder is taken only where the host mounts it `nosuid,nodev`**, whatever the sandbox's runtime: without these options programs in the sandbox could get rights on the host. That counts for a mount added here and for a root's folder that the runtime's file mounts into any service of the sandbox; a disk mounted below the folder needs the options too. The rule covers the path that is looked at: the same folder reached by another path on the host has that path's options. It is checked when the folder is added: after a change of disks or mounts on the host, run `check-host.sh` again. In `/etc/fstab`:

- **A plain folder:** a self-bind, then `sudo mount /srv/shared`.

  ```
  /srv/shared /srv/shared none bind,nosuid,nodev,nofail,x-systemd.before=docker.service 0 0
  ```

  With `nofail` the host starts also when this mount fails, and the last option makes Docker wait for the mount. After a failed one the folder is a plain one again: sandboxes that have it still start, and `check-host.sh` warns about it.

- **A folder that is a mount of its own** (a disk, an NFS share): add `nosuid,nodev` to the options of its line, then `sudo mount -o remount /srv/shared`.
- **Disks mounted below it:** each needs the options on its own line. A self-bind of the folder above them does not pass its options on to them; write it with `rbind` in place of `bind`, else the host no longer sees those disks under the folder.

Elsewhere, add it read-only. If running sandboxes already have a folder of that root, the new options count only once none of them runs. Folders a sandbox has already stay as they are, writable ones too; [`check-host.sh`](install.md) names what is not mounted so under `HOST_MOUNT_ROOTS`. Docker Desktop is left out: its VM has no other users.

The owner can list them through the API (`GET /sandboxes/:name/mounts`); only the admin adds or removes them, on the **Resources** tab (in Simple, **Details** lists them). With `HOST_MOUNT_ROOTS` unset no mount can be added; ones already there stay until the admin removes them. API: `GET`, `POST` and `DELETE /sandboxes/:name/mounts` (see [API](api.md)), over MCP `list_sandbox_mounts`, `add_sandbox_mount` and `remove_sandbox_mount`.
