#!/usr/bin/env bash
# How long does a sysbox container take to be there on this host? One file, on its own: it needs bash 4.3, Docker with
# sysbox, and the usual tools (awk, sed, sort, df, timeout). No root if you may use docker.
#
#   bash sysbox-bench.sh                     both variants, 3 rounds, about a minute
#   bash sysbox-bench.sh --full --rounds 10  also with a network, a volume, limits and bind mounts
#   bash sysbox-bench.sh --help              every option
#
# Two variants: "docker", a container with a Docker of its own inside, and "vm", a container with systemd and no Docker.
# Each step has its own time, and the same create and start is done with plain runc, so sysbox's own share shows.
#
# Safe on a busy server: it removes only what it made (its label with this run's random ID), also after Ctrl-C or a
# failure. It never prunes and never restarts anything. The images it pulls stay.
set -uo pipefail
export LC_ALL=C

LABEL=sysbox-bench.run
# Fixed versions, so that numbers from two hosts can be compared
PUBLIC_DOCKER=docker:28.5.2-dind
PUBLIC_VM=nestybox/ubuntu-noble-systemd:latest
PUBLIC_VM_ARM=nestybox/ubuntu-jammy-systemd:latest  # noble is for amd64 only
FOXGLOVE_DOCKER=ghcr.io/csakaszamok/foxglove:0.16.0-sysbox
FOXGLOVE_VM=ghcr.io/csakaszamok/foxglove:0.16.0-sysbox-vm
MAX_ROUNDS=50 MAX_PARALLEL=8

usage() {
  cat <<EOF
Usage: bash sysbox-bench.sh [options]
Measures how long a sysbox container takes to be there on this host.

What to measure
  --variant docker|vm|both  a container with its own Docker, one with systemd, or both (default: both)
  --rounds N                rounds, 1 to $MAX_ROUNDS (default: 3)
  --parallel N              containers of one kind made at the same time, 1 to $MAX_PARALLEL (default: 1)
  --add LIST                measure a second time with these added, by commas:
                              network  a network of its own
                              volume   a volume for /var/lib/docker (vm: for /home)
                              limits   a CPU limit (--cpus)
                              mounts   bind mounts, read-only (--mounts)
  --full                    --add network,volume,limits,mounts
  --mounts N                how many bind mounts, 1 to 50 (default: 6); adds mounts
  --cpus N                  the CPU limit (default: 2, or the host's CPUs if fewer); adds limits
  --no-bare                 leave out the bare container: only the one with the additions

With what
  --images public|foxglove  public: $PUBLIC_DOCKER and nestybox's Ubuntu with systemd (default);
                            foxglove: ghcr.io/csakaszamok/foxglove, from ghcr.io
  --docker-image IMAGE      another image for the docker variant: it starts dockerd by itself and has the docker command
  --vm-image IMAGE          another image for the vm variant: it starts systemd by itself
  --small-image IMAGE       what runs inside the inner Docker, with a "true" command (default: busybox:1.37)
  --memory SIZE             memory limit of each container, e.g. 512m or 4g (default: 1g)
  --timeout SECONDS         the longest wait for one step, 5 to 600 (default: 60)

Output
  --json                    JSON on stdout instead of the table; what it is doing goes to stderr
  --dry-run                 say what it would do, and stop
  -h, --help                this text
EOF
}

say() { printf '%s\n' "$*" >&2; }
die() { printf 'sysbox-bench: %s\n' "$*" >&2; exit 1; }
bad_usage() { printf 'sysbox-bench: %s (see --help)\n' "$*" >&2; exit 2; }

# whole NAME VALUE MIN MAX
whole() {
  [[ "$2" =~ ^[1-9][0-9]{0,3}$ ]] && [ "$2" -ge "$3" ] && [ "$2" -le "$4" ] || bad_usage "$1 is a whole number from $3 to $4"
}

# T: now, in microseconds
tick() {
  if [ -n "${EPOCHREALTIME:-}" ]; then T=${EPOCHREALTIME/[!0-9]/}; else T=$(($(date +%s%N) / 1000)); fi
}

# --- Clean-up ---------------------------------------------------------------------------------------------------------

ID='' TMP='' PIDS=()

# Every container, network and volume with this run's own ID; true when there was none
# shellcheck disable=SC2329  # called by cleanup
remove_mine() {
  local filter="label=$LABEL=$ID" x left=0
  for x in $(timeout 60 docker ps -aq --filter "$filter" </dev/null 2>/dev/null); do
    left=1; timeout 120 docker rm -f -v "$x" </dev/null >/dev/null 2>&1
  done
  for x in $(timeout 60 docker network ls -q --filter "$filter" </dev/null 2>/dev/null); do
    left=1; timeout 60 docker network rm "$x" </dev/null >/dev/null 2>&1
  done
  for x in $(timeout 60 docker volume ls -q --filter "$filter" </dev/null 2>/dev/null); do
    left=1; timeout 60 docker volume rm "$x" </dev/null >/dev/null 2>&1
  done
  [ "$left" = 0 ]
}

# shellcheck disable=SC2329  # called by the trap
cleanup() {
  local code=$? tries empty=0
  trap '' INT TERM HUP
  if [ "${#PIDS[@]}" -gt 0 ]; then kill "${PIDS[@]}" 2>/dev/null; wait "${PIDS[@]}" 2>/dev/null; fi
  if [ -n "$ID" ]; then
    # Stopped half-way, Docker may still be making one: gone is when it is empty twice, a second apart
    [ "$code" = 0 ] && empty=1
    for tries in 1 2 3 4 5 6 7 8; do
      if remove_mine; then empty=$((empty + 1)); else empty=0; fi
      [ "$empty" -ge 2 ] && break
      sleep 1
    done
    if [ "$empty" -lt 2 ]; then
      say "sysbox-bench: could not remove everything after $tries tries. What is left has the label $LABEL=$ID:"
      say "  docker ps -a --filter label=$LABEL=$ID    (also: docker network ls, docker volume ls)"
      [ "$code" = 0 ] && code=1
    fi
  fi
  [[ "$TMP" == */sysbox-bench.* ]] && rm -rf -- "$TMP"
  exit "$code"
}

# --- One container, in the background: every step timed ---------------------------------------------------------------

# keep STEP MICROSECONDS
keep() { printf '%s %s %s %s %s %s\n' "$SHAPE" "$VARIANT" "$RT" "$ROUND" "$1" "$((($2 + 500) / 1000))" >>"$TMP/samples"; }

# give_up TEXT: the reason for the main process, with what the container last said
give_up() {
  {
    printf '%s\n' "$1"
    [ -s "$OUT" ] && tail -n 5 "$OUT" | cut -c1-400
    [[ $RT == sysbox-runc && $1 == "docker start"* ]] && echo "Do sysbox's services run? systemctl status sysbox-mgr sysbox-fs"
    timeout 20 docker inspect -f 'The container: {{.State.Status}}, exit code {{.State.ExitCode}} {{.State.Error}}' "$NAME" </dev/null 2>/dev/null
    timeout 20 docker logs --tail 10 "$NAME" </dev/null 2>&1 | cut -c1-300 | sed 's/^/  | /'
  } >"$TMP/failed.$NAME"
  exit 1
}

# timed STEP TEXT COMMAND...: runs it, keeps its time, adds it to READY; stdin from $INPUT
timed() {
  local step=$1 text=$2 from code; shift 2
  tick; from=$T
  timeout "$TIMEOUT" "$@" <"$INPUT" >"$OUT" 2>&1; code=$?
  tick
  case $code in
    0) ;;
    124) give_up "$text: not done after $TIMEOUT s (--timeout)" ;;
    127) give_up "$text: a command it needs is not in the image $IMAGE" ;;
    *) give_up "$text: failed" ;;
  esac
  keep "$step" "$((T - from))"
  READY=$((READY + T - from))
}

