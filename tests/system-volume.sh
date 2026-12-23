#!/usr/bin/env bash
# A trial, on a throwaway runner (nothing is put back): docs/upgrading.md, "A volume called `system`", its commands as they
# stand there, on the released 0.25.1; then the upgrade to this checkout. Two sandboxes of a runtime with such a volume:
# one goes the documented way, one is forgotten and shows what the upgrade does with its volume.
# Usage: P9M_TOKEN=... bash tests/system-volume.sh
set -Eeuo pipefail

API=http://localhost:8081
: "${P9M_TOKEN:?}"
work=$(mktemp -d)
OLD=.upgrade-compose.yml
KEEP_NEW=ghcr.io/csakaszamok/p9m:upgrade-new KEEP_OLD=ghcr.io/csakaszamok/p9m:upgrade-old
SHOP=p9m-shop SHOP2=p9m-shop2 LEFT=p9m-left

# Annotations: what can be read of a run without signing in
note() { echo "::notice title=trial::$(tr '\n' ' ' <<<"$*" | cut -c1-1500)"; }
fail() {
  local m; m="$* ## $(docker ps -a --format '{{.Names}} {{.Status}}' | grep -E 'shop|left|p9m' | head -20 || true) ## $(docker compose logs --no-color --no-log-prefix --tail 12 p9m-executor docker-filter 2>&1 | cut -c1-300 || true)"
  echo "::error title=trial::$(tr '\n' '|' <<<"$m" | cut -c1-3900)"; exit 1
}
trap 'fail "line $LINENO: $BASH_COMMAND"' ERR

