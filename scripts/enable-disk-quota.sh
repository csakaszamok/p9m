#!/usr/bin/env bash
# Turns on the project quotas of this Linux server's file systems where the sandboxes' files are (Docker's data and
# Purgatorium's folder), the system disk too: a hard disk limit per sandbox needs them. Run as root, in Purgatorium's folder.
#
#   sudo bash scripts/enable-disk-quota.sh [--yes]
#
# ext4 on Ubuntu 22.04, 24.04 and Debian: it installs the kernel package with the quota module where that is missing, and
# adds a step to the server's start that works on the disks before they are mounted. Nothing changes until you restart the
# server. On XFS it says which mount option goes where. It asks first (--yes: it does not), and is safe to run again.
set -euo pipefail

# Where things are: tests/enable-disk-quota.sh sets its own
QUOTA_INITRAMFS=/etc/initramfs-tools
QUOTA_HOOKS=/usr/share/initramfs-tools/hook-functions
QUOTA_BOOT=/boot
QUOTA_GRUB=/etc/default
QUOTA_NAME=p9m-disk-quota

# quota_hook: what puts the step's programs and the quota module into the initramfs
quota_hook() {
  cat <<'HOOK'
#!/bin/sh
# Written by Purgatorium's enable-disk-quota.sh
[ "${1:-}" = prereqs ] && exit 0
. /usr/share/initramfs-tools/hook-functions
copy_exec /sbin/tune2fs
copy_exec /sbin/e2fsck
manual_add_modules quota_v2
HOOK
}

# quota_step DISKS ("root", or a file system's UUID): the step at the server's start, before the root is mounted.
# For the initramfs' own shell: no grep, no tr
quota_step() {
  printf '#!/bin/sh\nDISKS="%s"\n' "$1"
  cat <<'STEP'
# Written by Purgatorium's enable-disk-quota.sh: the project quotas of these disks, for a hard disk limit per sandbox.
# Keep it while they are on: a kernel without the module quota_v2 can only read such a disk. This step then takes
# the quotas off, and the server starts as it did without them.
[ "${1:-}" = prereqs ] && exit 0
. /scripts/functions
set -f
nl='
'
say() { echo "p9m-disk-quota: $*" > /dev/kmsg; }
for disk in $DISKS; do
  case "$disk" in root) name=$ROOT ;; *) name=UUID=$disk ;; esac
  # Another disk than the root can come a little later
  left=10
  until dev=$(resolve_device "$name") && [ -n "$dev" ]; do
    [ "$left" -gt 0 ] || break
    left=$((left - 1)); sleep 1
  done
  [ -n "$dev" ] || { say "$name is not there"; continue; }
  info=$(tune2fs -l "$dev" 2>&1)
  features=${info#*Filesystem features:}; features=" ${features%%"$nl"*} "
  on=; case "$features" in *" project "*) on=1 ;; esac
  unclean=; case "$features" in *" needs_recovery "*) unclean=1 ;; esac
  case "$info" in *"not clean"* | *"with errors"*) unclean=1 ;; esac
  if modprobe quota_v2 2>/dev/null; then
    [ -z "$on" ] || continue
    if [ -n "$unclean" ]; then say "$dev was not shut down cleanly: its quotas go on at the next restart"; continue; fi
    if out=$(tune2fs -O project -Q prjquota -E mount_opts=prjquota "$dev" 2>&1); then say "$dev: quotas on." $out
    else say "$dev: the quotas could not be turned on." $out; fi
  elif [ -n "$on" ]; then
    # After a power cut the journal has to be played first
    [ -z "$unclean" ] || say "$dev:" $(e2fsck -p "$dev" 2>&1)
    if out=$(tune2fs -O ^project,^quota -E mount_opts= "$dev" 2>&1); then say "$dev: this kernel has no quota_v2, quotas off." $out
    else say "$dev: this kernel has no quota_v2, and the quotas could not be taken off." $out; fi
  fi
done
exit 0
STEP
}

# quota_state FSTYPE INFO OPTIONS: what can be done with a file system, by its type, `tune2fs -l` and its mount options:
# "on", "can", "xfs" (a mount option is missing), or "no" and why
quota_state() {
  local features written inode
  case "$1" in
    ext4) ;;
    xfs) [[ ",$3," =~ ,(prjquota|pquota), ]] && echo on || echo xfs; return 0 ;;
    *) echo "no it is $1, and only ext4 and XFS can limit a sandbox"; return 0 ;;
  esac
  features=" $(sed -n 's/^Filesystem features: *//p' <<< "$2") "
  written=$(sed -n 's/^Mount options: *//p' <<< "$2")
  inode=$(sed -n 's/^Inode size:[[:space:]]*//p' <<< "$2")
  if [[ $features == *" project "* && $features == *" quota "* && $written == prjquota ]]; then echo on
  elif [[ $features == *" project "* || $features == *" quota "* || ",$3" =~ ,(usr|grp|prj)j?quota ]]; then echo "no it has quotas already that this script did not set"
  elif [ -n "$written" ]; then echo "no it has mount options of its own written into it ($written)"
  elif [ "${inode:-0}" -lt 256 ]; then echo "no its inodes have ${inode:-?} bytes, and project quotas need 256"
  else echo can; fi
}