# one SHAPE VARIANT RUNTIME ROUND NUMBER
one() {
  SHAPE=$1 VARIANT=$2 RT=$3 ROUND=$4 NAME=sysbox-bench-$ID-$5 READY=0 INPUT=/dev/null OUT=$TMP/out.$5
  local args command=() target=/home i from
  IMAGE=$VM_IMAGE; [ "$VARIANT" = docker ] && IMAGE=$DOCKER_IMAGE
  args=(--pull never --name "$NAME" --hostname bench --label "$LABEL=$ID" --runtime "$RT"
    --memory "$MEMORY" --memory-swap "$MEMORY" --pids-limit 4096)

  if [ "$VARIANT" = docker ]; then
    args+=(--init); target=/var/lib/docker
  else
    args+=(--tmpfs '/run:mode=755,exec' --tmpfs /run/lock --tmpfs '/tmp:mode=1777,exec')
  fi
  if [ "$RT" = runc ]; then
    # Neither systemd nor dockerd runs in an ordinary container: the same image and options, with a process that waits
    args+=(--entrypoint sleep); command=(3600)
  else
    case $IMAGE in
      # Its own start script makes TLS keys first and opens a TCP port: only the socket is needed here
      docker:*dind* | docker.io/docker:*dind* | docker.io/library/docker:*dind*) args+=(--entrypoint dockerd) ;;
      # What its start script asks for; its tunnel client finds no server and gives up
      */foxglove:*) args+=(-e INSTANCE_NAME_FILE=/etc/hostname -e FRP_TOKEN=none -e BASE_DOMAIN=bench.invalid
        -e FRP_SERVER_ADDR=127.0.0.1 -e FRP_SERVER_PORT=9) ;;
    esac
  fi
  if [ "$SHAPE" = full ]; then
    if [[ $ADD == *,network,* ]]; then
      timed network "making a network" docker network create --label "$LABEL=$ID" "$NAME"
      args+=(--network "$NAME")
    fi
    if [[ $ADD == *,volume,* ]]; then
      timed volume "making a volume" docker volume create --label "$LABEL=$ID" "$NAME"
      args+=(--mount "type=volume,src=$NAME,dst=$target")
    fi
    [[ $ADD == *,limits,* ]] && args+=(--cpus "$CPUS")
    if [[ $ADD == *,mounts,* ]]; then
      for ((i = 1; i <= MOUNTS; i++)); do args+=(--mount "type=bind,src=$TMP/mounts/$i,dst=/mnt/bench/$i,readonly"); done
    fi
  fi

  timed create "docker create ($RT)" docker create "${args[@]}" "$IMAGE" ${command[@]+"${command[@]}"}
  timed start "docker start ($RT)" docker start "$NAME"
  timed exec "a command in the $VARIANT container ($RT)" docker exec "$NAME" true

  if [ "$RT" != runc ]; then
    if [ "$VARIANT" = docker ]; then
      timed dockerd "waiting for the Docker inside" docker exec "$NAME" sh -c \
        'command -v docker >/dev/null || exit 127; until docker version >/dev/null 2>&1; do sleep 0.1; done'
      keep ready "$READY"
      INPUT=$TMP/small.tar
      timed load "loading $SMALL_IMAGE into the Docker inside" docker exec -i "$NAME" docker load
      INPUT=/dev/null
      # As it is called inside: a reference with a digest comes without its name
      i=$(sed -nE 's/^Loaded image( ID)?: //p' "$OUT" | head -n 1)
      [ -n "$i" ] || give_up "loading $SMALL_IMAGE into the Docker inside: it did not say what it loaded"
      timed run "a first container in the Docker inside" docker exec "$NAME" docker run --rm --pull never "$i" true
    else
      # shellcheck disable=SC2016  # for the shell in the container
      timed systemd "waiting for systemd to have started" docker exec "$NAME" sh -c \
        'command -v systemctl >/dev/null || exit 127
         while :; do
           s=$(systemctl is-system-running 2>/dev/null)
           case $s in running | degraded | maintenance) echo "$s"; exit 0 ;; esac
           sleep 0.1
         done'
      keep ready "$READY"
      i=$(tail -n 1 "$OUT")
      printf '%s %s\n' "$SHAPE" "$i" >>"$TMP/states"
      [ "$i" = running ] || timeout 20 docker exec "$NAME" systemctl list-units --failed --plain --no-legend \
        </dev/null 2>/dev/null | awk '{print $1}' >>"$TMP/units"
    fi
  fi

  tick; from=$T
  timeout "$TIMEOUT" docker rm -f -v "$NAME" </dev/null >"$OUT" 2>&1 || give_up "removing the container ($RT)"
  if [ "$SHAPE" = full ]; then
    if [[ $ADD == *,network,* ]]; then
      timeout "$TIMEOUT" docker network rm "$NAME" </dev/null >"$OUT" 2>&1 || give_up "removing the network"
    fi
    if [[ $ADD == *,volume,* ]]; then
      timeout "$TIMEOUT" docker volume rm "$NAME" </dev/null >"$OUT" 2>&1 || give_up "removing the volume"
    fi
  fi
  tick; keep remove "$((T - from))"
}

