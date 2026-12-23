#!/usr/bin/env bash
# ONLY ON test/foxglove-016. From the released v0.25.1 (foxglove 0.15.0) to this checkout with foxglove 0.16.0, on RT=qemu or
# RT=kata: one sandbox with containers, data and an RSA host key, and one that runs without a Sablier session.
# The stack must not run yet; .env is there.
set -euo pipefail
. tests/sandbox-exec.sh
OLD_TAG=v0.25.1 D=lvh.me API=http://localhost:8081 A=ghcr.io/csakaszamok/alpine:3.22
W=$(mktemp -d); raw="ug$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')"
S="p9m-${raw}s" N="p9m-${raw}n"
pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; tail -16 "$W/events" 2>/dev/null || true; for c in "$S" "$N"; do echo "== $c $(docker inspect -f '{{json .State}}' "$c" 2>&1 | cut -c1-300)"; docker logs --tail 8 "$c" 2>&1 | cut -c1-200; done; docker compose logs --no-color --no-log-prefix p9m-executor 2>&1 | grep -v ' first \| Container \| Network ' | tail -14 | cut -c1-300 || true; docker compose logs --no-color --no-log-prefix docker-filter | grep ' refused ' | tail -4 || true; exit 1; }
api() { # api <status> <METHOD> <path> [body]
  local code; code=$(curl -s -m 600 -o "$W/body" -w '%{http_code}' -X "$2" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' ${4:+-d "$4"} "$API$3" || true)
  [ "$code" = "$1" ] || fail "$2 $3: $code instead of $1: $(head -c 600 "$W/body")"
}
wait_for() { local n=$1 what=$2 end; end=$((SECONDS + n)); shift 2; until "$@" >/dev/null 2>&1; do [ "$SECONDS" -lt "$end" ] || fail "$what: not within $n s"; sleep 2; done; }
api_up() { curl -sf -m 5 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$API/sandboxes"; }
image() { docker inspect -f '{{.Config.Image}}' "$1"; }
state() { docker inspect -f '{{.State.Status}}' "$1" 2>/dev/null; }
is() { [ "$($2 "$1")" = "$3" ]; }
app() { curl -s -m 5 -H "Host: ${1#p9m-}-inner-http-echo-port5678.$D" http://localhost/ | grep -q hello; }
# try_ssh <sandbox> <rsa|ed25519> <StrictHostKeyChecking> <command...>: only a host key of that kind, checked against its own known_hosts
try_ssh() {
  local n=$1 kind=$2 strict=$3 alg=ssh-ed25519; shift 3; [ "$kind" = ed25519 ] || alg=rsa-sha2-512,rsa-sha2-256
  ssh -i "$W/key" -o IdentitiesOnly=yes -o BatchMode=yes -o HostKeyAlgorithms=$alg -o StrictHostKeyChecking="$strict" -o UserKnownHostsFile="$W/known-$n-$kind" -o ConnectTimeout=20 \
    -o ProxyCommand="openssl s_client -quiet -connect 127.0.0.1:443 -servername %h" "root@${n#p9m-}-shell-tcp.$D" "$@" < /dev/null
}
kept_runs() { [ "$(sbx "$S" docker inspect -f '{{.State.Running}}' keeper)" = true ]; }
data() { { sbx "$S" cat /root/kept; sbx "$S" docker run --rm -v kept:/d $A cat /d/file; } 2>&1 | tr '\n' ' '; }
# What Sablier has a session for, read beside it: Purgatorium may be stopped
metrics() { docker run --rm --network "container:$(docker ps -q --filter label=com.docker.compose.service=sablier)" $A wget -qO- http://127.0.0.1:10000/metrics; }
sessions() { metrics 2>/dev/null | grep '^sablier_session_expires_at' | grep "group=\"$1\"" | sed 's/.*instance="\([^"]*\)".*/\1/' | sort || true; }
containers() { docker ps -a --filter "label=com.docker.compose.project=$1" --format '{{.Names}}' | sort; }
group() { docker ps -a --filter "label=sablier.group=$1" --format '{{.Names}}' | sort; }
all_sessions() { [ -n "$(group "$1")" ] && [ "$(sessions "$1")" = "$(group "$1")" ]; }
no_sessions() { [ -n "$(sessions "$S")" ] && [ -z "$(sessions "$1")" ]; }

R=ghcr.io/csakaszamok/p9m
docker pull -q "$R:${OLD_TAG#v}" >/dev/null; docker tag "$R:${OLD_TAG#v}" "$R:upgrade-old"
docker compose build -q
git fetch -q --depth=1 origin tag "$OLD_TAG"; git show "$OLD_TAG:docker-compose.yml" > .upgrade-compose.yml
old() { P9M_VERSION=upgrade-old docker compose -f .upgrade-compose.yml -f tests/compose/hostname-not-id.yml -f tests/compose/loopback-443.yml "$@"; }
old up -d --wait >"$W/up" 2>&1 || { sleep 10; old down; old up -d --wait; }
wait_for 180 "the API of $OLD_TAG" api_up

ssh-keygen -q -t ed25519 -N '' -C "$raw" -f "$W/key"
api 201 POST /ssh-keys "$(jq -nc --arg k "$(cat "$W/key.pub")" --arg n "$raw" '{key: $k, name: $n}')"
for n in "$S" "$N"; do api 201 POST /sandboxes "{\"name\":\"${n#p9m-}\",\"runtime\":\"$RT\",\"template\":\"starter\",\"idle_timeout\":\"3h\"}"; done
for n in "$S" "$N"; do wait_for 300 "the app of $n under $OLD_TAG" app "$n"; done
echo "MEASURE: before: $(image "$S")"
[ "$(image "$S")" = "ghcr.io/csakaszamok/foxglove:0.15.0-$RT" ] || fail "$OLD_TAG made it with another image"
{ sbx "$S" sh -c 'echo root-kept > /root/kept' && sbx "$S" docker volume create kept \
  && sbx "$S" docker run --rm -v kept:/d $A sh -c 'echo volume-kept > /d/file' \
  && sbx "$S" docker run -d --restart unless-stopped --name keeper -v kept:/d $A sleep 100000; } >"$W/in" 2>&1 || fail "a container and a volume in $S: $(tail -3 "$W/in")"
sbx "$N" sh -c 'echo root-kept > /root/kept' || fail "a file in $N"
[ "$(data)" = "root-kept volume-kept " ] || fail "its data: $(data)"
for k in rsa ed25519; do
  wait_for 90 "SSH to $S under $OLD_TAG, its $k key" try_ssh "$S" $k accept-new true
  [ -s "$W/known-$S-$k" ] || fail "no $k key in known_hosts"
done
pass "$RT, $OLD_TAG: SSH with an RSA and an ed25519 host key; containers and data are in place"

wait_for 240 "a session for every container of $S" all_sessions "$S"
# Started past Purgatorium, which is stopped meanwhile and so opens no session for it
old stop p9m >/dev/null 2>&1
mapfile -t own < <(containers "$N")
docker stop "${own[@]}" >/dev/null; sleep 5; docker start "${own[@]}" >/dev/null
is "$N" state running || fail "$N did not start again"
wait_for 60 "$N has no session" no_sessions "$N"
echo "MEASURE: $N runs, sessions of it: none; of $S: $(sessions "$S" | wc -l)"
docker events --filter type=container --filter event=die --filter event=start --filter event=create --format '{{.Time}} {{.Action}} {{.Actor.Attributes.name}} {{.Actor.Attributes.exitCode}}' > "$W/events" &
trap 'kill %1 2>/dev/null || true' EXIT

since=$(date -u +%Y-%m-%dT%H:%M:%SZ); t=$SECONDS
docker compose up -d --remove-orphans >"$W/up" 2>&1 || { tail -30 "$W/up"; fail "docker compose up -d of this checkout"; }
done_() { docker compose logs --no-color --since "$since" p9m-executor 2>/dev/null | grep -q '\[subpaths\] done: '; }
wait_for 1200 "the round that makes each sandbox anew" done_
wait_for 120 "the API after the upgrade" api_up
echo "MEASURE: $(docker compose logs --no-color --no-log-prefix p9m-executor 2>/dev/null | grep '\[subpaths\] done')"
wait_for 90 "$S runs after the upgrade" is "$S" state running
[ "$(image "$S")" = "ghcr.io/csakaszamok/foxglove:0.16.0-$RT" ] && pass "it runs foxglove 0.16.0" || fail "the image: $(image "$S")"
wait_for 240 "the app answers after the upgrade" app "$S"
echo "MEASURE: from docker compose up to its app: $((SECONDS - t)) s"
sbx "$S" pgrep -x s6-svscan >/dev/null && pass "it runs its programs under s6" || fail "no s6 in $S"
check() { # check <when>
  for k in rsa ed25519; do wait_for 90 "$1: SSH with the known_hosts of before ($k)" try_ssh "$S" $k yes true; done
  pass "$1: SSH with the known_hosts of before, RSA and ed25519"
  wait_for 90 "$1: the container with a restart policy runs" kept_runs
  [ "$(data)" = "root-kept volume-kept " ] && pass "$1: the containers run, with their data" || fail "$1: the data: $(data)"
}
check "after the upgrade"

# The one without a session: what became of it, 90 s later too (the session watch looks every 15 s here), and by a visit
echo "MEASURE: without a session: $(state "$N") on $(image "$N"); its events: $(grep " $N " "$W/events" | cut -d' ' -f2,4 | tr '\n' ',')"
left=$((90 - (SECONDS - t))); [ "$left" -le 0 ] || sleep "$left"
was=$(state "$N"); echo "MEASURE: without a session, $((SECONDS - t)) s after the upgrade began: $was"
[ "$was" != running ] && pass "without a session it stays stopped" || pass "without a session it runs all the same"
wait_for 240 "a visit to $N" app "$N"
[ "$(sbx "$N" cat /root/kept)" = root-kept ] && pass "a visit brings it back, with its data, on $(image "$N")" || fail "its data after the visit"

# A stop: the prune takes an untagged image, and everything ends by itself
# Untagged from the start: a tag that moves leaves none in the containerd image store
sbx "$S" sh -c "printf 'FROM $A\nRUN echo 1 > /x\n' | docker build -q -" >/dev/null 2>&1 || true
[ -n "$(sbx "$S" docker images -qf dangling=true)" ] || fail "no untagged image to prune: the test shows nothing"
t=$SECONDS; api 200 POST "/sandboxes/$S/stop"; wait_for 260 "$S stopped" is "$S" state exited
code=$(docker inspect -f '{{.State.ExitCode}}' "$S"); echo "MEASURE: stopped in $((SECONDS - t)) s, exit code $code; $(docker logs "$S" 2>&1 | grep '\[p9m-prune\]' | tail -1)"
[ "$code" = 0 ] && pass "its stop ended by itself, exit code 0" || fail "exit code $code at its stop"
api 200 POST "/sandboxes/$S/start"; wait_for 240 "the app again" app "$S"
[ -z "$(sbx "$S" docker images -qf dangling=true)" ] && pass "the untagged image is gone" || fail "the untagged image is still there"
check "after a stop and a start"
! docker compose logs --no-color --no-log-prefix docker-filter | grep ' refused ' || fail "docker-filter refused a call"
echo "=== All checks passed ==="
