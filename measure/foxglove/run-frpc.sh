#!/bin/sh
case ",$P9M_FAST," in *,frpc,*) ;; *) /usr/local/bin/wait-for-docker.sh || exit 1;; esac
read -r _ u < /sys/fs/cgroup/cpu.stat || u=0; echo "@@ frpc-exec $u"
exec frpc -c /etc/frpc/frpc.toml
