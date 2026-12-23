# Delete = archive

`DELETE /sandboxes/:name` never discards data. It:

1. stops the sandbox;
2. writes every Docker volume of the sandbox's compose project to `opt/archive/<owner>/<name>-<timestamp>/volumes/<volume>.tar.gz` (the DinD data volume holds all inner images, containers and volumes, except `claude_secrets`, the secrets a project brought with `/p9m:teleport`: they never go into an archive, and a restored sandbox is teleported into again to get them);
3. copies the regular files of `opt/sandboxes/<owner>/<name>/` (compose files, certs, credentials; no links, device nodes or other special files) to `.../config/`, and of its `ssh-host-keys` folder only the key files (`ssh_host_{ed25519,ecdsa,rsa}_key` and `.pub`, regular files only) to `.../config/ssh-host-keys/`: a sandbox put back by hand keeps its SSH host keys, so the SSH clients that knew it (the Claude desktop app's included) connect without a changed-key warning and writes `manifest.json` (with the owner, and `secrets_excluded: true`). The archive directory is `0700`;
4. only then removes the containers, the volumes and `opt/sandboxes/<owner>/<name>/` (and the owner's directory once it is empty). If any archive step fails nothing is removed and the call returns 500.

Afterwards the name is free again and the sandbox URL returns 404. Archives are never pruned automatically; expect a few hundred MB per sandbox, more with large images.

If the sandbox had [backups](backups.md), they are kept as well, for `BACKUP_KEEP_DELETED` (30 days by default): its owner restores one as a new sandbox on the Backups page, which is easier than restoring the archive by hand below. A new sandbox with its name sees none of them.

The volume tarballs are the volumes as they were, so whatever root in the sandbox put there is in them too: setuid files and, from a `sysbox` sandbox, device nodes. Treat them as untrusted. Restore them only onto a `nosuid,nodev` filesystem, or, as below, strip setuid and setgid bits and device nodes (other than the 0:0 overlay whiteouts) right after extracting, the sweep export-restore runs.

Restoring by hand, as root (only root can read the archive), in the folder of Purgatorium's `docker-compose.yml`:

```bash
A=opt/archive/alice@example.com/p9m-alice-2026-09-26T21-47-01-401Z
mkdir -p opt/sandboxes/alice@example.com
cp -r $A/config opt/sandboxes/alice@example.com/p9m-alice
chmod 700 opt/sandboxes/alice@example.com/p9m-alice
SYSBOX_ID=$(sed -n 's/^sysbox:\([0-9]*\):.*/\1/p' /etc/subuid)
for f in $A/volumes/*.tar.gz; do
  v=$(basename $f .tar.gz) disk= shift=
  # The inner Docker's disk of a qemu sandbox: a file as large as its limit, mostly empty
  case $v in *_docker_data) if grep -q p9m-vm-exec $A/config/docker-compose.yml; then disk=p9m-docker.img; fi;; esac
  # The system folders of a sysbox-vm sandbox: archived with the owners the host sees, Sysbox's first id and up
  case $v in *_system_*) shift=$SYSBOX_ID;; esac
  docker volume create --label com.docker.compose.project=p9m-alice $v
  docker run --rm --network none -e disk=$disk -e shift=$shift -v $v:/data -v "$PWD/$A/volumes":/archive:ro debian:13-slim sh -ec '
    tar xzf /archive/$1.tar.gz --numeric-owner ${disk:+--exclude=./$disk} -C /data
    if [ -n "$disk" ]; then tar xzOf /archive/$1.tar.gz ./$disk | cp --sparse=always /dev/stdin /data/$disk; fi
    if [ -n "$shift" ]; then
      find /data -printf "%U\n" | sort -un | while read -r n; do [ $n -lt $shift ] || find /data -uid $n -exec chown -h $((n - shift)) {} +; done
      find /data -printf "%G\n" | sort -un | while read -r n; do [ $n -lt $shift ] || find /data -gid $n -exec chgrp -h $((n - shift)) {} +; done
    fi
    find /data \( -perm -4000 -o -perm -2000 \) -exec chmod ug-s {} +
    find /data \( -type b -o -type c \) -exec sh -c "for f; do [ \"\$(stat -c %t:%T \"\$f\")\" = 0:0 ] || rm -f \"\$f\"; done" _ {} +' _ $v
done
docker compose exec p9m-executor docker compose -f /opt/sandboxes/alice@example.com/p9m-alice/docker-compose.yml up -d
docker compose restart p9m-executor   # at its start it lets the web service read the copied folder
```

A `sysbox-vm` sandbox comes back with its system folders as plain volumes, not as overlays over the image's: they take the space of the whole folders. Its `sudo`, `su` and `passwd` lost their setuid bit above: as root in it, `chmod u+s /usr/bin/sudo /usr/bin/su /usr/bin/passwd` (those that are there).

The `up` runs in `p9m-executor`, as Purgatorium's own starts do, so `docker-filter` checks what the archived compose file asks for ([Security](security.md)). If it refuses a file (one from before 0.12.23, or of a runtime you have changed or removed since), the message names the rule.
