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
. /scripts/local
nl='
'
say() { echo "p9m-disk-quota: $*" > /dev/kmsg; }
for disk in $DISKS; do
  set +f; dev=
  if [ "$disk" = root ]; then
    # Waits for it, and puts a RAID or LVM together, as the start itself does after this
    name=$ROOT; DEV=
    local_device_setup "$ROOT" "root file system" false && dev=$DEV
  else
    # Another disk can come a little later
    name=UUID=$disk left=10
    until dev=$(resolve_device "$name") && [ -n "$dev" ]; do
      [ "$left" -gt 0 ] || break
      left=$((left - 1)); sleep 1
    done
  fi
  [ -n "$dev" ] || { say "$name is not there"; continue; }
  set -f # what the programs say goes into one line, as it is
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
# quota_has TEXT FEATURE: whether `tune2fs -l` names it
quota_has() { [[ " $(sed -n 's/^Filesystem features: *//p' <<< "$1") " == *" $2 "* ]]; }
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

# quota_images KERNEL: whether every kernel's initramfs has the step, and KERNEL's, the next one's, the module too.
# If not, it says what is wrong
quota_images() {
  local k image inside
  [ -s "$QUOTA_BOOT/initrd.img-$1" ] || { echo "the kernel $1, which starts next, has no initramfs ($QUOTA_BOOT/initrd.img-$1): is $QUOTA_BOOT full?"; return 1; }
  for k in "$QUOTA_BOOT"/vmlinuz-*; do
    k=${k##*/vmlinuz-}; image=$QUOTA_BOOT/initrd.img-$k
    [ -e "$image" ] || continue
    inside=$(lsinitramfs "$image" 2>/dev/null) || { echo "$image cannot be read"; return 1; }
    if [[ $inside != *"scripts/local-premount/$QUOTA_NAME"* || $inside != *sbin/tune2fs* || $inside != *sbin/e2fsck* ]]; then
      echo "$image does not have the step"; return 1
    fi
    if [ "$k" = "$1" ] && [[ $inside != *quota_v2.ko* ]] && [ "$(modinfo -k "$k" -n quota_v2 2>/dev/null)" != '(builtin)' ]; then
      echo "$image does not have the module quota_v2"; return 1
    fi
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
  grep -qs 'ghcr\.io/csakaszamok/p9m:' docker-compose.yml || quota_stop "run it in Purgatorium's folder, where its docker-compose.yml is"
  local c docker_root
  for c in docker findmnt; do command -v "$c" >/dev/null || quota_stop "$c is missing"; done
  if [ "$(docker info --format '{{.OperatingSystem}}' 2>/dev/null)" = 'Docker Desktop' ]; then quota_stop "Docker Desktop's disk cannot be prepared: this is for a Linux server"; fi
  docker_root=$(docker info --format '{{.DockerRootDir}}' 2>/dev/null) && [ -n "$docker_root" ] || quota_stop "Docker does not answer: start it, then run this again"

  # The file systems the sandboxes' files are on
  local folder dev type at options info state root_dev uuid here seen=' ' disks='' off='' xfs='' refused=''
  # Its folder may not be there yet
  here=$PWD/opt/sandboxes; until [ -d "$here" ]; do here=${here%/*}; done
  root_dev=$(findmnt -nrvo SOURCE /)
  echo "== The disks with the sandboxes' files"
  for folder in "$docker_root" "$docker_root/volumes" /var/lib/containerd "$here"; do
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
      case "$state:$(lsblk -dno TYPE "$dev" 2>/dev/null)" in
        no* | *:disk | *:part) ;;
        *) state="no it is on LVM, RAID or encryption, which are not there yet when this has to be done (only for the system disk)" ;;
      esac
      if [[ $state != no* ]] && grep -rqsE '^[[:space:]]*MODULES=("|)dep' "$QUOTA_INITRAMFS/initramfs.conf" "$QUOTA_INITRAMFS/conf.d"; then
        state="no the server's start does not know this disk so early (MODULES=dep in $QUOTA_INITRAMFS)"
      fi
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
  local hook=$QUOTA_INITRAMFS/hooks/$QUOTA_NAME step=$QUOTA_INITRAMFS/scripts/local-premount/$QUOTA_NAME kernel packages='' wrong
  # A disk of an earlier run that still has them keeps its place in the step: without it no later kernel could take them off
  for uuid in $(sed -n 's/^DISKS="\(.*\)"$/\1/p' "$step" 2>/dev/null); do
    case " $disks " in *" $uuid "*) continue ;; esac
    if [ "$uuid" = root ]; then dev=$root_dev; else dev=$(findfs "UUID=$uuid" 2>/dev/null) || continue; fi
    if quota_has "$(tune2fs -l "$dev" 2>/dev/null)" project; then disks="$disks $uuid"; fi
  done
  disks=$(printf '%s\n' $disks | sort -u | paste -sd' ' -)
  kernel=$(quota_next_kernel)
  if ! quota_module "$kernel"; then
    packages=$(quota_packages "$kernel" | paste -sd' ' -)
    [ -n "$packages" ] || quota_stop "the kernel $kernel has no module quota_v2, and apt knows no package with it: install a kernel that has it (Debian: linux-image-amd64 instead of linux-image-cloud-amd64), then run this again. Nothing was changed"
  elif [ -z "$off" ] && [ -x "$step" ] && [ "$(cat "$step")" = "$(quota_step "$disks")" ] && quota_images "$kernel" >/dev/null; then
    echo "Nothing to do: the kernel $kernel has the module, and the step at the server's start is there."; exit 0
  fi

  # The new kernel and its initramfs
  if [ -n "$packages" ] && [ "$(df -Pm "$QUOTA_BOOT" | awk 'NR == 2 { print $4 }')" -lt 300 ]; then
    quota_stop "$QUOTA_BOOT has less than 300 MB free, too little for another kernel: remove old ones (apt-get autoremove), then run this again. Nothing was changed"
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

  local dont='Do not restart the server before this script runs to its end: put right what it says, then run it again'
  if [ -n "$packages" ]; then
    echo "== Installing $packages"
    # needrestart would restart what uses an upgraded library, Docker among it: not here
    export NEEDRESTART_SUSPEND=1 DEBIAN_FRONTEND=noninteractive
    apt-get update -qq || quota_stop "apt-get update failed (above). Nothing was changed"
    # shellcheck disable=SC2086 # one word per package
    apt-get install -y -qq --no-install-recommends $packages >/dev/null || quota_stop "apt-get could not install them (above). $dont"
    kernel=$(quota_next_kernel)
    quota_module "$kernel" || quota_stop "the kernel $kernel, which starts next, still has no module quota_v2: the step was not made, and with this kernel there are no quotas"
  fi

  echo "== The step at the server's start"
  mkdir -p "${hook%/*}" "${step%/*}"
  quota_hook > "$hook"
  quota_step "$disks" > "$step"
  chmod 755 "$hook" "$step"
  # Every kernel's: an older one, started by hand, must be able to take the quotas off too
  update-initramfs -u -k all || quota_stop "update-initramfs failed (above). $dont"
  wrong=$(quota_images "$kernel") || quota_stop "$wrong. $dont"
  echo
  echo "Ready. Restart the server when it suits you (sudo reboot): that start takes some seconds longer, and the sandboxes"
  echo "come back as after any restart. Then ./check-host.sh says under Disk whether the quotas are on."
  [ -z "$xfs" ] || echo "The XFS disk above needs its mount option before that restart."
}

if [[ "${BASH_SOURCE[0]}" == "$0" ]]; then
  main "$@"
fi
