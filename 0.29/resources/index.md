# CPU, memory and disk

## CPU and memory

Every sandbox runs with a CPU and memory limit: the sandbox and everything inside it share it (the inner containers live in the sandbox container's cgroup). New sandboxes get `SANDBOX_CPUS` / `SANDBOX_MEMORY` (default 2 CPUs, 4 GB); on create (**Advanced**) or later (**Resources…** in the panel, `PATCH /sandboxes/:name` with `cpus`, `memory`) a user can raise their sandbox's limits up to `SANDBOX_MAX_CPUS` / `SANDBOX_MAX_MEMORY` (default 4 and 8 GB), the admin up to the host's size. A change applies at once without a restart (`docker update`) and is kept in the sandbox's compose file. Memory below what a running sandbox uses now is refused (stop it first). There is no swap beyond the memory limit.

The panel shows the sandbox's current CPU and memory against its limits (sampled every 10 s), and the list a short *CPU · Mem* column for running sandboxes. Both are read from the sandbox's own cgroup on the host, so they count everything in it, its inner containers too; `docker-compose.yml` mounts the host's `/sys/fs/cgroup` read-only for that. Without that mount (an older `docker-compose.yml`, or a cgroup v1 host) they come from Docker's stats, which for a `sysbox` sandbox count only its own processes (its inner Docker, the tunnel) and not the apps it runs: the server log says so at start. The API gives `limits` (`cpus`, `memory` in bytes) and, for a running sandbox, `usage` (`cpu` in cores, `memory`, `memory_limit`).

The admin's **Overview** has the whole host under *Host resources*: a CPU and a memory bar each. The solid part is what the running sandboxes use now; the lighter solid part after it is the rest of the server (Purgatorium itself, Traefik, Sablier, the host's Docker, the system), so the two together are what the host uses, as `htop` shows it; the striped part is what the sandboxes' limits reserve. The whole-server number is read from the host's `/proc/stat` (busy time, iowait counted as idle) and `/proc/meminfo` (`MemTotal` − `MemAvailable`); on Docker Desktop these are its VM's. In `GET /sandboxes/summary` it is `resources.cpu.server` and `resources.memory.server`, missing where it cannot be read (then only the sandboxes' part is shown).

## Ready sandboxes

With `SANDBOX_POOL=1` (up to `3`; `0`, the default, is off) Purgatorium keeps that many sandboxes running that belong to nobody yet. Who creates a sandbox with the default runtime, the `empty` template and the default sizes and sleep times gets one of them: only its owner, the keys and the registry password are still written, so nothing has to start. Another is made afterwards, 10 seconds after the last create, or after a minute at the latest where creates keep coming, and never while a sandbox is being made or started.

One is given only when the create asks for nothing of its own: the default runtime, the `empty` template, and the server's default CPUs, memory and sleep times. Extra SSH keys may be there. A ready one has a user's sleep times: where `SANDBOX_MAX_IDLE_TIMEOUT` or `SANDBOX_MAX_DEEP_SLEEP_AFTER` is below the `empty` template's default, the admin, whom these do not limit, is never given one. Any other create, and one that finds none ready, makes a sandbox as always.

Medians of 10 creates each on a GitHub runner (4 CPUs, nothing else running, 2026-12-23, `tests/pool.sh`), in seconds since the request. Another server is faster or slower, and a busy one slower:

| `sysbox`, empty template                  | The answer | SSH lets you in | Its Docker answers |
| ----------------------------------------- | ---------- | --------------- | ------------------ |
| `SANDBOX_POOL=0`                          | 1.02       | 1.36            | 1.42               |
| `SANDBOX_POOL=1`, a ready one is given    | 0.08       | 0.37            | 0.23               |
| ... none is ready, right after a hand-out | 1.12       | 1.46            | 1.67               |

The other runtimes, the same way (2026-12-24):

| Empty template                    | The answer | SSH lets you in | Its Docker answers |
| --------------------------------- | ---------- | --------------- | ------------------ |
| `sysbox-vm`, `SANDBOX_POOL=0`     | 1.47       | 3.76            | no Docker          |
| `sysbox-vm`, a ready one is given | 0.11       | 0.42            | no Docker          |
| `kata`, `SANDBOX_POOL=0`          | 1.87       | 3.33            | 3.82               |
| `kata`, a ready one is given      | 0.12       | 0.45            | 0.30               |
| `qemu`, `SANDBOX_POOL=0`          | 0.83       | 3.23            | 3.46               |
| `qemu`, a ready one is given      | 0.28       | 0.61            | 0.43               |

With `kata` and `qemu` the answer waits until the VM itself sees its owner's keys, which can take up to a second; `gvisor` is treated the same way. A create that finds none ready was 0.1 to 0.3 s slower than one without the pool.

