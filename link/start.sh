#!/bin/sh
# Starts server-link and server-link-to (docker-compose.yml): not without a key, as frp lets anyone in then.
set -eu
[ "${#LINK_KEY}" -ge 32 ] || { echo "[link] LINK_KEY must be at least 32 characters, the same on both servers (openssl rand -hex 32)" >&2; exit 1; }
case $LINK_KEY in *[!A-Za-z0-9_-]*) echo "[link] LINK_KEY: only letters, digits, - and _" >&2; exit 1;; esac
exec "$@"
