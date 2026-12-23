#!/bin/sh
m() { read -r _ u < /sys/fs/cgroup/cpu.stat || u=0; echo "@@ $1 $u"; }
m dockerd-spawned
/usr/local/bin/cleanup-stale-docker.sh
set --
case ",$P9M_FAST," in *,dopts,*) set -- --storage-driver overlay2 --ip6tables=false;; esac
case ",$P9M_FAST," in *,debug,*) set -- "$@" --debug;; esac
m dockerd-exec
exec dockerd "$@"
