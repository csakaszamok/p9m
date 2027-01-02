# Claude Code with the Docker CLI, for a sandbox's own Docker: the claude-code template.
# A slim cousin of Docker Sandboxes' docker/sandbox-templates:claude-code (same user, home and sudo), without
# the toolchains: the agent builds and runs apps in containers, so it needs little more than claude, docker and git.
FROM ghcr.io/csakaszamok/docker:29-cli AS docker

FROM ghcr.io/csakaszamok/debian-slim:trixie
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git sudo less procps openssh-client jq tmux \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd -g 1001 docker \
 && useradd -m -u 1000 -s /bin/bash -G sudo,docker agent \
 && echo 'agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/agent
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
# What Claude asks goes to the terminal it runs in, which can read it aloud (ui/speak.js)
# (the folder first: --chmod would take its x bits too)
RUN mkdir -p /etc/claude-code/managed-settings.d
COPY --chmod=755 says/p9m-says /usr/local/bin/p9m-says
COPY --chmod=644 says/50-p9m.json /etc/claude-code/managed-settings.d/50-p9m.json
USER agent
WORKDIR /home/agent/workspace
# The Claude Code version: the weekly workflow (.github/workflows/claude-code-images.yml) passes the exact one it
# read, so the label says what the image has; a build by hand takes the newest
ARG CLAUDE_CODE_VERSION=latest
RUN curl -fsSL https://claude.ai/install.sh | bash -s "$CLAUDE_CODE_VERSION" \
 && rm -rf /home/agent/.cache \
 && { [ "$CLAUDE_CODE_VERSION" = latest ] || [ "$(/home/agent/.local/bin/claude --version | cut -d" " -f1)" = "$CLAUDE_CODE_VERSION" ]; }
LABEL dev.p9m.claude-code.version=$CLAUDE_CODE_VERSION
ENV PATH=/home/agent/.local/bin:$PATH
CMD ["sleep", "infinity"]
