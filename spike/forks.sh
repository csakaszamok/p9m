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
one() { # name entry
  up $1 "$2"
  echo "- $1 inner container's group: $(docker exec $1 docker run --rm mirror.gcr.io/library/alpine:3.22 grep pids /proc/self/cgroup 2>&1 | tail -1)"
  echo "- $1 its own limit 500: $(timeout 60 docker exec $1 docker run --rm --pids-limit 500 mirror.gcr.io/library/alpine:3.22 sh -c 'i=0; while [ $i -lt 1500 ]; do sleep 15 & i=$((i+1)); echo $i > /n; done 2>/dev/null; true' 2>&1 | tail -1 | cut -c1-120); $(docker exec $1 sh -c 'ls -d /proc/[0-9]*/task/* | wc -l') guest threads after"
  docker exec $1 docker run -d --name b mirror.gcr.io/library/alpine:3.22 sh -c "$bomb" >/dev/null 2>&1; sleep 30; state $1 "bomb in an inner container"
  timeout 40 docker exec $1 docker rm -f b >/dev/null 2>&1; state $1 "inner container removed"
}
{ one root-limit "echo 3500 > /sys/fs/cgroup/pids/pids.max; cat /sys/fs/cgroup/pids/pids.max >&2; $D"; docker logs root-limit 2>&1 | head -2; } > a.log 2>&1 &
{ one parent-limit "mkdir -p /sys/fs/cgroup/pids/box && echo 3500 > /sys/fs/cgroup/pids/box/pids.max; $D --cgroup-parent=/box"; } > b.log 2>&1 &
wait; cat a.log b.log
docker rm -f root-limit parent-limit >/dev/null
# guest root lifts the limit, then the bomb: the host's limit is left; does a restart bring the sandbox back?
up lifted "$D"; docker exec -d lifted sh -c "$bomb"; sleep 40; state lifted "no inner limit, host 8192"
echo "- host during it: $(timeout 10 docker run --rm mirror.gcr.io/library/alpine:3.22 echo 'another container starts' 2>&1 | tail -1)"
s=$SECONDS; timeout 60 docker restart -t 5 lifted 2>&1 | tail -1; for i in $(seq 30); do timeout 5 docker exec lifted docker info >/dev/null 2>&1 && break; sleep 1; done; state lifted "after docker restart ($((SECONDS-s)) s)"