# The kernel that the server starts next: the newest one installed
quota_next_kernel() {
  local k
  k=$(for k in "$QUOTA_BOOT"/vmlinuz-*; do [ ! -e "$k" ] || echo "${k##*/vmlinuz-}"; done | sort -V | tail -1)
  echo "${k:-$(uname -r)}"
}
quota_module() { modinfo -k "$1" quota_v2 >/dev/null 2>&1; }

# quota_packages KERNEL: the packages apt has that bring the module: one that later kernels come with too, and this one's
quota_packages() {
  local flavour=${1##*-} p
  {
    # The small kernel of a virtual server (linux-image-virtual, also -hwe-24.04) is the generic one without most modules
    if [ "$flavour" = generic ]; then
      { dpkg-query -W -f '${db:Status-Abbrev}${Package}\n' 'linux-image-virtual*' 'linux-virtual*' 2>/dev/null || true; } |
        sed -nE 's/^ii +linux-(image-)?virtual/linux-image-generic/p'
    else echo "linux-modules-extra-$flavour"; fi
    echo "linux-modules-extra-$1"
  } | awk '!seen[$0]++' | while IFS= read -r p; do
    if apt-cache show "$p" 2>/dev/null | grep '^Package:' >/dev/null; then echo "$p"; fi
  done
}

quota_stop() { echo "enable-disk-quota: $1" >&2; exit 1; }

main() {
  local yes=
  while [ $# -gt 0 ]; do
    case "$1" in
      -y|--yes) yes=1; shift ;;
      -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
      *) echo "unknown argument: $1 (usage: enable-disk-quota.sh [--yes])" >&2; exit 2 ;;
    esac
  done
  [ "$(id -u)" = 0 ] || quota_stop "run as root (sudo bash $0)"
  local c docker_root
  for c in docker findmnt; do command -v "$c" >/dev/null || quota_stop "$c is missing"; done
  if [ "$(docker info --format '{{.OperatingSystem}}' 2>/dev/null)" = 'Docker Desktop' ]; then quota_stop "Docker Desktop's disk cannot be prepared: this is for a Linux server"; fi
  docker_root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null) && [ -n "$docker_root" ] || quota_stop "Docker does not answer: start it, then run this again"

  # The file systems the sandboxes' files are on
  local folder dev type at options info state root_dev uuid seen=' ' disks='' off='' xfs='' refused=''
  root_dev=$(findmnt -nrvo SOURCE /)
  echo "== The disks with the sandboxes' files"
  for folder in "$docker_root" "$docker_root/volumes" /var/lib/containerd "$PWD/opt/sandboxes"; do
    [ -d "$folder" ] || continue
    read -r dev type at options < <(findmnt -nrvo SOURCE,FSTYPE,TARGET,OPTIONS --target "$folder" | tail -1)
    case "$seen" in *" $dev "*) continue ;; esac
    seen="$seen$dev "
    info=
    if [ "$type" = ext4 ]; then
      info=$(tune2fs -l "$dev" 2>&1) || quota_stop "$dev cannot be read: $info"
    fi
    state=$(quota_state "$type" "$info" "$options")
    # The step finds the root as the system does; of the others only a plain disk is there so early
    uuid=root
    if [ "$dev" != "$root_dev" ] && [ "$type" = ext4 ]; then
      uuid=$(sed -n 's/^Filesystem UUID: *//p' <<< "$info")
      case "$(readlink -f "$dev")" in
        /dev/dm-* | /dev/md*) [ "$state" != can ] || state="no it is on LVM, RAID or encryption, which are not there yet when this has to be done (only for the system disk)" ;;
      esac
    fi
    case "$state" in
      on) echo "  $dev (${type}, $at): the quotas are on"; [ "$type" != ext4 ] || disks="$disks $uuid" ;;
      can) echo "  $dev (${type}, $at): can have them"; disks="$disks $uuid"; off=1 ;;
      xfs)
        echo "  $dev (${type}, $at): needs the mount option prjquota"; xfs=1
        if [ "$at" = / ]; then echo "      → add rootflags=prjquota to GRUB_CMDLINE_LINUX in /etc/default/grub, run update-grub (or grub2-mkconfig), restart the server"
        else echo "      → add prjquota to the options of $at in /etc/fstab, restart the server (a remount does not turn it on)"; fi ;;
      *) echo "  $dev (${type}, $at): cannot have them: ${state#no }"; refused=1 ;;
    esac
  done
  [ -z "$refused" ] || quota_stop "nothing was changed: without quotas on every one of these disks a sandbox's disk limit stays a warning"
  disks=${disks# }
  if [ -z "$disks" ]; then
    [ -z "$xfs" ] || quota_stop "nothing was changed: do the above by hand"
    echo "Nothing to do."; exit 0
  fi

  # ext4: through the initramfs
  if command -v dracut >/dev/null || ! command -v update-initramfs >/dev/null || [ ! -f "$QUOTA_HOOKS" ]; then
    quota_stop "this system does not make its initramfs with initramfs-tools (Ubuntu 22.04, 24.04 and Debian do): nothing was changed"
  fi
  if grep -rqsE '^[^#]*GRUB_FORCE_PARTUUID=[^[:space:]]' "$QUOTA_GRUB/grub" "$QUOTA_GRUB/grub.d"; then
    quota_stop "this server starts without its initramfs (GRUB_FORCE_PARTUUID in $QUOTA_GRUB/grub.d): take that line out, run update-grub, then run this again. Nothing was changed"
  fi
  local hook=$QUOTA_INITRAMFS/hooks/$QUOTA_NAME step=$QUOTA_INITRAMFS/scripts/local-premount/$QUOTA_NAME kernel packages=''
  kernel=$(quota_next_kernel)
  if ! quota_module "$kernel"; then
    packages=$(quota_packages "$kernel" | paste -sd' ' -)
    [ -n "$packages" ] || quota_stop "the kernel $kernel has no module quota_v2, and apt knows no package with it: install a kernel that has it (Debian: linux-image-amd64 instead of linux-image-cloud-amd64), then run this again. Nothing was changed"
  elif [ -z "$off" ] && [ -x "$step" ] && [ "$(cat "$step")" = "$(quota_step "$disks")" ]; then
    echo "Nothing to do: the kernel $kernel has the module, and the step at the server's start is there."; exit 0
  fi

  echo "== What this does"
  [ -z "$packages" ] || echo "  - installs $packages: the kernel $kernel has no quota module (up to about 1 GB)"
  echo "  - adds a step to the server's start (update-initramfs), which turns the quotas on before the disks are mounted,"
  echo "    and off if a later kernel has no quota module"
  echo "  The disks themselves change only when you restart the server. Take a snapshot or a backup of it first."
  if [ -z "$yes" ]; then
    local answer=
    printf 'Go on? [y/N] '
    { read -r answer < /dev/tty; } 2>/dev/null || quota_stop "nobody to ask: run it in a terminal, or with --yes. Nothing was changed"
    case "$answer" in y|Y|yes) ;; *) echo "Nothing was changed."; exit 1 ;; esac
  fi

  if [ -n "$packages" ]; then
    echo "== Installing $packages"
    # needrestart would restart what uses an upgraded library, Docker among it: not here
    # shellcheck disable=SC2086 # one word per package
    { NEEDRESTART_SUSPEND=1 DEBIAN_FRONTEND=noninteractive apt-get update -qq &&
      NEEDRESTART_SUSPEND=1 DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends $packages >/dev/null; } ||
      quota_stop "apt-get could not install them (above): the quotas stay off"
    kernel=$(quota_next_kernel)
    quota_module "$kernel" || quota_stop "the kernel $kernel, which starts next, still has no module quota_v2: the quotas stay off"
  fi

  echo "== The step at the server's start"
  mkdir -p "${hook%/*}" "${step%/*}"
  quota_hook > "$hook"
  quota_step "$disks" > "$step"
  chmod 755 "$hook" "$step"
  # Every kernel's: an older one, started by hand, must be able to take the quotas off too
  update-initramfs -u -k all || quota_stop "update-initramfs failed (above). Do not restart the server before this script runs to its end: put right what it says, then run it again"
  local image inside
  for image in "$QUOTA_BOOT"/initrd.img-*; do
    [ -f "$image" ] || continue
    inside=$(lsinitramfs "$image")
    if [[ $inside != *"scripts/local-premount/$QUOTA_NAME"* || $inside != *sbin/tune2fs* || $inside != *sbin/e2fsck* ]] ||
      { [ "$image" = "$QUOTA_BOOT/initrd.img-$kernel" ] && [[ $inside != *quota_v2.ko* ]] && [ "$(modinfo -k "$kernel" -n quota_v2)" != '(builtin)' ]; }; then
      quota_stop "$image does not have the step. Do not restart the server before this script runs to its end"
    fi
  done
  echo
  echo "Ready. Restart the server when it suits you (sudo reboot): that start takes some seconds longer, and the sandboxes"
  echo "come back as after any restart. Then ./check-host.sh says under Disk whether the quotas are on."
  [ -z "$xfs" ] || echo "The XFS disk above needs its mount option before that restart."
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
