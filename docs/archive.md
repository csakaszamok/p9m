# Delete = archive

`DELETE /sandboxes/:name` never discards data. It:

1. stops the sandbox;
2. writes every Docker volume of the sandbox's compose project to `opt/archive/<owner>/<name>-<timestamp>/volumes/<volume>.tar.gz` (the DinD data volume holds all inner images, containers and volumes, except `claude_secrets`, the secrets a project brought with `/p9m:teleport`: they never go into an archive, a `qemu` sandbox's neither, which keeps them beside its disk image, and a restored sandbox is teleported into again to get them);
3. copies the regular files of `opt/sandboxes/<owner>/<name>/` (compose files, certs, credentials; no links, device nodes or other special files) to `.../config/`, and of its `ssh-host-keys` folder only the key files (`ssh_host_{ed25519,ecdsa,rsa}_key` and `.pub`, regular files only) to `.../config/ssh-host-keys/`: a sandbox put back by hand keeps its SSH host keys, so the SSH clients that knew it (the Claude desktop app's included) connect without a changed-key warning and writes `manifest.json` (with the owner, and `secrets_excluded: true`). The archive directory is `0700`;
4. only then removes the containers, the volumes and `opt/sandboxes/<owner>/<name>/` (and the owner's directory once it is empty). If any archive step fails (a full disk, say) nothing of the sandbox is removed, the unfinished archive is, and the call returns 500.

A sandbox whose directory is already gone (a delete that broke off half way) is archived without `config/`, and its manifest says `"leftover": true`. Before 0.26.0 such an archive could hold a teleported project's secrets. This lists those archives, as root in Purgatorium's folder:

```bash
grep -l '"leftover": true' opt/archive/*/*/manifest.json | xargs -r grep -L secrets_excluded
```

`tar tzf <folder>/volumes/<name>_docker_data.tar.gz | grep claude_secrets` shows whether one does. If so, delete that file, or the archive's whole folder, if you do not need it; Purgatorium does not use it.

Afterwards the name is free again and the sandbox URL returns 404. Archives are never pruned automatically; expect a few hundred MB per sandbox, more with large images.

If the sandbox had [backups](backups.md), they are kept as well, for `BACKUP_KEEP_DELETED` (30 days by default): its owner restores one as a new sandbox on the Backups page, which is easier than restoring the archive by hand below. A new sandbox with its name sees none of them.

The volume tarballs are the volumes as they were, so whatever root in the sandbox put there is in them too: setuid files and, from a `sysbox` sandbox, device nodes. Treat them as untrusted. Restore them only onto a `nosuid,nodev` filesystem, or, as below, strip setuid and setgid bits and device nodes (other than the 0:0 overlay whiteouts) right after extracting, the sweep export-restore runs.

Restoring by hand, an archive of any release:

```bash
(set -e   # in a shell of its own, which stops at the first error
A=opt/archive/alice@example.com/p9m-alice-2026-09-26T21-47-01-401Z
mkdir -p opt/sandboxes/alice@example.com
cp -r $A/config opt/sandboxes/alice@example.com/p9m-alice
chmod 700 opt/sandboxes/alice@example.com/p9m-alice   # as Purgatorium makes a sandbox directory
for f in $A/volumes/*.tar.gz; do
  v=$(basename $f .tar.gz)
  docker volume create --label com.docker.compose.project=p9m-alice $v
  docker run --rm --network none -v $v:/data -v "$PWD/$A/volumes":/archive:ro debian:13-slim sh -ec '
    tar --numeric-owner -xzf /archive/$1.tar.gz -C /data
    find /data \( -perm -4000 -o -perm -2000 \) -exec chmod ug-s {} +
    find /data \( -type b -o -type c \) -exec sh -c "for f; do [ \"\$(stat -c %t:%T \"\$f\")\" = 0:0 ] || rm -f \"\$f\"; done" _ {} +
    if [ -f /data/p9m-docker.img ] && [ ! -L /data/p9m-docker.img ]; then
      fallocate --dig-holes /data/p9m-docker.img || echo "warning: p9m-docker.img takes its whole size on the disk" >&2
    fi' _ $v
done
docker compose -f opt/sandboxes/alice@example.com/p9m-alice/docker-compose.yml up -d
)
```

A `qemu` sandbox's `docker_data` keeps the inner Docker in one file, `p9m-docker.img`, as large as the disk limit and mostly empty. From 0.26.0 on its archive leaves the empty parts out, which makes the delete much faster, and **needs GNU tar or bsdtar to unpack**: BusyBox's tar, the one in `alpine`, stops with `unknown typeflag: 0x53` and leaves the file out. Hence `debian` above. Every other volume's archive, and all from before 0.26.0, unpack with any tar.

- `--numeric-owner` keeps the files' owners: the archives hold user names too, and the same name can be another number in another image.
- `fallocate --dig-holes` is for a `qemu` archive from before 0.26.0, which has the empty parts written out: the file takes its whole size on the disk until that line has run. A newer one is unpacked without them. Where the file system cannot do it, the data is right all the same.
