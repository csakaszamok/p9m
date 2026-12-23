ARG BASE=ghcr.io/csakaszamok/foxglove:0.15.0-sysbox
FROM $BASE
ARG FAST=
ENV P9M_FAST=$FAST
# A real supervisor in place of supervisord: tried as "s6"
RUN apk add --no-cache s6
COPY s6.sh /tmp/s6.sh
RUN sh /tmp/s6.sh
COPY --chmod=755 entrypoint.sh wait-for-docker.sh sshd-prepare.sh run-dockerd.sh run-frpc.sh start-all.sh /usr/local/bin/
COPY supervisord.sysbox.conf /etc/supervisor/conf.d/supervisord.conf
