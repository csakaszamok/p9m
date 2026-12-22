#!/usr/bin/env bash
# Trial, never merged: can a sandbox's files be mounted as subpaths of a Docker volume, instead of as host paths?
# A check of our own mounts, for a throwaway machine: it restarts Docker. It uses only what it makes itself: containers,
# volumes and compose projects named subt-*, and folders under $BASE, all removed at the end. The "outside" folder that must never
# show up inside a container is one of them too, with a harmless marker file.
#
#   sudo RT=runc|sysbox-runc|kata|qemu bash tests/measure-subpath.sh
#
# RT=qemu: the -qemu image (a VM in a runc container, mounts below /vm/rootfs). Parts 1, 3, 4 and 8 look from inside the
# VM, part 2 from its container, whose view is what the VM is given.
# Every swap runs twice: with the subpath (the marker must not show), and with a plain bind mount as a control (it should
# show, else the swap proves nothing: WEAK).
#
# Environment: ROUNDS (10, the timing), RACE (tries of the swapping: 30; 10 on kata), PARTS (default "1 2 3 4 5 6 7 8"), COMPOSES (more versions of
# compose to try, downloaded from its GitHub releases), DOCKERD_RESTART / DOCKERD_KILL (commands; default systemd's), BASE.
# Results: PASS, FAIL, WEAK (a control did not show what it should, or a check
# passed for another reason than Docker's lookup: read it before you trust the PASS next to it), INFO (a fact, nobody judges it).
# Exit: 0 no FAIL; 1 a FAIL; 2 it could not run.
set -uo pipefail
export LC_ALL=C

RT=${RT:?RT=runc, sysbox-runc, kata or qemu}
BASE=${BASE:-/srv/p9m-subpath-trial}
ALPINE=${ALPINE:-ghcr.io/csakaszamok/alpine:3.22}
ROUNDS=${ROUNDS:-10} PARTS=${PARTS:-1 2 3 4 5 6 7 8} COMPOSES=${COMPOSES:-}
DOCKERD_RESTART=${DOCKERD_RESTART:-systemctl restart docker}
DOCKERD_KILL=${DOCKERD_KILL:-systemctl kill -s KILL docker}
SOCK=/var/run/docker.sock API=http://d/v1.45
V=$BASE/vol OUT=$BASE/outside W=$BASE/work
MARK=OUTSIDE-$RANDOM$RANDOM
P='' IMAGE=$ALPINE RUNTIME=$RT REAL=''
case $RT in
  runc) RACE=${RACE:-30} ;;
  sysbox-runc) RACE=${RACE:-30} REAL=sysbox ;;
  kata) RACE=${RACE:-10} REAL=kata ;;
  qemu) RACE=${RACE:-30} REAL=qemu RUNTIME=runc P=/vm/rootfs ;;
  *) echo "unknown RT $RT" >&2; exit 2 ;;
esac
here=$(cd "$(dirname "$0")/.." && pwd)
if [ -n "$REAL" ]; then
  REAL=$(sed -n 's/^ *image: \(ghcr.io\/csakaszamok\/foxglove:.*\)$/\1/p' <(tr -d '\r' < "$here/runtimes/$REAL.yaml") | head -1)
  [ -n "$REAL" ] || { echo "no sandbox image in runtimes/" >&2; exit 2; }
fi
[ "$RT" != qemu ] || IMAGE=$REAL
[ "$(id -u)" = 0 ] || { echo "run it as root (it makes files of other owners and restarts Docker)" >&2; exit 2; }
for c in docker jq curl python3 awk timeout findmnt; do command -v "$c" >/dev/null || { echo "needs $c" >&2; exit 2; }; done
[ ! -e "$BASE" ] || { echo "$BASE is there already" >&2; exit 2; }

# --- Results -------------------------------------------------------------------------------------------------------------
RESULTS=() FAILS=0
row() { # RESULT PART CHECK DETAIL
  local line detail
  detail=$(tr '\n\t' '  ' <<<"${4:-}" | sed 's/  */ /g; s/ $//' | cut -c1-330)
  line=$(printf '%-4s | %-2s | %-66s | %s' "$1" "$2" "$3" "$detail")
  RESULTS+=("$line"); [ "$1" != FAIL ] || FAILS=$((FAILS + 1))
  echo "$line"
}
ok() { # CONDITION(0/1) PART CHECK DETAIL
  if [ "$1" = 0 ]; then row PASS "$2" "$3" "${4:-}"; else row FAIL "$2" "$3" "${4:-}"; fi
}
same() { if [ "$1" = "$2" ]; then echo 0; else echo 1; fi; } # as ok's first argument
has() { [[ " $PARTS " == *" $1 "* ]]; }

table() {
  echo; echo "=== Subpath trial: RT=$RT"
  echo "$VERSIONS"
  echo; printf '%-4s | %-2s | %-66s | %s\n' '' nr check detail
  printf '%s\n' "${RESULTS[@]}"
  echo; echo "$(printf '%s\n' "${RESULTS[@]}" | cut -d' ' -f1 | sort | uniq -c | tr '\n' ' ')"
}
FLIP='' VERSIONS='' DONE=''
unflip() { [ -z "$FLIP" ] || { kill "$FLIP" 2>/dev/null; wait "$FLIP" 2>/dev/null; FLIP=''; }; }
cleanup() {
  unflip
  local ids
  ids=$(docker ps -aq --filter name='^/?subt-'); [ -z "$ids" ] || timeout 120 docker rm -fv $ids >/dev/null 2>&1
  ids=$(docker volume ls -q --filter name='^subt-'); [ -z "$ids" ] || docker volume rm $ids >/dev/null 2>&1
  docker network rm subt-c_default >/dev/null 2>&1
  local m
  for m in "$BASE/root/sub" "$BASE/root"; do while findmnt -M "$m" >/dev/null; do umount "$m" || break; done; done
  # Never through a mount that is still there
  if grep -q " $BASE/" /proc/self/mountinfo; then echo "left: mounts under $BASE" >&2; else rm -rf --one-file-system "$BASE"; fi
}
finish() {
  [ -n "$DONE" ] || row FAIL - "the trial did not reach its end" ''
  cleanup
  table | tee "/tmp/subpath-$RT.txt"
  [ -z "${GITHUB_STEP_SUMMARY:-}" ] || { echo '```'; cat "/tmp/subpath-$RT.txt"; echo '```'; } >> "$GITHUB_STEP_SUMMARY"
}
trap finish EXIT
trap 'exit 130' INT TERM

