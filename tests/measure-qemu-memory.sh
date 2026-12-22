#!/usr/bin/env bash
# What fills a qemu sandbox's memory while a large image is loaded into its Docker, and which process is killed.
# Starts one sandbox container as runtimes/qemu.yaml does (without frps, Traefik and p9m), loads an image as
# tests/claude-code-container.sh does (docker save | gzip -1 | p9m-vm-exec docker load), samples its cgroup once a second.
#
#   bash measure-qemu-memory.sh                 today's setting, then the proposed one (about 5 minutes)
#   bash measure-qemu-memory.sh today           one of them alone: today | overhead | direct | proposed
#   MODES="today overhead direct proposed" ROUNDS=2 bash measure-qemu-memory.sh        (about 20 minutes)
#
#   today      the image as it is: VM_OVERHEAD_MB=320, the inner disk through the host's page cache
#   overhead   VM_OVERHEAD_MB=$OVERHEAD only            (what p9m can do alone)
#   direct     the inner disk with cache=none only      (needs a foxglove release; here a patched start-vm.sh is mounted)
#   proposed   both
#
# Environment: IMAGE (the -qemu image), LOAD (an image to load, pulled when missing; default: one made here of SIZE_MB
# random data, a quarter of it small files), SIZE_MB (1600), MEM (4g), CPUS (2), OVERHEAD (512), ROUNDS (1),
# LOAD_TIMEOUT (180), OUT (a folder for the samples and kernel reports; default ./qemu-memory-<time>).
# Needs: Linux with /dev/kvm and cgroup v2, docker, gzip, awk, about 10 GB of free disk; the kernel log needs sudo without a
# password or a readable dmesg. Makes and removes only its own container, volume and image (pmem-<pid>*).
# Exit: 0 measured; 1 the last mode of the list had a kill or a failed load; 2 it could not measure.
set -uo pipefail
export LC_ALL=C

IMAGE=${IMAGE:-ghcr.io/csakaszamok/foxglove:0.15.0-qemu}
BASE=${BASE:-ghcr.io/csakaszamok/alpine:3.22}
LOAD=${LOAD:-} SIZE_MB=${SIZE_MB:-1600} MEM=${MEM:-4g} CPUS=${CPUS:-2}
OVERHEAD=${OVERHEAD:-512} ROUNDS=${ROUNDS:-1} LOAD_TIMEOUT=${LOAD_TIMEOUT:-180}
MODES=${*:-${MODES:-today proposed}}
OUT=${OUT:-$PWD/qemu-memory-$(date +%Y%m%d-%H%M%S)}
P=pmem-$$ NAME=pmem-$$-sandbox VOL=pmem-$$-docker BUILT='' SAMPLER='' W=''
die() { echo "measure: $*" >&2; exit 2; }
say() { echo "[$(date +%T)] $*"; }

for m in $MODES; do case $m in today|overhead|direct|proposed) ;; *) die "unknown mode '$m': today, overhead, direct or proposed" ;; esac; done
for c in docker gzip awk timeout; do command -v "$c" >/dev/null || die "needs $c"; done
[ -e /dev/kvm ] || die "no /dev/kvm here"
[ -f /sys/fs/cgroup/cgroup.controllers ] || die "needs cgroup v2"

remove() {
  [ -z "$SAMPLER" ] || { kill "$SAMPLER" 2>/dev/null; wait "$SAMPLER" 2>/dev/null; SAMPLER=''; }
  docker rm -f "$NAME" >/dev/null 2>&1
  docker volume rm "$VOL" >/dev/null 2>&1
}
cleanup() { remove; [ -z "$BUILT" ] || docker rmi -f "$BUILT" >/dev/null 2>&1; [ -z "$W" ] || rm -rf "$W"; }
trap cleanup EXIT
trap 'exit 130' INT TERM
W=$(mktemp -d) && mkdir -p "$OUT" || die "no temporary or output folder"

