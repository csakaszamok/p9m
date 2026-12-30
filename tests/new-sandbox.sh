#!/usr/bin/env bash
# A new sandbox, made as the UI makes it, must come up: running in the list and in its details (not deep_sleep), its
# container not restarting, its files mounted as subpaths of one volume and by no path of the host, its app answering, and
# its containers listed, their logs shown and a terminal opened in one (through p9m-inner: on every runtime once, the rest
# is inner-reader.sh's). A fork bomb in it stops at a limit; on gvisor also one in an inner container, its inner networks
# take big packets, and a package installed in the sandbox is there after a sleep.
# Against a running stack (each runtime's workflow starts one; locally: docker compose up -d), as root or with docker access.
# Usage: P9M_TOKEN=… P9M_PASSWORD=… (ADMIN_LOGIN=on) [P9M_API=http://localhost:8081] [APP_BASE=http://localhost] bash tests/new-sandbox.sh
set -euo pipefail
# sbx, name_of, unnamed. sbx: a command in a sandbox, also in one that is a VM (qemu)
. "$(dirname "$0")/sandbox-exec.sh"
RED='\033[0;31m'; GREEN='\033[0;32m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo "---- $*"; }
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
: "${P9M_PASSWORD:?set P9M_PASSWORD to the ADMIN_PASSWORD of the stack}"
API=${P9M_API:-http://localhost:8081} APP=${APP_BASE:-http://localhost} DOMAIN=${HOST_DOMAIN:-lvh.me}
api() { curl -sf -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$@"; }

# The sandboxes this run made, by the names the server gave them
mine=''
cleanup() { local s; for s in $mine; do api -X DELETE "$API/sandboxes/$s" >/dev/null 2>&1 || true; done; }
trap cleanup EXIT
resp=$(curl -s -m 600 -w '\n%{http_code}' -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' \
  -d '{"template":"starter","create_inner_stack":true}' "$API/sandboxes") || true
code=${resp##*$'\n'} body=${resp%$'\n'*}
case "$code" in 201|4*) ;; *) unnamed "create ($code)";; esac
[ "$code" = 201 ] || fail "create answered $code: $body"
full=$(name_of "$body") || { unnamed "create"; fail "create gave no name"; }
mine=$full raw=${full#p9m-}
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
# gVisor's kernel dies at the container's limit, so there that one is higher, and the image sets lower ones inside:
# 3000 for the sandbox's own processes, and 3000 for each inner container
runtime=$(docker inspect -f '{{.HostConfig.Runtime}}' "$full")
want=4096; [ "$runtime" != gvisor ] || want=16384
limit=$(docker inspect -f '{{.HostConfig.PidsLimit}}' "$full")
[ "$limit" = "$want" ] && pass "its process limit is $want" || fail "its process limit is [$limit], not $want"
if [ "$runtime" = gvisor ]; then
  began=$(docker inspect -f '{{.State.StartedAt}}' "$full")
  app_answers() { # app_answers <tries>, 3 s apart
    local i
    for i in $(seq "$1"); do
      curl -sk -L --noproxy "*" -m 10 -H "Host: $raw-inner-http-echo-port5678.$DOMAIN" "$APP/" | grep -q hello && return 0
      sleep 3
    done
    return 1
  }
  # Stopped by the 3000 (the sandbox's own processes count in it), not by something else long before
  held() { # held <count> <where>
    [[ "$1" =~ ^[0-9]+$ ]] && [ "$1" -gt 2000 ] && [ "$1" -lt 3100 ] && pass "a fork bomb $2 stops at its limit ($1 processes)" || fail "a fork bomb $2: [$1] processes, not about 3000"
    # Docker starts a sandbox that died again, and then its app answers too
    [ "$(docker inspect -f '{{.State.Running}} {{.State.StartedAt}}' "$full")" = "true $began" ] || fail "the sandbox died of a fork bomb $2: $(docker inspect -f '{{.State.Status}}, started {{.State.StartedAt}}, not' "$full") $began"
    app_answers 20 && pass "its app still answers" || fail "its app stopped answering after a fork bomb $2"
  }
  # The inner shell dies when it cannot fork, which leaves room for the wc
  bomb='sh -c "i=0; while [ \$i -lt 6000 ]; do sleep 300 & echo >> /tmp/forks; i=\$((i+1)); done" 2>/dev/null; wc -l < /tmp/forks'
  held "$(timeout 300 docker exec "$full" sh -c "rm -f /tmp/forks; $bomb; pkill -x sleep; rm -f /tmp/forks" 2>/dev/null | head -n 1 | tr -d ' ' || true)" "from an exec"
  # Its processes end with the container
  held "$(timeout 300 docker exec "$full" docker run --rm ghcr.io/csakaszamok/alpine:3.22 sh -c "$bomb" 2>/dev/null | head -n 1 | tr -d ' ' || true)" "in an inner container without a limit"

  # Its inner networks take big packets (runtimes/gvisor.yaml; with the firewall on, as it is by default): Docker's default
  # one, and the app's own, which compose made. The way out of the sandbox takes 1500, and a download comes in through it whole
  app_net=$(docker exec "$full" docker inspect -f '{{range $k, $v := .NetworkSettings.Networks}}{{$k}}{{end}}' http-echo)
  for net in bridge "$app_net"; do
    out=$(timeout 120 docker exec "$full" docker run --rm --network "$net" ghcr.io/csakaszamok/alpine:3.22 sh -c \
      'ip link show eth0 | grep -o "mtu [0-9]*"; wget -T 60 -qO /tmp/f https://dl-cdn.alpinelinux.org/alpine/v3.22/main/x86_64/APKINDEX.tar.gz && tar -tzf /tmp/f | grep -x APKINDEX' 2>&1 || true)
    [ "$out" = $'mtu 65000\nAPKINDEX' ] && pass "its network $net takes packets of 65000 bytes, and a download arrives on it" || fail "its network $net, not of 65000 bytes, or no download on it: $out"
  done

  # What is installed in the sandbox itself is there after a sleep
  out=$(timeout 120 docker exec "$full" apk add tree 2>&1) || fail "apk add in the sandbox: $(tail -4 <<<"$out")"
  api -m 300 -o /dev/null -X POST "$API/sandboxes/$full/stop" || fail "putting it to sleep failed"
  for _ in $(seq 1 60); do [ "$(docker inspect -f '{{.State.Status}}' "$full")" != exited ] || break; sleep 3; done
  [ "$(docker inspect -f '{{.State.Status}}' "$full")" = exited ] || fail "it did not fall asleep"
  app_answers 80 || fail "a visit did not wake it"
  docker exec "$full" tree --version >/dev/null 2>&1 && pass "a package installed in it is there after a sleep" || fail "a package installed in it is gone after a sleep"
else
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
fi

# Deleted in the moment it was made (sysbox): its first process hears the stop from the start (init: true). Before, the
# signal was lost and the stop waited its whole grace period, 3 minutes
if [ "$runtime" = sysbox-runc ]; then
  # idle_timeout of its own: never a ready one from a pool (SANDBOX_POOL), whose first process has long started
  made=$(api -m 600 -d '{"template":"starter","create_inner_stack":false,"idle_timeout":"7h"}' "$API/sandboxes") || { unnamed "the create of a sandbox to delete at once"; fail "creating a sandbox to delete at once failed"; }
  early=$(name_of "$made") || { unnamed "the create of a sandbox to delete at once"; fail "its create gave no name"; }
  mine="$mine $early"
  t0=$(date +%s)
  api -m 600 -o /dev/null -X DELETE "$API/sandboxes/$early" || fail "deleting $early failed"
  took=$(($(date +%s) - t0))
  [ "$took" -lt 60 ] && pass "a sandbox deleted right after its create is gone in $took s" || fail "a sandbox deleted right after its create took $took s: its stop waited for the kill"
else
  info "NOT CHECKED here: a sandbox deleted right after its create (only sysbox's runtime file has init: true, not the one on $runtime)"
fi

if [ "$runtime" = sysbox-runc ] || [ "$runtime" = gvisor ]; then
  # p9m-executor killed while a new sandbox has its extra CPU weight: the next one takes it back
  # Its name is in no answer while it is being made (and that answer is lost with the executor): it is the sandbox
  # container that appears during this create. This script's steps have the server to themselves (they kill it)
  sandboxes() { docker ps -a --filter label=p9m.managed=true --filter label=p9m.owner=admin --format '{{.Names}}' | sort; }
  before=$(sandboxes) killed=''
  trap 'docker compose up -d --wait p9m-executor >/dev/null 2>&1 || true; cleanup' EXIT
  api -m 600 -o /dev/null -d '{"template":"empty","idle_timeout":"7h"}' "$API/sandboxes" >/dev/null 2>&1 & creating=$!
  for _ in $(seq 1 300); do
    if [ -z "$killed" ]; then
      new=$(comm -13 <(echo "$before") <(sandboxes))
      # Only one new one is taken for ours, never one of several
      if [ "$(wc -w <<<"$new")" = 1 ]; then killed=$new; mine="$mine $killed"; fi
    fi
    [ -z "$killed" ] || [ "$(shares "$killed")" != 4096 ] || break
    sleep 0.1
  done
  docker compose kill p9m-executor >/dev/null 2>&1
  [ -n "$killed" ] || { unnamed "the create the executor was killed under"; fail "no new sandbox container appeared during that create"; }
  [ "$(shares "$killed")" = 4096 ] || fail "the executor was not killed in time: $killed has $(shares "$killed") CPU shares"
  wait "$creating" || true
  docker compose up -d --wait p9m-executor >/dev/null 2>&1 || fail "p9m-executor did not start again"
  usual_weight "$killed"
else
  info "NOT CHECKED here: p9m-executor killed while a new sandbox starts (tried on sysbox and gVisor, not on $runtime)"
fi
