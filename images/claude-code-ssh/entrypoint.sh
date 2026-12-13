#!/bin/bash
# Runs as root: sets the container up from the read-only /p9m mount, then becomes sshd.
set -eu

# Host key: sshd wants it private and not on a read-only mount
install -m 600 /p9m/ssh_host_ed25519_key /etc/ssh/ssh_host_ed25519_key
[ -f /p9m/ssh_host_ed25519_key.pub ] && install -m 644 /p9m/ssh_host_ed25519_key.pub /etc/ssh/ssh_host_ed25519_key.pub

# What Claude Code reads as its machine-wide instructions
mkdir -p /etc/claude-code
ln -sf /p9m/CLAUDE.md /etc/claude-code/CLAUDE.md

# The image's docker group, to the socket's group (as templates/claude-code does)
g=$(stat -c %g /var/run/docker.sock)
[ "$(getent group docker | cut -d: -f3)" = "$g" ] || groupmod -o -g "$g" docker

mkdir -p /home/agent/project
chown agent:agent /home/agent /home/agent/project
# The sandbox's project files are root's (made in the sandbox before this container, or by root since): agent gets
# root's, so a session can edit them. Only root's: a file another service owns on purpose (a database's data folder,
# uid 999) stays its own. -h: a symlink itself, never what it points at; -xdev: not into another file system mounted
# below; nothing is moved or deleted. What cannot be changed (a read-only mount, a file gone during the walk) never
# stops the start: sshd must come up
find /home/agent/project -xdev -uid 0 -exec chown -h agent:agent {} + \
  || echo "p9m: some project files kept their owner" >&2

exec /usr/sbin/sshd -D -e
