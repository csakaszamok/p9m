#!/usr/bin/env bash
# Installs Kata Containers (static release) on this host and registers it with Docker as the runtime "kata", with
# the hardened configuration Purgatorium's Kata sandboxes rely on. Run as root.
#
#   sudo scripts/install-kata.sh [--hypervisor clh|qemu] [--yes]   # default clh (Cloud Hypervisor)
#   sudo KATA_VERSION=x.y.z KATA_SHA256=<sum> scripts/install-kata.sh    # another Kata release, with its tarball's SHA-256
#
# Needs KVM (/dev/kvm): a dedicated server, or a VM whose provider offers nested virtualization.
# Safe to run again: when everything is already in place it changes nothing and leaves Docker running. Otherwise
# Docker is stopped for a moment (its data root gets a nosuid,nodev self-bind, kept in /etc/fstab), which stops
# every running container and sandbox: with containers running it asks for --yes first.
# A download is unpacked only when its SHA-256 is the expected one.
set -euo pipefail

KATA_VERSION=${KATA_VERSION:-4.3.1}
# The SHA-256 of kata-static-<version>-<arch>.tar.zst, as the release publishes it (the version is in the name).
# A new version needs its two lines here, and its programs' sums in check-host.sh (tests/runtimeSums.test.ts)
KATA_SHA256_4_3_1_amd64=1463a2b86845f4d3d8e87f2f764ec59856fc0fee3520967a79ade32762be2e97
KATA_SHA256_4_3_1_arm64=2c5bf7cde334ad5307d482f45cceda496f91c9b6b96f5278c47f4f4eac1bbae6
KATA_DEFAULTS=/opt/kata/share/defaults/kata-containers
# tests/install-kata.sh sets its own
KATA_KVM=/dev/kvm
# A packaged Kata's config: Kata reads it instead of the one hardened here
KATA_PACKAGE_CONFIG=/usr/share/defaults/kata-containers/runtime-rs/configuration.toml

# The three virtiofsd arguments, in this order:
# - --xattr with the map: every guest xattr (trusted.overlay.* and security.capability too) is stored on the host as
#   user.virtiofs.*, so overlay2 inside the sandbox works on a plain volume and image layers keep their capabilities;
# - --modcaps: no device nodes on shared paths (the 0:0 whiteouts still work). Exactly one --modcaps: virtiofsd keeps
#   only the last one.
KATA_VIRTIOFS_ARGS='"--xattr", "--xattrmap=:map::user.virtiofs.:", "--modcaps=-mknod:-setfcap"'

# kata_edit_config FILE: the hardened settings in a shipped Kata config, edited in place (Kata 4.3 accepts only its
# shipped config files). Running it again changes nothing. Fails when a setting could not be made.
kata_edit_config() {
  local f=$1
  # Earlier hardening arguments out first, so a re-run (or an older install) never ends with two of them
  sed -i -E '/^virtio_fs_extra_args\s*=/{
    s/"--xattr"//g
    s/"--xattrmap=[^"]*"//g
    s/"--modcaps=[^"]*"//g
    s/\[(\s*,)+\s*/[/
    :c
    s/,\s*,/,/
    tc
    s/,\s*\]/]/
    s/^(virtio_fs_extra_args\s*=\s*\[)\s*/\1'"$KATA_VIRTIOFS_ARGS"', /
    s/,\s*\]/]/
  }' "$f"
  # Dynamic sizing: `docker update` reaches the guest, and the container's limit is added to a small base
  if grep -qE '^#?\s*static_sandbox_resource_mgmt\s*=' "$f"; then
    sed -i -E 's/^#?\s*static_sandbox_resource_mgmt\s*=.*/static_sandbox_resource_mgmt = false/' "$f"
  else
    sed -i -E 's/^\[runtime\]\s*$/[runtime]\nstatic_sandbox_resource_mgmt = false/' "$f"
  fi
  sed -i -E 's/^default_memory\s*=.*/default_memory = 512/' "$f"
  # The whole VM (hypervisor, virtiofsd) in the container's cgroup, so Docker's limits cover it
  sed -i -E 's/^#?\s*sandbox_cgroup_only\s*=.*/sandbox_cgroup_only = true/' "$f"
  # A sandbox must not be able to change virtiofsd's arguments or binary through an annotation
  sed -i -E '/^enable_annotations\s*=/{
    s/"virtio_fs_(extra_args|daemon)"//g
    s/\[(\s*,)+\s*/[/
    :c
    s/,\s*,/,/
    tc
    s/,\s*\]/]/
  }' "$f"

  # A sed that matched nothing must fail here, not leave an unhardened config
  kata_verify_config "$f" || return 1
  grep -nE '^\s*(static_sandbox_resource_mgmt|default_memory|sandbox_cgroup_only|virtio_fs_extra_args|enable_annotations)\s*=' "$f"
}

