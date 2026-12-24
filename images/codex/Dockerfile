# OpenAI's Codex CLI with the Docker CLI, for a sandbox's own Docker: the codex template.
# Built as claude-code-minimal is (same user, home and sudo), without toolchains: the agent builds and runs apps in
# containers, so it needs little more than codex, docker and git.
FROM ghcr.io/csakaszamok/docker:29-cli AS docker

FROM ghcr.io/csakaszamok/debian-slim:trixie
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl git sudo less procps openssh-client jq \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd -g 1001 docker \
 && useradd -m -u 1000 -s /bin/bash -G sudo,docker agent \
 && echo 'agent ALL=(ALL) NOPASSWD:ALL' > /etc/sudoers.d/agent
COPY --from=docker /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-compose /usr/local/libexec/docker/cli-plugins/docker-compose
COPY --from=docker /usr/local/libexec/docker/cli-plugins/docker-buildx /usr/local/libexec/docker/cli-plugins/docker-buildx
# The folder first: COPY --chmod would give a folder it makes the file's mode, which nobody can enter
RUN mkdir -p /etc/codex
COPY --chmod=644 config.toml /etc/codex/config.toml
COPY --chmod=755 p9m-mcp /usr/local/bin/p9m-mcp
# A new sandbox's home volume starts as this home folder: the user's own changes to the file are kept from then on
COPY --chown=agent:agent AGENTS.md /home/agent/.codex/AGENTS.md
RUN chown agent:agent /home/agent/.codex
USER agent
WORKDIR /home/agent/workspace
# The exact Codex version; the installer checks the download's SHA-256. The weekly workflow
# (.github/workflows/codex-image.yml) passes the newest one, so the label says what the image has
ARG CODEX_VERSION=0.179.0
RUN curl -fsSL https://chatgpt.com/codex/install.sh | CODEX_NON_INTERACTIVE=1 CODEX_RELEASE="$CODEX_VERSION" sh \
 && [ "$(/home/agent/.local/bin/codex --version)" = "codex-cli $CODEX_VERSION" ] \
 && rm -rf /home/agent/.codex/tmp
LABEL dev.p9m.codex.version=$CODEX_VERSION
ENV PATH=/home/agent/.local/bin:$PATH
CMD ["sleep", "infinity"]