What one costs, all the time, until it is given: its containers use about 80 MB of memory and 4% of a CPU core on `sysbox` (measured on the same kind of machine). Of the host's memory one takes about 65 MB on `sysbox-vm`, 420 MB on `kata` and 340 MB on `qemu`, which run a whole VM each (an earlier measurement had about 500 MB for both). Users' sandboxes come first: none is made while `SANDBOX_MAX_TOTAL` leaves no place, while less than 2 GB of the host's memory would be left if it used all of its limit, or while the disk has no room for one more; and a ready one is removed when the users' sandboxes need its place or its memory.

**One is enough on most servers** with `sysbox` or `sysbox-vm`; 2 if sandboxes are often made within half a minute of each other. With `kata` and `qemu` leave it at 0, or 1 where 500 MB of memory can be spared. The ready ones are of the default runtime; with one that is not `sysbox`, `sysbox-vm`, `gvisor`, `kata` or `qemu` none is kept, and the log of `p9m-executor` says so.

The admin's **Overview** shows them under *Host resources*: how many of them are ready, what they use, and while one is missing, why. They are in no list, not the admin's either. After an update, or a change of the settings they are made with, all of them are made anew.

## Disk

Disk use is everything a sandbox keeps on the host: every volume of its compose project and the writable layers of its containers. The volumes are `docker_data` (the inner Docker's images, containers and volumes; for a `qemu` sandbox one disk image file, counted by the blocks it takes, not its size) and the sandbox's own folders `/opt`, `/root`, `/home` and `/srv` (a `sysbox-vm` sandbox: `/etc`, `/usr`, `/var`, `/opt`, `/root`, `/home`, `/srv`, and no `docker_data`; its system folders by their upper folders, its own changes, since the base its image's sandboxes share is not counted); the writable layers are what its containers (the sandbox container and the helpers next to it, such as frps) wrote outside those volumes, `/tmp` or installed packages say. The base images its containers start from are shared by all sandboxes and not counted. On a server with [hard limits](#the-hard-disk-limit) the kernel counts all this, and nothing is measured. Elsewhere, and for a sandbox that has no hard limit yet, Purgatorium measures the volumes from outside with `du`, all of them in one short-lived container that gets at most half a core, and then reads the writable layers of its containers from Docker. One sandbox is measured at a time: a running one again after 15 minutes, or after 20 times what its last measurement took if that is longer, so a large one with many files is measured less often (but about every 6 hours at least); an asleep one once after it stopped (its size does not change while it sleeps). A measurement that fails, or that takes longer than 30 minutes, leaves the last numbers and is tried again by the same rule (if only the writable layers could not be read in that time, the volumes' new numbers are kept); one that is in the way of a delete or a restore is ended. The results are kept in `data/executor/disk-usage.json`. The **Resources** tab shows the total, how long ago it was measured, and the sandbox's disk limit, `SANDBOX_DISK` (20 GB by default); the admin can set another one per sandbox (**Change limits…**, or `PATCH /sandboxes/:name` with `disk`). The limit applies to the total. In the API `disk.used` is the total and `disk.parts` what it is made of (each volume under its name in the compose file, and `containers`), `disk.paths` where the sandbox sees each volume; with a hard limit `disk.hard` says where the kernel stops it (`held`, in bytes) and how many files it has of how many (`files`, `files_held`), and `disk.waits` that it gets one, or gets it for all its files, at its next start.

The sandbox list has a **Disk** column with the last measurement (hover: the limit, how long ago it was measured and the parts, e.g. *1.2 GB: inner Docker 143 MB, /root 900 MB, /home 150 MB, containers 10 MB*; the Resources tab's Disk row says the same); the list never waits for `du`, and a new sandbox says *measuring…* until its first one. From 80% of the limit the number is yellow, and from 95% red. Above the limit the panel and the sandbox list show ⚠ and suggest cleaning up (`docker system prune` in the sandbox, or what is kept in its folders). Without a hard limit (below) it is **only a warning**: nothing is stopped or refused, and a sandbox can use more until the host's disk is full. For a qemu sandbox the disk limit is a hard one: it sizes the VM's inner Docker disk, and a raised limit applies when the container is next created anew (a wake from deep sleep), not on a plain wake or restart.

### The hard disk limit

On a Linux server whose disks have [project quotas](https://csakaszamok.github.io/p9m/0.29/install/#a-hard-disk-limit-per-sandbox), a sandbox's disk limit is a hard one: the kernel stops what writes above it, inside the sandbox and in its inner containers, with `Disk quota exceeded` (on XFS `No space left on device`). The other sandboxes go on. Removing files makes room again.

- **Everything counts together:** the volumes, the container's own files, Docker's files for it, and the sandbox's SSH host keys.
- **The number of files is limited too:** one per 8 KB of the limit, about 2.6 million for 20 GB.
- **`p9m-quota` sets the limits,** a small service that only `docker-filter` can ask. A new sandbox does not start without its limit: if `p9m-quota` does not run, making one fails and says so. Sandboxes that have their limit wake up all the same, but for one in deep sleep, whose container is made anew.
- **What a sandbox uses is the kernel's own count,** so the number is always of now, and nothing goes through its files for it. It is one number: how much each volume takes is not said.
- **From 95% of the limit** the list, the Overview and the **Resources** tab show ⚠, and the tab says what to do: delete what is not needed, or have the admin raise the limit. The number of files counts for this as well.
- **A limit that the admin changes** counts at once, while the sandbox runs too. (A `qemu` sandbox's disk grows as [above](#disk).)
- **A sandbox that uses more than its limit,** because the limit was lowered or came later than its files, may use 1 GB more than it does now. When it uses less, its next start brings it down to its limit.
- **Copies and restored backups** have their limit before their data comes. One that does not fit fails, and says why ([Copy a sandbox](https://csakaszamok.github.io/p9m/0.29/copy-sandbox/#its-disk-limit), [Backups](https://csakaszamok.github.io/p9m/0.29/backups/#restoring)).
- **A full sandbox still starts,** so its owner can remove files: it gets 100 MB more for the first two minutes.
- **With the `sysbox` runtimes** a few system folders that Sysbox keeps on the server itself, such as `/var/lib/kubelet`, do not count yet.
- **Sandboxes made before the quotas were on** get their hard limit at their next start: a wake, a stop and a start, or **Restart** in the console. A restart of the server does not count. That start goes through all of the sandbox's files once: a few seconds, or minutes for millions of files. Until then they have only the warning, as on a server without quotas and on Docker Desktop. The admin's **Overview** names those that still wait, as does `docker compose logs p9m-quota`; where the limits only warn, it says why. If it does not work, the sandbox starts without a hard limit, and `docker-filter` logs why. While its files are still being gone through it does not start, and neither when that stopped halfway: its next start tries again, and `docker compose logs p9m-quota` says what went wrong. A path of more than 8 KB is too long for it, for example, as with thousands of folders inside each other: remove those on the server.

## The registry's limit

The images that a sandbox pushed to Purgatorium's registry are not in the sandbox, so its disk limit does not count them. They have a limit of their own, `SANDBOX_REGISTRY`: 10 GB for each sandbox, `0` for none. The **Registry** tab shows how much of it is used, in yellow from 80% and in red from 95%.

- **What counts:** the images that have a tag, as they are stored (compressed). A layer that several images of a sandbox have counts once; one that another sandbox's images have as well counts for both.
- **Above the limit the next push is refused,** for the admin too: `docker push` says `413 Request Entity Too Large`, with some versions of Docker the reason as well. Pulls, and the apps that run, go on.
- **Deleting makes room at once:** delete versions on the **Registry** tab, then push again. A version whose tag went to a newer push (`latest`) does not count any more either.
- **The disk gets it back at the weekly cleaning.** Until then deleted, replaced and unfinished images stay there, and together with the others they may take twice the limit. Above that nothing more can be pushed until the cleaning.
- **A push that has begun is not stopped at the limit,** so one large image can go over it. Docker asks for leave again between the layers of a long push, and at twice the limit it gets no further.
- **A removed sandbox's images** count for no other sandbox, and go by themselves after 30 days (`REGISTRY_KEEP_DELETED`), or when the admin frees its name ([A removed sandbox's name and images](https://csakaszamok.github.io/p9m/0.29/security/#a-removed-sandboxs-name-and-images)).
- **A sandbox that already had more** when the limit came keeps its images, and can push again when it is under the limit.

## What a user has in all

A user's sandboxes, images and archives are added up beside `USER_DISK`: 100 GB for each user, `0` for no limit. The admin's own have no limit. Nothing is refused above it yet: it is only shown.

- **Where:** a user sees it on their **Overview** (with `USER_CONSOLE=advanced`), in yellow from 80% and in red from 95%; the admin sees it for every owner under *Per owner*, in the column **Storage**. In the API it is `storage` in `GET /sandboxes/summary`.
- **What counts:** what the sandboxes keep on the disk, the sleeping ones too; their images in the registry that have a tag; the images of deleted sandboxes, until they go; and the archives. A layer that the images of two sandboxes have counts for both.
- **What does not:** kept [backups](https://csakaszamok.github.io/p9m/0.29/backups/index.md), what the registry's weekly cleaning takes, and a sandbox whose disk was not measured yet.
- **Deleting a sandbox makes an archive,** which counts too. To make room, delete that one for good as well, on the **Archived** page: signed in in the browser, since an access token cannot. Tick its images there too, if it has some: once the archive is gone you cannot delete them any more, and they count until they go by themselves or the admin frees the name ([Deleting an archive for good](https://csakaszamok.github.io/p9m/0.29/archive/#deleting-an-archive-for-good)).
- **It is counted once a minute at the most,** so what you delete may take a minute to show.