# kata_verify_config FILE: FILE has every hardened setting; else names the missing ones and fails
kata_verify_config() {
  local f=$1 bad=""
  grep -qx 'static_sandbox_resource_mgmt = false' "$f" || bad="$bad static_sandbox_resource_mgmt"
  grep -qx 'default_memory = 512' "$f" || bad="$bad default_memory"
  grep -qx 'sandbox_cgroup_only = true' "$f" || bad="$bad sandbox_cgroup_only"
  grep -qF -- "$KATA_VIRTIOFS_ARGS" "$f" || bad="$bad virtio_fs_extra_args"
  # Occurrences, not lines: a second --modcaps on the same line would override the first
  [ "$(grep -o -- '--modcaps' "$f" | wc -l)" -eq 1 ] || bad="$bad --modcaps(count)"
  ! grep -E '^enable_annotations\s*=' "$f" | grep -qE '"virtio_fs_(extra_args|daemon)"' || bad="$bad enable_annotations"
  if [ -n "$bad" ]; then
    echo "install-kata: could not set in $f:$bad" >&2
    return 1
  fi
}

# kata_find_shim [ROOT]: the runtime-rs containerd shim under ROOT (default /opt/kata); nothing when there is none yet
kata_find_shim() {
  local root=${1:-/opt/kata}
  [ -d "$root" ] || return 0
  find "$root" -path '*runtime-rs*' -name containerd-shim-kata-v2 \( -type f -o -type l \) 2>/dev/null | head -1 || true
}

# kata_sum ARCH (amd64 or arm64): the SHA-256 the tarball of KATA_VERSION must have: the pinned one, for another
# version KATA_SHA256. Fails with 1 when there is none, with 2 when KATA_SHA256 is not the pinned release's
kata_sum() {
  local pinned=KATA_SHA256_${KATA_VERSION//[^0-9A-Za-z]/_}_$1 sum
  [ -z "${!pinned:-}" ] || [ -z "${KATA_SHA256:-}" ] || [ "$KATA_SHA256" = "${!pinned}" ] || return 2
  sum=${!pinned:-${KATA_SHA256:-}}
  [[ "$sum" =~ ^[0-9a-f]{64}$ ]] && printf '%s\n' "$sum"
}

# kata_is_version SHIM VERSION: SHIM says it is exactly VERSION
kata_is_version() {
  [ -n "$1" ] && "$1" --version 2>/dev/null | grep -qE "(^|[^0-9.])${2//./\\.}(\\.?[^0-9A-Za-z.+-]|\\.?$)"
}

# kata_release ARCH SUM ROOT: the release downloaded and checked, unpacked beside ROOT/opt/kata and then renamed to
# it, so that it is there whole or not at all, all of it root's whoever the archive names. A subshell: what it made
# goes away however it ends
kata_release() (
  to=${3%/}/opt/kata new=${3%/}/opt/kata.new old=${3%/}/opt/kata.old
  dl=$(mktemp -d) || exit 1
  trap 'rm -rf "$dl" "$new"' EXIT
  curl -fsSL -o "$dl/kata.tar.zst" \
    "https://github.com/kata-containers/kata-containers/releases/download/$KATA_VERSION/kata-static-$KATA_VERSION-$1.tar.zst" || exit 1
  if ! echo "$2  $dl/kata.tar.zst" | sha256sum -c - >/dev/null 2>&1; then
    echo "install-kata: the download's SHA-256 is not that of Kata $KATA_VERSION: refused" >&2
    exit 1
  fi
  umask 022
  rm -rf "$new" "$old" && mkdir -p "${new%/*}" && mkdir -m 700 "$new" && tar --zstd --no-same-owner -xf "$dl/kata.tar.zst" -C "$new" && [ -d "$new/opt/kata" ] && sync || exit 1
  [ ! -e "$to" ] || mv "$to" "$old" || exit 1
  mv "$new/opt/kata" "$to" || { [ ! -e "$old" ] || mv "$old" "$to"; exit 1; }
  rm -rf "$old"
)

# kata_private_run_dir [CONF] [DIR]: DIR (default /run/kata-containers, the running VMs' shared files) closed to
# other users, now and after a reboot: /run starts empty, and systemd-tmpfiles makes DIR with this mode before Kata
# would make it 0755
kata_private_run_dir() {
  local conf=${1:-/etc/tmpfiles.d/kata-containers.conf} dir=${2:-/run/kata-containers}
  mkdir -p "$(dirname "$conf")" "$dir"
  printf 'd %s 0750 root root -
' "$dir" > "$conf"
  chmod 0750 "$dir"
}

# mount_hardened DIR: DIR's mount has nosuid and nodev
mount_hardened() {
  local opts
  opts=$(findmnt -no OPTIONS --target "$1" 2>/dev/null | tr , '\n')
  grep -qx nosuid <<< "$opts" && grep -qx nodev <<< "$opts"
}

# kata_submounts DIR: the mount points under DIR (not DIR itself), one per line, from "TARGET FSTYPE" lines on stdin
# (findmnt -rn -o TARGET,FSTYPE). A running container's own mounts are left out, as they go with the container: its
# rootfs (overlay2/<id>/merged, or rootfs/<snapshotter>/<id> with Docker's containerd image store) and its shm
kata_submounts() {
  local dir=$1 target fstype
  while read -r target fstype _; do
    case "$target" in "$dir"/*) ;; *) continue ;; esac
    case "$target" in
      "$dir"/overlay2/*/merged|"$dir"/rootfs/*/*) [ "$fstype" = overlay ] && continue ;;
      "$dir"/containers/*/mounts/shm) [ "$fstype" = tmpfs ] && continue ;;
    esac
    printf '%s\n' "$target"
  done
}

