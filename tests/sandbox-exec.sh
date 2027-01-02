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

# A new sandbox is named by Purgatorium: a create sends no name, and a script takes it from the answer and derives the
# rest from it. What a script removes is only what it gathered this way, never what a pattern matches.
# name_of ANSWER: the full name (p9m-...) in a create's answer; nothing, and status 1, when it has none
name_of() {
  local n
  n=$(grep -o '"name":"p9m-[a-z0-9-]*"' <<<"$1" | head -1 | cut -d'"' -f4 || true)
  [ -n "$n" ] && echo "$n"
}
# unnamed WHAT: a create whose answer did not come, or has no name
unnamed() { echo "WARNING: $1: no name in the create's answer, so a sandbox may be left on this server" >&2; }

# start_example SANDBOX NAME VARIABLE=VALUE: docs/examples/NAME started in the sandbox, as its first lines say
start_example() {
  local i
  for i in $(seq 1 60); do sbx "$1" docker info >/dev/null 2>&1 && break; sleep 2; done
  sbx -i "$1" sh -c "mkdir -p /root/$2 && cd /root/$2 && cat > compose.yaml && env '$3' docker compose up -d" < "$(dirname "${BASH_SOURCE[0]}")/../docs/examples/$2/compose.yaml" 2>&1
}
