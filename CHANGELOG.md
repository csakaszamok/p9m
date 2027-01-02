# Changelog

All notable changes are listed here. Versions follow [semantic versioning](https://semver.org/); before 1.0, a minor version may change behaviour.

## [Unreleased]

Take this version's `docker-compose.yml`: the service of the keys has two volumes now, and without them keeps nothing. The tokens given on the **Keys** tab until now were in memory only: give them again after the upgrade, this time for good.

### Added

- **Keys: one list for all your tokens and passwords,** under Settings → Keys. Besides GitHub and other p9m servers now **any web service** with a token: give its address, and tick which of your sandboxes may use it. The sandbox asks `http://keys.p9m/web/<name>/`, and Purgatorium puts the token on outside. What is no web API, such as a database password, can be there too; that the sandbox gets to see, and the page says so. See [Keys](docs/keys.md).

### Changed

- **Keys stay after a restart and an upgrade:** they are kept encrypted on the server's disk, no longer in memory only.
- **A sandbox's Keys tab shows your keys with a tick at those it may use.** In the API `/keys` and `/sandboxes/:name/keys/:id` take the place of `/sandboxes/:name/keys/github` and `/sandboxes/:name/keys/p9m/:entry`; in the audit log `keys.add`, `keys.change`, `keys.remove` and `keys.use` that of `keys.github.set`, `keys.github.remove`, `keys.server.set` and `keys.server.remove`.

### Fixed

- **A client certificate for another p9m server can be given:** until now every one was refused, with the message that the service does not answer.
- **Scrolling back in the terminal of the `claude` container has every line again:** of much output at once (thousands of lines) the browser had only the last screen. Scroll up, and the last 5000 lines are there. Close the terminal's tab and open it again once after the upgrade.

## [0.29.18-preview] - 2027-01-02

A new sandbox is there within seconds, also with Claude Code, there are two templates instead of seven, and the browser terminal can read Claude's questions aloud. Before the upgrade look at `DEFAULT_TEMPLATE` in `.env`: if it names a template that is gone, change it (see *Fewer templates*).

### Added

- **The browser terminal can read Claude's questions aloud:** choose a voice in its top bar. It is silent until you do. See [Claude's questions, read aloud](docs/shell-and-logs.md#claudes-questions-read-aloud).

### Changed

- **A new sandbox is there within seconds, also with Claude Code in it:** the New dialog no longer waits until the template's images are downloaded and unpacked, which can take minutes. The sandbox can be used at once, and its page says what is still on its way, and since when. It does not fall asleep meanwhile, and goes on after a restart of Purgatorium. In the API this is `stack_in_background: true`; without it a create waits, as before.
- **Fewer templates:** a new sandbox starts from `empty` or `claude-code`. `claude-code` is now the slim image, until now `claude-code-minimal`: a download of about 290 MB instead of 780, which on `gvisor` is unpacked far sooner. Portainer and the TCP demo are [examples to start in a sandbox](docs/runtimes-templates.md#what-used-to-be-a-template) with a password of your own, and the docs say how to add ECC to Claude Code. Sandboxes made from a removed template work on, and their backups and copies stay good. If `DEFAULT_TEMPLATE` in `.env` names one (`portainer`, `tcp-demo`, `claude-code-minimal` or `claude-code-ecc`), change it: until then a create that names no template is refused, and the message says what to set. `starter` is no longer listed; a create can still name it.

### Fixed

- **The time left until you are signed out is in the top bar again**, beside the button with your initials. Since 0.21.2 it was only inside that button's menu.
- **Accented letters in the terminal of the `claude` container:** typed ones are shown right, and Backspace removes them whole. Until now half of one could stay in what you typed. New sandboxes have it.

## [0.29.17-preview] - 2027-01-02

Claude goes on working when you close the browser, selecting in the browser terminal copies, and a sandbox uses a GitHub token, or another Purgatorium server, without having the token. Take this release's `docker-compose.yml`: it has one more service.

### Added

- **A sandbox can have a title:** what you call it, up to 60 characters in any language, shown before its name in the lists, on its page and in the questions, and found by the search. Give it in **New sandbox**, or on its page under **Details**, any time; nothing restarts. It is optional, and addresses, commands and the API go by the name as before. It stays with the sandbox asleep, in its backups, copies and archive. `/p9m:init` gives one that has none the project folder's name. In the API it is `title`, set with `PUT /sandboxes/:name/title` (`set_sandbox_title` over MCP) ([Titles](docs/web-ui.md#titles)).
- **Git in a sandbox works with private GitHub repositories, with a token the sandbox never has:** the sandbox's owner gives a fine-grained token on its new **Keys** tab, for the repositories they name, and Purgatorium puts it on outside the sandbox. Nothing in the sandbox can read it. For each repository the owner chooses reading, or reading and pushing; before you allow pushing, protect the main branch at GitHub, as Purgatorium does not look into a push. The token is kept in memory only, so it is given again after a restart of Purgatorium ([Tokens the sandbox never has](docs/keys.md)). Take this release's `docker-compose.yml`: it has one more service, `p9m-keys`.
- **A sandbox works with a sandbox on another Purgatorium server, with a token it never has:** on the same **Keys** tab the owner gives the server's address and an access token that is limited to one sandbox there, for as many servers as they need. A program or an agent in the sandbox then uses its API and MCP at `http://keys.p9m/p9m/<name>`. Any other token is refused, and so is a server with a private address. What the token opens, every program in the sandbox can use ([Another Purgatorium server](docs/keys.md#another-purgatorium-server)).
- **Claude goes on working when you close the browser:** in new sandboxes of the Claude Code templates the browser terminal keeps what runs in it. The next **Terminal** comes back to the same place, and the sandbox stays awake while Claude works, for at most 12 hours with nobody there (`SANDBOX_WORK_AWAKE` in `.env`; `off` turns the staying awake off). Any container gets the same with the label `p9m.terminal: tmux` and `tmux` in its image ([Work that goes on with the tab closed](docs/shell-and-logs.md#work-that-goes-on-with-the-tab-closed)). Take this release's `docker-compose.yml` to change the setting.
- **Selecting in the browser terminal copies:** the text is on the clipboard when you let go of the mouse button, without Ctrl+C. What a program copies itself arrives there too, so selecting in Claude Code works without Shift; until now it was lost without a word. No program can read the clipboard ([Terminal in the browser](docs/shell-and-logs.md#terminal-in-the-browser)).

### Changed

- **A sandbox outlives its template:** one made from a template Purgatorium has removed since can still be restored as a new sandbox, brought back on a new server and copied, with all its apps and data. The new sandbox shows the `empty` template. Until now this was refused ([Backups](docs/backups.md)). No template is removed in this version.
- **A removed template says what to take instead:** a create that asks for one, and `DEFAULT_TEMPLATE` in `.env` with its name, now get that in the message instead of *Unknown template*. For `DEFAULT_TEMPLATE` the log says it at start too.

### Fixed

- **A restored or copied sandbox shows its Portainer password:** one restored as a new sandbox, or copied, now shows in its panel the passwords its template generated, the ones that work in its data, with its own address. Until now it showed none. A copy for another user does not show them, since they still open the source, and `unpack` says so ([Copy a sandbox](docs/copy-sandbox.md#what-does-not-come-with-it)). A backup or copy without them says so too.

### Security

- **On Windows, `p9m` in the Command Prompt (cmd)** no longer runs a file of the folder you are in when it is typed in quotes, and `p9m sbx .` warns you of a `p9m.cmd` there: the fix of 0.28.1, whose entry says more.

## [0.29.16-preview] - 2027-01-01

Metrics for Prometheus with a dashboard for Grafana, and copying out of the browser terminal with Ctrl+C. Take this release's `docker-compose.yml`.

### Added

- **Metrics for Prometheus:** `GET /metrics` gives how many sandboxes run and sleep, the CPU, memory and disk they use, how long creates and wakes take, and how many connections the egress firewall refused. It is off until you set `METRICS_TOKEN` in `.env`, and only that token opens it. A scrape wakes no sandbox and keeps none awake. The sandboxes' names are in it only with `METRICS_SANDBOXES=true` ([Metrics](docs/metrics.md)). Take this release's `docker-compose.yml`.
- **A Grafana dashboard for these metrics:** one look says whether something needs attention, and below it are the sandboxes by state, how full the server is, how long wakes and creates took and what failed. Import it into your Grafana, or run one beside Purgatorium with the example in the docs; Purgatorium starts none by itself ([A dashboard in Grafana](docs/metrics.md#a-dashboard-in-grafana)).

### Fixed

- **Copying out of the browser terminal:** with something selected, Ctrl+C copies it instead of stopping the program; with nothing selected it stops the program, as before. Over a program that uses the mouse, such as Claude Code, hold Shift while you select; the terminal's top bar says so. It works without HTTPS too. On a Mac Cmd+C copies, as before.
- **The Outgoing tab lists no more names there is nothing to allow for:** a container's name on a network inside the sandbox, such as `db.shop_default`, waited there with an **Allow** button when that container was not running. It is still refused, as before, and no longer waits; so are the extra lookups `apt` makes. Lines already there go with **Refuse**.

## [0.29.15-preview] - 2026-12-31

A script to measure how fast a sandbox is on your server. Purgatorium itself works as before.

### Added

- **A script that measures how fast a sandbox is inside:** `scripts/sandbox-bench.sh` tries the CPU, the memory, the network, the disk and a database in a new, empty sandbox and in plain Docker beside it, with the same limits, and prints both ([How fast a sandbox is inside](docs/sandbox-speed.md)).

## [0.29.14-preview] - 2026-12-30

A new sandbox is ready sooner on a server with hard disk limits. Elsewhere nothing changes.

### Changed

- **A new sandbox with a hard disk limit is ready sooner:** its limit is set while the containers beside it start, not after them. The sandbox itself still starts only once the limit is there; a limit that could not be set in time is set before the start, as until now. `p9m-quota` also runs far fewer small programs for each new sandbox.

## [0.29.13-preview] - 2026-12-30

Apps in new sandboxes on `gvisor` send their visitors more in the same time. Nothing changes for the sandboxes you have already.

### Changed

- **Apps on `gvisor` send their visitors more in the same time:** the networks inside a new sandbox take packets of up to 65000 bytes instead of 1500, which gVisor passes on slowly. In our measurements a download from an app was 1.2 to 1.4 times as fast, and two containers talked to each other about 5 times as fast; short answers, databases and what a container uploads elsewhere are as before. Sandboxes you have already keep their networks as they are, and one without the egress gateway gets 1500 as before ([The `gvisor` runtime](docs/runtimes-templates.md#the-gvisor-runtime)).

## [0.29.12-preview] - 2026-12-30

A new sandbox is ready sooner, and a server with many sleeping sandboxes from before 0.29.10 gets faster by itself after the upgrade. Take this release's `docker-compose.yml`.

### Changed

- **A new sandbox is ready sooner:** its containers are made at the same time instead of one after another, also at a wake from deep sleep. On `gvisor` and `kata` its name service starts beside its egress gateway, and the sandbox itself still starts only after both; sandboxes you have already keep their order. The answer to a create without a starter stack no longer waits for the container that brings its web addresses: they come up a moment after it, and if that container cannot start, the log of `p9m-executor` says so and Purgatorium starts it again within minutes.
- **The log says where a create's time went:** the line `[create] … made in …` of `p9m-executor` has the parts of `compose up` too.

### Fixed

- **Sleeping sandboxes from before 0.29.10 no longer keep the server slow:** Purgatorium gives them new containers by itself after the upgrade, in the background, and they sleep on. Until now each kept its old ones, which Docker is slow to list, until its next deep sleep. As at a deep sleep, volumes are kept and what was installed into the container itself (`apk add`) is not ([Containers from before 0.29.10](docs/deep-sleep.md#older-containers)).
- **An upgrade no longer puts off deep sleep:** the time counts from when a sandbox last ran, also when the upgrade made its containers anew. Until now it began again, so after frequent upgrades sandboxes that nobody used never got there.
- **A visit just as a sandbox goes into deep sleep** waits until it is down, then wakes it. Until now the two could meet, and the wake failed.

## [0.29.11-preview] - 2026-12-30

Sandboxes on `sysbox` with a hard disk limit can change their image's files again: update soon if your server has project quotas and such sandboxes. Each user also sees now what they take of the server in all. Take this release's `docker-compose.yml`.

### Added

- **What each user has in all:** the Overview shows a user what their sandboxes, images and archives take together, of the 100 GB one user may have (`USER_DISK`; `0`: no limit), and the admin sees it for every owner, in the new column **Storage**. Nothing is refused above it yet ([What a user has in all](docs/resources.md#what-a-user-has-in-all)).

### Fixed

- **A `sysbox` sandbox with a hard disk limit could not change the files that came with its image:** `Cross-device link` when one was written, replaced or deleted, so installing a package failed, and so did writing to `/var/tmp`. It came with the hard limits in 0.29.9-preview, on servers with project quotas; sandboxes on gVisor did not have it. The upgrade puts right the sandboxes that have it, also while they run. In a running one the first delete of such a file can fail once more: do it again.
- **The documentation named buttons that the console does not have,** **Restart** and **Start**: they are **Sleep** and **Wake**.

## [0.29.10-preview] - 2026-12-29

The images of removed sandboxes no longer fill the registry for ever, and many sleeping sandboxes cost the server less. Take this release's `docker-compose.yml`.

### Added

- **A removed sandbox's images go from the registry by themselves** 30 days after the delete, but not while its backups are kept. The admin sees the day on the Overview, each owner on the **Archived** page. `REGISTRY_KEEP_DELETED` sets another number of days, or `off`. Images of sandboxes removed before this release have 30 days from its first start; with `REGISTRY_PUBLIC_PULL=true` nobody can pull them after that ([A removed sandbox's name and images](docs/security.md#a-removed-sandboxs-name-and-images)). Take this release's `docker-compose.yml`: with an older one nothing is deleted.

### Changed

- **A sandbox's containers are made by their images' ids:** Docker lists them many times faster, and a server with hundreds of sleeping sandboxes spends far less processor time while nobody uses it (with Docker's containerd image store, where each list looked up the image's name again for every container). `docker ps` shows the id in place of the image's name for them; the name is in the label `p9m.image_ref`: `docker ps -a --format '{{.Names}} {{.Label "p9m.image_ref"}}'`. A sandbox you have already gets it when its containers are next made anew, after a deep sleep above all.

## [0.29.9-preview] - 2026-12-29

What one sandbox may take of the server's disk has an end now: a hard limit for its own files, and one for its images in the registry. Take this release's `docker-compose.yml`.

### Added

- **A hard disk limit for each sandbox,** on a Linux server whose disks have project quotas: at `SANDBOX_DISK` (20 GB) the kernel stops what writes in the sandbox, and the others go on ([Disk](docs/resources.md#the-hard-disk-limit)). The console shows the use in yellow from 80% and in red from 95% of the limit, with what to do. A limit that an admin changes counts at once, and what a sandbox uses is always of now, without going through its files. Sandboxes you have already get theirs at their next start, and one that uses more than its limit may use 1 GB more than it does. A copy and a restored backup have their limit before their data, and one that does not fit says so. A new service, `p9m-quota`, sets the limits: take this release's `docker-compose.yml`. Without project quotas, and on Docker Desktop, `SANDBOX_DISK` only warns, as before.
- **A disk limit an admin gave a sandbox stays with it:** a copy has it too, and so has a backup that an admin restores or that is brought back after losing the server. `--disk 50g` when a copy is unpacked, and `disk` for the admin at `POST /sandboxes`, give another one.
- **Preparing a Linux server for it:** `enable-disk-quota.sh` turns on the project quotas of an ext4 disk at the next restart, the system disk's too, and `check-host.sh` says whether they are on ([Install](docs/install.md#a-hard-disk-limit-per-sandbox)).
- **A limit for each sandbox's images in the registry:** 10 GB (`SANDBOX_REGISTRY`; `0`: none). Above it the next push is refused until versions are deleted, and pulls go on; the **Registry** tab shows how much is used ([The registry's limit](docs/resources.md#the-registrys-limit)). A sandbox that already has more keeps its images, but its next push is refused after the upgrade: raise the limit first if you need more.

### Changed

- **Whether the server asks for a client certificate is one choice of three,** on **Settings → mTLS certificates**: do not ask, ask everyone, or let nobody in without one. They were two buttons that looked like two switches. What you have set stays as it is ([Web UI](docs/web-ui.md)).

### Security

- **Known vulnerabilities in what Purgatorium is made with:** `node-forge` is 1.5.0, and the `p9m-gvisor` image (0.1.2, for Docker Desktop) has Alpine's current OpenSSL and BusyBox. On Docker Desktop take this release's `docker-compose.desktop.yml`.

### Fixed

- **With many sleeping sandboxes, Traefik asks Docker for far less:** at every start and stop of a container it had Docker list all of them and then read each one, the sleeping ones too, which could take seconds on a server with hundreds. `docker-filter` now gives it only the running containers it can route to. If you route to containers of your own through Purgatorium's Traefik with `traefik.docker.allownonrunning`, that label has no effect any more: they have a route while they run.

## [0.29.8-preview] - 2026-12-29

The strict mode for client certificates: once you turn it on, nobody gets in from outside without one. Take this release's `docker-compose.yml`.

### Added

- **A strict mode for client certificates:** Traefik lets nobody in from outside without one, so a stranger does not get as far as Purgatorium or a sandbox at all. SSH into a sandbox and its other `-tcp` addresses then need a certificate too: the owner's, an admin's, or one for a program in that sandbox; **Connect…** shows the commands. The `-docker` addresses are closed in it, and a sandbox does not see the console ([Security](docs/security.md#strict)). Turn it on under **Settings → mTLS certificates**, once everyone is asked for one ([Let nobody in without one](docs/web-ui.md#let-nobody-in-without-one)). It does not go on while a port of Purgatorium's own, such as `8081`, is open to other machines.
- **A sandbox's Docker with a client certificate,** at an address of its own, `<name>-docker-tcp.<domain>`: `docker` and `docker compose` from your computer need no other keys there, and it works in the strict mode too ([Docker with a client certificate](docs/agents.md#docker-with-a-client-certificate)). An app can have no TCP address that ends in `-docker-tcp` any more.
- **An invitation link in the strict mode:** it opens on a new device that has no certificate yet, at `https://invite.<HOST_DOMAIN>`, from a small service of its own (`p9m-invite`) that is there only while an invitation is open ([Security](docs/security.md#invitations)). A link made before you turned the mode on does not open there: make a new one. The name `invite` is Purgatorium's own from now on: an app that was granted it needs another.
- **Connect a project in the strict mode:** **Let your agent deploy…** gives a command that makes the project's `.p9m` folder on a computer without a certificate, once, within 5 minutes: a token and a client certificate for that one sandbox, which opens its Docker too ([Let your agent deploy](docs/agents.md#docker-registry-export)). No Docker keys are given out in that mode: not in a zip, not by `/p9m:init`, not by the API.
- **Windows' own SSH and the Claude desktop app in the strict mode:** the SSH script (`p9m-ssh.ps1`) and the menu item show your certificate from Windows' own list. Get them again: **Connect…** in a sandbox's panel has the command for the script, and for the menu item run [the install line](docs/claude-desktop.md#set-up) again, the one for a preview. The menu item and its SSH script also find the stored sign-in when they are started from a PowerShell 7 window.

### Changed

- **Users have the web UI by default,** for their own sandboxes, in its Advanced view: `USER_CONSOLE` is `advanced` when `.env` does not set it. With `true` they have the Simple view only, with `false` the web UI is the admin's only, as before. An `.env` made from an earlier example has `USER_CONSOLE=false` and keeps it: write `advanced` there ([Upgrading](docs/upgrading.md#to-0300-the-server-can-ask-for-a-client-certificate)). A user who never chose a view starts in Advanced instead of Simple, and the users' own address says where the console is.
- **The sandboxes come into Traefik through entrances of their own,** apart from the ones open to the network. Nothing opens or closes by it: the strict mode needs it. If an override file of yours publishes Traefik's ports, change it ([Upgrading](docs/upgrading.md#to-0300-the-server-can-ask-for-a-client-certificate)).
- **A revoked certificate ends what is open too:** while the server asks for certificates, a terminal and a followed log end within 10 seconds, and in the strict mode SSH too. They stayed open until they were closed.
- **A restart of the web service ends no open SSH session or database connection any more:** the sandboxes' TCP, SSH and Docker addresses have a service of their own, `p9m-gateway`. Take this release's `docker-compose.yml`: with an older one `p9m` does not start, and its log says so.

### Fixed

- **After a restart of Docker a sandbox could come back without one of its containers:** it ran, but its forwarded TCP ports did not work and it never fell asleep. Seen once, in a test.

## [0.29.7-preview] - 2026-12-28

Several archived sandboxes deleted at once, and a fix for waking a sandbox. Take this release's `docker-compose.yml`.

### Added

- **Delete several archived sandboxes at once:** tick them on the **Archived** page and type how many they are ([Deleting an archive for good](docs/archive.md#deleting-an-archive-for-good)).

### Changed

- **The Archived page says more plainly what it shows:** "Also kept" is now "Images, backups", and with `ARCHIVE_KEEP` on, each row has how many days are left.

### Fixed

- **A sandbox opened in the very second it falls asleep wakes up again:** one of its containers could stay stopped, and the page went on saying that it is waking up.

## [0.29.6-preview] - 2026-12-28

A client certificate made for one program in one sandbox. Take this release's `docker-compose.yml`.

### Added

- **A certificate for one program in one sandbox:** choose **A program or an agent** when you make one. It counts only with an access token limited to that sandbox, and in the registry with that sandbox's sign-in, so an agent no longer needs a certificate that opens everything ([Programs](docs/web-ui.md#programs)). Certificates made before go on as they are.

### Changed

- **Checking a client certificate no longer takes longer the more of them there are:** the login service keeps the list in memory. One you revoke still stops at the next request.

## [0.29.5-preview] - 2026-12-28

Archives that go by themselves, if you want that. Take this release's `docker-compose.yml`.

### Added

- **Archives can go by themselves:** with `ARCHIVE_KEEP=90d` in `.env` the server deletes each archived sandbox for good after 90 days ([When archives go by themselves](docs/archive.md#when-archives-go-by-themselves)). Off by default, and nothing goes in the first 7 days after you set it.

## [0.29.4-preview] - 2026-12-27

Tidying up: delete archived sandboxes for good, and work with several sandboxes of the list at once. Take this release's `docker-compose.yml`.

### Added

- **Archived sandboxes have a page of their own, and can be deleted for good** ([Deleting an archive for good](docs/archive.md#deleting-an-archive-for-good)): each with its date and size, and if you like together with the images and backups left of it. The sandbox's name must be typed in. Deleting a sandbox still only archives it, and nothing is deleted by itself.
- **Several sandboxes at once:** tick them in the list to wake them, put them to sleep or into deep sleep, or archive them together ([Layout](docs/web-ui.md#layout)).

## [0.29.3-preview] - 2026-12-27

Client certificates: what was still missing for everyday use, and a new version of the image registry. Take this release's `docker-compose.yml`. The images in the registry stay as they are.

### Added

- **Users make their own client certificates in the Simple view too** (`USER_CONSOLE=true`), with invitation links, and revoke them. Until now the admin had to.
- **The Claude desktop app's menu item works on a server that asks everyone for a certificate:** it sends the one installed on the Windows computer. Run the install line again to get this ([Claude desktop app](docs/claude-desktop.md)).

### Changed

- **The registry is version 3.1.2** (it was 2.8.3). It opens the images stored by the old one.
- **A certificate for the apps of one sandbox ends when that sandbox is removed,** and so do the open invitations to one.

### Fixed

- **With another user's certificate a sign-in only failed.** The sign-in page now says whose certificate the browser sent, and how to choose another one, for example with two accounts in two browser profiles. A program hears the same about its token.
- **The Overview always said 0 archived sandboxes,** however many there were. The archives themselves were made and kept all along.

## [0.29.2-preview] - 2026-12-27

Client certificates are easier to follow: you see whether you came with one, and the page of an invitation link leads you through step by step. Upgrading from 0.29.1-preview: take this release's `docker-compose.yml`. If the browser still says *Misdirected Request* after an upgrade from 0.29.0-preview, close it with all its windows and open it again.

### Added

- **A shield beside the account button shows that you came with a client certificate:** green, with the certificate's name and its last day when you click it, and yellow in its last 30 days ([Certificates](docs/web-ui.md#certificates)).

### Changed

- **Settings → Certificates is called *mTLS certificates* now,** so that it is not taken for the HTTPS certificate or a sandbox's Docker keys. Its page says why the button that asks everyone for one is grey.
- **The page of an invitation link is easier to follow:** first the button that gives the certificate, then download, install and what comes next, in that order.

## [0.29.1-preview] - 2026-12-27

One fix, for whoever has made a client certificate on 0.29.0-preview. You need this release's `docker-compose.yml`.

### Fixed

- **The console, or an app, said *Misdirected Request* once there was a client certificate** (0.29.0-preview). A browser uses one connection for several addresses of the same server, and the console's had another HTTPS setting than the apps'. All addresses have the same one now. So a browser that has a certificate of this server may ask which one to use at the apps too, also while nothing needs one; a browser without one notices nothing. If you made `dynamic/console-fix.yml` against this, delete it after the upgrade.

## [0.29.0-preview] - 2026-12-27

The first preview: Purgatorium can ask for a client certificate, so that a password alone opens nothing. Everything stays as it was until you turn it on. Upgrading from 0.28: you need this release's `docker-compose.yml`, and there is no way back ([Previews](docs/upgrading.md#previews)). The steps on a real phone are not tried yet: tell us how they went.

### Added

- **Client certificates: a password alone no longer opens anything, if you turn it on.** **Settings → Certificates** makes a certificate for a device, lists them and revokes them; the admin does it for every user. An **invitation link** puts one on a device: it works once, within 24 hours, and shows the steps for Windows, Mac, iPhone and Android. The admin can then have the server ask for one: at every sign-in, page and terminal of the console, at the Hub, and at every app, the public ones too, and with every access token, `ADMIN_TOKEN`, MCP and the registry: a certificate can be downloaded as `.pem` [for a program](docs/web-ui.md#programs). What runs inside a sandbox goes on with that sandbox's own token. It is off at first, and goes on only from a browser whose certificate works. `scripts/certificates.mjs off` on the server is the way back in. SSH and the TCP addresses work without one; a claude.ai connector and the Claude desktop app's sandboxes stop while it is on ([Certificates](docs/web-ui.md#certificates)).
- **A certificate for a guest: it opens the apps of one sandbox, and nothing else.** Choose the sandbox under **Opens** when you make the certificate, and send the invitation link. An app labelled `p9m.access: certificate` opens with it and without signing in, and to nobody who has none, also while the server does not ask everyone for a certificate ([With a certificate](docs/app-access.md#with-a-certificate)).

### Changed

- **The HTTPS routes of the console and the Hub are in `dynamic/console.yml`**, which Purgatorium writes. An upgrade needs this version's `docker-compose.yml` ([Upgrading](docs/upgrading.md#to-0300-the-server-can-ask-for-a-client-certificate)).
- **Even versions are final, odd ones are previews.** New features come out first as previews (`0.29.0-preview`, `0.29.1-preview`), tested on a Linux server with gVisor only; the next even version (0.30) has them as final, tested with every runtime. A server on a final version is not told of previews, and an upgrade may pass over them: from 0.28 straight to 0.30 ([Upgrading](docs/upgrading.md#previews)).

## [0.28.1] - 2027-01-01

A security fix for the `p9m` command on Windows, copying out of the browser terminal with Ctrl+C, a shorter Outgoing list, and current packages against known vulnerabilities.

### Security

- **On Windows, `p9m` in the Command Prompt (cmd) could run a file of the folder you were in,** on your computer and not in the sandbox. What runs in a sandbox that may change that folder could have left such a file there. In PowerShell, `p9m` was not affected. It is so in 0.28.0. Two cases:
    - `"p9m" sbx .`, typed in quotes, ran a `launcher.ps1` of that folder. Now nothing is run, and it says how to type it.
    - cmd itself looks for every program in the folder you are in first, so a `p9m.cmd` there runs instead of Purgatorium. That is how cmd works, and `p9m` cannot change it: `p9m sbx .` now warns you about such a file, when it opens the folder and when you leave the terminal. In a project's folder, type `p9m` in PowerShell ([A folder of your computer](docs/local-folder.md)).
- **Known vulnerabilities in what Purgatorium is made with:** `node-forge` is 1.5.0, and the `p9m-gvisor` image (0.1.2, for Docker Desktop) has Alpine's current OpenSSL and BusyBox.

### Changed

- **Even versions are final, odd ones are previews.** New features come out first as previews (`0.29.0-preview`, `0.29.1-preview`), tested on a Linux server with gVisor only; the next even version (0.30) has them as final, tested with every runtime. A server on a final version is not told of previews, and an upgrade may pass over them: from 0.28 straight to 0.30 ([Upgrading](docs/upgrading.md#previews)).

### Fixed

- **Copying out of the browser terminal:** with something selected, Ctrl+C copies it instead of stopping the program; with nothing selected it stops the program, as before. Over a program that uses the mouse, such as Claude Code, hold Shift while you select; the terminal's top bar says so. It works without HTTPS too. On a Mac Cmd+C copies, as before.
- **The Outgoing tab lists no more names there is nothing to allow for:** a container's name on a network inside the sandbox, such as `db.shop_default`, waited there with an **Allow** button when that container was not running. It is still refused, as before, and no longer waits; so are the extra lookups `apt` makes. Lines already there go with **Refuse**.

## [0.28.0] - 2026-12-27

Purgatorium on your own computer with one line, gVisor as the default runtime, and two security fixes. Upgrading from 0.27: read [Upgrading](docs/upgrading.md#to-0280-gvisor-is-the-default) first; you need this release's `docker-compose.yml`. From 0.26 go to 0.27 first.

### Security

Both concern you only if you set `HOST_MOUNT_ROOTS`, and are in 0.26 and 0.27.

- **A sandbox could change where another host folder's mount leads,** when `HOST_MOUNT_ROOTS` named a folder and also one inside it (`/srv/media,/srv/media/films`), and the sandbox had the wider one read-write. A folder inside another one of the list is mounted from the wider one now, on every runtime. The sandboxes that have such a folder are made anew at the first start; one with a disk below that folder does not start until you change the entry ([Upgrading](docs/upgrading.md#to-0280-gvisor-is-the-default)).
- **On Docker Desktop for Windows, a folder that holds your backups could be mounted into a sandbox,** when `BACKUP_REPOSITORY` was written as `/c/...`: Purgatorium did not see that it was its own folder. It knows this way of writing now, and does not take an entry of `HOST_MOUNT_ROOTS` that is, holds or is inside such a folder.

### Added

- **One line installs Purgatorium on your own computer,** on Windows with Docker Desktop. It is reachable from that computer only, and has an admin password as a server has. It finds free ports, and puts all its files into one folder, `p9m` in your home folder ([Install](docs/install.md#on-your-own-computer)). You can [check it before you run it](docs/verify.md#the-install-line).
- **The `p9m` command** comes with it: open, start, stop, status, logs, a new password, other ports, update and uninstall ([the command](docs/install.md#the-p9m-command)).
- **`p9m sbx .` opens the folder you are in in a sandbox,** with a terminal, git and Docker. It asks first: what runs in the sandbox can change and delete the files there, unless you choose read-only ([A folder of your computer](docs/local-folder.md)).
- **Images for arm64** (ARM servers). On arm64 only `gvisor` sandboxes run, and the `claude-code-ecc` template is for amd64 only: a create with it is refused there. A template can say which processors it is for (`arch` in [`template.yaml`](docs/runtimes-templates.md#adding-a-template)).
- **Other ports than 80, 443 and 8081:** `HTTP_PORT`, `HTTPS_PORT` and `P9M_API_PORT` in `.env`. The addresses that Purgatorium gives out have them ([Configuration](docs/configuration.md#other-ports-than-80-and-443), with what does not work then).
- **A stop of the whole server that wakes the same sandboxes afterwards:** `docker compose exec p9m-executor node /app/scripts/pause.mjs stop` puts the running ones to sleep, and the next start wakes those and no others.
- **Everyone signed out at once:** `docker compose exec p9m-executor node /app/scripts/sign-out-all.mjs`, or `POST /users/sign-out-all` as the admin in the browser. Access tokens keep working.
- **A new sandbox can have host folders from its start:** `mounts` in `POST /sandboxes`, for the admin only and by the same rules as before ([API](docs/api.md)).

### Changed

- **gVisor is the default runtime wherever Docker has it,** on Linux servers too, also beside sysbox, and it is not marked beta any more. Existing sandboxes keep their runtime, and a server without gVisor goes on with sysbox. **What it costs** compared with sysbox: databases are 3 to 5 times slower, pulls and builds take about twice as long, and an idle sandbox takes about 400 MB of memory instead of 180. Pick `sysbox` for a sandbox that needs the speed, or set `DEFAULT_RUNTIME=sysbox` ([Upgrading](docs/upgrading.md#to-0280-gvisor-is-the-default)).
- **Every sandbox behind the egress firewall gets a new gateway once** (`p9m-egress:0.3.2`), at the first start: its connections are cut for some seconds ([Upgrading](docs/upgrading.md#to-0280-gvisor-is-the-default)).
- **Measuring the disk use costs the server less.** One measurement gets at most half a core, and a sandbox that takes long to measure is measured less often, but about every 6 hours at least ([Disk](docs/resources.md)).
- **`check-host.sh` asks for gVisor;** sysbox is optional now, for sandboxes with a busy database. The line for `/etc/fstab` that it shows does not hold up the start of the computer any more when the folder is missing.
- **The [Windows VM](docs/windows-vm.md) has gVisor too,** beside sysbox, and its new sandboxes run on it.
- **Pull requests and releases are tested on `gvisor`,** the default. The tests of the other runtimes, `sysbox` too, run only by hand now, and no release waits for them ([Runtimes](docs/runtimes-templates.md#beta-runtimes)).

### Fixed

- **`sudo` works in the containers of a `gvisor` sandbox,** as do other setuid programs. On a Linux server that has gVisor from 0.27, run `install-gvisor.sh` once more for it ([Upgrading](docs/upgrading.md#to-0280-gvisor-is-the-default)).
- **A closed terminal ends the program that ran in it on `gvisor` too.** In a container without bash it ran on.

## [0.27.0] - 2026-12-26

Sandboxes on a PC or server without KVM, by gVisor, and three security fixes. Upgrading from 0.26: read [Upgrading](docs/upgrading.md#to-0270-gvisor) first; you need this release's `docker-compose.yml`. From 0.25 go to 0.26.1 first.

### Security

- **A sandbox with a read-write host folder could leave a program there that runs with root's rights on the host** (setuid), for whoever has an account on the host and starts it. It concerns you only if you set `HOST_MOUNT_ROOTS`, gave a sandbox such a folder read-write, and others than you use the host. A new one is taken only from a `nosuid,nodev` mount now. **Folders that sandboxes have already stay as they are: remount those yourself** ([Upgrading](docs/upgrading.md#to-0270-gvisor)); `check-host.sh` names them.
- **`qemu` sandboxes on Docker Engine 26.0.0 and 26.0.1 could reach the host past the egress firewall,** over IPv6 on their own network ([CVE-2024-32473](https://nvd.nist.gov/vuln/detail/CVE-2024-32473) in Docker). Purgatorium does not start on those two any more. With 26.0.2 or newer, and on the other runtimes, there was no such way.
- **`install-kata.sh` unpacks into a folder that only root can enter.** Where `/opt` has a default ACL that lets others write, another user of the host could change Kata's programs while they were being unpacked. Most hosts have no such ACL. If yours had when you installed Kata, run this release's `check-host.sh`: it compares the installed programs with the released ones.

### Added

- **`check-host.sh` says whether the installed runtime programs are the released ones** (sysbox, gVisor, Kata): the same version with another content fails, and so does a program, or a folder above it, that others than root can write (such a program is not run). What it cannot tell it says is not compared. It is no protection against who is root on the host ([What you trust](docs/security.md#what-you-trust)).
- **`scripts/install-kata.sh` checks the SHA-256 of what it downloads** and unpacks nothing else. Another release by `KATA_VERSION` now needs its sum too, in `KATA_SHA256`. `/opt/kata` is there whole or not at all, all of it root's, and on aarch64 the script asks for `--hypervisor qemu` before it downloads anything.
- **A `gvisor` runtime (beta): sandboxes without KVM.** Each sandbox runs on gVisor's kernel in user space, with its own Docker and what a `sysbox` sandbox has: stronger separation than a shared kernel, weaker than a VM. Databases are slower on it, and it has [other limits](docs/runtimes-templates.md#gvisor-known-limits).
- **Docker Desktop needs nothing else.** `setup.sh` adds `docker-compose.desktop.yml` to a new `.env`, whose service `p9m-gvisor` registers gVisor after each start of Docker Desktop (`--no-gvisor` leaves it out). That service is **root in Docker Desktop's VM**, as it has to be, and so can reach the folders shared into it; it is not privileged and has one capability ([Security](docs/security.md#p9m-gvisor-on-docker-desktop)). An upgrade does not add it by itself: [Upgrading](docs/upgrading.md#to-0270-gvisor).
- **On a Linux server, `scripts/install-gvisor.sh`** installs it, without a restart of Docker ([Install](docs/install.md#gvisor-on-a-linux-server)). Nothing changes on a server unless you run it.

### Changed

- **On Docker Desktop with `p9m-gvisor`, new sandboxes are `gvisor` ones**, also where KVM works (`DEFAULT_RUNTIME=auto`). Existing sandboxes keep their runtime.
- **The `p9m` image is not root by itself any more.** A container of it for which nobody names a user runs as `10001`. The services that have to be root say so in `docker-compose.yml`, none has more rights than before, `p9m-engine` now runs without root, and `p9m-init` has one capability instead of Docker's usual ones. **You need this release's `docker-compose.yml`:** with 0.26's Purgatorium does not start, and nothing in `data/` is changed ([Which services are root](docs/security.md#which-services-are-root-in-their-container), [Upgrading](docs/upgrading.md#to-0270-gvisor)).
- **The containers beside a sandbox, `frps` and `socat`, run without root**, without any capability and with `no-new-privileges`, on every runtime: a hardening. Purgatorium makes the two of every existing sandbox anew once, at its first start; the sandbox itself runs on ([Upgrading](docs/upgrading.md#to-0270-gvisor), [Security](docs/security.md#which-services-are-root-in-their-container)).
- **`gvisor` is in the default `ALLOWED_RUNTIMES`**; an `.env` with its own list has to add it.
- **`cdn.alpinelinux.org` is on the egress firewall's base list**, beside `dl-cdn.alpinelinux.org`. Alpine 3.25 gets its packages there, so without it `apk add` fails in block mode, in such containers and in a `gvisor` sandbox itself. **If you ever saved Settings → Outgoing traffic, add it to the Base list there yourself:** the saved list is yours, and an upgrade does not change it ([Upgrading](docs/upgrading.md#to-0270-gvisor)).
- **A new read-write host folder is taken only from a `nosuid,nodev` mount** (added to a sandbox, or mounted by its runtime file), on every runtime. Folders sandboxes have already run on; Docker Desktop is left out; `check-host.sh` names the folders that need it ([Host folders](docs/web-ui.md#host-folders), [Upgrading](docs/upgrading.md#to-0270-gvisor)).
- **Docker Engine 26.0.2 or newer is needed.** Purgatorium does not start with 26.0.0 and 26.0.1 any more, and `check-host.sh` fails on them: a `docker exec` open in a container that Docker refuses to restart hangs there. Nothing changes for 26.0.2 and newer ([Upgrading](docs/upgrading.md#to-0270-gvisor)).
- **`qemu` sandboxes move to foxglove 0.17.0**, each made anew once at the first start; the other runtimes' stay as they are ([Upgrading](docs/upgrading.md#to-0270-gvisor)).
- **`kata` and `qemu` are marked beta**, as `gvisor` is: in the New sandbox dialog, in `GET /runtimes` (`beta`) and in the documentation. They are tested in full only before a minor version.
- **Breaking for scripts (0.27.0): a new sandbox is named by the server only.** `POST /sandboxes` and MCP's `create_sandbox` take no `name`: a request with one is refused (`400`), not ignored, and nothing is made. Leave it out and take the name from the answer. `clone-sandbox.mjs unpack <copy>` takes no new name either, and prints the one the copy got. The restore of a lost server (`restore-backups.mjs`) still brings each sandbox back under its own name.
- **Breaking for scripts (0.27.0): restoring a backup lets nobody choose a name.** A new sandbox made from a backup is named by the server too: the API takes `{"as_new": true}` instead of `{"as": "<name>"}` (refused, `400`), and the forms have no name field. A deleted sandbox's backup can still be restored under its old name, as a choice on the Backups page.
- **The New sandbox dialog asks for no name.** Purgatorium names the sandbox when it makes it; the list and its page show the name, which is part of its address. So with `SANDBOX_POOL` on, a create with the `empty` template and nothing else changed gets a ready sandbox.
- **`GET /sandbox-name` is gone.** It suggested a name before a create, for the dialog, which has not used it since 0.26.0. A client that called it leaves `name` out of `POST /sandboxes`: the answer says which name it got.
- **The Outgoing tab shows clearly which mode a sandbox is in.** The mode that is on, Block or Monitor, is coloured and has a tick, and the pointer over it no longer looks as if it could be clicked. The Simple | Advanced switch of the account menu too, without the tick.
- **Long lists show 20 rows and a More button.** More (57) says how many are hidden, and each click shows 20 more. So do the sandbox lists, access tokens, SSH keys, the Overview's tables, the Outgoing tab and Settings → Outgoing traffic, a sandbox's backups, images and containers, and the Hub; the Backups page and the owner's Outgoing traffic page show the rest behind one More, which opens all of it. Up to 25 rows are all shown. Sorting, the filter, the counts and Make these the allow list take the whole list; a sandbox being made or marked with a warning, and a key, token or allowed address just added, is shown wherever it stands.

### Fixed

- **On Docker Desktop for Windows a sandbox can be made again.** Since 0.26.0 every create there failed with `opt/sandboxes is not there: is its disk mounted?`. Linux servers were not concerned.
- **A new sleep time cut short:** when Purgatorium stopped while it changed a sandbox's sleep time, the sandbox could be left without its `socat` container, and so out of reach. The next look at the sandbox makes it now.
- **A sandbox started just after a restart of `p9m-executor` is no longer put to sleep early.** The web service had missed that start, and Sablier went on counting from the run before.

## [0.26.1] - 2026-12-25

Recommended for every server where people you do not fully trust have a sandbox. Upgrading from 0.26.0: read [Upgrading](docs/upgrading.md#to-0261-every-gateway-made-anew) first. **At the first start each running sandbox behind the egress firewall is out of reach for about 12 to 16 seconds,** longer on a busy host, one after another, and its open connections are cut: choose a quiet hour, and get the new gateway image before.

### Security

- **The egress firewall could be got round, one way.** Root in a sandbox could get packets with some bytes of its choice past its egress gateway, also in block mode; no answer came back. Existing sandboxes need a new gateway, `frps` and `socat`, which the first start makes, those of locked sandboxes too: the sandbox itself runs on, but its SSH, Docker and web addresses are away meanwhile. Without the new image (`p9m-egress:0.3.1`) none is touched, and one in deep sleep does not start until it is there. `docker compose logs p9m-executor | grep 'gateway check'` says when all are done, or which are not and why ([Upgrading](docs/upgrading.md#to-0261-every-gateway-made-anew)). **On Docker Engine 26.0.1 to 26.1 with a loose host setting this stays open until you update Docker** and stop and start each sandbox: `check-host.sh` and that log say whether it concerns you ([Security](docs/security.md#outgoing-traffic-what-it-does-not-protect-from)).
- **`docker-filter` lets Purgatorium's helper containers run on `runc` only.** Until now one could also name the sandboxes' runtimes. Nothing changes for you: no helper uses another.
- **`p9m-executor` checks app names without a sandbox's prefix itself.** Only an admin grants them, and until now only the web service checked that, and whether a name may be granted. Whoever breaks into the web service can no longer do it in the name of a user who is no admin. Nothing changes for admins.
- **A deleted SSH key no longer stays in a sandbox that could not be updated.** When `p9m-executor` was away, the disk was full or `p9m` stopped at that moment, the key was off the list and the answer said *deleted*, but it still opened that sandbox until the next change of its owner's keys. Now the page and the API (`not_updated`) name such sandboxes, and Purgatorium tries again every minute. Each start of `p9m` looks through all sandboxes, so keys left behind earlier go too.
- **The same for a revoked token's SSH key in the Claude desktop (`claude-code`) containers.** A container that could not be updated as the token was revoked kept its key until it was next started. Now the page and the API (`not_updated`) name such sandboxes, and `p9m` takes the key out every minute and at each start, as above.

### Fixed

- **A sandbox that cannot start because its gateway's image is not to be had says so.** Its Start answers `503` (`no_image`) with the image's name and what to do, and a visitor sees that it cannot start yet. Purgatorium tries again while visits come, and the sandbox starts by itself at a visit once the image is there. A restart that could not start again is refused before the sandbox is stopped.
- **Sleep pressed while a sandbox's gateway is being made anew no longer answers with an error** although the sandbox was put to sleep; it counts as put to sleep by hand.
- **The log no longer says at every start that a locked sandbox is *left for when it is unlocked*** when there is nothing to be done for it.
- **A `sysbox-vm` sandbox made before 0.26 that was *NOT made anew* at the upgrade is moved now.** On a busy host the check of the copied system folders could stop without a word, and the sandbox kept its old containers; nothing was lost. The next start of `p9m-executor` moves such a sandbox by itself. When a copy does fail, the log says how it ended.

## [0.26.0] - 2026-12-24

Upgrading from 0.25: read [Upgrading](docs/upgrading.md#to-0260-the-login-service) first. **You need this release's `docker-compose.yml`, and a `WEB_USER=0:0` line must go from `.env`; with either left as it was nothing starts.** Look at `SANDBOX_PREFIX` and `SANDBOX_QUOTA_MAX` in `.env` too, which count from now on; with a prefix that is not your sandboxes' nothing starts either. There is no way back to an older version: take a snapshot or a backup of the server first. From 0.24 or older go to 0.25.1 first: 0.26 does not start on older data.

### Security

- **A sandbox's own files are no longer mounted by their path on the host.** They are subpaths of one volume that only `docker-filter` makes. Docker looks each up inside that volume, so a link put into a sandbox's folder does not lead out of it. A backup reads the folder the same way. **Every sandbox is made anew once for this, at the first start:** one after another, those that run first, each away for about as long as a restart; the console works meanwhile. One that could not come back is not touched: it runs on, and the console and the log say why. From then on `docker-filter` refuses any path of the host for a sandbox's container ([Upgrading](docs/upgrading.md#every-sandbox-is-made-anew-once)). **A runtime file of your own with `${sandbox_dir}` has to be changed for the upgrade:** no new sandbox can be made with it until then; its sandboxes and the other runtimes go on ([Upgrading](docs/upgrading.md#a-runtime-of-your-own)). What was changed outside its volumes goes with the old container, as at every deep sleep: on sysbox, Kata and qemu packages installed with `apt` and changes in `/etc`, `/usr` and `/var`. One that `docker-filter` would not let be made again, for example with a service added by hand, is not touched: it runs on, and the console says why.
- **The system folders of a `sysbox-vm` sandbox are in Docker volumes, where `p9m-executor` cannot write.** Existing ones are copied there at the first start, each while it is stopped; that needs twice their size free on the disk ([Upgrading](docs/upgrading.md#every-sandbox-is-made-anew-once)). A backup cannot be restored in place into one that could not be moved, and a sandbox whose system folders are not to be found is not deleted, since its archive would lack them. Until now they were in `opt/sandboxes`, and whoever took over `p9m-executor` could put a link there that Docker follows on the host. Beside each such sandbox there is now a container that never runs, `<sandbox>-holder`: it keeps these volumes from Docker's clean-up, so do not remove it. **Never run `docker volume prune -a` on a server with sandboxes** ([System folders](docs/sysbox-vm-system-folders.md#where-the-files-are)).
- **A host folder is mounted from its folder in `HOST_MOUNT_ROOTS`, and a link that leads out of that is refused.** Until now Docker followed a symbolic link inside such a folder wherever it led, also one that a sandbox had put there. Now the mount fails, and says which folder it is about; so does an absolute link, wherever it leads. A folder that is missing is named too (behind a relative link out it may look the same to Docker, and the message says both). A folder with a disk mounted below it is refused, since Docker would leave the disk out without a word: name that folder itself in `HOST_MOUNT_ROOTS`, and it is mounted whole. This holds for the folders that are mounted now, too: a sandbox with one of these is not made anew, and says so. `check-host.sh` names the sandboxes with a folder behind such a link ([Upgrading](docs/upgrading.md#host-folders-behind-a-symbolic-link)).
- **`HOST_MOUNT_ROOTS` no longer takes `/`, or a folder that holds Purgatorium's or Docker's own.** With `/srv` there and Purgatorium in `/srv/p9m`, a sandbox that may write to `/srv/media` could put a link there that leads to Purgatorium's `.env`. Name the folders themselves before you upgrade; `check-host.sh` says which ([Upgrading](docs/upgrading.md#a-wide-host_mount_roots)).
- **The service that faces the internet no longer decides who you are.** A new service, `p9m-login`, holds the admin's token and password, the sign-in secrets and the lists of access tokens and SSH keys, in `data/login`, which only it can read. It signs a statement of who is asking, good for a minute, and `p9m-executor` does nothing for a user without one. Whoever breaks into the web service can no longer act as the admin, or as a user who is not using Purgatorium just then. What they still can do is [listed](docs/security.md#what-a-break-in-into-the-web-can-still-do), and so is [what to do then](docs/security.md#after-a-break-in-into-the-web).
- **Whoever breaks into the web service is no longer root in every sandbox.** It could read the Docker client key of each. Now only `p9m-executor` can, which gives the keys to a sandbox's owner and asks the sandbox's Docker for what the web shows; the answers are read by a service without any rights, `p9m-inner` ([Security](docs/security.md#the-reader-of-the-sandboxes-docker)). Existing keys are closed to the web at the first start, but stay valid: [how to make new ones](docs/upgrading.md#new-docker-keys-for-the-sandboxes) if somebody may have been in the web service before.
- **A sandbox's containers are held to the shape of their runtime.** `docker-filter` lets `p9m-executor` make only the containers the runtimes have, each image only on its own OCI runtime, and with no command, user or health check but the runtimes' own. Sandboxes made by earlier releases work on; a runtime file of your own with other services or commands is refused ([Upgrading](docs/upgrading.md#to-0260-the-login-service)).
- **A sandbox is known by its name only (`SANDBOX_PREFIX`), not by a folder.** A folder in `opt/sandboxes` made `docker-filter` take any compose project of that name that was down for a sandbox, and let `p9m-executor` read and delete its volumes. `SANDBOX_PREFIX` can now be set in `.env`; with sandboxes made under another prefix Purgatorium does not start, and names them in its log ([Upgrading](docs/upgrading.md#to-0260-the-login-service)).
- **A sandbox cannot answer in place of Purgatorium.** `docker-filter` lets a sandbox's containers have only the shipped runtimes' Traefik and Sablier labels, for the sandbox's own addresses, and on `traefik-net` only their own names. Until now whoever took over `p9m-executor` could have a container stand in for the web's address and see the sign-ins, or for the registry cache and change the images sandboxes pull. A sandbox can no longer be named `internal`, `registry-cache` or `registry-cache-ghcr`; one that is keeps running, is no longer put into deep sleep, and is to be copied under another name ([Upgrading](docs/upgrading.md#to-0260-the-login-service)).
- **Update sysbox to 0.7.2 on your server.** It closes ways for root in a sandbox to write to what is mounted read-only into it, and to get at files of the host through symbolic links ([GHSA-2m3j-rq9r-wgjr](https://github.com/nestybox/sysbox/security/advisories/GHSA-2m3j-rq9r-wgjr), [GHSA-j5mr-7rj2-7p5x](https://github.com/nestybox/sysbox/security/advisories/GHSA-j5mr-7rj2-7p5x), [GHSA-x9jv-fw95-9w3q](https://github.com/nestybox/sysbox/security/advisories/GHSA-x9jv-fw95-9w3q)). Updating Purgatorium does not do it: [Update sysbox](docs/install.md#update-sysbox) has the steps; Purgatorium and all sandboxes are stopped meanwhile, your other containers run on. `check-host.sh` now warns below 0.7.2; 0.7.0 is still accepted.
- **The web service always runs without root and without any capability.** `WEB_USER` is no setting any more; a line with `0:0` stops the start until you remove it.
- **Signing out ends the session itself.** A copy of its cookie stops working too; until now it worked until it ran out.
- **An SSH key must have at least 2048 bits if it is RSA.** A shorter one is refused when it is added, and one added before is marked *too short, not used* under **Settings → SSH keys** and is taken out of all sandboxes at the start (the log of `p9m-executor` names each). The claude-code container's sshd refuses it too. Make a new key with `ssh-keygen -t ed25519`.
- **The archive of a half-deleted sandbox no longer holds a teleported project's secrets.** Every other archive left them out (`claude_secrets`); that of a sandbox whose directory was already gone did not. For admins: such archives made earlier may hold them, are those with `"leftover": true` and no `secrets_excluded` in `opt/archive/<owner>/<name>-<date>/manifest.json`, and can be deleted ([how to find them](docs/archive.md)).
- **A link to a project's `.p9m` folder is for the sandbox it was made for only.** The link of `/p9m:init` and `project_dir_link` held only the sandbox's name: when that sandbox was deleted and another user made one of the same name within the link's few minutes, the old link gave the new sandbox's Docker keys. It now answers `410` then, before any key is read. So does an approval, also the Claude desktop app's, whose sandbox was deleted before the confirmation code was typed in.
- **A sandbox in deep sleep is its owner's, also with a `$` in their address.** It was listed with each `$` doubled: its owner was refused it until it woke, and a user whose address has `$$` in that place could reach it, its Docker keys too. The same holds for what is decided by the sandbox's own files, awake or not: who may open its private apps, whose SSH keys get in, and what `p9m-executor` does for whom. What earlier releases wrote with `$$` is put right at the first start or held for the admin ([Upgrading](docs/upgrading.md#to-0260-the-login-service)).
- **A new sandbox is never taken for the deleted one's owner's.** Two addresses that differ only in a character like `+` (`ann+x@…`, `ann_x@…`) share a folder: when one deleted a sandbox and the other made one of the same name, its private apps let in the first one, not the second, until `p9m` was restarted. A new sandbox of a deleted one's name also no longer starts with the old one's app levels (`public`, invited people): its apps are closed until its own labels are read. Since 0.24.0.
- **The SSH key Purgatorium generates for a sandbox can be read by `p9m-executor` only.** The internet-facing `p9m` could read the file of every sandbox; now it asks the executor for it in the name of whoever wants it, who must be allowed to have that sandbox. Who can download it, and how, is as before. Existing keys are closed at the first start.
- **The API page (`/swagger`) loads nothing from other sites.** Its code came from unpkg.com, and could have acted as the signed-in user; now it is in the image, and works without internet. A token typed in there is no longer kept in the browser.
- **An unforeseen error of `p9m-executor` reaches the internet-facing `p9m` without the command line, the command's whole output and the host's folders.** The user still reads what Docker said; all of it is in `p9m-executor`'s log.
- **An unforeseen error says nothing about the server to someone who is not signed in.** They get a general text; the whole error is in the log.
- **`TOKEN` on the `p9m` service is refused.** This old gate, never in our `docker-compose.yml`, also took the token from the address (`?token=`), where logs keep it. It is gone, and with `TOKEN` set in an override file `p9m` does not start until you remove it; signing in and access tokens protect Purgatorium.
- **Whoever breaks into the web service can no longer change the images in the registry.** It held the key the registry's tokens are signed with, so it could push into and delete from anybody's. Now `p9m-executor` has a new key, in a volume of its own, and gives a token to push or delete only for a user's signed proof or a sandbox's registry password, whose hash the web cannot read any more either. By itself the web can still pull, for the secret scan. What is left: [Security](docs/security.md#what-a-break-in-into-the-web-can-still-do). `docker login`s go on; a push or pull that runs during the upgrade has to be repeated, and an override file that mounts `data/registry-auth.crt` or `.key` must no longer do so ([Upgrading](docs/upgrading.md#to-0260-the-login-service)).
- **Guessing a sandbox's registry password is slowed down:** after ten wrong ones in a minute the answer is `429` until the minute is over. A password that was right before goes on working meanwhile, but only since the last start of `p9m-executor`: after a restart, so right after this upgrade too, somebody outside who keeps sending wrong passwords for a sandbox can block one that was not used since. An access token always works.
- **A deleted sandbox's name stays its owner's.** Its images stay in the registry, and whoever made the next sandbox of that name had them too: this is so in 0.25 and before. Now nobody but the owner can make, copy or restore a sandbox under that name, the admin neither; the admin can free it on the Overview or with `DELETE /names/:name`, which deletes the images first. The first start writes down whose the names are, from the sandboxes, their archives and the list of deleted ones; if a name has changed hands before, the log of `p9m-executor` names the sandbox: look through its images. `p9m-executor` mounts the registry's volume for this, in the new `docker-compose.yml` ([Security](docs/security.md#a-removed-sandboxs-name-and-images)).
- **The registry's configuration cannot be changed through a file the web writes.** `data/registry-notify.secret` went into it as it was; now only its hex digits do.
- **The registry has no fixed secret any more.** It signed the state of running uploads with `changeme` unless `REGISTRY_HTTP_SECRET`, documented nowhere, said otherwise. Now it makes a random secret at each start, and the setting is gone ([Upgrading](docs/upgrading.md#to-0260-the-login-service)). In the new `docker-compose.yml`.
- **The templates name other projects' images by their digest.** They followed tags such as `latest`, so a tag changed at its source ran in every new sandbox. Now a new version comes with a release of Purgatorium only. Our own Claude Code images still follow `latest` on purpose ([how to pin one](docs/verify.md#an-image)). `export-app.mjs` can export an app whose image is named by its digest: until now `restore.sh` did not find that image.

### Added

- **A new sandbox that is there at once.** With `SANDBOX_POOL=1` in `.env` (up to `3`; off by default) Purgatorium keeps a sandbox running that is nobody's yet, and gives it to whoever creates one without a name; then it makes the next. For the default runtime (`sysbox`, `sysbox-vm`, `kata` or `qemu`) and creates without settings of their own; every other create is made as before. It costs about 80 MB of memory all the time, with `kata` and `qemu` up to 500 MB. The admin's **Overview** says how many are ready and what they use ([Ready sandboxes](docs/resources.md#ready-sandboxes)).
- **The New sandbox dialog leaves the name empty:** Purgatorium picks one unless you type yours. `GET /runtimes` says with `instant` whether sandboxes are kept ready.
- **Is a slow create the server's fault or Purgatorium's?** `scripts/sysbox-bench.sh`, one file that needs only Docker and sysbox, times how long a sysbox container takes to be there without Purgatorium, step by step, with its own Docker or with systemd, beside plain `runc`. It removes only what it made. See [When creating a sandbox is slow](docs/slow-create.md).
- **What was refused stays visible, under "Refused" on the Outgoing tab.** An address taken off the waiting list with **Refuse** was gone for good: not listed, not counted, and brought back only by a new request. It is now listed with when it was refused, and how often and when the sandbox tried it since, with **Allow** and **Remove**, which forgets the refusal: the next try waits again. Also on the owner's own page, and for an admin under Settings → **Outgoing traffic**. Addresses refused before are there too, counted from now on. In the API `refused` in `GET /sandboxes/:name/egress`, and `DELETE /sandboxes/:name/egress/refuse`; in the audit log `egress.unrefuse`.
- **Purgatorium on Windows without KVM, step by step.** Where Docker Desktop has no KVM (Windows 10, some Windows 11 machines) no sandbox can be created. A new page, [Windows without KVM](docs/windows-vm.md), makes an Ubuntu VM for it with Multipass: the release now has a cloud-init file, `windows-vm-cloud-init.yaml`, that puts Docker, sysbox and Purgatorium's files in it. All sandboxes share that VM's kernel, so it is for your own work, not for code from strangers. Not yet tried on a real Windows machine.
- **Signed releases.** The images and the release files are signed by the release workflow (Cosign, no key kept anywhere), each image carries the list of its packages (SBOM, SPDX) and how it was built (SLSA provenance), and `SHA256SUMS` lists the release's files. Only a commit of `main` or of the version's release branch is released, wherever a tag is put. How to check them, and what that proves: [Check what you install](docs/verify.md). `setup.sh` uses an `env.example` that lies beside it, so that one can be checked too.
- **Sign everyone out**, on the admin's Users page: ends every session of Purgatorium and the Hub, and the sign-ins of the sandboxes' apps.

### Changed

- **Sandboxes start faster: foxglove 0.16.0.** SSH works while the sandbox's own Docker is still starting. Existing sandboxes move to it as they are made anew at the first start, and keep their SSH host keys ([Upgrading](docs/upgrading.md#a-new-image-for-every-sandbox)).
- **A new sandbox is there sooner, most of all on a busy server.** Purgatorium starts Docker Compose once for it instead of three times, and has the RSA keys of its Docker certificates ready. While the processors are busy, `p9m-executor`, `docker-filter` and a sandbox that is just being created go before the rest; the sandbox's extra weight ends once its Docker answers, after a minute at the latest.
- **A running sandbox is not taken down when one of its host folders could not be mounted again.** Changing its mounts, a move behind its egress gateway and a moved install folder look at each folder first, and name the one that is gone.
- **A copy of an install, started beside the running original, migrates nothing.** Its sandboxes have the original's names, so it would have taken the original's containers away. The log says what to do ([Upgrading](docs/upgrading.md#every-sandbox-is-made-anew-once)).
- **Sandboxes whose disk came up after Docker are started when Purgatorium starts.** Docker tries a container once: with its files not there yet, a sandbox stayed down until somebody started it. Once the disk is mounted, `docker compose restart docker-filter p9m p9m-executor` brings them back, within each owner's limit of running sandboxes. Those that slept, were stopped by hand or are locked stay as they are. A visitor of one that cannot start is told so, instead of waiting without end. If `opt/sandboxes` is empty while Docker has sandboxes, Purgatorium says so in the log, and migrates, makes, removes and backs up nothing until the disk is there.
- **The API writes a sandbox's `created_at` as ISO 8601 (`2026-12-24T11:01:38.392Z`) always.** For one with containers it was `2026-12-24 11:01:38.392 +0000 UTC`; the moment is the same.
- **A disk mounted inside `opt/sandboxes` stops the sandboxes and backups it has to do with**, with a message that names it: containers and backups would not see it. Mount it at `opt/sandboxes` itself.
- **A `docker-compose.yml` from before this release (without `p9m-login`) is refused.** `docker compose up -d` fails and changes nothing in `data/`; until the new file is there running sandboxes run on, but their apps do not answer.
- **An upgrade goes one minor version at a time, and anything older is refused.** `p9m-executor` records the version that ran last in `data/executor/version.json`. At the next start, before anything is moved, data that is more than one minor version older stops `docker compose up -d`: the log names the version to install first, nothing in `data/` is changed, and the old version can simply be started again. 0.26 itself refuses data from before 0.25. Data that a newer version wrote is refused the same way: there is no way back to an older version. `check-host.sh`, run as root, says it before the upgrade. Backups are restored whatever their age: they name their version from now on, and `restore-backups.mjs` notes one that is much older, or newer ([Upgrading](docs/upgrading.md)).
- **The lists of access tokens and SSH keys move from `data/` to `data/login`**, at the first start. The originals stay beside them as `.moved`: delete them once you are sure. If `data/` is on a file system where root cannot give files away (NFS with `root_squash`), the start stops before anything is moved.
- **Wrong sign-in settings no longer stop everything.** With example secrets behind an `https://` address, or OIDC open to anyone, only `p9m-login` does not start: signing in and the API answer `503`, and the sandboxes go on.
- **An OIDC provider in a container of the same host has to be on the new network `login-net`**, and what an override file gave `p9m` for signing in (`extra_hosts`, a CA certificate, `OIDC_*`) belongs to `p9m-login` now ([Upgrading](docs/upgrading.md#to-0260-the-login-service)).
- **The admin scripts need `p9m-login` running**, besides `p9m`.
- **A sandbox's details open as a page of their own**, as wide as the Overview, with **← Back** at the top, in place of the drawer beside the list. The tabs are the same; beside the open one are always in view its CPU, memory and disk use, its sleep times, warnings and last backup. The address stays `/?open=<name>`: the browser's Back and Forward, a reload and a link to it work, and Back gives the list filtered and scrolled as it was. A sandbox's name in the list is a link now, so the keyboard can open it, also in a tab of its own. Leaving asks first when something you typed is not saved; when the whole page is left (another page, a reload, the tab closed) the browser asks, except a few on phones.
- **What is shown of a sandbox's own Docker has limits.** At most 100 container logs are followed for a sandbox, all its viewers together (until now 200 in each view), 300 for all sandboxes of a user and 600 on the server, less for a user when others follow many; what is left out is said in the view. At most 1000 containers and 1000 volumes are listed, and a list of more than 2 MiB is refused.
- **`p9m` and `p9m-executor` are checked every 10 seconds instead of every 2**, which takes some of the constant load off Docker. After an update the page can take a few seconds longer to answer (longer still on a Docker older than 25). In the new `docker-compose.yml`.

### Fixed

- **An open sandbox page no longer fills the audit log.** Each read of a sandbox's details wrote an `executor.claudeLogin.refresh`, and the look at each running sandbox's companion containers an `executor.timers.restartCompanions` every minute. The first is now recorded only when refused, the second only when it started something or failed.
- **Small things in the web UI:** text areas look like the other fields; the New sandbox dialog says the name is optional, until you type one; the Files buttons stand on one line; the CPU and memory bars of the Overview keep their width beside a long text; the Registry tab's `docker push` line has the sandbox's own name; and on a phone the sandbox's buttons fit on one row.
- **The New sandbox dialog checks the name before it is sent.** Browsers ignored the field's rule, since they could not read it.
- **Every `sysbox-vm` sandbox had the same machine-id, the image's.** Each now has its own, a copy and a backup restored as a new sandbox too; an existing one gets it at its next start.
- **A few failed SSH sign-ins no longer lock everybody out of a sandbox.** All connections come to it from one address, so a stranger's failures counted against its owner.
- **A long paste no longer closes the terminal.** The page sent it in one message, and more than 64 KiB of one is not taken. It now goes in pieces; past 2 MiB that what runs in the terminal has not read yet the rest waits in the browser, and the terminal says so.
- **Closing a terminal ends its shell where `sh` is dash too** (Debian, Ubuntu, and the sandbox's own terminal). It ran on, with what was started in it, until the container stopped.
- **A woken sandbox no longer now and then stays awake with its apps unreachable for some minutes.** Sablier 1.18.0 could lose the sessions of a sandbox's containers without stopping them ([sablier#1110](https://github.com/sablierapp/sablier/issues/1110)): one of them stopped, the others ran on, until Purgatorium put it right about five minutes later. Sablier is now 1.19.1.
- **A sandbox that sysbox-fs lost a mount of starts again** ("Initialization error for container-id"). Now and then, on a server where other sandboxes run, sysbox 0.7.2 took a start for failed; the create failed, or Start and Restart of that sandbox failed from then on, until a deep sleep. Its containers are now made anew once, as after a deep sleep: everything in its volumes stays; on `sysbox` what was installed outside them goes.
- **Deleting a `qemu` sandbox no longer takes minutes.** Its archive was made by reading the sandbox's whole disk limit, empty parts included; they are now left out. Such an archive's `docker_data` needs GNU tar or bsdtar to unpack, not BusyBox's (`alpine`): the command in [Delete = archive](docs/archive.md) is changed, and works for older archives too. The archives of the other runtimes are as they were.
- **A full disk during a delete, a copy or an export no longer ends the process that makes it.** It ended `p9m-executor`, with whatever else it was doing. The delete now fails with the reason, the sandbox stays, and the unfinished archive is removed.
- **A full disk no longer shuts users out of SSH.** A sandbox's `authorized_keys` was emptied before the new keys were written: when that failed, no key opened it until the next change of the keys. Now the old ones stay.
- **Archiving a sandbox no longer needs room for it twice:** Docker also wrote each archive, and each copy, into the log of the container that made it.
- **An archive restored by hand no longer takes a `qemu` sandbox's whole disk limit on the host**, with the new command in [Delete = archive](docs/archive.md).
- **The README's *Try it on your laptop* turns the admin's password sign-in on.** It is off by default, so the password it told you to sign in with was not accepted.
- **`SANDBOX_QUOTA_MAX` and `FILES_MAX_UPLOAD` work.** `docker-compose.yml` never passed them on, so whatever `.env` said, nobody could run more than `SANDBOX_QUOTA` sandboxes and an upload could have 100 MB. If you have `SANDBOX_QUOTA_MAX` in `.env`, look at it before you upgrade: `0` means no maximum.
- **The admin's Overview shows the whole server's CPU and memory again**, beside what the sandboxes use. Since 0.24.0 it showed the sandboxes' only: `p9m-executor` measured the server, and `p9m` looked for the figure in its own process.
- **A Claude desktop session no longer waits at each connection for an image its sandbox cannot pull.** After an upgrade to a new minor release a sandbox pulls the new claude-code image; where its outgoing firewall refused the registry, each connection waited about 20 seconds and left a failed event in the audit log, though the container it had worked. That container now goes on, only the first connection waits, and the pull is tried again after an hour. The log and the answer say why it failed, and what to allow if it was the firewall: `ghcr.io` and `pkg-containers.githubusercontent.com` ([Claude desktop app](docs/claude-desktop.md#the-claude-code-container)).
- **A backup can be restored in place also when the owner's address has a `$`.** It was refused as another sandbox's, to the admin too, unless it was made in deep sleep.
- **Loading a large image in a `qemu` sandbox no longer gets its VM killed for memory** (the VM then started again, and what ran in it was lost): foxglove 0.16.0. An existing `qemu` sandbox gets it by being restarted once at Purgatorium's first start; the containers in it come back only with a restart policy ([Upgrading](docs/upgrading.md#to-0260-the-login-service)).

## [0.25.1] - 2026-12-23

Recommended for every server where people you do not fully trust have a sandbox. From 0.25.0: download the new `docker-compose.yml` as in [Upgrading](docs/upgrading.md) and start it; running sandboxes go on running.

### Security

- **A sandbox's Docker can no longer stop the web service with a malformed answer.** Whoever has root in a sandbox decides what its Docker answers, and some answers ended the web service's process, or kept it from reading the other sandboxes' app access, for everyone on the server. Such an answer is now an error for that sandbox only. A log view follows at most 200 containers at once, and says when there are more.

## [0.25.0] - 2026-12-22

Upgrading from 0.24: read [Upgrading](docs/upgrading.md#to-0250-the-web-service-with-fewer-rights) first, above all with a runtime of your own, a `backup/storage.env` with unusual names, or a host folder with Purgatorium's own files mounted into a sandbox. Coming from 0.23.9 or older: read 0.24.0's note too.

### Security

- **What Purgatorium may ask Docker is down to what it runs.** `docker-filter` lets `p9m-executor` use only the images of the shipped runtimes and of its own helpers, run only the helpers' own commands, word for word, run commands only in the sandbox itself, mount only a sandbox's own files, by name, and make volumes and networks only under a sandbox's own name. This narrows what a mistake in the executor can do; whoever takes the executor over must still be counted as root on the host ([Security](docs/security.md#where-to-run-it)), so give Purgatorium a server of its own. A runtime of your own may need a setting: see [Upgrading](docs/upgrading.md#to-0250-the-web-service-with-fewer-rights).
- **Traefik is 3.7.23 (it was 3.6.25).** Traefik's 3.6 line gets no more fixes; the new one closes public advisories, such as a request form that passed rules bound to a path ([GHSA-f52w-8j3h-j724](https://github.com/traefik/traefik/security/advisories/GHSA-f52w-8j3h-j724)). An own file in Traefik's dynamic configuration may be read more strictly: see [Traefik's migration notes](https://doc.traefik.io/traefik/v3.7/migrate/v3/).
- **Backups and copies can no longer mount.** Their containers keep `CAP_SYS_ADMIN`, which they need for the attributes of Docker's layers, but with a seccomp profile without mounting, namespaces and all but a terminal's `ioctl` requests. On a host whose Docker has no seccomp no backup or copy is made.
- **The web service has fewer rights in its container, and can run without root.** Its root file system is read-only, it has two capabilities (`DAC_OVERRIDE`, `NET_BIND_SERVICE`) and no program in it can gain more. With `WEB_USER=10001:10001` in `.env` it runs without root and without any capability; a one-shot service, `p9m-web-data`, gives it its files before each start, and back with `WEB_USER=0:0`. The default stays `0:0` in this release; from the next one the web service runs without root only, and a `WEB_USER=0:0` line must then be removed. A sandbox's folder is now `0750` with the group `10001` (it was `0700`). See [Security](docs/security.md#the-web-service).

### Changed

- **A `docker-compose.yml` from before 0.24.0 (without `p9m-executor`) is refused.** The web service no longer does the Docker work itself: with such a file it does not start, says in its log what to do, and changes nothing in `data/`. Download the new file before `docker compose up -d`: until it is there, the sandboxes' apps cannot be reached, and running sandboxes, also those in use, fall asleep when their idle timeout is over and are not woken. `GET /me` no longer has `server_warnings`. See [Upgrading](docs/upgrading.md#to-0250-the-web-service-with-fewer-rights).
- **Names in `backup/storage.env` that could choose a program to run are refused** (`PATH`, `LD_*`, `RESTIC_PASSWORD_COMMAND` and others, [the list](docs/backups.md)): backups fail until they are removed, and the log of `p9m-executor` names them.
- **A host folder with Purgatorium's own files can no longer be mounted into a sandbox:** one that is, holds or is inside `opt/sandboxes`, Purgatorium's own folder, a local `BACKUP_REPOSITORY`, or Docker's or containerd's folder or socket. A sandbox that has one keeps it until its container is made anew, which is refused until you unmount it (Purgatorium does not take it down by itself for a move); the log of `p9m-executor` names it at each start. See [Upgrading](docs/upgrading.md#to-0250-the-web-service-with-fewer-rights).

### Fixed

- **Host folders can be mounted again.** Since 0.24.0 the executor looked for the folder in its own container, which has none of the host's, and refused every one.
- **A sandbox no longer counts as started with a part of it left down.** When Docker's list left out one of the containers just made, that one was not started and nothing said so. `docker compose` now starts the whole sandbox then, or gives the error.

## [0.24.2] - 2026-12-22

Upgrading from 0.24.1: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.24.2/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.24` or `0.24.2`), then `docker compose pull && docker compose up -d`. The gateway image is the same (`p9m-egress:0.3.0`): no gateway is made anew. From 0.23.9 or older: read 0.24.0's note too.

### Security

- **A sandbox made before 0.12.22 could make the web service hand out one of its own files.** Such a sandbox could write its own `certs` folder; a link its owner left there was followed when the sandbox's Docker keys were read, and the web's files include its secrets. The keys are now read without following links. On a server that others had sandboxes on before 0.12.22, upgrade soon. Servers first installed with 0.12.22 or later are not affected.

## [0.24.1] - 2026-12-22

Upgrading from 0.24.0: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.24.1/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.24` or `0.24.1`), then `docker compose pull && docker compose up -d`. The gateway image is the same (`p9m-egress:0.3.0`): no gateway is made anew. From 0.23.9 or older: read 0.24.0's note too.

### Fixed

- **Backups over sftp with keys in `backup/ssh` work again.** Since 0.24.0 `docker-filter` looked for that folder at the web service, which no longer has it, and refused every such backup. Other storages were not affected.

## [0.24.0] - 2026-12-22

Upgrading from 0.23.9: read [Upgrading](docs/upgrading.md#to-0240-the-executor-the-web-service-without-docker) first. Download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.24.0/docker-compose.yml` (it adds the `p9m-executor` service; if `.env` sets `P9M_VERSION`, set it to `0.24` or `0.24.0`), then `docker compose pull && docker compose up -d`. The old `docker-compose.yml` still works for 0.24.x, with a warning; 0.25.0 refuses it. The gateway image is the same (`p9m-egress:0.3.0`): no gateway is made anew.

### Security

- **The web service holds no Docker access any more.** A new service, `p9m-executor`, does everything Purgatorium does to Docker and to the sandboxes' folders, behind a Unix socket only the web reaches. It has no network and none of the web's secrets, checks every call again (who may do what, runtime, template, limits, host folders), and keeps its own audit log, whose events reach the Audit page. A break-in into the internet-facing web service no longer reaches the Docker socket or the host's files.

### Changed

- **The executor's files are in `data/executor`**, copied there from `data/` by the one-shot `p9m-executor-data` before the executor starts (the originals stay, for a rollback; the executor never mounts `data/`). The backup settings go to `p9m-executor` only.
- **The audit log has a `request` field**: the web request's id, in the executor's events for that request too.
- **The admin scripts run in `p9m-executor`** (`docker compose exec p9m-executor node /app/scripts/…`): copy, export and restore from backups ask the web over a socket that takes only their routes. Copies and exports are written to `data/executor/copies` and `data/executor/exports`.
- **What the split costs:** measured with 40 sandboxes, the list of sandboxes takes 37-50 ms instead of 23-27, a large download about a fifth longer, and `p9m-executor` uses about 100 MB of memory. Creates and terminals are about as fast as before.

### Fixed

- **A sandbox deleted or stopped right after its create is gone in seconds, not three minutes** (sysbox). The stop signal was lost in the sandbox's first second, and Docker waited the whole grace period before it killed it. Sandboxes made from this release on have the fix.
- **A sandbox Purgatorium was stopped during the backup of runs again for good.** Docker went on with the backup's stop of it after Purgatorium was gone, so the start at the next start of Purgatorium could find its container still running and start only the rest, and the container then stopped. Its stop is now ended first.

## [0.23.9] - 2026-12-21

Upgrading from 0.23.8: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.23.9/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.23` or `0.23.9`), then `docker compose pull && docker compose up -d`. The gateway image is the same (`p9m-egress:0.3.0`): no gateway is made anew. From 0.23.7 or older: read 0.23.8's note too.

### Fixed

- **The console was still slow on a server with many containers: the list shared since 0.23.8 was hardly ever used.** Requests that only read something (the host's size in the signed-in user's own details, the backup settings with every list and every sandbox's details, a gateway's dropped traffic) made Purgatorium forget the list, as if they had changed a container, so Docker was asked for it again each time. Only what does change something forgets it now. The 2 seconds also count from when Docker answered, not from when it was asked: a list that took 2 seconds was out of date the moment it came. A change made outside Purgatorium (Sablier waking or sleeping a sandbox) can show later by the time Docker takes to answer.

## [0.23.8] - 2026-12-21

Upgrading from 0.23.7: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.23.8/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.23` or `0.23.8`), then `docker compose pull && docker compose up -d`. The gateway image is the same (`p9m-egress:0.3.0`): no gateway is made anew. From 0.23.6 or older: read 0.23.7's note too.

### Changed

- **The console answers much faster on a server with many containers.** Nearly every request (the signed-in user's own details too), the CPU and memory sampling every 5 seconds and Traefik's refresh each asked Docker for its whole list of containers, which took 1-3 seconds on a host with ~160 containers, and kept Docker busy. Purgatorium now shares one list for 2 seconds, also with the requests made while it is being asked, and asks again after anything it changed (a create, a start, a stop). A change made outside Purgatorium (Sablier waking or sleeping a sandbox) shows within those 2 seconds.

## [0.23.7] - 2026-12-21

Upgrading from 0.23.6: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.23.7/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.23` or `0.23.7`), then `docker compose pull && docker compose up -d`. The gateway image is the same (`p9m-egress:0.3.0`): no gateway is made anew. Existing VM (`sysbox-vm`) sandboxes keep their volumes; only new ones get the overlay folders, and the first new one of an image prepares that image's base once. From 0.23.5 or older: read 0.23.6's note too.

### Changed

- **A sandbox's containers start at the same time now, ~2 seconds faster per create** (and per wake from deep sleep). Docker Compose started them one after another, about a second each, even those that wait for nothing: frps after the sandbox, socat after frps. Purgatorium now creates them all and starts each one as soon as what it depends on has started; the sandbox still starts only after its egress gateway. Measured on one server: the containers of an empty sandbox were up in 3.5 s instead of 5.4–5.9 s.
- **A new `sysbox-vm` sandbox is made in about half the time.** Its `/etc`, `/usr`, `/var` and `/opt` are no longer volumes that Docker fills with a 145 MB copy of the image at every create. They are overlays: the image's folders are copied once per image into a shared, read-only base under `opt/sandboxes/.Bases`, and the sandbox keeps only its own changes in its own directory. On the test host the sandbox container's create and start take about 3 seconds instead of 6, and a new machine's own changes take about 8.5 MB instead of 145 MB. Inside, nothing is different: what you install, change or delete survives sleep, deep sleep and a recreated container. Backups save the sandbox's own changes, with deleted files, attributes and owners; disk use counts them and not the shared base. Bases that no sandbox uses are removed. Sandboxes made before keep their volumes and work as before. A newer image does not change an existing sandbox's system folders, as before ([System folders](docs/sysbox-vm-system-folders.md)).
- **The Docker filter allows one more shape of volume,** exactly that overlay: its lower folder a base, its upper and work folders in the sandbox's own directory, no other option and no symlink. Of the host's `/etc` it lets a helper read only `/etc/subuid` and `/etc/subgid`, for Sysbox's id range.

### Fixed

- **Creating a sandbox took much longer than it should through the Docker filter** (a VM sandbox ~30 s, of which ~20 s were the filter's own lookups): for each volume, network and container of the new sandbox, the filter asked Docker for the project's whole container list again, one after another. A project's list is now kept for 2 seconds and shared by the calls that ask at the same moment. The filter's log names any check that takes longer than half a second (`slow check p9m ...`).

## [0.23.6] - 2026-12-21

Upgrading from 0.23.5: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.23.6/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.23` or `0.23.6`), then `docker compose pull && docker compose up -d`. The gateway image is the same (`p9m-egress:0.3.0`): no gateway is made anew. From 0.23.4 or older: read 0.23.5's note too.

### Changed

- **Inside, everything that runs Docker or writes in a sandbox's folder goes through one entry point now** (the first step towards running it as a process of its own, apart from the web server). Nothing works differently, apart from the fix below. The two still run in one process: the parts are not yet kept apart from each other, and a break-in into the web server still reaches everything it did before.

### Fixed

- **A gateway that could not be restarted after a change of mode (or of the never list) kept its old configuration** until its next start, and asking for the same mode again did nothing and gave no warning. Purgatorium now tries again every 20 seconds until it works, and a mark in the sandbox's folder (`envoy.yaml.pending`, gone once the gateway is told) makes a sandbox's start, Purgatorium's own start and any later change try again too. Every connection was decided by the new rules meanwhile too.

## [0.23.5] - 2026-12-20

Upgrading from 0.23.4: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.23.5/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.23` or `0.23.5`), then `docker compose pull && docker compose up -d`. The gateway image is the same (`p9m-egress:0.3.0`): no gateway is made anew. From 0.23.3 or older: read 0.23.4's note too; from 0.22.x: read 0.23.0's note first.

### Fixed

- **An allowed ping could be lost while the gateway's list of allowed addresses was made anew** (after an entry was added or removed, and once at the next 20-second round): the list was emptied and filled in two commands, and a ping sent between them was dropped and noted as dropped. Both are one command now, which the Docker filter knows word for word. With more than 16 addresses this holds for the first 16, the entries' own addresses before those of looked-up names.

## [0.23.4] - 2026-12-20

Upgrading from 0.23.3: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.23.4/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.23` or `0.23.4`), then `docker compose pull && docker compose up -d`. At the first start every gateway is made anew once on `p9m-egress:0.3.0`: open outgoing connections drop, the sandboxes run on ([Upgrading](docs/upgrading.md#to-0234-the-gateway-image-p9m-egress030)). From 0.23.0 or 0.23.1: read 0.23.2's note too; from 0.22.x: read 0.23.0's note first.

### Added

- **An admin may allow ping, per sandbox, to a name or an address.** A new kind of entry on a sandbox's **Allowed here** list, `ping prog.hu`: ping to a name, `*.name`, or one public IPv4 address passes the firewall, until removed or for 1 hour, in block and monitor mode. It opens no connection, and a connection entry still opens no ping. Only an admin adds or removes one; the owner sees it. On the admin's **Outgoing** tab a dropped ping line has **Allow ping** (the names looked up for its address, else the address), and **+ Add** has **Ping only**. Over the API: `{"host": "prog.hu", "ping": true}` in `POST` and `DELETE /sandboxes/:name/egress/entries` (others get `403`); `GET /sandboxes/:name/egress` lists it with `ping: true`. Purgatorium gives the gateway the addresses: for a name, the public ones the sandbox's own lookups give, each for an hour after the lookup; never a private address, the host's or one on the never list. A ping entry for a name lets the sandbox look it up in block mode, its `A` records only. UDP other than DNS still never passes ([Ping](docs/egress.md#ping-the-admin)).

### Changed

- **A removed entry waits again.** **Remove** on a sandbox's **Outgoing** tab no longer makes the address vanish: it goes back to **Waiting**, marked *removed*, to be allowed again or refused; so does an entry whose hour is over. Not while something else still allows it, and it makes no notice until the sandbox tries it again. `waiting` in `GET /sandboxes/:name/egress` has `was` (`removed` or `expired`) for these.
- **Allowing a name asks for the port, 443 unless another is chosen** (80, both, or any other), also for **1 hour**, in **+ Add** and on the page for owners without the web UI. Until now a name opened 80 and 443 unless a port was typed. The API is as before: an entry without a port is 80 and 443; entries made before stay as they are.
- **The egress gateway's image is now `ghcr.io/csakaszamok/p9m-egress:0.3.0`:** it forwards an echo request to an address in its set `ping_ok`, out as itself, and its answers back; at most 50 a second and 1500 bytes each; everything else is as before. It turns forwarding on itself, for its two network devices, only once its rules are in (`net.ipv4.ip_forward` stays `0`). The Docker filter lets Purgatorium change that set in a gateway (`nft add`/`delete element` of up to 16 addresses, `nft flush set`, word for word) besides reading what was dropped, and nothing else. At the first start after the upgrade every sandbox's gateway is made anew once on it: its open outgoing connections drop; the sandboxes themselves are not made anew ([Upgrading](docs/upgrading.md#to-0234-the-gateway-image-p9m-egress030)).
- **`check-host.sh` hints at `net.core.devconf_inherit_init_net=2`:** without it a gateway forwards unfiltered for a few milliseconds at each start, before its rules, as since 0.23.0 ([What it does not protect from](docs/security.md#outgoing-traffic-what-it-does-not-protect-from)).
- **The Outgoing tab says ping passes only where an admin allowed it,** in its dropped section, in monitor mode and by **Firewall off**; UDP other than DNS never.

### Fixed

- **The Claude desktop app's sandbox page says when you are signed in with another account:** it was a bare 404 (Traefik's not-found page took the place of its own text). Now it names the account you are signed in with and has a **Sign out** that brings you back to it after you sign in with the account the app is set up with. Nothing of the request is shown, not whose it is.

## [0.23.3] - 2026-12-19

Upgrading from 0.23.2: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.23.3/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.23` or `0.23.3`), then `docker compose pull && docker compose up -d`. At the first start every gateway is made anew once on `p9m-egress:0.2.0` with a new Envoy configuration: open outgoing connections drop, the sandboxes run on ([Upgrading](docs/upgrading.md#to-0233-the-gateway-image-p9m-egress020)). From 0.23.0 or 0.23.1: read 0.23.2's note too; from 0.22.x: read 0.23.0's note first.

### Added

- **A sandbox's name in the Audit log is a link:** it opens All sandboxes with that sandbox's panel (`/admin?open=<name>`; a sandbox list also opens one from `?open=`).
- **A sandbox's Outgoing tab lists what the firewall dropped.** Ping and other protocols, and UDP other than DNS, never pass the gateway; until now nothing said where they went. A section **Dropped by the firewall (24 hours)** after where it talked to shows one line per destination, such as `ping → prog.hu (94.199.48.135) · 12× · 3 min ago`, with the names the sandbox looked up for the address. There is no **Allow**: these never pass, in either mode; an admin's tab points at **Firewall off** for a sandbox that needs them. At most 100 destinations, each for 24 hours after its last packet, since the gateway's last start. `GET /sandboxes/:name/egress` (MCP `get_sandbox_egress`) has `dropped: [{ protocol, address, port?, names?, count, last }]`, left out when the gateway cannot be read. Purgatorium reads it from the gateway (`nft -j list set inet egress dropped`) at most every 10 seconds; the Docker filter lets that one command run in a gateway, word for word, and nothing else.
- **The Advanced view for users:** `USER_CONSOLE=advanced` signs users in on `UI_HOST` as `true` does, in the Simple view, and lets them switch to Advanced in the account menu. There their browser session may call what their own access token may, on their own sandboxes only: the terminal and logs, Files, Containers, Registry, the Overview, their access tokens and SSH keys. The admin's parts stay the admin's; `true` and unset are as before ([The console for users](docs/web-ui.md#the-console-for-users)).

### Changed

- **The egress gateway's image is now `ghcr.io/csakaszamok/p9m-egress:0.2.0`:** it notes what its rules drop; what it lets through is the same. At the first start after the upgrade every sandbox's gateway is made anew once on it: its open outgoing connections drop; the sandboxes themselves are not made anew ([Upgrading](docs/upgrading.md#to-0233-the-gateway-image-p9m-egress020)).
- **A waiting name without a port says it is a refused name lookup:** allowing it lets connections to that name on ports 80 and 443 out, not ping. A ping's lookup waited as the name alone, and allowing it seemed to do nothing.
- **Disk now counts everything a sandbox keeps on the host:** besides every volume of its compose project (the inner Docker's `docker_data`, and `/opt`, `/root`, `/home`, `/srv`, on `sysbox-vm` also `/etc`, `/usr`, `/var`), which it counted before as one number, also the writable layers of its containers (`/tmp`, installed packages); not the shared base images. The list's Disk column and the Resources tab show the total; their hover says what it is made of (*1.2 GB: inner Docker 143 MB, /root 900 MB, /home 150 MB, containers 10 MB*). `disk.used` in the API is the total; the new `disk.parts` gives the parts (`disk.paths` where the sandbox sees each volume). The disk limit applies to the total, so after the upgrade some sandboxes may go over theirs: it only warns; the admin raises it with **Change limits…**. Each sandbox is measured again in the first minutes after the upgrade, an asleep one too.

### Fixed

- **A connection that stays open is listed under where the sandbox talked to while it is open.** The gateway logged a connection only when it closed: one open for hours, such as Claude Code's to `api.anthropic.com`, was not listed for hours, and its bytes came at the end. Now it is listed when it connects, and its bytes are added every minute; the totals are the same. Purgatorium writes each gateway's Envoy configuration anew at its first start after the upgrade, as the gateways are made anew on their new image (above); nothing else is to be done.

### Security

- **A browser sign-in reaches the API only from Purgatorium's own pages:** a request the browser marks as coming from another site (`Sec-Fetch-Site` other than `same-origin` or `none`) is refused with 403, reads included, for the admin's sign-in as for a user's. A sandbox's app on a sibling `*.<domain>` address is same-site, so its requests carried the session cookie: it could start downloads, log streams and Docker calls in the signed-in person's name, and a link from anywhere could open a download on the console's address. Tokens, and browsers that do not send the header, are not affected.

## [0.23.2] - 2026-12-19

Upgrading from 0.23.0 or 0.23.1: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.23.2/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.23` or `0.23.2`), then `docker compose pull && docker compose up -d`. At the first start every gateway is made anew once on `p9m-egress:0.1.0`: open outgoing connections drop, the sandboxes run on ([Upgrading](docs/upgrading.md#to-0232-the-gateway-image-p9m-egress010)). From 0.22.x: read 0.23.0's note first.

### Added

- **Waking a sandbox from the console counts up, and says how long it usually takes:** the list and the panel show `waking… 0:07 (usually ~12 s)`, the average of its last 5 wakes from sleep, or from deep sleep, whichever it wakes from (until one was measured, the time alone). Every wake Purgatorium makes is timed (**Wake**, the terminal, a visit to its address), until its containers run; one that fails does not count. Kept in `data/wake-times.json`, over a restart. `GET /sandboxes` and `GET /sandboxes/:name` have `wake_s: { sleep, deep_sleep }` (seconds) once a wake was measured.

### Changed

- **The egress gateway's image is now `ghcr.io/csakaszamok/p9m-egress:0.1.0`:** it goes by a version of its own (`images/egress/VERSION`), apart from Purgatorium's. It is the same gateway; `1.0.0` stays published for 0.23.0 and 0.23.1. At the first start after the upgrade every sandbox's gateway is made anew once on the new image: its open outgoing connections drop; the sandboxes themselves are not made anew (a running one runs on, a sleeping one's gateway is made again stopped, a deep-sleeping one only gets its compose file rewritten). Held and locked sandboxes are left for later, as for any move of the firewall's.
- **A sandbox's Outgoing tab names the firewall, and says ping and UDP do not pass.** The admin's buttons are now **Firewall off** and **Firewall on** (they were **No gateway** and **Put behind a gateway**; the API is unchanged), under a **Firewall** heading that says ping and UDP other than DNS never get out through it. Monitor mode's sentence says the same: it lets every connection out, not every packet.
- **The claude-code-minimal and claude-code-ecc templates' images are refreshed weekly, when a new Claude Code is out**, no longer with each release (by hand too, from the repository's Actions tab). Each is tagged `latest` and `cc-<Claude Code version>`; the minimal image says its version in the label `dev.p9m.claude-code.version`. Their release tags (`0.23.1`, `0.23`) stay as they are, and none is made for later releases: a pinned image goes by `cc-<version>` now. The claude-code-ssh image is still built with each release.

### Fixed

- **`POST /me/active` no longer fails with 500 over https.** It read the renewed cookie's value as if it were named `p9m_session`, while over https it is `__Host-p9m_session`: the console's sign-out timer was not told the time left, and the server's log filled with `Cannot read properties of null (reading 'seen')`. The renewed cookie itself was set.

- **A sandbox's panel no longer redraws itself every few seconds while the sandbox is in use.** Each request that keeps its session alive moves the time it would sleep, and the panel was drawn anew on every poll for it: an open tab lost its scroll and what was unfolded. The countdown now moves in place.

- **A refused name lookup leaves the Waiting list once the name is allowed on a port.** A lookup refused in block mode waits as the name alone (`prog.hu`); allowing `prog.hu:443` (or `:80`) lets the lookup through, but the line stayed, as it was read as 80 and 443 both.

- **A sandbox whose compose file still names an older gateway image can start.** One the start's migration left for later (held for a restore, locked, or the firewall not ready) and that has no gateway container (deep sleep, or taken down for a restore) would have had its gateway refused by the Docker filter, which lets a gateway be made only on this release's image, until Purgatorium's next start. Its file now gets this release's image right before Purgatorium starts it.

## [0.23.1] - 2026-12-19

Upgrading from 0.23.0: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.23.1/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.23` or `0.23.1`), then `docker compose pull && docker compose up -d`. Purgatorium and `docker-filter` are recreated (a few seconds without the web interface, open terminals drop); sandboxes keep running, none is recreated. From 0.22.x: read 0.23.0's note first; with 0.22's `docker-compose.yml` there is no firewall, and the admin's Outgoing traffic page now says so. Nothing to do in the Claude desktop app.

### Fixed

- **The admin's Outgoing traffic page no longer looks in force while the firewall is off.** With the firewall off for the run (an old `docker-compose.yml` without `egress-net`, `EGRESS_FIREWALL=off`, a bad `EGRESS_NET`, Docker Engine older than 25.0) the page showed the base list, the never list and the mode for new sandboxes as if they worked, while nothing was filtered, caught or counted. It now says so on top, with why and what to do (for an old `docker-compose.yml`: download this release's and run `docker compose up -d`); while the firewall is not ready yet, it says that. A sandbox's **Outgoing** tab tells an admin why too; its owner keeps the plain sentence. `GET /egress/settings` has `firewall: { status, why }`, and `GET /sandboxes/:name/egress` has `off_why` for an admin.

## [0.23.0] - 2026-12-19

Upgrading from 0.22.x: **read this first** ([Upgrading](docs/upgrading.md#to-0230-outgoing-traffic-through-a-gateway)). **Docker Engine 25.0 or newer is required: update Docker first, or the firewall stays off (a warning says so).** **At its first start every sandbox is made anew once** (running programs stop; in a running sandbox only the containers with a restart policy start again by themselves; volumes and files are kept), takes a `/28` of `SANDBOX_SUBNET_POOL` and put behind a gateway, in monitor mode with private addresses open, so what works today goes on working; its image moves to foxglove 0.15.0 where it is older. Purgatorium writes every gateway's configuration at each start, and restarts one whose configuration changed. **New sandboxes start in block mode.** **UDP other than DNS, and ping, stop working** behind a gateway: an admin gives a sandbox that needs them **No gateway** on its **Outgoing** tab. `EGRESS_FIREWALL=off` in `.env` before the upgrade keeps everything as it was. Left without a gateway, and shown as not filtered: sandboxes on a custom runtime, those left from `dind`, those whose image cannot move; held ones are moved at the next start, locked ones once unlocked. Download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.23.0/docker-compose.yml` (it adds the network `egress-net` and `EGRESS_FIREWALL`, `EGRESS_NET`, `HOST_ADDRESSES`; with the old file there is no firewall, and the log says so; if `.env` sets `P9M_VERSION`, set it to `0.23` or `0.23.0`), set `HOST_ADDRESSES` (`bash setup.sh` fills it in), run `./check-host.sh` (Docker Engine 25.0 or newer, a free range for `egress-net`), then `docker compose pull && docker compose up -d`. To go back to 0.22, first set `EGRESS_FIREWALL=off` and start once.

### Added

- **Outgoing traffic goes through a gateway.** Each sandbox gets a gateway beside it (Envoy, in the new image `ghcr.io/csakaszamok/p9m-egress`) that root in the sandbox cannot go round; Purgatorium decides on every connection and every name looked up. **Block** mode lets out only what is allowed, **monitor** mode everything but private addresses and the never list, and lists where it talked to. A sandbox panel's new **Outgoing** tab shows what was refused, with **Allow**, **1 hour** and **Refuse**, what is allowed, and where it talked to in the last 30 days; a mark in the list and a notice say when something waits. The admin's new **Settings → Outgoing traffic** page holds the base list (package registries, GitHub, what Claude Code needs), the never list, the mode for new sandboxes, and what waits for an admin: only an admin allows private addresses and the host's own. Allowing needs a browser session: no token, `ADMIN_TOKEN` included, and no MCP tool. An agent sees what was refused at `http://egress.p9m` inside the sandbox, or with the MCP tools `get_sandbox_egress` and `request_sandbox_egress`, and can ask for an address with a reason. A sandbox cannot have an answer sent to an address it chose: the gateway drops what comes from outside the sandbox's own network. If Docker does not answer about Purgatorium's own container at its start, the firewall is not taken as off: no sandbox is made until a restart (`503`). Purgatorium warns at each start while `HOST_ADDRESSES` is empty. New audit events `egress.*`. New settings `EGRESS_FIREWALL`, `EGRESS_NET` and `HOST_ADDRESSES`. See [Outgoing traffic](docs/egress.md), and what it does not protect from in [Security](docs/security.md#outgoing-traffic-what-it-does-not-protect-from).

### Fixed

- **A sandbox's own Docker can no longer fill Purgatorium's memory with its answers:** an answer is read up to 8 MB and for 30 seconds, an error's text up to 64 KB. The log view leaves lines out when they come faster than it can show them, and says how many.

## [0.22.6] - 2026-12-17

Upgrading from 0.22.5: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.22.6/docker-compose.yml` (it passes `USER_CONSOLE`, and `USER_VIEW_SWITCH` is gone; if `.env` sets `P9M_VERSION`, set it to `0.22` or `0.22.6`), then `docker compose pull && docker compose up -d`. Purgatorium and `docker-filter` are recreated (a few seconds without the web interface, open terminals drop); sandboxes keep running, none is recreated. To let users into the web UI, set `USER_CONSOLE=true` in `.env` and register `https://<UI_HOST>/auth/callback` with the OIDC provider, if it is not yet ([The console for users](docs/web-ui.md#the-console-for-users)); without it they sign in where they did. A `USER_VIEW_SWITCH` in `.env` can be deleted. From 0.22.2 or older: also read 0.22.3's note, which recreates most sandboxes once, and those of the releases in between. Nothing to do in the Claude desktop app.

### Added

- **How much a sandbox's cleanings freed in total.** **Details** showed only what the last stop freed, often `0B`; below it is now the total since the first stop counted (`prune_total` in `GET /sandboxes/:name`).
- **Users can have the web UI, too.** With `USER_CONSOLE=true` a user signs in on `UI_HOST` and creates and manages their own sandboxes there, in the Simple view, so a sandbox no longer needs Claude Code to be made. Off by default. The server lets a user's browser session call only what that view needs; the users' own address (`sbx.`) stays as it is. See [The console for users](https://csakaszamok.github.io/p9m/latest/web-ui/#the-console-for-users). `USER_VIEW_SWITCH`, which had no effect since 0.13.0, is gone.

### Fixed

- **A token limited to one sandbox could reach more of that sandbox's API than it may,** with a request path written so that the check and the router read it differently (a `#` or a `\` in it); from the code, also archive it. Never another sandbox. Such a path is answered with 400 now.

## [0.22.5] - 2026-12-17

Upgrading from 0.22.4: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.22.5/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.22` or `0.22.5`), then `docker compose pull && docker compose up -d`. Purgatorium and `docker-filter` are recreated (a few seconds without the web interface, open terminals drop); sandboxes keep running, none is recreated. From 0.22.2 or older: also read 0.22.3's note, which recreates most sandboxes once, and those of the releases in between. Nothing to do in the Claude desktop app.

### Added

- **A long-lived Claude login stored in a sandbox is shown, and can be removed.** After `/login` in a sandbox the login stays there, where everything that runs can read it. The sandbox's panel now says so, with *Remove…*; for its owner, `claude_login` in the sandbox's details and `DELETE /sandboxes/:name/claude-login`. The check runs in the sandbox and only says yes or no. See [A Claude login in a sandbox](docs/claude-desktop.md#a-claude-login-in-a-sandbox).

### Fixed

- **A sandbox can no longer fill Purgatorium's memory with what its commands and files send.** A command's output is limited to 16 MB, reading a file as text stops at 1 MB whatever size the sandbox said, and a download slower than the sandbox waits for the browser instead of collecting in memory; closing it also stops the reading.

## [0.22.4] - 2026-12-17

Upgrading from 0.22.3: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.22.4/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.22` or `0.22.4`), then `docker compose pull && docker compose up -d`. Purgatorium and `docker-filter` are recreated (a few seconds without the web interface, open terminals drop); sandboxes keep running, none is recreated. From 0.22.2 or older: also read 0.22.3's note, which recreates most sandboxes once, and those of the releases in between. Nothing to do in the Claude desktop app.

### Changed

- **The Audit log page is easier to read.** The table shows each event's ID, the one the line about the chain counts; that line now says what it is, *Log integrity*; *Clear* is *Clear filter*, as it deletes nothing; and *For auditors* is a box that opens, with a short description and links to the docs.
- **A click beside a sandbox's details closes them**, as ✕ and Esc do. Buttons, links and fields keep doing their own thing, another sandbox's row opens that one, and nothing closes while something you typed in the details is not saved.

### Fixed

- **A sandbox created right after `docker-filter` restarted falls asleep as any other.** Sablier hears no Docker events for some seconds then, and could open the session for a part of the sandbox only: after the idle timeout its addresses stopped answering while the sandbox itself ran on. Purgatorium now checks that the session covers the whole sandbox, and opens it again if not.

## [0.22.3] - 2026-12-17

Upgrading from 0.22.2: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.22.3/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.22` or `0.22.3`), then `docker compose pull && docker compose up -d`. Purgatorium and `docker-filter` are recreated (a few seconds without the web interface, open terminals drop). **At its first start every `sysbox`, `kata` and `qemu` sandbox is recreated once**: its data stays, a running one's apps are down for a few seconds. That one stop still has the old limit of 10 seconds: if a sandbox runs a database that needs longer, stop it by hand first. `sysbox-vm` machines are not touched. From 0.22.1 or older: also read the notes of the releases in between. Nothing to do in the Claude desktop app.

### Fixed

- **An app that needs more than 10 seconds to stop is no longer cut short when its sandbox falls asleep.** The sandbox killed its inner Docker after 10 seconds, so a container with a longer `stop_grace_period` (a database writing its data out) was killed with it; under `qemu` the inner Docker's disk could also be left unclean, to be repaired at the next boot. It now gets up to 60 seconds (foxglove 0.14.2), and the sandbox container 3 minutes to stop, `qemu` 4. Purgatorium moves the `sysbox`, `kata` and `qemu` sandboxes at its first start, which recreates each once; see [Upgrading](docs/upgrading.md#to-the-longer-stop-of-the-inner-docker).

## [0.22.2] - 2026-12-17

Upgrading from 0.22.1: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.22.2/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.22` or `0.22.2`), then `docker compose pull && docker compose up -d`. Purgatorium and `docker-filter` are recreated (a few seconds without the web interface, open terminals drop); sandboxes keep running, none is recreated. From 0.22.0 or older: also read the notes of the releases in between. Nothing to do in the Claude desktop app.

### Added

- **Tables sort by column.** A click on a column's head sorts the sandbox lists, the Overview's tables, the access tokens and the SSH keys; a second click turns the order round, a third gives the original one back. Remembered for each table in the browser.
- **The Audit log page finds any part of a value.** Who, Action, Target and IP match anywhere in the value, case ignored; in quotes the whole value. Over the API: `match=contains`; without it the filters are exact as before.
- **Show views of the audit log**, a checkbox on the Audit log page. Successful reads and checks of the log itself are left out of the page and its export until it is checked; they are recorded as before, and refused ones and exports always show. Over the API: `views=hide`; without it nothing is left out.

## [0.22.1] - 2026-12-16

Upgrading from 0.22.0: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.22.1/docker-compose.yml` (only its image version changed; if `.env` sets `P9M_VERSION`, set it to `0.22` or `0.22.1`), then `docker compose pull && docker compose up -d`. Purgatorium and `docker-filter` are recreated (a few seconds without the web interface, open terminals drop); sandboxes keep running, none is recreated, and none is locked. From 0.21.x or older: also read 0.22.0's note. Nothing to do in the Claude desktop app.

### Added

- **Lock a sandbox.** A locked sandbox stays asleep once it sleeps: no visit, SSH or TCP connection, terminal, Claude desktop app, API call, agent or Sablier wakes it until it is unlocked, and visitors read that it is locked. While it still runs, all works as ever (a restart and a backup too). The admin locks it in its panel, its owner on a page of their own (`/sandboxes/<name>/lock-page` on the users' address, signed in); no token can lock or unlock, so an agent cannot lift it, and an admin's lock only an admin lifts. Such calls answer 423 with `reason: "locked"`. Locking, unlocking and what still tries to wake it are in the audit log. See [Locking a sandbox](docs/sleep-wake.md#locking-a-sandbox).

### Fixed

- An owner who signs in from the link that asks for permission to copy their sandbox gets back to that page; until now they landed on the start page and had to open the link again.

### Docs

- The install and upgrade commands in the README, the docs and the scripts download the files of one given release instead of the latest, so nothing newer reaches a server unless you choose it; the release check refuses a release whose links name another version.
- The README has a section *For auditors*, the **Audit log** page links straight to it in the docs, and [For an audit](docs/audit-log.md#for-an-audit) has a row for NIS2 (Article 21, and point 3.2 of Implementing Regulation (EU) 2024/2690).

## [0.22.0] - 2026-12-16

Upgrading from 0.21.x: download this release's `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.22.0/docker-compose.yml` (it passes the new `AUDIT_LOG`, `AUDIT_KEEP` and `AUDIT_SYSLOG`; if `.env` sets `P9M_VERSION`, set it to `0.22` or `0.22.0` first), then `docker compose pull && docker compose up -d`. Purgatorium and `docker-filter` are recreated (a few seconds without the web interface, open terminals drop); sandboxes keep running, none is recreated. The audit log is on from that start: set `AUDIT_LOG=off` before it if you do not want one. If a reverse proxy of your own sends visitors to port `8081`, read the Security note below first. From 0.21.28 or older: also read 0.21.29's note. Nothing to do in the Claude desktop app.

### Added

- **An audit log.** Purgatorium records who did what: tokens made and revoked, sign-ins and refused ones, sandboxes created, changed and deleted, Docker and SSH keys handed out, host folders mounted, files downloaded and uploaded, copies, backups and restores, the admin's work on users' sandboxes; over the API and MCP alike, failed and refused attempts included, never a secret or a request body. Each event is a line of JSON in `data/audit/YYYY-MM.jsonl` carrying the hash of the line before. The admin reads, filters and exports it (JSONL or CSV) on the new **Audit log** page (Settings) or over the API (`GET /audit`, `/audit/export`), checks the chain (`GET /audit/verify`, or `scripts/verify-audit.mjs` on a copy, without Purgatorium); a sandbox's panel shows its latest events to the admin, and its owner reads them with a personal token (`GET /sandboxes/:name/audit`). New settings: `AUDIT_LOG` (`on`), `AUDIT_KEEP` (`365d`) and `AUDIT_SYSLOG` (forwarding to a syslog collector over UDP, TCP or TLS). A `docker-compose.yml` without them gets the defaults. What wakes a sandbox is recorded too (`sandbox.wake`: a web request, with the visitor, the host and the user agent; an SSH or TCP connection; the session watch), so a sandbox that keeps waking says why: see [What keeps waking my sandbox?](docs/sleep-wake.md#what-keeps-waking-my-sandbox). Pulls from the registry, sleep on its own, what happens inside a sandbox, TCP gateway connections that wake nothing and the Docker filter's refusals are not recorded, and `data/` is not in the backups: see [Audit log](docs/audit-log.md), also for what the chain does and does not prove. What nobody identified can cause (refused sign-ins, say) is limited to 30 events per address and action and 600 in all per 10 minutes; an `audit.limited` event counts what was left out. `check-host.sh` lists `AUDIT_LOG=off`.

### Security

- **The client's address can no longer be picked by the client.** Purgatorium believed the last `X-Forwarded-For` entry from any private address, so a call from the host to the published port `8081` (it arrives from the Docker network's gateway) or a sandbox calling Purgatorium directly could name any address, for the sign-in limits too. It now believes the header only from Traefik, which it looks up by name (again within seconds when Traefik is recreated); any other caller gets its own address. The audit log takes the same address, never an `X-Real-Ip` a client sent. A reverse proxy of your own in front of port `8081` now counts as one visitor (all its visitors share its address, for the sign-in limits too): send it through Traefik instead.

## [0.21.29] - 2026-12-15

Upgrading from 0.21.28: **download this release's `docker-compose.yml`** (see [Upgrading](docs/upgrading.md#to-purgatorium-without-the-docker-socket)), then `docker compose pull && docker compose up -d`. If `.env` sets `P9M_VERSION`, set it to 0.21.29 or later first. Purgatorium, `docker-filter`, Traefik and Sablier are recreated (a few seconds without the web interface and routes, open terminals drop; sandboxes keep running, none is recreated). A server that keeps its old `docker-compose.yml` works as before, with the Docker socket still in Purgatorium: it says so in its log at each start, and `check-host.sh` lists it. Nothing to do in the Claude desktop app.

### Security

- **Purgatorium no longer mounts the Docker socket.** That socket is root on the host, so a break-in into Purgatorium (a bug in the web service, a dependency) was root there with one call. It now reaches Docker through `docker-filter`, over its own socket, and the filter reads every call first: no privileged container, no host network or pid namespace, no device but `/dev/kvm`, no capability outside the listed cases, never the Docker socket, a host folder only inside the sandboxes folder (no symlink on the way), `HOST_MOUNT_ROOTS`, the local backup folder or a runtime's binary; only a sandbox's containers and Purgatorium's helpers can be created; containers and volumes that are not a sandbox's (other software on the host, Traefik, the filter itself) cannot be stopped, removed, entered or mounted; build, commit, image load, plugins, swarm, file download, prune and the event stream are refused. A refused call gets 403 with the rule's name, changes nothing and is logged by the filter. **This needs the new `docker-compose.yml`.** What the rules do not cover is listed in [Security](docs/security.md): Purgatorium still owns the sandboxes; the backup helpers keep `CAP_SYS_ADMIN`; a symlink swapped in the sandboxes folder between check and mount; the folders you name in `HOST_MOUNT_ROOTS`.
- `DOCKER_RULES` in `.env`: `enforce` (default), `report` (refuse nothing, log what would be refused) or `off`. For a custom runtime that asks for more than the built-in ones, or to find out why something is refused. Purgatorium warns at start while it is not `enforce`, and `check-host.sh` lists it.

### Changed

- A sandbox left from the removed `dind` runtime cannot be made again after a deep sleep while the rules are enforced (it ran privileged); it sleeps and wakes as before.
- Every throw-away container Purgatorium starts carries a `p9m.helper` label saying what it is for (the volume export, the Traefik nudge, the mount-options and runtime-version checks, a copy's tar).
- `docker-filter` starts without a socket for Purgatorium when the `docker-compose.yml` is an older one (it has no volume for it), so Traefik and Sablier keep theirs.

## [0.21.28] - 2026-12-15

Upgrading from 0.21.27: `docker compose pull && docker compose up -d`. If `.env` names `dind` (`ALLOWED_RUNTIMES=sysbox,dind` on earlier Windows installs, or `DEFAULT_RUNTIME=dind`), take it out: the runtime is gone, and until then the name counts for nothing. No sandbox is recreated; one made with `dind` earlier keeps running as it is. Nothing to do in the Claude desktop app.

### Removed

- **The `dind` runtime**, the only one whose sandbox ran `privileged` (root in it could reach the host; it was for development, and not allowed by default). New sandboxes run on `sysbox`, `sysbox-vm`, `kata` or `qemu`. An `.env` that still names it (`ALLOWED_RUNTIMES=sysbox,dind`, `DEFAULT_RUNTIME=dind`) is told so in the log at start, and `check-host.sh` lists it: take `dind` out (until then it counts for nothing in the list, and as `auto` for the default). A sandbox made with `dind` earlier is not touched: it keeps running from its own compose file, sleeps and wakes, and can be exported and archived, but gets no more updates, and Purgatorium names it in its log at start. Its backups and copies can only be restored into itself, not as a new sandbox: to move its work, export its app or archive it. Docker Desktop without KVM (a Mac, or Windows without nested virtualization) has no runtime left: run Purgatorium in a Linux virtual machine with Docker and sysbox ([Install](docs/install.md)).

## [0.21.27] - 2026-12-15

Upgrading from 0.21.26: **download this release's `docker-compose.yml`** (see [Upgrading](docs/upgrading.md#to-the-docker-filter-traefik-and-sablier-without-the-docker-socket)), then `docker compose pull && docker compose up -d`. If `.env` sets `P9M_VERSION`, set it to 0.21.27 or later first. Traefik and Sablier are recreated (a few seconds without the web interface and routes; sandboxes keep running). A server that keeps its old `docker-compose.yml` works as before, with the Docker socket still in Traefik and Sablier: Purgatorium says so in its log at each start, and `check-host.sh` lists it. Nothing to do in the Claude desktop app.

### Security

- **Traefik and Sablier no longer mount the Docker socket.** That socket is root on the host, and Traefik is the container that faces the internet (its `:ro` mount never limited what it could ask Docker). Both now reach Docker through a new container, `docker-filter`, which has no network: Traefik can only read the containers, their labels and events, Sablier can also start and stop them, and what they read holds no environment, command line or command output (a container's details held `ADMIN_TOKEN` and the other secrets of `.env`). Every other call is refused and logged. **This needs the new `docker-compose.yml`** (see [Upgrading](https://csakaszamok.github.io/p9m/latest/upgrading/)); with the old one everything works as before, and Purgatorium warns at each start and `check-host.sh` lists it. Purgatorium itself still holds the socket: see [Security](https://csakaszamok.github.io/p9m/latest/security/).

## [0.21.26] - 2026-12-14

Upgrading from 0.21.25: `docker compose pull && docker compose up -d`. **Each VM sandbox is recreated once** at Purgatorium's start, because the image migration moves it to foxglove 0.14.1 (a running one is down for a few seconds; its kept folders stay; an asleep one is recreated without being started). Other sandboxes are not touched. Nothing to do in the Claude desktop app.

### Fixed

- **A VM sandbox said it was `degraded`** (`systemctl status`, `systemctl is-system-running`): four kernel units Sysbox gives it no access to failed at every boot. VM sandboxes move to foxglove 0.14.1, which masks them: the machine is `running`. Each VM sandbox is recreated once at Purgatorium's start (image migration); its kept folders stay.

## [0.21.25] - 2026-12-14

Upgrading from 0.21.24: `docker compose pull && docker compose up -d`. An `.env` with its own `ALLOWED_RUNTIMES` list must add `sysbox-vm` to offer VM sandboxes; without one they are allowed wherever sysbox runs. Nothing to do in the Claude desktop app.

### Added

- **VM sandboxes (no Docker):** the `sysbox-vm` runtime, **VM (no Docker)** on the New sandbox form. A Debian machine with systemd under Sysbox: root over SSH, `apt` and systemd services; `/etc`, `/usr`, `/var`, `/opt`, `/root`, `/home` and `/srv` are kept across sleep and upgrades (nothing outside them is, nor Sysbox's own `/var/lib/docker` and the like). Its apps get addresses from the ports its owner declares (the **Ports** editor, `GET`/`PUT /sandboxes/:name/ports`, the MCP tools `get_ports` and `set_ports`); raw TCP stays off unless a port is `tcp` or public. It starts with the `empty` template, and the Docker parts of the console are hidden for it. See [Runtimes and templates](https://csakaszamok.github.io/p9m/latest/runtimes-templates/#the-sysbox-vm-runtime-vm-no-docker).
- `GET /runtimes` says which runtimes run Docker (`docker`), and the sandbox list and details carry `docker` and `app_source` (`labels` or `declared`).

### Fixed

- Image migration read a tag suffix with a dash (`-sysbox-vm`) as its last word, and kept a runtime's image on a host without sysbox only when its tag ended in `-sysbox`: it now goes by the runtime's OCI runtime.

## [0.21.24] - 2026-12-14

Upgrading from 0.21.23: `docker compose pull && docker compose up -d`. Nothing to do in the Claude desktop app.

### Changed

- **Runtimes can declare that they run no Docker** (an optional `capabilities` block in a runtime file: `docker`, `apps`). Nothing changes for existing runtimes and sandboxes: without the block a runtime runs Docker, as every runtime does today. A sandbox keeps what its runtime declared when it was created. Image migration and the stop grace now follow a sandbox's runtime rather than its image tag's suffix, so two runtimes on the same kind of image no longer mix up. See [Runtimes and templates](https://csakaszamok.github.io/p9m/latest/runtimes-templates/).

### Fixed

- The Claude desktop app's **Open a Claude session** page could not scroll: with many sandboxes the list ran off the screen, and the last ones could not be picked. The sign-in pages now scroll when they are taller than the window. The page lists your sandboxes in a dropdown, with **Open** beside it, instead of a button each.

## [0.21.23] - 2026-12-13

Upgrading from 0.21.22: `docker compose pull && docker compose up -d`, then rerun the Claude desktop app's install line once on each computer. Sessions saved in the app before that fail until it is rerun.

### Changed

- **The claude-code container's SSH address is `<sandbox>-claude-code-tcp.<domain>`** (was `<sandbox>-claude-tcp.<domain>`), and the Claude desktop app saves a session under it: `agent@<sandbox>-claude-code-tcp.<domain>`, a real name with no alias in between. A running container takes the new address at its next connection (it is recreated; its home stays). The install moves the sessions saved by 0.21.21 to it. The install line stops, changing nothing, against a Purgatorium that does not have this address yet (0.21.21-0.21.22): upgrade the server first. `POST /desktop/sessions` without a key says `claude_code_subdomain`. `claude_code.address` in `GET /sandboxes/:name` changes with it.

### Fixed

- **A saved Claude desktop session could reach the Purgatorium server's own SSH** and ask for its sign-in (for example a *Verification code*). This happened when the session's entry in the item's SSH config was missing (uninstalled, or saved by an install before 0.21.19 as `root@<sandbox>-claude-code.<domain>`). The name was then looked up in DNS, where `*.<domain>` is the server. Now the item's SSH config ends with entries that carry any container address there over TLS, and close off the names older installs saved: such a session fails with a line saying to start a new one, and connects nowhere. After uninstall, `~/.ssh/p9m-desktop-removed` does the same, and says p9m was removed. Sessions of 0.21.10-0.21.12 (`<sandbox>-shell-tcp.<domain>`) are not covered: archive them in the app. See [Claude desktop app](https://csakaszamok.github.io/p9m/latest/claude-desktop/#ssh).

## [0.21.22] - 2026-12-13

Upgrading from 0.21.21: nothing to do on a server; `docker compose pull && docker compose up -d` takes the new version number only. The Claude desktop app's install line through `iex` works again (see below).

### Changed

- The project's end-to-end tests run in four jobs per runtime instead of three, spread by how long each script takes (the slowest job about 21 minutes instead of 26); a new push to a pull request cancels its older run; a single script can be run by hand (**only**); a failed runner setup is tried once more. See [CONTRIBUTING.md](CONTRIBUTING.md).

### Fixed

- The Claude desktop app's install line `irm https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/p9m-desktop.ps1 | iex` stopped at once with *The attribute cannot be added because variable Sandbox with value would no longer be valid* (since 0.21.17). The `& ([scriptblock]::Create((irm …))) -Url …` form was not affected.

## [0.21.21] - 2026-12-13

Upgrading from 0.21.20: `docker compose pull && docker compose up -d` (the new `docker-compose.yml` only adds the optional `P9M_CLAUDE_CODE_IMAGE`; no sandbox is recreated). For the Claude desktop app, rerun the install line once: the item becomes the one **p9m session** item below, and the items of earlier installs go.

### Added

- **Claude desktop sessions run in a claude-code container in the sandbox.** The one menu item, **Create p9m session (local)** (or **Create p9m session (`<address>`)**), opens Purgatorium's **Open a Claude session** page in the browser, where you pick **New sandbox** or one of your own sandboxes; a sleeping one is woken. The session then runs over SSH as `agent` in that sandbox's `p9m-claude-code` container (`ghcr.io/csakaszamok/p9m-claude-code-ssh`: Docker's agent image with an SSH server), with Claude Code, the sandbox's own Docker, `~/project` as the sandbox's `/root/project`, and a `CLAUDE.md` that tells the agent you are on another computer. Its SSH address is `<sandbox>-claude-tcp.<domain>`. Before each connection the SSH proxy asks Purgatorium to wake the sandbox and to bring the container back if it was removed. A second computer's item adds its own key to the same sandbox; revoking an item's token (uninstall, **Revoke** in the console, `DELETE /tokens/:id`) takes its key out of every container at once, and an expired token's key goes at the next connection. Files in `~/project` that root made become `agent`'s when the container starts, so a session can edit them. See [Claude desktop app](https://csakaszamok.github.io/p9m/latest/claude-desktop/).
- API: `POST /desktop/sessions` and `GET /desktop/sessions/:id` (the item's session request, with its creator token), the `/desktop/choose` page, `POST /sandboxes/:name/claude-code`, and `claude_code` in `GET /sandboxes/:name`. The container is not listed among the sandbox's apps, nor its SSH address among the sandbox's TCP addresses. `ssh_key` (here and in `POST /device/token`) is refused above 8192 bytes.
- `P9M_CLAUDE_CODE_IMAGE`: the container's image, e.g. a copy in your own registry ([docs](https://csakaszamok.github.io/p9m/latest/configuration/)).

### Changed

- The Claude desktop app's menu item is **Create p9m session (local)** / **Create p9m session (`<address>`)** instead of *Create local p9m sbx* / *Create p9m sbx (`<address>`)*, and it runs `p9m-desktop.ps1 -Action session` (`create` stays as its other name). Sessions started before go on as they were, as root in the sandbox itself. The install line from `main` stops, after the sign-in and with nothing in the app changed, against a Purgatorium older than this release, and names the install line of that server's own release.

### Removed

- `p9m-desktop.ps1 -Action attach` and `-Action open`, and the **p9m: `<name>`** menu items they made: any of your sandboxes is picked on the page instead. Running the install line again takes those items out.

## [0.21.20] - 2026-12-13

Upgrading from 0.21.19: nothing to do on a server; `docker compose pull && docker compose up -d` takes the new version number only. This release changes how the project's own tests run.

### Changed

- The slow end-to-end tests (Sysbox, Kata, QEMU) run once a night on the newest release branch (**Nightly e2e**, 03:00 UTC) instead of on every push to it; a pull request still runs them with the `e2e` label. See [CONTRIBUTING.md](CONTRIBUTING.md).

## [0.21.19] - 2026-12-12

Upgrading from 0.21.18: `docker compose pull && docker compose up -d` (the `docker-compose.yml` changes only its version; no sandbox is recreated). For the Claude desktop app, run its install line once again: that brings the `attach` action, and new sandboxes get the `.invalid` SSH name (see below).

### Added

- Claude desktop: a sandbox you already have opens in the app too. `p9m-desktop.ps1 -Action attach -Sandbox <name>` asks you to approve it in the browser; then the item's token reaches it, the item's SSH key is in it, and it has its own **p9m: <name>** menu item, which wakes it and starts a session there. `POST /device/code` takes `desktop` with `sandbox`, and `POST /device/token` then needs the desktop's own `previous_token` and takes its `ssh_key`.

### Changed

- Claude desktop: a new or opened sandbox's SSH name ends in `.invalid` (`<sandbox>-claude-code.<domain>.invalid`). No DNS answers it, so a connection that skips the item's SSH config fails instead of reaching the Purgatorium server through the `*.<domain>` wildcard. Sandboxes made before keep their name.

## [0.21.18] - 2026-12-12

Upgrading from 0.21.17: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml` (the stack's images now come from ghcr.io, see below), then `docker compose pull && docker compose up -d`. No sandbox is recreated: running ones keep the frps and socat images they have, new ones take the ghcr.io copies. For the Claude desktop app, run its install line once again so that it takes a sandbox's new SSH host keys by itself (see below).

### Added

- **Backups show how much space they take.** Each backup in the lists (the owner's Backups page, the admin's Details tab) shows its data and what it added to the storage (*4.8 GB, 35 MB new*), from restic's own list of backups, so backups made before the upgrade get them too, once that list is read after the next backup (one made by a restic older than 0.17 shows none). Next to the schedule, *about 1.2 GB in storage* adds up what a sandbox's backups added: an estimate, since data shared with other backups counts once, for the one that uploaded it first. The admin's Overview shows what the whole storage takes (*Storage: 3.4 GB (measured 12 Dec 15:10)*), measured after each weekly upkeep and once when none is known yet; a measurement that fails keeps the last one and fails nothing else. API: `size` and `added` for each backup and `stored` on `GET /sandboxes/:name/backups`, `backups.storage` on `GET /sandboxes/summary`. See [Backups](https://csakaszamok.github.io/p9m/latest/backups/).

### Changed

- **Nothing Purgatorium pulls for itself comes from Docker Hub any more**, whose pull limit (100 pulls per 6 hours per address) a shared or NAT'd address runs out of. Traefik, Sablier and frps come from their projects' own ghcr.io images (the same digests as on Docker Hub); the registry, restic, socat and the Alpine its helper containers run are copies under `ghcr.io/csakaszamok`, with the original's digest, renewed weekly. `check-host.sh`, `install-kata.sh` and an exported app's `restore.sh` pull that Alpine too, and the Claude Code images build on copies of their Debian, Node.js and Docker CLI bases. Existing sandboxes keep their frps and socat images until they are made anew; the apps in a sandbox pull as before. See [Installation](https://csakaszamok.github.io/p9m/latest/install/).

### Fixed

- **With a sandbox's details open, the list ran under the details drawer** (since 0.21.17's Disk column made it wider): its header's *Created* covered the drawer's *Apps* tab. Beside the drawer the list now keeps Name, Owner, Status, Sleeps in and Disk; the drawer shows the rest.
- **A sandbox put back from an archive keeps its SSH host keys.** Deleting a sandbox now archives its host key files (`ssh_host_{ed25519,ecdsa,rsa}_key` and `.pub`, regular files only, nothing else of the folder the sandbox writes) to `config/ssh-host-keys/`, so the [restore by hand](docs/archive.md) brings them back and its SSH clients see the same machine. Until now it came back with new keys, and the Claude desktop app refused it ("host key changed").
- **The Claude desktop app takes a sandbox's new SSH host keys by itself.** Before each connection its SSH proxy asks Purgatorium for the keys of that SSH address (with the menu item's sign-in, over HTTPS) and puts them into the item's `known_hosts`; when Purgatorium does not answer, ssh checks the keys it has. Run the install line once again for an item installed before 0.21.18.

## [0.21.17] - 2026-12-12

Upgrading from 0.21.16: where `.env` has `P9M_VERSION=0.21` (or `latest`), `docker compose pull && docker compose up -d`; otherwise download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml` first (only its default version changed). **Every sandbox is recreated once** at Purgatorium's start, because the image migration moves it to foxglove 0.13.3 (a running sandbox's apps are down for a few seconds; its data stays; an asleep one is recreated without being started). A stopped sandbox that never sleeps is started once (see below): put it to sleep again to keep it asleep.

### Changed

- **Sandboxes have `curl`, `git`, `jq`, `less`, `ripgrep` and the CA certificates** (foxglove 0.13.3, every runtime; `sysbox` also gets the `ssh` client): a shell or Claude Code in a sandbox had only busybox `wget` and no `git`.

### Added

- **The sandbox list has a Disk column**: each sandbox's last disk measurement, with its limit and how long ago it was measured on hover, and ⚠ above the limit (moved from *CPU · Mem*). Measured in the background as before, so the list never waits for it; a new sandbox says *measuring…* until its first one. See [Resources](https://csakaszamok.github.io/p9m/latest/resources/#disk).

### Fixed

- **A sandbox that never sleeps (`idle_timeout: off`) could stay stopped.** Stopped by something else than a Sleep (Docker, a host restart, an upgrade that made its container anew without starting it), nothing started it again, and an address routed to it past Sablier, a domain of its own in `dynamic/`, answered 502 (on one server, the homepage on the apex domain). Purgatorium now starts such a sandbox within about two minutes, within its owner's limits, and logs it. One put to sleep on purpose (**Sleep**, the API, a swap) stays asleep until woken. On upgrading, a stopped sandbox that never sleeps is started once: put it to sleep again to keep it asleep. See [Sleep and wake](https://csakaszamok.github.io/p9m/latest/sleep-wake/).
- **The list showed — for *Deep sleep in* of a sandbox made anew while asleep** (Docker says *created*, after an upgrade's image migration): it counts down now, as the details panel and the deep sleep itself already did.

## [0.21.16] - 2026-12-12

Upgrading from 0.21.15: where `.env` has `P9M_VERSION=0.21` (or `latest`), `docker compose pull && docker compose up -d`; otherwise download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml` first (only its default version changed).

### Security

- **A URL path that matched no route could reach a module outside `routes/`.** The API used an unmatched path as the route directory itself, so a path with `..` in it could load a `GET.ts` or `handler.ts` elsewhere in the container. An unmatched path now gets 404, and no route module is loaded from outside `routes/`. Found by CodeQL.
- **A leaner image with current security fixes.** It is built on rododentron 0.5.0 (Alpine's fixes, no MCP Inspector and its TypeScript, pm2 7), runs `apk upgrade`, and no longer carries npm, Python or the C compiler: Purgatorium runs none of them, and they held most of the image's known vulnerabilities.

## [0.21.15] - 2026-12-11

Upgrading from 0.21.14: where `.env` has `P9M_VERSION=0.21` (or `latest`), `docker compose pull && docker compose up -d`; otherwise download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml` first (only its default version changed). Claude desktop app users: run the install line from [Claude desktop app](https://csakaszamok.github.io/p9m/latest/claude-desktop/) again, for the browser sign-in.

### Added

- **The Claude desktop setup signs in through the browser.** The install line prints a link and a code, opens the browser, and takes the confirmation code the page shows: no token to make by hand, and any user can do it. The token it gets is a creator token: it makes sandboxes and reaches, sleeps, wakes and deletes only its own, for 90 days (running the line again renews it and keeps the sandboxes). New actions: `-Action list`, `sleep`, `wake` and `delete` (`-Sandbox <name>`, `-Yes`); `uninstall` revokes the token itself. API: `POST /device/code` with `desktop`, `previous_token` on `POST /device/token`, `DELETE /tokens/self`; the admin's Access tokens page shows *Claude desktop: N sandboxes*. See [Claude desktop app](https://csakaszamok.github.io/p9m/latest/claude-desktop/). Items installed earlier: run their install line again.
- **The Overview shows the whole server's load next to the sandboxes'.** Under *Host resources*, the CPU and memory bars have a lighter part after the sandboxes' own: the rest of the server (Purgatorium, Traefik, the host's Docker, the system), read from the host's `/proc/stat` and `/proc/meminfo`. On one host the sandboxes used 2.09 cores while `htop` showed about 4 busy: both numbers are now on the bar (*2.09 sandboxes · 4.1 whole server · of 8 cores*). `GET /sandboxes/summary` gives them as `resources.cpu.server` and `resources.memory.server`. See [Resources](https://csakaszamok.github.io/p9m/latest/resources/).
- **The Claude desktop app's setup warns when Docker's address ranges clash with Windows' routes** (a VPN's, for example): for a Purgatorium on the same computer, `p9m-desktop.ps1` compares Docker Desktop's subnet (`192.168.65.0/24` by default) and Docker's address pools with `Get-NetRoute`, and names the range, the route and its interface, what goes wrong (sandboxes time out on addresses the browser reaches), where in Docker Desktop to change it and a free range to use. It changes nothing ([Claude desktop app](https://csakaszamok.github.io/p9m/latest/claude-desktop/#a-vpn-on-the-same-computer)).

### Fixed

- **A sandbox running at Purgatorium's start could lose its address after an image migration.** The migration makes the sandbox container anew, and Sablier had no session for the new one: when the session of its frps and socat ran out, Sablier stopped those two and left the sandbox running, without a router (its apps out of reach, the log saying every minute *could not open a Sablier session*) and never asleep. Seen after 0.21.14's migration. The migration now opens a session for the whole sandbox, as every other start does, and the session watch starts frps and socat again when they have been stopped for more than 5 minutes while the sandbox runs. A sandbox already in that state recovers within a minute or two of the upgrade.

## [0.21.14] - 2026-12-11

Upgrading from 0.21.13: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, also where `.env` has `P9M_VERSION=0.21` (it passes `SLEEP_PRUNE` on, and its default template is `empty`; with the old file a `.env` without `DEFAULT_TEMPLATE` keeps `starter`), then `docker compose pull && docker compose up -d`. **Every sandbox is recreated once** at Purgatorium's start, because the image migration moves it to foxglove 0.13.2 and gives its container the longer stop time (a running sandbox's apps are down for the few seconds that takes; its data stays). A stop can then take up to 90 seconds longer while the inner Docker cleans itself: 2 minutes for the sandbox container to stop (3 minutes under `qemu`; it was 40 seconds there). `SLEEP_PRUNE=off` in `.env` keeps the old behaviour (no cleaning), though the longer stop time stays. Changing `SLEEP_PRUNE` later reaches the sandboxes at Purgatorium's next start: asleep ones are recreated without being started, ones in deep sleep take it with their compose file, and a running one at its next wake (the stop before that wake still cleans, or not, as before).

### Added

- **A sandbox cleans its inner Docker when it falls asleep.** Its inner Docker removes the dangling images (never tagged ones, never one a container uses; `docker image prune -f`) and the whole build cache (`docker builder prune -af`) while the sandbox stops, whether Sablier stopped it or it was put into deep sleep: on one host, 11 GB of 49 GB of inner Docker data was build cache and most of the rest unused dangling images. Containers, volumes and tagged images are not touched. The panel's **Details** tab shows what the last cleaning freed (*Last cleaned when it stopped*; `last_prune` in `GET /sandboxes/:name`), also after deep sleep. `SLEEP_PRUNE=off` switches it off. See [Sleep and wake](https://csakaszamok.github.io/p9m/latest/sleep-wake/#cleaning-when-a-sandbox-falls-asleep).

### Changed

- **New sandboxes are made faster: without a starter stack by default, and without waiting for a router they do not need.** `DEFAULT_TEMPLATE` is `empty` when unset (it was `starter`, the hello app): a create no longer waits for the sandbox's inner Docker to start and pull and run the app, which took most of the time on a busy host (31-36 s with it, against the inner Docker starting 13-15 s after the sandbox); a create with no app to answer no longer waits for its router either, which came only after frpc's readiness marker had been online for 15 s. The `starter` template stays, for a request or a `DEFAULT_TEMPLATE` that names it. **An `.env` from an earlier `env.example` has `DEFAULT_TEMPLATE=starter`**: remove the line, or set it to `empty`, to get the quicker default.

### Fixed

- **A `qemu` sandbox with a starter stack could fail to be made: "docker compose up exited with 255".** Right after the sandbox starts, the ssh into its booting guest can drop before the guest's sshd answers, and that exit (255, with nothing said) was taken as the stack failing; it is now tried again, every half second, as while the guest boots (90 s at most).

## [0.21.13] - 2026-12-10

Upgrading from 0.21.12: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, also where `.env` has `P9M_VERSION=0.21` (it mounts the host's `/sys/fs/cgroup` read-only, which the usage fix needs; without it Purgatorium keeps Docker's stats and says so in its log), then `docker compose pull && docker compose up -d`. Claude desktop app items installed earlier: run their install line again.

### Added

- **Claude desktop sessions name what runs there, and know the user is elsewhere.** A sandbox made from the app's environment menu is connected to as `root@<sandbox>-claude-code.<domain>` (it was `-shell-tcp`; the address itself is unchanged), and gets `/etc/claude-code/CLAUDE.md`: the agent gives the app's public address, never `localhost`, which the user's browser cannot reach. For an item installed earlier, run its install line again ([Claude desktop app](https://csakaszamok.github.io/p9m/latest/claude-desktop/)).
- Purgatorium warns at start while `ALLOWED_RUNTIMES` allows `dind` (or is `all`): `dind` sandboxes run privileged. Earlier Windows installs wrote `sysbox,dind` into `.env`; on Docker Desktop for Windows with KVM, `sysbox,qemu` (or no `ALLOWED_RUNTIMES` at all) is the safer choice.

### Fixed

- **The CPU and memory of `sysbox` sandboxes counted only their own processes, not the apps they run.** Docker's stats of a `sysbox` sandbox leave out its inner containers: a sandbox using 2 cores and 2 GB showed 0.02 cores and 236 MB in its panel, the list and the Overview (*Host resources*, the suggested server limit). They are now read from the sandbox's own cgroup on the host. Needs the new `docker-compose.yml` (it mounts the host's `/sys/fs/cgroup` read-only into Purgatorium); with the old one the numbers stay as before and the server log says so at start.

## [0.21.12] - 2026-12-10

Upgrading from 0.21.11 on Docker Desktop for Windows: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml` (its `ALLOWED_RUNTIMES` default now allows `qemu`), then `docker compose pull && docker compose up -d`. **An `.env` that sets `ALLOWED_RUNTIMES` itself keeps it**: add `qemu` to it (`sysbox,dind` on earlier Windows installs becomes `sysbox,qemu,dind`). Existing `dind` sandboxes stay `dind`; new ones get `qemu` where Docker Desktop has KVM. A sandbox's inner Docker data does not move between runtimes. Backups of `qemu` sandboxes are not available yet. On Linux nothing changes ([Install](https://csakaszamok.github.io/p9m/latest/install/#windows-docker-desktop-and-the-qemu-runtime)).

### Added

- **The `qemu` runtime: a VM per sandbox on Docker Desktop for Windows.** Until now a sandbox there ran under `dind`, privileged: root in Docker Desktop's VM, one step from every other container's data, Purgatorium's keys and the Windows drives Docker Desktop shares. A `qemu` sandbox boots as a VM, with its own kernel, in an ordinary container that gets only `/dev/kvm`: not privileged, no added capability. Nothing is installed besides Docker Desktop, which needs KVM (WSL 2 with nested virtualization; `docker run --rm --device /dev/kvm alpine ls -l /dev/kvm` tells). Inside it is what a `kata` sandbox is: its own Docker, SSH, apps, the web shell and Files tab, sleep and deep sleep, archive, copy and export. `DEFAULT_RUNTIME=auto` picks it on Docker Desktop for Windows when KVM works, and the server log says at start which runtime it picked and why; without KVM it stays as before. On Linux it is refused (use `kata` there) unless `ALLOWED_RUNTIMES` names it. What differs ([Runtimes](https://csakaszamok.github.io/p9m/latest/runtimes-templates/#the-qemu-runtime)): CPU and memory changes reach the VM at its next start, and lowering the memory of a running one is refused until it is stopped; the VM gets the memory limit less 320 MiB, and the suggested `SANDBOX_MAX_TOTAL` counts 350 MiB per sandbox for it; its inner Docker's data is one sparse disk image as large as its disk limit (a raised limit takes effect when its container is next created anew, at a wake from deep sleep for one); turning its backups on, *Back up now* and a restore in place are refused for now (*Backups of qemu sandboxes are not available yet*), and the Overview and the scheduler leave it out.

### Changed

- `ALLOWED_RUNTIMES` is `sysbox,qemu` when empty (it was `sysbox`); `qemu` is usable only on Docker Desktop for Windows with KVM, so on Linux nothing changes.

## [0.21.11] - 2026-12-09

Upgrading from 0.21.10: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, also where `.env` has `P9M_VERSION=0.21` (the backup settings and the `./backup` folder are in it), then `docker compose pull && docker compose up -d`. Backups stay off until `BACKUP_REPOSITORY` is set ([Backups](https://csakaszamok.github.io/p9m/latest/backups/)).

### Added

- **Scheduled backups of the sandboxes, with restic.** The admin sets up one storage for the server (`BACKUP_REPOSITORY`, `BACKUP_PASSWORD`, the storage's keys in `backup/storage.env`: S3, SFTP, or another of restic's); then each owner turns backups on for their sandboxes and picks when, on the **Backups** page of the users' address (`/backups`). Encrypted, off the server, only what changed: most of the data goes up while the sandbox runs, and at the chosen time it stops for a minute or two. A backup is restored in place or as a new sandbox, a deleted sandbox's too, for `BACKUP_KEEP_DELETED`. The admin has the same on a sandbox's **Details** tab, every sandbox's backups on the Overview, and `GET`, `PUT` and `POST /sandboxes/:name/backups` and `POST /sandboxes/:name/backups/:id/restore`; agents can read the state (`get_sandbox_backups`). After losing the server, `restore-backups.mjs` brings the sandboxes back on a new one from the repository alone. **Keep `BACKUP_PASSWORD` somewhere other than the server**: without it the backups are unreadable ([Backups](https://csakaszamok.github.io/p9m/latest/backups/)).
- `check-host.sh` warns while backups are off.

## [0.21.10] - 2026-12-08

Upgrading from 0.21.9: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, also where `.env` has `P9M_VERSION=0.21` (the upload limit and the registry's new default are in it), then `docker compose pull && docker compose up -d`. **Set `REGISTRY_PUBLIC_PULL=false` in `.env` first**: earlier versions wrote `true` there, which keeps the registry open ([Upgrading](https://csakaszamok.github.io/p9m/latest/upgrading/)).

### Security

- **The registry is private by default.** Anyone who reached `registry.<domain>` could pull, without a login, any sandbox's image that passed the secret scan, source code in it included. Now pulling needs a login (`docker login`, with a token), unless `REGISTRY_PUBLIC_PULL=true`; Purgatorium warns at start while that is set.

### Added

- **New sandboxes from the Claude desktop app** (Windows): one line in PowerShell puts *Create local p9m sbx* into its environment menu, which makes a sandbox and starts the session in it; an item per Purgatorium ([Claude desktop app](https://csakaszamok.github.io/p9m/latest/claude-desktop/)).
- `GET /sandboxes/:name` gives the sandbox's public SSH host keys (`ssh.host_keys`).

### Fixed

- **An upload to an app may take up to an hour.** Traefik cut every request that took more than 60 seconds to arrive, however steadily it came.
- **An app may take up to 10 minutes to start its answer** (60 seconds before). Existing sandboxes get it when Purgatorium starts: a running sandbox's frps is restarted, so its addresses are gone for a few seconds.
- **Deleting a sandbox no longer fails now and then** (*volume is in use*). The disk measurement that runs every minute could mount the volumes being deleted: the sandbox was left half deleted, with empty volumes in place of those already removed, and deleting it again made a second archive without their data (the first one is complete). A request can no longer wake a sandbox while it is being deleted either, and a failed delete is in the log.
- **SSH keeps a sandbox awake.** A sandbox fell asleep in the middle of an SSH session (`<name>-shell-tcp.<domain>`), however busy: only web and Docker traffic counted. Now it stays awake while something goes through the connection.
- **SSH into a sandbox from Windows:** the **Connect…** recipe needed `openssl`, which Windows lacks, and Git's hung with Windows' own `ssh`. There is now a recipe for Windows, with a small PowerShell script (`/assets/p9m-ssh.ps1`) and nothing to install.

## [0.21.9] - 2026-12-02

Upgrading from 0.21.8: `docker compose pull && docker compose up -d` where `.env` has `P9M_VERSION=0.21`; otherwise first download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, which names this version.

### Security

- **`ws` 8.23.1:** fixes memory exhaustion through unbounded automatic pong replies ([GHSA-37g9-w4hg-h9qr](https://github.com/advisories/GHSA-37g9-w4hg-h9qr), high).
- **`node-forge` 1.4.4:** multi-prime RSA private keys are no longer read as two-prime keys ([GHSA-w73w-hhm4-q25p](https://github.com/advisories/GHSA-w73w-hhm4-q25p), low).

## [0.21.8] - 2026-12-02

Upgrading from 0.21.7: `docker compose pull && docker compose up -d` where `.env` has `P9M_VERSION=0.21`; otherwise first download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, which names this version.

### Fixed

- **Signing out of the Hub ends the Hub sign-in on every device**, not only the one signed out on (signing out of Purgatorium does the same). Before, only the app cookies ended.
- **An apostrophe in a `p9m.allow` address** (`o'brien@customer.com`) no longer makes the whole list invalid.
- **The panel shows an invited app as *Owner only* while the Hub is off**, which is how it works then, instead of *Invited*.
- **A granted app name is a web address only:** a TLS connection to `<name>-tcp` no longer wakes the sandbox that holds the name.
- **App names:** a short address shows on the App ports tab as soon as it is granted (it took up to 10 seconds); two sandboxes' names can never make the same Traefik router; the grant files are read only when they change.
- The `app_ticket` description names `invited` too.

## [0.21.7] - 2026-12-02

Upgrading from 0.21.6: `docker compose pull && docker compose up -d` where `.env` has `P9M_VERSION=0.21`; otherwise first download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, which names this version.

### Added

- **App names without the sandbox prefix:** the admin grants a sandbox names (`shop`) or patterns (`shop-*`) on its **Details** tab, or with `PUT /sandboxes/:name/app-names`. An app whose `p9m.subdomain` one covers also answers at `shop.<domain>`, with its own access level, sleep and wake; its prefixed address stays. Names that would overlap another sandbox or Purgatorium's own are refused, and a sandbox name a grant holds cannot be created. See [Isolation and TCP addresses](https://csakaszamok.github.io/p9m/latest/networking/#names-without-the-sandbox-prefix).
- **Invited people: `p9m.access: invited` with `p9m.allow`** (e.g. `"anna@customer.com,@partner.org"`) lets a builder open an app to their own customers without making them builders: they sign in on the Hub (the same single sign-on), never in Purgatorium, and get no sandbox or token. The administrator's Hub lists (`HUB_ALLOWED_*`) still decide who may sign in at all; signing out of the Hub ends their app cookies. Needs the Hub (`HUB_ENABLED=true`). See [App access](https://csakaszamok.github.io/p9m/latest/app-access/#invited-people).

## [0.21.6] - 2026-12-01

Upgrading from 0.21.5: `docker compose pull && docker compose up -d` where `.env` has `P9M_VERSION=0.21`; otherwise first download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, which names this version.

### Fixed

- **`data/app-signouts.json` no longer grows with everyone who ever signed out:** a sign-out older than 7 days is dropped at the next one. Nothing it ended is still valid then, since an app cookie never outlives the Purgatorium sign-in it came from.

## [0.21.5] - 2026-11-30

Upgrading from 0.21.4: `docker compose pull && docker compose up -d` where `.env` has `P9M_VERSION=0.21`; otherwise first download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, which names this version (it also passes the new `APP_COOKIE_HOURS` setting on).

### Added

- **`APP_COOKIE_HOURS`:** how long an app's cookie lasts after signing in for it, 1 to 168 hours (8 unless set), never past the 7-day end of the Purgatorium sign-in it came from. With 168, an app used at least weekly, an installed one (PWA) too, opens without the sign-in hop. See [App access](https://csakaszamok.github.io/p9m/latest/app-access/#installable-apps-pwa).

### Changed

- **Signing out of Purgatorium ends that person's app cookies**, on every app and device (an agent's or CI's app-ticket cookie too: it asks for a new ticket). Before, they lasted up to 8 hours after signing out.

## [0.21.4] - 2026-11-29

Upgrading from 0.21.3: `docker compose pull && docker compose up -d` where `.env` has `P9M_VERSION=0.21`; otherwise first download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, which names this version.

### Added

- **An agent, a script or CI can open the sandbox's own non-public apps:** `POST /sandboxes/:name/app-ticket` (MCP `app_ticket`) answers, for the sandbox's owner and its token, a URL that works once, for 60 seconds, and sets that app's cookie for 1 hour; the app sees the owner in `X-P9m-User`. The token never reaches the app, and only the sandbox's own apps can be opened this way. See [App access](https://csakaszamok.github.io/p9m/latest/app-access/#from-an-agent-a-script-or-ci).

## [0.21.3] - 2026-11-28

Upgrading from 0.21.2: `docker compose pull && docker compose up -d` where `.env` has `P9M_VERSION=0.21`; otherwise first download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, which names this version.

### Fixed

- **The GitHub card is back in the app bar:** 0.21.2 had moved the repository's name, stars, forks and the version into the account menu, so they were no longer seen at a glance. It sits before the light / dark switch again; on a phone it gives way to the search.

## [0.21.2] - 2026-11-28

Upgrading from 0.21.1: `docker compose pull && docker compose up -d` where `.env` has `P9M_VERSION=0.21`; otherwise first download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, which names this version. On the first start, sandboxes made before get the log limit: running ones restart once, asleep ones stay asleep; their data stays.

### Changed

- **The web UI looks like a cloud console**: a left menu (folds to icons; slides in on a phone), an app bar with search, the server's places, light / dark and an account menu (Simple | Advanced, the GitHub card, About, Sign out), breadcrumbs, a denser sandbox table, and a sandbox's details in a drawer beside the list that ✕ or Esc closes. The search on another page opens My sandboxes filtered (`/?q=…`). Ember stays the accent colour. Nothing an account may do changes, nor the API or MCP.

### Fixed

- **A Kata sandbox could fail to start or wake for good:** Kata runtime-rs's shim sometimes fails on a socket that an earlier VM of the same container left behind (`failed to create shim task: ttrpc: closed`; Kata [#14014](https://github.com/kata-containers/kata-containers/issues/14014), [#14103](https://github.com/kata-containers/kata-containers/issues/14103)), and then every later start of that container fails the same way. Purgatorium now recreates the sandbox's containers when that happens, as it already did when sysbox refused a start; its data stays.
- **A sandbox's container logs grew without limit on the host:** only the sandbox's own Docker rotated its containers' logs, so the host kept every line its sandbox, DNS, frps and socat containers wrote, and every start of a sandbox added its dockerd's. Each now keeps at most 3 × 10 MB, as do Purgatorium's own containers in `docker-compose.yml`. Sandboxes made before get the limit when Purgatorium starts: a running one's containers are recreated (it restarts once, its data stays), an asleep one's are recreated stopped.

## [0.21.1] - 2026-11-16

Upgrading from 0.21.0: `docker compose pull && docker compose up -d` where `.env` has `P9M_VERSION=0.21`; otherwise first download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, which names this version.

### Fixed

- **Adding a host folder with a comma or a backslash in its path** was refused with "without .. or $", which named neither; the message now lists every character a host or target path may not have.

## [0.21.0] - 2026-11-14

Upgrading from 0.20.x: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml` (it passes `SANDBOX_SUBNET_POOL`; a `P9M_VERSION` in `.env` must say `0.21`) and `docker compose pull && docker compose up -d`. The sandboxes move to the sandbox image foxglove 0.13.0 at that start: running ones restart (their apps with `restart: unless-stopped` come back), sleeping ones get it when they wake. Nothing changes on the host unless you want the `kata` runtime: then run `sudo ./install-kata.sh` (a file of this release) and add `kata` to `ALLOWED_RUNTIMES`. From 0.19.x: also read 0.20.0's note.

### Added

- **A `kata` runtime: a VM per sandbox**, for code you do not trust. Each sandbox runs in a Kata Containers microVM (Cloud Hypervisor) with its own kernel, unprivileged on the host, with the inner Docker, persistence and live CPU and memory changes as under `sysbox`. It is opt-in (`kata` in `ALLOWED_RUNTIMES`), needs a host with KVM, and `sudo scripts/install-kata.sh` sets the host up; all runtimes now use foxglove 0.13.0 ([docs](https://csakaszamok.github.io/p9m/latest/runtimes-templates/))
- **`SANDBOX_SUBNET_POOL`** gives each Kata sandbox its own `/28` network (default `10.213.0.0/16`); a malformed value, or a pool wider than `/16`, falls back to the default with a startup warning, and an exhausted pool is a 503 ([docs](https://csakaszamok.github.io/p9m/latest/configuration/))
- **`check-host.sh` checks Kata**: kernel, KVM, the registered runtime and its version, the hardened configuration, the `nosuid,nodev` data root, directory modes, device nodes left in volumes, and a test run ([docs](https://csakaszamok.github.io/p9m/latest/install/#kata-containers-the-microvm-runtime))

### Security

- **Host-side hardening for every runtime.** An archive, in a `0700` directory, keeps the sandbox's configuration as regular files only (no device nodes, no links, no SSH host keys); its volume tarballs stay as the volumes were, so restore them as untrusted data (onto a `nosuid,nodev` filesystem, or stripped of setuid bits and device nodes, as the updated by-hand restore does). A clone's unpack drops device nodes other than whiteouts; export-restore strips setuid and setgid bits and device nodes and warns when run as root. Each new sandbox directory is `0700`. Under Kata, virtiofsd refuses to create device nodes on the shared paths, and a Kata sandbox gets a read-write host folder only on a `nosuid,nodev` mount ([docs](https://csakaszamok.github.io/p9m/latest/security/#the-kata-runtime-a-vm-per-sandbox))

## [0.20.1] - 2026-11-10

Upgrading from 0.20.0: `docker compose pull && docker compose up -d` where `.env` has `P9M_VERSION=0.20`; otherwise first download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, which names this version.

### Changed

- **The sign-in page, the users' page and the Hub show which version runs**, at the bottom, linked to its release notes (only the text with `GITHUB_LINK=off`).
- **Approving a new sandbox for Claude Code counts the seconds** while it is made (`Creating the sandbox… 12 s`), which can take up to a minute.

## [0.20.0] - 2026-11-09

Upgrading from 0.19.x: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml` (Traefik loads the Sablier plugin from a new volume; a `P9M_VERSION` in `.env` must say `0.20`) and `docker compose pull && docker compose up -d`; the sandboxes need no change. `claude plugin marketplace update p9m` and `claude plugin update p9m@p9m` get the deploy skill's change (then restart Claude Code). From 0.18.x: first upgrade sysbox on the host, as under 0.19.0.

### Added

- **An app can be exported to run without Purgatorium**, on a plain Docker, with `scripts/export-app.mjs` ([docs](https://csakaszamok.github.io/p9m/latest/export-app/)): a compose file made from what its containers run, its settings, images and data, and a `restore.sh`. It needs the same permission from the owner as a copy.
- **A sandbox can be copied**, to a new sandbox on the same server or on another one, with `scripts/clone-sandbox.mjs` ([docs](https://csakaszamok.github.io/p9m/latest/copy-sandbox/)). The copy gets its own name, addresses and keys, and is left stopped so its apps' settings can be checked first. A user's sandbox needs its owner's permission, given once on a page of its own; every copy is recorded.

### Changed

- **The waiting page counts the seconds** it has waited for a sandbox to wake, and shows how long it took once the address opens.

### Fixed

- **Streamed responses reach the browser as the app writes them.** Traefik's Sablier plugin held a response back until about 4 KB had gathered, so Server-Sent Events and an LLM's answer arrived in lumps, or not at all. Purgatorium now ships the plugin (v1.3.0, changed in `sablier-plugin/`) instead of downloading it at Traefik's start.

## [0.19.0] - 2026-11-08

Upgrading from 0.18.x: **first upgrade sysbox on the host to 0.7.0 or newer** (`sysbox-runc --version`; `bash check-host.sh` says so too): this release's sandbox image starts no container inside a sandbox on an older one. Then download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml` (a `P9M_VERSION` in `.env` must say `0.19`) and `docker compose pull && docker compose up -d`. The sandboxes move to the new image at that start; running ones restart.

### Security

- **Sandbox image foxglove 0.12.0:** Alpine 3.22, with runc 1.3 (1.2.2 had CVE-2025-31133, CVE-2025-52565 and CVE-2025-52881: a container in a sandbox could break out into the sandbox; sysbox still kept it off the host), containerd 2.1 (CVE-2024-40635) and Docker 28 (27 gets no more fixes); the `-dind` image (development only) is rebuilt on `docker:dind`. Sandboxes made before move to it at the next start of Purgatorium: running ones restart (their apps with `restart: unless-stopped` come back), sleeping ones get it when they wake.
- **On a sysbox older than 0.7.0** the image's runc starts no container inside a sandbox, so a create is refused with the reason, and the sandboxes made before stay on their image until sysbox is upgraded and Purgatorium started again.
- **Existing sandboxes' container logs are rotated too**, for the containers created after the sandbox is next recreated (`compose up -d --force-recreate` brings the running ones under it).

## [0.18.12] - 2026-11-08

Upgrading from 0.18.11: `docker compose pull && docker compose up -d` where `.env` has `P9M_VERSION=0.18`; otherwise first download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/download/v0.18.12/docker-compose.yml`, which names this version.

### Fixed

- **Sign-in on a slow network:** on a connection slower than 250 ms, Node gave up on every outbound request (*Sign-in provider unavailable*). Each address now gets 2 seconds, and the log says why a sign-in provider could not be reached (`fetch failed (ETIMEDOUT)`). The `NODE_OPTIONS` workaround is no longer needed.

## [0.18.11] - 2026-11-08

Upgrading from 0.18.10: `docker compose pull && docker compose up -d`; `claude plugin marketplace update p9m` and `claude plugin update p9m@p9m` get the deploy skill's changes (then restart Claude Code). **An app that is not `public` loses its TCP address:** a database, Redis or SSH server that must keep one needs the label `p9m.tcp: "true"`.

### Security

- **An app's TCP address no longer opens it past app access.** Every port published on all interfaces had a `…-tcp.<domain>:443` address too, raw TCP that passes no sign-in, so an `owner` or `domain` app answered anyone there. Now only a `public` app has TCP addresses, or a container that asks for them with the label `p9m.tcp: "true"` (a database, Redis or an SSH server with its own password). The `tcp-demo` template's Postgres, Redis and SSH have the label. In running sandboxes the addresses of non-public apps stop at once; a service you reach over TCP and that is not public needs the label (then `compose up -d` again).
- **A new sandbox's container logs are rotated** (10 MB, 3 files per container): an app that logs without end no longer fills the sandbox's disk. Sandboxes made before keep their settings.

### Changed

- **The sign-in page and the [cheatsheet](https://csakaszamok.github.io/p9m/latest/tutorials/claude-code-cheatsheet/):** start Claude Code again after installing the plugin, and what to do on `Unknown command: /p9m:init` (an old per-folder install, a disabled plugin, settings your organization manages).

## [0.18.10] - 2026-11-02

Upgrading from 0.18.9: `docker compose pull && docker compose up -d`; `claude plugin marketplace update p9m` and `claude plugin update p9m@p9m` get the teleport skill's link (then restart Claude Code).

### Changed

- **`/p9m:teleport` ends with a link for every user:** it opens Claude Code in the browser, in the sandbox's `claude` container, in the project's folder, with the conversation. A Purgatorium sign-in is all it needs; signed out, it goes through sign-in and comes back, and a sleeping sandbox wakes up. The `docker --context … exec -it …` command stays as the way from a terminal.
- **Users open their own sandboxes' terminals:** `/sandboxes/:name/terminal?container=…` on the users' address, for their own sandboxes only (every other page still shows users only the Claude Code steps). `&resume=<id>&dir=<folder>` runs `claude --resume` there, then leaves a shell. Only a UUID and a teleported project's folder are accepted, so a link someone sends can at most open a conversation in your own container, never run a command.

## [0.18.9] - 2026-11-02

Upgrading from 0.18.8: `docker compose pull && docker compose up -d` (the sign-in page); `claude plugin update p9m@p9m` gets the skills' changes (then restart Claude Code).

### Changed

- **`/p9m:teleport` ends with one command for the user:** `docker --context p9m-<sandbox> exec -it -w <folder> claude claude --resume <id>` opens Claude Code in the sandbox, in the project's folder, with the conversation. It goes through the docker context `/p9m:init` made, so it works for every user. The skill used to send users to the claude container's terminal in the web UI, which only admins have. The script's new last line is `continue COMMAND`.
- **`/p9m:init` in a folder tied already keeps the link:** it checks that the sandbox's Docker answers and that the token is valid (waking a sleeping sandbox), then stops, with no new code, token, keys or docker context. It ties the folder again only when the link is broken, and asks first.
- **The sign-in page shows Claude Code users the plugin:** a *Using Claude Code?* block with the two `p9m-team/p9m` lines and `/p9m:init <address>`, so a user's agent that reads the page finds it too. The README says `p9m-team/p9m` is the official marketplace.
- **[Claude Code and Purgatorium on one page](https://csakaszamok.github.io/p9m/latest/tutorials/claude-code-cheatsheet/):** what to install, the commands, what to say and how to go on in the sandbox, to print or hand out.

## [0.18.8] - 2026-11-01

Upgrading from 0.18.7: `docker compose pull && docker compose up -d` (it starts the new `registry-cache-ghcr`); `claude plugin update p9m@p9m` gets the teleport script that uses it. Sandboxes made from now on reach the cache.

### Changed

- **`/p9m:teleport`'s claude image comes from Purgatorium, not from the internet:** a second registry cache (`registry-cache-ghcr`) keeps the ghcr.io images, which the sandboxes reach as `registry-cache:5001` (dockerd uses a mirror only for Docker Hub, so the teleport script pulls the image by that name and tags it). The first teleport downloads the claude image (about 270 MB) once; every other participant's comes from the server: in a test the teleport step went from 27 s to 18 s. Sandboxes made before this version, or an older server, pull from ghcr.io as before. `REGISTRY_CACHE_TTL` applies to both caches.

## [0.18.7] - 2026-11-01

Upgrading from 0.18.6: `docker compose pull && docker compose up -d`; `claude plugin update p9m@p9m` gets the plugin's fix (then restart Claude Code).

### Changed

- **Claude Code scenarios instead of one plugin test:** `tests/claude-code/run.mjs` runs a headless Claude Code with `plugins/p9m` through what users do, each step timed: `webapp` (a web app from nothing, online), `database` (a web app with PostgreSQL; its data outlives sleep and wake), `mcp` (an MCP server online; the test speaks MCP to it) and `teleport` (a skill written, then the project and the conversation moved into the sandbox with `/p9m:teleport`). Each starts with `/p9m:init` and checks that the token is in nothing Claude Code saw. With `RECORD=<folder>` it keeps each session's messages, tool calls and screenshots, which `tests/claude-code/video.mjs` turns into demo videos (agg and ffmpeg). `plugin-e2e.mjs` is gone: `webapp` covers it.

### Fixed

- **`/p9m:teleport` stopped at its first step on Linux and macOS:** its script was not executable in the repository, so a plugin installed from the marketplace answered *Permission denied* (Claude Code sometimes recovered by running it with `bash`). It is executable now, and a test checks every script a skill runs directly.

## [0.18.6] - 2026-11-01

Upgrading from 0.18.5: `docker compose pull && docker compose up -d`.

### Security

- **node-forge 1.4.1:** Purgatorium makes the sandboxes' Docker and TLS certificates with node-forge; 1.4.0 had twelve published flaws (six high: denial of service in TLS record processing and PEM decoding, a PKCS#12 MAC forgery, a basicConstraints bypass in certificate chain checks, and RSA signatures accepted with extra ASN.1 elements). 1.4.1 is affected by none of them.

## [0.18.5] - 2026-11-01

Upgrading from 0.18.4: `docker compose pull && docker compose up -d`.

### Changed

- **The load tests sign in the way people do:** since users work from Claude Code with a token, the tests' signed browser sessions reached no API (401). `tests/load/burst.mjs` (it replaces `workshop.mjs`) has many people sign in for the first time at once: `/device/code`, approval in the browser (the sandbox is made), `/device/token`, the project folder, apps deployed through the sandbox's dockerd, then the apps, sleep and wake. `tests/load/soak.mjs` makes its sandboxes the same way; `soak.sh` needs `first-sign-in.mjs` next to it (it downloads both otherwise, from `main` by default).
- **An end-to-end test of the Claude Code plugin:** `tests/claude-code/plugin-e2e.mjs` runs a headless Claude Code with `plugins/p9m` in a new project folder: `/p9m:init` (the test approves the code in the browser's place), then *deploy this app, public*; it checks that `.p9m` holds the sandbox's token, that the app answers at its address with its own page, and that the token is in nothing Claude Code printed or read.

### Fixed

- **Signing in with OIDC while signed in as someone else kept the old account (https, 0.18.4):** opening a page renews the session cookie unless the page sets one itself, and that check still looked for the plain `p9m_session` name. Over https the sign-in's new `__Host-p9m_session` was followed by the old session renewed, which the browser kept. Now a page that sets the session is never followed by a renewed one.

## [0.18.4] - 2026-11-01

Upgrading from 0.18.3: `docker compose pull && docker compose up -d`. Over https everyone is signed out once (the sign-in cookies are renamed); the process limit applies to sandboxes made from now on.

### Security

- **Requests without a sign-in could run Purgatorium out of memory:** every request's body was read into memory up to `FILES_MAX_UPLOAD` (100 MB) before any route checked who was asking, so a few dozen parallel ones were enough. Now a body is read up to 2 MB; only a Files upload (`PUT …/files/content`) with a session or a token, checked from its headers before the body is read, gets `FILES_MAX_UPLOAD`. A larger body: 413.
- **A sandbox app could sign a visitor in as someone else:** apps are siblings of Purgatorium's address, and one could set a `p9m_session` (or `p9m_oidc`, `p9m_next`) cookie for the whole parent domain, which Purgatorium then read. A participant's app could so make another participant approve their `/p9m:init` as the attacker: the victim's Claude Code got a token for the attacker's sandbox and deployed the project, with its secrets, there. Over https these cookies (and the Hub's) are now `__Host-` cookies, which a browser takes only from Purgatorium's own address; a planted plain one is ignored. Upgrading signs everyone out once. Local http (lvh.me) keeps the plain names.
- **A loop of requests could stop `/p9m:init` for everyone:** `/device/code` needs no sign-in, and at 500 pending codes it refused every new one for 10 minutes. Now one client address has at most 500 pending codes, a new one pushing out that address's oldest pending one (never one being approved), and the server holds up to 10 000: a loop only pushes out its own address's codes.
- **A fork bomb in one sandbox could stop the whole server:** a sandbox had no limit on its processes, so one could use up the host's process table, and then no sandbox, nor Purgatorium, could start a process. A sandbox now has at most 4096 processes and threads (its dockerd and apps included). For sandboxes made from now on; an existing one keeps its compose file.

### Fixed

- **A room behind one address could lock itself out of Google sign-in:** every failed OIDC sign-in (a wrong account, a cancelled or expired sign-in) counted against the client's address, and after 5 in 15 minutes everyone behind it — a workshop or an office behind one NAT — was refused for 1 minute, then 2, 4… up to an hour, valid sign-ins too. Failed OIDC sign-ins are now only logged (a callback cannot be guessed); OIDC sign-in is never refused because of failures from the address, the admin's password ones included. The limits on the admin's password stay.

## [0.18.3] - 2026-11-01

Upgrading from 0.18.2: `docker compose pull && docker compose up -d`.

### Fixed

- **Creating a sandbox from the UI broke the list (0.18.2):** a script error (*n.startsWith is not a function*) as soon as Create was clicked: no rows, an empty panel and no stopwatch until the create had finished. A new end-to-end test drives the New sandbox dialog in a real browser on every pull request (`tests/browser.sh`).

## [0.18.2] - 2026-11-01

Upgrading from 0.18.1: `docker compose pull && docker compose up -d`.

### Added

- **How long a create takes:** while a sandbox is being created from the UI, its row and its panel show a stopwatch (*creating… 0:12*); its Details then say *Created in 42 s*, for every sandbox made from now on however it was made (the UI, the API, `/p9m:init`), also in `GET /sandboxes/{name}` as `created_in_ms`. The same time as the log's `[create] … ready in` line.

## [0.18.1] - 2026-10-31

Upgrading from 0.18.0: `docker compose pull && docker compose up -d`. A server still on an older release's `docker-compose.yml` should take this release's first (`curl -fsSL -o docker-compose.yml https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`). A `HOST_SANDBOXES_DIR` set by hand to get around the bug below can stay.

### Fixed

- **New sandboxes started for ever and never answered** on a server where Purgatorium's container had a hostname other than its ID (a container that compose recreated): it found its own container by hostname, so it could not tell where `opt/sandboxes` is on the host, and mounted every new sandbox's files from a guessed `/opt/sandboxes`. The sandbox restarted every few seconds (*Instance name file not found*), the list said *restarting* and its panel *deep sleep*. Purgatorium now finds its own container by the ID its mounts name; existing sandboxes mounted from the guess are moved to the right path at the next start. If it still cannot tell, creating a sandbox fails with what to set (`HOST_SANDBOXES_DIR`) instead of making one that never starts. The same lookup also fixes the disk usage, the free space and the internal port's network (*not on the sablier-net network* in the log).
- **A new end-to-end test on every pull request:** a sandbox made as the UI makes it, on sysbox, with Purgatorium's hostname not its ID, must be running in the list and in its details, not restart, have every mount from the host and its app answering.
- **A sandbox being created says so:** the list, its panel and the summary showed *deep sleep*, then *asleep · not counted* while a new sandbox was only being made (its directory comes before its containers, its containers before they run). It is now *creating…*, counted as running (it takes a place already).
- **The New sandbox dialog opens at once, and its name comes fast:** `GET /sandbox-name` (and a create without a name) picks a free name from the sandbox directories instead of asking Docker about every container, which took 10-20 seconds on a busy server; the dialog opens before the runtimes, templates and the template's stack have loaded, and does not wait for them for the name.
- **The admin opens a sandbox's app from the console:** since 0.16.0 the apps' sign-in is on `USER_HOST` (`sbx.<domain>`), where the admin, signed in on `UI_HOST`, has no session (and cannot sign in with the password): an app open to its owner or the domain asked the admin to sign in with Google, or refused. The admin's app links (Apps, Portainer) now go through `/auth/app/start` on `UI_HOST`, which hands the app a ticket from the admin's session there. Users' links are unchanged.

## [0.18.0] - 2026-10-31

Upgrading from 0.17.x: `docker compose pull && docker compose up -d`; nothing else changes on the server. The Claude Code plugin updates itself (`/plugin` → update, or reinstall).

### Added

- **`/p9m:teleport`: continue in the sandbox.** The Claude Code plugin moves the project you are working on into a `claude` container in its own sandbox, next to its apps: the files (uncommitted changes too, `.gitignore` respected), the secret files you confirm one by one, this conversation (`claude --resume` picks it up there) and your portable settings (global `CLAUDE.md`, skills, enabled plugins, `permissions`). It goes straight to the sandbox's Docker with the project's keys; secrets live in a volume only the `claude` container sees. `--ecc` for the image with ECC. One way: back with git.
- **Archives never hold a teleported project's secrets:** archiving leaves the `claude_secrets` volume out of the inner Docker's data, and the manifest says `secrets_excluded: true`.

## [0.17.0] - 2026-10-31

Upgrading from 0.16.x: `docker compose pull && docker compose up -d`. A script or agent that sent `compose` when creating a sandbox gets a 400: create from a template, then deploy the apps through the sandbox's Docker.

### Changed

- **A template is only the start, as it is.** A sandbox's starter stack can no longer be replaced or edited: `POST /sandboxes` (and the MCP `create_sandbox` tool) refuse a `compose` text, and the **New sandbox** dialog shows the template's stack read-only. Apps, Claude Code in a sandbox made from `starter`, anything else, go in afterwards like every app, through the sandbox's Docker (`docker`, SSH or an agent). One less way to hand Purgatorium a compose text of a user's. Sandboxes made from an edited text before keep it.
- **The `empty` template is a sandbox without a starter stack** (it wanted a pasted compose text).

## [0.16.3] - 2026-10-31

Upgrading from 0.16.x: `docker compose pull && docker compose up -d`; nothing else changes.

### Added

- **A `claude-code-ecc` template:** the slim image with [ECC](https://github.com/affaan-m/ECC) 2.2.3 (MIT) installed into Claude Code as the `ecc@ecc` plugin: agents, skills and hooks for a plan → test → review workflow, with Node.js and Python for its hooks. `ghcr.io/csakaszamok/p9m-claude-code-ecc`, built with every release on that release's `p9m-claude-code-minimal`. For trying ECC out: it adds about 31k tokens of context to every session.

## [0.16.2] - 2026-10-31

Upgrading from 0.16.x: `docker compose pull && docker compose up -d`; nothing else changes.

### Added

- **A `claude-code-minimal` template:** the same as `claude-code`, with a slim image of our own, `ghcr.io/csakaszamok/p9m-claude-code-minimal` (Claude Code, the Docker CLI with compose and buildx, git; the same `agent` user, home and sudo as Docker Sandboxes' image), built with every release. About 1.5 GB of disk per sandbox instead of about 5 GB.

## [0.16.1] - 2026-10-31

Upgrading from 0.16.0: `docker compose pull && docker compose up -d`; nothing else changes.

### Added

- **A `claude-code` template:** Claude Code in Docker Sandboxes' (`sbx`) own image, `docker/sandbox-templates:claude-code`, next to the sandbox's own Docker, with a hello app. Open the sandbox's terminal in the `claude` container and run `claude`: it builds and runs apps with `docker compose`, and what it publishes gets an address at once. Its home directory is a volume, so the sign-in and `~/workspace` survive sleep. The image is large: about 5 GB of disk per sandbox.

## [0.16.0] - 2026-10-30

Upgrading from 0.15.x: `docker compose pull && docker compose up -d` with this release's `docker-compose.yml`. **Users move to `sbx.<HOST_DOMAIN>`**: register `https://sbx.<HOST_DOMAIN>/auth/callback` with the OIDC provider first (the wildcard DNS record and certificate already cover it), or set `USER_HOST=off` to keep everyone on `UI_HOST`.

### Changed

- **The users' own address is on by default:** `USER_HOST` empty means `sbx.<HOST_DOMAIN>`, as `UI_HOST` empty means `p9m.<HOST_DOMAIN>`. `USER_HOST=off` (or the same as `UI_HOST`) turns it off.

## [0.15.0] - 2026-10-30

Upgrading from 0.14.x: `docker compose pull && docker compose up -d` with this release's `docker-compose.yml` (it routes `USER_HOST`). Nothing changes until `USER_HOST` is set.

### Added

- **The users' own address (`USER_HOST`, e.g. `sbx.example.com`).** Users sign in, approve `/p9m:init` and sign in to the sandbox apps there, and `UI_HOST` (e.g. `console.example.com`) is the admin's: a user who signs in on it is sent on to `USER_HOST`, the admin's pages on `USER_HOST` go to `UI_HOST`. The users' page, the `/activate` links, new `.p9m` folders and the apps' sign-in name `USER_HOST`; the API and `/mcp` answer on both, so existing `.p9m` folders keep working. To turn it on: `USER_HOST` in `.env`, its `/auth/callback` registered with the OIDC provider, `docker compose up -d`. Off unless set.

## [0.14.1] - 2026-10-30

Upgrading from 0.14.0: only `check-host.sh` changed; the server is unchanged but for the version (`docker compose pull && docker compose up -d` when convenient).

### Fixed

- **`check-host.sh` tells where the API port really listens.** It read only `P9M_API_BIND` from `.env`, so with the `docker-compose.yml` of 0.13 or earlier and the setting empty it said *on this machine only* while port 8081 was open to every network. With Purgatorium running it now asks Docker; otherwise it still reads `.env`.
- **`check-host.sh` no longer hangs on a Docker daemon that does not answer:** after 30 seconds it says so and goes on.

## [0.14.0] - 2026-10-30

Upgrading from 0.13.x to 0.14.0: **check `.env` first** (see [Upgrading](https://csakaszamok.github.io/p9m/latest/upgrading/)): `ADMIN_TOKEN` must be set, the API port `8081` is on the host only, and OIDC needs `OIDC_ALLOWED_DOMAINS` or `OIDC_ALLOWED_EMAILS` (or `OIDC_ALLOW_ANYONE=true`). Then `docker compose pull && docker compose up -d`; `./check-host.sh` lists what is still open.

### Changed

- **Closed by default.** A server set up without `setup.sh`, or with a setting left empty, no longer starts open:
  - `docker compose` refuses to start without an `ADMIN_TOKEN` in `.env` (it fell back to `abc123`). `setup.sh` fills in a random one, as before.
  - The direct plain-HTTP API port `8081` listens on the host only (`P9M_API_BIND` defaults to `127.0.0.1`, was `0.0.0.0`): from other machines everything goes through Traefik and `PUBLIC_URL`. `P9M_API_BIND=0.0.0.0` opens it again, for a trusted network.
  - With OIDC on and neither `OIDC_ALLOWED_DOMAINS` nor `OIDC_ALLOWED_EMAILS` set, Purgatorium refuses to start (it only warned): with Google, any Google account could sign in and create sandboxes. `OIDC_ALLOW_ANYONE=true` allows that on purpose.
- **SECURITY.md has a security model**: Purgatorium controls the host through its Docker socket, sandboxes are containers and not VMs, what is closed by default, and the open-source base images it is built on.

## [0.13.3] - 2026-10-29

Upgrading from 0.13.2: only the docs changed; the server is unchanged but for the version (`docker compose pull && docker compose up -d` when convenient).

### Changed

- **The docs follow users without a web UI:** *Put your app online with any agent* gets the `.p9m` folder from `/p9m:init` once, or a zip from the admin; *Web UI* says users get tokens from `/p9m:init` and only the admin revokes them; `USER_VIEW_SWITCH` has no effect any more. The Claude Code docs say how to move from the plugin installed under the project's former name (remove it and its marketplace, then add `p9m-team/p9m`). The tutorial screenshots of the users' UI are gone.

## [0.13.2] - 2026-10-29

Upgrading from 0.13.1: plugin users run `/plugin marketplace update p9m`; the server is unchanged but for the version (`docker compose pull && docker compose up -d` when convenient).

### Changed

- **`/p9m:init` ends with what to do:** *Paste that new code here (XXXX-XXXX) and press Enter.*, on its own line, so the user knows Claude Code is waiting for the code from the page (not the one they approved).

## [0.13.1] - 2026-10-29

Upgrading from 0.13.0: `docker compose pull && docker compose up -d`. Plugin users: `/plugin marketplace update p9m`.

### Changed

- **The `/activate` page shows that it is working.** After **Create and approve** (or **Approve**, **Deny**) the buttons give way to *Creating the sandbox…* with a glowing ember until the next page comes, instead of a page that seemed frozen for up to a minute. The confirmation code has a **Copy** button.
- **`/p9m:init` tells the new sandbox by the name the user knows** (`k3x9q2`, as in its addresses), not by the full `p9m-k3x9q2`: `POST /device/token` also answers `name`. The plugin talks of a sandbox only by that name, and sends a sandbox without Docker access back to `/p9m:init` instead of a web UI users no longer have. Update the plugin to get it (`/plugin marketplace update p9m`).

## [0.13.0] - 2026-10-29

Upgrading from 0.12.25: `docker compose pull && docker compose up -d`. Users then have no web UI, only the admin: tell them to get their sandboxes with the Claude Code plugin (`/p9m:init <address>`). Everyone with the plugin runs `/plugin marketplace update p9m` once: the older plugin cannot connect a project any more.

### Changed

- **Users get their sandboxes from Claude Code; only the admin has a web UI.** `/p9m:init <address>` asks for a new sandbox (from the default template, or `--template <name>`), `/p9m:init <address> <sandbox>` for access to one the user has. The approval page only shows what was asked for, with nothing to pick: a new sandbox is created there (named by Purgatorium, under the same limits as `POST /sandboxes`, with Docker access at once), a name that is not the user's own is refused. A user who signs in sees only how to install the plugin, and a user's sign-in reaches no API (users work with tokens); the admin keeps every page.
- **`/p9m:init` needs the code the approval page shows.** After **Approve** the page shows a confirmation code, which the user pastes into Claude Code: only with it does `POST /device/token` give the token, so a link someone else started gets them nothing. 5 wrong codes end the request. The page warns when the code was asked for from another address than the browser's. `POST /device/poll` is gone: an older plugin cannot connect until it is updated (`/plugin marketplace update p9m`).

### Fixed

- The approval page's own messages (an expired code, a sandbox that is not yours) were replaced by the general not-found page.

## [0.12.25] - 2026-10-29

Upgrading from 0.12.24: `docker compose pull && docker compose up -d`.

### Changed

- **Right after a sandbox wakes, its apps show an hourglass (⏳), not a warning.** Until its apps have all answered (at most 90 seconds), an app that does not answer yet is on its way: no ⚠ and no "is not answering" tip, and "Starting: its apps show up in a moment" in place of "the server is busy". The API's `GET /sandboxes/{name}` (and the list) says so with `starting: true`.

## [0.12.24] - 2026-10-29

Upgrading from 0.12.23: `docker compose pull && docker compose up -d`. If `check-host.sh` says `traefik-net` has room for fewer sandboxes than `SANDBOX_MAX_TOTAL`, give it its own subnet (see "traefik-net" in the [install guide](https://csakaszamok.github.io/p9m/latest/install/)).

### Fixed

- **`check-host.sh` checks how many sandboxes can run at once on `traefik-net`.** Every running sandbox takes two addresses there; with the address pools the install guide suggests (`size: 28`), `traefik-net` got a `/28` too, room for 4 running sandboxes, and the next one started without its tunnel. The [install guide](https://csakaszamok.github.io/p9m/latest/install/) now gives `traefik-net` its own subnet in a `docker-compose.override.yml`, and suggests address pools for 65536 sandbox networks (`10.64.0.0/12`, in place of `10.10.0.0/16`'s 4096).

## [0.12.23] - 2026-10-29

Upgrading from 0.12.22 (or before: 0.12.21 and 0.12.22 can be skipped, but read 0.12.22's note on `ADMIN_TOKEN` and `SESSION_SECRET`): download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d`. A `docker-compose.yml` you keep from before stays on 0.12.22. This release needs the new one (the Docker Hub cache's name for the sandboxes). The sandboxes made before move to their own network at the next start of Purgatorium (running ones restart, on the sandbox image foxglove 0.11.0).

### Security

- **A sandbox no longer reaches the other sandboxes.** Every sandbox container was on `traefik-net`, so a sandbox reached every other sandbox's published ports directly, past [app access](https://csakaszamok.github.io/p9m/latest/app-access/). Now a sandbox is on its own network only, and everything into it goes through its frp tunnel: besides the web addresses, the TLS TCP addresses, SSH and Docker access too (foxglove 0.11.0's frpc registers them as tcp proxies; the sandbox's frps is on `traefik-net` under the sandbox's name). What the sandbox needs of Purgatorium's services (the Docker Hub cache, the registry, the UI) its socat relays under their usual names. frps's own ports move out of the apps' way (65000, 65080, 65075), as frps now listens on every port the sandbox publishes. `tests/isolation.sh` checks that nothing of one sandbox is reachable from another.

## [0.12.22] - 2026-10-29

Upgrading from 0.12.21 (or 0.12.20: 0.12.21 can be skipped): download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d`. A `docker-compose.yml` you keep from before stays on 0.12.21. This release needs the new one (Traefik's flags, Purgatorium's internal address): with one from before, Purgatorium warns at startup. After upgrading, change `ADMIN_TOKEN` and `SESSION_SECRET` in `.env` (then `docker compose up -d`): before this release a sandbox could read them.

### Security

- **A sandbox can no longer make Purgatorium read or write one of Purgatorium's own files.** Its `/inner` and `/certs` were mounted read-write, and Purgatorium reads and writes files there as root: root in the sandbox could put a symlink in their place. Now `/inner` is read-only, of `/certs` the sandbox gets only its dockerd's certificate, read-only, and Purgatorium reads and writes in a sandbox's directory without following a symlink, only plain files of a limited size. The sandboxes made before get the new mounts at the next start of Purgatorium (running ones restart).
- **Traefik's API is no longer served:** the sandboxes could read every router from it, so every user's sandboxes and apps.
- **Purgatorium's internal port (app access for Traefik) listens only on an internal network no sandbox is on** (`sablier-net`, where Traefik reaches it as `p9m-internal`): from `traefik-net` the sandboxes could read every sandbox's name and its apps' access levels.

## [0.12.21] - 2026-10-28

Upgrading from 0.12.20: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d`. A `docker-compose.yml` you keep from before stays on 0.12.20. Sandboxes made before keep running as they are; new ones use the sandbox image foxglove 0.10.0.

### Security

- **A sandbox's stack is brought up by `docker compose` inside the sandbox,** on its own Docker, no longer in the Purgatorium container (which holds the host's Docker socket). A compose text given on create could make the CLI there run a program of the server's: keys added to compose after the list of refused ones was written got past it. Now whatever a compose file reads, builds or runs is the sandbox's. Needs the sandbox image foxglove 0.10.0 (the `sysbox` one now has `docker compose`), which the runtimes name.

### Changed

- **A compose text may use `build`, `env_file`, `include`, `extends.file` and `secrets`/`configs` from a file:** they read the sandbox's files (relative paths under `/inner`). A text docker compose refuses still makes no sandbox: it is taken away again, volumes too.

### Fixed

- The disk measurement no longer touches a sandbox while it is created or woken: one taken back during a measurement kept an empty volume.

## [0.12.20] - 2026-10-28

Upgrading from 0.12.19: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d`. A `docker-compose.yml` you keep from before stays on 0.12.19.

### Added

- **A new sandbox needs no name:** **New sandbox** fills in a generated one, six letters and digits like `k3x9q2` (about 1.5 billion of them, a taken one is drawn again), selected, so typing replaces it; *another name* draws a new one. `POST /sandboxes` and MCP's `create_sandbox` without `name` generate one too, and the answer says which; `GET /sandbox-name` suggests one.

## [0.12.19] - 2026-10-27

Upgrading from 0.12.18: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d`. A `docker-compose.yml` you keep from before stays on 0.12.18.

### Added

- **`APPS_DOMAIN`: the sandboxes' apps under a domain of their own,** e.g. `example.app` beside `HOST_DOMAIN=example.dev`, as GitHub Pages and Vercel do: a phishing app reported to a blocklist cannot take the UI's domain with it, nor set cookies for it. The apps, TCP, SSH and Docker addresses move; the UI, the registry and the Hub stay. The sandboxes made before move at the next start, and their old web addresses redirect (308). Needs a wildcard DNS record and certificate for the new domain: see [A separate domain for the apps](https://csakaszamok.github.io/p9m/latest/networking/#a-separate-domain-for-the-apps). Empty, as before: everything under `HOST_DOMAIN`.

### Changed

- **The Claude Code plugin installs from `p9m-team/p9m`:** `/plugin marketplace add p9m-team/p9m`, then `/plugin install p9m@p9m` as before, in the docs and under **Let your agent deploy…**. The plugin is the same and still comes from this repository; a marketplace added as `csakaszamok/p9m` keeps working.

## [0.12.18] - 2026-10-27

Upgrading from 0.12.17: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d`. A `docker-compose.yml` you keep from before stays on 0.12.17.

### Fixed

- **Uploads and downloads in the Files tab work on sysbox sandboxes:** they went through Docker's archive API, which finds no path at all in a `sysbox-runc` container (*no such container - Could not find the file /home in container …*); listing worked, so the folders were offered. Files now go in and out with `tar` in an exec, like the listing.
- **Just after a wake, the Containers tab and the volumes list say *Docker is starting in the sandbox…*** and try again every 2 seconds, instead of showing `connect ECONNREFUSED …:2376` until the next refresh. The API answers 409 with reason `docker_starting` (`GET /sandboxes/<name>/containers`, `GET /sandboxes/<name>/volumes`).

## [0.12.17] - 2026-10-26

Upgrading from 0.12.16: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d`. A `docker-compose.yml` you keep from before stays on 0.12.16.

### Fixed

- **A token limited to one sandbox can list its containers:** `GET /sandboxes/<name>/containers` (the Containers tab, `list_sandbox_containers` over MCP) answered 403 to it.

## [0.12.16] - 2026-10-26

Upgrading from 0.12.15: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d`. A `docker-compose.yml` you keep from before stays on 0.12.15.

### Added

- **Two new 404 pages, one picked at random:** agents drifting in space, or hiding behind big crates in the dark while the pointer is a flashlight; no numbers on them, since people look for an app, not for an error code. Every `error-pages/404*.html` takes part; still self-contained, and still for reduced motion.
- **Time left before signing out, in the header:** next to the user's name, e.g. `27 min`; in the warning colour for the last two minutes. Hidden with `SESSION_IDLE_TIMEOUT=off`.

### Changed

- **The sandbox's Apps tab is now called App ports:** it lists the ports the sandbox's containers publish, with their links; the Containers tab lists all of them.

## [0.12.15] - 2026-10-26

Upgrading from 0.12.14: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml` (it passes `SESSION_IDLE_TIMEOUT`), then `docker compose pull && docker compose up -d`. Browser sessions idle for over 30 minutes are signed out. A `docker-compose.yml` you keep from before stays on 0.12.14.

### Added

- **Signed out for doing nothing:** after 30 minutes without a click, a key (also in a browser terminal), a scroll or opening a page, the web UI signs its user out (`SESSION_IDLE_TIMEOUT`, e.g. `2h`, or `off`). The list's automatic refreshes do not count, so a tab left open does not stay signed in. Two minutes before, a bar offers **Stay signed in**; after signing in again, the same page opens. Sessions still end after 7 days at the latest; tokens are not affected. Upgrading signs out the sessions idle for over 30 minutes.

## [0.12.14] - 2026-10-26

Upgrading from 0.12.13: if `.env` has `APPS_ACCESS_DEFAULT=public` (written by `setup.sh` before 0.12.12), empty it so apps without a `p9m.access` label open only for their owner (label the public ones `p9m.access: public` first). Then download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, and `docker compose pull && docker compose up -d`. A `docker-compose.yml` you keep from before stays on 0.12.13.

### Fixed

- **Apps owner-only by default on servers set up before 0.12.12:** `setup.sh` had written `APPS_ACCESS_DEFAULT=public` into `.env` (from `env.example`), which kept every app without a `p9m.access` label public. A new `.env` leaves it empty (the default, `owner`), and `check-host.sh` marks `public` as not secure. On a server set up before: empty `APPS_ACCESS_DEFAULT` in `.env`, then `docker compose up -d`.
- **"No such container: <id>_p9m-…-socat" for about a minute after changing a sandbox's sleep time:** the socat container was recreated by compose under a temporary name, which Sablier took into the sandbox's group until its next reconciliation, so opening an app failed meanwhile. The container is now removed first and created under its own name (also when a host folder mount recreates the sandbox container).

## [0.12.13] - 2026-10-26

Upgrading from 0.12.12: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d` (only the version changes). A `docker-compose.yml` you keep from before stays on 0.12.12.

### Fixed

- **`check-host.sh` on a server already set up:** it checked the DNS record of `p9m.<domain>` even with a `UI_HOST` of its own (e.g. `console.example.com`); now that one. And it no longer ends with *Next: ./setup.sh* when the folder has a `.env`.

## [0.12.12] - 2026-10-26

Upgrading from 0.12.11, **two defaults change; before `docker compose up -d`:** (1) install [sysbox](https://github.com/nestybox/sysbox) on the server, or no new sandbox can be created (existing ones keep running); (2) label the apps everyone should open `p9m.access: public` (or `domain`), or set `APPS_ACCESS_DEFAULT=public` in `.env` to keep the old behaviour: without a label an app now opens only for its owner. Then download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml` and `docker compose pull && docker compose up -d`. Afterwards, run the new `check-host.sh` in the `p9m` folder: it lists what is not secure. A `docker-compose.yml` you keep from before stays on 0.12.11.

### Changed

- **Only sysbox by default; `dind` is for development only:** `ALLOWED_RUNTIMES` defaults to `sysbox` (also `all` now allows every runtime). On a host without sysbox no new sandbox can be created, and Purgatorium says so at startup; `docker-compose.dev.yml` allows `all` for development (Docker Desktop has no sysbox). Upgrading: install sysbox on the server; existing `dind` sandboxes keep running, sleeping and waking (recreate them under sysbox). To allow `dind` anyway: `ALLOWED_RUNTIMES=sysbox,dind`, which `check-host.sh` reports as not secure.
- **Web apps open only for their owner by default:** `APPS_ACCESS_DEFAULT` defaults to `owner` (was `public`): an app without a `p9m.access` label opens only for its sandbox's owner and the admin, so an app is made public on purpose. Upgrading: label the apps everyone should open `p9m.access: public` (webhook receivers too, they cannot sign in), or `domain` for colleagues, or keep the old behaviour with `APPS_ACCESS_DEFAULT=public`. Apps with `p9m.publish` and no label are no longer on the Hub (owner-only apps are not published): label them `domain` or `public`.

### Added

- **Security checks in `check-host.sh`:** run in the `p9m` folder, it checks the `.env` (API port open to all networks, `ADMIN_LOGIN` on, default secrets, OIDC open to anyone, no HTTPS, `dind` allowed) and the host (other open ports, no firewall, no automatic updates, SSH passwords), marks each with **!**, and lists them all again at the end under a big *NOT SECURE* banner.

## [0.12.11] - 2026-10-26

Upgrading from 0.12.10: **if the admin signs in with the password, first add `ADMIN_LOGIN=on` to `.env`** (the new default is off; OIDC admins and `ADMIN_TOKEN` are not affected). Then download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml` (it passes `ADMIN_LOGIN`), and `docker compose pull && docker compose up -d`. If `.env` still has `UI_TITLE=Purgatorium` from `setup.sh`, empty it for the new name. A `docker-compose.yml` you keep from before stays on 0.12.10.

### Changed

- **The admin's password sign-in is off by default:** a new `ADMIN_LOGIN` (default `off`) decides whether the **Administrator sign-in** form is on the sign-in page (and the Hub's); off, it is not shown and the password is not even checked. Upgrading: on a server where the admin signs in with the password, set `ADMIN_LOGIN=on` in `.env` before `docker compose up -d`, or the admin can only sign in with OIDC (`OIDC_ADMIN_EMAILS`) and use the API with `ADMIN_TOKEN`. Meant as an emergency door: turn it on, sign in, turn it off. While on, Purgatorium warns at startup. See [Configuration](docs/configuration.md).

### Added

- **Limits against password guessing:** an address with 5 failed sign-ins within 15 minutes (the admin's password, or OIDC) waits 1 minute, then twice as long after each further failure, up to an hour; after 30 failed admin passwords in an hour from all addresses together, the admin password is refused for everyone for the rest of that hour. Each refusal is a `[login]` line in the log, with the address Traefik saw (for fail2ban).

### Fixed

- **The new name on installed servers:** `setup.sh` wrote `UI_TITLE=Purgatorium` into `.env` (from `env.example`), which kept the old name after 0.12.10. A new `.env` leaves `UI_TITLE` empty (the default). On a server set up before: change or empty `UI_TITLE` in `.env`, then `docker compose up -d` (a `restart` does not read `.env` again).

## [0.12.10] - 2026-10-26

Upgrading from 0.12.9: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d` (the version and `UI_TITLE`'s default change). A `docker-compose.yml` you keep from before stays on 0.12.9 and on the name *Purgatorium*.

### Changed

- **The default name is *Purgatorium Agentium*:** at the top left, on the sign-in page and in the browser tab titles (`UI_TITLE`'s default). A server with its own `UI_TITLE` keeps it; the About page still says *Based on Purgatorium (p9m)*.

## [0.12.9] - 2026-10-26

Upgrading from 0.12.8: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d` (only the version changes). A `docker-compose.yml` you keep from before stays on 0.12.8.

### Added

- **A terminal in a sandbox's containers:** a new **Containers** tab in the panel (not in Simple) lists the containers in the sandbox's own Docker (`GET /sandboxes/:name/containers`, MCP `list_sandbox_containers`), and **Terminal** next to a running one opens the browser terminal in it, as the container's own user in its working directory, with that user's login shell. For apps that only have a console, such as Claude Code in a devcontainer. See [SSH, terminal and logs](docs/shell-and-logs.md#terminal-in-a-container).

## [0.12.8] - 2026-10-25

Upgrading from 0.12.7: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d` (only the version changes). A `docker-compose.yml` you keep from before stays on 0.12.7.

### Changed

- **My area in the topbar:** *My sandboxes*, *Access tokens* and *SSH keys* are one menu item, **My area**, with the three as tabs in a row below it on those pages, so the topbar has room for the rest (e.g. the admin's newer-release notice). Simple shows no row: My area is the sandboxes there. The addresses (`/`, `/settings/tokens`, `/settings/ssh-keys`) stay.

## [0.12.7] - 2026-10-25

Upgrading from 0.12.6: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d` (only the version changes). A `docker-compose.yml` you keep from before stays on 0.12.6.

### Fixed

- **A half-deleted sandbox** (its directory gone, its container still there) can be deleted: its panel failed with `ENOENT … certs/server/ca.pem` and **Delete** answered *not found*. Now the panel opens, and **Delete** saves its volumes in the archive (without a config) and removes its containers and volumes.

## [0.12.6] - 2026-10-25

Upgrading from 0.12.5: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d` (only the version changes). A `docker-compose.yml` you keep from before stays on 0.12.5. To see the suggested `SANDBOX_MAX_TOTAL` for an existing server, run the new `check-host.sh` (or look at the Overview).

### Added

- **Whole folders on the Files tab:** **Upload folder…**, or drop a folder on the list, uploads it with everything in it (four files at a time); folders that are not there yet are made, empty ones too when dropped. `PUT /sandboxes/:name/files/content` makes the missing folders on its path instead of answering 404.
- **A suggested `SANDBOX_MAX_TOTAL` for the host:** twice as many sandboxes as can all use their full CPU and memory limits at once, at most as many as the disk holds at `SANDBOX_DISK` each. `setup.sh` puts it into a new `.env` instead of 200 (a number of your own stays), `check-host.sh` prints it and warns when `.env` has one well above it, and the admin's Overview shows it under Host resources. See [Configuration](docs/configuration.md).

## [0.12.5] - 2026-10-25

Upgrading from 0.12.4: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml` (it passes the new `OIDC_ADMIN_EMAILS` and `UI_HOST` to Purgatorium), then `docker compose pull && docker compose up -d`. Without either set, nothing changes. A `docker-compose.yml` you keep from before stays on 0.12.4.

### Added

- **`OIDC_ADMIN_EMAILS`:** the addresses on it are the admin when they sign in with Google (OIDC) in the browser, as the local admin is, and their sandboxes have no limits. Their tokens stay a user's; taken off the list (after a restart), their session is a user's again at once. The local admin stays.
- **`UI_HOST`:** the UI's address, `p9m.<HOST_DOMAIN>` by default, e.g. `console.example.com` while the sandbox apps stay `<sandbox>-<subdomain>.example.com`. `setup.sh` makes `PUBLIC_URL` from it. A sandbox name whose app addresses would include it is refused. See [Configuration](docs/configuration.md).

## [0.12.4] - 2026-10-25

Upgrading from 0.12.3: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d` (only the version changes). A `docker-compose.yml` you keep from before stays on 0.12.3.

### Added

- **A light theme:** the web UI follows the device's light or dark setting, until the account picks one with the sun / moon button in the top bar; the choice is kept for the account (`PUT /me/theme`, `theme` in `GET /me`). The page shown while a sandbox wakes up, the error pages, the terminal and the logs stay dark ([#4](https://github.com/csakaszamok/p9m/issues/4)).

## [0.12.3] - 2026-10-25

Upgrading from 0.12.2: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d` (only the version changes). A `docker-compose.yml` you keep from before stays on 0.12.2.

### Fixed

- **A sandbox whose stack publishes no port** (only workers, or only `127.0.0.1:` ports) becomes healthy: socat's health check waited for an HTTP proxy that never came, so such a sandbox had no router and every start or wake waited for the full timeout. Now frpc's readiness marker (`<name>.ready`) online for 15 seconds is enough when there is no HTTP proxy; a stack with an app is still healthy once its proxy is online. Sandboxes created before keep their old check: re-create one that has no public port ([#1](https://github.com/csakaszamok/p9m/issues/1)).
- The version links at the bottom of this changelog point to `csakaszamok/p9m` and cover every release.

## [0.12.2] - 2026-10-25

Upgrading from 0.12.1: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d` (only the version changes). A `docker-compose.yml` you keep from before stays on 0.12.1.

### Added

- **A newer release in the topbar** (the admin only): next to the version, `v0.12.3 available` when the running series has a newer release, or a quieter `v0.13.0 out` for a later series, linking to its release notes. The server checks GitHub's releases along with the star and fork counts, at most once an hour, and sends nothing about the installation; `GITHUB_STATS=off` turns it off.
- `scripts/release-downloads.mjs`: how often each release's files (`docker-compose.yml`, `setup.sh`…) were downloaded, a rough count of installations and upgrades.

## [0.12.1] - 2026-10-25

Upgrading from 0.12.0: download the new `docker-compose.yml` from `https://github.com/csakaszamok/p9m/releases/latest/download/docker-compose.yml`, then `docker compose pull && docker compose up -d` (besides the version, Traefik loses its `p9m.compose` label, so it is recreated once). A `docker-compose.yml` you keep from before stays on 0.12.0.

### Fixed

- **Deleting a sandbox Purgatorium does not know** removes nothing: the archive step only takes a known sandbox directory, never a path made up from the name (which could have been another directory).

### Removed

- What was left of upgrading an old checkout: Traefik's `p9m.compose` label in `docker-compose.yml`, and the notes about sandboxes or users "from before" in the docs.

## [0.12.0] - 2026-10-25

**The project has a new name: Purgatorium (p9m).** There is no upgrade from the versions under the former name: install Purgatorium afresh ([install](docs/install.md)) in a new directory called `p9m`. Sandboxes, archives, users, tokens and settings are not carried over.

### Changed

- **The new name everywhere:** the repository `github.com/csakaszamok/p9m`, the image `ghcr.io/csakaszamok/p9m`, the documentation `csakaszamok.github.io/p9m`, the UI address `p9m.<domain>`, the Claude Code plugin (`/plugin marketplace add csakaszamok/p9m`, `/p9m:init`), the MCP Registry name `io.github.p9m-team/p9m` (remote `https://{purgatorium_host}/mcp`), settings `P9M_*` (`P9M_VERSION`, `P9M_API_BIND`; the scripts' `P9M_API`, `P9M_TOKEN`), labels `p9m.*` (`p9m.subdomain`, `p9m.access`, `p9m.publish`, …), sandboxes `p9m-<name>`, tokens `p9m_…`, the project folder `.p9m`.
- New sandboxes run foxglove 0.9.0 (`ghcr.io/csakaszamok/foxglove`), which names an app only after `p9m.subdomain`; the image is built on rododentron 0.4.0 (`ghcr.io/csakaszamok/rododentron`).

### Removed

- Everything that carried an older installation forward: the Leander names (`leander-*` sandboxes, `leander.*` labels, `ldr_` tokens, `LEANDER_*` settings, the `leander.<domain>` redirect), the label `frpc.subdomain`, `HOST_USERS_DIR` and the `./opt/users` mount, and the startup migrations of sandboxes from older versions (sandbox directories, archives, routers, the frps API password, socat's check, data volumes, resource limits).

## Before 0.12.0

Versions up to 0.11.12 were released under the project's former name. In their entries below, names, labels, settings, token prefixes, addresses and links are given as they are today (`p9m`, Purgatorium); they are not what those versions used. There is no upgrade from them ([Upgrading](docs/upgrading.md)).

## [0.11.12] - 2026-10-24

Upgrading from 0.11.11: `docker compose pull && docker compose up -d` (the `docker-compose.yml` is unchanged but for the version).

### Changed

- **Lists ask Docker less:** a sandbox's container is inspected again only when its status changed since the last list (started, stopped, or a minute older), an asleep one's start error only when its state changed, and each compose file is parsed once per change instead of four times per row on every poll.

### Fixed

- **The MCP Registry entry** could not be published under the project's new GitHub account: the registry takes one server per remote address, and the old address belongs to the earlier entry, which stays at 0.11.10. The address is now `https://{purgatorium_host}/mcp`, `purgatorium_host` being Purgatorium's own (its `PUBLIC_URL`), which also fits a server at any address.

## [0.11.11] - 2026-10-24

Upgrading from 0.11.10: download this release's `docker-compose.yml` (it pulls the image from its new place), then `docker compose pull && docker compose up -d`. A `docker-compose.yml` you keep from before stays on 0.11.10.

### Changed

- **The project moved to the `csakaszamok` GitHub account**, and with it its image (versions up to 0.11.10 stay in the old place), the documentation (the old address does not redirect), the Claude Code plugin's marketplace (one added from the old place keeps working through GitHub's redirect) and the MCP Registry name. The new `docker-compose.yml` pulls from the new place; one downloaded before keeps pulling the old versions from the old place.


## [0.11.10] - 2026-10-24

Upgrading from 0.11.9: download the new `docker-compose.yml` (its cache default is 30 days), then `docker compose up -d`. A `REGISTRY_CACHE_TTL` in `.env` still wins.

### Changed

- **The registry cache keeps an image for 30 days** by default instead of 7 (`REGISTRY_CACHE_TTL=720h`). The time only frees disk: a cached layer never changes, and a tag is checked with Docker Hub on every pull anyway, so after 7 days the same images were just downloaded again, every week. Where disk is short, set it lower (`168h` = 7 days, as before).

## [0.11.9] - 2026-10-24

Upgrading from 0.11.8: download the new `docker-compose.yml` (the registry cache is `registry:3.1.2`), then `docker compose pull && docker compose up -d`. The cache keeps what it has.

### Added

- **`REGISTRY_CACHE_TTL`:** how long the sandboxes' Docker Hub cache keeps an image (default `168h`, as before; `0` = for ever). The time counts from the image's first download, and pulling it again does not extend it: an image cached 6½ days before a workshop was downloaded again during it. See [Configuration](docs/configuration.md).

### Changed

- **The registry cache runs `registry:3.1.2`** instead of `registry:2.8.3` (only 3 lets the cache time be set). It serves what 2.8.3 cached. What was cached before keeps its old expiry (7 days from its download), unless `REGISTRY_CACHE_TTL=0`: then nothing expires, that included.
- **The load test** (`tests/load/soak.sh`) says where the images came from: before the run, whether the test app's image is in the registry cache; after it, how much the cache downloaded from Docker Hub and which images the server pulled itself. A second run should download nothing.
- **Releases publish the newest version to the MCP Registry** themselves (GitHub's OIDC token, no one signs in).

## [0.11.8] - 2026-10-24

Upgrading from 0.11.7: `docker compose pull && docker compose up -d` (the `docker-compose.yml` changes only in the image version).

### Changed

- **The top bar loads faster** (`GET /me`, asked on every page): it counts the caller's sandboxes for the quota, the running limit and the server's places from one listing of the sandboxes instead of three. On a test server with 26 sandboxes it took 0.5–0.9 s, now 0.2–0.3 s.

## [0.11.7] - 2026-10-24

Nothing changes in Purgatorium itself; upgrading from 0.11.6 is optional (`docker compose pull && docker compose up -d`).

### Changed

- **The load test** (`tests/load/soak.sh`) also times the admin's pages: the list of all sandboxes, the Overview and one sandbox's page, next to the users' own lists.
- **The README** states the key idea: hide the complexity, keep it simple, focus on what matters.

## [0.11.6] - 2026-10-24

Upgrading from 0.11.5: download the new `docker-compose.yml` (it sets Purgatorium's DNS timeout), then `docker compose pull && docker compose up -d`.

### Fixed

- **Purgatorium slowed down for everyone with many sandboxes** (a list took seconds while the server was idle): a name that does not resolve (a sandbox's frps, which Purgatorium never reaches, or a sandbox just removed) waited 5 s for the host's resolver and held up Purgatorium's other lookups meanwhile. Purgatorium no longer asks for frps by name, gives up on a name after 1 s (`dns_opt` in `docker-compose.yml`) and resolves on 16 threads instead of 4.
- **A sandbox sysbox would not start again** ("already pre-registered" with sysbox-fs, after a failed start) could not be woken; its containers are now recreated, its data stays.
- **Deleting many sandboxes at once** made everything else wait while their volumes were archived: at most 4 are archived at a time, the others wait their turn.

## [0.11.5] - 2026-10-24

Upgrading from 0.11.4: download the new `docker-compose.yml`, then `docker compose pull && docker compose up -d --remove-orphans` (the `error-pages` container is gone; its volume can go too: `docker volume rm <project>_error_pages`). When Purgatorium starts, every sandbox's socat is recreated once (see Changed): a running sandbox's web addresses are gone for a second or two.

### Changed

- **Purgatorium serves the 404 page itself**, on its internal port, instead of a separate nginx container (`error-pages`): one container and one volume fewer. The page is the same and still links to `PUBLIC_URL`. While Purgatorium is down or restarting (a few seconds on an upgrade), a sandbox app's 404 reaches the browser as an empty 500, since Traefik cannot fetch the page; addresses without a sandbox already needed Purgatorium.
- **Faster with many sandboxes** (a load test of 20 users with 3 sandboxes each: the list took 8–15 s, the Docker daemon was at 4 cores):
  - A user's sandbox list asks only their own running sandboxes for their apps, not every one on the server; callers asking for the same sandbox at once share one answer; the Overview, disk sampling and registry sign-in no longer ask for apps at all.
  - socat checks a running sandbox's tunnel every 10 s instead of every 2 s (each check is a `docker exec`); while it starts, still every 0.5 s, so a wake is as fast. A broken tunnel takes its router away within 2 minutes, as before. Existing sandboxes get this when Purgatorium starts: socat is recreated, so a running sandbox's web addresses are gone for a second or two. On Docker Engine below 25 (no `start_interval`) the check stays at every 2 s.
  - CPU and memory are sampled every 10 s instead of every 5 s.
- **A sandbox that does not answer in time** (a busy server) shows the apps it had last time, with ⚠ *Could not see its apps just now* on the Apps tab and in the list, instead of no apps. The API says so with `apps_stale: true`.

## [0.11.4] - 2026-10-23

Upgrading from 0.11.3: download the new `docker-compose.yml` (it passes `USER_VIEW_SWITCH` and `HOST_MOUNT_ROOTS` to Purgatorium), then `docker compose pull && docker compose up -d`. **Users lose the Simple | Advanced switch and stay in Simple** unless you set `USER_VIEW_SWITCH=true` (see Changed). New sandboxes run foxglove 0.8.0; existing ones keep their image, so in them use `frpc.subdomain` rather than `p9m.subdomain`.

### Added

- **Host folders in a sandbox:** the admin can mount host folders into an existing sandbox (**Resources** tab → **Host folders**, or `GET`/`POST`/`DELETE /sandboxes/:name/mounts`, over MCP `list_sandbox_mounts`, `add_sandbox_mount`, `remove_sandbox_mount`), read-write or read-only, at `/mnt/<name>` or a path of their choice; the apps in the sandbox's own Docker can bind them too. Only folders at or under the new `HOST_MOUNT_ROOTS` (a comma list, e.g. `/srv/shared`; empty: off). A host folder that does not exist is refused by Docker, not created empty. Adding or removing one recreates the sandbox container (a running one restarts). The owner sees the list, read-only. **A mount gives the sandbox's owner that host folder as root:** mount only what they may see, read-only what they need not change.

- **`p9m.subdomain` label:** the preferred name for `frpc.subdomain`, which gives an app in a sandbox the short address `<sandbox>-<subdomain>.<domain>` ([Isolation and TCP addresses](docs/networking.md#app-web-addresses)). `frpc.subdomain` keeps working; if a container has both, `p9m.subdomain` wins. The built-in templates and the docs use the new name. The sandbox's foxglove image must be 0.8.0 or newer for frpc to read `p9m.subdomain`: with an older image the app keeps its long address. A sandbox keeps the image it was created with, so only new sandboxes get 0.8.0; in older ones use `frpc.subdomain`.

### Changed

- **Users stay in the Simple view** unless `USER_VIEW_SWITCH=true`: without it the top bar has no **Simple | Advanced** switch for them, and `PUT /me/view` answers 403. A view a user chose before is kept, and comes back when the switch is turned on. The admin can always switch. `GET /me` says whether the account may switch, as `view_switch`.

## [0.11.3] - 2026-10-21

Upgrading from 0.11.2: `docker compose pull && docker compose up -d` (the `docker-compose.yml` is unchanged but for the version).

### Fixed

- **A sandbox with a non-public app never went to sleep** (since 0.9.0): the app access check sent Purgatorium's own Sablier probe to the sign-in page, so the sandbox got no session, its idle countdown never started (*not counting yet*), and the log said *could not open a Sablier session*. The probe's address now passes, unless an app uses it.

## [0.11.2] - 2026-10-21

Upgrading from 0.11.1: `docker compose pull && docker compose up -d` (the `docker-compose.yml` is unchanged but for the version).

### Changed

- **Dependencies:** dockerode 5 (without the `uuid` package), TypeScript 7 and vitest 5 for the type check and the tests. js-yaml stays on 4.x: version 5 reads YAML differently (no `<<` merge keys, `yes` is no longer true), which would change how compose files read.

### Fixed

- **The image's license label** (`org.opencontainers.image.licenses`) said Apache-2.0 since the switch to the AGPL-3.0.

## [0.11.1] - 2026-10-21

Upgrading from 0.11.0: `docker compose pull && docker compose up -d` (the `docker-compose.yml` is unchanged but for the version).

### Fixed

- **The install test** looked for the old 404 page's text, so CI failed since the new 404 page (nothing changes for a running server).

## [0.11.0] - 2026-10-21

Upgrading from 0.10: download the new `docker-compose.yml` (it passes `PUBLIC_URL` to `p9m-init`, for the 404 page's link to Purgatorium; without it the page guesses `p9m.<domain>`), then `docker compose pull && docker compose up -d`. A server that follows the 0.10 series (`P9M_VERSION=0.10`) moves with `P9M_VERSION=0.11`. **From this version Purgatorium is licensed under the AGPL-3.0** (see below); 0.10.3 and earlier stay Apache-2.0.

### Changed

- **License: AGPL-3.0** (`AGPL-3.0-only`) from this release, instead of Apache-2.0; versions up to 0.10.3 stay Apache-2.0. Free to use, also commercially; whoever changes Purgatorium and lets people use it over the network gives them the changed source too. Additional terms (section 7, in [NOTICE](NOTICE)): a work based on Purgatorium says *Based on Purgatorium (p9m)* in its About page and docs, is marked as changed, and does not take the names "Purgatorium" or "p9m". Contributions: licensed under the AGPL-3.0, with the right for the authors to release them under other licenses too (CONTRIBUTING).

### Added

- **About page** (`/about`, no sign-in; linked from the sign-in page, the top bar and the Hub): the license, the source code of the running version and the attribution, also with an own `UI_TITLE` and `UI_LOGO`.

### Fixed

- **The 404 page** (any address without a page) was a copied template that loaded its pictures from another site over plain http and sent **Go back home** there. Its own page now: nothing loaded from elsewhere, **Go back**, the site's start page and a link to Purgatorium (`PUBLIC_URL`, which the `docker-compose.yml` now passes to `p9m-init`; without it the page guesses `p9m.<domain>`).

## [0.10.3] - 2026-10-21

Upgrading from 0.10.2: `docker compose pull && docker compose up -d` (the `docker-compose.yml` is unchanged but for the version).

### Changed

- **The Claude Code tutorial** walks through connecting a project folder to a sandbox with `/p9m:init` step by step, with the approval page, what to do when a code runs out, and moving a folder to another sandbox.
- **Smaller image:** `better-sqlite3`, unused since the database went, is no longer installed.

### Fixed

- **Dependencies:** js-yaml 4.3.2, @grpc/grpc-js 1.14.6 (GHSA-f596-whhp-79r4), protobufjs 7.6.6 (GHSA-j3f2-48v5-ccww) and source-map-js 1.2.2 (CVE-2026-93749, development only). The GitHub Actions the workflows use are updated, still pinned to commits.

## [0.10.2] - 2026-10-21

Upgrading from 0.10.1: download the new `docker-compose.yml` (it passes `UI_TITLE`, `UI_LOGO` and `GITHUB_LINK` to Purgatorium), then `docker compose pull && docker compose up -d`. Claude Code plugin users: `/plugin marketplace update p9m`, then `/p9m:init` once in each project (Purgatorium shows the line under **Let your agent deploy…**); the plugin no longer asks for an address or a token.

### Changed

- **The Claude Code plugin keeps no address and no token** any more, and no longer brings the MCP server: each project's `.p9m` folder says which Purgatorium and which sandbox it belongs to, and the deploy skill works from `.p9m/p9m.env` with the REST API. **Let your agent deploy…** shows two install lines and the `/p9m:init` line, in place of **Create token** and the long `--config` command. Upgrading: `/plugin marketplace update p9m`, then `/p9m:init` once in each project. The server's own MCP endpoint stays.

### Added

- **Users on the admin's Overview**: every account that signs in, with when it was first and last seen, its last sign-in and how many, its sandboxes now and created, and its last API use; *no sandbox yet* marks who signed in but never created one. Kept in `data/user-stats.json` until the admin deletes a row (`GET /users`, `DELETE /users/:account`).
- **`/p9m:init <address> <sandbox>`** in the Claude Code plugin: ties a project to a sandbox. Claude Code prints a link, the sandbox's owner approves it in the browser, and the project's `.p9m` folder (a token for that sandbox only, named `Claude Code init <date>`, and its Docker keys) goes straight to disk, never through the chat.
- **`POST /device/code`, `POST /device/poll` and the `/activate` page**: the device approval behind it. Codes live 10 minutes and work once; the approved link is the single-use link of `project_dir_link`.
- **Own name and logo, no GitHub card**: `UI_TITLE` replaces *Purgatorium* at the top left, on the sign-in page and in the tab titles, `UI_LOGO` the logo (an `https://` address or an image file such as `/app/data/logo.png`), `none` hides either; `GITHUB_LINK=off` takes the GitHub card out of the topbar.
- **Filter in My sandboxes** too, not only in All sandboxes: free text (every word must match the name, status, template, runtime, an app's service or address, and the owner) and a status list (running, asleep, deep sleep).

## [0.10.1] - 2026-10-20

Upgrading from 0.10.0: `docker compose pull && docker compose up -d`.

### Fixed

- **Apps of the same name in different compose projects** (a `web` service in each) are told apart: the Apps tab shows them as `first / web`, `hello / web`; a name of its own stays as it is. `GET /sandboxes/:name` gives each app's compose `project`.

## [0.10.0] - 2026-10-20

Upgrading from 0.9: `docker compose pull && docker compose up -d` (the `docker-compose.yml` is unchanged but for the version). Claude Code plugin users: `/plugin marketplace update p9m`; the plugin no longer runs a helper on the user's machine.

### Changed

- **`GET /sandboxes/:name` (`get_sandbox`) no longer gives the Docker client certificates and private key** unless asked for with `?include_keys=true` (`include_keys: true` over MCP). A key in an answer goes into an agent's context and transcript, and an agent copying it by hand garbled it: a user's deploy failed with *tls: failed to parse private key*. A script that reads `ca_cert`, `client_cert` or `client_key` adds the parameter.

### Added

- **`project_dir_link`** (`POST /sandboxes/:name/project-link`): a link that works once, for 5 minutes, to the project's `.p9m` folder as a tar (`.gitignore`, `p9m.env`, the Docker keys, checked against each other first). The agent unpacks it with `curl -sf "<link>" | tar -x -C <project>`, so a key never passes through the model; a used or expired link answers 410. A token limited to one sandbox may ask for it. The Claude Code plugin's deploy skill uses it, creates the docker context again (it keeps copies of the files), checks Docker with `compose ls`, gets a new link after new keys or any TLS error, and waits for a new app to show in `apps`.
- `GET /me` (`who_am_i`) gives Purgatorium's own address, `url`.

## [0.9.1] - 2026-10-19

Upgrading from 0.9.0: download the new `docker-compose.yml` (it passes the new sleep limits to Purgatorium), then `docker compose pull && docker compose up -d`.

### Added

- **Sleep limits** for users' sandboxes: `SANDBOX_MAX_IDLE_TIMEOUT` and `SANDBOX_MAX_DEEP_SLEEP_AFTER` (e.g. `2h`, `1d`; unset: no limit, as before). A longer value, or never, is refused with *at most 2h on this server*; a template's longer default is cut to the limit; the admin is not limited. Together with `SANDBOX_MAX_CPUS` / `SANDBOX_MAX_MEMORY` this keeps a shared server (a workshop) from being held by sandboxes that never sleep.

### Fixed

- The **Sleep settings** window sent both times even when only one was changed, and the **New sandbox** window always sent its prefilled times: now only what was changed, so a limit on one never stops a change of the other.

## [0.9.0] - 2026-10-19

Upgrading from 0.8: download the new `docker-compose.yml` (Traefik now also reads Purgatorium's HTTP provider for the app access middlewares, on Purgatorium's internal port 3001), then `docker compose pull && docker compose up -d`. On its first start Purgatorium recreates every sandbox's socat container once (a running sandbox's apps are unreachable for a few seconds). Nothing changes for apps until you use `p9m.access` or set `APPS_ACCESS_DEFAULT`.

### Added

- **App access** ([docs](https://csakaszamok.github.io/p9m/latest/app-access/)): who opens each web app of a sandbox, with a `p9m.access` label: `public` (anyone, as before), `domain` (anyone who can sign in to this Purgatorium) or `owner` (the sandbox's owner); the admin opens all. `APPS_ACCESS_DEFAULT` (default `public`) for apps without the label; an invalid value means `owner`. The first visit makes a short sign-in hop to Purgatorium and back; the app gets `X-P9m-User` (who is viewing), never Purgatorium's sign-in. An asleep app wakes only for someone who may open it. Owner-only apps are not published on the Hub; Hub-only viewers see public apps. HTTP only: TCP addresses are not covered. Upgrading recreates each sandbox's socat container once (its apps are unreachable for a few seconds), and Traefik reads Purgatorium's new HTTP provider (`docker-compose.yml`).

## [0.8.0] - 2026-10-19

Upgrading from 0.7: download the new `docker-compose.yml` (and see `env.example` for the new, optional Hub settings), then `docker compose pull && docker compose up -d`. The Hub stays off unless `HUB_ENABLED=true`; with single sign-on it also needs `https://hub.<HOST_DOMAIN>/auth/callback` at the provider.

### Added

- *Sleep after no traffic* (`idle_timeout`) takes days too, as the deep sleep time does: `1d` is kept as `24h` (Sablier's durations have no days).
- **Tutorials** in the docs ([Tutorials](https://csakaszamok.github.io/p9m/latest/tutorials/)), for people who just want their app online: with Claude Code and the p9m plugin, with any agent and the zip, and sharing an app on the Hub. The plugin's deploy skill also knows the Hub's labels.
- **The `.p9m` folder**: an export for coding agents (and the Claude Code plugin's deploy skill) puts a project's sandbox access in a `.p9m` folder in the project's root: `p9m.env`, the Docker keys, a README, and a `.gitignore` of `*`, so git leaves it out without changing the project's own `.gitignore`. The zip used to hold a `p9m-<sandbox>/` folder; agents still read that. In the Simple view, **Let your agent deploy…** offers the Claude Code plugin (**Create token** makes a token for the sandbox and a two-line command with it to paste into a terminal: `claude plugin marketplace add …`, `claude plugin install … --config …`) or the zip for other agents, which the agent unpacks itself.
- **Claude Code plugin** ([docs](https://csakaszamok.github.io/p9m/latest/claude-plugin/)): `/plugin marketplace add csakaszamok/p9m`, `/plugin install p9m@p9m`. It asks for your Purgatorium's address and a token (kept in the system's secure storage), connects its MCP server, and adds a deploy skill (`/p9m:deploy`): *put my app online* picks or creates a sandbox, wakes it, deploys with Docker, checks the app answers and gives its address. Also in the Claude desktop app's Code tab; Claude chat and Cowork get only the skill.
- **Simple and Advanced views** ([docs](https://csakaszamok.github.io/p9m/latest/web-ui/#simple-and-advanced)): a switch in the top bar, remembered per account. Simple, the default for users, shows only what someone who wants an app online needs: the apps' web addresses, **Let your agent deploy…**, Wake/Sleep, when it last ran and the sleep times. Advanced, the default for the admin, is the UI as it was. **Let your agent deploy…** (on the Apps tab in both, and on Access in Advanced; it replaces *Export for coding agents…* and *Copy as .env*) is the same window in both views: the Claude Code plugin or a zip for other agents; Advanced adds its **Options** (token name and expiry, a zip without the Docker keys, **Copy as .env**), Simple uses a token for 90 days. Simple only hides; permissions, the API and MCP are the same. `PUT /me/view`, and `view` in `GET /me`.
- **When a sandbox last ran**: a sandbox that is asleep or in deep sleep says so on its panel's Details tab (*Last ran: 3 weeks ago*) and its apps on the Hub (*asleep · ran 3 weeks ago*); `GET /sandboxes/:name` gives `last_running_at`. Asleep, it is when its container stopped; Purgatorium now keeps that time when it takes a sandbox into deep sleep. A sandbox already in deep sleep before this upgrade gets an estimate (`~`, `last_running_estimated`).
- **The Hub** ([docs](https://csakaszamok.github.io/p9m/latest/hub/)): the apps builders publish with a `p9m.publish: "true"` label (or `"1"`), at their own address `hub.<HOST_DOMAIN>`, for colleagues who only use them: search, *Popular* and *New*, whether an app runs or sleeps, **Open** (an asleep app wakes). Viewers sign in with the same single sign-on but only to the Hub (`HUB_ALLOWED_DOMAINS`, `HUB_ALLOWED_EMAILS`); everyone signed in can vote once per app, their own too. A card shows the app's image: `p9m.image` (a path inside the app) or its page's og:image, fetched in the background without waking anything; else the title's letter. An RSS and a JSON feed with a secret key (*Overview → Create feed link*). Off unless `HUB_ENABLED=true`; with single sign-on, add `https://hub.<HOST_DOMAIN>/auth/callback` at the provider. A published app has an *On the Hub* marker on the *Apps* tab.

### Changed

- The sandbox panel's **Settings** tab is called **Details**, and it says when an asleep sandbox goes into deep sleep and when it last ran; the panel's header keeps only what matters now (*Sleeps in …*, *Asleep*, *In deep sleep*).
- Single sign-on asks the provider for `profile` too (`openid email profile`): the Hub shows owners by name. An account that may use only the Hub is sent there by Purgatorium's sign-in.

### Fixed

- The README in an export for coding agents said that connecting with Docker wakes the sandbox; it does not: wake it first.

## [0.7.3] - 2026-10-19

Upgrading from 0.7.2: download the new `docker-compose.yml`, then `docker compose pull && docker compose up -d`.

### Fixed

- Two sandboxes created with the same name at the same moment (two users typing the same name) both went ahead and worked on one sandbox, the second user getting the first one's. Now one is created and the other is refused: *Sandbox already exists*.
- After clicking another sandbox in the list, its panel kept showing the previous sandbox's details until the new ones arrived, for seconds on a slow or busy server. It now shows the clicked sandbox's name and status at once, its details loading.

## [0.7.2] - 2026-10-19

Upgrading from 0.7.1: download the new `docker-compose.yml`, then `docker compose pull && docker compose up -d`.

### Fixed

- **Export for coding agents** always showed *Enable Docker access and export* beside *Download*, also for sandboxes whose Docker access was ready: a button's style overrode `hidden`. Pressing it made new Docker keys (earlier exports stopped working) and restarted the sandbox, its apps unreachable for a few seconds. Hidden buttons now stay hidden everywhere in the UI.
- A sandbox recreated while asleep (by an upgrade's migration) and not started since never went into deep sleep and showed no *Deep sleep in*: its container has no stop time. Deep sleep now counts from when it was recreated, so it never comes earlier than it should; such sandboxes that have waited longer than `deep_sleep_after` go into deep sleep at the first check after the upgrade (their data stays).
- A sandbox whose idle time had just run out showed *not counting yet* for a few minutes while still running: Sablier drops an expired session at once but stops the containers a few minutes later. It now shows *going to sleep…* (`going_to_sleep` in the API).
- The log line of a sandbox taken into deep sleep (`[deep-sleep] … asleep since …`) showed Docker's empty stop time (`0001-01-01…`) for a sandbox recreated and never started; it now shows since when it has been asleep.

## [0.7.1] - 2026-10-17

Upgrading from 0.7.0: download the new `docker-compose.yml`, then `docker compose pull && docker compose up -d`.

### Added

- Purgatorium is in the official MCP Registry (`server.json`): a client that reads the registry asks for your server's domain and a token.
- `scripts/mcp-stdio.mjs`: the MCP server over stdio, for clients that only start a local process. Node.js 18+, no packages; it passes each message to `/mcp` with `P9M_TOKEN` ([MCP](https://csakaszamok.github.io/p9m/latest/mcp/)).

### Changed

- The OpenAPI document (`/swagger.json`) gives Purgatorium's own version instead of `1.0.0`, and the API page says how to generate a client from it ([OpenAPI and clients](https://csakaszamok.github.io/p9m/latest/api/#openapi-and-clients)).

## [0.7.0] - 2026-10-16

Upgrading from 0.6: download the new `docker-compose.yml` (it names this version), then `docker compose pull && docker compose up -d`; nothing is migrated. Existing sandboxes keep running on foxglove 0.6.0; new ones get 0.7.0 (see *Changed*). A request body may now be at most `FILES_MAX_UPLOAD` (100m): raise it if you send larger ones to the API.

### Added

- **Files** tab: browse a sandbox's files, upload them (pick or drop, several at once), download a file or a whole folder (.tar), make folders and delete. It shows `/root`, `/home`, `/srv` and `/opt`, the folders that are kept over a deep sleep, and, under **Volumes**, the volumes of the apps in the sandbox's own Docker (with the containers that use them, and a warning while one of them runs), and works while the sandbox runs (asleep, it offers to wake it). The same in the API (`/sandboxes/:name/files`, `/sandboxes/:name/volumes`, also for a token limited to the sandbox) and as MCP tools, so an agent can read and write files too. `FILES_MAX_UPLOAD` (100m) is the largest file; it is also the cap on any request body now, which used to be read whole into memory without a limit.
- **A guaranteed quota and a maximum while there is room:** `SANDBOX_QUOTA` (3) is now guaranteed to every user, and `SANDBOX_QUOTA_MAX` (e.g. `10`) lets them run more while the server has room. Above the guarantee a new sandbox, or one woken, must leave room for every other owner to reach their guarantee (their running sandboxes hold their places already) and for one newcomer; otherwise it is refused with why (409, the wake page says so too), and **Wake** offers to put one to sleep. Nobody is ever put to sleep to make room. Unset, nothing changes. The Overview shows *2 more guaranteed · up to 10 while the server has room*, the owner table *4 / 3 (+7)*.
- The top bar shows the server's sandbox places on every page, to everyone signed in: e.g. *142 / 200 places*, the free ones on hover, orange from 90% and red when the server is full. `GET /me` (and the MCP tool `who_am_i`) gives them as `server_places`.

### Changed

- A `NOTICE` file: who ships Purgatorium or a product built on it keeps it (Apache-2.0, section 4), so its users see it is based on Purgatorium. It is in the image with the licence (`/app/p9m/`). The licence stays Apache-2.0.
- New sandboxes run foxglove 0.7.0, now from the project's own GitHub organisation on `ghcr.io` (was `csakaszamok/foxglove` on Docker Hub): a port published on `127.0.0.1` (or `::1`) gets no tunnel any more, so it really is private to the sandbox, as the documentation already said (before, frpc still registered it). Existing sandboxes keep their image. The base image is rododentron 0.3.1 from the same place, the same as `csakaszamok/rododentron:0.3.1`.

## [0.6.4] - 2026-10-15

Upgrading from 0.6.3: download the new `docker-compose.yml` (see [Upgrading](https://csakaszamok.github.io/p9m/latest/upgrading/)), because the image has moved; then `docker compose pull && docker compose up -d`. Images up to 0.6.3 stay where they were.

### Changed

- The project has moved to a GitHub organisation of its own, and with it the documentation and the image. Links to the old repository redirect; the old documentation address does not.

## [0.6.3] - 2026-10-11

Upgrading from 0.6.2: as usual (`docker compose pull && docker compose up -d`). The server's places now count only running sandboxes: with `SANDBOX_MAX_TOTAL` set, more sandboxes may be asleep at once than before, and each keeps a Docker network until its deep sleep, so the host's Docker address pools must have room for them (`check-host.sh` says how many).

### Fixed

- The server's sandbox places (`SANDBOX_MAX_TOTAL`) counted asleep sandboxes too: with one running and 18 asleep the top bar and the Overview said *19 / 200 places*. Only running sandboxes take a place now, the admin's included, so letting a sandbox sleep frees it for everyone: the top bar, the sign-in page, the Overview's card and bar, and the server-full check of a create or a wake (from sleep too now, since it takes a place).
- Waking a sandbox at an app's address opened a 404 page while that app was still starting (Redmine takes about a minute): the sandbox's router comes up with its first tunnel, and frps answers 404 for an app whose port does not answer yet. The waiting page now asks Purgatorium whether the app at its address answers (`GET /wake/ready?host=…`, probed on the sandbox container, which neither wakes nor keeps it awake) and keeps waiting, saying *starting redmine…*, for up to 5 minutes.

## [0.6.2] - 2026-10-10

Upgrading from 0.6.1: as usual (`docker compose pull && docker compose up -d`).

### Fixed

- The bar under the admin's Overview cards was scaled to the sandboxes there are, not to the server's places: with one running and one asleep of 200 places it was half full. It now shows the awake sandboxes against `SANDBOX_MAX_TOTAL` (deep sleep holds no place), and its legend says how many places are free.
- A user's Overview bar was full with two sandboxes running of two, though a third could run: it is now scaled to their running limit while they have fewer sandboxes than that.

## [0.6.1] - 2026-10-10

Upgrading from 0.6.0: as usual, with the new `docker-compose.yml` (it tells Traefik to apply new routes after 0.5 s); then `docker compose pull && docker compose up -d`. Sandboxes created before keep their socat health check as it was.

### Changed

- **New sandbox**: the compose is in a section that starts closed, so the dialog fits without scrolling when the template's stack is used as it is. It opens by itself for the `empty` template, for a compose of your own kept from a failed create, and when the create fails on the compose.
- **Creating a sandbox is faster: about 7.5 s instead of 9.3 s** until its app answers at its address (measured on a development machine). The inner stack tries again every 0.5 s instead of 3 s while the sandbox's own dockerd starts; Traefik applies new routes after 0.5 s instead of its default 2 s (`--providers.providersThrottleDuration=500ms` in `docker-compose.yml`); socat's health check runs every 0.5 s while it starts (`start_interval`, Docker Engine 25 or newer; left out on an older engine). Each create logs where its time went, e.g. `[create] p9m-shop ready in 7.5 s: … inner stack 3.1 s (3 tries), tunnel 0.5 s, router 2.1 s`.

### Fixed

- A user's create or wake counted the server's sandboxes for the quota with the full list, which asks every running sandbox's own Docker for its apps: about 2 s per create here, more on a server with many sandboxes. Counting now reads only states and owners.
- The server's sandbox places (`SANDBOX_MAX_TOTAL`) did not count the admin's sandboxes, although each holds a Docker network like any other: with one of the admin's running, the sign-in page said "0 taken · 200 free". They count now (the sign-in page, the Overview's "Sandbox places used", the server-full check); the admin is still never refused. A user was also told the server was full while some of the places counted were sandboxes in deep sleep, which hold none.
- A request to a sandbox's address while it was being created (an agent polling it, a browser tab opened early) read as a sandbox in deep sleep and started a second compose up next to the create's. It now gets the waiting page until the create is done; TLS TCP addresses wait too.
- A new sandbox's app links work when the create answers: it now waits for the sandbox's router (up to ~10 s) instead of answering as soon as the tunnel was up, so opening an app at once no longer lands on the waiting page. The panel shows the new sandbox's details before reloading the whole list, which takes seconds on a server with many sandboxes; the waiting page of a sandbox woken from sleep reloads every second instead of every 3 s.
- The waiting page of a sandbox woken from sleep said "rebuilding after a long sleep" from its first reload on, as if it had been in deep sleep. It now keeps saying "waking up"; only a deep-sleeping sandbox is rebuilt.

## [0.6.0] - 2026-10-10

Upgrading from 0.5: as usual (`docker compose pull && docker compose up -d`). At its first start Purgatorium gives every sandbox's frps API a password, which recreates their frps and socat containers: running sandboxes' web addresses are gone for a few seconds. If you sign in with Google (or any provider anyone can get an account at), set `OIDC_ALLOWED_DOMAINS` or `OIDC_ALLOWED_EMAILS`: until you do, anyone can sign in, as before.

### Added

- While a sandbox is not running, `docker_access` in `GET /sandboxes/:name` (and the MCP tool `get_sandbox`, and the **Access** tab) carries a `hint`: a Docker connection does not wake it, so start it first. The `docker` command line only gets EOF then, which said nothing to an agent.
- **Who may sign in:** `OIDC_ALLOWED_DOMAINS` (e.g. `example.com,partner.org`, the exact domain) and `OIDC_ALLOWED_EMAILS` (single addresses). Until now anyone with an account at the OIDC provider could sign in and create sandboxes, with Google any Google account; an account not on the list is now told so on the sign-in page. It is checked on every request too: someone taken off the list (after a restart) is signed out and their tokens stop working at once. The admin is never limited. Without either setting nothing changes, and Purgatorium says in its log at startup that anyone can sign in.
- The sign-in page shows the sandbox places on the server above the sign-in buttons: taken and free of `SANDBOX_MAX_TOTAL`, with a bar that turns orange from 90% and red when the server is full. The page is public: `LOGIN_CAPACITY=off` hides it. The count is kept for 30 seconds, so reloading the page does not list the sandboxes each time.

### Changed

- **A sandbox's frps API (`:7500`) has a password.** It lists the sandbox's proxies, and other sandboxes reach it over `traefik-net` through socat: without the password they now get 401. Each sandbox gets its own, in its `frps.toml`; Purgatorium uses it to list the apps, socat's health check gets it in `FRPS_API_AUTH`. Existing sandboxes get one when Purgatorium starts (their frps and socat containers are recreated: a running sandbox's web addresses are gone for a few seconds); one whose socat health check is not the runtime's (an edited runtime) keeps its API open and says so in the log.

### Fixed

- `p9m-init` emptied the volumes that Sablier, nginx and the registry read before filling them again, on every `docker compose up`: for a moment the error pages were nginx's own, and a run that failed (a release without one of its files) left them empty. It now checks every file first, puts each one in place under a temporary name, and only then removes what the release no longer has.

## [0.5.2] - 2026-10-09

### Fixed

- Every sandbox's socat relay ran with `-v`, which wrote every request and answer to its apps (passwords, tokens, cookies included) into the socat container's Docker log. It no longer does; existing sandboxes are switched over when Purgatorium starts, and their socat container is recreated, which also drops the old log.
- `setup.sh` created `.env`, which holds the secrets, readable by every user of the machine. It is now readable by its owner only (`chmod 600`), also when it already existed.

## [0.5.1] - 2026-10-09

### Added

- `setup.sh <domain>` (piped: `| bash -s -- dev.example.com`) sets `HOST_DOMAIN` and `PUBLIC_URL` (`https://p9m.<domain>` if `certs/` holds a certificate, else `http://`; a `PUBLIC_URL` of your own is kept). Without a domain it warns that `lvh.me` only works on the machine itself: a new install used to answer 404 on its real address until `HOST_DOMAIN` was added to `.env` by hand, which no step mentioned. `env.example` has a `HOST_DOMAIN` line now.

### Changed

- **A Docker connection (`<raw>-docker.<domain>:443`) no longer wakes a sleeping sandbox.** Docker Desktop reconnects to every context at once, so it would wake the sandbox each time it fell asleep. Wake it first (**Wake**, `POST /sandboxes/:name/start`, the MCP tool `wake_sandbox`, or open one of its apps); until then `docker` cannot connect. TLS TCP addresses and SSH still wake it.

### Fixed

- A sandbox added as a Docker context in Docker Desktop never went to sleep: its Builds view keeps the connection to the sandbox's Docker open, and Purgatorium renewed the sleep timer once a minute for as long as a Docker connection was open. It now renews it only while bytes go through the connection (a build, `docker logs -f`, a pull).

## [0.5.0] - 2026-10-09

Upgrading from 0.4: check that Docker Compose is 2.17 or newer **before** `git pull` (`docker compose version`), and read **Changed** first if you edited templates or runtimes in your checkout. Run `docker compose up -d --remove-orphans` right after the pull.

### Changed

- **Installed without a git clone**: `docker-compose.yml`, `setup.sh`, `check-host.sh` and `env.example` are files of each GitHub release (`releases/latest/download/…`), and the image carries everything else. A new one-shot service, `p9m-init`, copies the image's Sablier themes, error pages, registry config and `dynamic/errors.yml` into place on every `docker compose up`, so they always match the running version. Purgatorium reads templates and runtimes from its image: **templates or runtimes edited in a checkout no longer apply**. See [Upgrading](https://csakaszamok.github.io/p9m/latest/upgrading/).
- `setup.sh` prepares the current directory (it no longer needs to sit in a checkout) and creates `data/`, `opt/`, `certs/`, `dynamic/`.
- Docker Compose 2.17 or newer is required; `check-host.sh` fails below it.
- Traefik waits for `p9m-init` and restarts when a new release recreates it; the upgrade from 0.4 recreates it once (the pull recreates `dynamic/`, which is now kept in git with a `.gitkeep`).
- A release checks that its `docker-compose.yml` runs the image of its own tag.
- Development: `docker-compose.dev.yml` now also builds the image and mounts the templates, runtimes and assets of the checkout.

### Fixed

- `setup.sh` stopped without a word on a machine whose `hostname` has no `-I` (macOS, busybox); it now falls back to `HOST_ADDRESS=localhost`.

## [0.4.2] - 2026-10-09

### Fixed

- A sandbox started without Purgatorium opening its Sablier session (e.g. Purgatorium restarted or upgraded just as it woke one) never went to sleep and showed "no traffic yet" until someone opened one of its apps. Purgatorium now checks every minute: a sandbox running without a session on two checks in a row gets one, and sleeps after its `idle_timeout`. The list and the panel say "not counting yet" / "The idle countdown has not started yet" instead of suggesting there was no traffic.
- A single missed keep-alive of a Docker API connection (`*-docker`) no longer logs "could not open a Sablier session".

## [0.4.1] - 2026-10-09

### Changed

- Documentation: the `sysbox` runtime is used in production; on a shared server the recommended setting is sysbox on the host and `ALLOWED_RUNTIMES=sysbox` ([Security](https://csakaszamok.github.io/p9m/latest/security/)). The README no longer says that the default runtime is the privileged `dind`: with `DEFAULT_RUNTIME=auto` it is `sysbox` wherever sysbox is installed.

### Fixed

- The sandbox list (`GET /sandboxes`, and the MCP tool `list_sandboxes`) gave a sleeping or deep-sleeping sandbox no app addresses, while its details did. It now gives the same: the apps it had when it last ran.

## [0.4.0] - 2026-10-09

Upgrading from 0.3: `git pull` (or a checkout of `release/0.4`), then `docker compose pull && docker compose up -d`. The new settings are optional. Read **Changed** first if a client of yours creates sandboxes and uses their Portainer.

### Added

- `ALLOWED_RUNTIMES`: the runtimes new sandboxes may use (comma list, empty = all), e.g. `sysbox` so nobody creates a privileged `dind` sandbox on a shared server. The others are left out of `GET /runtimes` and the create form; asking for one is a 400. Existing sandboxes are not affected.
- The topbar links to the GitHub repo and shows Purgatorium's version and its star and fork counts. The server fetches the counts at most once an hour, so users' browsers never contact GitHub; `GITHUB_STATS=off` turns the fetching off.
- **MCP server** at `/mcp` (Streamable HTTP): every API endpoint is a tool (`list_sandboxes`, `create_sandbox`, `wake_sandbox`, `sleep_sandbox`, …), run with the caller's token, so it can do what that token can do on the REST API; a token limited to one sandbox is offered only the tools it may call. Only tokens are accepted, not a browser session. Built on the base image `csakaszamok/rododentron:0.3.1`.
- **Documentation site** (MkDocs Material, GitHub Pages): the README's sections are now pages in `docs/`, one version per release series, with search and `llms.txt` / `llms-full.txt` for agents. The README is a short introduction.

### Changed

- **The `starter` template no longer has Portainer**, only the hello app: an agent deploys with the `docker` command line (the sandbox's own Docker daemon, with the client certificates `GET /sandboxes/:name` gives), SSH or MCP, and a sandbox no longer exposes a Portainer admin login on the internet unless asked for. The new **`portainer`** template is the former starter. A client that creates sandboxes without a template and reads `extras.portainer_url` / `portainer_password` must now ask for `"template": "portainer"`. Existing sandboxes keep their Portainer.
- **Creating a sandbox is faster** (about 10 s instead of 15 on a dev machine): Purgatorium waits until the tunnel serves every app the inner compose publishes, instead of polling every 3 s until two answers match.
- The agent guide puts the `docker` command line first; Portainer is a section for sandboxes that have it. `P9M_AGENT_GUIDE` in `p9m.env` points to its Markdown on the documentation site.
- Release images: `latest` is the highest version only, so a fix for an older series does not move it back; every release is also tagged `x.y` (e.g. `0.4`), the newest of its series.

### Fixed

- A sleeping sandbox's TCP addresses (Postgres, Redis, SSH… on port 443) were missing from its panel and from `GET /sandboxes/:name`, although a connection wakes it. They are now the ones it had when it last ran (kept in `tcp.json` in its directory, like the apps in `apps.json`).

## [0.3.1] - 2026-10-08

### Fixed

- A sleeping sandbox's **Apps** tab showed only the apps of its template's stack (e.g. Portainer and http-echo), not those deployed later through Portainer or SSH. It now shows the apps the sandbox had when it last ran (kept in `apps.json` in its directory); a sandbox not seen running since this version still shows its template's.

## [0.3.0] - 2026-10-07

The first release from the public repository. The images of 0.1.0 and 0.2.0 are no longer published: use 0.3.0 or later.

### Added

- `check-host.sh [domain]`: checks a machine before the first install — Linux and kernel, Docker and Compose, whether sysbox is there and works, how many sandbox networks the address pools allow, free ports 80/443/8081, disk, access to Docker Hub and ghcr.io, and with a domain its DNS records (the wildcard too) and the certificate in `certs/`. Changes nothing.

### Fixed

- **A sandbox's own files survive a deep sleep:** `/opt`, `/root`, `/home` and `/srv` of the sandbox container live in named volumes (`sandbox_opt`, …), like its inner Docker. Before, a deep sleep or a removed container lost what was written there. Existing sandboxes are moved over at startup: their current files are copied into the volumes (a running one restarts once).
- A sandbox put to sleep right after a wake no longer wakes again by itself (Purgatorium's own session probe reached `/wake`).
- Disk use counts all of a sandbox's volumes.

### Changed

- **Sandbox files per owner:** `opt/sandboxes/<owner>/<name>/` instead of `opt/users/<name>/`, archives under `opt/archive/<owner>/` (the manifest names the owner). Existing sandboxes and archives are moved at startup; a running sandbox restarts once, asleep ones stay asleep, a failed move is retried at the next start. The `./opt/users` mount stays in `docker-compose.yml` for the move and goes in a later version. `HOST_SANDBOXES_DIR` replaces `HOST_USERS_DIR` (still read: its sibling `sandboxes` is used). Runtime files can use `${sandbox_dir}`; `${host_users_dir}/${name}` still names the sandbox's directory.
- `DEFAULT_RUNTIME` defaults to `auto`: new sandboxes use `sysbox` (no privileged container) where the host has sysbox installed, `dind` otherwise (with a warning at startup). Asking for `sysbox` on a host without it is a 400 that says so.
- Exact image versions instead of moving tags, so an updater such as Watchtower does not swap them on its own: `registry:2.8.3`, `traefik:v3.6.25`, `nginx:1.31.6-alpine`, and `alpine/socat:1.8.1.3` for new sandboxes (the same images the old tags point to today). Existing sandboxes keep `alpine/socat:latest`.

## 0.2.0 - 2026-10-06

### Changed (breaking)

- `SANDBOX_QUOTA` now counts **running** sandboxes per user (asleep and deep-sleeping ones are free); at the limit a create or a wake is refused. `SANDBOX_MAX_TOTAL` now defaults to `200` (users' running and asleep sandboxes on the server); set `0` for no server limit. A sleeping sandbox no longer has a Traefik router: every wake goes through Purgatorium, so while it is down nothing wakes (running sandboxes keep serving).
- The registry's default domain is now `lvh.me`, like everything else (it was `my.local`, which made `registry.lvh.me` answer 404 when `HOST_DOMAIN` was not set): set `HOST_DOMAIN` if you relied on `registry.my.local`.
- A port an inner container publishes on `127.0.0.1` (or any one address) now gets no link, as it gets no TCP address: it is private to the sandbox. The starter and tcp-demo stacks publish on all interfaces now (they also get TCP addresses and other sandboxes can reach them). Existing sandboxes whose stack publishes on `127.0.0.1` (the old starter: Portainer, `http-echo`) lose those links until the compose file says `"9000:9000"` / `"5678:5678"` (Starter stack…); with the current foxglove image such an address still works for whoever knows it.
- A sandbox is now a **runtime** plus a **template**, picked separately: `runtimes/dind.yaml`, `runtimes/sysbox.yaml` (how it runs) and `templates/<name>/compose.yaml` with an optional `template.yaml` (what runs inside: `starter`, `tcp-demo`). `POST /sandboxes` takes `runtime` and `template`; the old names `dind-standard` and `sysbox-sandbox` now answer 400 `Unknown template` (use `runtime: "dind"` / `"sysbox"` with `template: "starter"`).
- New `DEFAULT_RUNTIME` (default `dind`); `DEFAULT_TEMPLATE` now defaults to `starter`. An `.env` still saying `DEFAULT_TEMPLATE=dind-standard` makes creates without a template fail with 400 `Unknown template`.
- `GET /templates` returns `name`, `description`, `default` (no more `runtime`, `port_ranges`); new `GET /runtimes` in the same shape. Sandboxes carry a `runtime` field (`""` for ones created before).
- With `create_inner_stack: false` the template's `before_script` no longer runs, so such a sandbox has no starter extras (Portainer password and URL).
- Existing sandboxes keep working from their own files; they show their old template name and no runtime.

### Fixed

- **Internal Server Error right after a wake:** Traefik reaches a sandbox's tunnel by name (`http://<name>-socat:8080`), not by the container's address, which it learned ~1.5 s after Sablier let the first request through. Existing sandboxes are switched over when Purgatorium starts.

### Added

- **The quota counts running sandboxes:** `SANDBOX_QUOTA` (default 3) sandboxes run at once per user; asleep and deep-sleeping ones are not counted, so letting one sleep frees its place. At the limit a create or wake is refused (the address says *Running limit reached*) and **Wake** lets the owner choose one to put to sleep. Running sandboxes' web addresses no longer go through Purgatorium: they keep working while it is down (TLS TCP addresses and Docker access still need it).
- **Overview page:** cards for running of how many allowed, asleep, deep sleep, archived (and a disk warning); for the admin also host CPU and memory, disk use and a table per owner, each linking to the filtered list. API: `GET /sandboxes/summary`.
- **`SANDBOX_MAX_TOTAL`** (default 200): the users' running and asleep sandboxes on the whole server, each with a Docker network (the admin is not limited and not counted).
- **Disk use per sandbox:** measured every 15 minutes while running, shown in the Resources tab against `SANDBOX_DISK` (20 GB; the admin can set it per sandbox); above it the panel and the list show ⚠. A warning only.
- **Copy as .env** and the export carry a Portainer API token (`P9M_PORTAINER_URL`, `P9M_PORTAINER_TOKEN`) instead of needing the Portainer admin password; without a public Portainer they say why it is missing.
- The token list shows each token's start and end (`p9m_aB3x…9fQz`) to tell them apart; tokens made before this show —.
- **Copy as .env** and **Export for coding agents…** at the top of the Access tab for every sandbox: before Docker access is enabled, export without the Docker keys or enable it in the same step.
- Coding agents: **Export for coding agents…** (a zip with a scoped token, Docker client keys and a README), the sandbox's Docker API at `<raw>-docker.<domain>:443` (TLS passed through, Enable / Rotate Docker keys), registry login with Purgatorium tokens, anonymous pull of images that passed a secret scan, a **Registry** tab.
- The details panel has a header (status, main buttons, sleep countdown with Reset) and four tabs — **Apps** (a table: link, whether it answers, TCP address with copy, Connect…), **Access** (SSH, Portainer, token), **Resources**, **Settings** (with a danger zone: Deep sleep now, Archive…); the open tab is remembered. `GET /sandboxes/:name` `apps[]` carry `service`.
- **Reset** next to *Sleeps in*: starts a running sandbox's sleep countdown over (`POST /sandboxes/:name/keep-awake`, a token for that sandbox too).
- The panel marks a link whose app does not answer (⚠, with a tip); `GET /sandboxes/:name` has `apps[].answers`.
- **Download p9m.env** for a new access token: `P9M_URL`, `P9M_TOKEN`, `P9M_SANDBOX`, `P9M_AGENT_GUIDE` for a coding agent (made in the browser; the server keeps no copy).
- **Logs** in a sandbox's panel: the sandbox's app logs (every inner container, last 100 lines, then live) on their own page; `GET /sandboxes/:name/logs/stream` (Server-Sent Events, token too). Never wakes the sandbox.
- CPU and memory limits per sandbox (`SANDBOX_CPUS`, `SANDBOX_MEMORY`; users up to `SANDBOX_MAX_*`, the admin up to the host), changed live (**Resources…**, `PATCH` `cpus`/`memory`); current usage in the panel and the list. Older sandboxes get the default at startup.
- **Terminal** in a sandbox's panel: a root shell in the browser (nothing to install, no key); it wakes the sandbox and keeps it awake while open. Every SSH sandbox also gets a generated key (**Download key**, `GET /sandboxes/:name/ssh-key`).
- SSH into every new sandbox: root, keys only, at `<name>-shell-tcp.<domain>:443`; keys under **SSH keys** (`/ssh-keys`) and per sandbox (`ssh_keys`). Needs foxglove 0.6.0.
- New sandbox shows the chosen template's compose file and lets you edit it, or paste your own (`empty` template). API: `GET /templates/:name`, and `compose` on `POST /sandboxes`.
- The `tcp-demo` template: Postgres with sample data, Redis and SSH on TLS TCP addresses, pgweb in the browser, one generated password (in the panel and in **Connect…**, which shows the recipe for the service behind each address).

- TLS TCP addresses: every port an inner container publishes on all interfaces is reachable as `<http-name>-tcp.<domain>:443` (TLS only; Postgres with `sslmode=require`), waking the sandbox on connect.
- The details panel speaks the lifecycle: **Sleep**, **Deep sleep**, **Wake** and **Archive…** instead of Stop / Start / Delete, with visible progress while an action runs (archiving can take minutes). New `POST /sandboxes/:name/deep-sleep`.
- **Starter stack…** in the details panel shows the compose file of the starter stack Purgatorium deployed into the sandbox, with secrets (password hashes, *token/password/secret/key* values) masked. New `GET /sandboxes/:name/compose`.
- The log says which address and client woke a deep-sleeping sandbox.
- An ember look: status dots that flicker (running), breathe (asleep) or turn to ash (deep sleep); a logo; drifting embers on the sign-in and waiting pages. The waiting pages update in place instead of reloading every few seconds. Still with reduced motion.
- Access tokens limited to one sandbox: they see and act on only that sandbox and cannot create or delete sandboxes or manage tokens.

### Fixed

- Archiving a sandbox in deep sleep now records its template and creation time in `manifest.json` (they were empty: there were no containers to read them from).
- Sandboxes of a checkout that was moved or renamed (e.g. `leander/` → `p9m/`) failed to start ("not a directory"), because their compose files point at the old directory. Purgatorium now rewrites those paths at startup and recreates the sandboxes' containers.
- A sandbox whose last start failed is shown as "failed to start", with Docker's error, instead of "asleep".
- The waiting page no longer shows a sandbox woken from sleep in red ("container exited with code 2 / 137"): those containers are starting.
- A sandbox stops in under a second when it falls asleep; its socat container used to be killed after Docker's 10 s grace period (new sandboxes).
- The sandbox list no longer shows "-1 min" in Created when the browser's clock is behind the server's.

## 0.1.0 - 2026-09-28

The first release.

### Sandboxes

- Every sandbox gets its own Docker daemon (Docker-in-Docker, or sysbox with the `sysbox-sandbox` template), with Portainer and a starter stack.
- Every app published inside a sandbox gets a public address, `<name>-<app>.<domain>`, through an FRP tunnel. Ports published on `127.0.0.1` are reachable only through their tunnel.
- Sandboxes are defined by YAML templates.
- A per-sandbox image registry login, and a pull-through cache.

### Sleep, deep sleep, archive

- A sandbox sleeps after `idle_timeout` without HTTP traffic and wakes on the next request, with a waiting page meanwhile ([Sablier](https://github.com/sablierapp/sablier)).
- After `deep_sleep_after` asleep, its containers and network are removed and its data kept; the next request rebuilds it.
- Both times can be changed after creation, and `0` / `off` means never.
- Delete archives the sandbox's volumes and configuration; nothing is ever deleted automatically.

### Self-service

- Web UI: My sandboxes, All sandboxes (admin), Access tokens.
- Sign-in with OIDC (e.g. Google) for everyone, a local account for the admin.
- Users see and change only their own sandboxes; a per-user quota (`SANDBOX_QUOTA`).
- Personal access tokens for agents. An agent can deploy, build and update apps through the sandbox's Portainer API ([docs/agent-guide.md](docs/agent-guide.md)).

### Running it

- One `docker compose up -d`; `setup.sh` writes a `.env` with random secrets.
- A ready-made image: `ghcr.io/csakaszamok/p9m`.
- HTTPS with a copied-in wildcard certificate; with an `https://` `PUBLIC_URL`, Purgatorium refuses to start with default secrets.

### Security

- The p9m container runs only the API. The base image's MCP Inspector, which ran without authentication and was reachable from sandboxes, is no longer started.
- The sandbox image (foxglove 0.5.10) recovers its tunnels after an abrupt kill.

### Renamed from Leander

- The project used to be called Leander. Existing `leander-` sandboxes and `ldr_` tokens keep working; see "Upgrading from Leander" in the README.

[Unreleased]: https://github.com/csakaszamok/p9m/compare/v0.20.1...HEAD
[0.20.1]: https://github.com/csakaszamok/p9m/releases/tag/v0.20.1
[0.20.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.20.0
[0.19.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.19.0
[0.18.12]: https://github.com/csakaszamok/p9m/releases/tag/v0.18.12
[0.18.11]: https://github.com/csakaszamok/p9m/releases/tag/v0.18.11
[0.18.10]: https://github.com/csakaszamok/p9m/releases/tag/v0.18.10
[0.18.9]: https://github.com/csakaszamok/p9m/releases/tag/v0.18.9
[0.18.8]: https://github.com/csakaszamok/p9m/releases/tag/v0.18.8
[0.18.7]: https://github.com/csakaszamok/p9m/releases/tag/v0.18.7
[0.18.6]: https://github.com/csakaszamok/p9m/releases/tag/v0.18.6
[0.18.5]: https://github.com/csakaszamok/p9m/releases/tag/v0.18.5
[0.18.4]: https://github.com/csakaszamok/p9m/releases/tag/v0.18.4
[0.18.3]: https://github.com/csakaszamok/p9m/releases/tag/v0.18.3
[0.18.2]: https://github.com/csakaszamok/p9m/releases/tag/v0.18.2
[0.18.1]: https://github.com/csakaszamok/p9m/releases/tag/v0.18.1
[0.18.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.18.0
[0.17.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.17.0
[0.16.3]: https://github.com/csakaszamok/p9m/releases/tag/v0.16.3
[0.16.2]: https://github.com/csakaszamok/p9m/releases/tag/v0.16.2
[0.16.1]: https://github.com/csakaszamok/p9m/releases/tag/v0.16.1
[0.16.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.16.0
[0.15.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.15.0
[0.14.1]: https://github.com/csakaszamok/p9m/releases/tag/v0.14.1
[0.14.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.14.0
[0.13.3]: https://github.com/csakaszamok/p9m/releases/tag/v0.13.3
[0.13.2]: https://github.com/csakaszamok/p9m/releases/tag/v0.13.2
[0.13.1]: https://github.com/csakaszamok/p9m/releases/tag/v0.13.1
[0.13.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.13.0
[0.12.25]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.25
[0.12.24]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.24
[0.12.23]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.23
[0.12.22]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.22
[0.12.21]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.21
[0.12.20]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.20
[0.12.19]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.19
[0.12.18]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.18
[0.12.17]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.17
[0.12.16]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.16
[0.12.15]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.15
[0.12.14]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.14
[0.12.13]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.13
[0.12.12]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.12
[0.12.11]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.11
[0.12.10]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.10
[0.12.9]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.9
[0.12.8]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.8
[0.12.7]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.7
[0.12.6]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.6
[0.12.5]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.5
[0.12.4]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.4
[0.12.3]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.3
[0.12.2]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.2
[0.12.1]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.1
[0.12.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.12.0
[0.11.12]: https://github.com/csakaszamok/p9m/releases/tag/v0.11.12
[0.11.11]: https://github.com/csakaszamok/p9m/releases/tag/v0.11.11
[0.11.10]: https://github.com/csakaszamok/p9m/releases/tag/v0.11.10
[0.11.9]: https://github.com/csakaszamok/p9m/releases/tag/v0.11.9
[0.11.8]: https://github.com/csakaszamok/p9m/releases/tag/v0.11.8
[0.11.7]: https://github.com/csakaszamok/p9m/releases/tag/v0.11.7
[0.11.6]: https://github.com/csakaszamok/p9m/releases/tag/v0.11.6
[0.11.5]: https://github.com/csakaszamok/p9m/releases/tag/v0.11.5
[0.11.4]: https://github.com/csakaszamok/p9m/releases/tag/v0.11.4
[0.11.3]: https://github.com/csakaszamok/p9m/releases/tag/v0.11.3
[0.11.2]: https://github.com/csakaszamok/p9m/releases/tag/v0.11.2
[0.11.1]: https://github.com/csakaszamok/p9m/releases/tag/v0.11.1
[0.11.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.11.0
[0.10.3]: https://github.com/csakaszamok/p9m/releases/tag/v0.10.3
[0.10.2]: https://github.com/csakaszamok/p9m/releases/tag/v0.10.2
[0.10.1]: https://github.com/csakaszamok/p9m/releases/tag/v0.10.1
[0.10.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.10.0
[0.9.1]: https://github.com/csakaszamok/p9m/releases/tag/v0.9.1
[0.9.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.9.0
[0.8.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.8.0
[0.7.3]: https://github.com/csakaszamok/p9m/releases/tag/v0.7.3
[0.7.2]: https://github.com/csakaszamok/p9m/releases/tag/v0.7.2
[0.7.1]: https://github.com/csakaszamok/p9m/releases/tag/v0.7.1
[0.7.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.7.0
[0.6.4]: https://github.com/csakaszamok/p9m/releases/tag/v0.6.4
[0.6.3]: https://github.com/csakaszamok/p9m/releases/tag/v0.6.3
[0.6.2]: https://github.com/csakaszamok/p9m/releases/tag/v0.6.2
[0.6.1]: https://github.com/csakaszamok/p9m/releases/tag/v0.6.1
[0.6.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.6.0
[0.5.2]: https://github.com/csakaszamok/p9m/releases/tag/v0.5.2
[0.5.1]: https://github.com/csakaszamok/p9m/releases/tag/v0.5.1
[0.5.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.5.0
[0.4.2]: https://github.com/csakaszamok/p9m/releases/tag/v0.4.2
[0.4.1]: https://github.com/csakaszamok/p9m/releases/tag/v0.4.1
[0.4.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.4.0
[0.3.1]: https://github.com/csakaszamok/p9m/releases/tag/v0.3.1
[0.3.0]: https://github.com/csakaszamok/p9m/releases/tag/v0.3.0
