# 0.3.x: mcp-core.ts (the API routes as MCP tools at /mcp)
# 0.5.0: Alpine's security fixes, no MCP Inspector, pm2 7
FROM ghcr.io/csakaszamok/rododentron:0.5.0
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
# The build tools only while npm install may compile, and npm itself after it: Purgatorium runs neither, and npm's
# own dependencies (tar, cross-spawn...) were a good part of the image's security findings
RUN apk add --no-cache --virtual .build-deps python3 make g++ \
 && npm install --no-save --omit=dev --no-audit --no-fund dockerode@^5.0.1 node-forge@^1.4.4 js-yaml@^4.3.2 bcryptjs@^3.0.3 openid-client@^6 ws@^8 croner@^11 @grpc/grpc-js@^1.14.7 @grpc/proto-loader@^0.8.1 dns-packet@^5.6.1 \
 && apk del .build-deps \
 && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx /usr/local/lib/node_modules/corepack /usr/local/bin/corepack
# The web service's user (services/webUser.ts) and the login service's (services/login/data.ts): names for their ids
RUN addgroup -g 10001 p9m && adduser -D -H -h /tmp -s /sbin/nologin -u 10001 -G p9m p9m \
 && addgroup -g 10002 p9m-login && adduser -D -H -h /tmp -s /sbin/nologin -u 10002 -G p9m-login p9m-login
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
# services/project.ts and the scripts below import it
COPY scripts/save-output.mjs ./scripts/
# Run on the server: docker compose exec p9m-executor node /app/scripts/clone-sandbox.mjs
COPY scripts/clone-sandbox.mjs scripts/web-call.mjs ./scripts/
# After losing the server: docker compose exec p9m-executor node /app/scripts/restore-backups.mjs list
COPY scripts/restore-backups.mjs ./scripts/restore-backups.mjs
COPY scripts/export-app.mjs scripts/export-compose.mjs scripts/export-restore.sh ./scripts/
# services/audit/verify.ts imports it; also: docker compose exec p9m node /app/scripts/verify-audit.mjs /app/data/audit
COPY scripts/verify-audit.mjs ./scripts/verify-audit.mjs
COPY ui ./ui
# Purgatorium's own package.json (its version for the topbar); /app/package.json is the base image's
COPY package.json ./p9m/package.json
# The licence and the notice travel with the image (AGPL-3.0, sections 4 and 5)
COPY LICENSE NOTICE ./p9m/

LABEL org.opencontainers.image.source="https://github.com/csakaszamok/p9m" \
      org.opencontainers.image.description="Purgatorium: self-hosted sandboxes, each with its own Docker daemon" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
