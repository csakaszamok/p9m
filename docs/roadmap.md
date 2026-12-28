# Purgatorium roadmap

## Goals

For a team that outgrows one server. It builds on [backups](backups.md): moving a sandbox to another server is a backup restored there.

- **Several servers, one Purgatorium.** Today a second server is a second Purgatorium, with its own address, users and quotas. Next: one Purgatorium whose sandboxes run on several Docker servers, each sandbox on one of them, under the same domain and sign-in. Without Kubernetes; a sandbox whose server fails is restored from its backup on another, it does not fail over by itself. To work out:
  - reaching a sandbox on another server: its frpc already connects out to its frps, so frps can be on the server with Traefik;
  - what is tied to the local Docker today: the Docker socket, `traefik-net`, the sandbox's files in `opt/sandboxes`, Traefik's Docker provider, Sablier's sleep and wake, the disk measurement, the registry caches; probably a small agent on each server, so that no Docker port is open;
  - which server a new sandbox goes to (room, or the admin's choice: an *experiments* and a *production* server), and the quotas over all of them;
  - moving a sandbox between servers with its name and addresses kept;
  - what still works while the main server is down.

## Open, not yet scheduled

- **The executor, the rest of stages 3 and 4, before 1.0.** Done: since 0.24.0 the web service holds no Docker access, and `p9m-executor` does the Docker work and checks each call; since 0.25.0 `docker-filter` lets the executor ask Docker only for what its operations need; since 0.26.0 the web service always runs without root, and a [login service](security.md#the-login-service) holds the sign-in secrets and proves to the executor who asks, so that a break-in into the web service cannot act as any user or as the admin by itself, and the web service holds none of the sandboxes' Docker keys: what it shows of their Docker it asks the executor for. Next:
  - stage 3, the rest: the executor itself stops being root on the host in effect: the folders Docker mounts come from a place it cannot rename or replace, and `docker-filter` tells a sandbox's project by something the executor cannot write (today by its folder, so that the volumes of another compose project that is down can be taken);
  - stage 4, the rest: what decides on outgoing traffic moves out of the web service.

- **Your own computer with Linux or macOS.** The [install line](install.md#on-your-own-computer) and `p9m sbx .` are for Windows with Docker Desktop today. A Linux desktop and macOS may come later. Known to be missing on macOS: nobody has run the whole of Purgatorium on a Mac yet, and `setup.sh`, for an install by hand, needs GNU `sed -i`.
- **Kata follow-ups.** Left open by the first release of the `kata` runtime:
  - ARM hosts (the runtime is x86_64 only today);
  - the isolation shown as a badge next to a sandbox's name (`sysbox` container, `gvisor`, `kata` microVM);
  - remounting a running Kata sandbox's root filesystem view on the host (its overlay merged dir, and Kata's shared view of it) `nosuid,nodev` after each start, so it is not protected by directory permissions alone;
  - read-only SSH host keys: Purgatorium generating a sandbox's host keys itself, so `ssh-host-keys` can be bound read-only and guest root can leave nothing in `opt/sandboxes` (today the sandbox directory's `0750` mode contains it);
  - findings of the Kata soak and durability workflow (`kata-soak.yml`: hundreds of stop and start cycles with the host checked for leaks and hangs, including Kata runtime-rs issue #8583, and the Kata shim killed with `SIGKILL` during synced writes): each one known is listed with its issue in `tests/kata-known-issues.txt`;
  - Kata's shim failing to start on a socket an earlier VM of the same sandbox left ([kata-containers#14014](https://github.com/kata-containers/kata-containers/issues/14014), still on Kata 4.3.1, about once in 1200 starts): Purgatorium recreates the sandbox's containers when it happens (its data volumes are kept), and the soak reports it as `soak.start-recreated`; the workaround can go once a Kata release fixes it;
  - one `/var/run/netns/cnitest-*` file left on the host per Kata VM start (the namespaces themselves are released): measured by the soak but not judged, to report to Kata;
- **Firecracker, an idea for later.** Firecracker boots in about 125 ms with less memory and a smaller attack surface than QEMU, but a sandbox's create takes about 12 s, nearly all of it the inner Docker and the stack starting, so it would not feel faster. Two ways in, each worth it only on its condition:
  - on Linux, as a variant of the `kata` runtime (`kata-fc`, as `clh` and `qemu` are today): mostly configuration, plus the devmapper snapshotter in containerd, since Firecracker has no virtiofs. Worth it when sandboxes per host start to matter;
  - on Windows Docker Desktop, in place of QEMU inside the `qemu` runtime's container (it needs only `/dev/kvm`, which is there): without virtiofs the guest's root filesystem, certificates, `authorized_keys` and secrets need block images or vsock instead, close to rewriting the runtime. Worth it only if QEMU's overhead becomes a problem there.
- **Freeing more of a sleeping sandbox's disk.** A sandbox now removes its dangling images and build cache as it falls asleep (see [Sleep and wake](sleep-wake.md#cleaning-when-a-sandbox-falls-asleep)). What is left: on an operator setting only, images no container uses (`docker image prune -a`), which loses an image pulled or built but not yet run.
- **GPUs in sandboxes.** Today no sandbox sees a GPU. A sandbox could ask for one at create time, like CPUs and memory, and the list, the panel and the API would show which have one (a *GPU* column with the model, e.g. `RTX 4090`). It suits the sleep model: a sleeping sandbox could give its GPU back, and the next one to wake take it. To work out:
  - per runtime: the NVIDIA driver and `nvidia-container-toolkit` on the host, the device passed to the sandbox container and the toolkit in the foxglove image, so the inner Docker hands it on to the apps; whether and how `sysbox` (the production runtime) passes GPUs through, to check first; Kata only through VFIO, typically one GPU per VM;
  - detecting the host's GPUs at startup and in `check-host.sh` (`nvidia-smi`, Docker's runtimes);
  - limits and quota (`SANDBOX_MAX_GPUS`, the admin beyond), as for CPU and memory;
  - a whole GPU per sandbox, or shared (time-slicing, MIG);
  - what a waking sandbox does when every GPU is taken: wait, refuse, or start without one.
- **Every path into a sandbox through frp, next steps.** Since 0.12.23 every path goes through the frp tunnel: web addresses (Traefik → `<name>-socat:8080` → frps), and the TLS TCP addresses, Docker access and SSH (Traefik → Purgatorium's TCP gateway → the sandbox's frps on `traefik-net`, frpc's tcp proxies). frpc connects **out** of the sandbox, so the same wiring can carry sandboxes whose inside is not directly reachable: a microVM runtime (Kata is the first, Firecracker next), sandboxes on another machine or behind NAT, Kubernetes pods. Still open:
  - the TCP path still needs Purgatorium (while its web service is down, a new connection gets nowhere; an open one stays, and drops only when `p9m-gateway` itself is made anew, at an upgrade): whether Traefik could carry it with TCP routers to frps, which have no Sablier middleware;
  - one rule for staying awake on every path: traffic in the last minute, not an open connection (today: every web request; a `-docker` connection while bytes go through it, never waking a sleeping one, since Docker Desktop reconnects to every context at once; SSH (`-shell-tcp`) while bytes go through it; any other `-tcp` connection not at all, though it wakes one);
  - sandboxes that are meant to talk to each other (one's app using another's database) do it through the TLS TCP addresses; an opt-in shared network is not there.
- **The Hub, next steps.** The [Hub](hub.md) lists the apps builders publish with a label. Still open: a webhook when an app is published (Slack, n8n, a Lemmy bot, without an RSS reader in between); a Hub per team, with **Teams**; a Hub open on the internal network without signing in, for small installs without single sign-on; `p9m.publish.port` to choose which of an app's ports it opens.
- **Backups, next steps.** Left open by the first release of [backups](backups.md):
  - backups without a stop: a snapshot of the filesystem (ZFS, Btrfs, LVM), or the apps' own database dumps;
  - Purgatorium's own state (`data`, `.env`, the certificates, the registry's images), so that a lost server is set up again with its users, tokens and settings too;
  - a mark in the repository when a sandbox is deleted, so that restoring every sandbox on a new server leaves the deleted ones out;
  - a test that regularly restores a backup and checks that its apps answer.
- **Deploy from git, as an image of its own.** Not part of Purgatorium: a separate image, like Watchtower, that whoever wants it runs in their own sandbox next to their app. It looks for a newer version, backs up, updates the app's compose project, and goes back to the old version if the new one does not come up. It pulls, so it needs no webhook and no way into the sandbox.
- **Coding agents inside a sandbox.** Today the agent runs on the user's machine and drives a sandbox from outside (a token for that sandbox and its Docker keys in the project's `.p9m` folder). Next: the agent itself runs in a sandbox, like Docker Sandboxes (`sbx`) on a laptop, but on the team's server: it works next to its apps, and what it builds is at a URL for colleagues at once, which neither Coder (a workspace for writing code) nor an SDK sandbox gives. To work out:
  - an agent image: a foxglove variant with Claude Code, Node, `uv` and `gh` (not Docker's `sandbox-templates` image, which has no dockerd TLS listener, frpc or sshd), as a runtime next to `sysbox`; the user signs in over SSH at first;
  - sleep: a sandbox now sleeps after `idle_timeout` without web traffic, so a working agent would be stopped; an agent session must count as activity (a heartbeat, or a watch on its SSH / `tmux` session);
  - secrets outside the sandbox: a sidecar beside its [egress gateway](egress.md) that adds the model's key (`ANTHROPIC_BASE_URL` pointing at the sidecar) and a GitHub token (`url.<sidecar>.insteadOf`), so the agent never sees them; a per-user secret store in Purgatorium to fill them from (the rest of its traffic is already filtered by the gateway);
  - starting and following a session from the UI: a web terminal, or Claude Code's remote control.
- **Outgoing traffic, next steps.** The [egress firewall](egress.md) is done: a gateway per sandbox, block and monitor modes, allowing on the fly. Left open by its first release:
  - the gateway's image (`p9m-egress`) named by its digest, not only its tag;
  - a CI check that a change under `images/egress` comes with a new `images/egress/VERSION`;
  - the owner's own page (`egress-page`, for owners without the web UI) offering all that the **Outgoing** tab offers: today it has no **Make these the allow list**, no bytes and no base list entries;
  - protocols where the server speaks first (MySQL, SMTP, FTP) in block mode, once Envoy can check a connection before the client speaks;
  - the host's addresses found at run time too (what `HOST_DOMAIN` and `HOST_ADDRESS` resolve to), not only from `HOST_ADDRESSES`.
- **Teams:** a sandbox owned by a group, so several people see and manage it, and other teams do not; optionally a quota per team.
- **A hard disk quota per sandbox.** Today a sandbox above its disk limit is only flagged (see [Disk](resources.md#disk)). One user could fill the disk for everybody. Two ways to compare: its volumes under a project quota of the file system (XFS or ext4), or its `docker_data` as a fixed-size ext4 image, loop-mounted through the local volume driver (`type=ext4`, `o=loop`); to work out: which file systems servers have, its other volumes and its container's own layer, moving existing sandboxes' data, resizing (only while stopped), the archive, Docker Desktop.
- **A limit on disk speed per sandbox.** CPU and memory are limited, reading and writing the disk is not, so a busy sandbox can slow the others. Docker has the limits (`blkio_config`); to work out: which device, runtimes with a VM, and whether a weight is enough instead of a fixed rate.
- **Kubernetes support:** move the runtime layer behind the Docker-specific code; Sablier's Kubernetes provider helps here.

