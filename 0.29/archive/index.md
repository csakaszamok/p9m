# Delete = archive

`DELETE /sandboxes/:name` never discards data; [deleting an archive for good](#deleting-an-archive-for-good) is a step of its own. It:

1. stops the sandbox;
1. writes every Docker volume of the sandbox's compose project to `opt/archive/<owner>/<name>-<timestamp>/volumes/<volume>.tar.gz` (the DinD data volume holds all inner images, containers and volumes, except `claude_secrets`, the secrets a project brought with `/p9m:teleport`: they never go into an archive, a `qemu` sandbox's neither, which keeps them beside its disk image, and a restored sandbox is teleported into again to get them);
1. copies the regular files of the sandbox's folder, `opt/sandboxes/<owner>/<name>/` (of one that was given as a [ready sandbox](https://csakaszamok.github.io/p9m/0.29/resources/#ready-sandboxes) `opt/sandboxes/Pool/<name>/`, for all its life) (compose files, certs, credentials; no links, device nodes or other special files) to `.../config/`, and of its `ssh-host-keys` folder only the key files (`ssh_host_{ed25519,ecdsa,rsa}_key` and `.pub`, regular files only) to `.../config/ssh-host-keys/`: a sandbox put back by hand keeps its SSH host keys, so the SSH clients that knew it (the Claude desktop app's included) connect without a changed-key warning and writes `manifest.json` (with the owner, and `secrets_excluded: true`). The archive directory is `0700`;
1. only then removes the containers, the volumes and the sandbox's folder (and the owner's directory once it is empty). If any archive step fails (a full disk, say) nothing of the sandbox is removed, the unfinished archive is, and the call returns 500. If a volume cannot be removed after that, the call returns 500 too, and the archive is whole. Delete the sandbox again: what is left of it gets a second archive, and is removed. Keep both, the first one has what was gone by then.

