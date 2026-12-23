#!/usr/bin/env bash
# ONLY ON test/foxglove-016. From the released v0.25.1 (foxglove 0.15.0) to this checkout with foxglove 0.16.0: a sysbox and a
# sysbox-vm sandbox with containers, data and an RSA host key. The stack must not run yet; .env is there.
set -euo pipefail
OLD_TAG=v0.25.1 D=lvh.me API=http://localhost:8081
pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; tail -30 "$W/events" 2>/dev/null || true; for c in "${S:-x}" "${V:-x}"; do echo "== $c $(docker inspect -f '{{json .State}}' "$c" 2>&1)"; docker logs --tail 6 "$c" 2>&1 | cut -c1-200; done; docker compose logs --no-color --no-log-prefix p9m-executor 2>&1 | grep -v ' first ' | tail -22 | cut -c1-300 || true; docker compose logs --no-color --no-log-prefix docker-filter | grep ' refused ' | tail -4 || true; exit 1; }
W=$(mktemp -d); raw="ug$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"
S="p9m-${raw}s" V="p9m-${raw}v"
api() { # api <status> <METHOD> <path> [body]
  local code; code=$(curl -s -m 600 -o "$W/body" -w '%{http_code}' -X "$2" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' ${4:+-d "$4"} "$API$3" || true)
  [ "$code" = "$1" ] || fail "$2 $3: $code instead of $1: $(head -c 600 "$W/body")"
}
wait_for() { local n=$1 what=$2 end; end=$((SECONDS + n)); shift 2; until "$@" >/dev/null 2>&1; do [ "$SECONDS" -lt "$end" ] || fail "$what: not within $n s"; sleep 2; done; }
api_up() { curl -sf -m 5 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$API/sandboxes"; }
image() { docker inspect -f '{{.Config.Image}}' "$1"; }
state() { docker inspect -f '{{.State.Status}}' "$1" 2>/dev/null; }
is() { [ "$($2 "$1")" = "$3" ]; }
vm_up() { [[ "$(docker exec "$1" systemctl is-system-running 2>/dev/null || true)" =~ ^(running|degraded)$ ]]; }
app() { curl -s -m 5 -H "Host: ${raw}s-inner-http-echo-port5678.$D" http://localhost/ | grep -q hello; }
# try_ssh <sandbox> <rsa|ed25519> <StrictHostKeyChecking> <command...>: only a host key of that kind, checked against its own known_hosts
try_ssh() {
  local n=$1 kind=$2 strict=$3 alg=ssh-ed25519; shift 3; [ "$kind" = ed25519 ] || alg=rsa-sha2-512,rsa-sha2-256
  ssh -i "$W/key" -o IdentitiesOnly=yes -o BatchMode=yes -o HostKeyAlgorithms=$alg -o StrictHostKeyChecking="$strict" -o UserKnownHostsFile="$W/known-$n-$kind" -o ConnectTimeout=20 \
    -o ProxyCommand="openssl s_client -quiet -connect 127.0.0.1:443 -servername %h" "root@${n#p9m-}-shell-tcp.$D" "$@"
}
kept_runs() { [ "$(docker exec "$S" docker inspect -f '{{.State.Running}}' keeper)" = true ]; }
data() { docker exec "$S" sh -c 'cat /root/kept; docker run --rm -v kept:/d ghcr.io/csakaszamok/alpine:3.22 cat /d/file' 2>&1 | tr '\n' ' '; }

R=ghcr.io/csakaszamok/p9m
docker pull -q "$R:${OLD_TAG#v}" >/dev/null; docker tag "$R:${OLD_TAG#v}" "$R:upgrade-old"
docker compose build -q
git fetch -q --depth=1 origin tag "$OLD_TAG"; git show "$OLD_TAG:docker-compose.yml" > .upgrade-compose.yml
old() { P9M_VERSION=upgrade-old docker compose -f .upgrade-compose.yml -f tests/compose/hostname-not-id.yml -f tests/compose/loopback-443.yml "$@"; }
old up -d --wait >"$W/up" 2>&1 || { sleep 10; old down; old up -d --wait; }
wait_for 180 "the API of $OLD_TAG" api_up

ssh-keygen -q -t ed25519 -N '' -C "$raw" -f "$W/key"
api 201 POST /ssh-keys "$(jq -nc --arg k "$(cat "$W/key.pub")" --arg n "$raw" '{key: $k, name: $n}')"
api 201 POST /sandboxes "{\"name\":\"${raw}s\",\"runtime\":\"sysbox\",\"template\":\"starter\",\"idle_timeout\":\"3h\"}"
api 201 POST /sandboxes "{\"name\":\"${raw}v\",\"runtime\":\"sysbox-vm\",\"template\":\"empty\",\"idle_timeout\":\"3h\"}"
wait_for 300 "the app under $OLD_TAG" app; wait_for 240 "the machine under $OLD_TAG" vm_up "$V"
echo "MEASURE: before: $(image "$S") $(image "$V")"
[[ "$(image "$S")$(image "$V")" != *0.16.0* ]] || fail "$OLD_TAG made them with 0.16.0 already"
docker exec "$S" sh -c 'echo root-kept > /root/kept; docker volume create kept >/dev/null
  docker run --rm -v kept:/d ghcr.io/csakaszamok/alpine:3.22 sh -c "echo volume-kept > /d/file"
  docker run -d --restart unless-stopped --name keeper -v kept:/d ghcr.io/csakaszamok/alpine:3.22 sh -c "echo start >> /d/starts; exec sleep 100000"' >/dev/null 2>&1 || fail "a container and a volume in $S"
[ "$(data)" = "root-kept volume-kept " ] || fail "its data: $(data)"
docker exec "$V" sh -ec 'echo etc-kept > /etc/p9m-kept; apt-get update -qq; DEBIAN_FRONTEND=noninteractive apt-get install -y -qq tree >/dev/null' || fail "a package in $V"
OLD_ID=$(docker exec "$V" cat /etc/machine-id)
for n in "$S" "$V"; do for k in rsa ed25519; do
  wait_for 90 "SSH to $n under $OLD_TAG, its $k key" try_ssh "$n" $k accept-new true
  [ -s "$W/known-$n-$k" ] || fail "no $k key in known_hosts of $n"
done; done
pass "$OLD_TAG: both take SSH, with an RSA and an ed25519 host key; containers and data are in place"

# As on a server in use: without a session for each container Sablier stops the sandbox when it is restarted
sessions() {
  old exec -T p9m node -e 'fetch("http://sablier:10000/metrics").then(r=>r.text()).then(t=>console.log(t.split("\n").filter(l=>l.startsWith("sablier_session_expires_at")&&l.includes(`group="${process.argv[1]}"`)).map(l=>/instance="([^"]*)"/.exec(l)[1]).join("\n")))' "$1" 2>/dev/null | sort || true
}
all_sessions() { [ "$(sessions "$1")" = "$(docker ps -a --filter "label=com.docker.compose.project=$1" --format '{{.Names}}' | sort)" ]; }
for n in "$S" "$V"; do wait_for 180 "a session for every container of $n" all_sessions "$n"; done
docker events --filter type=container --filter event=die --filter event=start --format '{{.TimeNano}} {{.Action}} {{.Actor.Attributes.name}} {{.Actor.Attributes.exitCode}}' > "$W/events" &
trap 'kill %1 2>/dev/null || true' EXIT

since=$(date -u +%Y-%m-%dT%H:%M:%SZ); t=$SECONDS
docker compose up -d --remove-orphans >"$W/up" 2>&1 || { cat "$W/up"; fail "docker compose up -d of this checkout"; }
done_() { docker compose logs --no-color --since "$since" p9m-executor 2>/dev/null | grep -q '\[subpaths\] done: '; }
wait_for 900 "the round that makes each sandbox anew" done_
wait_for 120 "the API after the upgrade" api_up
echo "MEASURE: $(docker compose logs --no-color --no-log-prefix p9m-executor 2>/dev/null | grep '\[subpaths\] done')"
for n in "$S" "$V"; do wait_for 90 "$n runs after the upgrade" is "$n" state running; done
[ "$(image "$S")" = ghcr.io/csakaszamok/foxglove:0.16.0-sysbox ] && [ "$(image "$V")" = ghcr.io/csakaszamok/foxglove:0.16.0-sysbox-vm ] && pass "both run foxglove 0.16.0" || fail "the images: $(image "$S") $(image "$V")"
wait_for 240 "the machine after the upgrade" vm_up "$V"
wait_for 180 "the app answers after the upgrade" app
echo "MEASURE: from docker compose up to both back: $((SECONDS - t)) s; the machine is $(docker exec "$V" systemctl is-system-running 2>&1 || true)"
docker exec "$S" pgrep -x s6-svscan >/dev/null && ! docker exec "$S" pgrep -f supervisord >/dev/null && pass "$S runs its programs under s6" || fail "no s6 in $S"
check() { # check <when>
  for n in "$S" "$V"; do for k in rsa ed25519; do wait_for 90 "$1: SSH to $n with the known_hosts of before ($k)" try_ssh "$n" $k yes true; done; done
  pass "$1: SSH to both with the known_hosts of before, RSA and ed25519"
  wait_for 60 "$1: the container with a restart policy runs" kept_runs
  [ "$(data)" = "root-kept volume-kept " ] && pass "$1: the containers run, with their data" || fail "$1: the data: $(data)"
  [ "$(docker exec "$V" sh -c 'cat /etc/p9m-kept; dpkg -s tree | grep ^Status')" = $'etc-kept\nStatus: install ok installed' ] && pass "$1: the machine has its files and its package" || fail "$1: the machine's files"
}
check "after the upgrade"
NEW_ID=$(docker exec "$V" cat /etc/machine-id)
[[ "$NEW_ID" =~ ^[0-9a-f]{32}$ ]] && [ "$NEW_ID" != "$OLD_ID" ] && pass "the machine has a machine-id of its own" || fail "the machine-id: $OLD_ID, then $NEW_ID"

# A stop: the prune takes an untagged image, and everything ends by itself
docker exec "$S" sh -c 'for i in 1 2; do printf "FROM ghcr.io/csakaszamok/alpine:3.22\nRUN echo $i > /x\n" | docker build -q -t again - >/dev/null 2>&1; done'
[ -n "$(docker exec "$S" docker images -qf dangling=true)" ] || fail "no untagged image to prune: the test shows nothing"
for n in "$S" "$V"; do t=$SECONDS; api 200 POST "/sandboxes/$n/stop"; wait_for 200 "$n stopped" is "$n" state exited; echo "MEASURE: $n stopped in $((SECONDS - t)) s, exit code $(docker inspect -f '{{.State.ExitCode}}' "$n")"; done
log=$(docker logs "$S" 2>&1)
grep '\[p9m-prune\]' <<<"$log" | tail -2 | sed 's/^/MEASURE: /'
grep -q '\[p9m-prune\]' <<<"$log" || fail "no prune at the stop"
grep -q 'foxglove: stopped: dockerd (exit code 0)' <<<"$log" && ! grep -q 'stopped: .*(signal 9)' <<<"$log" && [ "$(docker inspect -f '{{.State.ExitCode}}' "$S")" = 0 ] && pass "$S: pruned, then all of it ended by itself, exit code 0" || fail "the stop of $S: $(tail -15 <<<"$log")"
[ "$(docker inspect -f '{{.State.ExitCode}}' "$V")" != 137 ] && pass "$V was not killed" || fail "$V was killed at its stop"
for n in "$S" "$V"; do api 200 POST "/sandboxes/$n/start"; done
wait_for 240 "the machine again" vm_up "$V"; wait_for 180 "the app again" app
[ -z "$(docker exec "$S" docker images -qf dangling=true)" ] && pass "the untagged image is gone" || fail "the untagged image is still there"
check "after a stop and a start"
[ "$(docker exec "$V" cat /etc/machine-id)" = "$NEW_ID" ] && pass "the machine-id stays" || fail "the machine-id changed again"
! docker compose logs --no-color --no-log-prefix docker-filter | grep ' refused ' || fail "docker-filter refused a call"
echo "=== All checks passed ==="