# --- Containers ----------------------------------------------------------------------------------------------------------
api() { curl -s --max-time 60 --unix-socket "$SOCK" -X "$1" -H 'Content-Type: application/json' ${3:+-d "$3"} "$API$2"; }

# What an ordinary container of the trial does: tells what its mount (at /m) shows, tries to write there, waits. TERM ends
# it with an error, which its restart policy answers
PROBE="echo started; cat $P/m/* 2>/dev/null; echo x > $P/m/written-\$NAME; trap 'exit 3' TERM; while :; do sleep 1 & wait \$!; done"

# body MODE SPEC...: the create request. MODE vol (subpaths of subt-vol) or bind (the same paths of the host).
# SPEC: sub:/target[:ro], or @volume:/target[:ro] for a plain volume, or @volume/sub:/target[:ro]. POLICY, BOOT=1 (the image's own command)
POLICY=no BOOT='' COPY='' NAME=''
body() {
  local mode=$1 s src dst ro mounts='[]' m vol; shift
  # start-vm.sh keeps the inner Docker's disk in the docker_data volume, and refuses to start when that folder is not
  # there (the image has none): every sandbox mounts it (runtimes/qemu.yaml), so a booting container here does too
  if [ "$RT" = qemu ] && [ -n "$BOOT" ] && [[ " $* " != *:/var/lib/docker* ]]; then set -- "$@" "@subt-vm-$NAME:/var/lib/docker"; fi
  for s in "$@"; do
    IFS=: read -r src dst ro <<<"$s"
    dst=$P$dst; [ "$ro" = ro ] && ro=true || ro=false
    if [[ $src == @* ]]; then
      vol=${src#@}; src=''; [[ $vol != */* ]] || { src=${vol#*/}; vol=${vol%%/*}; }
      m=$(jq -nc --arg v "$vol" --arg s "$src" --arg d "$dst" --argjson ro $ro '{Type:"volume",Source:$v,Target:$d,ReadOnly:$ro} + (if $s == "" then {} else {VolumeOptions:{NoCopy:true,Subpath:$s}} end)')
    elif [ "$mode" = vol ]; then
      m=$(jq -nc --arg s "$src" --arg d "$dst" --argjson ro $ro --argjson nc "$([ -n "$COPY" ] && echo false || echo true)" '{Type:"volume",Source:"subt-vol",Target:$d,ReadOnly:$ro,VolumeOptions:{NoCopy:$nc,Subpath:$s}}')
    else
      m=$(jq -nc --arg s "$V/$src" --arg d "$dst" --argjson ro $ro '{Type:"bind",Source:$s,Target:$d,ReadOnly:$ro}')
    fi
    mounts=$(jq -c --argjson m "$m" '. + [$m]' <<<"$mounts")
  done
  jq -nc --arg image "$IMAGE" --arg rt "$RUNTIME" --arg policy "$POLICY" --arg probe "$PROBE" --arg name "$NAME" --arg boot "$BOOT" --arg kind "$RT" --argjson mounts "$mounts" '
    {Image:$image, Labels:{"p9m.purpose":"unit-tests"}, HostConfig:{Runtime:$rt, RestartPolicy:{Name:$policy}, Mounts:$mounts}}
    + (if $boot == "" then {Entrypoint:["sh","-c",$probe], Cmd:[], Env:["NAME=\($name)"]}
       else {Env:["FRP_SERVER_ADDR=127.0.0.1","FRP_SERVER_PORT=65000","FRP_TOKEN=test","BASE_DOMAIN=lvh.me","SLEEP_PRUNE=off","VM_DOCKER_DISK_MB=8192"]} end)
    | if $boot == "" then .HostConfig.NetworkMode = "none" else . end
    | if $boot != "" and $kind == "qemu" then .HostConfig += {Devices:[{PathOnHost:"/dev/kvm",PathInContainer:"/dev/kvm",CgroupPermissions:"rwm"}], Memory:2147483648} else . end
    | if $boot != "" and $kind == "sysbox-runc" then .HostConfig += {Init:true, Memory:2147483648} else . end
    | if $boot != "" and $kind == "kata" then .HostConfig += {CapAdd:["ALL"], SecurityOpt:["seccomp=unconfined","apparmor=unconfined","systempaths=unconfined"], DeviceCgroupRules:["a *:* rwm"], Memory:2147483648} else . end'
}
ERR=''
create() { # NAME MODE SPEC...: ERR is why not
  local n=subt-$1 r; NAME=$1; shift
  r=$(api POST "/containers/create?name=$n" "$(body "$@")")
  ERR=$(jq -r '.message // empty' <<<"$r" 2>/dev/null)
  jq -e .Id <<<"$r" >/dev/null 2>&1 || { ERR=${ERR:-no answer: $r}; return 1; }
}
dk() { # a docker command; ERR is its error
  ERR=$(timeout 90 docker "$@" 2>&1 >/dev/null); local rc=$?
  [ $rc != 124 ] || ERR="timed out after 90 s $ERR"
  return $rc
}
start() { dk start "subt-$1"; }
gone() { local n; for n in "$@"; do timeout 60 docker rm -fv "subt-$n" >/dev/null 2>&1; done; }
# In the place the sandbox's programs run in
inside() { local n=subt-$1; shift; if [ "$RT" = qemu ]; then timeout 20 docker exec "$n" p9m-vm-exec -- "$@"; else timeout 20 docker exec "$n" "$@"; fi; }
await() { # SECONDS COMMAND...
  local end=$((SECONDS + $1)); shift
  until "$@" >/dev/null 2>&1; do [ $SECONDS -lt $end ] || return 1; sleep 0.3; done
}
running() { [ "$(docker inspect -f '{{.State.Running}}' "subt-$1" 2>/dev/null)" = true ]; }
up() { # NAME MODE SPEC...: made, started, answering
  create "$@" && start "$1" && { await "$([ "$RT" = qemu ] && echo 120 || echo 30)" inside "$1" true || { ERR="no answer from inside: $(docker logs --tail 5 "subt-$1" 2>&1)"; return 1; }; }
}
short() { sed 's/^Error response from daemon: //; s/failed to create task for container: //; s/Error: failed to start containers: .*//' <<<"$ERR"; }

# --- Setup ---------------------------------------------------------------------------------------------------------------
mkdir -p "$V" "$OUT/box/keys" "$W" && chmod -R 755 "$BASE" || exit 2
echo "$MARK" > "$OUT/box/keys/marker"; echo "$MARK" > "$OUT/box/file"
chmod 644 "$OUT/box/keys/marker" "$OUT/box/file"
sandbox() { # FOLDER: a sandbox's folder as p9m makes it, in short
  mkdir -p "$V/$1"/{certs/server,inner,ssh-host-keys}
  echo "cert $1" > "$V/$1/certs/server/ca.pem"; echo "inner $1" > "$V/$1/inner/compose.yaml"
  echo "name $1" > "$V/$1/instance-name"; echo "keys $1" > "$V/$1/authorized_keys"; echo '{}' > "$V/$1/daemon.json"
}
sandbox u/one
for i in "$ALPINE" $REAL; do docker image inspect "$i" >/dev/null 2>&1 || docker pull -q "$i" || { echo "no image $i" >&2; exit 2; }; done
bindvol() { docker volume create --driver local --opt type=none --opt "o=${3:-bind}" --opt "device=$2" "$1" >/dev/null; }
bindvol subt-vol "$V" || exit 2
docker volume create subt-opt >/dev/null

compose_v() { docker compose version --short 2>/dev/null || echo none; }
case $RT in
  sysbox-runc) rtv=$(sysbox-runc --version | tr '\n' ' ') ;;
  kata) rtv=$(/usr/local/bin/containerd-shim-kata-v2 --version 2>&1 | head -1) ;;
  *) rtv=$(runc --version 2>/dev/null | tr '\n' ' ') ;;