# State for the EXIT trap: what this run changed, the step it is on, whether it stopped Docker
_ki_stopped=false _ki_step=""
_ki_done=()

_ki_on_exit() {
  local rc=$?
  [ "$rc" = 0 ] && return 0
  echo "install-kata: failed (exit $rc) at: ${_ki_step:-start}" >&2
  if [ "${#_ki_done[@]}" -gt 0 ]; then
    echo "install-kata: changed before that:" >&2
    printf '  - %s\n' "${_ki_done[@]}" >&2
  fi
  if $_ki_stopped; then
    echo "install-kata: starting containerd and Docker again" >&2
    systemctl start containerd docker || echo "install-kata: they did not start: see systemctl status docker containerd" >&2
  fi
}

main() {
  local hypervisor=clh yes=false
  while [ $# -gt 0 ]; do
    case "$1" in
      --hypervisor) hypervisor=${2:-}; shift 2 || { echo "--hypervisor needs a value: clh or qemu" >&2; exit 2; } ;;
      --hypervisor=*) hypervisor=${1#*=}; shift ;;
      -y|--yes) yes=true; shift ;;
      -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
      *) echo "unknown argument: $1 (usage: install-kata.sh [--hypervisor clh|qemu] [--yes])" >&2; exit 2 ;;
    esac
  done
  case "$hypervisor" in
    clh|qemu) ;;
    *) echo "--hypervisor must be clh or qemu, not $hypervisor" >&2; exit 2 ;;
  esac

  [ "$(id -u)" = 0 ] || { echo "install-kata: run as root (sudo $0)" >&2; exit 1; }
  if [ ! -e "$KATA_KVM" ]; then
    echo "install-kata: no /dev/kvm on this host. Kata runs each sandbox in a VM and needs KVM: use a dedicated" >&2
    echo "(bare-metal) server, or a VM whose provider enables nested virtualization (KVM inside the VM)." >&2
    exit 1
  fi
  command -v docker >/dev/null || { echo "install-kata: install Docker Engine first" >&2; exit 1; }
  command -v systemctl >/dev/null || { echo "install-kata: needs systemd (systemctl)" >&2; exit 1; }

  local arch
  case "$(uname -m)" in
    x86_64) arch=amd64 ;;
    aarch64) arch=arm64 ;;
    *) echo "install-kata: no Kata static release for $(uname -m)" >&2; exit 1 ;;
  esac

  # Kata 4.3.1 builds no Cloud Hypervisor configuration for arm64
  if [ "$arch" = arm64 ] && [ "$hypervisor" = clh ]; then
    echo "install-kata: the Kata release has no Cloud Hypervisor configuration for aarch64: run it with --hypervisor qemu" >&2
    exit 1
  fi

  # It is not this script's to delete: refused before anything changes
  if [ -e "$KATA_PACKAGE_CONFIG" ]; then
    echo "install-kata: Kata would read $KATA_PACKAGE_CONFIG instead of the configuration this script hardens." >&2
    echo "It is a package's: remove that package, then run this again. Nothing was changed." >&2
    exit 1
  fi

  # What is to be downloaded has to be known by its sum, before anything changes
  local shim installed=false sum="" rc=0
  shim=$(kata_find_shim)
  if kata_is_version "$shim" "$KATA_VERSION"; then installed=true; fi
  sum=$(kata_sum "$arch") || rc=$?
  if [ $rc = 2 ]; then
    echo "install-kata: KATA_SHA256 is not the SHA-256 of Kata $KATA_VERSION this script has: take it out" >&2
    exit 1
  fi
  if ! $installed && [ $rc != 0 ]; then
    echo "install-kata: no SHA-256 for Kata $KATA_VERSION ($arch): give the one its release publishes for kata-static-$KATA_VERSION-$arch.tar.zst:" >&2
    echo "  sudo KATA_VERSION=$KATA_VERSION KATA_SHA256=<sum> $0" >&2
    exit 1
  fi

  trap _ki_on_exit EXIT
  _ki_step="installing curl, jq, zstd"
  local missing="" c
  for c in curl jq zstd; do command -v "$c" >/dev/null || missing="$missing $c"; done
  if [ -n "$missing" ]; then
    if command -v apt-get >/dev/null; then
      # shellcheck disable=SC2086 # one word per package
      if ! { apt-get update -qq && apt-get install -y -qq $missing >/dev/null; }; then
        echo "install-kata: apt-get could not install$missing: install them, then run this again" >&2; exit 1
      fi
    else
      echo "install-kata: install$missing first" >&2; exit 1
    fi
  fi

  # Docker's data root while Docker still runs: that is the folder to harden
  local data_root
  data_root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null || true)
  data_root=${data_root:-/var/lib/docker}
  local dirs=("$data_root" /var/lib/containerd) d unit
  # A folder that is a filesystem of its own, already mounted nosuid,nodev, needs no self-bind (nor the drop-in for it).
  # FSROOT / tells it from an earlier self-bind (whose FSROOT is the folder's path on the filesystem below)
  local bind_dirs=()
  for d in "${dirs[@]}"; do
    if mount_hardened "$d" && [ "$(findmnt -no TARGET --target "$d" 2>/dev/null)" = "$d" ] \
       && [ "$(findmnt -no FSROOT --target "$d" 2>/dev/null)" = / ]; then
      echo "== $d is a nosuid,nodev filesystem of its own: no self-bind needed"
    else
      bind_dirs+=("$d")
    fi
  done
  local dropin=""
  [ "${#bind_dirs[@]}" -eq 0 ] || dropin=$(printf '[Unit]\nRequiresMountsFor=%s' "${bind_dirs[*]}")
  local cfg=$KATA_DEFAULTS/runtime-rs/configuration-$hypervisor-runtime-rs.toml

  # A separate mount under a folder (Docker's volumes on their own disk, say) keeps its own flags: one that is not
  # nosuid,nodev would arm the setuid files a sandbox leaves there. Refused here, while nothing has changed and Docker
  # still runs. Hardened ones are carried along by the recursive self-bind below
  _ki_step="checking the mounts under ${dirs[*]}"
  local subs s
  for d in "${dirs[@]}"; do
    subs=$(findmnt -rn -o TARGET,FSTYPE 2>/dev/null | kata_submounts "$d" || true)
    for s in $subs; do
      if ! mount_hardened "$s"; then
        echo "install-kata: $s is mounted under $d without nosuid,nodev: a setuid file a Kata sandbox left there" >&2
        echo "would run as root on the host. If it is a disk of its own (Docker's volumes, say), add nosuid,nodev to" >&2
        echo "its own mount options in /etc/fstab, remount it (mount -o remount,nosuid,nodev $s) and run this again." >&2
        echo "If it belongs to a running container, stop that container and run this again." >&2
        trap - EXIT
        exit 1
      fi
    done
  done

  # What needs Docker restarted, worked out before anything changes
  _ki_step="checking what is already in place"
  local restart=()
  if ! $installed; then
    restart+=("install Kata $KATA_VERSION")
  else
    local probe
    probe=$(mktemp)
    if [ -f "$cfg" ] && cp "$cfg" "$probe" && kata_edit_config "$probe" >/dev/null 2>&1 && cmp -s "$cfg" "$probe"; then :
    else restart+=("harden $cfg"); fi
    rm -f "$probe"
    if [ ! -s /etc/docker/daemon.json ] || ! jq -e --arg shim "$shim" '.runtimes.kata == {runtimeType: $shim}' /etc/docker/daemon.json >/dev/null 2>&1; then
      restart+=("register the kata runtime in /etc/docker/daemon.json")
    fi
  fi
  for d in "${bind_dirs[@]}"; do
    grep -qxF "$d $d none bind,nosuid,nodev 0 0" /etc/fstab 2>/dev/null || restart+=("add the $d self-bind to /etc/fstab")
  done
  for d in "${dirs[@]}"; do
    mount_hardened "$d" || restart+=("mount $d nosuid,nodev")
  done
  for unit in docker containerd; do
    [ -n "$dropin" ] || break
    [ "$(cat "/etc/systemd/system/$unit.service.d/kata-data-root.conf" 2>/dev/null)" = "$dropin" ] \
      || restart+=("add the RequiresMountsFor drop-in for $unit")
  done
  if [ "${#restart[@]}" -gt 0 ] && ! $yes; then
    local running
    # || true: with Docker stopped (a re-run after a failed start) docker ps fails, and pipefail would end the script
    running=$(docker ps -q 2>/dev/null | wc -l || true)
    if [ "$running" -gt 0 ]; then
      echo "install-kata: Docker has to be restarted to:" >&2
      printf '  - %s\n' "${restart[@]}" >&2
      echo "install-kata: that stops the $running running containers (sandboxes included). Run again with --yes to go ahead." >&2
      trap - EXIT
      exit 1
    fi
  fi

  # 1. The static release (skipped when this version is already in place)
  if $installed; then
    echo "== Kata $KATA_VERSION is already installed"
  else
    _ki_step="downloading Kata $KATA_VERSION into /opt/kata"
    echo "== downloading Kata $KATA_VERSION ($arch)"
    kata_release "$arch" "$sum" /
    _ki_done+=("extracted Kata $KATA_VERSION into /opt/kata")
    shim=$(kata_find_shim)
  fi
  [ -n "$shim" ] || { echo "install-kata: no runtime-rs containerd-shim-kata-v2 under /opt/kata" >&2; exit 1; }

  # 2. The config, edited in place; Kata 4.3 rejects copies elsewhere, and an /etc copy would shadow the edits
  _ki_step="hardening $cfg"
  [ -f "$cfg" ] || { echo "install-kata: $cfg is not in the release" >&2; exit 1; }
  rm -f /etc/kata-containers/configuration.toml /etc/kata-containers/runtime-rs/configuration.toml
  echo "== $cfg"
  kata_edit_config "$cfg"
  _ki_done+=("hardened $cfg")

  # 3. The default lookup name points at it; 4. the shim where containerd looks for it
  _ki_step="linking the config and the shim"
  ln -sfn "$(basename "$cfg")" "$KATA_DEFAULTS/runtime-rs/configuration.toml"
  ln -sfn "$shim" /usr/local/bin/containerd-shim-kata-v2

  # 5. Docker's runtime "kata" (the rest of daemon.json kept)
  _ki_step="registering the kata runtime in /etc/docker/daemon.json"
  mkdir -p /etc/docker
  [ -s /etc/docker/daemon.json ] || echo '{}' > /etc/docker/daemon.json
  if ! jq -e --arg shim "$shim" '.runtimes.kata == {runtimeType: $shim}' /etc/docker/daemon.json >/dev/null; then
    jq --arg shim "$shim" '.runtimes.kata = {runtimeType: $shim}' /etc/docker/daemon.json > /etc/docker/daemon.json.kata
    chmod --reference=/etc/docker/daemon.json /etc/docker/daemon.json.kata
    mv /etc/docker/daemon.json.kata /etc/docker/daemon.json
    _ki_done+=("registered the kata runtime in /etc/docker/daemon.json")
  fi

  # 6. The vsock and vhost-net devices Kata's VMs use, and /run/kata-containers closed to others, now and after a reboot
  _ki_step="loading vhost_vsock and vhost_net"
  mkdir -p /etc/modules-load.d
  printf 'vhost_vsock\nvhost_net\n' > /etc/modules-load.d/kata.conf
  modprobe vhost_vsock
  modprobe vhost_net
  _ki_step="closing /run/kata-containers to other users"
  kata_private_run_dir

  if [ "${#restart[@]}" -gt 0 ]; then
    # 7. Docker stopped while its data root is remounted
    _ki_step="stopping Docker"
    echo "== stopping Docker"
    _ki_stopped=true
    for unit in docker.socket docker containerd; do
      systemctl stop "$unit" 2>/dev/null || true
    done

    # 8. setuid files and device nodes on the data root are inert on the host (virtiofsd writes as host root): a
    # nosuid,nodev self-bind, not noexec (Docker runs its layers from there)
    _ki_step="adding the self-binds to /etc/fstab"
    local line
    for d in "${bind_dirs[@]}"; do
      mkdir -p "$d"
      line="$d $d none bind,nosuid,nodev 0 0"
      if ! grep -qxF "$line" /etc/fstab; then
        echo "$line" >> /etc/fstab
        _ki_done+=("added to /etc/fstab: $line")
      fi
    done

    # 9. Docker and containerd start only once the self-binds are mounted (at boot too)
    _ki_step="adding the RequiresMountsFor drop-ins"
    if [ -n "$dropin" ]; then
      for unit in docker containerd; do
        mkdir -p "/etc/systemd/system/$unit.service.d"
        printf '%s\n' "$dropin" > "/etc/systemd/system/$unit.service.d/kata-data-root.conf"
      done
      _ki_done+=("wrote /etc/systemd/system/{docker,containerd}.service.d/kata-data-root.conf")
    fi
    systemctl daemon-reload

    # 10. The self-binds now (unless already in place), then Docker again
    for d in "${dirs[@]}"; do
      _ki_step="mounting $d nosuid,nodev"
      if ! mount_hardened "$d"; then
        # Recursive: a separate (nosuid,nodev) mount under it stays visible to Docker, with its own flags; at boot
        # systemd mounts it on top of the fstab self-bind, as the deeper path
        mount --rbind "$d" "$d"
        _ki_done+=("bind-mounted $d onto itself")
        mount -o remount,bind,nosuid,nodev "$d" "$d"
      fi
      mount_hardened "$d" || { echo "install-kata: $d is not mounted nosuid,nodev" >&2; exit 1; }
    done
    _ki_step="starting containerd and Docker"
    echo "== starting Docker"
    systemctl start containerd docker
    _ki_stopped=false
  else
    echo "== Docker's runtime, data root mounts and drop-ins are already in place: Docker keeps running"
  fi
  # Where they exist, volumes and overlay2 must be hardened too (a separate mount keeps its own flags)
  _ki_step="checking that volumes and overlay2 are nosuid,nodev"
  for d in "$data_root/volumes" "$data_root/overlay2"; do
    [ -d "$d" ] || continue
    mount_hardened "$d" || { echo "install-kata: $d is not mounted nosuid,nodev" >&2; exit 1; }
  done
  _ki_step="checking Docker's runtimes"
  docker info --format '{{json .Runtimes}}' | jq -e 'has("kata")' >/dev/null \
    || { echo "install-kata: Docker does not list the kata runtime" >&2; exit 1; }

  # 11. A first Kata container
  _ki_step="the test run (docker run --rm --runtime kata ghcr.io/csakaszamok/alpine:3.22 true)"
  echo "== test run"
  timeout 300 docker run --rm --runtime kata ghcr.io/csakaszamok/alpine:3.22 true
  echo "Kata $KATA_VERSION ($hypervisor) is installed: Docker runtime \"kata\". Check the host with ./check-host.sh"
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