# --- The host ---------------------------------------------------------------------------------------------------------

# disk DIR: DISK and FREE_MB, the disk DIR is on and its free space
disk() {
  local dir=$1 source type free kind
  # Docker's folder is closed to others: then its parent
  until read -r source type free < <(df -PT -k "$dir" 2>/dev/null | awk 'NR == 2 {print $1, $2, $5}'); do
    [ "$dir" != / ] || die "df says nothing about the disk of $1"
    dir=$(dirname "$dir")
  done
  FREE_MB=$((free / 1024))
  kind=$(lsblk -nsro NAME,TYPE,ROTA "$source" 2>/dev/null | awk '$2 == "disk" {print $1, ($3 == 1 ? "says it is a spinning disk" : "SSD or virtual"); exit}')
  DISK="$source, $type${kind:+, $kind}, $((FREE_MB / 1024)) GB free"
}

# CPU time so far: all, iowait, stolen by the hypervisor
cpu_time() { awk '$1 == "cpu" {t = 0; for (i = 2; i <= 9; i++) t += $i; print t, $6, $9; exit}' /proc/stat; }

read_host() {
  local info i
  # shellcheck disable=SC2016  # Docker's own template
  mapfile -t info < <(timeout 60 docker info --format '{{.OSType}}
{{.KernelVersion}}
{{.NCPU}}
{{.Driver}}
{{range .DriverStatus}}{{index . 0}}={{index . 1}};{{end}}
{{.DockerRootDir}}
{{.ContainersRunning}}
{{.Containers}}
{{.CgroupVersion}}
{{range $k, $v := .Runtimes}}{{$k}} {{end}}' </dev/null 2>/dev/null)
  [ "${#info[@]}" -ge 10 ] || die "docker info gave no answer that could be read"
  [ "${info[0]}" = linux ] && [ "${info[1]}" = "$(uname -r)" ] ||
    die "this Docker is not on this machine (its kernel is ${info[1]}, here it is $(uname -r)): run it on the Docker host itself"
  [[ " ${info[9]} " == *" sysbox-runc "* ]] ||
    die "Docker has no sysbox-runc runtime (it has: ${info[9]%% }). Install sysbox: https://github.com/nestybox/sysbox"

  DOCKER_CPUS=${info[2]} DRIVER=${info[3]} ROOT_DIR=${info[5]} RUNNING=${info[6]} CONTAINERS=${info[7]} CGROUP=${info[8]}
  STORE="Docker's own"
  # With the containerd store the images and the containers' file systems are in containerd's folder
  if [[ ${info[4]} == *io.containerd.snapshotter* ]]; then STORE=containerd; fi
  KERNEL=$(uname -r)
  CPU_MODEL=$(awk -F': *' '/^model name/ {print $2; exit}' /proc/cpuinfo)
  [ -n "$CPU_MODEL" ] || CPU_MODEL=$(lscpu 2>/dev/null | awk -F': *' '/^Model name/ {print $2; exit}')
  VIRT=$(systemd-detect-virt 2>/dev/null); VIRT=${VIRT:-unknown}
  LOAD=$(cut -d' ' -f1-3 /proc/loadavg)
  MEM_MB=$(awk '/^MemTotal:/ {print int($2 / 1024)}' /proc/meminfo)
  MEM_FREE_MB=$(awk '/^MemAvailable:/ {print int($2 / 1024)}' /proc/meminfo)
  IO_WAIT=$(sed -n 's/^some .*avg60=\([0-9.]*\).*/\1/p' /proc/pressure/io 2>/dev/null)
  SYSBOX=$(sysbox-runc --version 2>/dev/null | awk '$1 == "version:" {print $2; exit}'); SYSBOX=${SYSBOX:-unknown}
  disk "$ROOT_DIR"; ROOT_DISK=$DISK
  SPACE_MB=$FREE_MB LAYER_DISK=$DISK
  if [ "$STORE" = containerd ] && [ -d /var/lib/containerd ]; then
    disk /var/lib/containerd; LAYER_DISK=$DISK
    [ "$FREE_MB" -lt "$SPACE_MB" ] && SPACE_MB=$FREE_MB
  fi
  # The docker command and one answer of Docker: part of every step below
  for i in 1 2 3 4 5; do
    local from; tick; from=$T
    timeout 60 docker version </dev/null >/dev/null 2>&1
    tick; echo $((T - from))
  done | sort -n | awk 'NR == 3 {print int($1 / 1000 + 0.5)}' >"$TMP/roundtrip"
  ROUNDTRIP=$(cat "$TMP/roundtrip")
}

host_text() {
  cat <<EOF
The host
  CPU            $DOCKER_CPUS x ${CPU_MODEL:-unknown} ($(uname -m), virtualization: $VIRT)
  Load           $LOAD before the first round${IO_WAIT:+; waiting for the disk $IO_WAIT % of the last minute}
  Memory         $MEM_FREE_MB of $MEM_MB MB available
  Docker's root  $ROOT_DIR: $ROOT_DISK
  Images in      $STORE store, driver $DRIVER: $LAYER_DISK
  Versions       kernel $KERNEL, Docker $DOCKER_VERSION, sysbox $SYSBOX, cgroup v$CGROUP
  Containers     $RUNNING running, $CONTAINERS in all
  Docker answers in $ROUNDTRIP ms (the docker command itself: it is in every step below)
EOF
}

# --- Images -----------------------------------------------------------------------------------------------------------

has_image() { timeout 60 docker image inspect "$1" </dev/null >/dev/null 2>&1; }

get_image() {
  if ! has_image "$1"; then
    say "Pulling $1 ..."
    docker pull -q "$1" </dev/null >/dev/null 2>"$TMP/pull" ||
      die "could not pull $1: $(tail -n 2 "$TMP/pull"). Another image: --images, --docker-image, --vm-image, --small-image"
  fi
  local platform
  platform=$(timeout 60 docker image inspect -f '{{.Os}}/{{.Architecture}}' "$1" </dev/null 2>/dev/null | head -n 1)
  [ "$platform" = "linux/$ARCH" ] || die "$1 is for ${platform:-an unknown platform}, this host needs linux/$ARCH: choose another image"
}

image_id() { timeout 60 docker image inspect -f '{{.Id}}' "$1" </dev/null 2>/dev/null | head -n 1; }

# --- Numbers ----------------------------------------------------------------------------------------------------------

# values SHAPE VARIANT RUNTIME STEP: its times in ms, in the order they were taken
values() { awk -v a="$1" -v b="$2" -v c="$3" -v d="$4" '$1 == a && $2 == b && $3 == c && $5 == d {print $6}' "$TMP/samples"; }

# stats, the same arguments: "median fastest slowest n", nothing when there is none
stats() {
  values "$@" | sort -n | awk '{v[NR] = $1} END {if (NR) print (NR % 2 ? v[(NR + 1) / 2] : int((v[NR / 2] + v[NR / 2 + 1]) / 2 + 0.5)), v[1], v[NR], NR}'
}
median() { stats "$@" | cut -d' ' -f1; }

STEPS=(network volume create start exec dockerd systemd ready load run remove)
step_text() {
  case $1 in
    network) echo "docker network create" ;;
    volume) echo "docker volume create" ;;
    create) echo "docker create" ;;
    start) echo "docker start" ;;
    exec) echo "a command inside answers" ;;
    dockerd) echo "the Docker inside answers" ;;
    systemd) echo "systemd has started" ;;
    ready) echo "= ready, all of the above" ;;
    load) echo "a small image loaded inside" ;;
    run) echo "a first container ran inside" ;;
    remove) echo "removed" ;;
  esac
}

