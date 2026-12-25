# Install

No git clone is needed: every file comes from a GitHub release, and the image carries the rest.

Put it on a server (or VM) of its own, and keep to the release you installed until you choose to upgrade: part of its stack is still root on the host, and it is before 1.0 ([Where to run it](https://csakaszamok.github.io/p9m/0.26/security/#where-to-run-it)).

First check the machine; it changes nothing (give it the `HOST_DOMAIN` you plan to use):

```
curl -fsSL https://github.com/csakaszamok/p9m/releases/download/v0.26.1/check-host.sh | bash -s -- dev.example.com
```

Or download it, read it, then run it:

```
curl -fsSLO https://github.com/csakaszamok/p9m/releases/download/v0.26.1/check-host.sh
less check-host.sh
bash check-host.sh dev.example.com
```

On Windows, read [Docker Desktop](#windows-docker-desktop-and-the-qemu-runtime), or [Windows without KVM](https://csakaszamok.github.io/p9m/0.26/windows-vm/index.md), first.

Then, on a Linux host with Docker Engine 26.0 or newer, the compose plugin (Compose 2.26.0 or newer) and [sysbox](https://github.com/nestybox/sysbox) 0.7.0 or newer, better 0.7.2 ([why, and how to update](#update-sysbox); without sysbox no sandbox can be created, unless you use the [Kata runtime](#kata-containers-the-microvm-runtime) instead):

```
mkdir p9m && cd p9m
curl -fsSLO https://github.com/csakaszamok/p9m/releases/download/v0.26.1/docker-compose.yml
curl -fsSL https://github.com/csakaszamok/p9m/releases/download/v0.26.1/setup.sh | bash -s -- dev.example.com   # .env with your domain and random secrets
docker compose up -d
```

The directory must be called `p9m`: the compose project name comes from it. The commands name one release on purpose: what you run stays the same until you choose another, so a later release, or one somebody else managed to publish, does not reach your server by itself. The newest one is on the [releases page](https://github.com/csakaszamok/p9m/releases); change `v0.24.2` in each command to install another.

`check-host.sh` checks Docker and Docker Compose, sysbox (and, if you use it, Kata), the address pools (and that `SANDBOX_SUBNET_POOL` is outside them), ports, disk, registry access and what the [egress firewall](https://csakaszamok.github.io/p9m/0.26/egress/index.md) needs (a free range for `egress-net`, a test `macvlan` network, `HOST_ADDRESSES`), and changes nothing (its sysbox check runs one throw-away `alpine` container); with the `HOST_DOMAIN` you plan to use it also checks the DNS records and, if `certs/` has one, the certificate. Lines marked ✘ must be fixed first, ⚠ are worth reading. Run it again in the `p9m` folder once Purgatorium is set up: it then also checks the security of its `.env` and of the host (the API port, the admin's password sign-in, default secrets, an open OIDC sign-in, HTTPS, other open ports, the firewall, automatic updates, SSH passwords), marks each problem with **!**, and lists them all again at the end under *NOT SECURE*.

`setup.sh` works in the current directory: it creates `.env` from its release's `env.example` (the one beside `setup.sh`, if you downloaded both), sets `HOST_DOMAIN` to the domain you give it and `PUBLIC_URL` to `p9m.<domain>` (`https://` if `certs/` already holds a certificate, else `http://`: run it again with the domain after adding one; a `PUBLIC_URL` you set yourself is kept), fills in random secrets and the host's own addresses (`HOST_ADDRESSES`, for the [egress firewall](https://csakaszamok.github.io/p9m/0.26/egress/index.md)), creates `data/`, `opt/`, `certs/` and `dynamic/`, and prints the admin password and token. It keeps values you already set, so it is safe to run again. Without it: download `env.example` of the release as `.env` and set `HOST_DOMAIN`, `PUBLIC_URL` and the three secrets by hand.

`docker compose up -d` pulls the released image `ghcr.io/csakaszamok/p9m`. It carries the sandbox templates and runtimes, and the files the other services read: on every `up` the one-shot `p9m-init` service copies the Sablier themes, the error pages, the registry config and `dynamic/errors.yml` from it, so they always match the running version. Every image the server pulls for itself comes from ghcr.io, none from Docker Hub (whose pull limit a shared address runs out of): Traefik, Sablier and frps from their projects' own ghcr.io images, the registry, restic, socat and Alpine from copies under `ghcr.io/csakaszamok`, made with the digest of the original and renewed weekly ([`.github/mirror-images.txt`](https://github.com/csakaszamok/p9m/blob/main/.github/mirror-images.txt)). The apps in a sandbox still pull from wherever their compose file says, Docker Hub through the server's cache. To work on the code, see [CONTRIBUTING.md](https://github.com/csakaszamok/p9m/blob/main/CONTRIBUTING.md).

The stack runs Traefik v3.6 with the Sablier plugin, Sablier, a registry and Purgatorium itself: the web UI and API (`p9m`), the sign-in (`p9m-login`), what works on the host (`p9m-executor`, behind `docker-filter`) and what reads the sandboxes' own Docker (`p9m-inner`). The UI is at `http://p9m.<HOST_DOMAIN>` (by default `http://p9m.lvh.me`, which resolves to `127.0.0.1`), the API also on port `8081` of the host.

An app takes seconds to open the first time?

In Chrome, *Settings → Privacy and security → Security → Use secure DNS*: with "your current service provider" each new `*.lvh.me` name can wait for a slow or filtering resolver. Turn it off, or pick a provider such as Cloudflare (1.1.1.1).

Each sandbox's files (compose file, certificates, tunnel config) live in `opt/sandboxes/<owner>/<name>/` (one that was given as a [ready sandbox](https://csakaszamok.github.io/p9m/0.26/resources/#ready-sandboxes) stays in `opt/sandboxes/Pool/<name>/`), its archives in `opt/archive/<owner>/`; `<owner>` is `admin` or the user's sign-in e-mail.

> **Give the Docker daemon a larger address pool.** Every sandbox — sleeping ones included — keeps its own compose network until it is archived. Docker's default pools only allow about 30 networks; beyond that sandbox creation fails with `fully subnetted`. Set smaller subnets in the daemon config (`/etc/docker/daemon.json`, or Docker Desktop → Settings → Docker Engine) and restart Docker:
>
> ```
> { "default-address-pools": [ { "base": "10.64.0.0/12", "size": 28 } ] }
> ```
>
> A sandbox network needs only a handful of addresses, so `/28` subnets are enough: `10.64.0.0/12` holds 65536 of them (`10.10.0.0/16` would hold 4096). Pick a range your server's own networks do not use (see `ip route`). Changing the pools later leaves the networks made before as they are: list the old pool too, after the new one, so Docker never hands out its addresses twice.
>
> **traefik-net** is the exception: every running sandbox takes two addresses on it (its frps and socat), so on a `/28` only 4 sandboxes can run at once, and the next one starts without its tunnel (`no available IPv4 addresses on this network's address pools: traefik-net`). Give it its own subnet, outside the pools above, in a `docker-compose.override.yml` next to `docker-compose.yml` (Docker Compose reads it on its own, and it stays when you replace `docker-compose.yml` on an upgrade):
>
> ```
> networks:
>   traefik-net:
>     ipam:
>       config:
>         - subnet: 10.11.0.0/20
> ```
>
> On a server already running, the network must be made again: take Purgatorium and the sandboxes' containers down (their data stays: they wake as from a deep sleep), remove the network, and start Purgatorium again (`p9m-` in the second line is what the sandboxes' names begin with: your `SANDBOX_PREFIX`, if you set one):
>
> ```
> docker compose down
> for p in $(docker ps -a --format '{{.Label "com.docker.compose.project"}}' | sort -u | grep '^p9m-'); do docker compose -p "$p" down; done
> docker network rm traefik-net
> docker compose up -d
> ```
>
> `check-host.sh` tells how many sandboxes `traefik-net` has room for.

## Windows: Docker Desktop and the `qemu` runtime

On Windows, Purgatorium runs on Docker Desktop (to try it, or for yourself: see the README's *Try it on your laptop*). There its sandboxes run under the [`qemu` runtime](https://csakaszamok.github.io/p9m/0.26/runtimes-templates/#the-qemu-runtime): each one a VM, in a container that is not privileged. Nothing needs to be installed besides Docker Desktop, but Docker Desktop must have KVM. Check, in PowerShell, Git Bash or WSL:

```
docker run --rm --device /dev/kvm alpine ls -l /dev/kvm
```

A line for `/dev/kvm` means it works: with `DEFAULT_RUNTIME=auto` (the default) and an `ALLOWED_RUNTIMES` that allows `qemu` (empty, the default, does), new sandboxes are `qemu` ones. An error (no such device) means KVM is not available. What it takes:

- Docker Desktop on the WSL 2 engine (*Settings → General → Use the WSL 2 based engine*), which is the default;
- virtualization turned on in the machine's firmware (BIOS or UEFI: Intel VT-x or AMD-V);
- nested virtualization in WSL 2, on by default on Windows 11 (`nestedVirtualization=true` under `[wsl2]` in `%UserProfile%\.wslconfig`; Windows 10 does not have it). After changing it, run `wsl --shutdown` and start Docker Desktop again.

Without KVM, Purgatorium says so at start, in its log and on the runtime picker, and no sandbox can be created on Docker Desktop: the privileged `dind` runtime, which ran there, was removed. Run Purgatorium in a Linux virtual machine instead: [Windows without KVM](https://csakaszamok.github.io/p9m/0.26/windows-vm/index.md) makes one with Multipass and a ready file, step by step. In a VM of your own (VirtualBox, VMware, Hyper-V), install Docker Engine and sysbox and follow the Linux steps above. Sysbox needs no KVM.

An `.env` that sets `ALLOWED_RUNTIMES` itself (`sysbox,dind` on earlier Windows installs) keeps it: replace `dind` with `qemu` (`ALLOWED_RUNTIMES=sysbox,qemu`) and run `docker compose up -d`. A sandbox made with `dind` earlier keeps running as it is, privileged, and gets no more updates (Purgatorium names it in its log at start): its inner Docker's data does not move to `qemu`. To move its work to a new sandbox, [export its app](https://csakaszamok.github.io/p9m/0.26/export-app/index.md) or archive it: a backup or a copy of a `dind` sandbox can only be restored into itself, not as a new sandbox.

## Update sysbox

Purgatorium needs sysbox 0.7.0 or newer; **use 0.7.2**, the version its tests run on. It closes ways for root in a sandbox to write to what is mounted read-only into it ([GHSA-2m3j-rq9r-wgjr](https://github.com/nestybox/sysbox/security/advisories/GHSA-2m3j-rq9r-wgjr), [GHSA-j5mr-7rj2-7p5x](https://github.com/nestybox/sysbox/security/advisories/GHSA-j5mr-7rj2-7p5x)) and to get at files of the host through symbolic links ([GHSA-x9jv-fw95-9w3q](https://github.com/nestybox/sysbox/security/advisories/GHSA-x9jv-fw95-9w3q)). `sysbox-runc --version` says what a server has, and `check-host.sh` warns below 0.7.2.

On a running server (x86_64, Ubuntu or Debian), in the `p9m` folder, and not while a backup runs. sysbox can be replaced only while no container uses it, so **every sandbox and Purgatorium itself are down between steps 2 and 3**. Plan half an hour (an estimate for a server with many sandboxes), and tell your users.

**1. Get ready.** Everything still runs. This downloads the package, checks it, and writes into Docker's settings the address its bridge has now (`bip`), if it is not there; Docker is not restarted, and nothing changes for it:

```
curl -fsSLO https://github.com/nestybox/sysbox/releases/download/v0.7.2/sysbox-ce_0.7.2.linux_amd64.deb
echo "50cde0e1124c2f028792ca66ab6b3949730ec38768dca1ef93d669802275ddd9  sysbox-ce_0.7.2.linux_amd64.deb" | sha256sum -c -
sudo cp /etc/docker/daemon.json /etc/docker/daemon.json.before-sysbox
sudo jq --indent 4 --arg bip "$(ip -4 -o addr show docker0 | awk '{print $4; exit}')" '{bip: $bip} + .' /etc/docker/daemon.json > daemon.json.new && sudo cp daemon.json.new /etc/docker/daemon.json
grep -E '^ +"(bip": "[0-9]|default-address-pools")' /etc/docker/daemon.json
```

Go on only if the second line said `OK` and the last one shows **two** lines, `bip` and `default-address-pools`. With one of them missing, sysbox's installer wants to restart Docker, and refuses to install while there is any container at all, stopped ones too.

**2. Stop** Purgatorium, then the sandboxes. Nothing is removed. A sandbox may take up to 3 minutes to stop, all of them at about the same time. In the second line `p9m-` is what their names begin with: put your `SANDBOX_PREFIX` there if you set one.

```
docker compose stop
docker ps --format '{{.ID}} {{.Label "com.docker.compose.project"}}' | awk '$2 ~ /^p9m-/ {print $1}' | xargs -r docker stop
docker ps -q | xargs -r docker inspect -f '{{.HostConfig.Runtime}} {{.Name}}' | grep sysbox-runc
```

The last line must show nothing: a container it names still runs on sysbox, so stop it too (`docker stop <name>`).

**3. Replace sysbox** and start Purgatorium:

```
sudo NEEDRESTART_MODE=l apt-get remove -y sysbox-ce
sudo NEEDRESTART_MODE=l apt-get install -y ./sysbox-ce_0.7.2.linux_amd64.deb
sysbox-runc --version
systemctl is-active sysbox-mgr sysbox-fs
docker compose up -d
```

It must say version 0.7.2 and `active` twice. If one is not active: `sudo systemctl restart sysbox`, and look again.

**What has to be stopped, and what not.** Only containers that run on sysbox must be stopped, and Purgatorium, which would wake the sandboxes meanwhile. No container has to be removed: the `docker rm` in sysbox's own instructions, and in its installer's message, is for a Docker that has to be restarted, which step 1 avoids. Your other containers run on. Use `remove`, not `purge`, which takes sysbox out of Docker's settings, and do not delete the user `sysbox`.

**What comes back.** Purgatorium, by the last command. A sandbox that never sleeps is started by Purgatorium by itself within some minutes. Every other one is asleep, and wakes as always: at a visit to one of its addresses, by SSH or with **Start**. The containers in a sandbox start again only if they have a [restart policy](https://csakaszamok.github.io/p9m/0.26/sleep-wake/index.md). Another container of yours on sysbox that you stopped is yours to start.

If it does not work with the new version, step 3 with the older version's package goes back.

## Kata Containers, the microVM runtime

For code you do not trust, the `kata` runtime puts each sandbox in its own VM ([Security](https://csakaszamok.github.io/p9m/0.26/security/#the-kata-runtime-a-vm-per-sandbox)). It is optional and off by default. What it needs:

- **A host with KVM** (`/dev/kvm`), x86_64, kernel 5.8 or newer: a bare-metal server, or a cloud VM with nested virtualization. A plain VPS such as Hetzner Cloud has no KVM and cannot run it; there, use sysbox.
- **Kata 4.3.1** with Cloud Hypervisor (or QEMU), set up for Purgatorium. Do not install Kata by hand: run the script from the release (from a clone, `sudo scripts/install-kata.sh` is the same); it changes the host:

```
curl -fsSLO https://github.com/csakaszamok/p9m/releases/download/v0.26.1/install-kata.sh
less install-kata.sh
sudo bash install-kata.sh            # --hypervisor clh|qemu (default clh), --yes to allow stopping running containers
```

The script downloads Kata 4.3.1, adjusts its hypervisor configuration (VM sizing, the virtiofsd options that drop the capabilities to create device nodes and file capabilities, locked-down annotations), registers the `kata` runtime in `/etc/docker/daemon.json`, mounts Docker's data root and `/var/lib/containerd` `nosuid,nodev` (an `/etc/fstab` self-bind mount, so a setuid file or device node a sandbox writes is inert on the host), and sets `/run/kata-containers` to `0750`. It is safe to run again. Docker is restarted only when something changed, and with containers running only if you pass `--yes` (the script stops without it): they stop for the restart.

Then allow the runtime in `.env` and recreate Purgatorium: `ALLOWED_RUNTIMES=sysbox,kata`, and `DEFAULT_RUNTIME=kata` on top of that if new sandboxes should use it by default (`DEFAULT_RUNTIME=kata` alone does not allow it: every create without a runtime would be refused). Kata sandboxes also take their own address range, `SANDBOX_SUBNET_POOL` (default `10.213.0.0/16`, one `/28` per sandbox), which must not overlap the host's Docker address pools ([Configuration](https://csakaszamok.github.io/p9m/0.26/configuration/index.md)). `check-host.sh` has a Kata section that checks all of this, including a test run.

**Docker's volumes on a separate disk.** A filesystem mounted under the data root or `/var/lib/containerd` (`/var/lib/docker/volumes` on a disk of its own, say) keeps its own mount options, so the data root's self-bind does not harden it. The script carries such a mount along when it is `nosuid,nodev` itself, and refuses before it changes anything when it is not: add `nosuid,nodev` to that mount's own options in `/etc/fstab`, remount it (`sudo mount -o remount,nosuid,nodev /var/lib/docker/volumes`) and run the script again. Do not put `nosuid` on the root filesystem `/`: it breaks `sudo` and `su`. If the mounts it lists belong to running containers, stop those and run it again. When the data root is itself a filesystem of its own already mounted `nosuid,nodev`, no self-bind is added for it. `check-host.sh` checks the data root, `volumes` and `overlay2` separately for the same reason.

**On a host that also runs sysbox sandboxes**, the `nosuid,nodev` data root also disables setuid programs in their `/opt`, `/home`, `/root` and `/srv` volumes. `check-host.sh` says so as information; if you need setuid there, give the Kata sandboxes their own host.

> **Before exposing Purgatorium publicly**, set `ADMIN_TOKEN`, `SESSION_SECRET` and `ADMIN_PASSWORD` to real secrets (`setup.sh` does). `docker compose` does not start without an `ADMIN_TOKEN`; the `.env.example` placeholders are only meant for local dev and the e2e scripts: the login service (`p9m-login`) logs a startup warning while one is in effect, and refuses to start with an `https://` `PUBLIC_URL`. The direct API port `8081` listens on the host only (`P9M_API_BIND`), and OIDC needs `OIDC_ALLOWED_DOMAINS` or `OIDC_ALLOWED_EMAILS` (see [Configuration](https://csakaszamok.github.io/p9m/0.26/configuration/index.md)).

All settings: [Configuration](https://csakaszamok.github.io/p9m/0.26/configuration/index.md). For HTTPS: [HTTPS](https://csakaszamok.github.io/p9m/0.26/https/index.md).
