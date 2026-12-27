#!/bin/bash
# Runs as root: makes dev the owner of the mounted folder, then stays up for the terminals (docker exec -u dev).
# /mnt/workspace is a folder of the person's: nothing in it is read, changed or given another owner here.
set -eu

# scripts/sbx.mjs waits for it before it opens a terminal
READY=/run/workspace-ready
rm -f "$READY"

# The image's docker group, to the socket's group (as templates/claude-code does)
if g=$(stat -c %g /var/run/docker.sock 2>/dev/null) && [ "$(getent group docker | cut -d: -f3)" != "$g" ]; then
  groupmod -o -g "$g" docker
fi

# What dev makes in the folder belongs to the folder's owner. Root's folder: dev stays as it is, and is never root.
# An id that another account of the image has is taken too: dev comes before it in both files (Dockerfile).
uid=$(stat -c %u /mnt/workspace) gid=$(stat -c %g /mnt/workspace)
if [ "$uid" != 0 ] && [ "$(id -u dev):$(id -g dev)" != "$uid:$gid" ]; then
  [ "$(id -g dev)" = "$gid" ] || groupmod -o -g "$gid" dev
  # Not usermod: it gives files a new owner by itself
  sed -i "s/^\(dev:[^:]*\):[0-9]*:[0-9]*:/\1:$uid:$gid:/" /etc/passwd
fi

# The home is a volume, so what is in it may have the ids dev had before. Only what was dev's: not what root or another
# user has there on purpose. -h: a symlink itself, never what it points at; -xdev: not into anything mounted below;
# -depth: the home itself last, so that a start cut off goes over it again.
was=$(stat -c %u:%g /home/dev)
if [ "$was" != "$(id -u dev):$(id -g dev)" ]; then
  find /home/dev -xdev -depth -uid "${was%:*}" -exec chown -h dev:dev {} + \
    || echo "workspace: some files in /home/dev kept their owner" >&2
fi

touch "$READY"
# bash stays the first process: it takes what a closed terminal leaves behind, and a stop ends it at once
trap 'exit 0' TERM INT
while :; do sleep infinity & wait $! || true; done
