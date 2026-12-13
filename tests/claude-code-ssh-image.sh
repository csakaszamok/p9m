#!/usr/bin/env bash
# The claude-code-ssh image: key-only sshd for user agent, Docker socket and sudo for the agent, CLAUDE.md in place,
# keys read live from /p9m/authorized_keys. Needs docker and ssh on the host. BASE=<image> overrides the Dockerfile's FROM.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
image=${IMAGE:-p9m-claude-code-ssh:test}
work=$(mktemp -d)
cid=
cleanup() { [ -n "$cid" ] && docker rm -f "$cid" >/dev/null 2>&1 || true; rm -rf "$work"; }
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok: $*"; }

if [ -z "${SKIP_BUILD:-}" ]; then
  args=()
  [ -n "${BASE:-}" ] && args+=(--build-arg "BASE=$BASE")
  docker build "${args[@]}" "$root/images/claude-code-ssh" -t "$image"
fi

mkdir -p "$work/p9m"
ssh-keygen -q -t ed25519 -N '' -f "$work/p9m/ssh_host_ed25519_key"
ssh-keygen -q -t ed25519 -N '' -f "$work/client"
ssh-keygen -q -t ed25519 -N '' -f "$work/client2"
cp "$work/client.pub" "$work/p9m/authorized_keys"
printf '# Sandbox notes\nThe user is on another computer.\n' > "$work/p9m/CLAUDE.md"
chmod -R a+rX "$work/p9m"

cid=$(docker run -d -v "$work/p9m:/p9m:ro" -v /var/run/docker.sock:/var/run/docker.sock -p 127.0.0.1::22 "$image")
port=$(docker port "$cid" 22/tcp | head -n1 | sed 's/.*://')
echo "$(printf '[127.0.0.1]:%s' "$port") $(cut -d' ' -f1,2 "$work/p9m/ssh_host_ed25519_key.pub")" > "$work/known_hosts"

sshopts=(-o "UserKnownHostsFile=$work/known_hosts" -o StrictHostKeyChecking=yes -o BatchMode=yes -o IdentitiesOnly=yes -p "$port")
agent() { local key=$1; shift; ssh -i "$key" "${sshopts[@]}" agent@127.0.0.1 "$@"; }

# sshd takes a moment to come up
for _ in $(seq 1 30); do agent "$work/client" true 2>/dev/null && break; sleep 1; done
agent "$work/client" true || { docker logs "$cid" >&2; fail "cannot log in as agent"; }
ok "key login as agent"

v=$(agent "$work/client" docker version --format '{{.Server.Version}}') || fail "docker version"
[ -n "$v" ] || fail "docker version printed nothing"
ok "docker version: $v"

# A command over SSH, not a login shell (as the Claude desktop app starts its own): the image's PATH, not sshd's
agent "$work/client" 'command -v claude && command -v docker && docker ps' >/dev/null \
  || fail "claude or docker is not on a session's PATH: $(agent "$work/client" 'echo "$PATH"')"
case ":$(agent "$work/client" 'echo "$PATH"'):" in *:/home/agent/.local/bin:*) ;; *) fail "no ~/.local/bin on the PATH" ;; esac
ok "claude and docker on a session's PATH"

agent "$work/client" sudo -n true || fail "sudo -n true"
ok "sudo -n"

agent "$work/client" cat /etc/claude-code/CLAUDE.md > "$work/got.md"
cmp "$work/got.md" "$work/p9m/CLAUDE.md" || fail "CLAUDE.md differs"
ok "CLAUDE.md in place"

if ssh -i "$work/client" "${sshopts[@]}" root@127.0.0.1 true 2>/dev/null; then fail "root login worked"; fi
ok "root login refused"

if ssh -o PreferredAuthentications=password -o PubkeyAuthentication=no "${sshopts[@]}" agent@127.0.0.1 true 2>/dev/null; then
  fail "password auth worked"
fi
ok "password auth refused"

if agent "$work/client2" true 2>/dev/null; then fail "unknown key logged in"; fi
cat "$work/client2.pub" >> "$work/p9m/authorized_keys"
agent "$work/client2" true || fail "key added after start does not log in"
agent "$work/client" true || fail "first key stopped working"
ok "key added after start works without a restart"

echo "claude-code-ssh image: all checks passed"
