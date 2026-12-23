#!/bin/bash
# ONLY ON test/instant-runtimes. What one ready sandbox holds: the host with it, then with its containers stopped, p9m-executor
# stopped meanwhile. memory.sh <runtime>, as root, from the checkout
set -euo pipefail
. tests/sandbox-exec.sh
cp -p .env /tmp/env.was; trap 'cat /tmp/env.was > .env' EXIT
sed -i '/^DEFAULT_RUNTIME=/d;/^SANDBOX_POOL=/d' .env; printf 'DEFAULT_RUNTIME=%s\nSANDBOX_POOL=1\nSANDBOX_MEMORY=2g\nSANDBOX_DISK=5g\n' "$1" >> .env
docker compose up -d --wait
avail() { sync; echo 3 > /proc/sys/vm/drop_caches; sleep 3; awk '/^MemAvailable/ { print int($2 / 1024) }' /proc/meminfo; }
busy() { awk '/^cpu / { print $2 + $3 + $4 + $7 + $8 }' /proc/stat; }
cpu() { local a; a=$(busy); sleep 60; echo $(( ($(busy) - a) * 10 / 60 )); }
for i in 1 2 3; do
  for _ in $(seq 1 180); do n=$(basename "$(dirname "$(grep -l '"ready"' opt/sandboxes/Pool/*/pool.json 2>/dev/null | head -1)")" 2>/dev/null || true); [ -n "$n" ] && [ "$n" != . ] && break; n=; sleep 1; done
  [ -n "$n" ] || { echo "FAIL: none is ready"; exit 1; }
  sleep 90
  [ "$i" != 1 ] || { echo "MEASURE host name in it $(sbx "$n" hostname | tr -d '\r'), of $n"; for v in $(docker volume ls -q --filter "label=com.docker.compose.project=$n"); do echo "MEASURE volume ${v#"$n"_}: $(du -sm "$(docker volume inspect -f '{{.Mountpoint}}' "$v")" | cut -f1) MB"; done; }
  docker compose stop p9m-executor sablier >/dev/null 2>&1; sleep 5
  m=$(avail); c=$(cpu)
  docker stop -t 30 $(docker ps -q --filter "label=com.docker.compose.project=$n") >/dev/null; sleep 10
  m2=$(avail); c2=$(cpu)
  echo "MEASURE $1 $i: one ready holds $((m2 - m)) MiB, CPU $(( c - c2 )) tenths of % of a core"
  docker compose up -d --wait >/dev/null 2>&1
  curl -sf -X POST -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' -d '{}' http://localhost:8081/sandboxes | jq -r .name | xargs -I{} curl -sf -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" http://localhost:8081/sandboxes/{} || true
done
echo "PASS: measured"
