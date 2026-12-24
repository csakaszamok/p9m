# When creating a sandbox is slow

Is it the server and sysbox, or Purgatorium? `sysbox-bench.sh` makes sysbox containers of its own, without Purgatorium, and times each step. It is one file and works on any Linux host with Docker and sysbox, so you can also compare two servers, or a server before and after a sysbox update.

Fetch it, read it, run it (as a user who may use `docker`, else with `sudo`):

```bash
curl -fsSLO https://raw.githubusercontent.com/csakaszamok/p9m/main/scripts/sysbox-bench.sh
less sysbox-bench.sh
bash sysbox-bench.sh --images foxglove --full
```

`--images foxglove` takes the images sandboxes are made of; without it, plain public ones from Docker Hub. `--full` measures twice: a bare container, and one with a network, a volume, a CPU limit and bind mounts, near what a sandbox has. It should take about two minutes, plus the first pull of the images; without `--full`, about one.

It is made for a server in use: it says first what it will do (`--dry-run`: only that), makes one container at a time with at most 1 GB of memory, and removes exactly its own containers, networks and volumes, also after Ctrl-C. The images it pulled stay.

## What it measures

- **`docker`**: a container with its own Docker, as the `sysbox` runtime. How long until its Docker answers, and until a first small container has run in it (its image comes from the host, not from the network).
- **`vm`**: a container with systemd and no Docker, as the `sysbox-vm` runtime. How long until systemd has started; *degraded* means started, but one of its services failed, and it says which.
- Beside each, the same create and start with plain `runc`: the difference is sysbox's own share.

The median, the fastest and the slowest round are shown, with the facts of the host that matter (CPU, load, disk, storage, versions).

## Compare it with a sandbox

Purgatorium writes the steps of each create to its log:

```bash
docker compose logs p9m p9m-executor | grep '\[create\]'
```

- **The measurement is slow too:** it is the host. If plain `runc` is slow as well, look at Docker, the disk and the load; if only `sysbox-runc` is, look at sysbox (`systemctl status sysbox-mgr sysbox-fs`, its version, the kernel).
- **Mostly fast, now and then slow:** something else on the server gets in the way. More rounds show how often: `--rounds 20`.
- **The measurement is fast, the create is not:** the time goes to what Purgatorium does around the container. `compose up` in the log is the sandbox's container and its helpers, `inner stack` the template's containers inside, images pulled included.
- **Only slow with `--full`:** `--add network`, then `--add volume` and so on, shows which of them costs the time.

`--json` prints the same numbers, every round included, for a program to compare; it holds no host name. `--parallel 4` makes four at once. All options: `bash sysbox-bench.sh --help`.

## Docker first, on a busy server (optional)

Making a sandbox is mostly the work of Docker, containerd and sysbox. When the sandboxes keep all the processors busy, these wait in the same queue. You can put them first; Purgatorium never does this itself:

```bash
for s in docker containerd sysbox-fs sysbox-mgr; do sudo systemctl set-property "$s.service" CPUWeight=1000; done
```

It works at once and stays after a reboot; nothing is restarted. It is a weight, no limit: it counts only while the processors are busy. The price: a sandbox that keeps Docker busy, with builds or many starts and stops, takes more from the others.

To undo it, set the usual weight again:

```bash
for s in docker containerd sysbox-fs sysbox-mgr; do sudo systemctl set-property "$s.service" CPUWeight=100; done
```
