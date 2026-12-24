#!/usr/bin/env bash
# Does a pids limit inside gVisor cover the inner Docker's containers? Which place for it works, and what if root lifts it?
set -uo pipefail
docker pull -q docker:29-dind >/dev/null
bomb='i=0; while [ $i -lt 6000 ]; do sleep 60 & i=$((i+1)); echo >> /tmp/f; done; sleep 30'
cg() { echo "/sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' $1).scope"; }
up() { # name, entry shell command
  docker run -d --name $1 --runtime=gvisor --memory 4g --pids-limit 8192 --cap-add ALL --security-opt seccomp=unconfined --security-opt apparmor=unconfined -e DOCKER_IPTABLES_LEGACY=1 -e DOCKER_TLS_CERTDIR= --entrypoint sh docker:29-dind -c "$2" >/dev/null
  for i in $(seq 40); do docker exec $1 docker info >/dev/null 2>&1 && break; sleep 1; done
  docker exec $1 docker pull -q mirror.gcr.io/library/alpine:3.22 >/dev/null 2>&1
  echo "- $1: idle host tasks $(cat $(cg $1)/pids.current)"
}
state() { echo "- $1, $2: guest threads $(timeout 20 docker exec $1 sh -c 'ls -d /proc/[0-9]*/task/* 2>/dev/null | wc -l' 2>&1 | tail -1 | cut -c1-100), host peak $(cat $(cg $1)/pids.peak 2>/dev/null), $(docker inspect -f '{{.State.Status}}' $1), inner Docker: $(timeout 20 docker exec $1 docker info -f '{{.ServerVersion}}' 2>&1 | tail -1 | cut -c1-120)"; }
D='exec dockerd-entrypoint.sh dockerd --host=unix:///var/run/docker.sock --ip6tables=false --feature containerd-snapshotter=false'
A=mirror.gcr.io/library/alpine:3.22
B='n=0; while [ $n -lt 6 ]; do sh -c "i=0; while [ \$i -lt 1000 ]; do sleep 60 & i=\$((i+1)); done; sleep 60" & n=$((n+1)); done; sleep 70'
one() { # name, host limit, entry, options of the inner container
  sed_limit=$2; docker run -d --name $1 --runtime=gvisor --memory 4g --pids-limit $2 --cap-add ALL --security-opt seccomp=unconfined --security-opt apparmor=unconfined -e DOCKER_IPTABLES_LEGACY=1 -e DOCKER_TLS_CERTDIR= --entrypoint sh docker:29-dind -c "$3" >/dev/null
  for i in $(seq 40); do docker exec $1 docker info >/dev/null 2>&1 && break; sleep 1; done
  docker exec $1 docker pull -q $A >/dev/null 2>&1
  docker exec $1 docker run -d $4 --name bomb $A sh -c "$B" >/dev/null 2>&1
  g=$(cg $1); peak=0; for i in $(seq 70); do p=$(cat $g/pids.peak 2>/dev/null) && peak=$p; m=$(cat $g/memory.peak 2>/dev/null) && mem=$m; sleep .5; done
  echo "- $1 (host $2, inner '$4'): host tasks peak $peak, memory peak $((${mem:-0}/1048576)) MB, $(docker inspect -f '{{.State.Status}} exit {{.State.ExitCode}} oom {{.State.OOMKilled}}' $1), inner Docker $(timeout 20 docker exec $1 docker info -f '{{.ServerVersion}}' 2>&1 | tail -1 | cut -c1-90), root group count $(timeout 20 docker exec $1 cat /sys/fs/cgroup/pids/pids.current 2>&1 | tail -1 | cut -c1-60)"
  docker logs $1 2>&1 | grep -iE "panic|fatal|thread|resource|killed" | tail -2 | cut -c1-200 | sed "s/^/- $1 log: /"
  docker rm -f $1 >/dev/null
}
L="echo 3500 > /sys/fs/cgroup/pids/pids.max; $D"
one group-8192 8192 "$L" ""
one own-limit-3000 8192 "$L" "--pids-limit 3000"
one host-16384 16384 "$L" ""
one host-32768 32768 "$L" ""
