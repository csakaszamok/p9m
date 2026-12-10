# Sourced by the end-to-end scripts: a command in a sandbox, as `docker exec` runs one, whatever its runtime.
# Under qemu the sandbox is a VM: `docker exec` lands next to QEMU, and the container's p9m.exec label names the command
# that reaches the guest (p9m-vm-exec), as Purgatorium itself does (services/docker.ts).

# The command that reaches into the sandbox; empty when `docker exec` itself does
exec_via() {
  local via
  via=$(docker inspect -f '{{index .Config.Labels "p9m.exec"}}' "$1" 2>/dev/null || true)
  [ "$via" = '<no value>' ] && via=
  echo "$via"
}

# is_vm SANDBOX: its sandbox is a VM (qemu)
is_vm() { [ -n "$(exec_via "$1")" ]; }

# sbx [-i] SANDBOX CMD...: as `docker exec [-i] SANDBOX CMD...`; -i passes stdin
sbx() {
  local i=() via
  if [ "$1" = -i ]; then i=(-i); shift; fi
  via=$(exec_via "$1")
  if [ -n "$via" ]; then docker exec "${i[@]}" "$1" "$via" "${i[@]}" -- "${@:2}"
  else docker exec "${i[@]}" "$@"; fi
}