shape_text() { if [ "$1" = bare ]; then echo "bare"; else x=${ADD#,}; echo "with ${x%,}"; fi; }

systemd_text() { awk -v a="$1" '$1 == a {n[$2]++} END {for (s in n) printf "%s%s in %d", (c++ ? ", " : ""), s, n[s]}' "$TMP/states" 2>/dev/null; }

table() {
  local shape variant step s r
  for variant in "${VARIANTS[@]}"; do
    for shape in "${SHAPES[@]}"; do
      printf '\n%s, %s (milliseconds)\n' "$variant" "$(shape_text "$shape")"
      printf '  %-28s %27s %4s   %26s\n' '' 'sysbox-runc' '' 'runc, for comparison'
      printf '  %-28s %9s %8s %8s %4s   %8s %8s %8s\n' '' median fastest slowest n median fastest slowest
      for step in "${STEPS[@]}"; do
        read -r -a s < <(stats "$shape" "$variant" sysbox-runc "$step") || continue
        r=(); read -r -a r < <(stats "$shape" "$variant" runc "$step")
        printf '  %-28s %9s %8s %8s %4s   %8s %8s %8s\n' "$(step_text "$step")" "${s[@]}" "${r[0]:--}" "${r[1]:--}" "${r[2]:--}"
      done
      [ "$variant" = vm ] && printf '  systemd said: %s\n' "$(systemd_text "$shape")"
    done
  done
  [ -s "$TMP/units" ] && printf '\nUnits that failed in the vm: %s\n' "$(sort -u "$TMP/units" | tr '\n' ' ')"
  return 0
}

# NOTES: only what a number here supports
make_notes() {
  local shape variant s r a b busy
  NOTES=()
  for variant in "${VARIANTS[@]}"; do
    for shape in "${SHAPES[@]}"; do
      a=$(median "$shape" "$variant" sysbox-runc start) b=$(median "$shape" "$variant" runc start)
      s=$((a + $(median "$shape" "$variant" sysbox-runc create))) r=$((b + $(median "$shape" "$variant" runc create)))
      if [ "$a" -gt "$b" ]; then
        NOTES+=("$variant, $(shape_text "$shape"): sysbox adds $((a - b)) ms to docker start ($a ms, runc $b ms).")
      fi
      if [ "$r" -gt 2000 ]; then
        NOTES+=("$variant, $(shape_text "$shape"): create and start take $r ms with plain runc too, so Docker or the disk is slow here, not only sysbox.")
      fi
      read -r a b s _ < <(stats "$shape" "$variant" sysbox-runc ready)
      if [ "$s" -gt $((3 * b)) ] && [ $((s - b)) -gt 1000 ]; then
        NOTES+=("$variant, $(shape_text "$shape"): the slowest round took $s ms, the fastest $b ms. Something else on the host gets in the way now and then: more --rounds show how often.")
      fi
    done
    if [ "${#SHAPES[@]}" = 2 ]; then
      a=$(median bare "$variant" sysbox-runc ready) b=$(median full "$variant" sysbox-runc ready)
      if [ $((b - a)) -gt 200 ] && [ $((b * 5)) -gt $((a * 6)) ]; then
        NOTES+=("$variant: what was added costs $((b - a)) ms until it is ready ($b ms instead of $a ms). --add with one of them at a time shows which.")
      fi
    fi
  done
  if [ "$STEAL" -ge 5 ]; then NOTES+=("The hypervisor kept $STEAL % of the CPU time for others during the run: this virtual machine did not get the CPUs it has."); fi
  if [ "$IOWAIT" -ge 20 ]; then NOTES+=("The CPUs waited for the disk $IOWAIT % of the time during the run: the disk is a likely cause."); fi
  busy=${LOAD%% *}; busy=${busy%.*}
  if [ "$busy" -gt "$DOCKER_CPUS" ]; then NOTES+=("The load was $busy on $DOCKER_CPUS CPUs before the first round: the host was busy already."); fi
}

# --- JSON -------------------------------------------------------------------------------------------------------------

str() {
  local x=${1//\\/\\\\}
  printf '"%s"' "$(printf '%s' "${x//\"/\\\"}" | tr -d '\000-\037')"
}

json() {
  local shape variant rt step first=1 comma s i
  printf '{\n  "tool": "sysbox-bench", "format": 1, "unit": "ms", "date": %s,\n' "$(str "$(date -u +%Y-%m-%dT%H:%M:%SZ)")"
  printf '  "options": {"rounds": %d, "parallel": %d, "memory": %s, "added": %s, "cpus": %s, "mounts": %d},\n' \
    "$ROUNDS" "$PARALLEL" "$(str "$MEMORY")" "$(x=${ADD#,}; str "${x%,}")" "$CPUS" "$MOUNTS"
  printf '  "images": {'
  comma=''
  for i in "${VARIANTS[@]}"; do
    s=$VM_IMAGE; [ "$i" = docker ] && s=$DOCKER_IMAGE
    printf '%s"%s": {"name": %s, "id": %s}' "$comma" "$i" "$(str "$s")" "$(str "$(image_id "$s")")"; comma=', '
  done
  printf '},\n  "host": {"cpus": %d, "cpu_model": %s, "arch": %s, "virtualization": %s, "load": %s,\n' \
    "$DOCKER_CPUS" "$(str "$CPU_MODEL")" "$(str "$(uname -m)")" "$(str "$VIRT")" "$(str "$LOAD")"
  printf '    "memory_mb": %d, "memory_available_mb": %d, "docker_root": %s, "docker_root_disk": %s,\n' \
    "$MEM_MB" "$MEM_FREE_MB" "$(str "$ROOT_DIR")" "$(str "$ROOT_DISK")"
  printf '    "image_store": %s, "storage_driver": %s, "image_disk": %s, "kernel": %s, "docker": %s, "sysbox": %s,\n' \
    "$(str "$STORE")" "$(str "$DRIVER")" "$(str "$LAYER_DISK")" "$(str "$KERNEL")" "$(str "$DOCKER_VERSION")" "$(str "$SYSBOX")"
  printf '    "cgroup": %s, "containers_running": %d, "containers": %d, "docker_answers": %d, "steal_percent": %d, "iowait_percent": %d},\n' \
    "$(str "$CGROUP")" "$RUNNING" "$CONTAINERS" "$ROUNDTRIP" "$STEAL" "$IOWAIT"
  printf '  "results": ['
  for variant in "${VARIANTS[@]}"; do for shape in "${SHAPES[@]}"; do for rt in sysbox-runc runc; do
    [ "$first" = 1 ] || printf ','
    first=0
    printf '\n    {"variant": "%s", "shape": "%s", "runtime": "%s", "steps": {' "$variant" "$shape" "$rt"
    comma=''
    for step in "${STEPS[@]}"; do
      read -r -a s < <(stats "$shape" "$variant" "$rt" "$step") || continue
      printf '%s\n      "%s": {"median": %d, "fastest": %d, "slowest": %d, "n": %d, "samples": [%s]}' \
        "$comma" "$step" "${s[@]}" "$(values "$shape" "$variant" "$rt" "$step" | paste -sd, -)"
      comma=','
    done
    printf '}'
    if [ "$variant" = vm ] && [ "$rt" = sysbox-runc ]; then
      printf ', "systemd": {%s}' "$(awk -v a="$shape" '$1 == a {n[$2]++} END {for (s in n) printf "%s\"%s\": %d", (c++ ? ", " : ""), s, n[s]}' "$TMP/states")"
    fi
    printf '}'
  done; done; done
  printf '\n  ],\n  "failed_units": ['
  comma=''
  if [ -s "$TMP/units" ]; then
    while read -r s; do printf '%s%s' "$comma" "$(str "$s")"; comma=', '; done < <(sort -u "$TMP/units")
  fi
  printf '],\n  "notes": ['
  comma=''
  for s in ${NOTES[@]+"${NOTES[@]}"}; do printf '%s\n    %s' "$comma" "$(str "$s")"; comma=','; done
  [ -n "$comma" ] && printf '\n  '
  printf ']\n}\n'
}

# ----------------------------------------------------------------------------------------------------------------------

main() {
  local variant=both images=public bare=true as_json=false dry=false x
  ROUNDS=3 PARALLEL=1 MOUNTS=6 CPUS='' MEMORY=1g TIMEOUT=60 ADD=,
  DOCKER_IMAGE='' VM_IMAGE='' SMALL_IMAGE=busybox:1.37

  while [ $# -gt 0 ]; do
    case $1 in
      --variant | --rounds | --parallel | --add | --mounts | --cpus | --images | --docker-image | --vm-image | --small-image | --memory | --timeout)
        [ $# -ge 2 ] && [[ -n $2 && $2 != -* ]] || bad_usage "$1 needs a value" ;;
    esac
    case $1 in
      --variant) variant=$2; shift ;;
      --rounds) ROUNDS=$2; shift ;;
      --parallel) PARALLEL=$2; shift ;;
      --add) ADD+=$2,; shift ;;
      --full) ADD+=network,volume,limits,mounts, ;;
      --mounts) MOUNTS=$2; ADD+=mounts,; shift ;;
      --cpus) CPUS=$2; ADD+=limits,; shift ;;
      --no-bare) bare=false ;;
      --images) images=$2; shift ;;
      --docker-image) DOCKER_IMAGE=$2; shift ;;
      --vm-image) VM_IMAGE=$2; shift ;;
      --small-image) SMALL_IMAGE=$2; shift ;;
      --memory) MEMORY=$2; shift ;;
      --timeout) TIMEOUT=$2; shift ;;
      --json) as_json=true ;;
      --dry-run) dry=true ;;
      -h | --help) usage; exit 0 ;;
      *) bad_usage "unknown option $1" ;;
    esac
    shift
  done
  whole --rounds "$ROUNDS" 1 "$MAX_ROUNDS"
  whole --parallel "$PARALLEL" 1 "$MAX_PARALLEL"
  whole --mounts "$MOUNTS" 1 50
  whole --timeout "$TIMEOUT" 5 600
  case $variant in
    both) VARIANTS=(docker vm) ;;
    docker | vm) VARIANTS=("$variant") ;;
    *) bad_usage "--variant is docker, vm or both" ;;
  esac
  [[ $MEMORY =~ ^([1-9][0-9]{0,5})([mg])$ ]] || bad_usage "--memory is a number with m or g, as 512m or 4g"
  local memory_mb=${BASH_REMATCH[1]}; [ "${BASH_REMATCH[2]}" = g ] && memory_mb=$((memory_mb * 1024))
  [ "$memory_mb" -ge 256 ] || bad_usage "--memory is at least 256m"
  # In a fixed order, each once
  local asked=$ADD; ADD=,
  for x in network volume limits mounts; do
    [[ $asked == *,$x,* ]] && { ADD+=$x,; asked=${asked//,$x,/,,}; asked=${asked//,$x,/,,}; }
  done
  [[ $asked =~ ^,+$ ]] || bad_usage "--add takes network, volume, limits and mounts, by commas"
  SHAPES=(bare)
  if [ "$ADD" != , ]; then SHAPES=(bare full); $bare || SHAPES=(full); else $bare || bad_usage "--no-bare needs --full or --add"; fi

  # The host, before anything is made
  [ "${BASH_VERSINFO[0]}${BASH_VERSINFO[1]}" -ge 43 ] || die "bash 4.3 or newer is needed (this is $BASH_VERSION)"
  [ "$(uname -s)" = Linux ] || die "sysbox runs on Linux only (this is $(uname -s))"
  case $(uname -m) in
    x86_64) ARCH=amd64 ;;
    aarch64 | arm64) ARCH=arm64 ;;
    *) die "sysbox has no build for this processor ($(uname -m)): x86_64 or aarch64 is needed" ;;
  esac
  case $images in
    public)
      DOCKER_IMAGE=${DOCKER_IMAGE:-$PUBLIC_DOCKER}
      [ "$ARCH" = arm64 ] && VM_IMAGE=${VM_IMAGE:-$PUBLIC_VM_ARM}
      VM_IMAGE=${VM_IMAGE:-$PUBLIC_VM} ;;
    foxglove) DOCKER_IMAGE=${DOCKER_IMAGE:-$FOXGLOVE_DOCKER} VM_IMAGE=${VM_IMAGE:-$FOXGLOVE_VM} ;;
    *) bad_usage "--images is public or foxglove" ;;
  esac
  for x in docker awk sed sort df timeout paste mktemp od; do command -v "$x" >/dev/null || die "the command $x is needed"; done
  if ! DOCKER_VERSION=$(timeout 60 docker version -f '{{.Server.Version}}' </dev/null 2>&1); then
    case $DOCKER_VERSION in
      *"permission denied"*) die "you may not use Docker here: run it with sudo, or as a user in the docker group" ;;
      *) die "Docker does not answer: ${DOCKER_VERSION##*$'\n'}" ;;
    esac
  fi
  DOCKER_VERSION=${DOCKER_VERSION##*$'\n'}  # after a warning

  trap cleanup EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  TMP=$(mktemp -d "${TMPDIR:-/tmp}/sysbox-bench.XXXXXXXX") || die "could not make a folder in ${TMPDIR:-/tmp}"
  # Root in a sysbox container is another user on the host: it must get to the bind mounts
  chmod 755 "$TMP"
  : >"$TMP/samples"
  read_host

  [ -n "$CPUS" ] || CPUS=$((DOCKER_CPUS < 2 ? DOCKER_CPUS : 2))
  [[ $CPUS =~ ^[1-9][0-9]{0,2}$ ]] && [ "$CPUS" -le "$DOCKER_CPUS" ] || bad_usage "--cpus is a whole number up to this host's $DOCKER_CPUS"
  [ $((2 * PARALLEL * memory_mb)) -le "$MEM_FREE_MB" ] ||
    die "$PARALLEL x $MEMORY of memory is more than half of what is available ($MEM_FREE_MB MB): a smaller --memory or --parallel"
  [ "$SPACE_MB" -ge 3072 ] || die "only $SPACE_MB MB free on the disk Docker uses: at least 3 GB is needed"

  # What it will do
  local need=("$DOCKER_IMAGE" "$SMALL_IMAGE") pulls='' seconds=0
  [ "$variant" = both ] && need+=("$VM_IMAGE")
  [ "$variant" = vm ] && need=("$VM_IMAGE")
  for x in "${need[@]}"; do has_image "$x" || pulls+=" $x"; done
  [ "$variant" != vm ] && seconds=$((seconds + 11))
  [ "$variant" != docker ] && seconds=$((seconds + 7))
  seconds=$((seconds * ROUNDS * ${#SHAPES[@]}))
  {
    host_text
    echo
    echo "What it will do"
    for x in "${SHAPES[@]}"; do for y in "${VARIANTS[@]}"; do
      echo "  $ROUNDS x $PARALLEL $y containers, $(shape_text "$x"), with sysbox-runc and as many with runc"
    done; done
    echo "  $PARALLEL at a time, each with at most $MEMORY of memory, and each removed before the next"
    echo "  Images: ${need[*]}"
    echo "  To pull first:${pulls:- nothing} (images stay afterwards)"
    echo "  About $(((seconds + 59) / 60)) min on an ordinary server, the pulls apart. Ctrl-C stops it and removes what it made."
    echo
  } >&2
  x=$(timeout 60 docker ps -aq --filter "label=$LABEL" </dev/null 2>/dev/null | wc -l)
  [ "$x" -gt 0 ] && say "There are $x containers of another run (running now, or killed): docker ps -a --filter label=$LABEL" && say ""
  $dry && exit 0

  for x in "${need[@]}"; do get_image "$x"; done
  if [ "$variant" != vm ]; then
    timeout 120 docker save -o "$TMP/small.tar" "$SMALL_IMAGE" </dev/null 2>"$TMP/pull" || die "could not save $SMALL_IMAGE to a file: $(tail -n 2 "$TMP/pull")"
  fi
  if [[ $ADD == *,mounts,* ]]; then
    mkdir "$TMP/mounts"
    for ((x = 1; x <= MOUNTS; x++)); do mkdir "$TMP/mounts/$x"; done
  fi

  ID=$(od -An -N6 -tx1 /dev/urandom | tr -d ' \n')
  [ "${#ID}" = 12 ] || { ID=''; die "no random name from /dev/urandom"; }
  local round shape rt i number=0 failed cpu0 cpu1
  read -r -a cpu0 < <(cpu_time)
  for ((round = 1; round <= ROUNDS; round++)); do
    for variant in "${VARIANTS[@]}"; do for shape in "${SHAPES[@]}"; do
      for rt in sysbox-runc runc; do
        PIDS=()
        for ((i = 0; i < PARALLEL; i++)); do
          number=$((number + 1))
          one "$shape" "$variant" "$rt" "$round" "$number" &
          PIDS+=($!)
        done
        failed=false
        for i in "${PIDS[@]}"; do wait "$i" || failed=true; done
        PIDS=()
        if $failed; then
          cat "$TMP"/failed.* >&2 2>/dev/null
          die "stopped in round $round ($variant, $(shape_text "$shape"), $rt)"
        fi
      done
      say "Round $round of $ROUNDS: $variant, $(shape_text "$shape"): ready in $(values "$shape" "$variant" sysbox-runc ready | tail -n "$PARALLEL" | paste -sd' ' -) ms"
    done; done
  done
  read -r -a cpu1 < <(cpu_time)
  i=$((cpu1[0] - cpu0[0])); [ "$i" -gt 0 ] || i=1
  IOWAIT=$((100 * (cpu1[1] - cpu0[1]) / i)) STEAL=$((100 * (cpu1[2] - cpu0[2]) / i))
  [ "$IOWAIT" -ge 0 ] || IOWAIT=0

  make_notes
  if $as_json; then
    json
  else
    table
    if [ "${#NOTES[@]}" -gt 0 ]; then
      printf '\nWhat to make of it\n'
      printf '  - %s\n' "${NOTES[@]}"
    fi
  fi
  exit 0
}

# The last line, so that a file that was cut off in the download does nothing
main "$@"