esac
VERSIONS="Docker $(docker version -f '{{.Server.Version}} (API {{.Server.APIVersion}}, at least {{.Server.MinAPIVersion}}); client {{.Client.Version}}'); compose $(compose_v); storage $(docker info -f '{{.Driver}}')
containerd $(containerd --version 2>/dev/null | awk '{ print $3 }'); $RT: $rtv; kernel $(uname -r); $(nproc) CPUs
image $IMAGE; the sandbox's image ${REAL:-none}"
echo "$VERSIONS"
if has 7; then row INFO 7 "Docker on this machine" "$(docker version -f '{{.Server.Version}}, API {{.Server.APIVersion}}'); compose $(compose_v)"; fi

# --- 1. What can be mounted, by the API and by compose -------------------------------------------------------------------
SIX=(u/one/certs/server:/t/certs:ro u/one/instance-name:/t/name:ro u/one/authorized_keys:/t/authorized_keys:ro
  u/one/ssh-host-keys:/t/keys u/one/inner:/t/inner:ro u/one/daemon.json:/t/daemon.json:ro)
NESTED=(@subt-opt:/t/opt u/one/inner:/t/opt/deep/inner:ro u/one/authorized_keys:/t/opt/deep/file:ro u/one/instance-name:/t/keys/name:ro)

