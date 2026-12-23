#!/bin/sh
# MEASUREMENT ONLY: what python's supervisord costs. The same programs, nothing restarts them
case ",$P9M_FAST," in *,early,*) ;; *) /usr/local/bin/run-dockerd.sh & ;; esac
/usr/sbin/sshd -D -e &
/usr/local/bin/run-frpc.sh &
/usr/local/bin/prune-on-stop.sh &
(/usr/local/bin/wait-for-docker.sh && exec docker-gen -notify /usr/local/bin/frpc-reload.sh -watch /etc/frpc/frpc.tmpl /etc/frpc/frpc.toml) &
wait
