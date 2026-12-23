ARG BASE=ghcr.io/csakaszamok/foxglove:0.15.0-sysbox
FROM $BASE
ARG FAST=
ENV P9M_FAST=$FAST
COPY --chmod=755 entrypoint.sh wait-for-docker.sh sshd-prepare.sh run-dockerd.sh run-frpc.sh start-all.sh /usr/local/bin/
COPY supervisord.sysbox.conf /etc/supervisor/conf.d/supervisord.conf
