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
one() {
  up $1 "$2"; g=/sys/fs/cgroup/pids
  echo "- $1 limit in place: root group $(docker exec $1 cat $g/pids.max), box $(docker exec $1 cat $g/box/pids.max 2>&1 | tail -1)"
  echo "- $1 bomb container starts: $(docker exec $1 docker run -d --name bomb mirror.gcr.io/library/alpine:3.22 sh -c 'n=0; while [ $n -lt 6 ]; do sh -c "i=0; while [ \$i -lt 1000 ]; do sleep 50 & i=\$((i+1)); done; sleep 50" & n=$((n+1)); done; sleep 55' 2>&1 | tail -1 | cut -c1-200)"
  sleep 35; echo "- $1 counted by the limit: $(timeout 20 docker exec $1 sh -c "cat $g/pids.current $g/box/pids.current" 2>&1 | tr '\n' ' ' | cut -c1-200); inner state $(timeout 20 docker exec $1 docker ps -a --format '{{.Status}}' 2>&1 | tail -1)"
  state $1 "bomb in an inner container"
  timeout 40 docker exec $1 docker rm -f bomb >/dev/null 2>&1; state $1 "inner container removed"
}
one root-limit "echo 3500 > /sys/fs/cgroup/pids/pids.max; $D" > a.log 2>&1 &
one parent-limit "mkdir -p /sys/fs/cgroup/pids/box && echo 3500 > /sys/fs/cgroup/pids/box/pids.max; $D --cgroup-parent=/box" > b.log 2>&1 &
wait; cat a.log b.log
