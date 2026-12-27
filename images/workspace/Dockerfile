# The terminal of `p9m sbx .` (templates/workspace): a few tools and the Docker CLI for the sandbox's own Docker, and the
# person's folder at /mnt/workspace, the path it has for that Docker too. amd64 and arm64.
FROM ghcr.io/csakaszamok/docker:29-cli AS docker

FROM ghcr.io/csakaszamok/debian-slim:trixie
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git jq less nano openssh-client procps sudo vim-tiny \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd -g 1001 docker \
 && useradd -m -u 1000 -s /bin/bash -G docker dev \
 && echo 'dev ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/dev \
 # First in both files: entry.sh may give dev an id that another account has, and that id then has to mean dev (its
 # home, its sudo)
 && for f in /etc/passwd /etc/group; do { grep '^dev:' "$f"; grep -v '^dev:' "$f"; } > /tmp/f && cat /tmp/f > "$f"; done && rm /tmp/f \
 # Docker Desktop shows a mounted folder as root's, and git then refuses the repository in it
 && git config --system --add safe.directory /mnt/workspace
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
COPY --chmod=755 entry.sh /usr/local/bin/workspace-entry
ENV LANG=C.UTF-8
WORKDIR /mnt/workspace
ENTRYPOINT ["/usr/local/bin/workspace-entry"]