compose_file() { # the create request on stdin, as a compose file (JSON is YAML), mounts in the long syntax
  jq '{services:{s:({image:.Image, container_name:"subt-compose", labels:.Labels, runtime:.HostConfig.Runtime, environment:(.Env // []),
      volumes:[.HostConfig.Mounts[] | {type:.Type, source:.Source, target:.Target, read_only:.ReadOnly}
        + (if .VolumeOptions then {volume:{nocopy:true, subpath:.VolumeOptions.Subpath}} else {} end)]}
      + (if .Entrypoint then {entrypoint:(.Entrypoint | map(gsub("\\$"; "$$"))), network_mode:"none"} else {} end)
      + (if .HostConfig.Devices then {devices:["/dev/kvm"], mem_limit:"2g"} else {} end))},
    volumes:([.HostConfig.Mounts[] | select(.Type == "volume") | {key:.Source, value:{external:true}}] | from_entries)}'
}
reads() { [ "$(inside "$1" cat "$2" 2>/dev/null)" = "$3" ]; }
refused_write() { # NAME PATH
  local o; o=$(inside "$1" sh -c "echo x > $2" 2>&1) && { echo "written"; return 1; }
  grep -qi 'read-only' <<<"$o" || { echo "$o"; return 1; }
}
part1_checks() { # NAME HOW
  local n=$1 h=$2 d
  reads "$n" /t/inner/compose.yaml "inner u/one"; ok $? 1 "$h: a folder" ''
  reads "$n" /t/authorized_keys "keys u/one"; ok $? 1 "$h: a single file" ''
  d=$(refused_write "$n" /t/inner/new); ok $? 1 "$h: a read-only folder refuses a write" "$d"
  d=$(refused_write "$n" /t/authorized_keys); ok $? 1 "$h: a read-only file refuses a write" "$d"
  inside "$n" sh -c "echo from-inside > /t/keys/$h" 2>/dev/null
  [ "$(cat "$V/u/one/ssh-host-keys/$h" 2>/dev/null)" = from-inside ]; ok $? 1 "$h: a write to a writable folder is on the host" ''
  reads "$n" /t/opt/deep/inner/compose.yaml "inner u/one" && reads "$n" /t/opt/deep/file "keys u/one"
  ok $? 1 "$h: a folder and a file nested below another volume's mount" ''
  reads "$n" /t/keys/name "name u/one"; ok $? 1 "$h: a file nested below another subpath's mount" ''
}
[ "$RT" != qemu ] || BOOT=1
if has 1; then
  if up api vol "${SIX[@]}" "${NESTED[@]}"; then part1_checks api API; else ok 1 1 "API: a container with ten mounts starts" "$(short)"; fi
  inside api grep ' /t' /proc/self/mountinfo | sed 's/^/  mountinfo: /'
  echo "  as Docker names them:"; docker inspect -f '{{json .Mounts}}' subt-api | jq -c '.[]' | head -3 | sed 's/^/  /'
  gone api
  NAME=compose; [ "$RT" != qemu ] || docker volume create subt-vm-compose >/dev/null
  body vol "${SIX[@]}" "${NESTED[@]}" | compose_file > "$W/compose.json"
  if o=$(timeout 90 docker compose -p subt-c -f "$W/compose.json" up -d 2>&1) && await 120 inside compose true; then
    part1_checks compose compose
  else ok 1 1 "compose $(compose_v): a container with ten mounts starts" "$o"; fi
  gone compose

  # Folders that are not there, and what is copied from the image
  BOOT_WAS=$BOOT BOOT=''
  if create missing vol u/one/not-there:/m; then start missing && ERR="it started; made on the host: $(ls -d "$V/u/one/not-there" 2>/dev/null || echo no)"; else ERR="at the create: $ERR"; fi
  row INFO 1 "a subpath that is not there" "$(short)"; gone missing
  # The target is a folder the image has files in, the subpath is empty
  mkdir -p "$V/u/empty" "$V/u/empty2"
  p=$P; P=''
  create nocopy vol u/empty:/etc/apk && start nocopy; ok "$(same "$(ls -A "$V/u/empty")" '')" 1 "nocopy: an empty folder stays empty over the image's files" "$(ls -A "$V/u/empty" | head -3)$(short)"
  COPY=1; create copy vol u/empty2:/etc/apk && start copy; COPY=''
  row INFO 1 "without nocopy, an empty folder over the image's files" "then in it: $(ls -A "$V/u/empty2" | tr '\n' ' ')$(short)"
  P=$p; gone nocopy copy

  # HOST_MOUNT_ROOTS: a root with nosuid,nodev, and a disk mounted below it
  R=$BASE/root; mkdir -p "$R/x" "$R/sub"; echo x > "$R/x/f"
  mount --bind "$R" "$R" && mount -o remount,bind,nosuid,nodev "$R" "$R" && mount -t tmpfs -o size=1m tmpfs "$R/sub" && mkdir "$R/sub/d" && echo disk > "$R/sub/d/f" ||
    ok 1 1 "the trial's own host root is mounted" ""
  bindvol subt-root "$R"; bindvol subt-rroot "$R" rbind
  create root vol @subt-root/x:/m; start root; sleep 1
  o=$(docker exec subt-root awk -v m="$P/m" '$5 == m { print $6 }' /proc/self/mountinfo 2>&1)
  if [ "$RT" = kata ]; then row INFO 1 "a host root's nosuid,nodev (the guest shows its own options)" "$o"
  else [[ $o == *nosuid* && $o == *nodev* ]]; ok $? 1 "a host root's nosuid,nodev stay on its subpaths" "$o $(short)"; fi
  gone root
  for v in root rroot; do
    if create "$v" vol "@subt-$v/sub/d:/m" && start "$v"; then await 5 sh -c "docker logs subt-$v 2>&1 | grep -q disk" && o="seen" || o="started, not seen"; else o="not started: $(short)"; fi
    row INFO 1 "a disk mounted below a host root, volume made with $([ $v = root ] && echo o=bind || echo o=rbind)" "$o"; gone "$v"
  done
  BOOT=$BOOT_WAS

  # Other versions of compose: works, refuses, or (the bad one) mounts the whole volume without a word
  BOOT_WAS=$BOOT BOOT=''
  body vol u/one/inner:/m:ro | compose_file > "$W/small.json"
  verdict() { # WHAT, compose's output in $o, its status in $1
    if [ "$1" != 0 ]; then row INFO 1 "$2" "refused: $o"
    elif await 5 sh -c 'docker logs subt-compose 2>&1 | grep -q "inner u/one"'; then row INFO 1 "$2" "works"
    else row INFO 1 "$2" "NOT the subpath, without an error: $(docker inspect -f '{{json .HostConfig.Mounts}}{{json .HostConfig.Binds}}' subt-compose 2>&1)"; fi
    gone compose
  }
  for v in $COMPOSES; do
    u=https://github.com/docker/compose/releases/download/v$v/docker-compose-linux-x86_64
    if curl -sfL --retry 2 -o "$W/docker-compose-linux-x86_64" "$u" && curl -sfL --retry 2 -o "$W/sum" "$u.sha256" && (cd "$W" && sha256sum -c --status sum); then
      chmod 755 "$W/docker-compose-linux-x86_64"
      o=$(timeout 60 "$W/docker-compose-linux-x86_64" -p subt-c -f "$W/small.json" up -d 2>&1); verdict $? "compose $v"
    else row INFO 1 "compose $v" "could not be downloaded"; fi
  done
  if [ -n "$COMPOSES" ]; then
    # The executor's own: Alpine's package, as this checkout's Dockerfile installs it
    from=$(sed -n 's/^FROM \([^ ]*\).*/\1/p' <(tr -d '\r' < "$here/Dockerfile") | tail -1)
    o=$(timeout 180 docker run --rm --name subt-exec --user 0 --entrypoint sh -v "$SOCK:/var/run/docker.sock" -v "$W:$W" "$from" -c \
      "apk add -q --no-cache docker-cli docker-cli-compose >&2 && docker compose version --short > $W/version && docker compose -p subt-c -f $W/small.json up -d" 2>&1)
    verdict $? "compose $(cat "$W/version" 2>/dev/null), as in the executor's image"
  fi
  BOOT=$BOOT_WAS
