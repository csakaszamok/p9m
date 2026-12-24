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
try "Kata + CLH, virtiofs, synchronous_commit=off" --runtime=kata -v $PG -- -c synchronous_commit=off
disk "Kata + CLH, a disk of its own" kata
try "Kata + CLH, in memory" --runtime=kata --tmpfs $PG --
try "gVisor" --runtime=gvisor -v $PG --
disk "plain Docker, on the same disk image" runc
try "plain Docker, again" --runtime=runc -v $PG --
{ echo "## Postgres, transactions a second"; echo "| | 1 client | 4 clients | 4, prepared | 4, over TCP | 4, only reads, prepared | 16 clients |"; echo "|---|---|---|---|---|---|---|"; printf '%s\n' "${out[@]}"; } | tee -a "$GITHUB_STEP_SUMMARY"
