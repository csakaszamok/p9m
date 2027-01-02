# Runtimes and templates

A sandbox is a **runtime** (how it runs) plus a **template** (what runs inside), picked separately on create (`runtime`, `template`; the **New sandbox** form has a select for each):

| Runtime       | Isolation                                                                                                                                     | Use                                                                                                                                                                                                                                                                                                                                                     |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `sysbox`      | `runtime: sysbox-runc`, no privileged mode                                                                                                    | allowed by default; optional on a Linux host, which needs [sysbox](https://github.com/nestybox/sysbox) for it: for sandboxes with a busy database ([Install](https://csakaszamok.github.io/p9m/0.29/install/#sysbox-for-sandboxes-with-a-busy-database))                                                                                                |
| `gvisor`      | gVisor: each sandbox on a kernel of its own in user space; no privileged mode, no KVM                                                         | the default wherever Docker has it: **Docker Desktop** ([Install](https://csakaszamok.github.io/p9m/0.29/install/#windows-docker-desktop)) and Linux servers ([`install-gvisor.sh`](https://csakaszamok.github.io/p9m/0.29/install/#gvisor-on-a-linux-server)). Databases are [slower](#gvisor-known-limits)                                            |
| `kata` (beta) | a lightweight VM per sandbox (Kata Containers 4.3.1 or newer, Cloud Hypervisor), with its own kernel; no privileged mode on the host          | untrusted code, on a host with KVM (bare metal or nested virtualization, not a plain VPS). Opt-in: needs `kata` in `ALLOWED_RUNTIMES` (`DEFAULT_RUNTIME=kata` on top of that only makes it the default) and `sudo scripts/install-kata.sh` on the host ([Install](https://csakaszamok.github.io/p9m/0.29/install/#kata-containers-the-microvm-runtime)) |
| `qemu` (beta) | a VM per sandbox (QEMU with KVM) with its own kernel, in an ordinary container that gets only `/dev/kvm`: not privileged, no added capability | **Docker Desktop on Windows** with KVM (WSL 2): allowed by default, and what `auto` picks there when `p9m-gvisor` is not in use. Refused on any other host, Linux included (use `kata` there), unless `ALLOWED_RUNTIMES` names it ([below](#the-qemu-runtime))                                                                                          |
| `sysbox-vm`   | as `sysbox`; **no Docker**: a Debian machine with systemd                                                                                     | **VM (no Docker)** on the New sandbox form: a small machine you work in over SSH, with `apt` and systemd services, its system and home folders kept. Allowed by default wherever sysbox runs ([below](#the-sysbox-vm-runtime-vm-no-docker))                                                                                                             |

On an arm64 host (an ARM server) only `gvisor` sandboxes run: the images of `sysbox`, `sysbox-vm`, `kata` and `qemu` are for amd64 (x86_64) only.

| Template          | What runs inside                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `claude-code`     | Claude Code next to the sandbox's own Docker, and a hello app: open the sandbox's terminal in the `claude` container and run `claude`; it builds and runs with `docker compose`, and what it publishes gets an address. Its home directory is a volume (the sign-in and `~/workspace` survive sleep). Claude [works on with the browser closed](https://csakaszamok.github.io/p9m/0.29/shell-and-logs/#work-that-goes-on-with-the-tab-closed). The image, `ghcr.io/csakaszamok/p9m-claude-code-minimal` (built from `images/claude-code-minimal`, refreshed weekly when a new Claude Code is out; `:cc-<Claude Code version>` pins one build), has Claude Code, the Docker CLI with compose and buildx, git and little else: a download of about 290 MB, and about 1.5 GB of disk per sandbox. The agent builds and runs the apps in containers, so it needs no toolchains of its own |
| `empty` (default) | nothing: no starter stack; deploy your apps afterwards. The quickest to create: it does not wait for the sandbox's inner Docker, which starts meanwhile                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |

Two more are not listed: `starter`, a hello app for Purgatorium's own tests, which a create can still name, and `workspace`, for [a folder of your computer](https://csakaszamok.github.io/p9m/0.29/local-folder/index.md).

All runtimes have the same wiring (FRP tunnel, Traefik route, Sablier sleep/wake, `docker_data` volume, archive on delete). The sysbox image runs plain `dockerd`, so its TLS listener is configured through the runtime's `daemon_json` field, which Purgatorium merges into the generated `daemon.json`; the `gvisor` and `kata` images run Docker's dind entrypoint, which sets up TLS and the 2376 listener from `/certs` itself. Of the Docker runtimes, only `sysbox`, `gvisor` and `kata` belong on a server. Unless `ALLOWED_RUNTIMES` says otherwise, `sysbox`, `sysbox-vm`, `gvisor` and `qemu` are allowed; `qemu` only on the host it is for, Docker Desktop on Windows, and `gvisor` only runs where it is set up (on a Linux server without it the list and the form leave it out) (see [Security](https://csakaszamok.github.io/p9m/0.29/security/index.md)).

**The `kata` runtime** (beta, `runtimes/kata.yaml`) runs the sandbox in a microVM: Kata 4.3.1 or newer (runtime-rs) with Cloud Hypervisor, and the image `ghcr.io/csakaszamok/foxglove:0.16.0-kata`. Things that differ from `sysbox`:

- The sandbox container is not `privileged`, but inside the guest it has all capabilities and unconfined seccomp, AppArmor and systempaths (so the inner Docker works): the VM is the boundary, not the container's own restrictions.
- Docker's embedded DNS cannot be reached from inside a Kata guest, so each Kata sandbox gets a small CoreDNS sidecar (`<name>-dns`, `coredns/coredns:1.11.3`) at a fixed address on the sandbox's own network. That network is a `/28` taken from `SANDBOX_SUBNET_POOL` ([Configuration](https://csakaszamok.github.io/p9m/0.29/configuration/index.md)); when the pool is used up, creating a Kata sandbox fails with a 503.
- Each awake Kata sandbox costs about 160 to 200 MiB for the VM monitor on top of its memory limit. With `DEFAULT_RUNTIME=kata`, the suggested `SANDBOX_MAX_TOTAL` counts 200 MiB per sandbox for it. A Kata sandbox's memory use, as Purgatorium shows it, is the guest's: it leaves out the VM monitor's memory.
- Resources change live: `docker update` grows CPU and memory at once. Lowering memory takes effect in the guest's cgroup straight away, but the host gets the RAM back at the next sleep and wake.
- A create on a host without Kata gets a 400 that names `scripts/install-kata.sh`; Kata older than 4.3.1 is refused. The inner Docker and the persistence of `docker_data` work as with `sysbox`.

## Beta runtimes

`kata` and `qemu` are **beta**: the **New sandbox** form says so, and so does `beta` in `GET /runtimes`. A pull request runs the end-to-end tests that its files call for on `gvisor`, the default runtime (none for documentation or the web UI alone). All of them run on `gvisor` before a new minor version. Those of the other runtimes run only by hand, and no release waits for them, so a problem of theirs can get into a release unseen. That holds for `sysbox` too, which is not beta.

## The `gvisor` runtime

A `gvisor` sandbox (`runtimes/gvisor.yaml`, the image `ghcr.io/csakaszamok/foxglove:0.17.0-gvisor`) runs on [gVisor](https://gvisor.dev): a kernel of its own in user space, so it needs no KVM. It has what a `sysbox` sandbox with Docker has: its own Docker, SSH, apps, sleep and deep sleep, backups, copies, the egress firewall and [ready sandboxes](https://csakaszamok.github.io/p9m/0.29/resources/#ready-sandboxes). How it is set up: on [Docker Desktop](https://csakaszamok.github.io/p9m/0.29/install/#windows-docker-desktop), on a [Linux server](https://csakaszamok.github.io/p9m/0.29/install/#gvisor-on-a-linux-server). What it protects: [Security](https://csakaszamok.github.io/p9m/0.29/security/#the-gvisor-runtime-a-kernel-of-its-own-in-user-space). Things that differ from `sysbox`:

- The sandbox container is not `privileged`, but it has all capabilities and unconfined seccomp, AppArmor and systempaths, so that the inner Docker works inside gVisor's kernel.
- Docker's embedded DNS cannot be reached from gVisor, so each sandbox gets a small CoreDNS container (`<name>-dns`) on its own network, a `/28` of `SANDBOX_SUBNET_POOL`, as a `kata` sandbox does.
- On Docker Desktop the sandbox is on the same closed network behind the [egress gateway](https://csakaszamok.github.io/p9m/0.29/egress/#the-gateway) as on Linux: the host has no address or interface on it. An older Docker Desktop that cannot make that network (`macvlan`) starts no such sandbox, and Purgatorium says to update it.
- The inner Docker uses the legacy iptables, its own image store (not containerd's) and no IPv6 rules.
- The inner Docker's networks take packets of up to 65000 bytes, not 1500, as gVisor passes many small ones on slowly. A sandbox made earlier keeps 1500: there, give the network the size in your compose file (`driver_opts: { com.docker.network.driver.mtu: "65000" }`) and make it anew (`docker compose down`, then `up`). Without the [egress gateway](https://csakaszamok.github.io/p9m/0.29/egress/#the-gateway) (`EGRESS_FIREWALL=off`, or [**Firewall off**](https://csakaszamok.github.io/p9m/0.29/egress/#the-admins-limits-settings-outgoing-traffic)) new networks have 1500, and should keep it: an upload to some servers would begin 3 seconds late. When a sandbox loses its gateway later, its networks keep the size they were made with: make them anew the same way.
- What you install or change in the sandbox outside its volumes is kept over a sleep, as on `sysbox`, and goes when the container is made anew, as on `sysbox`.

### gVisor: processes and memory

gVisor spends about two of the host's tasks on each process in a sandbox, and when a sandbox reaches its limit (16384, `pids_limit`), gVisor's kernel dies and the sandbox with it. gVisor counts each process group by itself, so one limit for the whole sandbox is not possible. Hence:

- **3000 processes and threads for each inner container** that has no limit of its own (also the steps of `docker build`; `--pids-limit -1` becomes 3000 too);
- **3000 for the sandbox's own processes** (SSH, `exec`, `dockerd`).

**These are a safety net, not a security boundary.** Given enough memory, one fork bomb in a container does not take the sandbox down. Three at once, or root in the sandbox lifting the limits, take down that sandbox (not the host, which `pids_limit` protects). Many processes also take memory (6000 idle ones took 2.8 GB), so a small sandbox runs out of memory first.

**Memory.** When a sandbox reaches its memory limit, Linux chooses what to kill. In our trials, a program that ate all the memory while running straight in the sandbox was killed alone, as on `sysbox`. In an inner container, the **whole sandbox** was killed, and then started again; a limit on that container (`-m 1g` in a sandbox of 2 GB) did not prevent it. The sandbox's page cannot say afterwards that this was the reason.

### gVisor: known limits

- **Databases are slower:** writes 3 to 6 times slower than plain Docker, reads 4 to 8 times (measured with Postgres and 4 clients on several GitHub runners, in December 2026). For a database server, use `sysbox`.
- **A container sends data out at 300 to 600 Mbit/s** when it opens the connection itself, for example to upload a backup (measured on the same runners; two containers talk at over 10 000 on networks with big packets, at about 2 000 on others). What your app answers its visitors goes another way, and is faster.
- **3000 processes and threads per container** in the sandbox. Containers started by another `runc` than the image's (a `docker buildx create` builder, Docker-in-Docker, kind or k3s in an inner container) have no limit of ours.
- **A program that eats all the memory in an inner container restarts the whole sandbox.**
- **A program that needs a system call gVisor does not have fails.** gVisor's list: [supported system calls](https://gvisor.dev/docs/user_guide/compatibility/linux/amd64/).

## The `sysbox-vm` runtime (VM (no Docker))

A `sysbox-vm` sandbox (`runtimes/sysbox-vm.yaml`, the image `ghcr.io/csakaszamok/foxglove:0.16.0-sysbox-vm`) is not a Docker host: it is a Debian machine with systemd, isolated by Sysbox as a `sysbox` sandbox is. Use it like a small VM: log in as root over SSH (`<sandbox>-shell-tcp`, [Shell and logs](https://csakaszamok.github.io/p9m/0.29/shell-and-logs/index.md)), `apt install` what you need, run your apps as systemd services.

- **These folders are kept:** `/etc`, `/usr`, `/var`, `/opt`, `/root`, `/home` and `/srv`. The four system folders are overlays: the image's folders, copied once per image into a shared, read-only base, with the sandbox's own changes on top. A create copies nothing ([System folders](https://csakaszamok.github.io/p9m/0.29/sysbox-vm-system-folders/index.md); sandboxes made before 0.23.7 keep volumes filled from the image once). Leave the container `<sandbox>-holder` alone: it never runs, and keeps those folders' volumes from Docker's clean-up. Never run `docker volume prune -a` on a server with sandboxes. `/root`, `/home` and `/srv` are volumes. What you install survives sleep, deep sleep and a Purgatorium upgrade. **Anything outside them is not kept:** a folder made at the root (`/data`, `/app`) is gone when the machine is made anew (a deep sleep, an image upgrade, a mount added), and is in no backup. Put data under `/srv`, `/opt`, `/var/lib` or a home folder. (The root cannot simply be made read-only: under Sysbox that stops systemd.) Under `/var`, the folders Sysbox keeps for a Docker or Kubernetes inside a container (`/var/lib/docker`, `/var/lib/containerd`, `/var/lib/kubelet`, `/var/lib/buildkit` and the like) are Sysbox's own, not the volume: what is written there is not kept either. For Docker, use the `sysbox` runtime. Its operating system's updates (`apt upgrade`) are then yours, as on any VM; an upgrade of Purgatorium updates only Purgatorium's own parts (the tunnel, the SSH setup, under `/p9m` in the machine).
- **Apps get addresses from the ports you declare**, not from container labels: the **Ports** editor on the **App ports** tab, `PUT /sandboxes/<name>/ports` or the MCP tool `set_ports` ([Declared ports](https://csakaszamok.github.io/p9m/0.29/networking/#declared-ports-vm-sandboxes)). Raw TCP stays off unless you ask for it, as in other sandboxes.
- **Only the `empty` template:** there is no Docker to run a stack in. The Docker parts of the console and API (Containers, Docker keys, the docker export, `/p9m:init`, the Claude desktop app's sessions) are not offered for it.
- **Files** shows `/root`, `/home`, `/srv`, `/opt` and `/etc`. Backups, archives and copies take these folders, without the contents of the apt cache, `/var/tmp` and the journal, and with its declared ports.
- `/tmp` and `/run` are memory (tmpfs), emptied when the machine stops, as on many Linux machines; programs can run from them.
- A service is given 2 minutes to stop when the sandbox sleeps (`systemd` stops each one, as on shutdown), as Docker sandboxes are.

## The `qemu` runtime

**Beta. For Docker Desktop on Windows only.** There `sysbox` cannot run and `kata` cannot be installed, and a privileged container would be root in Docker Desktop's VM, next to every other container's data and the Windows drives Docker Desktop shares. The `qemu` runtime (`runtimes/qemu.yaml`, the image `ghcr.io/csakaszamok/foxglove:0.17.0-qemu`) boots each sandbox as a VM instead, with QEMU and KVM inside an ordinary container that gets `/dev/kvm` and nothing else: not privileged, no added capability, Docker's default seccomp and AppArmor. Nothing is installed on Windows or in WSL. Inside, a `qemu` sandbox is what a `kata` one is: the same image contents, its own Docker, SSH, apps, the web shell, the Files tab, sleep and deep sleep, archive, copy and export.

It needs KVM in Docker Desktop ([Install](https://csakaszamok.github.io/p9m/0.29/install/#the-qemu-runtime-needs-kvm) says how to check). With `DEFAULT_RUNTIME=auto`, new sandboxes get `qemu` there when KVM works, `qemu` is allowed and [`p9m-gvisor`](https://csakaszamok.github.io/p9m/0.29/install/#windows-docker-desktop) is not in use (else they are `gvisor` ones); at start the server log says which runtime `auto` picked and why. On a Linux host, or Docker Desktop for Mac or Linux, a `qemu` sandbox is refused ("on Linux use kata") unless `ALLOWED_RUNTIMES` names `qemu` itself (the default list and `all` do not count), as the end-to-end tests do on GitHub's KVM runners.

What differs from `kata`:

- **CPU and memory reach the VM at its next start.** A change applies to the container at once, but the guest keeps what it booted with until the sandbox next starts (after a sleep, say); the answer to the change says so. **Lowering the memory of a running `qemu` sandbox is refused** ("stop the sandbox first"): the VM keeps the memory it started with, and a smaller container limit would get QEMU killed. Stop it, change it, start it.
- **Memory:** the guest gets the sandbox's memory limit less 320 MiB, which QEMU and virtiofsd use beside it. The memory Purgatorium shows is the container's: the guest's memory in use, QEMU and virtiofsd. With `qemu` as the default runtime, the suggested `SANDBOX_MAX_TOTAL` counts 350 MiB per sandbox on top of its limit.
- **The inner Docker's data is one disk image**, `p9m-docker.img` in the sandbox's `docker_data` volume: an ext4 file, sparse, so it takes only what is written. Its size is the sandbox's disk limit: `SANDBOX_DISK` as it was when the sandbox was created (20 GB by default), or the one set later for the sandbox; made at the first start, never shrunk. A later change of `SANDBOX_DISK` does not resize existing sandboxes. **A raised disk limit takes effect only when the sandbox's container is next created anew**, and the image grows at that start: when it wakes from deep sleep, when a host folder is added to it or taken away, or when Purgatorium, at its start, rewrites its compose file (a newer `-qemu` image, say). A wake from an ordinary sleep, *Start* and *Restart* start the same container, which keeps the old size. The disk use shown counts only what is written. The teleported secrets (`claude_secrets`) are kept outside it, in a folder beside it, so they stay out of archives and copies as on every runtime.
- **Execs go over SSH inside the container.** Purgatorium's web shell, Files tab and starter stack reach the guest through `p9m-vm-exec` in the container (the `p9m.exec` label), with a key made at each start that never leaves the container. A `docker exec <sandbox>` on the host lands next to QEMU, not in the guest: use `docker exec <sandbox> p9m-vm-exec -- <command>` (`-t` for a terminal, `-i` for stdin). `docker stats` and `docker update` act on the container too.
- No DNS sidecar and no network range of its own (unlike `kata`): the guest goes out through QEMU's user-mode networking in the container's network namespace, so it reaches what the container reaches.
- A copy keeps its runtime: a `qemu` sandbox is copied into a `qemu` sandbox. The inner Docker's data does not move between runtimes.
- **Backups of `qemu` sandboxes are not available yet** ([Backups](https://csakaszamok.github.io/p9m/0.29/backups/index.md)).

## Adding a runtime

**Runtimes** are `runtimes/<name>.yaml`: a `description`, the sandbox's own `docker_compose` (the DinD container, frps, socat, and their Traefik and Sablier labels) and an optional `daemon_json` (settings of its Docker; more of them under `egress.daemon_json`, for a sandbox behind the [egress gateway](https://csakaszamok.github.io/p9m/0.29/egress/#the-gateway) only, where a key replaces the same one of `daemon_json`).

**A runtime of your own** goes beside the shipped ones, in a folder that `p9m`, `p9m-executor` and `docker-filter` all have at `/app/runtimes`. The folder replaces the image's, so it must hold the shipped files too. In the folder of `docker-compose.yml`, with the version you run:

```
mkdir -p runtimes
docker run --rm --entrypoint tar ghcr.io/csakaszamok/p9m:0.28.1 -C /app/runtimes -cf - . | tar -C runtimes -xf -
cp my-runtime.yaml runtimes/ && chmod -R a+rX runtimes
```

```
# docker-compose.override.yml (docker compose reads it by itself, unless .env sets COMPOSE_FILE: then name it there)
services:
  p9m:
    volumes: ["./runtimes:/app/runtimes:ro"]
  p9m-executor:
    volumes: ["./runtimes:/app/runtimes:ro"]
  docker-filter:
    volumes: ["./runtimes:/app/runtimes:ro"]
```

Name it in `.env` (`ALLOWED_RUNTIMES=sysbox,sysbox-vm,my-runtime`), then `docker compose up -d`.

- **After every change of a file there:** `docker compose restart docker-filter`, which reads the images once, at its start.
- **At every upgrade** run the `docker run` line again with the new version, before `docker compose up -d`: else new sandboxes are made from the old release's files.

**What `docker-filter` allows it.** With `DOCKER_RULES=enforce` (the default) Purgatorium may only ask Docker for what the runtimes in that folder and their shape need ([Security](https://csakaszamok.github.io/p9m/0.29/security/index.md)):

- **Images:** those the files in `docker-filter`'s folder name in their `image:` lines, by repository, whatever the tag. An image from another repository is refused while `docker-filter` does not have the file.
- **Names:** `container_name` is `${name}` for the `sandbox` service and `${name}-<service>` for the others, or left out.
- **Services:** `sandbox`, `frps`, `socat` and `dns`, no other.
- **Commands:** `sandbox` has no `command`, `entrypoint`, `user`, `working_dir` or `healthcheck` (put them into its image); the others have exactly those of the shipped files.
- **Rights of `frps` and `socat`:** exactly those of the shipped files: `user: "10004:10001"` for `frps`, `user: "10005:10005"` for `socat`, and for both `cap_drop: [ALL]` and `security_opt: ["no-new-privileges:true"]`. Where a file lacks them, Purgatorium puts them into the sandbox's compose file before it makes the containers.
- **Labels and names:** every `traefik.*` and `sablier.*` label exactly as in the shipped files, those of the router all of them and on `socat` only; labels of your own under other names are free. Only `frps` and `socat` are on `traefik-net`, with no alias but `${name}` for `frps`. No `hostname`.
- **OCI runtime:** the `runtime:` beside the image in the file (`runc` without one). `frps`, `socat` and `dns` have none. A sandbox made with an earlier version of the image runs on it too; when the files of one repository name several OCI runtimes, end the tag as the shipped ones do (`1.2.0-sysbox`, `-sysbox-vm`, `-gvisor`, `-kata`, `-qemu`).
- **Variables:** `frps` and `dns` have none, `socat` only `FRPS_API_AUTH` as in the shipped files. A `sandbox` service without a `runtime:` has none that names a program (`PATH`, `LD_*`, ...), and values without quotes, `$` and other signs of a shell.
- **Commands in a sandbox on `runc`** (Purgatorium's terminal, Files tab and starter stack): only through `p9m-vm-exec`, so the file has the label `p9m.exec: p9m-vm-exec` and the image that program.
- **Mounts on `runc`:** a `sandbox` service without a `runtime:` mounts only below `/vm/rootfs/`; `frps` and `dns` mount only their settings file, `socat` nothing.
- **Volumes and networks** (but `p9m_files`, below)**:** without a `name:` of their own (Docker Compose then calls them `<sandbox>_<name>`), or with one that begins with `${name}_`. No volume is called `system` or ends with `_system`: those are the ones behind a `sysbox-vm` sandbox's system folders. One that is there already under another name can still be used.
- **The sandbox's own files** (`source: p9m_files`, each by its `subpath: "${sandbox_path}/..."` with `nocopy: true`): those the shipped runtimes mount, and writable only where they do. `p9m_files` is the volume of all sandboxes' files, `{ external: true, name: "${files_volume}" }`; without a `subpath` it is refused. Purgatorium fills in both variables, `<owner>/<name>` and the volume's name. A file with `${sandbox_dir}`, a path of the host, is from before 0.26: no new sandbox can be made with it ([what to change](https://csakaszamok.github.io/p9m/0.29/upgrading/#a-runtime-of-your-own)).
- **Not allowed, whatever the file says:** a capability (but under `gvisor` and `kata`), a device other than `/dev/kvm`, a host folder outside `HOST_MOUNT_ROOTS`, an OCI runtime other than `runc`, `sysbox-runc`, `gvisor` and `kata`. For these set `DOCKER_RULES=report` or `off` ([Configuration](https://csakaszamok.github.io/p9m/0.29/configuration/index.md)), which takes the protection away for everything Purgatorium asks Docker.

What is refused cannot be created, nor made again after a deep sleep; `docker compose logs docker-filter` names the rule.

**Capabilities.** A runtime file may say what the runtime provides, in an optional `capabilities` block:

```
capabilities:
  docker: true      # an inner dockerd: TLS :2376, Docker access, templates, docker_data, labels
  apps: labels      # where app addresses come from: labels (the inner Docker) | declared (the user's port list)
```

- Without the block, a runtime is `docker: true, apps: labels`: every runtime so far, and a custom one in `RUNTIMES_DIR` written before the block existed.
- `docker: false` needs `apps: declared`. A runtime file that breaks this, or has a value other than those above, is refused like any invalid runtime file: it is not listed.
- A sandbox keeps the capabilities it was created with (`p9m.docker` and `p9m.apps` on its sandbox container). Editing or removing the runtime file later does not change an existing sandbox; a sandbox made before capabilities existed is a Docker sandbox.
- On a runtime with `docker: false`, a sandbox can only be made from a template without services (`empty`), and the routes that need its Docker (Docker keys, export, project link, containers, volumes, the log stream, Claude Code) answer 409 `this sandbox runs no Docker`. No runtime shipped with Purgatorium has `docker: false` yet.

## What used to be a template

Up to 0.29.17 there were more templates. A sandbox made from one works on as it is, and its backups and copies stay good. For a new one:

| Template              | Now                                                                                                                   |
| --------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `claude-code-minimal` | it is `claude-code` now                                                                                               |
| `claude-code`         | the same name, with the slim image; the large one (Docker Sandboxes' image, about 5 GB per sandbox) is no longer used |
| `claude-code-ecc`     | `claude-code`, then [ECC in it](#ecc-in-claude-code)                                                                  |
| `portainer`           | `empty`, then [Portainer in it](#portainer-in-a-sandbox)                                                              |
| `tcp-demo`            | `empty`, then [the example](https://csakaszamok.github.io/p9m/0.29/networking/#tls-tcp-addresses)                     |

### Portainer in a sandbox

[`docs/examples/portainer/compose.yaml`](https://csakaszamok.github.io/p9m/0.29/examples/portainer/compose.yaml) is a web UI for the sandbox's own Docker. In the sandbox's terminal, with a password of 12 characters or more:

```
mkdir -p ~/portainer && cd ~/portainer
curl -fsSLO https://raw.githubusercontent.com/csakaszamok/p9m/v<version>/docs/examples/portainer/compose.yaml
read -rsp 'Password: ' PORTAINER_PASSWORD && export PORTAINER_PASSWORD
docker compose up -d
```

It is at `https://<sandbox>-portainer.<domain>`, user `admin`. The password counts at the first start only; change it in Portainer later.

### ECC in Claude Code

[ECC](https://github.com/affaan-m/ECC) adds agents, skills and hooks for a plan → test → review workflow to Claude Code. It also adds about 31k tokens of context to every session. In the terminal of the `claude` container:

```
sudo apt-get update && sudo apt-get install -y --no-install-recommends nodejs npm python3
git clone --depth 1 --branch v2.2.3 https://github.com/affaan-m/ECC ~/.ecc
claude plugin marketplace add ~/.ecc && claude plugin install ecc@ecc
```

The plugin is in the home directory and stays; Node.js and Python, which its hooks run on, are in the container, so install them again when it is made anew.

## Adding a template

**Templates** are directories, `templates/<name>/`:

- `compose.yaml` (required): the stack deployed into the sandbox's own Docker on creation, a plain compose file. The shipped ones name each image by its version and digest (`postgres:16.16-alpine@sha256:…`), so a tag moved by somebody else changes nothing in new sandboxes; only [our own Claude Code images](https://csakaszamok.github.io/p9m/0.29/verify/#an-image) follow `:latest`. Do the same in yours.
- `template.yaml` (optional, every field optional): `description` (default: the directory name), `before_script` (JavaScript run on create; what it returns becomes `${variables}` for both compose files and the sandbox's `extras`, e.g. a generated password), `idle_timeout` (Go duration, default `30m`: how long a sandbox may go without HTTP traffic before it sleeps; a create request can override it), `deep_sleep_after` (default `7d`), `inner_project_name` (default `inner`), `arch` (a list of `amd64` and `arm64`: the processors its images are made for, when not for both; on another one a create with it is refused, and the form says so, instead of starting them emulated), `hidden` (`true`: left out of the list and the form; a create that names it works), `needs_mount` (a path in the sandbox, e.g. `/mnt/workspace`: its stack needs a [host folder](https://csakaszamok.github.io/p9m/0.29/web-ui/#host-folders) there, so only the admin's `POST /sandboxes` with that folder in `mounts` makes one, and it is not listed; a copy and a restored sandbox come without the folder, which the admin then mounts again).

A new template is a new directory; it shows up in `GET /templates` and the form without a restart. In both files Purgatorium fills in `${name}`, `${raw_name}`, `${host_domain}` (the domain of the sandbox's addresses: `APPS_DOMAIN`, or `HOST_DOMAIN` without it), `${template_name}`, `${runtime_name}` and whatever `before_script` returned; any other `${…}` is left for docker compose (write `$$` for a literal `$`). Publish a port on all interfaces (`"5432:5432"`) to give it a link, and add `p9m.tcp: "true"` for a [TLS TCP address](https://csakaszamok.github.io/p9m/0.29/networking/#tls-tcp-addresses) (a public app has one anyway); a port on `127.0.0.1` stays private to the sandbox; a `p9m.connect.user` label puts its login into the **Connect…** commands. Pass passwords through variables whose name contains `PASSWORD` (or `TOKEN`, `SECRET`, `KEY`): **Starter stack…** masks those.

**Removing a template** changes nothing for the sandboxes made from it: they run from their own files. A backup or a copy of one can be made into a new sandbox only while the server has the template, so keep the directory of one of yours as long as you have such backups. For the ones Purgatorium itself removes it knows the names (`services/retiredTemplates.ts`): their backups and copies stay good.

**A template is only the start.** The **New sandbox** dialog shows the chosen template's starter stack, read-only: a sandbox starts with it as it is, and it cannot be changed, neither at the create (the API refuses a `compose` text) nor later. Your own apps, Claude Code added to a sandbox made from `empty`, anything else, go in afterwards like every app: through the sandbox's Docker, with `docker`, SSH or an agent ([Purgatorium for agents](https://csakaszamok.github.io/p9m/0.29/agent-guide/index.md)). Sandboxes created from an edited compose text before 0.17 keep it and still show "(edited)". `docker compose` runs in the sandbox itself, on the sandbox's own Docker, with the file at `/inner/docker-compose.yml`: whatever the file makes it read, build or run (`build`, `env_file`, `include`, `secrets` from a `file`…) is the sandbox's, never the Purgatorium server's. `build` contexts and other relative paths are under `/inner`. The CLI gets an empty environment, so an unknown `${VAR}` is empty.
