#!/usr/bin/env bash
# Can a process limit inside gVisor stop a fork bomb before the host's pids limit kills gVisor's own kernel?
set -uo pipefail
IMG=mirror.gcr.io/library/postgres:17-alpine; docker pull -q $IMG
bomb='i=0; while [ $i -lt 6000 ]; do sleep 40 & echo >> /tmp/f; i=$((i+1)); done'
report() { echo "- $1: started $(timeout 20 docker exec bomb sh -c 'wc -l < /tmp/f' 2>&1 | tail -1 | cut -c1-120), host tasks peak $(cat /sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' bomb).scope/pids.peak 2>/dev/null), container $(docker inspect -f '{{.State.Status}}' bomb), a new command: $(timeout 20 docker exec bomb echo works 2>&1 | tail -1 | cut -c1-120)"; }
new() { docker rm -f bomb >/dev/null 2>&1; docker run -d --name bomb --runtime=gvisor --memory 4g --pids-limit "$1" --cap-add ALL --security-opt seccomp=unconfined --security-opt apparmor=unconfined "${@:2}" $IMG sleep 900 >/dev/null; }

new 4096
echo "- cgroup in gVisor: $(docker exec bomb sh -c 'grep cgroup /proc/mounts | tr "\n" ";"; ls /sys/fs/cgroup | tr "\n" " "; cat /proc/self/cgroup | tr "\n" ";"')"
echo "- pids.max as the guest sees it: $(docker exec bomb sh -c 'cat /sys/fs/cgroup/pids/pids.max /sys/fs/cgroup/pids.max 2>&1' | tr '\n' ';')"
# 1: a group of its own with pids.max, under several host limits
for host in 4096 8192 10240; do
  new $host
  echo "- set up, host limit $host: $(docker exec bomb sh -c 'd=/sys/fs/cgroup/pids; [ -d $d ] || { mkdir -p /cg; mount -t cgroup -o pids none /cg && d=/cg; }; mkdir -p $d/box && echo 3500 > $d/box/pids.max && cat $d/box/pids.max; ls $d/box | tr "\n" " "' 2>&1 | tr '\n' ' ' | cut -c1-300)"
  timeout 60 docker exec bomb sh -c 'd=/sys/fs/cgroup/pids; [ -d $d/box ] || d=/cg; echo $$ > $d/box/cgroup.procs; sh -c "$1" 2>/dev/null; true' _ "$bomb" >/dev/null 2>&1
  report "group of 3500, host limit $host"
done
# 2: ulimit
new 10240; timeout 60 docker exec bomb sh -c 'ulimit -u 3500 2>&1; sh -c "$1" 2>/dev/null; true' _ "$bomb"; report "ulimit -u 3500, host limit 10240"
# 3: the inner Docker's own limit for a container
docker rm -f bomb >/dev/null
docker run -d --name bomb --runtime=gvisor --memory 4g --pids-limit 10240 --cap-add ALL --security-opt seccomp=unconfined --security-opt apparmor=unconfined -e DOCKER_IPTABLES_LEGACY=1 -e DOCKER_TLS_CERTDIR= docker:29-dind dockerd-entrypoint.sh dockerd --host=unix:///var/run/docker.sock --ip6tables=false --feature containerd-snapshotter=false >/dev/null
for i in $(seq 40); do docker exec bomb docker info >/dev/null 2>&1 && break; sleep 1; done
echo "- inner Docker: $(docker exec bomb docker info -f 'cgroup {{.CgroupDriver}} v{{.CgroupVersion}}, pids limit supported {{.PidsLimit}}' 2>&1 | tail -1)"
timeout 100 docker exec bomb docker run --rm --pids-limit 500 alpine:3.22 sh -c 'i=0; while [ $i -lt 2000 ]; do sleep 20 & i=$((i+1)); echo $i > /n; done 2>/dev/null; cat /n' 2>&1 | tail -2 | cut -c1-200 | sed 's/^/- inner container limited to 500: /'
echo "- the sandbox after it: $(timeout 20 docker exec bomb docker info -f 'Docker {{.ServerVersion}} answers' 2>&1 | tail -1 | cut -c1-160)"
echo "- a sandbox with only its Docker: $(cat /sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' bomb).scope/pids.current) host tasks, $(docker exec bomb sh -c 'ls -d /proc/[0-9]*/task/* | wc -l') guest threads"
