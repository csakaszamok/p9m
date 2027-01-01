# Upgrading

**One minor version at a time.** From 0.26.x to 0.27.y, then to 0.28.z; within 0.27 to any later 0.27.y; to 1.0 from any 0.x, but not past 1.0. From 0.28 on, the versions with an odd number in the middle (0.29, 0.31) are [previews](#previews), and an upgrade passes over them: from 0.28.x straight to 0.30.y. Take the newest patch of each version on the way ([releases](https://github.com/csakaszamok/p9m/releases)), read its section below, and let it start before you go on: `sudo cat data/executor/version.json` names the version once its start is through. From 0.26 on Purgatorium refuses data that is older than that before it changes anything: `docker compose logs | grep FATAL` says which version to install first, and the version you had can simply be started again.

**There is no way back to an older version.** Take a snapshot or a backup of the whole server before an upgrade: that is what you return to if the new version does not do for you. From 0.26 on Purgatorium refuses to start on data that a newer version wrote, a patch version newer too, and changes nothing then.

**From 0.26: not with these commands.** Go to the newest 0.27 first, by [0.27's own page](https://csakaszamok.github.io/p9m/0.27/upgrading/), let it start, then come back here.

**Installed with [the line for your own computer](https://csakaszamok.github.io/p9m/0.29/install/#on-your-own-computer)?** Then `p9m update` does all of it. The commands below are for a server.

From 0.27 to this version, in the install directory (for another, change `v0.28.1`; the newest is on the [releases page](https://github.com/csakaszamok/p9m/releases)):

```
cp -n docker-compose.yml docker-compose.yml.before   # if the new version refuses to start here; delete an earlier upgrade's .before first
curl -fsSLO https://github.com/csakaszamok/p9m/releases/download/v0.28.1/docker-compose.yml
[ ! -f docker-compose.desktop.yml ] || curl -fsSLO https://github.com/csakaszamok/p9m/releases/download/v0.28.1/docker-compose.desktop.yml   # Docker Desktop with gVisor
docker compose pull && docker compose up -d
```

**Previews** (`0.29.0-preview`, `0.29.1-preview`) are for trying what is new. They are tested on a Linux server with gVisor only, not with Sysbox, Kata or QEMU, and not on your own computer. A server on a final version is not told of them, and this documentation does not describe them: the [release](https://github.com/csakaszamok/p9m/releases) of each says how to get it. From a preview you go on to the next one, or to the final version after it (0.30), but not back: have a backup of the whole server first.

If `.env` sets `P9M_VERSION`, change or remove it. Each release's notes are in the [changelog](https://github.com/csakaszamok/p9m/blob/main/CHANGELOG.md).

## To 0.30.0: the server can ask for a client certificate

**Take this version's `docker-compose.yml`**, as the commands above do. With an older one `p9m` does not start, and `docker compose logs p9m` says why: the sandboxes' TCP, SSH and Docker addresses are now a service of their own, `p9m-gateway`. The new file has `p9m-invite` too, which an [invitation link](https://csakaszamok.github.io/p9m/0.29/security/#invitations) needs in the [strict mode](https://csakaszamok.github.io/p9m/0.29/security/#strict). Each takes some 100 MB of memory and has no settings. Purgatorium also writes the HTTPS routes of the console, the Hub, sleeping sandboxes and the `-tcp` and `-docker` addresses itself now, into `dynamic/console.yml`. While the new version starts, every address answers `404` for some seconds. If you changed the labels of the `p9m` service in an override file: its routers `p9m`, `p9m-hub` and `p9m-wake` are for port 80 alone, and `websecure` in their `entrypoints` has the same effect.

**Docker from your computer goes on as it is** until you turn on the [strict mode](https://csakaszamok.github.io/p9m/0.29/web-ui/#let-nobody-in-without-one). That closes the `…-docker` addresses, and with them the docker contexts, zips and `.p9m` folders made before. Each project then needs a client certificate instead, and a new context at `…-docker-tcp`: **Let your agent deploy… → Connect a project** gives both ([Docker with a client certificate](https://csakaszamok.github.io/p9m/0.29/agents/#docker-with-a-client-certificate)). Without the strict mode you can move to it too, one project at a time.

**If an override file of yours publishes Traefik's ports** (`"192.0.2.10:443:443"`): write `8080` in place of the last `80`, and `8443` in place of the last `443` (`"192.0.2.10:443:8443"`). In Traefik's container `80` and `443` are now the entrances for the sandboxes alone. The ports people use do not change, and neither do `HTTP_PORT` and `HTTPS_PORT`. An older `P9M_VERSION` in `.env` does not go with this file: the sandboxes would reach nothing at those entrances.

**The gateway of each running sandbox restarts once**, at the first start of the new version: its configuration has the way to the [Keys tab](https://csakaszamok.github.io/p9m/0.29/keys/index.md)'s service now. The sandbox runs on, but its open connections to the outside are cut, so choose a quiet hour. A locked sandbox keeps the old one until it is unlocked and started again. With `EGRESS_FIREWALL=off` this does not apply.

**If you have a sandbox named `gateway`, `invite` or `keys`** (with the prefix: `p9m-gateway`), from before 0.27: these are names of Purgatorium's own services now. `p9m-executor` names it in its log; copy it to another name, [as described for `internal`](#sandboxes-named-internal-registry-cache-or-registry-cache-ghcr).

**Users have the web UI now,** for their own sandboxes, in its Advanced view ([The console for users](https://csakaszamok.github.io/p9m/0.29/web-ui/#the-console-for-users)). An `.env` that has a `USER_CONSOLE` line keeps what it says, and one made from the example of an earlier version has `USER_CONSOLE=false`: write `advanced` there to give it to them. For the admin only, write `USER_CONSOLE=false`. Where it was `advanced` already, users who never chose a view start in Advanced instead of Simple.

## To 0.28.0: gVisor is the default

New sandboxes run on [gVisor](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/#the-gvisor-runtime) wherever Docker has it, on a Linux server too, also beside sysbox. Existing sandboxes keep their runtime.

- **A Linux server without gVisor** goes on making sandboxes with sysbox. Purgatorium says so in its log and on the admin's Overview until you [install gVisor](https://csakaszamok.github.io/p9m/0.29/install/#gvisor-on-a-linux-server).
- **A Linux server that has gVisor already** (from 0.27): run this release's [`install-gvisor.sh`](https://csakaszamok.github.io/p9m/0.29/install/#gvisor-on-a-linux-server) once more. It adds a setting without which `sudo` does not work in the containers of a `gvisor` sandbox; a running sandbox gets it at its next start. On Docker Desktop `p9m-gvisor` does it by itself.
- **An `.env` with its own `ALLOWED_RUNTIMES` without `gvisor`** keeps gVisor out: add `gvisor` to it.
- **An `.env` that names a `DEFAULT_RUNTIME`** keeps it.

**What it costs**, where new sandboxes run on gVisor instead of sysbox: databases are 3 to 8 times slower, pulls and builds take about twice as long, and an idle sandbox takes about 400 MB of memory instead of 180. For a sandbox that needs the speed, pick `sysbox` when you create it; for all of them, set `DEFAULT_RUNTIME=sysbox` in `.env`.

**If `HOST_MOUNT_ROOTS` names a folder inside another one of the list** (`/srv/media,/srv/media/films`): it is mounted from the wider one now. So is one that you replace by a wider one there. At the first start Purgatorium makes the sandboxes that have such a folder anew, with the same folders in the same places; the log of `p9m-executor` names the entry. A disk mounted below the narrower one is not seen from the wider one: such a sandbox cannot be made anew. **Then it does not start until the entry is changed:** one that runs is stopped at the first start, and the reason is on its page and in the log of `p9m-executor`. So it is with one that cannot be made anew for another reason, such as a link in the folder that leads out of the wider one, or a service added to its `docker-compose.yml` by hand. Name the folders one by one in place of the wider one, `HOST_MOUNT_ROOTS=/srv/media/films,/srv/media/music`, and run `docker compose up -d`: a sandbox that ran is started again by itself, unless you locked it meanwhile. It does not help to take out only the narrower one, since its folders are mounted from the wider one either way. All other sandboxes start as before.

**Every sandbox behind the egress firewall gets a new gateway once**, at Purgatorium's first start: its image is `p9m-egress:0.3.2` now, for arm64 too. A running sandbox runs on, but connections through its address and to the outside are cut for some seconds, one sandbox after another, so choose a quiet hour. Get the image before, so that the upgrade does not depend on the network: `docker pull ghcr.io/csakaszamok/p9m-egress:0.3.2`. With `EGRESS_FIREWALL=off` this does not apply.

**On arm64** Purgatorium's own images run without emulation from this version on. The `claude-code-ecc` template has no image for it, and a create with it is refused there.

## To 0.27.0: gVisor

**To do these steps, use [0.27's own page](https://csakaszamok.github.io/p9m/0.27/upgrading/#to-0270-gvisor):** the commands at the top of this one go to 0.28, which refuses the data of 0.26 and changes nothing.

**On a Linux server you get gVisor only if you install it** ([how](https://csakaszamok.github.io/p9m/0.29/install/#gvisor-on-a-linux-server)): `sysbox` stays the default, and sandboxes keep their runtime. `kata` and `qemu` are now marked [beta](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/#beta-runtimes). The commands on 0.27's own page are all there is to do, unless one of the following fits you.

**Before the upgrade, run this release's `check-host.sh`** in the install directory, which names what of this host is in the way: download the one of 0.27 by the command on 0.27's own page, then `sudo bash check-host.sh`. On Windows run it in WSL, or without `sudo` in Git Bash, where its `Not Linux` is to be expected.

**If you have your own copy of `docker-compose.yml`, or services of your own on the `p9m` image:** that image is not root by itself any more. The services that have to be root say so with a `user:` line. With 0.26's `docker-compose.yml` Purgatorium does not start (the log says so, and nothing in `data/` is changed), so put your changes into this release's file, and keep its `user:` lines: when one of the three that prepare `data/` has lost it, the start stops as well, and the log names the line. A service of yours on the image, in an override file, gets `user: "0:0"` if it needs root. An override file that only changes Purgatorium's own services needs nothing.

**Every sandbox's `frps` and `socat` are made anew once**, at Purgatorium's first start: they run without root now, on every runtime, also with `EGRESS_FIREWALL=off`. There is nothing to do. The sandbox's own container runs on, but a running sandbox is out of reach for some seconds and connections through its address (web, SSH, Docker) are cut, one sandbox after another, so choose a quiet hour. A sleeping one stays asleep, one in deep sleep only gets its compose file rewritten, and one that is held for a backup, or locked and asleep, gets them before its next start. `docker compose logs p9m-executor | grep '\[egress\]'` has a line for each. A runtime file of your own needs no change: Purgatorium puts the user in.

**If you mount host folders read-write into sandboxes** (`HOST_MOUNT_ROOTS`): from this release on a new one is taken only where the host mounts it `nosuid,nodev`, on every runtime ([Host folders](https://csakaszamok.github.io/p9m/0.29/web-ui/#host-folders), with the `/etc/fstab` line; Docker Desktop is left out). Those the sandboxes have already stay as they are, writable too, whatever their mount: they are worth remounting `nosuid,nodev` as well. A runtime file of yours that mounts such a folder read-write is checked at create too. `check-host.sh` names the folders that are not mounted so.

**If `docker version` says Engine 26.0.0 or 26.0.1:** update Docker first, to 26.0.2 or newer, best 27.0 or newer. Purgatorium does not start with those two any more: when Docker refuses to restart a container there, a `docker exec` open in it hangs. And `qemu` sandboxes could reach the host past the egress firewall there ([CVE-2024-32473](https://nvd.nist.gov/vuln/detail/CVE-2024-32473)).

**If you have `qemu` sandboxes:** at its first start Purgatorium moves each of them to foxglove 0.17.0 and so makes it anew once, one after another. A running one is away for about as long as a restart, a sleeping one stays asleep, and one in deep sleep gets the image at its next wake. Files, volumes and SSH host keys stay, but packages installed in the sandbox and changes in `/etc`, `/usr` and `/var` are lost: tell your users, or put them into a script in `/root` before. Containers in it come back only if they have a [restart policy](https://docs.docker.com/engine/containers/start-containers-automatically/). Sandboxes of the other runtimes are not made anew.

- Before the upgrade, get the image, so that the first start does not wait for it: `docker pull ghcr.io/csakaszamok/foxglove:0.17.0-qemu`.
- Before the upgrade, unpack the copies of `qemu` sandboxes that you packed with `clone-sandbox.mjs`: after it they are refused, since a copy needs the image it was made on.
- Afterwards, see that it went well: `docker compose logs p9m-executor | grep '\[image\]'` has a line `on ghcr.io/csakaszamok/foxglove:0.17.0-qemu` for each of them. One that says `failed`, or that was held for a backup, keeps its old image and is tried again at the next start of `p9m-executor` (`docker compose restart p9m-executor`; a locked one: unlock it first).

**If you ever saved Settings → Outgoing traffic:** open it, and if `cdn.alpinelinux.org` is not in the **Base list**, add it on a line of its own and press **Save**. Alpine 3.25 gets its packages there; without it `apk add` fails in block mode. The upgrade does not change a list you saved. If you never saved that page, there is nothing to do.

**If scripts or agents of yours create or restore sandboxes:** nobody chooses a new sandbox's name any more, the server does.

- `POST /sandboxes` and the MCP tool `create_sandbox` refuse a request with `name` (`400`), and nothing is made. Leave `name` out and take the name from the answer.
- `POST /sandboxes/:name/backups/:id/restore` takes `{"as_new": true}` in place of `{"as": "<name>"}`, which is refused too (`400`); the answer has the new sandbox's name. `{"in_place": true}` is as it was.
- `GET /sandbox-name` is gone.
- `clone-sandbox.mjs unpack <copy>` takes no new name, and prints the one the copy got.

**If you use Kata:** `install-kata.sh` installs another release than its own (`KATA_VERSION`) only with that tarball's SHA-256 in `KATA_SHA256`. And if `check-host.sh` now says that `/opt/kata`, `/opt` or `/` is writable by others than root, an older `install-kata.sh` may have left the release's own owner there: run the `chown` it names.

**On Docker Desktop** an upgrade by itself changes nothing else either. To add [gVisor](https://csakaszamok.github.io/p9m/0.29/install/#windows-docker-desktop), which needs no KVM, do this after you replaced `docker-compose.yml`. It adds the service [`p9m-gvisor`](https://csakaszamok.github.io/p9m/0.29/security/#p9m-gvisor-on-docker-desktop), which is **root in Docker Desktop's VM** and can so reach the folders of your PC shared into it.

First look at your `.env`. If it already has a `COMPOSE_FILE` line, add `docker-compose.desktop.yml` to it yourself, with the separator it uses (`;` on Windows unless `COMPOSE_PATH_SEPARATOR` sets another, `:` in WSL). And with `COMPOSE_FILE` set, Docker Compose no longer reads an override file by itself, so its name has to be in that line.

Then, in Git Bash or WSL, in the install directory. It leaves a `COMPOSE_FILE` line that is there as it is. Otherwise it writes one, with your override file in it: the first there is of `compose.override.yml`, `compose.override.yaml`, `docker-compose.override.yml` and `docker-compose.override.yaml`:

```
curl -fsSLO https://github.com/csakaszamok/p9m/releases/download/v0.28.1/docker-compose.desktop.yml &&
{ grep -q '^COMPOSE_FILE=' .env || {
  files=docker-compose.yml:docker-compose.desktop.yml
  for f in compose.override.yml compose.override.yaml docker-compose.override.yml docker-compose.override.yaml; do
    if [ -f "$f" ]; then files=$files:$f; break; fi
  done
  printf '\n%s\n%s\n' 'COMPOSE_PATH_SEPARATOR=:' "COMPOSE_FILE=$files" >> .env
}; } &&
docker compose pull && docker compose up -d
```

What is different then:

- With `DEFAULT_RUNTIME=auto`, **new sandboxes are `gvisor` ones, also where KVM works** (they were `qemu` ones there). Existing sandboxes keep their runtime. `DEFAULT_RUNTIME=qemu` keeps `qemu`.
- An `.env` with its own `ALLOWED_RUNTIMES` keeps it: add `gvisor`.
- From now on an upgrade also replaces `docker-compose.desktop.yml`, as the commands at the top do.

## To 0.26.1: every gateway made anew

From 0.26.0 there is nothing to change in `.env`. The egress firewall got stricter, and an existing sandbox gets that only with a new gateway, `frps` and `socat`: Purgatorium makes them anew at its first start, on the new gateway image `ghcr.io/csakaszamok/p9m-egress:0.3.1` ([The gateway](https://csakaszamok.github.io/p9m/0.29/egress/#the-gateway)). With `EGRESS_FIREWALL=off` none of this applies.

**What your users notice.** The sandbox's own container is neither stopped nor made anew: its programs and its inner Docker run on.

- Each running sandbox is out of reach once for about 12 to 16 seconds: SSH, Docker and its web addresses. They go one after another, so with many sandboxes the last one's turn comes late. On a busy host it takes longer (23 to 39 seconds were measured).
- Its open connections are cut, those going out too: a long download or a database connection has to be made again.
- All web addresses are away while Purgatorium itself restarts, as at every upgrade: 1 to 2 minutes.
- A sleeping sandbox stays asleep, and a locked one stays locked.

So choose a quiet hour, and tell those who run long jobs.

**Before**, get the image, so that the upgrade does not depend on the network: `docker pull ghcr.io/csakaszamok/p9m-egress:0.3.1`. Without it no sandbox is touched: those that run, or sleep with their containers kept, go on with the older gateway. One in deep sleep does not start until the image is there: a visitor is told that it cannot start yet, and its **Wake** answers with an error that names the image. Once it is there it starts at the next visit; for the others run `docker compose restart p9m-executor`.

**After**, look for the line that says how it went:

```
docker compose logs p9m-executor | grep 'gateway check'
```

- `done`: every sandbox behind a gateway has the new one.
- `WARNING`: it names the sandboxes that do not yet, and why; keep one that you do not trust stopped until then. Its own line is above it in the same log. One whose step failed is tried again every minute or so while it runs. One held for a backup gets the new gateway at its next start.
- No line yet: it still runs.

The line is written once in each start of `p9m-executor`, at the end. When you have put something right, `docker compose restart p9m-executor` looks again and writes a new one: the last line counts.

## To 0.26.0: the login service

**To do these steps, use [0.26's own page](https://csakaszamok.github.io/p9m/0.26/upgrading/#to-0260-the-login-service):** the commands at the top of this one go to 0.28, which refuses the data of 0.25 and changes nothing.

Who is signed in is decided by a new service, `p9m-login`. It alone holds the admin's token and password, the sign-in secrets and the lists of access tokens and SSH keys; the web service, which faces the internet, has none of them any more and always runs without root ([Security](https://csakaszamok.github.io/p9m/0.29/security/#the-login-service)). Users notice nothing: their tokens, SSH keys and, with a `SESSION_SECRET` in `.env`, their sign-ins go on.

**0.26 is reached from 0.25.x only.** From 0.24 go to 0.25.1 first, by [its own section](#to-0250-the-web-service-with-fewer-rights), let it start, then come back here; from an older one [one minor version at a time](#upgrading). 0.25 and older recorded no version, so 0.26 knows them by what 0.25 leaves in `data/executor` at each start: the folders `copies` and `exports`, or the folder's own mode and group. A 0.24 where both folders were made by hand or by the admin scripts is not recognised: do not skip 0.25 there either.

> **There is no way back to 0.25: take a snapshot or a backup of the server first.** 0.25 does not refuse the data of 0.26, but it finds no access token and no SSH key there.

**Do these in this order**, in the install directory:

1. **Take a snapshot or a backup of the whole server.** There is no way back to 0.25 without it.

1. Look for these lines in `.env`:

   ```
   grep -nE '^(WEB_USER|P9M_VERSION|SANDBOX_PREFIX|SANDBOX_QUOTA_MAX|FILES_MAX_UPLOAD)=' .env
   ```

   - `WEB_USER`: remove it. With `WEB_USER=0:0` nothing starts any more.
   - `P9M_VERSION`: remove it, or set it to `0.26.1`.
   - `SANDBOX_PREFIX`: **it did nothing until now, and counts from 0.26 on.** If your sandboxes' names begin with `p9m-`, remove it: with any other value Purgatorium does not start ([more](#sandbox_prefix)).
   - `SANDBOX_QUOTA_MAX`: **it did nothing until now, and counts from 0.26 on.** Users may run up to that many sandboxes while the server has room, and `0` means no maximum. Empty, or no line: nobody gets more than `SANDBOX_QUOTA`, as before.
   - `FILES_MAX_UPLOAD`: it did nothing either (the limit was `100m`), and counts now.
   - If you have a `docker-compose.override.yml`, look at what it gives `p9m` for signing in: `extra_hosts`, `dns`, `NODE_EXTRA_CA_CERTS`, `OIDC_*`, `SESSION_SECRET`, `ADMIN_*`. **Move all of that to `p9m-login`**, which signs people in now. Left at `p9m`, signing in with OIDC fails or is off without a word, and the secrets stay in the service that faces the internet. A `SANDBOX_PREFIX` there goes to `.env` ([more](#sandbox_prefix)).
   - Look whether one of these is yours, and do what it says **before you go on**. On most servers none is:
   - [an OIDC provider in a container of this host](#an-oidc-provider-on-this-host): without its new network nobody can sign in with it. Only prepare its lines now, and put them in at step 7: before that every `docker compose` command fails on them;
   - [a runtime of your own](#a-runtime-of-your-own) (a file you added to `runtimes/`): its mounts have to be changed, and what it does may have to move into its image. Prepare the changed file now, and put it in at step 7: 0.25 cannot use it;
   - [a volume called `system`](#a-volume-called-system), or with a name that ends with `_system`, in such a runtime: give it another name and move its data now, while 0.25 runs. From 0.26 on its sandboxes cannot be made anew, backed up, copied or deleted;
   - [RSA keys under 2048 bits](#rsa-keys-under-2048-bits): the first start takes them out of all sandboxes, so tell their users to add a new key now;
   - [a sandbox named `internal`, `registry-cache` or `registry-cache-ghcr`](#sandboxes-named-internal-registry-cache-or-registry-cache-ghcr) (with the prefix: `p9m-internal`): copy it to another name;
   - [sandboxes of two prefixes](#sandbox_prefix), from before and after `SANDBOX_PREFIX` was changed: those of one have to go;
   - [containers of your own that Sablier starts and stops](#containers-of-your-own-on-purgatoriums-sablier): they need another one;
   - [a wide `HOST_MOUNT_ROOTS`](#a-wide-host_mount_roots), `/` or one that holds Purgatorium's own folder: it is not taken any more;
   - [host folders behind a symbolic link, or with a disk below them](#host-folders-behind-a-symbolic-link), if you mount host folders into sandboxes: `check-host.sh`, run as root, names them;
   - [Purgatorium's folder, or a folder of `HOST_MOUNT_ROOTS`, on a disk of its own](#a-disk-of-its-own-for-purgatorium), such as `/srv/p9m`: from 0.26 on it must be mounted before Docker starts, or the sandboxes stay stopped after a reboot;
   - a disk mounted inside `opt/sandboxes` (for one owner or one sandbox): the sandbox's containers and its backups would not see it, so none is made or backed up there. Mount the disk at `opt/sandboxes` itself, or move its files into the folder. `check-host.sh` names it;
   - a sandbox's folder you copied by hand inside `opt/sandboxes`: move the copy out. Purgatorium takes it for a sandbox, refuses all outgoing traffic of the original and closes its short app names. `check-host.sh` names it.
   - Run this release's `check-host.sh`, which knows what 0.26 does not start with. New is Docker's version: **Docker Engine 26.0 and Docker Compose 2.26.0, or newer**. Update Docker first if it says so. Before the upgrade it also names `docker-compose.yml` as insecure: step 7 mends that.

   ```
   # check-host.sh of 0.26.1, by the command on 0.26's own page
   sudo bash check-host.sh   # without root it cannot see which version the data is from
   ```

1. **Every sandbox is made anew at the first start.** On sysbox, Kata and qemu, `apt` packages and changes in `/etc`, `/usr` and `/var` are lost: tell your users, note them or put them into a script in `/root`. `sysbox-vm` keeps them, but needs twice their size free on the disk ([more](#every-sandbox-is-made-anew-once)).

1. **Replace `docker-compose.yml`** with this release's and start it: the commands at the top of this page, which keep a copy of the old file. **What you prepared in step 4 goes in after the download, before `docker compose pull` and `up`:** the lines for an OIDC provider, and in `runtimes/` this release's files and your own changed one ([how](#a-runtime-of-your-own)).

1. **Wait until the sandboxes are made anew:** watch the log until it says so. With no sandbox to make anew the first line does not come, only the second.

   ```
   docker compose logs -f p9m-executor
   # [subpaths] done: 12 made anew, 1 failed (p9m-shop), 0 left for later
   # [version] this version is recorded as run here ...
   ```

   Then look at those that were not: `docker compose logs p9m-executor | grep subpaths`. A line with `NOT made anew` says what is in the way: put that right, then **Sleep** and **Wake** the sandbox. One with `made anew, but it did not start` has its data, and is tried again at its next start. Those `left for later` were held (by a backup, say), being started, or locked: they are made anew at their next start. 9. Run `sudo bash check-host.sh` once more: what it still names is open. 10. Only now the rest: see [which RSA keys went](#rsa-keys-under-2048-bits), update to [sysbox 0.7.2](#sysbox-072), look at [owners with a `$` in their address](#owners-with-a-in-their-address), and make [new Docker keys](#new-docker-keys-for-the-sandboxes) if you have a reason to.

**If `docker compose up -d` fails**, Purgatorium does not start, and what a `FATAL` line refuses is refused before anything in `data/` is changed (but see `TOKEN` below). Running sandboxes run on meanwhile, but their apps do not answer, no sandbox wakes, and there is no web UI, no API, no registry and no SSH or TCP address. Look for the reason, mend it, and run `docker compose up -d` again:

```
docker compose logs | grep FATAL
docker compose logs p9m-login-data
```

- **`data/ is from a Purgatorium before 0.25.0`:** put back the `docker-compose.yml` of the version you had (and `P9M_VERSION`, if `.env` set it), and go up to 0.25 first. If you kept no copy, `docker image ls ghcr.io/csakaszamok/p9m` lists the versions that were here; with yours in place of `<version>` (three numbers, such as `0.24.2`):

  ```
  curl -fsSL -o docker-compose.yml https://raw.githubusercontent.com/csakaszamok/p9m/v<version>/docker-compose.yml
  docker compose up -d --remove-orphans
  ```

  If 0.25 did run here, an empty folder got lost, for example when `data/` was moved: `sudo mkdir -p data/executor/copies data/executor/exports`, then `docker compose up -d`.

  - **`this is Docker Engine ...`:** Docker is too old. Nothing was moved: update Docker ([its own steps](https://docs.docker.com/engine/install/)), then `docker compose up -d`. If you cannot update now, put back the `docker-compose.yml` of the newest 0.25 (and `P9M_VERSION`, if `.env` set it), then `docker compose up -d --remove-orphans`.
  - **`Docker does not answer`:** `docker compose logs docker-filter` and Docker's own log say why. Then `docker compose up -d` again.
  - **A `WEB_USER=0:0` line, or the old `docker-compose.yml` with the new version:** the first command says so. Do steps 2 and 7.
  - **`TOKEN is not possible any more`:** `p9m` does not start, because an override file of yours sets `TOKEN` on it. That gate is gone; signing in and access tokens protect Purgatorium. Remove the line. The lists of tokens and SSH keys have moved by then, which does no harm: mend it and go on, do not go back to 0.25.
  - **`FATAL: refusing to start` from `p9m-login`:** a setting for signing in: an example `ADMIN_TOKEN`, `ADMIN_PASSWORD` or `SESSION_SECRET` with an `https://` `PUBLIC_URL`, or OIDC open to anyone. The line above it names it. Here too the lists have moved by then: mend `.env`, then `docker compose up -d`, and do not go back to 0.25.
  - **`SANDBOX_PREFIX is ...`, or `cannot begin a sandbox's name`:** the first command names the sandboxes. Do step 2; with sandboxes of two prefixes see [`SANDBOX_PREFIX`](#sandbox_prefix).
  - **`Cannot find module` (`ERR_MODULE_NOT_FOUND`):** the new `docker-compose.yml` with an older version in `P9M_VERSION`, such as `0.25`. Do step 2.
  - **A list that cannot be read:** the second command names the file.
  - **`data/login cannot be used by 10002:10002`:** `data/` is on a file system where root cannot give a folder to another user, such as an NFS export with `root_squash`. Put `data/` on a disk of this server, or export it with `no_root_squash`. `data/login cannot be made ready for p9m-login: no room on its disk` is only a full disk or quota: make room.

What changes:

- **The lists move, once:** `data/access-tokens.json` and `data/ssh-keys.json` go to `data/login/`, which only `p9m-login` can read. The originals stay as `data/access-tokens.json.moved` and `data/ssh-keys.json.moved`. Nothing uses them, but the web service can still read them (the tokens' hashes, and who has which SSH key), so delete them once you are sure.
- **Wrong sign-in settings stop only `p9m-login`:** a default secret with an `https://` `PUBLIC_URL`, or OIDC open to anyone. The web then answers `503` to a sign-in and to the API, while sandboxes run, wake and sleep as before. `docker compose logs p9m-login` says what to fix.
- **Signing out ends the session itself**, so a copied cookie stops too.
- **One more container, `p9m-inner`:** it reads what the sandboxes' own Docker says, apart from everything that has rights on the host ([Security](https://csakaszamok.github.io/p9m/0.29/security/#the-reader-of-the-sandboxes-docker)). It takes some 100 MB of memory, at most 512 MB, and has no settings. When its log says that it `stood still` or `took … MiB of memory`, a sandbox's answers cost it too much: it is started again by itself, and [the line says what is known of the sandbox](https://csakaszamok.github.io/p9m/0.29/configuration/#which-service-gets-which). If user `10003` exists on the host, `check-host.sh` names it.
- **The admin scripts** need `p9m-login` running, besides `p9m`.
- **The registry's signing key is new**, and only `p9m-executor` has it ([Security](https://csakaszamok.github.io/p9m/0.29/security/#the-executor)). `docker login`s, tokens and registry passwords go on. A push or pull that runs during the upgrade fails: repeat it. The old pair, `data/registry-auth.key` and `data/registry-auth.crt`, is deleted at the start: if your `docker-compose.override.yml` mounts one of them, or gives the registry a `REGISTRY_AUTH_TOKEN_ROOTCERTBUNDLE`, take that out first.
- **The web service can no longer read the sandboxes' Docker keys.** The first start closes the files; the keys themselves stay as they are, and so do the exports and `.p9m` folders made with them. If you have a reason to think somebody was in the web service before, [make new ones](#new-docker-keys-for-the-sandboxes).
- **After a break-in** there is a list of what to change: [Security](https://csakaszamok.github.io/p9m/0.29/security/#after-a-break-in-into-the-web).
- **`REGISTRY_HTTP_SECRET` is not read any more:** remove it from `.env`, if you set it. The registry makes a random one at each start. An image layer on its way while the registry restarts is sent again from its beginning: `docker push` tries again by itself or fails, and then repeat it.

### Also in 0.26.0

#### An OIDC provider on this host

`p9m-login` asks the provider, and it is on a network of its own, `login-net`. If `OIDC_ISSUER` names a container of this host, put it on this network too, in `docker-compose.override.yml`, at step 7 and not before (0.25's `docker-compose.yml` does not have the network):

```
services:
  my-provider: { networks: [default, login-net] }
```

`docker compose logs p9m-login` warns at the start when the provider does not answer. A provider on the internet needs nothing.

#### Sysbox 0.7.2

Update sysbox on the host, after the upgrade or before it: 0.7.2 closes ways for root in a sandbox to write to what is mounted read-only into it. All sandboxes and Purgatorium are down meanwhile: [Update sysbox](https://csakaszamok.github.io/p9m/0.29/install/#update-sysbox) has the steps.

#### RSA keys under 2048 bits

They open no sandbox any more. The first start takes them out of all sandboxes. **Before you upgrade**, see who has one, in the install directory:

```
sudo sh -c 'for f in opt/sandboxes/*/*/authorized_keys; do ssh-keygen -lf "$f" 2>/dev/null | awk -v f="$f" "/\(RSA\)/ && \$1 < 2048 { print f \": \" \$0 }"; done'
```

Each line is a sandbox and a key, with its comment. A new key added now works at once, beside the old one.

After the upgrade, on their **SSH keys** page (Settings) users see theirs marked *too short, not used*, and add a new one (`ssh-keygen -t ed25519`). A key given to one sandbox only is on no such page: `docker compose logs p9m-executor | grep 'under 2048 bits'` names each key that went, by its fingerprint and comment, with its sandbox. Tell those who used them. A line with `may still open it` is a sandbox where it did not work, with the reason; mend that, then `docker compose restart p9m-executor`.

#### New Docker keys for the sandboxes

Only if somebody may have broken into the web service before this upgrade: until 0.26 it could read each sandbox's Docker client key, and a copy of one is good until that sandbox gets new keys. One sandbox: **Rotate Docker keys…** on its **Access** tab. All of them, with the `ADMIN_TOKEN` from `.env` (needs `jq`):

```
P9M=https://p9m.example.com; read -rsp 'ADMIN_TOKEN: ' T; echo
curl -fsS -H "Authorization: Bearer $T" "$P9M/sandboxes" | jq -r '.[].name' | while read -r s; do
  echo "$s $(curl -s -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $T" "$P9M/sandboxes/$s/docker-keys")"
done
```

Begin once every sandbox is made anew (`docker compose logs p9m-executor | grep subpaths`). This restarts each sandbox, one after another, and starts those that are asleep; one in deep sleep gets the new keys without being woken. The exports, `.p9m` folders and docker contexts made before stop working: their owners make them anew. `200` is done. `423` is a locked one that sleeps, `409` one without Docker, or one being backed up or restored: do those later, by hand. `500` as a rule means that the new keys are in place but the restart failed: restart that sandbox, for until then its Docker still takes the old ones.

#### A new image for every sandbox

Every sandbox moves to foxglove 0.16.0 in the step in which it is [made anew](#every-sandbox-is-made-anew-once), without a restart of its own. The containers in it come back only if they have a [restart policy](https://docs.docker.com/engine/containers/start-containers-automatically/); start the others again yourself. Its files, volumes and SSH host keys stay, so nobody's `known_hosts` has to change. What is different:

- SSH works while the sandbox's Docker is still starting.
- `supervisorctl` is gone from the `sysbox`, `kata` and `qemu` sandboxes: their own services (`dockerd`, `frpc`, `sshd`) run under [s6](https://skarnet.org/software/s6/) now. A script of yours that called it needs `s6-svstat /run/foxglove/services/dockerd` for the state, and `s6-svc -r /run/foxglove/services/dockerd` for a restart.
- A `sysbox-vm` sandbox gets a machine-id of its own; until now all of them had the image's. Software in it that is licensed or registered by the machine-id takes it for a new machine, once.
- Loading a large image in a `qemu` sandbox no longer gets its VM killed for memory.

#### `SANDBOX_PREFIX`

Only if you ever set it, in `.env` or in an override file. It is what a sandbox's name begins with, `p9m` when not set. `docker-compose.yml` now passes it on from `.env`; before, a line there did nothing. If you set it in an override file, move it to `.env`: `docker-filter` must have the same one, or it refuses everything Purgatorium asks Docker for your sandboxes (its log then names them). A sandbox is known by it alone, so Purgatorium does not start while `opt/sandboxes` holds a sandbox with another prefix: `docker compose logs | grep FATAL` names them. A folder you copied there by hand is no sandbox: move it out of `opt/sandboxes`. Set `SANDBOX_PREFIX` to what their names begin with (remove the line for `p9m-...`), then `docker compose up -d`. `sudo bash check-host.sh` says before the upgrade whether the two go together. With sandboxes of two prefixes, delete those of one of them (that [archives](https://csakaszamok.github.io/p9m/0.29/archive/index.md) them) in the release you have, before you upgrade.

#### Sandboxes named `internal`, `registry-cache` or `registry-cache-ghcr`

No others; `sudo sh -c 'ls -d opt/sandboxes/*/*-internal opt/sandboxes/*/*-registry-cache*'` names yours. On the network they share with Purgatorium they have the name of one of its own services, and took part of its traffic. They run, sleep and wake on the containers they have, but once those are removed they cannot be made again, and no new sandbox gets such a name. So Purgatorium no longer puts them into deep sleep, does not move them (behind an egress gateway, to another install folder or apps domain), does not restore a backup in place, and refuses a new idle time or host folder for them; `p9m-executor` names them in its log at each start. [Copy each to a new sandbox](https://csakaszamok.github.io/p9m/0.29/copy-sandbox/index.md) under another name, before the upgrade or after it, also when its containers are gone already, then delete it:

```
docker compose exec p9m-executor node /app/scripts/clone-sandbox.mjs pack p9m-internal
docker compose exec p9m-executor node /app/scripts/clone-sandbox.mjs unpack <copy> <new name>
```

From 0.27 on `unpack` takes only `<copy>`: the server names the new sandbox.

The same goes for a sandbox whose app addresses match `UI_HOST`, `USER_HOST` or `HUB_HOST`, which only happens when you changed one of these after the sandbox was made: change it back, or copy the sandbox.

#### A runtime of your own

A file you added to `runtimes/`. **The files of a sandbox are no longer mounted by their path on the host.** A runtime file with `${sandbox_dir}` or `${host_users_dir}` is left out: no new sandbox can be made with it, the log names it, and Purgatorium and the other runtimes go on. Sandboxes made from it run on. `check-host.sh` names such a file before the upgrade. For the upgrade (step 7), after the download and before `docker compose pull`:

1. Take the new shipped files into the folder, with [the `docker run` line](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/#adding-a-runtime) and the new version. The old ones there have `${sandbox_dir}` too.

1. In your own file, change each mount that has it, and add the volume. Keep the target; a mount without `:ro` has no `read_only: true`:

   ```
   # before
   services:
     sandbox:
       volumes:
         - "${sandbox_dir}/inner:/inner:ro"
         - "${sandbox_dir}/ssh-host-keys:/etc/ssh/host-keys"
   volumes:
     docker_data:
   ```

   ```
   # after
   services:
     sandbox:
       volumes:
         - { type: volume, source: p9m_files, target: /inner, read_only: true, volume: { subpath: "${sandbox_path}/inner", nocopy: true } }
         - { type: volume, source: p9m_files, target: /etc/ssh/host-keys, volume: { subpath: "${sandbox_path}/ssh-host-keys", nocopy: true } }
   volumes:
     p9m_files: { external: true, name: "${files_volume}" }
     docker_data:
   ```

   The mount of `frps.toml` in `frps` (and of `Corefile` in `dns`) changes in the same way. A file made from `sysbox-vm.yaml` also has `${sandbox_dir}/system/` in its `volumes:`: write `${system_dir}/` there. Leave the `volumes:` otherwise as they are: Purgatorium adds the volume `system`, which holds these folders, by itself. 3. **No volume of your own is called `system`,** nor a name that ends with `_system`: `docker-filter` keeps those for the folders above. No new sandbox can be made with such a file, and one made from it runs on, but cannot be made anew, backed up, copied, archived or deleted. Rename it and move its data [before you upgrade](#a-volume-called-system).

**What such a file may have is less, too.** `docker-filter` now lets a sandbox have only the shipped runtimes' services, commands and health checks, and each image only on the OCI runtime its file names. A file with a service of its own, a `command`, an `entrypoint`, a `user`, a `hostname`, or other `traefik.*` or `sablier.*` labels or `traefik-net` aliases is refused, for the sandboxes made from it too: they run on, but cannot be made again after a deep sleep. Move what it does into the image before you upgrade ([what is allowed](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/#adding-a-runtime)). With `DOCKER_RULES=report` in `.env`, `docker compose logs docker-filter` lists what would be refused, and nothing is.

#### A volume called `system`

Only in a [runtime of your own](#a-runtime-of-your-own). Do this while 0.25 runs, for each sandbox made from that file (here `p9m-shop`, and the volume's new name `tools`):

1. Copy the sandbox: `docker compose exec p9m-executor node /app/scripts/clone-sandbox.mjs pack p9m-shop`. It says the copy's name.
1. Once all of them are copied, rename the volume in your runtime file, where it is mounted and under `volumes:`, then `docker compose restart docker-filter p9m p9m-executor`. Running sandboxes may fall asleep with that; a visit wakes them.
1. As root, in `data/executor/copies/<copy>/manifest.json` change `"suffix": "system"` to `"suffix": "tools"`. Leave the name of its `file`.
1. `docker compose exec p9m-executor node /app/scripts/clone-sandbox.mjs unpack <copy> shop2` makes a new sandbox with all the data, at addresses of its new name, and leaves it stopped. Check its apps' settings, start it, look whether everything is there, then delete the old one and the copy.

From 0.27 on `unpack` takes only `<copy>`: the server names the new sandbox.

[Copy a sandbox](https://csakaszamok.github.io/p9m/0.29/copy-sandbox/index.md) says what does not come along, and when its owner has to agree.

#### Every sandbox is made anew once

The containers of 0.25 mount files by their path on the host, which `docker-filter` refuses now. So at the first start of 0.26 `p9m-executor` makes every sandbox anew: those that run first, then the sleeping ones; one in deep sleep only gets a new file. Its data, address, keys and settings stay, and a sandbox that slept sleeps again. A newer image comes in the same step.

- **How long:** one after another. A running sandbox is away for about as long as a restart (measured once, on GitHub's runner: 5 seconds for a small sysbox one, 6 with a host folder, 12 when `p9m-executor` was killed in the middle of it; as long as its programs take to stop and start. Kata and qemu are not measured. An image is pulled while it still runs); its visitors see the waiting page. With 100 running ones the round takes a quarter of an hour or more. Backups go on meanwhile. `docker compose logs -f p9m-executor` counts along (`[subpaths]`).
- **Meanwhile** the console works. Whoever starts or restarts a sandbox does not wait for its turn: it is made anew by that start. Its settings can be changed after its turn.
- **One that could not come back is not touched:** it has a [host folder](#host-folders-behind-a-symbolic-link) that is gone, behind a link, with a disk below it, or [not taken any more](#a-wide-host_mount_roots), or one of its own files is missing; or its `docker-compose.yml` was changed by hand into something `docker-filter` lets no sandbox have (a service of your own, a host name, a command, a port), or it is on a custom or the removed `dind` runtime; or it is a `sysbox-vm` one whose system folders could not be copied. It runs on in its old containers, sleeps and wakes. The console shows why at the sandbox, to its owner too, and the log names it at every start. Put that right, then **Sleep** and **Wake** it; unmounting the folder does both.
- **What goes with the old containers:** what was changed outside a sandbox's volumes, as at every deep sleep or new image. On sysbox, Kata and qemu only `/opt`, `/root`, `/home`, `/srv` and Docker's data are volumes: packages installed with `apt` and changes in `/etc`, `/usr` and `/var` are lost. Before you upgrade, note them or put them into a script in `/root`. A sysbox-vm sandbox keeps them.
- **A `sysbox-vm` sandbox is away longer:** what it changed in `/etc`, `/usr`, `/var` and `/opt` is copied into a volume while it is stopped, then compared, and only then are the old containers removed ([how](https://csakaszamok.github.io/p9m/0.29/sysbox-vm-system-folders/#the-move-of-a-sandbox-made-by-0237-to-025)). That takes as long as reading those files three times and writing them once; the log says how much it is. Measured once, on GitHub's runner: 8 seconds with 603 MB, the copy made twice since `p9m-executor` was killed during the first. **It needs twice that much free on the disk**, and the image the sandbox was made from (pulled if it is not there). Without either the sandbox runs on as it is, and says why; restart it once that is put right.
- **Power cut, or `p9m-executor` stopped half way:** it goes on at its next start, and a sandbox that ran runs again.
- **One started with `docker start` moments before the upgrade** may stay asleep after it: the upgrade restarts Sablier, which stops every sandbox it has no session for yet. A visit or **Wake** starts it; one that never sleeps starts by itself.
- **A `sysbox-vm` sandbox that was not moved** takes no backup back in place: that is refused before anything of it is saved or stopped. Move it first (**Sleep**, then **Wake**), or restore the backup as a new sandbox.
- **Do not put an older `docker-compose.yml` of a sandbox back.** It names the folders of before the move, which may be older than what the sandbox wrote since.

**A copy of an install, started on the same Docker while the original runs,** has sandboxes of the same names, so making them anew would take the original's containers away. `p9m-executor` sees that, migrates nothing, makes no backup (it would stop the original's sandboxes) and says so in its log and at those sandboxes. If the copy takes the original's place, stop the original (`docker compose -p <its project> stop`), then run `docker compose restart p9m-executor` in the copy. To run both, move the copied sandboxes out of the copy's `opt/sandboxes` and give it a `SANDBOX_PREFIX` of its own. Do not use those sandboxes from the copy meanwhile: Wake, Sleep and Delete there act on the original's containers. This is seen only of a copy with a compose project of its own: in a folder of the same name (or with the same `COMPOSE_PROJECT_NAME`) the copy's `docker compose up` replaces the original's own containers, so give its folder another name first.

**Never run `docker volume prune -a`** (or `docker system prune -a --volumes`) on a server with sandboxes: it deletes the data of those in deep sleep ([why](https://csakaszamok.github.io/p9m/0.29/sysbox-vm-system-folders/#where-the-files-are)).

**Do not rename the install folder or the compose project** of an install with `sysbox-vm` sandboxes, or set `COMPOSE_PROJECT_NAME=<the old name>` in `.env`: their system folders are named after it, and under another name they do not start ([why](https://csakaszamok.github.io/p9m/0.29/sysbox-vm-system-folders/#limits)).

If you **move the install folder** (or change `HOST_SANDBOXES_DIR`) from 0.26 on, all sandboxes with containers are taken down at the next start and made anew one after another: Docker keeps the old place as long as any container uses it.

#### A wide HOST_MOUNT_ROOTS

`HOST_MOUNT_ROOTS` no longer takes `/`, nor an entry that is, holds or is inside `opt/sandboxes`, Purgatorium's own folder, a local `BACKUP_REPOSITORY`, or Docker's or containerd's folder. With Purgatorium in `/srv/p9m` that is `/srv`: whoever may write to a mounted folder in there could put a link into it that leads to Purgatorium's `.env`. The entry is ignored, and the logs of `p9m-executor` and `docker-filter` say so.

**Before you upgrade, name the folders themselves**, e.g. `HOST_MOUNT_ROOTS=/srv/media,/srv/projects`. `check-host.sh` names the entry, and the folders that are mounted from it now. A sandbox with a folder that no entry covers runs on with it in its old containers. It does not go into deep sleep, does not wake from one, and its other settings cannot be changed, until the folder is named or unmounted.

#### Host folders behind a symbolic link

A host folder you mount into a sandbox is looked up inside the folder of `HOST_MOUNT_ROOTS` that holds it. A symbolic link on the way that leads out of that folder, or that is an absolute path, worked until now and is refused from 0.26 on; a relative link that stays inside still works. `check-host.sh` names the sandboxes that mount such a folder: unmount it on the sandbox's **Resources** tab and mount the folder the link leads to, at or under a folder of `HOST_MOUNT_ROOTS`.

A folder with a disk mounted somewhere below it (`/srv/media`, with a disk at `/srv/media/disk1`) is refused too: Docker would mount it without the disk, and the sandbox would write to the empty folder under it. Name that folder in `HOST_MOUNT_ROOTS` instead of the wider entry, and the other folders one by one: an entry is mounted whole, with its disks, and a folder of the list inside another one is mounted from the wider one. `check-host.sh` names these as well. A disk you mount below such a folder later is not seen by the sandbox.

The folders of `HOST_MOUNT_ROOTS` are mounted once for all sandboxes that use them. If you rename one on the host and make a new folder of the old name, sandboxes see the new one only after the last of them that uses it has stopped.

The same goes for `opt/sandboxes`: mount a disk at it, not below it. One mounted below it later is not noticed until `p9m-executor` restarts, and until then a backup can leave out the files on it.

#### A disk of its own for Purgatorium

If Purgatorium's folder is on one, or a folder of `HOST_MOUNT_ROOTS`, **it must be mounted before Docker starts.** Docker looks a sandbox's files up at every start, tries once, and leaves the sandbox stopped if they are not there. With the disk in `/etc/fstab`, let Docker wait for it: `sudo systemctl edit docker`, then these two lines with your own path, and `sudo systemctl daemon-reload`:

```
[Unit]
RequiresMountsFor=/srv/p9m
```

If it came up after Docker all the same: mount it, then `docker compose restart docker-filter p9m p9m-executor`, which starts the sandboxes that ran.

#### A sandbox that does not start for one of its files

One that says `a file of the sandbox was replaced by a link` (or that one is missing) was refused by Docker, and a visit does not start it again. Put the file or folder back, for example from a backup, then press **Wake**. If you did not put the link there yourself, somebody who can write in `opt/sandboxes` did: look into that first.

#### Containers of your own on Purgatorium's Sablier

Only if you gave one `sablier.enable` labels yourself. `docker-filter` now lets Sablier start and stop the containers of sandboxes only, since whoever breaks into the web service can ask Sablier for any. Yours stays as it is, running or stopped: a request no longer wakes it, and Sablier can no longer stop it. `docker compose logs docker-filter` shows `refused sablier POST /containers/<name>/start: whose: container`. Run a Sablier of your own for them. Until then `DOCKER_RULES=report` in `.env` and `docker compose up -d` let it through, but that turns off the refusals for Purgatorium's own calls too.

#### Owners with a `$` in their address

No others are touched. Releases before this one could take a sandbox of `a$b@example.com` for one of `a$$b@example.com`, another user:

- The first start takes the owner's own SSH keys out of these sandboxes once, since the other user's may be among them; `docker compose logs p9m-executor` names each. The keys given to one sandbox only and its generated key stay. The owner's come back when they add or delete a key on their SSH keys page.

- Backups of a deleted sandbox whose owner is recorded with `$$` may be either user's. Neither sees them on the Backups page any more, also when the address really has `$$`; the admin's overview still lists them. Once you know whose it is, bring it back on the server under its old name, with its backup id from `restore-backups.mjs list` and the address in single quotes:

  ```
  docker compose exec p9m-executor node /app/scripts/restore-backups.mjs restore <backup id> --owner='a$b@example.com' --old-server-is-gone
  ```

  Its name is nobody's until you [free it](https://csakaszamok.github.io/p9m/0.29/security/#a-removed-sandboxs-name-and-images), so do that first; it deletes the images pushed to the registry under that name. `--old-server-is-gone` is right when the backups are this server's own. After losing a server the same choice is asked for each such sandbox, and `restore --all` leaves them out.

## To 0.25.0: the web service with fewer rights

Download the new `docker-compose.yml` **first** (above), then `docker compose pull && docker compose up -d`. If `.env` sets `P9M_VERSION`, set it to `0.25` or `0.25.0`: the new file does not start with an older image.

**Look at these before you upgrade.** `docker-filter` now lets Purgatorium ask Docker only for what the shipped runtimes, the backups and the copies need ([Security](https://csakaszamok.github.io/p9m/0.29/security/index.md)). On most servers none of them applies, and nothing else is to be done by hand:

- **You have a runtime of your own** (a file in `runtimes/` that Purgatorium does not ship). Its sandboxes run on, but new ones, and those that wake from deep sleep, are refused when it has:
  - an image from another repository: mount your `runtimes` folder into `p9m`, `p9m-executor` and `docker-filter` ([how, with an example](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/#adding-a-runtime));
  - a `container_name` other than `${name}` (the `sandbox` service) or `${name}-<service>` (the others): change it in the runtime's file;
  - a volume or network with a `name:` that does not begin with `${name}_`: take the `name:` out of the runtime's file. An existing sandbox keeps its volume of that name, but its network is made anew after a deep sleep, and refused: change that one in the sandbox's own `docker-compose.yml` too;
  - a capability, a device, a host folder, or a file of the sandbox's folder that the shipped runtimes do not mount: set `DOCKER_RULES=report` in `.env` (refuses nothing, logs what it would refuse) or `off`. Either takes the protection away for everything Purgatorium asks Docker.
- **`backup/storage.env` has a name that could choose a program to run:** backups and restores fail until you remove it. `docker compose logs p9m-executor` names it at each start. Refused are `PATH`, `HOME`, `ENV`, `BASH_ENV`, `LD_*`, `RESTIC_PASSWORD_COMMAND`, `RESTIC_FROM_PASSWORD_COMMAND`, `RESTIC_REPOSITORY_FILE`, `RCLONE_*`, `AWS_CONFIG_FILE`, `AWS_SHARED_CREDENTIALS_FILE`, `GOOGLE_EXTERNAL_ACCOUNT_ALLOW_EXECUTABLES`, `SSH_ASKPASS*`, `SSH_SK_HELPER`, `SSH_PKCS11_HELPER`, `OPENSSL_*`. The storages' usual credentials pass. Instead of a password command use `BACKUP_PASSWORD`, instead of an AWS file `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`.
- **A sandbox has a [host folder](https://csakaszamok.github.io/p9m/0.29/web-ui/#host-folders) with Purgatorium's own files:** one that is, holds or is inside `opt/sandboxes`, Purgatorium's own folder (`.env`, `data/`, `certs/`), the local `BACKUP_REPOSITORY`, or Docker's or containerd's folder or socket (`/var/lib/docker`, `/var/lib/containerd`, `/run/docker.sock`, `/run/containerd`; so also `/var` and `/run`). It is no longer allowed. `docker compose logs p9m-executor` names each such sandbox at each start. It keeps the folder while its container stays, also through sleep, *Stop* and *Start*. Its container can no longer be made anew: it does not wake from deep sleep, and does not move to a newer image or behind its egress gateway. A visitor then sees only the waiting page; the reason is in the error of **Wake** (or `POST /sandboxes/:name/start`) and in the log of `p9m-executor`. Remove the folder on the sandbox's **Resources** tab, before or after; the sandbox's data stays. If it has more than one such folder, removing any of its folders removes them all; the page, the API's answer and the audit log name the others. If you also moved the install folder, put the sandbox into deep sleep before you remove the folder, then restart Purgatorium. A wide `HOST_MOUNT_ROOTS` may stay until 0.26 ([more](#a-wide-host_mount_roots)): with `/srv` and Purgatorium in `/srv/p9m`, `/srv/media` can still be mounted, `/srv` and `/srv/p9m/data` cannot.
- **Your host's Docker has no seccomp** (`docker info --format '{{.SecurityOptions}}'` does not name it): no backup, restore or copy is made, and the error says why. Docker's own packages have it.

What changes:

- **A `docker-compose.yml` from before 0.24.0 (without `p9m-executor`) is refused.** With it `p9m` only writes what to do in its log (`docker compose logs p9m`), once a minute, and changes nothing in `data/`; `docker compose ps` may still call it healthy. Until the new file is there and `docker compose up -d` has run, running sandboxes run on only until their idle timeout is over, also those in use, and then stay asleep: nothing renews their time or wakes them (only one that never sleeps runs on; one started moments before may be stopped at once). Meanwhile there is no web UI, API, SSH, TCP or Docker address and no registry sign-in; the sandboxes' apps do not answer (Traefik asks Purgatorium who may open them); a sandbox behind its [gateway](https://csakaszamok.github.io/p9m/0.29/egress/index.md) opens no new outgoing connection and resolves no name. Nothing is lost: with the new file they wake again at the next visit. To go back instead, set `P9M_VERSION` in `.env` to the version you had, then `docker compose up -d`.
- **Coming from 0.23 or older:** go [to 0.24](#to-0240-the-executor-the-web-service-without-docker) first, one minor version at a time.
- **Five files in `data/` are no longer read:** `backup-repositories.json`, `backups-deleted.json`, `backup-upkeep.json`, `disk-usage.json` and `registry-gc.json` (0.24.0 copied them to `data/executor`). Purgatorium does not delete them. You may.
- **The web service's container is read-only now** but for `data/`, `dynamic/` and `/tmp`, and has two capabilities instead of Docker's default set. If you mounted something of your own into `p9m` that it writes, it still can; anything else it wrote in its container is refused.
- **It can run without root:** `WEB_USER=10001:10001` in `.env`, then `docker compose up -d` ([Security](https://csakaszamok.github.io/p9m/0.29/security/#the-web-service)). `WEB_USER=0:0` and `docker compose up -d` goes back. The default stays `0:0` in this release; from the next one the web service runs without root only, and a `WEB_USER=0:0` line must then be removed. So try it now.
- **A new one-shot service, `p9m-web-data`,** gives the web its files before each start, without root also a copy of the certificate in `certs/` (in the new volume `p9m_certs`; `certs/` itself is not changed). So after a renewal run `docker compose up -d`, then `docker compose restart traefik p9m` ([HTTPS](https://csakaszamok.github.io/p9m/0.29/https/index.md)). If `docker compose up -d` says it `didn't complete successfully`, `docker compose logs p9m-web-data` says why (a `WEB_USER` it does not know).
- **The sandboxes' folders** become `0750` with the group `10001` (they were `0700`), with either `WEB_USER`. If your host has a group with that id and users in it, `check-host.sh` warns: they could read them.

## To 0.24.0: the executor, the web service without Docker

Purgatorium's Docker work moves out of the web service (`p9m`) into a new service, `p9m-executor`, which the web reaches through a socket only: the web service holds no Docker access any more and mounts the sandboxes' folders read-only ([Security](https://csakaszamok.github.io/p9m/0.29/security/#the-executor)).

- **The new `docker-compose.yml`** (the download above) adds `p9m-executor` and the volumes `p9m_executor` and `docker_filter_executor`, and drops `docker_filter_p9m`. `docker compose up -d` recreates `p9m`, `docker-filter` and the services that wait for it (Traefik, Sablier, the registry). Running sandboxes keep running.
- **`P9M_VERSION` in `.env`**, if it is set: `0.24` or `0.24.0`. The new `docker-compose.yml` does not start with an older image, which has no executor.
- **The settings stay in `.env`**; the compose file gives each service the ones it uses: the backup settings no longer go to `p9m`, nor does `DOCKER_RULES` (`docker-filter` and `p9m-executor` have it), and the sign-in secrets go to `p9m` only ([Configuration](https://csakaszamok.github.io/p9m/0.29/configuration/#which-service-gets-which)).
- **The admin scripts** (`clone-sandbox.mjs`, `restore-backups.mjs`, `export-app.mjs`, `export-compose.mjs`) run in `p9m-executor`: `docker compose exec p9m-executor node /app/scripts/…`. They reach the web on a socket in the new `p9m_web` volume, so `p9m` must be running; in `p9m` they no longer work (no Docker there). `verify-audit.mjs` still runs in `p9m` for the web's log, and in `p9m-executor` for its own (`/app/data/executor/audit`).
- **`data/executor`** (create it with `mkdir -p data/executor` if `setup.sh` did not) holds the executor's files. Before it starts, a one-shot service, `p9m-executor-data` (it alone reads `data/`, read-only, with no network), copies `backup-repositories.json`, `backups-deleted.json`, `backup-upkeep.json`, `disk-usage.json` and `registry-gc.json` there from `data/`, and keeps the originals. A file there it cannot read stops the start (`docker compose logs p9m-executor-data` names it): fix its owner or mode, then `docker compose up -d`. Folders made by the scripts in `data/copies` and `data/exports` move by hand: `mv data/copies data/exports data/executor/`.
- **The old `docker-compose.yml` still works** with 0.24.x, as before, but with a warning in the log every hour, on every admin page, and in `check-host.sh`; 0.25.0 refuses to start with it.

## To 0.23.4: the gateway image `p9m-egress:0.3.0`

From 0.23.3 nothing is to be done. The gateways' image is now `ghcr.io/csakaszamok/p9m-egress:0.3.0`: it lets ping out to the addresses an admin allowed ping to ([Ping](https://csakaszamok.github.io/p9m/0.29/egress/#ping-the-admin)), and so forwards packets: it turns forwarding on itself for its two network devices once its rules are in (`net.ipv4.ip_forward` stays `0`); what else it lets through is the same, and with no ping entry it forwards nothing. At Purgatorium's first start every sandbox's gateway is made anew once on it (pulled once): its open outgoing connections drop; the sandboxes themselves are not made anew, and a running one runs on. A sleeping sandbox's gateway is made anew stopped; a deep-sleeping one only gets its compose file rewritten. A held sandbox is moved at the next start, a locked one once it is unlocked; one of them started before that gets its gateway on the new image at that start. From 0.23.2 or before: read 0.23.3's note too.

## To 0.23.3: the gateway image `p9m-egress:0.2.0`

From 0.23.2 nothing is to be done. The gateways' image is now `ghcr.io/csakaszamok/p9m-egress:0.2.0`: it notes what its rules drop (ping, UDP other than DNS, other protocols), which a sandbox's **Outgoing** tab now lists ([Outgoing traffic](https://csakaszamok.github.io/p9m/0.29/egress/#allowing-an-address-the-owner)); what it lets through is the same. At Purgatorium's first start every sandbox's gateway is made anew once on it (pulled once): its open outgoing connections drop; the sandboxes themselves are not made anew, and a running one runs on. A sleeping sandbox's gateway is made anew stopped; a deep-sleeping one only gets its compose file rewritten. A held sandbox is moved at the next start, a locked one once it is unlocked; one of them started before that gets its gateway on the new image at that start. Until its gateway is on the new image, a sandbox's tab lists nothing dropped. Its Envoy configuration is written anew at the same time: an open connection is listed under where the sandbox talked to when it connects, not when it closes. From 0.23.0 or 0.23.1: read 0.23.2's note too.

## To 0.23.2: the gateway image `p9m-egress:0.1.0`

From 0.23.0 or 0.23.1 nothing is to be done. The gateways' image goes by a version of its own from now on: it is `ghcr.io/csakaszamok/p9m-egress:0.1.0` (the same gateway as `1.0.0`, which stays published for 0.23.0 and 0.23.1). At Purgatorium's first start every sandbox's gateway is made anew once on it (pulled once): its open outgoing connections drop; the sandboxes themselves are not made anew, and a running one runs on. A sleeping sandbox's gateway is made anew stopped; a deep-sleeping one only gets its compose file rewritten. A held sandbox is moved at the next start, a locked one once it is unlocked; one of them started before that gets its gateway on the new image at that start.

## To 0.23.0: outgoing traffic through a gateway

**Read this before you upgrade.** From 0.23.0 everything a sandbox sends out goes through a gateway beside it, and is let out only as its rules say ([Outgoing traffic](https://csakaszamok.github.io/p9m/0.29/egress/index.md)).

- **Docker Engine 25.0 or newer is required: update Docker first, or the firewall stays off (a warning says so).** On an older engine Purgatorium starts without it: no sandbox gets a gateway and nothing is moved, and the warning in its log at each start names the version it found.

- **Every sandbox is made anew once**, at Purgatorium's first start of 0.23.0, as earlier network changes were: running programs stop and a running sandbox starts again at once (the containers in it start again only if they have a restart policy), a sleeping one stays asleep, a deep-sleeping one only gets its files rewritten. Volumes and files are kept. **Each sandbox now takes its own `/28` from `SANDBOX_SUBNET_POOL`** (default `10.213.0.0/16`; until now only Kata sandboxes did): that range must not overlap Docker's address pools (`default-address-pools`, `10.64.0.0/12` as the install guide sets them), which `check-host.sh` checks. A sandbox whose image is older than foxglove 0.15.0 moves to its runtime's foxglove 0.15.0 image (`ghcr.io/csakaszamok/foxglove:0.15.0-sysbox`, `-sysbox-vm`, `-kata`, `-qemu`), which takes its route from the gateway. If it fails, the sandbox is put back as it was, and it is tried again at the next start.

- **Existing sandboxes go to monitor mode, with private addresses open:** what works today goes on working, but for the never list, UDP other than DNS, and ping. Their **Outgoing** tab shows where each talks to; switching one to block mode ends the open private addresses.

- **New sandboxes start in block mode:** only the base list gets out until the owner allows more. The admin can change the mode for new sandboxes on **Settings → Outgoing traffic**.

- **UDP (other than DNS) and ping stop working** in every sandbox behind a gateway. For a sandbox that needs them, an admin opens its **Outgoing** tab and clicks **Firewall off**: nothing it sends out is then filtered (its containers are made anew once more). **Firewall on** brings it back.

- **To keep everything as it was**, set `EGRESS_FIREWALL=off` in `.env` before the upgrade: no sandbox gets a gateway. Set later, at the next start every gateway is taken out again (the rules are kept for when it is turned back on).

- **What the upgrade leaves out:** a sandbox on a custom runtime (unless its compose file has a gateway), one left from the removed `dind` runtime, and one whose image cannot move to foxglove 0.15.0 on this host get no gateway; their panel says they are not filtered, and everything they send gets out. A held sandbox (a backup or a copy under way) is moved at the next start, a locked one once it is unlocked, one being created or deleted at the next start.

- **Every gateway's configuration is written again at each start** of Purgatorium; a gateway whose configuration changed is restarted, which cuts its open connections.

- **The new `docker-compose.yml` is needed.** It adds the network `egress-net` and three settings. With the old file Purgatorium works as before (until 0.24.x), without the firewall, and says so in its log at each start. If you edit your own `docker-compose.yml`, add these lines to the `p9m` service's existing `environment:`:

  ```
        EGRESS_FIREWALL: ${EGRESS_FIREWALL:-on}
        EGRESS_NET: ${EGRESS_NET:-10.214}
        HOST_ADDRESSES: ${HOST_ADDRESSES:-}
  ```

  and these under its existing `networks:`, beside the ones it has (`default`, `traefik-net`, `sablier-net` stay):

  ```
        egress-net:
          ipv4_address: ${EGRESS_NET:-10.214}.0.2
  ```

  and to the file's `networks`:

  ```
    egress-net:
      name: egress-net
      ipam:
        config:
          - subnet: ${EGRESS_NET:-10.214}.0.0/16
            gateway: ${EGRESS_NET:-10.214}.0.1
  ```

- **Set `HOST_ADDRESSES`**: the host's own addresses, which only an admin lets a sandbox reach. Purgatorium learns them only from this setting: without it, an owner can allow the host's public address like any other. `bash setup.sh` in the install directory fills it in from the host's interfaces (it keeps every value you set); add a public address that no interface has (behind NAT) by hand. While it is empty, Purgatorium warns at each start.

- **Run `./check-host.sh`** in the install directory before and after: the gateways need Docker Engine 25.0 or newer; it checks that `egress-net`'s range (`EGRESS_NET`, default `10.214.0.0/16`) is free on this host, that the host can make the sandboxes' `macvlan` networks, and `HOST_ADDRESSES`. If `10.214` is taken (a VPN, a LAN), set `EGRESS_NET` to a free `10.x` in `.env` before the upgrade. **Set it before Purgatorium's first start of 0.23.0; changing it later is not supported** (every gateway's address is fixed in its sandbox's compose file); Purgatorium warns at start when a gateway's address is outside it.

- **If Docker does not answer at Purgatorium's start**, the firewall is not taken as off: no sandbox is made (`503`) until Purgatorium is restarted once Docker answers, and its log says so ([the three states](https://csakaszamok.github.io/p9m/0.29/egress/#settings)).

## To Purgatorium without the Docker socket

Until now the Purgatorium container mounted the host's Docker socket, so a break-in into it was root on the host. From this release it reaches Docker through `docker-filter`, as Traefik and Sablier already do, and the filter reads what it asks for: no privileged container, no host folder but the listed ones, nothing done to containers that are not a sandbox's (see [Security](https://csakaszamok.github.io/p9m/0.29/security/index.md) for the rules and for what they do not cover).

**The new `docker-compose.yml` is needed**: download it as above, then `docker compose pull && docker compose up -d`. If `.env` sets `P9M_VERSION`, set it to that release or a later one (or `0.21`, `latest`) before you use the new file: an older image's filter has no socket for Purgatorium, so `docker-filter` would not turn healthy and Purgatorium, Traefik and Sablier would wait for it. Nothing has to change in `.env`, and no sandbox is recreated; Purgatorium, `docker-filter`, Traefik and Sablier are recreated once (a few seconds without the web interface and the apps' addresses; open terminals drop).

With the old file everything works as before (until 0.24.x), without the protection: Purgatorium warns in its log at each start, and `check-host.sh` lists it.

If something that worked is now refused, the message names the rule (`docker-filter: refused: ...`, also in `docker compose logs docker-filter`), and nothing was changed by the refused call. `DOCKER_RULES=report` in `.env` and `docker compose up -d` lets everything through again and logs what would have been refused; please [report](https://github.com/csakaszamok/p9m/issues) such a line. Known cases:

- a [custom runtime](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/index.md) in `RUNTIMES_DIR` that asks for more than the built-in ones (a capability, a device, a host folder): use `report` or `off`;
- a sandbox left from the removed `dind` runtime: it sleeps and wakes, but after a deep sleep it cannot be made again, because it ran privileged. Export its app or archive it first, or use `off` while you move it;
- while the filter is down or being recreated, Purgatorium has no Docker: sandboxes keep running, creating, waking and terminals wait until it is back (`restart: unless-stopped`).

## To the Docker filter: Traefik and Sablier without the Docker socket

Until now Traefik and Sablier mounted the host's Docker socket, which is root on the host; Traefik is the container that faces the internet. The release that adds `docker-filter` takes it from both: they reach Docker through that new container, which lets each make only the few calls it needs and passes on no secrets (see [Security](https://csakaszamok.github.io/p9m/0.29/security/index.md)).

**The new `docker-compose.yml` is needed**: download it as above, then `docker compose pull && docker compose up -d`. If `.env` sets `P9M_VERSION`, it must name that release or a later one (or `0.21`, `latest`) before you use the new file: an older image has no filter in it, `docker-filter` would not start, and Traefik and Sablier wait for it. Nothing changes in `.env`, and no sandbox is recreated; Traefik and Sablier are recreated once (apps are unreachable for a few seconds).

With the old file everything works as before (until 0.24.x), without the protection: Purgatorium warns in its log at each start, and `check-host.sh` lists it.

## To the longer stop of the inner Docker

The release that gives a sandbox's inner Docker [up to 60 seconds to stop its containers](https://csakaszamok.github.io/p9m/0.29/sleep-wake/#cleaning-when-a-sandbox-falls-asleep), instead of 10, moves every `sysbox`, `kata` and `qemu` sandbox to foxglove 0.14.2 when Purgatorium starts, which **recreates each of them once**: its data stays, and a running one's apps are down for a few seconds. That one stop still runs on the old image, with the 10 seconds: if a sandbox runs a database that needs longer to stop, stop it by hand before the upgrade. `sysbox-vm` machines are not touched.

## To the sleep cleaning

The release that adds [cleaning a sandbox's inner Docker when it falls asleep](https://csakaszamok.github.io/p9m/0.29/sleep-wake/#cleaning-when-a-sandbox-falls-asleep) moves every sandbox to foxglove 0.13.2 when Purgatorium starts, which **recreates each sandbox once** (its data stays; a running one's apps are down for a few seconds). A stop can then take up to 90 seconds longer while the inner Docker cleans itself. `SLEEP_PRUNE=off` in `.env` keeps the old behaviour (no cleaning), though the longer time to stop stays. Set it before that start and every sandbox is recreated with it. Changed later, it reaches the sandboxes at Purgatorium's next start: asleep ones are recreated without being started, ones in deep sleep take it with their compose file, and a running one takes it at its next wake, so the stop before that wake still cleans (or not) as before. A server restore from backups (`restore-backups`) makes each sandbox anew, with the current image, stop time and setting.

## To 0.21.10: a private registry

Until now anyone who reached `registry.<domain>` could pull, without a login, a sandbox's image that passed the secret scan. Now pulling needs a login, **but `.env` usually still says otherwise**: earlier versions wrote `REGISTRY_PUBLIC_PULL=true` into it. Set it to `false`, download the new `docker-compose.yml`, and run `docker compose up -d`. While it is on, Purgatorium warns at each start.

Machines that pulled without a login then need `docker login registry.<domain>`, with a Purgatorium token as the password. To keep it open, leave `REGISTRY_PUBLIC_PULL=true`.

## To 0.14.0: the secure defaults

Purgatorium 0.14.0 no longer starts with open defaults. Before `docker compose up -d`, check `.env`:

- **`ADMIN_TOKEN`** must be set: `docker compose` refuses to start without it (the compose file had `abc123` as a fallback). `./setup.sh` fills in a random one; scripts and agents using the old token need the new one.
- **The API port `8081` listens on the host only.** If something on another machine called `http://<server>:8081` (a script, or docker clients getting registry tokens while `PUBLIC_URL` is empty), point it at `PUBLIC_URL` instead, or set `P9M_API_BIND=0.0.0.0` on a trusted network.
- **With OIDC on, set `OIDC_ALLOWED_DOMAINS` or `OIDC_ALLOWED_EMAILS`**, or nobody can sign in (`docker compose logs p9m-login` says why; before 0.26.0 Purgatorium does not start, and `docker compose logs p9m` says it). To keep letting anyone with an account at the provider in, set `OIDC_ALLOW_ANYONE=true`.

`./check-host.sh`, run in the install directory, lists what is still open.

## From a version before 0.12.0

Versions before 0.12.0 were released under the project's former name, and there is no upgrade from them: [install](https://csakaszamok.github.io/p9m/0.29/install/index.md) Purgatorium afresh, in a new directory called `p9m`. Nothing is carried over: sandboxes, archives, users, tokens and settings start empty, and the settings, labels and tokens of those versions are not read.
