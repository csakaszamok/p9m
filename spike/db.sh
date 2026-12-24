#!/usr/bin/env bash
# Postgres's transactions a second in Kata's VM (Cloud Hypervisor) beside plain Docker and gVisor, on one machine
set -uo pipefail
IMG=mirror.gcr.io/library/postgres:17-alpine; docker pull -q $IMG
T=${T:-6}
PG=/var/lib/postgresql/data
tps() { docker exec db pgbench -U postgres -c "$1" -T "$T" "${@:2}" postgres 2>&1 | sed -n 's/^tps = \([0-9]*\).*/\1/p'; }
best() { local a b; a=$(tps "$@"); b=$(tps "$@"); echo "${a:-0} ${b:-0}" | tr ' ' '\n' | sort -n | tail -1; }
out=()
try() { # <name> <docker run arguments up to the image…> -- [command…]
  local name=$1; shift; local a=(); while [ "$1" != -- ]; do a+=("$1"); shift; done; shift
  docker rm -fv db >/dev/null 2>&1
  docker run -d --name db --cpus 4 --memory 4g -e POSTGRES_PASSWORD=x "${a[@]}" $IMG "$@" >/dev/null || { out+=("| $name | does not start | | | | | |"); return; }
  for _ in $(seq 60); do docker exec db pg_isready -q -h 127.0.0.1 && break; sleep 1; done
  docker exec db pgbench -U postgres -i -s 5 -q postgres >/dev/null 2>&1 || { out+=("| $name | no database: $(docker logs db 2>&1 | tail -2 | tr '|\n' '  ') | | | | | |"); return; }
  # What the data is really on, so a row cannot say one thing and measure another
  echo "- $name: $(docker exec db sh -c 'echo "kernel $(uname -r), $(nproc) CPUs, data on $(df -T '$PG' | tail -1)"')"
  local row="| $name | $(best 1) | $(best 4) | $(best 4 -M prepared) | $(best 4 -h 127.0.0.1) | $(best 4 -S -M prepared) | $(best 16) |"
  out+=("$row"); echo "$row"
}
# A disk of its own for the VM: a file on the host, given as a block device and mounted in the guest
sudo truncate -s 4G /mnt/pg.img; sudo mkfs.ext4 -q /mnt/pg.img; LOOP=$(sudo losetup -f --show --direct-io=on /mnt/pg.img)
disk() { try "$1" --runtime="$2" --cap-add SYS_ADMIN --security-opt apparmor=unconfined --device "$LOOP" --entrypoint sh -- -c "mount -t ext4 $LOOP $PG && rm -rf $PG/* && exec docker-entrypoint.sh postgres"; docker rm -fv db >/dev/null 2>&1; }

try "plain Docker" --runtime=runc -v $PG --
try "Kata + CLH, as today (virtiofs)" --runtime=kata -v $PG --
disk "Kata + CLH, a disk of its own, direct" kata
sudo losetup -d "$LOOP"; LOOP=$(sudo losetup -f --show /mnt/pg.img)
try "Kata + CLH, a disk of its own, through the host's cache" --runtime=kata --cap-add SYS_ADMIN --security-opt apparmor=unconfined --device "$LOOP" --entrypoint sh -- -c "mount -t ext4 $LOOP $PG && rm -rf $PG/* && exec docker-entrypoint.sh postgres"
echo "- mounts in the guest: $(docker exec db grep "$PG" /proc/mounts | tr '\n' ';')"
echo "- on the host: $(grep -c "$LOOP" /proc/mounts || true) mounts of $LOOP"

# A fork bomb in gVisor: does the container outlive it, and what counts against the limit?
for rt in runc gvisor; do for limit in 4096 0; do
  docker rm -f bomb >/dev/null 2>&1
  docker run -d --name bomb --runtime=$rt --memory 4g --pids-limit $limit $IMG sleep 600 >/dev/null
  cg() { cat /sys/fs/cgroup/system.slice/docker-$(docker inspect -f '{{.Id}}' bomb).scope/pids.$1 2>/dev/null; }
  before=$(cg current)
  n=$(timeout 90 docker exec bomb sh -c 'rm -f /tmp/f; sh -c "i=0; while [ \$i -lt 6000 ]; do sleep 60 & echo >> /tmp/f; i=\$((i+1)); done" 2>/dev/null; wc -l < /tmp/f' 2>&1 | tail -1 | cut -c1-160) || true
  echo "- fork bomb, $rt, limit $limit: counted [$n]; host tasks $before before, $(cg current) after, peak $(cg peak); container $(docker inspect -f '{{.State.Status}} exit {{.State.ExitCode}} oom {{.State.OOMKilled}}' bomb); a new command: $(timeout 20 docker exec bomb echo works 2>&1 | tail -1 | cut -c1-160)"
done; done

{ echo "## Postgres, transactions a second"; echo "| | 1 client | 4 clients | 4, prepared | 4, over TCP | 4, only reads, prepared | 16 clients |"; echo "|---|---|---|---|---|---|---|"; printf '%s\n' "${out[@]}"; } | tee -a "$GITHUB_STEP_SUMMARY"