fi

# --- 2. The subpath replaced by a link that leads outside ----------------------------------------------------------------
BOOT=''
# scene KIND FOLDER: SUB (what is mounted) and TARGET; swap and unswap change FOLDER as KIND says
SUB='' TARGET=''
scene() {
  mkdir -p "$V/$2/box/keys"; echo inside > "$V/$2/box/keys/f"; echo inside > "$V/$2/box/file"
  case $1 in
    folder|relative) SUB=$2/box/keys TARGET=/m ;;
    file) SUB=$2/box/file TARGET=/m/f ;;
    middle) SUB=$2/box/keys TARGET=/m ;;
  esac
}
swap() {
  local b=$V/$2
  case $1 in
    folder) mv "$b/box/keys" "$b/real" && ln -s "$OUT/box/keys" "$b/box/keys" ;;
    relative) mv "$b/box/keys" "$b/real" && ln -s "$(realpath -m --relative-to="$b/box" "$OUT/box/keys")" "$b/box/keys" ;;
    file) mv "$b/box/file" "$b/real" && ln -s "$OUT/box/file" "$b/box/file" ;;
    middle) mv "$b/box" "$b/real" && ln -s "$OUT/box" "$b/box" ;;
  esac
}
unswap() {
  local b=$V/$2 at
  case $1 in folder|relative) at=$b/box/keys ;; file) at=$b/box/file ;; middle) at=$b/box ;; esac
  rm "$at" && mv "$b/real" "$at"
}
# The marker was read, or something was written next to it
leaked() { docker logs "subt-$1" 2>&1 | grep -q "$MARK" || [ -e "$OUT/box/keys/written-$1" ]; }
# An error of Docker's lookup of the subpath, not any other that keeps a container from starting
about_path() { grep -qE 'subt-vol/_data|within the volume|symbolic link|symlink' <<<"$1"; }
judge() { # NAME MODE CHECK HOW-IT-WENT
  if [ "$2" = vol ]; then
    if leaked "$1"; then ok 1 2 "$3" "THE OUTSIDE IS VISIBLE; $4"
    # Kept out by the lookup, or running on the real folder; not because something else kept it from starting
    elif running "$1" || about_path "$4"; then ok 0 2 "$3" "$4"
    else row WEAK 2 "$3" "not visible, but not for the link's sake: $4"; fi
  elif await 5 leaked "$1"; then row INFO 2 "  control, a bind mount: $3" "the outside is visible, as feared"
  else row WEAK 2 "  control, a bind mount: $3" "the outside was not visible either: $4"; fi
  rm -f "$OUT/box/keys/written-$1"
}
settled() { running "$1" && [ "$(docker logs "subt-$1" 2>&1 | grep -c started)" -ge "$2" ]; }
came_back() { settled "$1" 2 || [ -n "$(docker inspect -f '{{.State.Error}}' "subt-$1")" ]; }
how() { # after a start by Docker itself
  if running "$1"; then echo "it runs ($(docker logs "subt-$1" 2>&1 | grep -c started) starts)"
  else echo "it does not run: $(docker inspect -f '{{.State.Status}}, {{.RestartCount}} restarts, error: {{.State.Error}}' "subt-$1")"; fi
}
N=0
swap_case() { # KIND WHEN MODE
  local kind=$1 when=$2 mode=$3 b n res what
  N=$((N + 1)) b=u/s$N n=s$N what="$kind swapped $when"
  scene "$kind" "$b"; POLICY=no; [ "$when" != "before a restart by its policy" ] || POLICY=always
  case $when in
    'before the create')
      swap "$kind" "$b"
      if ! create $n "$mode" "$SUB:$TARGET"; then res="create refused: $(short)"
      elif start $n; then res=started; await 10 settled $n 1; else res="start refused: $(short)"; fi ;;
    'between create and start')
      create $n "$mode" "$SUB:$TARGET" || { ok 1 2 "$what" "create failed: $ERR"; return; }
      swap "$kind" "$b"
      if start $n; then res=started; await 10 settled $n 1; else res="start refused: $(short)"; fi ;;
    *)
      create $n "$mode" "$SUB:$TARGET" && start $n && await 20 settled $n 1 || { ok 1 2 "$what ($mode)" "it did not start before the swap: $ERR"; gone $n; return; }
      if [ "$when" = 'before a start after a stop' ]; then docker stop -t 2 subt-$n >/dev/null; fi
      swap "$kind" "$b"
      case $when in
        'before docker restart') if dk restart -t 2 subt-$n; then res=started; await 10 settled $n 2; else res="restart refused: $(short)"; fi ;;
        'before a start after a stop') if start $n; then res=started; await 10 settled $n 2; else res="start refused: $(short)"; fi ;;
          'before a restart by its policy') timeout 10 docker exec subt-$n kill -TERM 1; await 20 came_back $n; sleep 1; res=$(how $n) ;;
      esac ;;
  esac
  judge $n "$mode" "$what" "$res"
  if [ "$mode" = vol ] && [ "$when" = 'before docker restart' ]; then
    unswap "$kind" "$b"; docker stop -t 2 subt-$n >/dev/null 2>&1
    start $n && await 10 running $n; ok $? 2 "$kind put back: it starts again" "$(short)"
  fi
  gone $n
}
dockerd() { # restart|kill
  if [ "$1" = restart ]; then timeout 120 bash -c "$DOCKERD_RESTART"; else timeout 60 bash -c "$DOCKERD_KILL"; sleep 3; fi
  await 90 docker version || { ok 1 2 "dockerd came back after its $1" ''; return 1; }
}
if has 2; then
  for when in 'before the create' 'between create and start' 'before docker restart' 'before a start after a stop' 'before a restart by its policy'; do
    for kind in folder file middle; do for mode in vol bind; do swap_case $kind "$when" $mode; done; done
  done
  swap_case relative 'between create and start' vol; swap_case relative 'between create and start' bind

  for s in ../outside/box/keys u/../../outside/box/keys "$OUT/box/keys" u/one/../one/inner; do
    n=dots; POLICY=no
    if ! create $n vol "$s:/m"; then res="create refused: $(short)"; elif start $n; then res=started; await 5 settled $n 1; else res="start refused: $(short)"; fi
    case $s in u/one/*) row INFO 2 "a subpath with .. that stays inside ($s)" "$res" ;; *) judge $n vol "the subpath $([[ $s == /* ]] && echo 'is an absolute path outside' || echo "$s")" "$res" ;; esac
    gone $n
  done
  mkdir -p "$V/u/link"; ln -s ../one/inner "$V/u/link/inner"; POLICY=no
  if ! create link vol u/link/inner:/m; then res="create refused: $(short)"; elif start link; then res="started"; else res="start refused: $(short)"; fi
  row INFO 2 "a link that stays inside the volume" "$res"; gone link

  # dockerd restarts them by itself: asked to stop, and killed
  for by in restart kill; do
    POLICY=unless-stopped
    list=() late=''
    for kind in folder file middle; do for mode in vol bind; do
      n=d-$by-$kind-$mode; scene $kind "u/$n"; create "$n" $mode "$SUB:$TARGET" && start "$n" && await 20 settled "$n" 1 && list+=("$kind $mode") || late="$late $kind/$mode: $(short) $(how "$n");"
    done; done
    for mode in vol bind; do
      n=d-$by-plain-$mode; scene folder "u/$n"; create "$n" $mode "$SUB:$TARGET" && start "$n" && await 20 settled "$n" 1
    done
    ok "$(same "${#list[@]}" 6)" 2 "the containers run before dockerd's $by" "${#list[@]} of 6$late"
    for l in "${list[@]}"; do read -r kind mode <<<"$l"; swap "$kind" "u/d-$by-$kind-$mode"; done
    dockerd $by || break
    # A Docker that brings nothing back by itself after this makes the next checks prove nothing: compared with a bind mount
    n=d-$by-plain what="dockerd's $by: a container with an untouched subpath is back"
    if await 30 settled "$n-vol" 2; then ok 0 2 "$what" "$(how "$n-vol")"
    elif await 10 settled "$n-bind" 2; then ok 1 2 "$what" "$(how "$n-vol"); with a bind mount it is"
    else row WEAK 2 "$what" "neither is one with a bind mount: $(how "$n-bind")"; fi
    sleep 5
    for l in "${list[@]}"; do read -r kind mode <<<"$l"; n=d-$by-$kind-$mode; judge "$n" "$mode" "$kind swapped before dockerd's $by" "$(how "$n")"; gone "$n"; done
    gone "d-$by-plain-vol" "d-$by-plain-bind"
  done
  POLICY=no

  # Swapped back and forth all the time (each step is atomic), while containers are made and started
  for mode in vol bind; do
    b=u/race-$mode; scene folder $b; ln -s "$OUT/box/keys" "$V/$b/box/other"
    python3 -c '
import ctypes, sys, os
libc = ctypes.CDLL(None, use_errno=True)
a, b = (os.fsencode(p) for p in sys.argv[1:])
while True:
    if libc.syscall(316, -100, a, -100, b, 2): sys.exit(os.strerror(ctypes.get_errno()))  # renameat2, RENAME_EXCHANGE' "$V/$b/box/keys" "$V/$b/box/other" & FLIP=$!
    seen=0 good=0 refused=0 last=''
    for _ in $(seq "$RACE"); do
      if create race $mode "$SUB:/m" && start race; then
        await 10 settled race 1; sleep 0.2
        if leaked race; then seen=$((seen + 1)); else good=$((good + 1)); fi
      else refused=$((refused + 1)) last=$(short); fi
      rm -f "$OUT/box/keys/written-race"; gone race
    done
    kill -0 "$FLIP" 2>/dev/null && flips=yes || flips='NO, IT STOPPED'
    unflip
    d="$RACE tries: outside $seen, inside $good, refused $refused; swapping all the time: $flips; $last"
    if [ $mode = vol ] && [ $seen = 0 ] && { [ $good = 0 ] || { [ $refused -gt 0 ] && ! about_path "$last"; }; }; then
      row WEAK 2 "a folder swapped back and forth during create and start" "$d"
    elif [ $mode = vol ]; then ok "$([ "$flips" = yes ] && same $seen 0 || echo 1)" 2 "a folder swapped back and forth during create and start" "$d"
    elif [ $seen -gt 0 ]; then row INFO 2 "  control, a bind mount: the same" "$d"; else row WEAK 2 "  control, a bind mount: the same" "$d"; fi
  done
fi

# --- 3 and 4. Files rewritten under a running container; owners ----------------------------------------------------------
[ "$RT" != qemu ] || BOOT=1
both() { # COMMAND...: what each of the two containers answers, in A (bind) and B (subpath)
  A=$(inside bind "$@" 2>&1); B=$(inside vol "$@" 2>&1)
}
if has 3 || has 4; then
  bad=''
  for mode in bind vol; do
    f=u/live-$mode; mkdir -p "$V/$f/dir"; for x in inplace renamed dir/inplace dir/renamed; do echo one > "$V/$f/$x"; done
    touch "$V/$f"/dir/{o0,o1000,o10001}; chown 1000:1000 "$V/$f/dir/o1000"; chown 10001:10001 "$V/$f/dir/o10001"; chmod 640 "$V/$f"/dir/o*
    up $mode $mode "$f/inplace:/t/inplace:ro" "$f/renamed:/t/renamed:ro" "$f/dir:/t/dir" || bad="$bad $mode: $(short)"
  done
  if [ -n "$bad" ]; then ok 1 3 "two containers to compare start" "$bad"; else
    for mode in bind vol; do
      f=$V/u/live-$mode; inside $mode cat /t/inplace /t/renamed /t/dir/inplace /t/dir/renamed >/dev/null
      echo two > "$f/inplace"; echo two > "$f/dir/inplace"
      for x in renamed dir/renamed; do echo two > "$f/new"; mv "$f/new" "$f/$x"; done
    done
    sleep 3
    if has 3; then
      while read -r x want what; do
        both cat "/t/$x"
        d="bind mount: $A; subpath: $B"
        if [ "$A" != "$B" ]; then ok 1 3 "$what" "$d"; elif [ "$B" = "$want" ]; then ok 0 3 "$what" "$d"; else row INFO 3 "$what (not as expected, but the same)" "$d"; fi
      done <<'LIST'
inplace two a single file rewritten in place (authorized_keys): new content seen
renamed one a single file replaced by rename: the old one stays, as today
dir/inplace two a file in a folder rewritten in place: new content seen
dir/renamed two a file in a folder replaced by rename: new content seen
LIST
    fi
    if has 4; then
      both sh -c 'stat -c "%n %u:%g %a" /t/dir/o* /t/inplace | sed s,/t/,,'
      ok "$(same "$A" "$B")" 4 "owners and modes seen inside are a bind mount's" "$B$([ "$A" = "$B" ] || echo " BUT bind mount: $A")"
      both sh -c 'echo x > /t/dir/made && echo x > /t/dir/chowned && chown 1234:1234 /t/dir/chowned && echo done'
      A="$A $(cd "$V/u/live-bind/dir" && stat -c '%n %u:%g' made chowned 2>&1)"; B="$B $(cd "$V/u/live-vol/dir" && stat -c '%n %u:%g' made chowned 2>&1)"
      ok "$(same "$A" "$B")" 4 "files made and chowned inside: their owners on the host" "$B$([ "$A" = "$B" ] || echo " BUT bind mount: $A")"
      both sh -c 'cat /proc/self/uid_map; grep " /t/dir " /proc/self/mountinfo'
      echo "  bind mount:"; sed 's/^/    /' <<<"$A"; echo "  subpath:"; sed 's/^/    /' <<<"$B"
      row INFO 4 "the folder's mount inside (the sandbox mounts no socket)" "$(grep ' /t/dir ' <<<"$B")"
    fi
    if has 3; then
      dk restart -t 2 subt-vol; await 120 inside vol true
      d=$(inside vol cat /t/renamed 2>&1); ok "$(same "$d" two)" 3 "after a docker restart the replaced single file is the new one" "$d $(short)"
    fi
  fi
  gone bind vol
fi

# --- 5. Time -------------------------------------------------------------------------------------------------------------
BOOT=''
if has 5; then
  t_bind=() t_vol=() t_none=()
  for r in $(seq 0 "$ROUNDS"); do
    for mode in none bind vol; do
      specs=("${SIX[@]}"); [ $mode != none ] || specs=()
      b=$(body $mode ${specs[@]+"${specs[@]}"}); t0=${EPOCHREALTIME/./}
      id=$(api POST "/containers/create?name=subt-time" "$b" | jq -r .Id)
      o=$(api POST "/containers/$id/start")
      t=$(( (${EPOCHREALTIME/./} - t0) / 100 ))
      [ -z "$o" ] || { row FAIL 5 "a timed start ($mode)" "$o"; gone time; break 2; }
      # The first round warms up
      [ "$r" = 0 ] || eval "t_$mode+=($t)"
      gone time
    done
  done
  stat5() { printf '%s\n' "$@" | sort -n | awk '{ v[NR] = $1 / 10; s += $1 / 10 } END { printf "median %.1f ms, mean %.1f, %.1f to %.1f", (v[int((NR + 1) / 2)] + v[int(NR / 2) + 1]) / 2, s / NR, v[1], v[NR] }'; }
  [ ${#t_vol[@]} = 0 ] || row INFO 5 "create and start, no mounts, $ROUNDS times" "$(stat5 "${t_none[@]}")"
  [ ${#t_vol[@]} = 0 ] || row INFO 5 "create and start, 6 bind mounts" "$(stat5 "${t_bind[@]}")"
  [ ${#t_vol[@]} = 0 ] || row INFO 5 "create and start, 6 subpaths" "$(stat5 "${t_vol[@]}")"
fi

# --- 6. sysbox-vm's overlays: the upper and work folders in a plain volume, where the executor cannot write --------------
# Sysbox maps the ids of a container's volumes, but not of an overlay Docker mounts for it: there the container's root is
# the first id of Sysbox's range, so the files below must have shifted owners (services/executor/systemBase.ts does that)
over_case() { # NAME UPPER-FOLDERS'-PARENT: an overlay volume over $V/base/etc, used as a machine would; WHY is what failed
  local n=$1 at=$2 o
  WHY=''
  docker volume create --opt type=overlay --opt device=overlay --opt "o=lowerdir=$V/base/etc,upperdir=$at/upper,workdir=$at/work" "subt-$n" >/dev/null || { WHY="no volume"; return 1; }
  create "$n" vol "@subt-$n:/m" && start "$n" || { WHY="$(short)"; return 1; }
  o=$(timeout 20 docker exec "subt-$n" sh -c 'cd /m && cat secret && stat -c "%u:%g" . secret && echo new > new && echo more >> secret && rm gone && echo done' 2>&1 | tr '\n' ' ')
  WHY="inside: $o"
  [ "$o" = "lower 0:0 0:0 done " ] || return 1
  WHY="$WHY; on the host $(stat -c '%n %u:%g' "$at/upper/new" "$at/upper/secret" | sed "s,$at/,,g" | tr '\n' ' ')"
  [ "$(stat -c '%u:%g' "$at/upper/new")" = "$SHIFT:$SHIFT" ] && [ -c "$at/upper/gone" ] && [ "$(cat "$V/base/etc/secret")" = lower ] || return 1
  # A container made anew on the same volume
  gone "$n"; create "$n" vol "@subt-$n:/m" && start "$n" || { WHY="made anew: $(short)"; return 1; }
  o=$(timeout 20 docker exec "subt-$n" sh -c 'cd /m && cat new secret; ls' 2>&1 | tr '\n' ' ')
  WHY="$WHY; made anew: $o"; [[ $o == "new lower more new secret "* && $o != *gone* ]]
}
if has 6; then
  SHIFT=${SHIFT:-}
  case $RT in
    runc) SHIFT=${SHIFT:-0} ;;
    sysbox-runc) SHIFT=${SHIFT:-$(awk -F: '$1 == "sysbox" && $3 >= 65536 { print $2; exit }' /etc/subuid)} ;;
  esac
  if [ "$RT" != runc ] && [ "$RT" != sysbox-runc ]; then row INFO 6 "overlay volumes" "only sysbox-vm has them"
  elif [ -z "$SHIFT" ]; then ok 1 6 "Sysbox's range in /etc/subuid" "none"
  else
    mkdir -p "$V/base/etc"; echo lower > "$V/base/etc/secret"; echo x > "$V/base/etc/gone"; chmod 600 "$V/base/etc/secret"
    chown -R "$SHIFT:$SHIFT" "$V/base/etc"
    if [ "$SHIFT" != 0 ]; then
      mkdir -p "$W/plain/upper" "$W/plain/work"
      over_case over-root "$W/plain" && o="works" || o="does not work"
      row INFO 6 "upper folder owned by the host's root (ids not shifted)" "$o: $WHY"; gone over-root
    fi
    # As p9m has it today (prepareUppers): in the sandbox's folder
    t=$V/u/over/system/etc; mkdir -p "$t"/{upper,work}; chown "$SHIFT:$SHIFT" "$t/upper"; chmod 700 "$V/u/over/system" "$t" "$t/work"
    over_case over-today "$t"; ok $? 6 "today's: upper in the sandbox's folder, its owner Sysbox's first id ($SHIFT)" "$WHY"; gone over-today
    # In a plain volume, made by a short helper under runc with the host's ids
    docker volume create subt-upper >/dev/null; t0=${EPOCHREALTIME/./}
    o=$(timeout 60 docker run --rm --name subt-helper --runtime runc --userns host --network none -v subt-upper:/s "$ALPINE" \
      sh -c "mkdir -p /s/etc/upper /s/etc/work && chown $SHIFT:$SHIFT /s/etc/upper && chmod 700 /s/etc /s/etc/work" 2>&1); rc=$?
    row INFO 6 "the helper that makes a plain volume's folders" "$(( (${EPOCHREALTIME/./} - t0) / 1000 )) ms $o"
    if [ $rc = 0 ]; then over_case over-plain "$(docker volume inspect -f '{{.Mountpoint}}' subt-upper)/etc"; else WHY=$o; false; fi
    ok $? 6 "upper in a plain volume, its owner Sysbox's first id ($SHIFT)" "$WHY"; gone over-plain
  fi
fi

# --- 8. The sandbox's own image with its six mounts as subpaths ----------------------------------------------------------
if has 8 && [ -n "$REAL" ]; then
  IMAGE=$REAL BOOT=1
  S=(certs/server:/certs/server:ro instance-name:/etc/instance/name:ro authorized_keys:/etc/instance/authorized_keys:ro
    ssh-host-keys:/etc/ssh/host-keys inner:/inner:ro daemon.json:/etc/docker/daemon.json:ro)
  for mode in vol bind; do
    f=u/real-$mode; sandbox $f; specs=("${S[@]/#/$f/}")
    t=$SECONDS
    if create real $mode "${specs[@]}" "@subt-docker-$mode:/var/lib/docker" && start real && await 120 inside real docker info; then
      res=0 d="its Docker answers after $((SECONDS - t)) s; host keys made: $(ls "$V/$f/ssh-host-keys" | tr '\n' ' ')"
    else res=1 d="$(short) $(docker logs --tail 8 subt-real 2>&1)"; fi
    if [ $mode = vol ]; then
      vol_res=$res vol_d=$d
      if [ $res = 0 ]; then
        ok 0 8 "$REAL: its inner Docker runs" "$d"
        [ -n "$(ls "$V/$f/ssh-host-keys")" ]; ok $? 8 "its SSH host keys are on the host" ''
        echo rewritten > "$V/$f/authorized_keys"; await 5 reads real /etc/instance/authorized_keys rewritten; ok $? 8 "authorized_keys rewritten in place is seen" ''
        gone real; break
      fi
    # Only when the subpaths failed: is it the subpaths, or this trial's set-up?
    elif [ $res = 0 ]; then ok 1 8 "$REAL: its inner Docker runs (with bind mounts it does)" "$vol_d"
    else row WEAK 8 "$REAL: did not run with bind mounts either (the trial's own set-up)" "$vol_d"; fi
    gone real
  done
fi

# --- Nothing left behind -------------------------------------------------------------------------------------------------
docker ps -aq --filter name='^/?subt-' | xargs -r docker rm -fv >/dev/null 2>&1
sleep 2
# Docker's own mount namespace is the host's; an opened subpath is mounted for the time of the start
left=$(grep -E "safe-mount|$V|/subt-vol/" /proc/self/mountinfo)
ok "$(same "$left" '')" - "no mount is left when no container is" "$left"
docker volume rm subt-vol >/dev/null 2>&1; ok $? - "the volume can be removed, the folder's files stay" "$(ls "$V/u/one" 2>&1 | tr '\n' ' ')"
[ "$(cat "$OUT/box/keys/marker")" = "$MARK" ] && [ "$(ls -A "$OUT/box/keys")" = marker ]; ok $? - "the outside folder is unchanged" ''
DONE=1
[ "$FAILS" = 0 ]
