ARG BASE
FROM $BASE
ARG FAST=
# MEASUREMENT ONLY. keys: only an ed25519 host key; logind: started when something asks for it, not at every boot;
# early: SSH and the tunnel do not wait for the machine's other first steps; masked: what only a new image needs, not run at a boot
# updated: nothing to update at the first boot, so ldconfig, sysusers, the journal's catalog are not run; mods: no modprobe
RUN has() { case ",$FAST," in *",$1,"*) return 0;; esac; return 1; }; set -e; \
  if has keys; then sed -i 's/ed25519 rsa ecdsa/ed25519/' /p9m/ssh-keys.sh; sed -i '/^HostKey .*_\(rsa\|ecdsa\)_key/d' /p9m/sshd-p9m.conf; fi; \
  if has logind; then rm -f /usr/lib/systemd/system/multi-user.target.wants/systemd-logind.service /etc/systemd/system/multi-user.target.wants/systemd-logind.service; fi; \
  if has mods; then sed -i 's/systemd-modules-load.service; do/systemd-modules-load.service modprobe@drm.service modprobe@efi_pstore.service modprobe@fuse.service modprobe@configfs.service modprobe@dm_mod.service modprobe@loop.service; do/' /p9m/entrypoint.sh; grep -q modprobe@drm /p9m/entrypoint.sh; fi; \
  if has early; then for u in p9m-frpc p9m-ssh-keys; do sed -i 's/^\[Unit\]$/[Unit]\nDefaultDependencies=no/' /p9m/units/$u.service; done; \
    mkdir -p /etc/systemd/system/ssh.service.d; printf '[Unit]\nDefaultDependencies=no\n' > /etc/systemd/system/ssh.service.d/early.conf; fi; \
  if has masked; then sed -i 's/systemd-modules-load.service modprobe@drm/systemd-modules-load.service systemd-sysusers.service systemd-journal-catalog-update.service ldconfig.service systemd-update-done.service modprobe@drm/' /p9m/entrypoint.sh; grep -q systemd-update-done /p9m/entrypoint.sh; fi; \
  if has updated; then touch /usr /etc/.updated /var/.updated; fi; \
  ls -l /etc/.updated /var/.updated /usr/lib/systemd/system/multi-user.target.wants || true; grep -rl pam_systemd /etc/pam.d || echo "no pam_systemd"
