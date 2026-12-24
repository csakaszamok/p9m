#!/usr/bin/env bash
# The claude-code-ssh image: key-only sshd for user agent, Docker socket and sudo for the agent, CLAUDE.md in place,
# keys read live from /p9m/authorized_keys, the mounted project's root-owned files made agent's (no symlink followed,
# another uid's files left alone, a file that cannot be changed not stopping sshd).
# Needs docker and ssh on the host. BASE=<image> overrides the Dockerfile's FROM.
set -euo pipefail

root=$(cd "$(dirname "$0")/.." && pwd)
image=${IMAGE:-p9m-claude-code-ssh:test}
work=$(mktemp -d)
cid=
cleanup() {
  [ -n "$cid" ] && docker rm -f "$cid" >/dev/null 2>&1 || true
  # The project files are root's or agent's now: back to whoever runs this, so that they can be removed
  docker run --rm --entrypoint chown -v "$work:/w" "$image" -hR "$(id -u):$(id -g)" /w >/dev/null 2>&1 || true
  rm -rf "$work"
}
trap cleanup EXIT

fail() { echo "FAIL: $*" >&2; exit 1; }
ok() { echo "ok: $*"; }

if [ -z "${SKIP_BUILD:-}" ]; then
  args=()
  [ -n "${BASE:-}" ] && args+=(--build-arg "BASE=$BASE")
  docker build "${args[@]}" "$root/images/claude-code-ssh" -t "$image"
fi

mkdir -p "$work/p9m" "$work/project/sub" "$work/project/pgdata" "$work/project/ro" "$work/outside"
# The sandbox's project as root left it: a file and a folder of root's, and a symlink that points out of the project;
# a database's data folder of uid 999; a folder mounted read-only below it (chown fails there)
echo old > "$work/project/sub/file.txt"
echo data > "$work/project/pgdata/PG_VERSION"
echo locked > "$work/project/ro/file.txt"
echo untouched > "$work/outside/target.txt"
ln -s "/outside/target.txt" "$work/project/link"
ssh-keygen -q -t ed25519 -N '' -f "$work/p9m/ssh_host_ed25519_key"
ssh-keygen -q -t ed25519 -N '' -f "$work/client"
ssh-keygen -q -t ed25519 -N '' -f "$work/client2"
cp "$work/client.pub" "$work/p9m/authorized_keys"
printf '# Sandbox notes\nThe user is on another computer.\n' > "$work/p9m/CLAUDE.md"
chmod -R a+rX "$work/p9m"

# Root-owned from the container's point of view, whoever runs this test: chowned in a throwaway container first
docker run --rm --entrypoint sh -v "$work/project:/project" -v "$work/outside:/outside" "$image" \
  -c 'chown -hR 0:0 /project /outside && chown -R 999:999 /project/pgdata && chmod 700 /project/pgdata'
cid=$(docker run -d -v "$work/p9m:/p9m:ro" -v "$work/project:/home/agent/project" -v "$work/project/ro:/home/agent/project/ro:ro" \
  -v "$work/outside:/outside" -v /var/run/docker.sock:/var/run/docker.sock -p 127.0.0.1::22 "$image")
port=$(docker port "$cid" 22/tcp | sed -n '1s/.*://p')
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

# The project's root-owned file and folder are agent's after the start: a session edits them without sudo
agent "$work/client" 'echo new > ~/project/sub/file.txt && touch ~/project/sub/added && mkdir ~/project/sub/dir' \
  || fail "agent cannot edit root's project files: $(agent "$work/client" 'ls -laR ~/project')"
[ "$(agent "$work/client" 'cat ~/project/sub/file.txt')" = new ] || fail "the edit did not stick"
ok "root's project file and folder are agent's"
# The symlink itself is agent's; what it points at (out of the project) is not followed
[ "$(agent "$work/client" 'stat -c %U ~/project/link')" = agent ] || fail "the symlink in the project is not agent's"
[ "$(agent "$work/client" 'stat -c %U /outside/target.txt /outside')" = "$(printf 'root\nroot')" ] || fail "chown followed the symlink out of the project"
[ "$(cat "$work/outside/target.txt")" = untouched ] || fail "the symlink's target changed"
ok "a symlink pointing out of the project is not followed"
# Another uid's files are not root's: left as they are (a database in the project keeps working)
[ "$(agent "$work/client" 'sudo stat -c %u /home/agent/project/pgdata /home/agent/project/pgdata/PG_VERSION')" = "$(printf '999\n999')" ] \
  || fail "the uid 999 folder was taken over"
ok "a folder of uid 999 keeps its owner"
# The read-only folder: chown failed there, and sshd came up all the same (the logins above)
[ "$(agent "$work/client" 'stat -c %u ~/project/ro/file.txt')" = 0 ] || fail "the file on the read-only mount changed owner"
if docker logs "$cid" 2>&1 | grep 'p9m: some project files kept their owner' >/dev/null; then
  ok "a file chown cannot change does not stop the start (said in the log)"
else
  # The read-only bind is another file system here (-xdev did not go in): chown was not tried
  ok "the read-only mount was not walked (-xdev); the start went on"
fi
grep -q 'kept their owner' "$root/images/claude-code-ssh/entrypoint.sh" || fail "the entrypoint's chown can stop the start"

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

# An RSA key under 2048 bits, also when it is in the file
ssh-keygen -q -t rsa -b 1024 -N '' -f "$work/short"
ssh-keygen -q -t rsa -b 2048 -N '' -f "$work/rsa"
cat "$work/short.pub" "$work/rsa.pub" >> "$work/p9m/authorized_keys"
agent "$work/rsa" true || fail "a 2048 bit RSA key does not log in"
# The client's own minimum is lowered, so that it offers the key and it is sshd that refuses it, for its length
if agent "$work/short" -v -o RequiredRSASize=1024 true 2>"$work/ssh.log"; then fail "a 1024 bit RSA key logged in"; fi
grep -q "Offering public key: $work/short " "$work/ssh.log" || { cat "$work/ssh.log" >&2; fail "ssh did not offer the 1024 bit key"; }
# Into a file first: grep -q ends at the first match, and what still writes into the pipe then fails (pipefail)
docker logs "$cid" > "$work/sshd.log" 2>&1
grep -q 'refusing RSA key: Invalid key length' "$work/sshd.log" || { cat "$work/sshd.log" >&2; fail "sshd did not refuse the 1024 bit key for its length"; }
docker exec "$cid" /usr/sbin/sshd -T > "$work/sshd.conf"
grep -qix 'requiredrsasize 2048' "$work/sshd.conf" || fail "sshd takes RSA keys under 2048 bits"
ok "RSA from 2048 bits only"

echo "claude-code-ssh image: all checks passed"