klog() { sudo -n dmesg 2>/dev/null || dmesg 2>/dev/null || journalctl -k -b --no-pager -o short-monotonic 2>/dev/null; }
# The kernel's whole report on each cgroup OOM kill in container $1: who asked for memory, memory.stat at that moment
# (exact, unlike the samples), the processes with their RSS, who was killed
kernel_reports() {
  klog | awk -v id="$1" '
    /invoked oom-killer/ { buf = ""; on = 1 }
    on { buf = buf $0 "\n" }
    on && /Killed process/ { if (index(buf, id)) printf "%s\n", buf; on = 0 }'
}

# --- The sampler: one line a second, MiB ---------------------------------------------------------------------------
COLS='t current anon shmem cache dirty writeback slab kernel sock ev_max ev_oom_kill qemu_anon qemu_shmem qemu_thr vfsd_anon vfsd_shmem other_anon'
sample() { # CGROUP START
  local cg=$1 t0=$2 cur pids p st
  while :; do
    cur=$(cat "$cg/memory.current" 2>/dev/null)
    if [ -n "$cur" ]; then
      st=()
      pids=$(cat "$cg/cgroup.procs" 2>/dev/null)
      for p in $pids; do [ -r "/proc/$p/status" ] && st+=("/proc/$p/status"); done
      { echo "current $cur"; cat "$cg/memory.stat"; sed 's/^/ev_/' "$cg/memory.events"
        [ "${#st[@]}" = 0 ] || cat "${st[@]}"; } 2>/dev/null \
      | awk -v t="$(( $(date +%s) - t0 ))" '
          function m(x) { return sprintf("%.0f", x / 1048576) }
          /^Name:/ { n = $2 ~ /^qemu/ ? "q" : $2 ~ /^virtiofsd/ ? "v" : "o"; next }
          /^RssAnon:/ { a[n] += $2 * 1024; next }  /^RssShmem:/ { s[n] += $2 * 1024; next }
          /^Threads:/ { th[n] += $2; next }        /:/ { next }
          NF == 2 { k[$1] = $2 }
          END {
            print t, m(k["current"]), m(k["anon"]), m(k["shmem"]), m(k["file"] - k["shmem"]), m(k["file_dirty"]), \
              m(k["file_writeback"]), m(k["slab"]), m(k["kernel"]), m(k["sock"]), k["ev_max"] + 0, k["ev_oom_kill"] + 0, \
              m(a["q"]), m(s["q"]), th["q"] + 0, m(a["v"]), m(s["v"]), m(a["o"])
          }'
    fi
    sleep 1
  done
}
# The highest value of each column. ev_*: how often the limit was hit (reclaim), and kills
peaks() { awk 'NR == 1 { n = split($0, h); next } { for (i = 2; i <= n; i++) if ($i + 0 > p[i]) p[i] = $i + 0 }
  END { for (i = 2; i <= n; i++) printf "%s=%d ", h[i], p[i]; print "" }' "$1"; }

# --- The image to load ---------------------------------------------------------------------------------------------
docker image inspect "$IMAGE" >/dev/null 2>&1 || docker pull -q "$IMAGE" || die "no image $IMAGE"
if [ -z "$LOAD" ]; then
  LOAD=$P:load; q=$((SIZE_MB / 4))
  say "making $LOAD: $SIZE_MB MiB"
  docker build -q -t "$LOAD" - >/dev/null <<DOCKER || die "docker build"
FROM $BASE
RUN dd if=/dev/urandom of=/a bs=1M count=$q 2>/dev/null
RUN dd if=/dev/urandom of=/b bs=1M count=$q 2>/dev/null
RUN dd if=/dev/urandom of=/c bs=1M count=$q 2>/dev/null
RUN mkdir /files && cd /files && dd if=/dev/urandom bs=1M count=$q 2>/dev/null | split -b 16k -a 4 - f
DOCKER
  BUILT=$LOAD
else
  docker image inspect "$LOAD" >/dev/null 2>&1 || docker pull -q "$LOAD" || die "no image $LOAD"
fi

# The proposed start-vm.sh: the image's own with one option added
docker run --rm --entrypoint cat "$IMAGE" /usr/local/bin/start-vm.sh > "$W/start-vm.sh" || die "cannot read start-vm.sh from $IMAGE"
sed 's/format=raw,discard=unmap/format=raw,cache=none,discard=unmap/' "$W/start-vm.sh" > "$W/start-vm-direct.sh"
chmod 755 "$W" "$W"/start-vm*.sh
case " $MODES " in *' direct '*|*' proposed '*)
  grep -q 'format=raw,cache=none' "$W/start-vm-direct.sh" || die "start-vm.sh of $IMAGE has no 'format=raw,discard=unmap' to change" ;;
