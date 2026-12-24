#!/usr/bin/env bash
# gVisor: is the sandbox's own file system kept over a stop, what does running out of memory do, does a runc wrapper hold two bombs
set -uo pipefail
A=mirror.gcr.io/library/alpine:3.22; docker pull -q docker:29-dind >/dev/null
p=$(jq -r '.runtimes.gvisor.path' /etc/docker/daemon.json); args=$(jq -c '.runtimes.gvisor.runtimeArgs' /etc/docker/daemon.json); echo "- registered: $p $args"
sudo jq --argjson a "$args" --arg p "$p" '.runtimes["gvisor-disk"]={path:$p,runtimeArgs:($a+["--overlay2=none"])}' /etc/docker/daemon.json > d.json && sudo cp d.json /etc/docker/daemon.json && sudo systemctl reload docker; sleep 2
D='exec dockerd-entrypoint.sh dockerd --host=unix:///var/run/docker.sock --ip6tables=false --feature containerd-snapshotter=false'
up() { # name, runtime, memory, host limit, entry
  docker run -d --name $1 --runtime=$2 --memory $3 --memory-swap $3 --pids-limit $4 --cap-add ALL --security-opt seccomp=unconfined --security-opt apparmor=unconfined -e DOCKER_IPTABLES_LEGACY=1 -e DOCKER_TLS_CERTDIR= --entrypoint sh docker:29-dind -c "$5" >/dev/null || return
  for i in $(seq 40); do docker exec $1 docker info >/dev/null 2>&1 && break; sleep 1; done; docker exec $1 docker pull -q $A >/dev/null 2>&1; }
st() { echo "$(docker inspect -f '{{.State.Status}} exit {{.State.ExitCode}} oom {{.State.OOMKilled}}' $1), inner Docker $(timeout 20 docker exec $1 docker info -f '{{.ServerVersion}}' 2>&1 | tail -1 | cut -c1-80)"; }
keep() { # name runtime
  up $1 $2 2g 8192 "$D"; docker exec $1 sh -c 'echo kept > /usr/local/marker; apk add -q jq >/dev/null 2>&1; which jq'
  docker stop -t 20 $1 >/dev/null; docker start $1 >/dev/null; sleep 4
  echo "- $1 ($2): after stop and start: file $(docker exec $1 cat /usr/local/marker 2>&1 | tail -1 | cut -c1-70), installed program $(docker exec $1 which jq || echo gone)"
  s=$(date +%s%N); docker exec $1 sh -c 'mkdir -p /usr/t; i=0; while [ $i -lt 3000 ]; do echo x > /usr/t/$i; i=$((i+1)); done; rm -r /usr/t' ; echo "- $1: 3000 small files on it: $(( ($(date +%s%N)-s)/1000000 )) ms"; docker rm -f $1 >/dev/null; }
hog='tail /dev/zero'
mem() { # name runtime inner-options
  up $1 $2 2g 8192 "$D"; docker exec $1 docker run -d --name steady $A sleep 600 >/dev/null; r=$(timeout 60 docker exec $1 docker run --rm $3 $A sh -c "$hog; echo ended \$?" 2>&1 | tail -1 | cut -c1-120)
  sleep 2; echo "- $1 ($2, 2 GB, inner '$3'): hog says '$r'; sandbox $(st $1); other inner container $(timeout 20 docker exec $1 docker inspect -f '{{.State.Status}}' steady 2>&1 | tail -1 | cut -c1-60)"; docker rm -f $1 >/dev/null; }
W='cat > /usr/local/bin/runc-limited <<"X"
#!/bin/sh
b=.; prev=; for a in "$@"; do [ "$prev" = --bundle ] && b=$a; [ "$prev" = -b ] && b=$a; [ "$a" = create ] && c=1; prev=$a; done
if [ -n "$c" ]; then jq "if (.linux.resources.pids.limit // 0) <= 0 then .linux.resources.pids = {limit: 3000} else . end" $b/config.json > $b/c.new && cat $b/c.new > $b/config.json && rm $b/c.new; fi
exec runc "$@"
X
chmod +x /usr/local/bin/runc-limited; apk add -q jq; echo 3000 > /sys/fs/cgroup/pids/pids.max; '
B='n=0; while [ $n -lt 6 ]; do sh -c "i=0; while [ \$i -lt 1000 ]; do sleep 45 & i=\$((i+1)); done; sleep 45" & n=$((n+1)); done; sleep 50'
wrap() { up wrap gvisor 6g 16384 "$W $D --add-runtime limited=/usr/local/bin/runc-limited --default-runtime limited"
  for c in bomb1 bomb2; do docker exec wrap docker run -d --name $c $A sh -c "$B" 2>&1 | tail -1 | cut -c1-150; done; sleep 35
  echo "- wrap: two bombs, host peak $(cat /sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' wrap).scope/pids.peak), $(st wrap), inner limit $(timeout 20 docker exec wrap docker exec bomb1 cat /sys/fs/cgroup/pids/pids.max 2>&1 | tail -1 | cut -c1-80)"; docker logs wrap 2>&1 | grep -iE "error|fail" | tail -2 | cut -c1-200 | sed 's/^/- wrap log: /'; }
keep keep-default gvisor > 1.log 2>&1 & keep keep-disk gvisor-disk > 2.log 2>&1 & mem mem-gvisor gvisor "" > 3.log 2>&1 & wait
mem mem-gvisor-limited gvisor "-m 1g" > 4.log 2>&1 & wrap > 5.log 2>&1 & wait
sed 's/^\([^-]\)/- \1/' 1.log 2.log 3.log 4.log 5.log
