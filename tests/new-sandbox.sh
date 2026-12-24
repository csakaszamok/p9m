#!/usr/bin/env bash
# A new sandbox, made as the UI makes it, must come up: running in the list and in its details (not deep_sleep), its
# container not restarting, its files mounted as subpaths of one volume and by no path of the host, its app answering, and
# its containers listed, their logs shown and a terminal opened in one (through p9m-inner: on every runtime once, the rest
# is inner-reader.sh's).
# Against a running stack (sysbox.yml starts one; locally: docker compose up -d), as root or with docker access.
# Usage: P9M_TOKEN=… P9M_PASSWORD=… (ADMIN_LOGIN=on) [P9M_API=http://localhost:8081] [APP_BASE=http://localhost] bash tests/new-sandbox.sh
set -euo pipefail
# sbx: a command in a sandbox, also in one that is a VM (qemu)
. "$(dirname "$0")/sandbox-exec.sh"
RED='\033[0;31m'; GREEN='\033[0;32m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
: "${P9M_PASSWORD:?set P9M_PASSWORD to the ADMIN_PASSWORD of the stack}"
API=${P9M_API:-http://localhost:8081} APP=${APP_BASE:-http://localhost} DOMAIN=${HOST_DOMAIN:-lvh.me}
api() { curl -sf -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$@"; }

raw="ns$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"
resp=$(curl -s -m 600 -w '\n%{http_code}' -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' \
  -d "{\"name\":\"$raw\",\"template\":\"starter\",\"create_inner_stack\":true}" "$API/sandboxes")
code=${resp##*$'\n'} body=${resp%$'\n'*}
full=p9m-$raw
trap 'api -X DELETE "$API/sandboxes/$full" >/dev/null 2>&1 || true' EXIT
[ "$code" = 201 ] || fail "create answered $code: $body"
full=$(jq -r .name <<<"$body")
[ -n "$full" ] && [ "$full" != null ] || fail "create gave no name"
pass "created $full"

# While it starts it goes before the others (cpu_shares 4096); then it weighs as much as one that was never given any
shares() { docker inspect -f '{{.HostConfig.CpuShares}}' "$1" 2>/dev/null || echo none; }
usual_weight() { # usual_weight <container>: waits until its weight is the usual one again
  local id file weight='' now i
  id=$(docker inspect -f '{{.Id}}' "$1") file=/sys/fs/cgroup/system.slice/docker-$id.scope/cpu.weight
  for i in $(seq 1 90); do now=$(shares "$1"); [ "$now" = 4096 ] || break; sleep 1; done
  [ "$now" = 1024 ] || [ "$now" = 2598 ] || fail "$1 has $now CPU shares"
  if [ -r "$file" ]; then weight=$(cat "$file"); [ "$weight" = 100 ] || fail "$1 has a CPU weight of $weight with $now shares, not the usual 100"; fi
  pass "$1 has the usual CPU weight (${now} shares${weight:+, weight $weight})"
}
usual_weight "$full"

# Up, and staying up: a sandbox whose mounts point nowhere restarts every few seconds
sleep 30
restarts=$(docker inspect -f '{{.RestartCount}}' "$full")
[ "$restarts" = 0 ] && pass "the sandbox container has not restarted" || fail "the sandbox container restarted $restarts times: $(docker logs --tail 5 "$full" 2>&1)"
# Its files: subpaths of the volume of opt/sandboxes, none a path of the host. Docker makes no missing one: the container
# would not run
ids=$(docker ps -aq --filter "label=com.docker.compose.project=$full")
binds=$(docker inspect -f '{{range .Mounts}}{{if eq .Type "bind"}}{{$.Name}}:{{.Source}} {{end}}{{end}}' $ids)
[ -z "${binds//[[:space:]]/}" ] && pass "none of its containers mounts a path of the host" || fail "mounted from the host: $binds"
files=$(docker inspect "$full" | jq -r '.[0].HostConfig.Mounts[]? | select(.VolumeOptions.Subpath) | .VolumeOptions.Subpath')
for f in instance-name authorized_keys ssh-host-keys; do
  grep -qE "^[^/]+/$full/$f$" <<<"$files" || fail "$f is not mounted from the volume of opt/sandboxes: $files"
done
given=$(sbx "$full" cat /etc/instance/name 2>/dev/null || true)
[ "$given" = "$raw" ] && pass "its files are in it, each as a subpath of the volume" || fail "/etc/instance/name in it is [$given]"

list=$(api "$API/sandboxes" | jq -r --arg n "$full" '.[] | select(.name == $n) | .status')
[ "$list" = running ] && pass "the list says running" || fail "the list says [$list]"
detail=$(api "$API/sandboxes/$full" | jq -r .status)
[ "$detail" = running ] && pass "its details say running" || fail "its details say [$detail]"
ms=$(api "$API/sandboxes/$full" | jq -r '.created_in_ms // empty')
[[ "$ms" =~ ^[0-9]+$ ]] && [ "$ms" -gt 0 ] && pass "its details say how long the create took (${ms} ms)" || fail "no created_in_ms in its details [$ms]"

answers=
for i in $(seq 1 40); do
  if curl -sk -L --noproxy "*" -m 5 -H "Host: $raw-inner-http-echo-port5678.$DOMAIN" "$APP/" | grep -q hello; then answers=1; break; fi
  sleep 3
done
[ -n "$answers" ] && pass "its app answers" || fail "its app never answered"

# Its own Docker, asked through p9m-inner
mark=$((100000 + RANDOM))
sbx "$full" docker run -d --name marks ghcr.io/csakaszamok/alpine:3.22 sh -c "echo line-$mark; exec sleep 86400" >/dev/null || fail "no container could be started in it"
list=$(api -m 30 "$API/sandboxes/$full/containers") || fail "its containers are not listed"
jq -e '.containers | any(.name == "marks" and .state == "running")' <<<"$list" >/dev/null && pass "its containers are listed" || fail "its containers: $(head -c 300 <<<"$list")"
log=$(curl -sN -m 10 -H "Authorization: Bearer $P9M_TOKEN" "$API/sandboxes/$full/logs/stream" || true)
grep -q "line-$mark" <<<"$log" && pass "its containers' logs are shown" || fail "its containers' logs: $(head -c 300 <<<"$log")"
# A terminal is a browser session's only
cookie=$(curl -s -m 30 -D - -o /dev/null -H "Origin: $API" --data-urlencode "username=admin" --data-urlencode "password=$P9M_PASSWORD" "$API/login" \
  | tr -d '\r' | sed -n 's/^[Ss]et-[Cc]ookie: \(p9m_session=[^;]*\).*/\1/p' | head -1 || true)
[ -n "$cookie" ] || fail "no session from POST /login (ADMIN_LOGIN=on, P9M_PASSWORD?)"
out=$(docker compose exec -T p9m node -e "$(cat "$(dirname "$0")/terminal-client.cjs")" "$API" "$full" marks "$mark" 1 <<<"$cookie" 2>&1) || fail "a terminal in its container: $out"
grep -q '^READY$' <<<"$out" && pass "a terminal opens in its container (a key's echo: $(sed -n 's/^ECHO //p' <<<"$out") ms)" || fail "a terminal in its container: $out"

# A fork bomb stays in its sandbox: the process limit holds, the sandbox and its app live on
limit=$(docker inspect -f '{{.HostConfig.PidsLimit}}' "$full")
[ "$limit" = 4096 ] && pass "its process limit is 4096" || fail "its process limit is [$limit]"
# (the inner shell dies when it cannot fork: it counts into a file)
started=$(sbx "$full" sh -c 'rm -f /tmp/forks; sh -c "i=0; while [ \$i -lt 6000 ]; do sleep 60 & echo >> /tmp/forks; i=\$((i+1)); done" 2>/dev/null; wc -l < /tmp/forks; pkill -x sleep; rm -f /tmp/forks' 2>/dev/null | head -n 1 || true)
if is_vm "$full"; then
  # A VM (qemu): the container's limit counts QEMU's own processes, not the guest's. The guest has a kernel of its own,
  # so the bomb uses up only the VM's: what matters is that the sandbox and its app live on (below)
  [ -n "$started" ] && pass "a fork bomb ran in its VM, not on the host ($started processes)" || fail "the fork bomb in its VM gave no count"
else
  [ -n "$started" ] && [ "$started" -lt 6000 ] && pass "a fork bomb stops at the limit ($started processes)" || fail "6000 processes started in the sandbox [$started]"
fi
curl -sk -L --noproxy "*" -m 10 -H "Host: $raw-inner-http-echo-port5678.$DOMAIN" "$APP/" | grep -q hello && pass "its app still answers" || fail "its app stopped answering after the fork bomb"

# Deleted in the moment it was made (sysbox): its first process hears the stop from the start (init: true). Before, the
# signal was lost and the stop waited its whole grace period, 3 minutes
if [ "$(docker inspect -f '{{.HostConfig.Runtime}}' "$full")" = sysbox-runc ]; then
  early="p9m-es$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  trap 'api -X DELETE "$API/sandboxes/$full" >/dev/null 2>&1 || true; api -X DELETE "$API/sandboxes/$early" >/dev/null 2>&1 || true' EXIT
  api -m 600 -o /dev/null -d "{\"name\":\"${early#p9m-}\",\"template\":\"starter\",\"create_inner_stack\":false}" "$API/sandboxes" || fail "creating $early failed"
  t0=$(date +%s)
  api -m 600 -o /dev/null -X DELETE "$API/sandboxes/$early" || fail "deleting $early failed"
  took=$(($(date +%s) - t0))
  [ "$took" -lt 60 ] && pass "a sandbox deleted right after its create is gone in $took s" || fail "a sandbox deleted right after its create took $took s: its stop waited for the kill"

  # p9m-executor killed while a new sandbox has its extra CPU weight: the next one takes it back
  s='' killed="p9m-ek$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  trap 'docker compose up -d --wait p9m-executor >/dev/null 2>&1 || true; for s in "$full" "$early" "$killed"; do api -X DELETE "$API/sandboxes/$s" >/dev/null 2>&1 || true; done' EXIT
  api -m 600 -o /dev/null -d "{\"name\":\"${killed#p9m-}\",\"template\":\"empty\"}" "$API/sandboxes" >/dev/null 2>&1 & creating=$!
  for _ in $(seq 1 300); do [ "$(shares "$killed")" != 4096 ] || break; sleep 0.1; done
  docker compose kill p9m-executor >/dev/null 2>&1
  [ "$(shares "$killed")" = 4096 ] || fail "the executor was not killed in time: $killed has $(shares "$killed") CPU shares"
  wait "$creating" || true
  docker compose up -d --wait p9m-executor >/dev/null 2>&1 || fail "p9m-executor did not start again"
  usual_weight "$killed"
fi