api() { # api <status> <METHOD> <path> [curl args]
  local want=$1 code; shift
  code=$(curl -s -m 900 -o "$work/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$API$2" "${@:3}" || true)
  [ "$code" = "$want" ] || fail "$1 $2: $code instead of $want: $(head -c 600 "$work/body")"
}
wait_api() { for _ in $(seq 1 90); do curl -sf -m 5 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$API/sandboxes" && return 0; sleep 2; done; fail "the web does not answer"; }
wait_app() { # wait_app <sandbox>
  local got=''
  for _ in $(seq 1 100); do
    got=$(curl -s -m 10 -H "Host: ${1#p9m-}-inner-http-echo-port5678.lvh.me" http://localhost/ 2>/dev/null | head -c 5 | tr -d '\0\n' || true)
    [ "$got" != hello ] || return 0
    sleep 3
  done
  fail "the app of $1 does not answer: '$got'"
}
write_data() {
  docker exec "$1" sh -ec "echo tools-$1 > /tools/file; mkdir /tools/d; echo deep > /tools/d/f; chown 1000:1000 /tools/d/f; chmod 640 /tools/d/f; ln -s file /tools/link
    echo home-$1 > /home/kept; docker volume create kept >/dev/null; echo inner-$1 > /var/lib/docker/volumes/kept/_data/file; sync" || fail "cannot write into $1"
}
data() { docker exec "$1" sh -c 'cat /tools/file /tools/d/f /home/kept /var/lib/docker/volumes/kept/_data/file; stat -c "%u:%g %a" /tools/d/f; readlink /tools/link' 2>&1 | tr '\n' ' ' || true; }
same_data() { [ "$(data "$1")" = "$2" ] || fail "$3: $1 has '$(data "$1")' instead of '$2'"; }
# Every file of a volume with owner, mode, times and text, and when Docker made it
print_of() {
  local at; at=$(docker volume inspect --format '{{.Mountpoint}}' "$1") || return 1
  docker volume inspect --format '{{.CreatedAt}} {{json .Labels}}' "$1"
  sudo find "$at" -printf '%P %y %s %m %U:%G %T@ %C@ %l\n' | sort
  sudo find "$at" -type f -exec sha256sum {} + | sort
}
# The shipped sysbox.yaml with one volume more, mounted at /tools
own_runtime() { # own_runtime <volume>
  sed -e "s|^\( *\)- docker_data:/var/lib/docker\r*\$|&\n\1- $1:/tools|" -e "s|^    docker_data:\r*\$|&\n    $1:|" runtimes/sysbox.yaml > runtimes/my-runtime.yaml
  [ "$(grep -cE "^ *(- $1:/tools|$1:)\$" runtimes/my-runtime.yaml)" = 2 ] || fail "the runtime file has no volume $1"
  chmod -R a+rX runtimes
}

echo "=== 0.25.1 with a runtime of one's own ==="
cp .env "$work/env"
web=$(docker compose ps -q p9m)
image=$(docker inspect --format '{{.Config.Image}}' "$web")
docker tag "$image" "$KEEP_NEW"
docker pull -q ghcr.io/csakaszamok/p9m:0.25.1 >/dev/null
docker tag ghcr.io/csakaszamok/p9m:0.25.1 "$KEEP_OLD"; docker tag "$KEEP_NEW" "$image"
git fetch -q --depth=1 origin tag v0.25.1 2>/dev/null || true
git show v0.25.1:docker-compose.yml > "$OLD"
cat > .upgrade-override.yml <<'YML'
services:
  p9m:
    volumes: ["./runtimes:/app/runtimes:ro"]
  p9m-executor:
    volumes: ["./runtimes:/app/runtimes:ro"]
  docker-filter:
    volumes: ["./runtimes:/app/runtimes:ro"]
YML
docker compose down >/dev/null 2>&1
docker run --rm --entrypoint tar "$KEEP_OLD" -C /app/runtimes -cf - . | tar -C runtimes -xf -
grep -q 'sandbox_dir}' runtimes/sysbox.yaml || fail "runtimes/ is not 0.25.1's"
own_runtime system
{ grep -vE '^(COMPOSE_FILE|ALLOWED_RUNTIMES)=' "$work/env"; echo "COMPOSE_FILE=$OLD:.upgrade-override.yml:tests/compose/hostname-not-id.yml:tests/compose/loopback-443.yml"
  echo P9M_VERSION=upgrade-old; echo ALLOWED_RUNTIMES=sysbox,my-runtime; } > .env
# As on a server that never had this release
sudo rm -rf data/login data/executor/version.json data/executor/moving.json
docker compose up -d --wait --remove-orphans > "$work/up" 2>&1 || { tail -30 "$work/up"; fail "0.25.1 does not start: $(tail -5 "$work/up")"; }
wait_api
for n in shop left; do api 201 POST /sandboxes -d "{\"name\":\"$n\",\"runtime\":\"my-runtime\",\"template\":\"starter\",\"idle_timeout\":\"2h\"}"; done
for n in "$SHOP" "$LEFT"; do wait_app "$n"; write_data "$n"; docker volume inspect "${n}_system" >/dev/null || fail "$n has no volume system"; done
shop=$(data "$SHOP"); left=$(data "$LEFT")
[[ "$shop" == "tools-$SHOP deep home-$SHOP inner-$SHOP 1000:1000 640 file "* ]] || fail "the data was not written: $shop"
print_of "${SHOP}_system" > "$work/shop0"; print_of "${LEFT}_system" > "$work/left0"
note "0.25.1: two sandboxes of my-runtime, with data in <sandbox>_system: $shop"

echo "=== The section, step 1 ==="
docker compose exec -T p9m-executor node /app/scripts/clone-sandbox.mjs pack p9m-shop > "$work/pack" 2>&1 || fail "step 1: $(cat "$work/pack")"
copy=$(sed -n 's/^Copy made: //p' "$work/pack"); [ -n "$copy" ] || fail "step 1 says no name: $(cat "$work/pack")"
note "step 1: $(cat "$work/pack")"
print_of "${SHOP}_system" > "$work/shop1"; cmp "$work/shop0" "$work/shop1" || fail "the copy changed the old volume: $(diff "$work/shop0" "$work/shop1")"

echo "=== Step 2 ==="
own_runtime tools
docker compose restart docker-filter p9m p9m-executor > "$work/restart" 2>&1 || fail "step 2: $(cat "$work/restart")"
wait_api

echo "=== Step 3 ==="
manifest=data/executor/copies/$copy/manifest.json
[ "$(sudo grep -c '"suffix": "system"' "$manifest")" = 1 ] || fail "step 3: the manifest has no such line: $(sudo head -c 900 "$manifest")"
sudo sed -i 's/"suffix": "system"/"suffix": "tools"/' "$manifest"
note "step 3: $(sudo jq -c '[.files[] | [.suffix, .file]]' "$manifest")"

echo "=== Step 4 ==="
docker compose exec -T p9m-executor node /app/scripts/clone-sandbox.mjs unpack "$copy" shop2 > "$work/unpack" 2>&1 || fail "step 4: $(cat "$work/unpack")"
note "step 4: $(cat "$work/unpack")"
note "step 4, state: $(docker inspect --format '{{.State.Status}}' "$SHOP2"); volumes: $(docker volume ls -q --filter "label=com.docker.compose.project=$SHOP2" | tr '\n' ' ')"
api 200 POST "/sandboxes/$SHOP2/start"; wait_app "$SHOP2"; same_data "$SHOP2" "$shop" "step 4"
print_of "${SHOP}_system" > "$work/shop2"; cmp "$work/shop0" "$work/shop2" || fail "the old volume changed: $(diff "$work/shop0" "$work/shop2")"
# Step 2's restart takes Sablier along, which stops a sandbox it has no session for
note "the old sandbox after step 4 is $(docker inspect --format '{{.State.Status}}' "$SHOP")"
[ "$(docker inspect --format '{{.State.Status}}' "$SHOP")" = running ] || api 200 POST "/sandboxes/$SHOP/start"
wait_app "$SHOP"; same_data "$SHOP" "$shop" "the old sandbox after step 4"
note "step 4: the new sandbox runs with all the data; the old one runs on, its volume is byte for byte as before"
api 200 DELETE "/sandboxes/$SHOP"
sudo rm -r "data/executor/copies/$copy"
! docker volume inspect "${SHOP}_system" >/dev/null 2>&1 || fail "the old sandbox is deleted, its volume is there"
sudo sh -c "ls opt/archive/*/$SHOP-*/volumes/${SHOP}_system.tar.gz" >/dev/null || fail "the old sandbox's archive has no volume system"

echo "=== The upgrade ==="
print_of "${LEFT}_system" > "$work/left1"; cmp "$work/left0" "$work/left1" || fail "the other volume changed before the upgrade"
machine=$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$LEFT")
{ grep -v '^ALLOWED_RUNTIMES=' "$work/env"; echo ALLOWED_RUNTIMES=sysbox,my-runtime; } > .env
docker run --rm --entrypoint tar "$KEEP_NEW" -C /app/runtimes -cf - . | tar -C runtimes -xf -
grep -q 'sandbox_path}' runtimes/sysbox.yaml || fail "runtimes/ is not this release's"
own_runtime tools
since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
docker compose up -d --remove-orphans > "$work/up" 2>&1 || fail "the upgrade: $(tail -8 "$work/up")"
log() { docker compose logs --no-color --no-log-prefix --since "$since" p9m-executor 2>/dev/null; }
for _ in $(seq 1 300); do grep -q '\[subpaths\] done: ' <<<"$(log)" && break; sleep 2; done
grep -q '\[subpaths\] done: ' <<<"$(log)" || fail "the round is not through after 10 minutes"
wait_api
note "upgrade: $(log | grep -F '[subpaths]' | cut -c1-500)"

binds=$(docker inspect --format '{{range .Mounts}}{{if eq .Type "bind"}}{{.Source}} {{end}}{{end}}' "$SHOP2")
[ -z "$binds" ] || fail "$SHOP2 was not made anew, it has paths of the host: $binds"
api 200 GET "/sandboxes/$SHOP2"; note "after the upgrade, $SHOP2: $(jq -c '{status, runtime, not_moved}' "$work/body")"
[ "$(jq -r .status "$work/body")" = running ] || api 200 POST "/sandboxes/$SHOP2/start"
wait_app "$SHOP2"; same_data "$SHOP2" "$shop" "after the upgrade"
api 200 POST "/sandboxes/$SHOP2/deep-sleep"; api 200 POST "/sandboxes/$SHOP2/start"; wait_app "$SHOP2"; same_data "$SHOP2" "$shop" "after a deep sleep"
note "after the upgrade: $SHOP2 is made anew, runs, wakes from a deep sleep, and has all its data"

print_of "${LEFT}_system" > "$work/left2"; cmp "$work/left0" "$work/left2" || fail "the upgrade touched ${LEFT}_system: $(diff "$work/left0" "$work/left2")"
api 200 GET "/sandboxes/$LEFT"; note "the forgotten one, $LEFT: $(jq -c '{status, not_moved}' "$work/body")"
[ "$(docker inspect --format '{{.State.Status}}' "$LEFT")" != running ] || same_data "$LEFT" "$left" 'the forgotten one after the upgrade'
now=$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$LEFT")
note "the forgotten one: ${LEFT}_system is byte for byte as before; its container $([ "$now" = "$machine" ] && echo 'was not touched' || echo "changed: $machine -> $now")"
code=$(curl -s -m 900 -o "$work/body" -w '%{http_code}' -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$API/sandboxes/$LEFT" || true)
note "deleting the forgotten one answers $code: $(head -c 700 "$work/body"); its volume: $(docker volume inspect --format '{{.Name}}' "${LEFT}_system" 2>&1 | head -1)"
if docker volume inspect "${LEFT}_system" >/dev/null 2>&1; then print_of "${LEFT}_system" > "$work/left3"; cmp "$work/left0" "$work/left3" || fail "the refused delete changed ${LEFT}_system"; fi
echo "=== through ==="
