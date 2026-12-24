# The system folders of a `sysbox-vm` sandbox

A `sysbox-vm` sandbox keeps `/etc`, `/usr`, `/var` and `/opt` across sleep, deep sleep and a recreated container, as a VM keeps its disk ([The sysbox-vm runtime](https://csakaszamok.github.io/p9m/0.26/runtimes-templates/#the-sysbox-vm-runtime-vm-no-docker)). How it keeps them changed in 0.23.7, and where the files are in 0.26.0.

## What it is

- **Before:** each folder was a named volume that Docker filled with the image's folder when the sandbox was created (about 145 MB). The copy made a create take 6 to 6.6 seconds on an idle host for the sandbox container alone, and about 10 seconds under load.
- **Now:** each folder is an overlay. The image's folders are copied once per image into a **base**, which every sandbox of that image shares and nobody writes to. Each sandbox keeps its own changes in an **upper folder** in a volume of its own. A create copies nothing: the sandbox container's create and start take about 3 seconds, and the upper folders hold about 8.5 MB after the first boot.

Inside the machine nothing is different: the owners are root's, setuid programs work, and `apt install`, a changed file and a deleted file all survive sleep, deep sleep and a recreated container.

Sandboxes made before 0.23.7 keep their named volumes and work as before. Nothing moves them.

## Where the files are

In Docker volumes, which only short-lived helpers with fixed commands write. `<stack>` is Purgatorium's own compose project, `p9m` unless you changed it.

```
<stack>_base_sha256.<image digest>.<uid>.<gid>      a base, shared by the sandboxes of that image
    image                                           the image it was copied from (repository@sha256:…)
    complete                                        there once the copy is whole
    etc/ usr/ var/ opt/                             the image's folders, owners shifted (below)
<sandbox>_system                                    the sandbox's own
    <dir>/upper                                     its own changes (overlay's upper folder)
    <dir>/work                                      the kernel's work folder
<sandbox>_system_<dir>                              the overlay of the two, mounted at /<dir>
opt/sandboxes/<owner>/<sandbox>/system-base         the sandbox's pin: the image reference, then the base's key
                                                    (Pool/<sandbox>/ for one given as a ready sandbox)
```

The compose file of the sandbox names both folders in each overlay volume's options, by where Docker keeps the two volumes on the host. The pin says which base it is: a recreated container, a wake from deep sleep, a restore in place and a restart of Purgatorium all use the same one. If Docker's data folder was moved, the sandbox's next start through Purgatorium makes the overlay volumes and its containers again with the new paths. Nothing is lost: the files are in the other two volumes. A visit to an app of a sleeping sandbox does not do this: its containers still name the old paths and do not start, so start the sandbox in the console once.

**The container `<sandbox>-holder` belongs here. It never runs, and must not be removed.** Docker does not know that an overlay uses other volumes: to it `<sandbox>_system` and the base are unused. The holder names both, so Docker refuses to remove them, also while the sandbox is in deep sleep and has no other container. Purgatorium makes it again before each start of the sandbox and whenever Purgatorium itself starts, if it is missing or of an earlier release's image.

> **Never run `docker volume prune -a` (or `docker system prune -a --volumes`) on a server with sandboxes.** `docker container prune` and `docker system prune` remove the holders, as containers that do not run. A `docker volume prune -a` after that, before Purgatorium was restarted, deletes what the sandboxes changed in their system folders. The other volumes of a sandbox in deep sleep have no holder at all, and any `docker volume prune -a` deletes them. After a `docker container prune`, restart Purgatorium.

A sandbox made by 0.23.7 to 0.25 has its upper folders in its own directory (`system/<dir>`) and its base under `opt/sandboxes/.Bases`. Purgatorium moves it into volumes at the first start of 0.26 (below).

## The move of a sandbox made by 0.23.7 to 0.25

It is part of [making every sandbox anew](https://csakaszamok.github.io/p9m/0.26/upgrading/#every-sandbox-is-made-anew-once), one sandbox after another:

1. While the sandbox still runs, Purgatorium makes its base as a volume, from the image its pin names, and an empty `<sandbox>_system` with its holder. If the image cannot be had, or the disk has less free than twice what the upper folders take, the sandbox is not touched: it runs on, and the log and the console say why. A restart of the sandbox tries again.
1. The sandbox is stopped. A helper without a network, which only reads the old folders, copies the upper folders into the volume, then reads both sides and compares every file: type, mode, owner, content, hard links and all attributes. The log names the sandbox and the size: it is away for that long.
1. Only if both sides are the same are its old containers and overlay volumes removed, its compose file written, the new overlay volumes made (also for one in deep sleep: an archive or a backup reads the system folders through them), and its new containers started. If the copy fails, the old containers start again.
1. Once the sandbox runs on its volume, `system/` is removed from its directory. One that was asleep keeps it until it has started and Purgatorium has seen it run: at that start, or at Purgatorium's own next start.

If Purgatorium is stopped on the way, its next start begins the copy again from the old folders, so nothing the sandbox wrote meanwhile is lost. The new volume is thrown away for that only while no sandbox ran on it and the old folders are whole. If the volume is there and the compose file names the old folders all the same (somebody put an older file back), Purgatorium touches neither and says so: put the newer file back. Sockets are not copied: the services that use them make them again. The bases under `opt/sandboxes/.Bases` are removed when no sandbox names them any more.

## Why the owners are shifted

Sysbox runs every container as the same range of host ids: the `sysbox` line of `/etc/subuid` and `/etc/subgid`, usually from 165536. It maps those ids for the container's bind mounts and volumes, but not for an overlay that Docker mounts for it. A base with the image's owners (host root) would be "nobody's" inside the machine, and systemd fails ("Permission denied" on `/etc`).

So the base is made with every owner moved up by the first id of Sysbox's range (root becomes 165536, a group 42 becomes 165578), and the upper folders belong to the range's first id. The kernel writes the machine's changes into the upper folder as that id, which is root inside. Purgatorium reads the range from the host's `/etc/subuid` and `/etc/subgid` with a short-lived helper (it is never guessed) and names the base after it, so a base made for another range is never used.

## How a base is made

The first create of a sandbox with an image Purgatorium has not seen:

1. Purgatorium looks up the image's digest, and pulls the image first if it is not on the host.
1. It makes the base's volume, and two helper containers, both without a network. One is of that image: it runs as root, with `runc` (not Sysbox) and with nothing mounted, and GNU tar writes `/etc`, `/usr`, `/var` and `/opt` to its output, with an owner map and a group map that shift every id. The other is of `debian:13-slim` (pulled the first time): it has only the new volume, and unpacks that output into it. So no program of the image ever sees the volume. Setuid and setgid bits and file attributes are kept; device nodes are not. Docker's own `/etc/hosts`, `/etc/hostname` and `/etc/resolv.conf` are left empty, as in the image.
1. The second helper writes the image reference into the volume, makes it read-only, and last writes `complete`. A base without it is removed and made again.

This takes a few seconds, once per image digest. A copy that takes more than 15 minutes, or is larger than 20 GiB, is stopped. Two creates at the same time make it once. A copy that fails leaves nothing behind, and the next create tries again. A base that is there is never changed or removed while a sandbox's compose file or pin names it. If a sandbox's base is gone, its next start makes it again from the image reference in its pin.

## Which bases go

A base that no sandbox's compose file or pin names is removed, once it is more than an hour old (a create may have just made it). Purgatorium checks each time a sandbox is deleted, and when it starts. One that a holder still names stays. Archives and backups do not need the base:

- An archive holds the whole folders, as the machine saw them (the volumes' archives).
- A backup holds the upper folders and the sandbox's `system-base`. A restore makes the base again from that image reference if it is gone (by its digest, so the copy is the same). A pin from a backup must name the image by the digest its base is named after: a tag, or another digest, is refused, so a backup cannot make Purgatorium run another image of the repository.

## Backups, restores, archives and copies

- **A backup** saves each upper folder as that folder's volume (`system_etc`, `system_usr`, …), with the overlay's whiteouts (device 0:0, a deleted file), its opaque folders (`trusted.overlay.*` attributes) and the owners, by number. The base is not in the backup. As before, the apt cache, `/var/tmp` and the journal are left out.
- **A restore in place** empties each upper folder while the sandbox's containers are down, and loads it from the backup.
- **A restore as a new sandbox, or onto another server,** puts the new sandbox on the base its backup names first, and its holder with it. If that base is not on the host, Purgatorium makes it from the image reference in the backup, but only from the repository the runtime uses: a backup cannot make Purgatorium pull and run another image. A backup made where Sysbox's range was different is refused, because the owners in its upper folders would be wrong.
- **A backup made before this release** (whole volumes `sandbox_etc`, …) restored as a new sandbox gives that sandbox named volumes again, as such a sandbox had.
- **An archive** exports each folder whole, through the overlay, while the sandbox is stopped. `<sandbox>_system` is not in the archive: the same files would be there twice.
- **A copy** packs each folder whole, through the overlay, while the sandbox is stopped. It unpacks into the new sandbox's overlay, so the copy's upper folders hold the whole folders. A copy works between servers and between images, at the cost of space. A copy of a sandbox made before this release (whole volumes) is refused, since a new sandbox has overlays: restore one of its backups as a new sandbox instead.
- **Disk use** counts the upper folders, not the shared base.
- **A delete** removes the holder first, then the sandbox's containers and volumes, `<sandbox>_system` last. A new sandbox is not made on a `<sandbox>_system` that an earlier one of its name left behind: the message says how an admin removes it.

## The Docker filter

The filter allows a volume with options only in exactly this shape:

```
type=overlay, device=overlay,
o=lowerdir=<base volume's folder>/<dir>,upperdir=<<project>_system's folder>/<dir>/upper,workdir=<…the same…>/<dir>/work
```

The volume's name must be `<project>_system_<dir>`, and its project must be a sandbox. Where the two volumes are, the filter asks Docker itself. The base must have Purgatorium's label `p9m.base`, and `<project>_system` the label `p9m.system`; a volume of either kind can have no options. The filter checks an overlay's options again at every container made on it. Any other option is refused: a bind of a host folder, a second lower folder, `index=off`, another device.

Docker finds the two folders by the volumes' names, at every start of a container that may have been made long before, and lets either volume be removed meanwhile (unless a holder names it). So the names decide, not the labels a volume has at the moment: a volume whose name ends with `_system`, or is a base's, is made only with its label and without options, and one that is there without the label is mounted in no container.

No sandbox can mount a base or `<project>_system` itself. The helpers can, each with its one fixed command and in its one place: `base-unpack` (a base), `system-folders` (makes the empty upper and work folders), `system-move` (copies an older sandbox's upper folders: it reads that same sandbox's `system/`, as a subpath of the sandboxes' volume), the backup and the disk measurement (one upper folder each, by its subpath; the measurement read-only), and the holder (both, read-only; it can be made, looked at and removed, never started). So nobody but the sandbox itself can put a link there, and Docker finds the folders inside volumes, not in a folder that `p9m-executor` can write.

The older shape, with the folders under `opt/sandboxes`, is refused. A sandbox that could not be moved runs, sleeps and wakes with the containers it has, and no new ones can be made for it.

Only the helper that reads the id range (label `p9m.helper=subid`, on Purgatorium's helper image) may mount `/etc/subuid` and `/etc/subgid`, read-only, and nothing else of `/etc`.

## An image upgrade: a migration, not yet built

A new `-sysbox-vm` image does not change the system folders of an existing sandbox. The same was true of the named volumes before: they were filled from the image once, and after that they belonged to the machine (`apt upgrade` updates them). Purgatorium's image migration still moves the sandbox's container to the new image. Only the image's root outside the four folders (the `/bin` and `/lib` links, `/boot`, empty mount points) comes from it.

Putting a sandbox on a newer base cannot be done by swapping the lower folder. The upper folder records changes against the old base. dpkg's state in `/var/lib/dpkg` (in the upper folder once anything was installed) would describe the old packages while the files under `/usr` came from the new ones. A migration has to be explicit and per sandbox:

1. Stop the sandbox and take a safety backup.
1. Make the base of the new image.
1. Build a new upper folder: for every path that the old upper folder holds, compare it with the old base and the new base. Keep the machine's change when the image did not change that path. Take the new base's version when only the image changed it. Report a conflict when both changed it, for the owner to decide. Whiteouts are kept only where the new base still has the path.
1. Run `dpkg --configure -a` and `apt-get -f install` in the machine at its next start, and keep the old upper folder until the owner confirms.

An easier alternative, also explicit: run `apt full-upgrade` inside the machine, as on any VM. Only the image's root changes then. Neither is built yet. Until one is, a `sysbox-vm` sandbox stays on its base for its whole life.

## Limits

- **Sysbox's shared id range only.** The design depends on every Sysbox container using the same range, which is Sysbox CE's default. With exclusive per-container ranges, the base's owners would be wrong in every container but one.

- **A base's content is not tied to the digest in its name.** Purgatorium fills it from that image, but nothing checks it afterwards: whoever controls `p9m-executor` could fill a new base with anything, for the sandboxes made on it.

- **Keep the name of the install folder** (and `COMPOSE_PROJECT_NAME`), or set `COMPOSE_PROJECT_NAME` in `.env` to the old name when you rename the folder. The bases are named after Purgatorium's compose project, and `docker-filter` keeps the sandboxes on them from any other project, since that could be a copy of the install. Under another name no `sysbox-vm` sandbox starts, is backed up or can be deleted; the log and the start say so, with the name to set. Nothing of them is lost or touched.

- **A sandbox whose system folders cannot be found is not archived, backed up, copied or deleted.** Each reads them through the overlay volumes. If one is missing it is made again, but not for a sandbox that [was not moved](#the-move-of-a-sandbox-made-by-0237-to-025) yet: its changes are in its folder `system`, so start it once, which moves it, then delete it (the move needs room on the disk). If it cannot start, its image being gone for example, an admin who does not need the changes removes that folder `system`, and then it is as in the second case below. Where that does not help, the delete is refused with the reason, since the archive would lack them without a word:

  - `<sandbox>_system` is there, but its overlays cannot be made (its base cannot be had, its `docker-compose.yml` is damaged or its directory is gone): nothing is lost. Put that right and delete it again. The refusal names the two commands for an admin who does not need the changes: they remove that volume for good, and then it is as below.
  - `<sandbox>_system` itself is gone: the changes are lost. **To delete the sandbox all the same**, put an empty file `system-lost` into its folder, in Purgatorium's folder on the host, and delete it again. Its archive then has everything but the system folders, and its `manifest.json` says `"system_folders_lost": true`. The file does nothing while the volume is there, and goes at the sandbox's next start.

  ```
  sudo sh -c 'touch opt/sandboxes/*/<sandbox>/system-lost'   # * is its owner, or Pool
  ```

- The upper folder and the work folder must be on the same file system, which they are: both are in the sandbox's own volume.
