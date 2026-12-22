# Docker's agent image (claude, docker, git, sudo, user agent) plus a key-only sshd: the Claude desktop app's
# sessions in a sandbox run in it over SSH. Purgatorium mounts /p9m (host key, authorized_keys, CLAUDE.md) read-only.
# BASE is the ghcr.io mirror of docker/sandbox-templates:claude-code, digest-pinned in .github/mirror-images.txt;
# override it to build before the mirror has the image.
ARG BASE=ghcr.io/csakaszamok/sandbox-templates:claude-code@sha256:30ec2b1bb76e3993aff912c553a5c249ad95b595249a32fde7158eafb71bda25
FROM ${BASE}
USER root
RUN apt-get update \
 && apt-get install -y --no-install-recommends openssh-server \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /run/sshd /etc/ssh/sshd_config.d \
 && (grep -q '^Include /etc/ssh/sshd_config.d/' /etc/ssh/sshd_config || sed -i '1i Include /etc/ssh/sshd_config.d/*.conf' /etc/ssh/sshd_config)
COPY p9m-keys /usr/local/bin/p9m-keys
COPY entrypoint.sh /usr/local/bin/p9m-entrypoint
# The first value of a keyword wins, and the drop-ins come first in sshd_config.
# sshd gives a session its own short PATH, not the image's ENV, and claude is in ~/.local/bin: SetEnv (one line, only
# the first counts) passes the base image's PATH and its other variables on, as they are at build time. PAM's pam_env
# sets the PATH in /etc/environment for the session too, so that file has the same one
RUN chmod 755 /usr/local/bin/p9m-keys /usr/local/bin/p9m-entrypoint \
 && setenv="PATH=$PATH" \
 && for v in NPM_CONFIG_PREFIX BASH_ENV CLAUDE_ENV_FILE; do \
      eval "x=\${$v:-}"; [ -z "$x" ] || setenv="$setenv $v=$x"; \
    done \
 && printf 'PATH="%s"\n' "$PATH" > /etc/environment \
 && printf '%s\n' \
    "SetEnv $setenv" \
    'HostKey /etc/ssh/ssh_host_ed25519_key' \
    'PermitRootLogin no' \
    'PasswordAuthentication no' \
    'KbdInteractiveAuthentication no' \
    'PubkeyAuthentication yes' \
    'AllowUsers agent' \
    'RequiredRSASize 2048' \
    'AuthorizedKeysFile none' \
    'AuthorizedKeysCommand /usr/local/bin/p9m-keys' \
    'AuthorizedKeysCommandUser nobody' \
    > /etc/ssh/sshd_config.d/10-p9m.conf
EXPOSE 22
ENTRYPOINT ["/usr/local/bin/p9m-entrypoint"]
