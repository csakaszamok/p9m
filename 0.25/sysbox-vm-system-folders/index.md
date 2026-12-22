# The system folders of a `sysbox-vm` sandbox

A `sysbox-vm` sandbox keeps `/etc`, `/usr`, `/var` and `/opt` across sleep, deep sleep and a recreated container, as a VM keeps its disk ([The sysbox-vm runtime](https://csakaszamok.github.io/p9m/0.25/runtimes-templates/#the-sysbox-vm-runtime-vm-no-docker)). How it keeps them changed in this release, for new sandboxes only.

## What it is

- **Before:** each folder was a named volume that Docker filled with the image's folder when the sandbox was created (about 145 MB). The copy made a create take 6 to 6.6 seconds on an idle host for the sandbox container alone, and about 10 seconds under load.
- **Now:** each folder is an overlay. The image's folders are copied once per image into a **base**, which every sandbox of that image shares and nobody writes to. Each sandbox keeps its own changes in an **upper folder** in its own directory. A create copies nothing: the sandbox container's create and start take about 3 seconds, and the upper folders hold about 8.5 MB after the first boot.

Inside the machine nothing is different: the owners are root's, setuid programs work, and `apt install`, a changed file and a deleted file all survive sleep, deep sleep and a recreated container.

Sandboxes made before this release keep their named volumes and work as before. Nothing moves them.

## Where the files are

```
opt/sandboxes/.Bases/sha256.<image digest>.<uid>.<gid>/   a base, read-only (0555), shared
    image                                              the image it was copied from (repository@sha256:…)
    etc/ usr/ var/ opt/                                the image's folders, owners shifted (below)
opt/sandboxes/<owner>/<sandbox>/
    system-base                                        the sandbox's pin: that image reference, then the base's folder name
    system/<dir>/upper                                 its own changes (overlay's upper folder)
    system/<dir>/work                                  the kernel's work folder
```

The compose file of the sandbox names its base in each overlay volume's options (`lowerdir=…/.Bases/<key>/<dir>`). That pins the sandbox to the base it was made on: a recreated container, a wake from deep sleep, a restore in place and a restart of Purgatorium all use the same base. The volumes are mounted with `nocopy`, so Docker copies nothing into them.

The name `.Bases` cannot be an owner's folder: owner folder names are lower case.

## Why the owners are shifted

Sysbox runs every container as the same range of host ids: the `sysbox` line of `/etc/subuid` and `/etc/subgid`, usually from 165536. It maps those ids for the container's bind mounts and volumes, but not for an overlay that Docker mounts for it. A base with the image's owners (host root) would be "nobody's" inside the machine, and systemd fails ("Permission denied" on `/etc`).

So the base is made with every owner moved up by the first id of Sysbox's range (root becomes 165536, a group 42 becomes 165578), and the upper folders belong to the range's first id. The kernel writes the machine's changes into the upper folder as that id, which is root inside. Purgatorium reads the range from the host's `/etc/subuid` and `/etc/subgid` with a short-lived helper (it is never guessed) and names the base after it, so a base made for another range is never used.

## How a base is made

The first create of a sandbox with an image Purgatorium has not seen:

1. Purgatorium looks up the image's digest, and pulls the image first if it is not on the host.
1. A helper container of that image runs as root, with `runc` (not Sysbox), with no network and only its own new, empty temporary folder under `opt/sandboxes/.Bases` mounted (never the other bases, which other sandboxes run on). GNU tar copies `/etc`, `/usr`, `/var` and `/opt` into it with an owner map and a group map that shift every id. Setuid and setgid bits and file attributes are set after the owners, as tar always does. Docker's own `/etc/hosts`, `/etc/hostname` and `/etc/resolv.conf` are left out (empty files, as in the image).
1. Purgatorium writes the image reference into the folder, gives the folder its name and makes it read-only.

This takes a few seconds, once per image digest. Two creates at the same time make it once. A copy that fails leaves nothing behind, and the next create tries again. A base that is there is never changed or removed while a sandbox's compose file or pin names it. If a sandbox's base is gone (Purgatorium's folder restored without `.Bases`, say), its next start makes it again from the image reference in its pin.

## Which bases go

A base that no sandbox's compose file or pin names is removed, once it is more than an hour old (a create may have just made it). Purgatorium checks each time a sandbox is deleted, and when it starts. Archives and backups do not need the base:

- An archive holds the whole folders, as the machine saw them (the volumes' archives).
- A backup holds the upper folders and the sandbox's `system-base`. A restore makes the base again from that image reference if it is gone (by its digest, so the copy is the same). A pin from a backup must name the image by the digest its base is named after: a tag, or another digest, is refused, so a backup cannot make Purgatorium run another image of the repository.

## Backups, restores, archives and copies

- **A backup** saves each upper folder as that folder's volume (`system_etc`, `system_usr`, …), with the overlay's whiteouts (device 0:0, a deleted file), its opaque folders (`trusted.overlay.*` attributes) and the owners, by number. The base is not in the backup. As before, the apt cache, `/var/tmp` and the journal are left out.
- **A restore in place** empties each upper folder while the sandbox's containers are down, and loads it from the backup.
- **A restore as a new sandbox, or onto another server,** puts the new sandbox on the base its backup names first. If that base is not on the host, Purgatorium makes it from the image reference in the backup, but only from the repository the runtime uses: a backup cannot make Purgatorium pull and run another image. A backup made where Sysbox's range was different is refused, because the owners in its upper folders would be wrong.
- **A backup made before this release** (whole volumes `sandbox_etc`, …) restored as a new sandbox gives that sandbox named volumes again, as such a sandbox had.
- **An archive** exports each folder whole, through the overlay, while the sandbox is stopped. Its upper folders are not copied into the archive's `config`.
- **A copy** packs each folder whole, through the overlay, while the sandbox is stopped. It unpacks into the new sandbox's overlay, so the copy's upper folders hold the whole folders. A copy works between servers and between images, at the cost of space. A copy of a sandbox made before this release (whole volumes) is refused, since a new sandbox has overlays: restore one of its backups as a new sandbox instead.
- **Disk use** counts the upper folders, not the shared base.

## The Docker filter

The filter allows a volume with options only in exactly this shape:

```
type=overlay, device=overlay,
o=lowerdir=<host opt/sandboxes>/.Bases/<key>/<dir>,upperdir=<host opt/sandboxes>/<owner>/<project>/system/<dir>/upper,workdir=<…same…>/system/<dir>/work
```

The volume's name must be `<project>_system_<dir>`, and its project must be a sandbox. All three paths must be inside `opt/sandboxes`, already there (Purgatorium makes them before the volume), with no symlink on the way, and `<key>` must have the base's form. The filter checks a volume's options again at every container made on it: a folder swapped for a symlink before that is refused. Docker looks the paths up again at every start of the container too, and that the filter does not check: a folder swapped after the container was made is followed. Only `p9m-executor` can write there, which is one reason to count it as root on the host ([Security](https://csakaszamok.github.io/p9m/0.25/security/#where-to-run-it)). Any other option is refused: a bind of a host folder, a second lower folder, `index=off`, another device. Only the helper that reads the id range (label `p9m.helper=subid`, on Purgatorium's helper image) may mount `/etc/subuid` and `/etc/subgid`, read-only, and nothing else of `/etc`.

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
- **Moving the install folder** (Purgatorium's paths migration) moves the base's path and the upper folders' paths in the compose file too, and makes the overlay volumes again.
- The upper folder and the work folder must be on the same file system, which they are: both are in the sandbox's directory. The base may be elsewhere, but it is kept under `opt/sandboxes` so that the filter can check its path for symlinks.