An archive whose manifest says `"system_folders_lost": true` has no system folders: they were lost already, and an admin had the `sysbox-vm` sandbox [deleted all the same](https://csakaszamok.github.io/p9m/0.29/sysbox-vm-system-folders/#limits).

A sandbox whose directory is already gone (a delete that broke off half way) is archived without `config/`, and its manifest says `"leftover": true`. Before 0.26.0 such an archive could hold a teleported project's secrets. This lists those archives, as root in Purgatorium's folder:

```
grep -l '"leftover": true' opt/archive/*/*/manifest.json | xargs -r grep -L secrets_excluded
```

`tar tzf <folder>/volumes/<name>_docker_data.tar.gz | grep claude_secrets` shows whether one does. If so, delete that file, or the archive's whole folder, if you do not need it; Purgatorium does not use it.

Afterwards the sandbox URL returns 404. **The name stays its owner's**: no new sandbox gets it, and a backup of the sandbox can be restored under it. The images pushed to the registry go by themselves after 30 days ([A removed sandbox's name and images](https://csakaszamok.github.io/p9m/0.29/security/#a-removed-sandboxs-name-and-images)). Archives are kept for ever, unless [`ARCHIVE_KEEP`](#when-archives-go-by-themselves) is set; expect a few hundred MB per sandbox, more with large images.

If the sandbox had [backups](https://csakaszamok.github.io/p9m/0.29/backups/index.md), they are kept as well, for `BACKUP_KEEP_DELETED` (30 days by default): its owner restores one as a new sandbox on the Backups page, which is easier than restoring the archive by hand below. A new sandbox with its name sees none of them.

The volume tarballs are the volumes as they were, so whatever root in the sandbox put there is in them too: setuid files and, from a `sysbox` sandbox, device nodes. Treat them as untrusted. Restore them only onto a `nosuid,nodev` filesystem, or, as below, strip setuid and setgid bits and device nodes (other than the 0:0 overlay whiteouts) right after extracting, the sweep export-restore runs.

## Deleting an archive for good

**Archived** in the web UI lists the archived sandboxes with their date, their size and what else is left of them: a user's own, for the admin everybody's. **Delete…** deletes one for good, once its name is typed in. Nobody can bring it back after that.

To delete several together, tick them and choose **Delete…** above the list. The dialog names them with their size, and you type how many they are. They go one after another; one that cannot go now stays in the list, ticked, and the page says why.

Two things are not part of the archive, so the dialog offers them as two boxes, both empty at first (the list has them under **Images, backups**):

- **the images** pushed to the registry under the sandbox's name. They can go only while no sandbox has that name;
- **the backups** kept from the same delete. They can no longer be restored at once, and the next upkeep of the backups deletes their data.

Backups of a sandbox that was deleted before 0.29.4 are not offered here: they go by themselves after `BACKUP_KEEP_DELETED`.

An archive marked **(in parts)** is from a delete that could not remove everything at the first try. The sandbox's data may then be in two archives, and neither is a copy of the other. While that sandbox is still there, such an archive cannot be deleted: some of the data may be only in it.

The name stays its owner's, also without its archive. A personal access token cannot delete an archive, so an agent that deletes a sandbox by mistake has not lost it. The [audit log](https://csakaszamok.github.io/p9m/0.29/audit-log/index.md) has every such delete as `archive.delete`.

## When archives go by themselves

Not by default. With `ARCHIVE_KEEP=90d` in `.env` (whole days; then `docker compose up -d`) the server deletes every archive for good 90 days after it was made, everybody's alike. Empty, `0`, `off` or `forever` keeps them all, and so does a value it does not understand, with a warning at start.

- **Nothing goes in the first 7 days** after you set or change it. Until then the Archived page shows the day each one goes and how long that is from now, under **Deleted on**, so there is time to save one or to take the setting back. The 7 days begin again when the server was off for a week or longer.
- The server looks once an hour. An archive that **Delete…** would refuse stays until it no longer would, and one **(in parts)** as long as its other part.
- Only the archive goes. The name stays its owner's; the images in the registry go after `REGISTRY_KEEP_DELETED`, the backups after `BACKUP_KEEP_DELETED`.
- An old archive that you copy back into `opt/archive` goes at the next look: set `ARCHIVE_KEEP` to empty first.
- Who archives a sandbox is told how long it is kept. The [audit log](https://csakaszamok.github.io/p9m/0.29/audit-log/index.md) has each one as `archive.delete` by `system`.

## Restoring by hand

The images the sandbox had pushed to the registry are not in the archive: a sandbox restored later than `REGISTRY_KEEP_DELETED` (30 days) finds none there, unless it had backups that are still kept.

An archive of any release, as root (only root can read the archive), in the folder of Purgatorium's `docker-compose.yml`. **If one delete left two archives, take each volume from the first archive that has it:** the second looks whole, usually with a `config/` and a normal manifest, but has only what was left by then.

```
(set -e   # in a shell of its own, which stops at the first error
A=opt/archive/alice@example.com/p9m-alice-2026-09-26T21-47-01-401Z
D=opt/sandboxes/alice@example.com/p9m-alice
# One that was a ready sandbox goes back into the folder Pool: its compose file says so, and nothing else would start
! grep -qE "subpath: [\"']?Pool/" $A/config/docker-compose.yml || D=opt/sandboxes/Pool/p9m-alice
# A sandbox of that name that is still there is not touched
[ ! -e $D ] || { echo "$D is there already: nothing was restored" >&2; exit 1; }
mkdir -p $(dirname $D)
cp -r $A/config $D
chmod 700 $D
SYSBOX_ID=$(sed -n 's/^sysbox:\([0-9]*\):.*/\1/p' /etc/subuid || true)
for f in $A/volumes/*.tar.gz; do
  v=$(basename $f .tar.gz) shift=
  # The system folders of a sysbox-vm sandbox: archived with the owners the host sees, Sysbox's first id and up
  case $v in *_system_*) shift=$SYSBOX_ID;; esac
  docker volume create --label com.docker.compose.project=p9m-alice $v
  docker run --rm --network none -e shift=$shift -v $v:/data -v "$PWD/$A/volumes":/archive:ro debian:13-slim sh -ec '
    tar --numeric-owner -xzf /archive/$1.tar.gz -C /data
    if [ -n "$shift" ]; then
      find /data -printf "%U\n" | sort -un | while read -r n; do [ $n -lt $shift ] || find /data -uid $n -exec chown -h $((n - shift)) {} +; done
      find /data -printf "%G\n" | sort -un | while read -r n; do [ $n -lt $shift ] || find /data -gid $n -exec chgrp -h $((n - shift)) {} +; done
    fi
    find /data \( -perm -4000 -o -perm -2000 \) -exec chmod ug-s {} +
    find /data \( -type b -o -type c \) -exec sh -c "for f; do [ \"\$(stat -c %t:%T \"\$f\")\" = 0:0 ] || rm -f \"\$f\"; done" _ {} +
    if [ -f /data/p9m-docker.img ] && [ ! -L /data/p9m-docker.img ]; then
      fallocate --dig-holes /data/p9m-docker.img || echo "warning: p9m-docker.img takes its whole size on the disk" >&2
    fi' _ $v
done
docker compose exec p9m-executor docker compose -f /$D/docker-compose.yml up -d
docker compose restart p9m-executor   # at its start it lets the web service read the copied folder
)
```

**An archive made before 0.26.0, of an owner with a `$` in their address:** its `config/authorized_keys` may hold another user's SSH keys ([why](https://csakaszamok.github.io/p9m/0.29/upgrading/#owners-with-a-in-their-address)), and what took them out of the sandboxes at the upgrade does not run again. Add this line to the block, after its `chmod`; the owner's own keys come back when they add or delete one on their SSH keys page:

```
(cd $D && cat ssh-extra-keys ssh-key.pub > authorized_keys 2> /dev/null || true)
```

A `qemu` sandbox's `docker_data` keeps the inner Docker in one file, `p9m-docker.img`, as large as the disk limit and mostly empty. From 0.26.0 on its archive leaves the empty parts out, which makes the delete much faster, and **needs GNU tar or bsdtar to unpack**: BusyBox's tar, the one in `alpine`, stops with `unknown typeflag: 0x53` and leaves the file out. Hence `debian` above. Every other volume's archive, and all from before 0.26.0, unpack with any tar.

- `--numeric-owner` keeps the files' owners: the archives hold user names too, and the same name can be another number in another image.
- `fallocate --dig-holes` is for a `qemu` archive from before 0.26.0, which has the empty parts written out: the file takes its whole size on the disk until that line has run. A newer one is unpacked without them. Where the file system cannot do it, the data is right all the same.

A `sysbox-vm` sandbox comes back with its system folders as plain volumes, not as overlays over the image's: they take the space of the whole folders. Its `sudo`, `su` and `passwd` lost their setuid bit above: as root in it, `chmod u+s /usr/bin/sudo /usr/bin/su /usr/bin/passwd` (those that are there).

The `up` runs in `p9m-executor`, as Purgatorium's own starts do, so `docker-filter` checks what the archived compose file asks for ([Security](https://csakaszamok.github.io/p9m/0.29/security/index.md)). If it refuses a file (one from before 0.12.23, or of a runtime you have changed or removed since), the message names the rule.