esac
mkdir -p "$W/host-keys"; echo "$NAME" > "$W/name"; : > "$W/keys"; echo '{}' > "$W/daemon.json"
# host-keys gets files the guest wrote as root: removed from a container
trap 'remove; docker run --rm -v "$W:/w" --entrypoint rm "$IMAGE" -rf /w/host-keys >/dev/null 2>&1; cleanup' EXIT

{ echo "kernel $(uname -r); docker $(docker version -f '{{.Server.Version}}'); $(nproc) CPUs; $(awk '/^MemTotal/ { printf "%d MiB", $2 / 1024 }' /proc/meminfo)"
  echo "docker root: $(docker info -f '{{.DockerRootDir}} ({{.Driver}})'); dirty_ratio $(cat /proc/sys/vm/dirty_ratio) / $(cat /proc/sys/vm/dirty_background_ratio)"
  echo "image $IMAGE; loading $LOAD ($(( $(docker image inspect -f '{{.Size}}' "$LOAD") / 1048576 )) MiB); limit $MEM, $CPUS CPUs"; } | tee "$OUT/host.txt"

vexec() { docker exec "$NAME" p9m-vm-exec -- "$@"; }
LAST=0
one() { # MODE ROUND
  local mode=$1 tag="$1-$2" extra=() i id pid cg t0 t1 since loaded=no ran=no kills
  case $mode in overhead|proposed) extra+=(-e "VM_OVERHEAD_MB=$OVERHEAD") ;; esac
  case $mode in direct|proposed) extra+=(-v "$W/start-vm-direct.sh:/usr/local/bin/start-vm.sh:ro") ;; esac
  echo; say "=== $tag"
  remove; since=$(date +%s)
  docker run -d --name "$NAME" --device /dev/kvm --restart unless-stopped \
    --memory "$MEM" --memory-swap "$MEM" --cpus "$CPUS" --pids-limit 4096 --stop-timeout 240 \
    -e FRP_SERVER_ADDR=127.0.0.1 -e FRP_SERVER_PORT=65000 -e FRP_TOKEN=test -e BASE_DOMAIN=lvh.me \
    -e VM_DOCKER_DISK_MB=20480 "${extra[@]}" \
    -v "$W/name:/vm/rootfs/etc/instance/name:ro" -v "$W/keys:/vm/rootfs/etc/instance/authorized_keys:ro" \
    -v "$W/host-keys:/vm/rootfs/etc/ssh/host-keys" -v "$W/daemon.json:/vm/rootfs/etc/docker/daemon.json:ro" \
    -v "$VOL:/vm/rootfs/var/lib/docker" "$IMAGE" >/dev/null || die "docker run"
  id=$(docker inspect -f '{{.Id}}' "$NAME"); pid=$(docker inspect -f '{{.State.Pid}}' "$NAME")
  cg=/sys/fs/cgroup$(sed -n 's/^0:://p' "/proc/$pid/cgroup" 2>/dev/null)
  case $cg in *"$id"*) ;; *) docker logs --tail 20 "$NAME"; die "cannot find the container's cgroup ($cg)" ;; esac
  echo "$COLS" > "$OUT/$tag.samples"
  sample "$cg" "$since" >> "$OUT/$tag.samples" & SAMPLER=$!
  for i in $(seq 1 90); do vexec docker info >/dev/null 2>&1 && break; sleep 1; done
  [ "$i" -lt 90 ] || { docker logs --tail 40 "$NAME"; die "the guest's Docker did not answer"; }
  say "guest up after $(( $(date +%s) - since )) s; $(docker logs "$NAME" 2>&1 | grep -m1 booting)"

  t0=$(date +%s)
  if docker save "$LOAD" | gzip -1 | timeout "$LOAD_TIMEOUT" docker exec -i "$NAME" p9m-vm-exec -i -- docker load; then loaded=yes; fi
  # Right after a failure: running=true oom_killed=true is this moment, before the container has ended
  [ "$loaded" = yes ] || docker inspect -f 'right after: running={{.State.Running}} oom_killed={{.State.OOMKilled}} restarts={{.RestartCount}} started={{.State.StartedAt}}' "$NAME"
  t1=$(date +%s)
  # As the `docker compose up` that failed once: a container from the image just loaded
  if [ "$loaded" = yes ]; then timeout 60 docker exec "$NAME" p9m-vm-exec -- docker run --rm --entrypoint true "$LOAD" && ran=yes; fi
  # Time for the container to end and be started again, and for the writeback to finish
  sleep 10
  docker inspect -f '10 s later:  running={{.State.Running}} oom_killed={{.State.OOMKilled}} restarts={{.RestartCount}} started={{.State.StartedAt}}' "$NAME"
  kill "$SAMPLER" 2>/dev/null; wait "$SAMPLER" 2>/dev/null; SAMPLER=''
  docker events --since "$since" --until "$(date +%s)" --filter "container=$NAME" \
    --format '{{.TimeNano}} {{.Action}} {{index .Actor.Attributes "exitCode"}}' 2>/dev/null \
    | awk '$2 ~ /^(oom|die|start|restart|kill)$/' > "$OUT/$tag.events"
  kernel_reports "$id" > "$OUT/$tag.kernel"
  docker logs "$NAME" > "$OUT/$tag.log" 2>&1

  echo "load: $loaded in $((t1 - t0)) s; run from it: $ran"
  echo "peaks (MiB): $(peaks "$OUT/$tag.samples")"
  echo "container events:"; sed 's/^/  /' "$OUT/$tag.events"
  kills=$(grep -c ' oom ' "$OUT/$tag.events")
  if [ -s "$OUT/$tag.kernel" ]; then
    echo "killed, from the kernel log (whole report: $OUT/$tag.kernel):"
    grep -E 'invoked oom-killer|Killed process|\] *(anon|file|shmem|file_dirty|file_writeback|slab|kernel|pagetables|sock) [0-9]+$|^(anon|file|shmem|file_dirty|file_writeback|slab|kernel|pagetables|sock) [0-9]+$' "$OUT/$tag.kernel" \
      | sed 's/^/  /'
  elif [ "$kills" != 0 ] || awk 'NR > 1 && $12 > 0 { f = 1 } END { exit !f }' "$OUT/$tag.samples"; then
    echo "a process was killed; the kernel log is not readable here (sudo dmesg)"
  else echo "nothing was killed"; fi
  if [ "$loaded" = yes ] && [ "$ran" = yes ] && [ "$kills" = 0 ] && [ ! -s "$OUT/$tag.kernel" ]; then LAST=0; else LAST=1; fi
  echo "$tag load=$loaded run=$ran seconds=$((t1 - t0)) oom_events=$kills $(peaks "$OUT/$tag.samples")" >> "$OUT/summary.txt"
  remove
}

for mode in $MODES; do
  bad=0
  for r in $(seq 1 "$ROUNDS"); do one "$mode" "$r"; [ "$LAST" = 0 ] || bad=1; done
done
echo; echo "=== Summary (MiB; samples and kernel reports in $OUT)"
cat "$OUT/summary.txt"
exit "$bad"
