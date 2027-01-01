# 0.3.x: mcp-core.ts (the API routes as MCP tools at /mcp)
# 0.5.0: Alpine's security fixes, no MCP Inspector, pm2 7
# 0.5.1: for amd64 and arm64
# By its digest too, so a build cannot get another image under that tag; Dependabot renews both (.github/dependabot.yml)
FROM ghcr.io/csakaszamok/rododentron:0.5.1@sha256:7ab53d6f18a9d2e27b31599bc05ef9c49fc259b977ca66d4e91f88bc54573b2d AS base

# What p9m-quota runs to set a sandbox's disk limit: calls of the kernel that Node does not have. The compiler stays here
FROM base AS disk-quota
RUN apk add --no-cache gcc musl-dev linux-headers
COPY services/diskQuota/tool.c /tool.c
RUN gcc -O2 -Wall -Wextra -Werror -static -o /p9m-disk-quota /tool.c

FROM base
# GNU tar: the archive of a VM's disk file, without its holes (services/project.ts); BusyBox tar cannot
RUN apk upgrade --no-cache && apk add --no-cache docker-cli docker-cli-compose tar
# An older Compose leaves a volume's subpath out without a word, and every sandbox's files would be mounted
RUN v=$(docker compose version --short) && v=${v#v} && major=${v%%.*} && rest=${v#*.} && minor=${rest%%.*} \
 && { [ "$major" -gt 2 ] || { [ "$major" -eq 2 ] && [ "$minor" -ge 26 ]; }; } \
 || { echo "Docker Compose 2.26.0 or newer is needed, this is '$v'" >&2; exit 1; }
# An older CLI does not know a mount's volume-subpath: no backup, and no look at a host folder, would start
RUN v=$(docker --version) && v=${v#Docker version } && major=${v%%.*} \
 && { [ "$major" -ge 26 ] || { echo "Docker CLI 26.0 or newer is needed, this is '$v'" >&2; exit 1; }; }
WORKDIR /app
# Node resolves names (and reads files) on this many threads, 4 by default: a few slow lookups held up the rest
ENV UV_THREADPOOL_SIZE=16
# Purgatorium's own package.json (its version for the topbar, too); /app/package.json is the base image's
COPY package.json package-lock.json ./p9m/
COPY scripts/image-deps.mjs ./p9m/
# Exactly what package-lock.json says, in a folder of its own: `npm ci` empties the node_modules it installs into, and
# /app/node_modules holds the base image's programs. image-deps.mjs links ours into it.
# No package's install script runs: the lockfile's need none (ssh2 and cpu-features only try to compile a faster part), so no
# compiler either. npm itself goes after it: Purgatorium does not run it, and its own dependencies (tar, cross-spawn...)
# were a good part of the image's security findings
RUN (cd p9m && npm ci --omit=dev --ignore-scripts --no-audit --no-fund) \
 && node p9m/image-deps.mjs /app \
 && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /usr/local/lib/node_modules/corepack /usr/local/bin/corepack
# The users of the web service (services/webUser.ts), the login service (services/login/data.ts) and the reader of the
# sandboxes' Docker (services/webData.ts), of the invitation page (services/invite) and of the TCP gateway (services/gateway) and of the key service (services/keys): names for their ids
RUN addgroup -g 10001 p9m && adduser -D -H -h /tmp -s /sbin/nologin -u 10001 -G p9m p9m \
 && addgroup -g 10002 p9m-login && adduser -D -H -h /tmp -s /sbin/nologin -u 10002 -G p9m-login p9m-login \
 && adduser -D -H -h /tmp -s /sbin/nologin -u 10003 -G p9m p9m-inner \
 && addgroup -g 10006 p9m-invite && adduser -D -H -h /tmp -s /sbin/nologin -u 10006 -G p9m-invite p9m-invite \
 && addgroup -g 10007 p9m-gateway && adduser -D -H -h /tmp -s /sbin/nologin -u 10007 -G p9m-gateway p9m-gateway \
 && addgroup -g 10008 p9m-keys && adduser -D -H -h /tmp -s /sbin/nologin -u 10008 -G p9m-keys p9m-keys
# Not under services/, which the development file mounts over
COPY --from=disk-quota /p9m-disk-quota /usr/local/bin/
COPY ecosystem.config.cjs ./
COPY server.ts ./
COPY routes ./routes
COPY services ./services
COPY templates ./templates
COPY runtimes ./runtimes
# The seccomp profile of the helpers with CAP_SYS_ADMIN: the executor's docker CLI reads it, docker-filter compares with it
COPY seccomp ./seccomp
# The 404 page Traefik's error-page middleware asks Purgatorium for
COPY error-pages ./error-pages
# Files other services read: p9m-init (assets/install-assets.sh) copies them into their volumes on every up
COPY sablier-themes ./assets/sablier-themes
COPY sablier-plugin ./assets/sablier-plugin
COPY registry ./assets/registry
COPY traefik ./assets/traefik
COPY scripts/install-assets.sh ./assets/install-assets.sh
# The files of this release that a local install is made of (services/local/setup.ts)
COPY docker-compose.yml docker-compose.desktop.yml docker-compose.local.yml scripts/install-gvisor.sh ./assets/release/
COPY .env.example ./assets/release/env.example
# services/project.ts and the scripts below import it
COPY scripts/save-output.mjs ./scripts/
# Run on the server: docker compose exec p9m-executor node /app/scripts/clone-sandbox.mjs
COPY scripts/clone-sandbox.mjs scripts/web-call.mjs ./scripts/
# After losing the server: docker compose exec p9m-executor node /app/scripts/restore-backups.mjs list
COPY scripts/restore-backups.mjs ./scripts/restore-backups.mjs
# Around a stop of the whole server, and after a new admin password: docker compose exec p9m-executor node /app/scripts/pause.mjs stop
COPY scripts/pause.mjs scripts/sign-out-all.mjs scripts/certificates.mjs ./scripts/
# For `p9m sbx .`, which the launchers of a local install run
COPY scripts/sbx.mjs ./scripts/sbx.mjs
COPY scripts/export-app.mjs scripts/export-compose.mjs scripts/export-restore.sh ./scripts/
# services/audit/verify.ts imports it; also: docker compose exec p9m node /app/scripts/verify-audit.mjs /app/data/audit
COPY scripts/verify-audit.mjs ./scripts/verify-audit.mjs
COPY ui ./ui
# The licence and the notice travel with the image (AGPL-3.0, sections 4 and 5)
COPY LICENSE NOTICE ./p9m/

LABEL org.opencontainers.image.source="https://github.com/csakaszamok/p9m" \
      org.opencontainers.image.description="Purgatorium: self-hosted sandboxes, each with its own Docker daemon" \
      org.opencontainers.image.licenses="AGPL-3.0-only"

# p9m, by number: whoever says no user is not root. A service or a helper container that has to be root says so itself
# (docker-compose.yml, services/helperCommands.ts)
USER 10001:10001
