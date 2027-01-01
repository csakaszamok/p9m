# Install

No git clone is needed: every file comes from a GitHub release, and the image carries the rest. For yourself, or to try it: [on your own computer](#on-your-own-computer), with Windows. For a team, or on Linux: [on a server](#on-a-server).

## On your own computer

This is for **Windows with Docker Desktop**. One line installs it, starts it and opens the sign-in page. Only this computer can reach it. In PowerShell (not in PowerShell ISE):

```
irm https://github.com/csakaszamok/p9m/releases/download/v0.28.1/install.ps1 | iex
```

Rather look at the file before you run it? [Download it, check it, then run it](https://csakaszamok.github.io/p9m/0.29/verify/#the-install-line).

**What it needs:** Docker Desktop running, with Docker Engine 26.0.2 or newer and Compose 2.26.0 or newer. Podman and Rancher Desktop are refused.

**What it does:**

- **It asks before it sets up [gVisor](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/#the-gvisor-runtime)**, which keeps the sandboxes apart from your computer. That is the service `p9m-gvisor`, which is [root in Docker Desktop's VM](#windows-docker-desktop). After a no nothing is made, but with [KVM](#the-qemu-runtime-needs-kvm) it then offers `qemu` sandboxes in place of gVisor.
- **It makes the folder `p9m` in your home folder** (`%USERPROFILE%\p9m`), with `.env` and the compose files. For another place, name the folder it goes into, which has to exist: `$env:P9M_HOME = 'D:\data'; irm … | iex` makes `D:\data\p9m`.
- **It takes free ports.** If 80 is taken, it tries 8080, 8180 and 8280; for 443 it tries 8443, 8543 and 8643; for the API's 8081 it tries 8181 and 8281. All of them listen on `127.0.0.1` only. It looks at what Docker really opened after each start, and stops the services if other computers could reach them.
- **It shows the address, the user (`admin`) and the password.** The address is `http://p9m.lvh.me`, with the port if it is not 80. `lvh.me` and all its subdomains point to `127.0.0.1`, so there is no DNS to set up.

If it was cut short, the same line goes on from there. To answer yes to its questions, use `& ([scriptblock]::Create((irm …/install.ps1))) --yes`. It does not take over a folder that `setup.sh` made, nor a computer where another Purgatorium runs.

### The `p9m` command

The install leaves the command `p9m`. It is in your `PATH`, which a new PowerShell window knows, not the one you installed in. In a project's folder, use PowerShell for it and not the Command Prompt: [why](https://csakaszamok.github.io/p9m/0.29/local-folder/index.md).

| Command                    | What it does                                                                                                                                                     |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `p9m open`                 | starts Purgatorium if it does not run, and opens the sign-in page                                                                                                |
| `p9m sbx .`                | opens the folder you are in, in a sandbox of its own, with a terminal: [A folder of your computer](https://csakaszamok.github.io/p9m/0.29/local-folder/index.md) |
| `p9m start`                | starts it, and wakes the sandboxes that `p9m stop` put to sleep                                                                                                  |
| `p9m stop`                 | puts the running sandboxes to sleep, and stops it                                                                                                                |
| `p9m status`               | whether it runs, its address, how many sandboxes run and sleep, and whether a newer version is out (it asks GitHub)                                              |
| `p9m password`             | makes a new admin password, and signs everyone out                                                                                                               |
| `p9m ports <http> <https>` | takes other ports, as `p9m ports 8080 8443`. Fetch SSH settings and project links again afterwards: the old ones have the old ports                              |
| `p9m logs`                 | the services' logs, for a bug report. They name your sandboxes                                                                                                   |
| `p9m update`               | goes to the newest version, one minor version at a time, after a question (`--yes` answers it)                                                                   |
| `p9m uninstall`            | removes Purgatorium                                                                                                                                              |
| `p9m help`                 | this list                                                                                                                                                        |

**Updates** never come by themselves, and [there is no way back](https://csakaszamok.github.io/p9m/0.29/upgrading/index.md) to an older version. `p9m update` checks the new launcher against the release's `SHA256SUMS`, but not the signature of that file; [you can](https://csakaszamok.github.io/p9m/0.29/verify/#the-files).

**`p9m uninstall`** asks what becomes of your sandboxes. Enter keeps their files, in Docker's volumes and in the folder `p9m`, and a new install finds them. The word `delete` removes them too, and nobody can bring them back. Host folders you mounted stay in either case. Docker Desktop forgets gVisor at its next restart. A backup folder outside the folder `p9m` stays too, but the password that opens the backups is in `.env`: keep a copy.

It is the same Purgatorium as on a server, with the same admin password and the same rules. Settings are in `.env` in the folder `p9m` ([Configuration](https://csakaszamok.github.io/p9m/0.29/configuration/index.md)); after a change run `p9m start`.

## On a server

Put it on a server (or VM) of its own, and keep to the release you installed until you choose to upgrade: part of its stack is still root on the host, and it is before 1.0 ([Where to run it](https://csakaszamok.github.io/p9m/0.29/security/#where-to-run-it)).

First check the machine; it changes nothing (give it the `HOST_DOMAIN` you plan to use):

```
curl -fsSL https://github.com/csakaszamok/p9m/releases/download/v0.28.1/check-host.sh | bash -s -- dev.example.com
```

Or download it, read it, then run it:

```
curl -fsSLO https://github.com/csakaszamok/p9m/releases/download/v0.28.1/check-host.sh
less check-host.sh
bash check-host.sh dev.example.com
```

Then, on a Linux host with Docker Engine 26.0.2 or newer and the compose plugin (Compose 2.26.0 or newer), install [gVisor](#gvisor-on-a-linux-server), the runtime the sandboxes run on:

```
curl -fsSLO https://github.com/csakaszamok/p9m/releases/download/v0.28.1/install-gvisor.sh
less install-gvisor.sh
sudo bash install-gvisor.sh
```

[sysbox](#sysbox-for-sandboxes-with-a-busy-database) is optional, for sandboxes with a busy database. Without gVisor and sysbox no sandbox can be created, unless you use the [Kata runtime](#kata-containers-the-microvm-runtime) instead. Then:

```
mkdir p9m && cd p9m
curl -fsSLO https://github.com/csakaszamok/p9m/releases/download/v0.28.1/docker-compose.yml
curl -fsSL https://github.com/csakaszamok/p9m/releases/download/v0.28.1/setup.sh | bash -s -- dev.example.com   # .env with your domain and random secrets
docker compose up -d
```

The directory must be called `p9m`: the compose project name comes from it. The commands name one release on purpose: what you run stays the same until you choose another, so a later release, or one somebody else managed to publish, does not reach your server by itself. The newest one is on the [releases page](https://github.com/csakaszamok/p9m/releases); change the version in each command to install another.

`check-host.sh` checks Docker and Docker Compose, gVisor and sysbox (and Kata, if you use it), the address pools (and that `SANDBOX_SUBNET_POOL` is outside them), that the installed runtime programs are the released ones ([What you trust](https://csakaszamok.github.io/p9m/0.29/security/#what-you-trust)), ports, disk, registry access and what the [egress firewall](https://csakaszamok.github.io/p9m/0.29/egress/index.md) needs (a free range for `egress-net`, a test `macvlan` network, `HOST_ADDRESSES`), and changes nothing (its gVisor and sysbox checks each run one throw-away `alpine` container); with the `HOST_DOMAIN` you plan to use it also checks the DNS records and, if `certs/` has one, the certificate. Lines marked ✘ must be fixed first, ⚠ are worth reading. Run it again in the `p9m` folder once Purgatorium is set up: it then also checks the security of its `.env` and of the host (the API port, the admin's password sign-in, default secrets, an open OIDC sign-in, HTTPS, other open ports, the firewall, automatic updates, SSH passwords), marks each problem with **!**, and lists them all again at the end under *NOT SECURE*.

`setup.sh` works in the current directory: it creates `.env` from its release's `env.example` (the one beside `setup.sh`, if you downloaded both), sets `HOST_DOMAIN` to the domain you give it and `PUBLIC_URL` to `p9m.<domain>`, with [other ports](https://csakaszamok.github.io/p9m/0.29/configuration/#other-ports-than-80-and-443) if `.env` has them (`https://` if `certs/` already holds a certificate, else `http://`: run it again with the domain after adding one; a `PUBLIC_URL` you set yourself is kept), fills in random secrets and the host's own addresses (`HOST_ADDRESSES`, for the [egress firewall](https://csakaszamok.github.io/p9m/0.29/egress/index.md)), on [Docker Desktop](#windows-docker-desktop) also adds gVisor to a new `.env`, creates `data/`, `opt/`, `certs/` and `dynamic/`, and prints the admin password and token. It keeps values you already set, so it is safe to run again. Without it: download `env.example` of the release as `.env` and set `HOST_DOMAIN`, `PUBLIC_URL` and the three secrets by hand.

`docker compose up -d` pulls the released image `ghcr.io/csakaszamok/p9m`. It carries the sandbox templates and runtimes, and the files the other services read: on every `up` the one-shot `p9m-init` service copies the Sablier themes, the error pages, the registry config, `dynamic/errors.yml` and `dynamic/inside.yml` from it, so they always match the running version. Every image the server pulls for itself comes from ghcr.io, none from Docker Hub (whose pull limit a shared address runs out of; the one exception is the small DNS container beside each `gvisor` and `kata` sandbox, `coredns/coredns`): Traefik, Sablier and frps from their projects' own ghcr.io images, the registry, restic, socat and Alpine from copies under `ghcr.io/csakaszamok`, made with the digest of the original and renewed weekly ([`.github/mirror-images.txt`](https://github.com/csakaszamok/p9m/blob/main/.github/mirror-images.txt)). The apps in a sandbox still pull from wherever their compose file says, Docker Hub through the server's cache. To work on the code, see [CONTRIBUTING.md](https://github.com/csakaszamok/p9m/blob/main/CONTRIBUTING.md).

The stack runs Traefik v3.6 with the Sablier plugin, Sablier, a registry and Purgatorium itself: the web UI and API (`p9m`), the sign-in (`p9m-login`), what works on the host (`p9m-executor`, behind `docker-filter`), what reads the sandboxes' own Docker (`p9m-inner`), what takes the TCP and SSH connections to the sandboxes (`p9m-gateway`), what holds the [tokens they never have](https://csakaszamok.github.io/p9m/0.29/keys/index.md) (`p9m-keys`) and what gives a new device its client certificate (`p9m-invite`). The UI is at `http://p9m.<HOST_DOMAIN>` (by default `http://p9m.lvh.me`, which resolves to `127.0.0.1`), the API also on port `8081` of the host.

An app takes seconds to open the first time?

In Chrome, *Settings → Privacy and security → Security → Use secure DNS*: with "your current service provider" each new `*.lvh.me` name can wait for a slow or filtering resolver. Turn it off, or pick a provider such as Cloudflare (1.1.1.1).

Each sandbox's files (compose file, certificates, tunnel config) live in `opt/sandboxes/<owner>/<name>/` (one that was given as a [ready sandbox](https://csakaszamok.github.io/p9m/0.29/resources/#ready-sandboxes) stays in `opt/sandboxes/Pool/<name>/`), its archives in `opt/archive/<owner>/`; `<owner>` is `admin` or the user's sign-in e-mail.

> **Give the Docker daemon a larger address pool.** Every sandbox — sleeping ones included — keeps its own compose network until it is archived. Docker's default pools only allow about 30 networks; beyond that sandbox creation fails with `fully subnetted`. Set smaller subnets in the daemon config (`/etc/docker/daemon.json`, or Docker Desktop → Settings → Docker Engine) and restart Docker:
>
> ```
> { "default-address-pools": [ { "base": "10.64.0.0/12", "size": 28 } ] }
> ```
>
> A sandbox network needs only a handful of addresses, so `/28` subnets are enough: `10.64.0.0/12` holds 65536 of them (`10.10.0.0/16` would hold 4096). Pick a range your server's own networks do not use (see `ip route`). Changing the pools later leaves the networks made before as they are: list the old pool too, after the new one, so Docker never hands out its addresses twice.
>
> **traefik-net** is the exception: every running sandbox takes two addresses on it (its frps and socat), so on a `/28` only 3 sandboxes can run at once, and the next one starts without its tunnel (`no available IPv4 addresses on this network's address pools: traefik-net`). Give it its own subnet, outside the pools above, in a `docker-compose.override.yml` next to `docker-compose.yml`. It stays when you replace `docker-compose.yml` on an upgrade. Docker Compose reads it on its own, **unless `.env` sets `COMPOSE_FILE`** (on Docker Desktop with [gVisor](#windows-docker-desktop) it does): then add its name there, e.g. `COMPOSE_FILE=docker-compose.yml:docker-compose.desktop.yml:docker-compose.override.yml`.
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

## Windows: Docker Desktop

On Windows, Purgatorium runs on Docker Desktop (to try it, or for yourself). Docker Desktop is all it needs: its sandboxes run on [gVisor](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/#the-gvisor-runtime), which needs no KVM. [One line](#on-your-own-computer) installs it.

This section is about how gVisor gets into Docker Desktop, and about an install by hand, with `setup.sh`. By hand you run these in Git Bash or WSL, with ports 80 and 443 free:

```
mkdir p9m && cd p9m
curl -fsSLO https://github.com/csakaszamok/p9m/releases/download/v0.28.1/docker-compose.yml
curl -fsSL https://github.com/csakaszamok/p9m/releases/download/v0.28.1/setup.sh | bash   # prints the admin password
sed -i 's/^ADMIN_LOGIN=.*/ADMIN_LOGIN=on/' .env   # its sign-in is off by default, for servers
docker compose up -d
```

There is no `p9m` command after that, and the ports are open to other computers too, as on a server. To remove it, delete the sandboxes in the console first (each is a compose project of its own), then run `docker compose down -v` and `docker volume rm p9m_sandboxes` in the folder, and delete the folder.

**What `setup.sh` adds there.** Into a new `.env` it writes `COMPOSE_FILE`, so that Docker Compose also reads `docker-compose.desktop.yml`, a file of the release that it downloads. That file has one service, `p9m-gvisor`, which registers gVisor in Docker Desktop after each of its starts.

`p9m-gvisor` is root in Docker Desktop's VM

It runs as root among the VM's own processes, so it can also reach the folders of your PC that are shared into that VM. [What it does and what it does not have](https://csakaszamok.github.io/p9m/0.29/security/#p9m-gvisor-on-docker-desktop).

A `setup.sh` run on an `.env` that is there does not add it: see [Upgrading](https://csakaszamok.github.io/p9m/0.29/upgrading/#to-0270-gvisor). Without `setup.sh`, download `docker-compose.desktop.yml` of the release beside `docker-compose.yml`, and put these two lines into `.env`:

```
COMPOSE_PATH_SEPARATOR=:
COMPOSE_FILE=docker-compose.yml:docker-compose.desktop.yml
```

With `COMPOSE_FILE` set, Docker Compose no longer reads an override file (`compose.override.yml`, `docker-compose.override.yml` or one ending in `.yaml`) by itself: add its name to the line.

An `.env` that sets `ALLOWED_RUNTIMES` itself keeps it: add `gvisor`, or `qemu`, to it (`ALLOWED_RUNTIMES=sysbox,gvisor`) and run `docker compose up -d`. `sysbox,dind` on an earlier Windows install: replace `dind`. A sandbox made with `dind` earlier keeps running as it is, privileged, and gets no more updates (Purgatorium names it in its log at start): its inner Docker's data does not move to another runtime. To move its work to a new sandbox, [export its app](https://csakaszamok.github.io/p9m/0.29/export-app/index.md) or archive it: a backup or a copy of a `dind` sandbox can only be restored into itself, not as a new sandbox.

After a start of Docker Desktop, gVisor is registered a moment later. Purgatorium waits for it, then starts the sandboxes that were running; those that were asleep stay asleep. A new sandbox, or a wake, before that says that gVisor is not registered yet: try again. `docker compose ps` shows whether `p9m-gvisor` is healthy.

**`404 page not found` at every address, though `docker compose ps` shows all services up:** something else on your PC may answer on `127.0.0.1`, most often a Kubernetes (k3s) or a web server inside a WSL distribution. Windows reports no clash. To tell, open `http://127.0.0.2`, which is your own PC too: when Purgatorium answers there and not at `http://127.0.0.1`, stop the other program (k3s: `sudo systemctl disable --now k3s`, then `sudo k3s-killall.sh`).

### Leave `p9m-gvisor` out

For a new install, before `setup.sh` has made `.env` (it reads `--no-gvisor` only then):

```
curl -fsSL https://github.com/csakaszamok/p9m/releases/download/v0.28.1/setup.sh | bash -s -- --no-gvisor
```

With an `.env` there already, `setup.sh` leaves it as it is, so take the service out by hand, also where it has not started yet. If you have `gvisor` sandboxes, first move their work elsewhere, since they do not start without it. Then, in Git Bash or WSL, in the `p9m` folder:

```
docker compose rm -sf p9m-gvisor
sed -i 's/[:;]docker-compose\.desktop\.yml//' .env
docker compose up -d
```

The line in `.env` then reads `COMPOSE_FILE=docker-compose.yml`, followed by your override file if you have one.

Restart Docker Desktop: the registration is gone then. With `DEFAULT_RUNTIME=auto`, new sandboxes are [`qemu`](#the-qemu-runtime-needs-kvm) ones where KVM works; without KVM no sandbox can be created. Change a `DEFAULT_RUNTIME=gvisor` of your own.

### The `qemu` runtime needs KVM

With KVM in Docker Desktop, the [`qemu` runtime](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/#the-qemu-runtime) (beta) can be used too: each sandbox is a VM, in a container that is not privileged. It is the default only where `p9m-gvisor` is not in use; beside gVisor, pick it for a sandbox. Check for KVM, in PowerShell, Git Bash or WSL:

```
docker run --rm --device /dev/kvm alpine ls -l /dev/kvm
```

A line for `/dev/kvm` means it works. An error (no such device) means KVM is not available. What it takes:

- Docker Desktop on the WSL 2 engine (*Settings → General → Use the WSL 2 based engine*), which is the default;
- virtualization turned on in the machine's firmware (BIOS or UEFI: Intel VT-x or AMD-V);
- nested virtualization in WSL 2, on by default on Windows 11 (`nestedVirtualization=true` under `[wsl2]` in `%UserProfile%\.wslconfig`; Windows 10 does not have it). After changing it, run `wsl --shutdown` and start Docker Desktop again.

### Without Docker Desktop's gVisor

You can also run Purgatorium in a Linux virtual machine, with gVisor: [Windows without KVM](https://csakaszamok.github.io/p9m/0.29/windows-vm/index.md) makes one with Multipass and a ready file, step by step. In a VM of your own (VirtualBox, VMware, Hyper-V), install Docker Engine and follow the Linux steps above. gVisor and sysbox need no KVM.

## sysbox, for sandboxes with a busy database

A database is 3 to 8 times slower on gVisor than on [sysbox](https://github.com/nestybox/sysbox), and pulls and builds take about twice as long. For sandboxes where that matters, install sysbox too, 0.7.0 or newer, better 0.7.2 ([why, and how to update](#update-sysbox)). New sandboxes still run on gVisor: pick `sysbox` for a sandbox when you create it, or set `DEFAULT_RUNTIME=sysbox` in `.env`. A server with sysbox alone works too: its new sandboxes run on sysbox, and Purgatorium says in its log and on the admin's Overview that gVisor is not installed.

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

**What comes back.** Purgatorium, by the last command. A sandbox that never sleeps is started by Purgatorium by itself within some minutes. Every other one is asleep, and wakes as always: at a visit to one of its addresses, by SSH or with **Wake**. The containers in a sandbox start again only if they have a [restart policy](https://csakaszamok.github.io/p9m/0.29/sleep-wake/index.md). Another container of yours on sysbox that you stopped is yours to start.

If it does not work with the new version, step 3 with the older version's package goes back.

## gVisor on a Linux server

[gVisor](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/#the-gvisor-runtime) is the default runtime wherever Docker has it, beside sysbox too: more separation than sysbox, and no KVM needed. What it needs:

- **x86_64 or arm64** (Purgatorium's own images are for arm64 from 0.28.0 on; a whole server on arm64 is not tried yet, and only `gvisor` sandboxes run there: the other runtimes' images are for x86_64) with systemd, and a running Docker.
- **gVisor, set up for Purgatorium.** Run the script of the release (from a clone, `sudo scripts/install-gvisor.sh` is the same); it changes the host:

```
curl -fsSLO https://github.com/csakaszamok/p9m/releases/download/v0.28.1/install-gvisor.sh
less install-gvisor.sh
sudo bash install-gvisor.sh
```

The script downloads one gVisor release (`release-20261224.0`), checks its SHA-512 and unpacks it into `/opt/gvisor`. It adds the runtime `gvisor`, with the flags Purgatorium needs, to `/etc/docker/daemon.json`, keeps the rest of that file, and reloads Docker: **Docker is not restarted, and running containers go on.** It installs `curl`, `jq` and `zstd` with apt if they are missing. It refuses, and changes nothing, if Docker has runtimes that `daemon.json` does not name (a reload would drop them). It is safe to run again, and a newer release's script upgrades gVisor this way.

That is all on a new server: an empty `ALLOWED_RUNTIMES` allows `gvisor`, and `DEFAULT_RUNTIME=auto` picks it. A list of your own needs `gvisor` added. On a running server, in the `p9m` folder:

```
docker compose up -d
curl -fsSL https://github.com/csakaszamok/p9m/releases/download/v0.28.1/check-host.sh | bash
```

`gvisor` sandboxes take their own addresses from `SANDBOX_SUBNET_POOL` ([Configuration](https://csakaszamok.github.io/p9m/0.29/configuration/index.md)), as every sandbox behind an [egress gateway](https://csakaszamok.github.io/p9m/0.29/egress/index.md) does. `check-host.sh` also warns when the host's `kernel.threads-max` is small for [the process limit](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/#gvisor-processes-and-memory) of the sandboxes that may run.

## A hard disk limit per sandbox

A hard [disk limit](https://csakaszamok.github.io/p9m/0.29/resources/#disk) needs *project quotas* on the file systems with the sandboxes' files: Docker's data and Purgatorium's folder. On ext4 they can only be turned on while the disk is not mounted, and for the system disk that is before the server has started. `enable-disk-quota.sh` does this. Then every sandbox gets its limit by itself, one that you have already at its next start ([Disk](https://csakaszamok.github.io/p9m/0.29/resources/#the-hard-disk-limit)). There is nothing to set in `.env`. Without the quotas `SANDBOX_DISK` only warns.

It works on **ext4 on Ubuntu 22.04, 24.04 and Debian** (Ubuntu 26.04 is not supported yet). On XFS it changes nothing, and says which mount option goes where. Other file systems, such as btrfs and ZFS, cannot have the limit. It is tried on servers with plain disks; a system disk on LVM, RAID or encryption is not tried yet, and any other disk on these is refused.

Take a snapshot or a backup of the server first. The script is a file of the release from 0.29.9-preview on, and in a clone it is in `scripts/`. Run it in the `p9m` folder:

```
less enable-disk-quota.sh
sudo bash enable-disk-quota.sh
```

It says what it will do, asks you, and then:

- installs the kernel package with the quota module, if the server's kernel does not have it (up to about 1 GB: many cloud servers run a smaller kernel);
- adds a step to the server's start that turns the quotas on, before the disks are mounted.

**The disks change only at the next restart, and the script does not restart the server.** Do it when it suits you (`sudo reboot`). That start takes some seconds longer. Then `check-host.sh` says under *Disk* whether the quotas are on, and `docker compose logs p9m-quota` whether Purgatorium sets limits. If they are not, `sudo dmesg | grep p9m-disk-quota` says why.

Keep the step while the quotas are on. A kernel without the quota module could only read such a disk, and the server would not start as it should. With the step it does: the step takes the quotas off. `check-host.sh` warns you before that happens, and running the script again installs the module for the new kernel.

## Kata Containers, the microVM runtime

The `kata` runtime is [beta](https://csakaszamok.github.io/p9m/0.29/runtimes-templates/#beta-runtimes). For code you do not trust, the `kata` runtime puts each sandbox in its own VM ([Security](https://csakaszamok.github.io/p9m/0.29/security/#the-kata-runtime-a-vm-per-sandbox)). It is optional and off by default. What it needs:

- **A host with KVM** (`/dev/kvm`), x86_64, kernel 5.8 or newer: a bare-metal server, or a cloud VM with nested virtualization. A plain VPS such as Hetzner Cloud has no KVM and cannot run it; there, use sysbox.
- **Kata 4.3.1** with Cloud Hypervisor (or QEMU), set up for Purgatorium. Do not install Kata by hand: run the script from the release (from a clone, `sudo scripts/install-kata.sh` is the same); it changes the host:

```
curl -fsSLO https://github.com/csakaszamok/p9m/releases/download/v0.28.1/install-kata.sh
less install-kata.sh
sudo bash install-kata.sh            # --hypervisor clh|qemu (default clh), --yes to allow stopping running containers
```

The script downloads Kata 4.3.1, checks its SHA-256 before it unpacks anything (another release, `KATA_VERSION`, needs its tarball's sum in `KATA_SHA256`; on aarch64 give `--hypervisor qemu`, as the release has no Cloud Hypervisor configuration there), adjusts its hypervisor configuration (VM sizing, the virtiofsd options that drop the capabilities to create device nodes and file capabilities, locked-down annotations), registers the `kata` runtime in `/etc/docker/daemon.json`, mounts Docker's data root and `/var/lib/containerd` `nosuid,nodev` (an `/etc/fstab` self-bind mount, so a setuid file or device node a sandbox writes is inert on the host), and sets `/run/kata-containers` to `0750`. It is safe to run again. Docker is restarted only when something changed, and with containers running only if you pass `--yes` (the script stops without it): they stop for the restart.

Then allow the runtime in `.env` and recreate Purgatorium: `ALLOWED_RUNTIMES=sysbox,kata`, and `DEFAULT_RUNTIME=kata` on top of that if new sandboxes should use it by default (`DEFAULT_RUNTIME=kata` alone does not allow it: every create without a runtime would be refused). Kata sandboxes also take their own address range, `SANDBOX_SUBNET_POOL` (default `10.213.0.0/16`, one `/28` per sandbox), which must not overlap the host's Docker address pools ([Configuration](https://csakaszamok.github.io/p9m/0.29/configuration/index.md)). `check-host.sh` has a Kata section that checks all of this, including a test run.

**Docker's volumes on a separate disk.** A filesystem mounted under the data root or `/var/lib/containerd` (`/var/lib/docker/volumes` on a disk of its own, say) keeps its own mount options, so the data root's self-bind does not harden it. The script carries such a mount along when it is `nosuid,nodev` itself, and refuses before it changes anything when it is not: add `nosuid,nodev` to that mount's own options in `/etc/fstab`, remount it (`sudo mount -o remount,nosuid,nodev /var/lib/docker/volumes`) and run the script again. Do not put `nosuid` on the root filesystem `/`: it breaks `sudo` and `su`. If the mounts it lists belong to running containers, stop those and run it again. When the data root is itself a filesystem of its own already mounted `nosuid,nodev`, no self-bind is added for it. `check-host.sh` checks the data root, `volumes` and `overlay2` separately for the same reason.

**On a host that also runs sysbox sandboxes**, the `nosuid,nodev` data root also disables setuid programs in their `/opt`, `/home`, `/root` and `/srv` volumes. `check-host.sh` says so as information; if you need setuid there, give the Kata sandboxes their own host.

> **Before exposing Purgatorium publicly**, set `ADMIN_TOKEN`, `SESSION_SECRET` and `ADMIN_PASSWORD` to real secrets (`setup.sh` does). `docker compose` does not start without an `ADMIN_TOKEN`; the `.env.example` placeholders are only meant for local dev and the e2e scripts: the login service (`p9m-login`) logs a startup warning while one is in effect, and refuses to start with an `https://` `PUBLIC_URL`. The direct API port `8081` listens on the host only (`P9M_API_BIND`), and OIDC needs `OIDC_ALLOWED_DOMAINS` or `OIDC_ALLOWED_EMAILS` (see [Configuration](https://csakaszamok.github.io/p9m/0.29/configuration/index.md)).

All settings: [Configuration](https://csakaszamok.github.io/p9m/0.29/configuration/index.md). For HTTPS: [HTTPS](https://csakaszamok.github.io/p9m/0.29/https/index.md).
