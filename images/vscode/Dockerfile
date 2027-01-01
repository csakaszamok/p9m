# VS Code in the browser (code-server, MIT) with Claude Code and the Docker CLI, for a sandbox's own Docker: the vscode
# template. On the claude-code-minimal image, which has claude, docker, git and tmux, and the same user and home.
ARG BASE=ghcr.io/csakaszamok/p9m-claude-code-minimal:latest
FROM ${BASE}
# A new version: its two checksums are on the release's page at github.com/coder/code-server
ARG CODE_SERVER_VERSION=4.151.0
ARG SHA256_amd64=e1b6f213383e0c5021ee5652a68769b99879fbdcc01cc0eac01a16967143be01
ARG SHA256_arm64=a7bfacea27dd6540399102df2f4e82197090e933081212d1187b170a809466f2
USER root
RUN arch=$(dpkg --print-architecture) \
 && case "$arch" in amd64) sum=$SHA256_amd64 ;; arm64) sum=$SHA256_arm64 ;; *) echo "no code-server for $arch" >&2; exit 1 ;; esac \
 && curl -fsSL -o /tmp/c.deb "https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/code-server_${CODE_SERVER_VERSION}_${arch}.deb" \
 && echo "$sum  /tmp/c.deb" | sha256sum -c - \
 && dpkg -i /tmp/c.deb \
 && rm /tmp/c.deb
COPY --chmod=755 p9m-terminal /usr/local/bin/p9m-terminal
COPY --chmod=755 start /usr/local/bin/p9m-vscode
# A new sandbox's home volume starts as this home folder: the user's own changes to the file are kept from then on
COPY --chown=agent:agent settings.json /home/agent/.local/share/code-server/User/settings.json
RUN chown agent:agent /home/agent/.local/share /home/agent/.local/share/code-server /home/agent/.local/share/code-server/User
USER agent
LABEL dev.p9m.code-server.version=$CODE_SERVER_VERSION
EXPOSE 8080
CMD ["/usr/local/bin/p9m-vscode"]
