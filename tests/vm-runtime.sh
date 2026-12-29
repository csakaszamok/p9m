#!/usr/bin/env bash
# A VM sandbox (the sysbox-vm runtime, no Docker): made with the empty template only; systemd runs it, it has no
# Docker; root gets in over SSH; a package installed and a systemd service it runs; the ports declared for it get an
# app address (and a TCP address only for a tcp port); its system folders are overlays over the image's shared base,
# small, root's inside, a machine-id of its own that stays, in volumes that a container which never runs keeps from a prune, and what was installed or deleted survives its container made anew; asleep, a visit wakes it and its service answers again; moved to
# a newer image by the image migration, it keeps what was installed; the Docker routes refuse it; deleted, it is
# archived with its whole disk (without the apt cache) and leaves no volume behind. Its backups: tests/backup.sh.
# Against a running stack on a host with sysbox (sysbox.yml starts one), from the root of its checkout.
# Usage: P9M_TOKEN=… [P9M_API=http://localhost:8081] [APP_BASE=http://localhost] bash tests/vm-runtime.sh
set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"
RED='\033[0;31m'; GREEN='\033[0;32m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
P9M_TOKEN=${P9M_TOKEN:-abc123}
API=${P9M_API:-http://localhost:8081} APP=${APP_BASE:-http://localhost} DOMAIN=${HOST_DOMAIN:-lvh.me}
api() { curl -sf -m 120 -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$@"; }
TMP=$(mktemp -d)
# call METHOD PATH [BODY]: the status; the answer in $TMP/body
call() { curl -s -m 600 -o "$TMP/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' ${3:+-d "$3"} "$API$2" || echo 000; }
body() { cat "$TMP/body"; }
# wait_for SECONDS WHAT CMD...: CMD succeeds within SECONDS, or the test fails
wait_for() { local secs=$1 what=$2; local end=$((SECONDS + secs)); shift 2; until "$@"; do [ "$SECONDS" -lt "$end" ] || fail "$what: not within ${secs}s"; sleep 3; done; }

command -v jq >/dev/null || fail "jq is needed"
api "$API/runtimes" | jq -e '.[] | select(.name == "sysbox-vm" and .missing == null and .docker == false)' >/dev/null \
  || fail "GET /runtimes has no sysbox-vm that can run here with docker: false: $(api "$API/runtimes" | jq -c '[.[] | {name, missing, docker}]')"

# The sandboxes' names, as the server gives them (raw: without the prefix)
full= raw= other=
cleanup() { set +e; for n in $full $other; do api -X DELETE "$API/sandboxes/$n" >/dev/null 2>&1; done; docker image rm "$OLD_IMAGE" >/dev/null 2>&1; rm -rf "$TMP"; }
OLD_IMAGE=
trap cleanup EXIT
# new_vm WHAT BODY: a create that must succeed; its name is in $made
new_vm() {
  local code
  code=$(call POST /sandboxes "$2")
  case "$code" in 201|4*) ;; *) unnamed "$1 ($code)";; esac
  [ "$code" = 201 ] || fail "$1: $(body)"
  made=$(name_of "$(body)") || { unnamed "$1"; fail "$1: no name in the answer"; }
}

# 1. Only the empty template
# Refused for the template, not for anything else of the request
code=$(call POST /sandboxes '{"runtime":"sysbox-vm","template":"starter"}')
[ "$code" != 201 ] || other=$(name_of "$(body)") || unnamed "the VM with the starter template"
[ "$code" = 400 ] && ! jq -r .error "$TMP/body" | grep -q 'name is not taken' \
  && pass "A VM with the starter template: 400 ($(jq -r .error "$TMP/body"))" || fail "starter template: $code $(body)"
new_vm "create" '{"runtime":"sysbox-vm","template":"empty"}'
full=$made raw=${made#p9m-}
# Its generated SSH key comes with the create answer (once)
jq -r '.ssh_private_key // empty' "$TMP/body" > "$TMP/key"
[ -s "$TMP/key" ] || fail "the create answer has no ssh_private_key"
pass "Created $full"
api "$API/sandboxes" | jq -e --arg n "$full" '.[] | select(.name == $n and .docker == false and .app_source == "declared")' >/dev/null \
  && pass "The list says docker: false, app_source: declared" || fail "the list: $(api "$API/sandboxes" | jq -c --arg n "$full" '.[] | select(.name == $n)')"

# 2. systemd, no Docker, root over SSH
# is-system-running exits 1 for degraded: read its answer first (with pipefail the pipe would fail on that exit code)
booted() { local state; state=$(sbx "$full" systemctl is-system-running 2>/dev/null) || true; [[ $state =~ ^(running|degraded)$ ]]; }
# What the machine is doing when systemd has not finished starting (the sandbox is deleted on exit, its log with it)
vm_state() {
  echo "--- systemd state: $(sbx "$full" systemctl is-system-running 2>&1)"
  echo "--- jobs:"; sbx "$full" systemctl list-jobs --no-pager 2>&1 | head -30
  echo "--- failed units:"; sbx "$full" systemctl --failed --no-pager 2>&1 | head -20
  echo "--- the machine's log:"; docker logs --tail=60 "$full" 2>&1
  echo "--- its journal:"; sbx "$full" journalctl -b --no-pager -p warning 2>&1 | tail -40
}
booted_or_tell() { booted && return 0; [ "$SECONDS" -lt "${boot_end:-0}" ] && return 1; vm_state; return 1; }
boot_end=$((SECONDS + 177))
wait_for 180 "systemd finished starting" booted_or_tell
[ "$(sbx "$full" cat /proc/1/comm)" = systemd ] && pass "PID 1 is systemd" || fail "PID 1 is $(sbx "$full" cat /proc/1/comm)"
sbx "$full" sh -c 'command -v dockerd' >/dev/null 2>&1 && fail "dockerd is in the VM" || pass "No dockerd in the VM"
chmod 600 "$TMP/key"
host="$raw-shell-tcp.$DOMAIN"
vm_ssh() { ssh -i "$TMP/key" -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=20 \
  -o ProxyCommand="openssl s_client -quiet -connect 127.0.0.1:443 -servername %h" "root@$host" "$@"; }
ssh_works() { [ "$(vm_ssh whoami 2>/dev/null)" = root ]; }
wait_for 90 "root logs in over SSH ($host)" ssh_works
pass "root logs in over SSH through $host"

# 2b. A machine-id of its own (the image has none), the same after each start below
machine_id() { sbx "$1" cat /etc/machine-id 2>/dev/null | tr -d '\r' || true; }
MACHINE=$(machine_id "$full")
new_vm "a second one" '{"runtime":"sysbox-vm","template":"empty"}'
other=$made
has_id() { [[ "$(machine_id "$1")" =~ ^[0-9a-f]{32}$ ]]; }
wait_for 60 "the second VM has a machine-id" has_id "$other"
has_id "$full" && [ "$(machine_id "$other")" != "$MACHINE" ] && [ "$(sbx "$full" cat /var/lib/dbus/machine-id | tr -d '\r')" = "$MACHINE" ] \
  && pass "Two VMs, two machine-ids" || fail "the machine-ids: $MACHINE and $(machine_id "$other"), D-Bus's $(sbx "$full" cat /var/lib/dbus/machine-id 2>&1)"
[ "$(call DELETE "/sandboxes/$other")" = 200 ] || fail "delete of the second one: $(body)"
other=
same_id() { [ "$(machine_id "$full")" = "$MACHINE" ] && pass "...with the same machine-id" || fail "$1 changed its machine-id from $MACHINE to $(machine_id "$full")"; }

# 3. A package and a systemd service
sbx "$full" sh -c 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3-minimal >/dev/null' || fail "apt-get install python3-minimal"
sbx "$full" sh -c 'mkdir -p /srv/www && echo "vm-ok" > /srv/www/index.html && cat > /etc/systemd/system/web.service <<EOF
[Unit]
Description=A test page
[Service]
WorkingDirectory=/srv/www
ExecStart=/usr/bin/python3 -m http.server 8080
Restart=always
[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload && systemctl enable --now web.service' || fail "web.service"
pass "python3 installed, web.service enabled and started"

# 3b. The system folders: overlays over the image's base, the sandbox's own changes in a volume of its own
# (docs/sysbox-vm-system-folders.md); a package installed and a file of the image deleted survive the container made
# anew, as after a deep sleep
in_executor() { docker compose exec -T p9m-executor sh -c "d=\$(ls -d /opt/sandboxes/*/$full); $1"; }
for v in etc usr var opt; do
  [ "$(docker volume inspect -f '{{.Options.type}}' "${full}_system_$v")" = overlay ] || fail "${full}_system_$v is not an overlay: $(docker volume inspect "${full}_system_$v")"
done
# What the host sees in one of its volumes, read-only
in_volume() { docker run --rm --network none --mount "type=volume,src=$1,dst=/v,readonly,volume-nocopy" ghcr.io/csakaszamok/alpine:3.22 sh -c "$2"; }
upper_kb=$(in_volume "${full}_system" 'du -sk /v | cut -f1')
[ "$upper_kb" -lt 150000 ] && pass "/etc, /usr, /var and /opt are overlays; the sandbox's own changes take ${upper_kb} KiB" || fail "its upper folders take ${upper_kb} KiB"
[ "$(sbx "$full" stat -c %u:%g /etc/shadow /usr/bin/passwd | paste -sd ' ')" = "0:42 0:0" ] && [ "$(sbx "$full" stat -c %a /usr/bin/passwd)" = 4755 ] \
  && pass "...owned by root inside (/etc/shadow of the group shadow), setuid kept" || fail "owners inside: $(sbx "$full" stat -c '%u:%g %a %n' /etc/shadow /usr/bin/passwd | paste -sd ' ')"
# A file's capabilities come from the base too (Debian's ping has them, where it is installed at all)
if sbx "$full" sh -c 'command -v getcap >/dev/null && test -e /usr/bin/ping' 2>/dev/null; then
  sbx "$full" getcap /usr/bin/ping | grep -q cap_net_raw && pass "...and the capabilities of /usr/bin/ping" || fail "ping has no capabilities: $(sbx "$full" getcap /usr/bin/ping)"
fi
holder_volumes() { docker inspect -f '{{range .Mounts}}{{println .Name}}{{end}}' "$full-holder" 2>/dev/null; }
base=$(holder_volumes | grep _base_) || fail "no holder that names a base: $(docker inspect "$full-holder" 2>&1 | head -40)"
holder_volumes | grep -qx "${full}_system" && [ "$(docker inspect -f '{{.State.Status}}' "$full-holder")" = created ] \
  && pass "$full-holder names its volume and its base, and never ran" || fail "the holder: $(docker inspect -f '{{.State.Status}} {{json .Mounts}}' "$full-holder")"
first=$(awk -F: '$1 == "sysbox" { print $2; exit }' /etc/subuid)
[ "$(in_volume "$base" 'test -f /v/complete && stat -c %u:%g /v/etc /v/etc/shadow | paste -sd " " -')" = "$first:$first $first:$((first + 42))" ] \
  && pass "The base is whole, its owners are Sysbox's ($first and up)" || fail "the base's owners: $(in_volume "$base" 'ls -la /v; stat -c "%u:%g %n" /v/etc /v/etc/shadow' 2>&1)"
devices=$(in_volume "$base" 'find /v -type b -o -type c' | head -5)
[ -z "$devices" ] && pass "...with no device node in it" || fail "device nodes in the base: $devices"
# Docker does not know that the overlays use the two: only the holder keeps them, also while the sandbox has no containers
kept() { for v in "${full}_system" "$base"; do docker volume rm "$v" >/dev/null 2>&1 && return 1; done; return 0; }
kept && pass "Docker refuses to remove either volume" || fail "Docker removed a volume of $full's system folders"
sbx "$full" rm /usr/bin/which
in_executor 'docker compose -f "$d/docker-compose.yml" down' >/dev/null 2>&1 || fail "compose down of $full"
kept && pass "...nor while the sandbox has no containers" || fail "without containers Docker removed a volume of $full's system folders"
# As after docker container prune: the start makes the holder again
docker rm "$full-holder" >/dev/null || fail "the holder could not be removed"
api -X POST "$API/sandboxes/$full/start" >/dev/null || fail "start after its containers were removed"
boot_end=$((SECONDS + 177))
wait_for 180 "systemd finished starting in the container made anew" booted_or_tell
sbx "$full" sh -c 'command -v python3' >/dev/null && sbx "$full" test ! -e /usr/bin/which && [ "$(sbx "$full" systemctl is-active web.service)" = active ] \
  && pass "Made anew: python3 and web.service are there, the deleted /usr/bin/which stays deleted" || fail "after the container was made anew: $(sbx "$full" sh -c 'ls -l /usr/bin/which; command -v python3' 2>&1 | paste -sd ' ')"
holder_volumes | grep -qx "$base" && pass "Its holder, removed meanwhile, is there again" || fail "no holder after the start"

# 4. A declared port gets an address
[ "$(call PUT "/sandboxes/$full/ports" '{"ports":[{"port":8080,"name":"web","type":"http","access":"public"}]}')" = 200 ] || fail "PUT ports: $(body)"
[ "$(jq -r .applied "$TMP/body")" = true ] && pass "PUT ports: applied" || fail "not applied: $(body)"
answers() { curl -s -m 5 -H "Host: $raw-web.$DOMAIN" "$APP/" | grep -q vm-ok; }
wait_for 30 "$raw-web.$DOMAIN answers" answers
pass "$raw-web.$DOMAIN answers with the VM's page"
[ "$(call PUT "/sandboxes/$full/ports" '{"ports":[{"port":8080,"name":"web","type":"http","access":"nobody"}]}')" = 400 ] \
  && pass "A wrong access: 400 ($(jq -r .error "$TMP/body"))" || fail "wrong access: $(body)"

# 5. TCP only for a tcp port
[ "$(call PUT "/sandboxes/$full/ports" '{"ports":[{"port":8080,"name":"web","type":"http","access":"owner"},{"port":5432,"name":"db","type":"tcp"}]}')" = 200 ] || fail "PUT ports with db: $(body)"
tcp() { api "$API/sandboxes/$full" | jq -r '.tcp_addresses[].address'; }
has_db() { tcp | grep -qx "$raw-db-tcp.$DOMAIN:443"; }
wait_for 30 "the TCP address of db is listed" has_db
tcp | grep -q -- "-web-tcp\." && fail "an owner-only http port has a TCP address: $(tcp | paste -sd ' ')" || pass "TCP: $raw-db-tcp only, none for web"
[ "$(call PUT "/sandboxes/$full/ports" '{"ports":[{"port":8080,"name":"web","type":"http","access":"public"}]}')" = 200 ] || fail "PUT ports back: $(body)"
wait_for 30 "$raw-web.$DOMAIN answers again" answers

# 6. Asleep, a visit wakes it
api -X POST "$API/sandboxes/$full/stop" >/dev/null || fail "stop"
asleep() { [ "$(docker inspect -f '{{.State.Status}}' "$full" 2>/dev/null)" = exited ]; }
wait_for 120 "the sandbox stopped" asleep
pass "Asleep"
woken() { curl -s -m 10 -H "Host: $raw-web.$DOMAIN" "$APP/" | grep -q vm-ok; }
wait_for 180 "a visit woke it and its page answered" woken
[ "$(sbx "$full" systemctl is-active web.service)" = active ] && pass "A visit woke it: the page answers, web.service is active" || fail "web.service is $(sbx "$full" systemctl is-active web.service)"

same_id "The sleep"
[[ "$(call POST "/sandboxes/$full/deep-sleep")" == 2* ]] || fail "deep sleep: $(body)"
deep() { [ "$(api "$API/sandboxes/$full" | jq -r .status)" = deep_sleep ]; }
wait_for 180 "the sandbox is in deep sleep" deep
wait_for 180 "a visit woke it from deep sleep" woken
pass "In deep sleep, and awake after a visit"
same_id "The deep sleep"

# 7. The image migration keeps what was installed (as tests/image-migration.sh: an older tag, then p9m restarted)
image() { docker inspect -f '{{or (index .Config.Labels "p9m.image_ref") .Config.Image}}' "$full" 2>/dev/null; }
NEW_IMAGE=$(image)
[[ "$NEW_IMAGE" == */foxglove:*-sysbox-vm ]] || fail "the sandbox runs $NEW_IMAGE"
OLD_IMAGE="${NEW_IMAGE%:*}:0.13.9-sysbox-vm"
docker tag "$NEW_IMAGE" "$OLD_IMAGE"
docker compose exec -T p9m-executor sh -c "f=\$(ls -d /opt/sandboxes/*/$full)/docker-compose.yml
  sed -i -E 's|(/foxglove:)[0-9.]+-sysbox-vm|\10.13.9-sysbox-vm|' \"\$f\" && docker compose -f \"\$f\" up -d --pull never"
on_old() { [ "$(image)" = "$OLD_IMAGE" ]; }
wait_for 60 "the sandbox runs $OLD_IMAGE" on_old
api_up() { api -o /dev/null "$API/sandboxes"; }
docker compose restart p9m-executor p9m >/dev/null
wait_for 120 "Purgatorium is back" api_up
moved() { [ "$(image)" = "$NEW_IMAGE" ]; }
wait_for 240 "the migration moved it back to $NEW_IMAGE" moved
boot_end=$((SECONDS + 177))
wait_for 180 "systemd finished starting after the move" booted_or_tell
sbx "$full" sh -c 'command -v python3' >/dev/null && [ "$(sbx "$full" systemctl is-active web.service)" = active ] \
  && pass "Moved from 0.13.9 to $NEW_IMAGE: python3 and web.service are still there" || fail "after the move: python3 or web.service is gone"
wait_for 60 "the page answers after the move" answers
same_id "The move"

# 8. Its backups and restores: tests/backup.sh (it needs the S3 server that script sets up)
# 9. The Docker routes refuse it
for route in docker-keys export; do
  code=$(call POST "/sandboxes/$full/$route" '{}')
  [ "$code" = 409 ] && [ "$(jq -r .error "$TMP/body")" = "this sandbox runs no Docker" ] && pass "POST $route: 409, this sandbox runs no Docker" || fail "POST $route: $code $(body)"
done

# 10. Deleted: archived with its whole disk, no volume left
sbx "$full" sh -c 'mkdir -p /var/cache/apt/archives && head -c 1048576 /dev/zero > /var/cache/apt/archives/p9m-test.deb'
[ "$(call DELETE "/sandboxes/$full")" = 200 ] || fail "delete: $(body)"
ARCHIVE=$(jq -r '.archive // empty' "$TMP/body")
[ -n "$ARCHIVE" ] || fail "no archive in the answer: $(body)"
LOCAL="opt/archive/${ARCHIVE#/opt/archive/}"
# Run as root (sudo -E, as archive.sh): the archive under opt/ is root's
for v in system_etc system_usr system_var system_opt sandbox_root sandbox_home sandbox_srv; do
  test -s "$LOCAL/volumes/${full}_$v.tar.gz" || fail "no $v in the archive"
done
# Its system folders whole, through the overlay: the image's own files too
usr_list=$(tar -tzf "$LOCAL/volumes/${full}_system_usr.tar.gz") || fail "cannot list the archived system_usr"
grep -qx '\./bin/bash' <<<"$usr_list" && pass "...its /usr whole, the base's files with it" || fail "the archived /usr has no bin/bash"
ls "$LOCAL/volumes/${full}_system.tar.gz" >/dev/null 2>&1 && fail "the archive has the volume behind the overlays too: its files twice"
test ! -e "$LOCAL/config/system" && pass "...and not its upper folders in the config" || fail "the archive's config has the upper folders"
pass "Archived to $ARCHIVE with its whole disk"
# Listed first, then searched: grep -q leaving early would end tar with SIGPIPE, which pipefail counts
var_list=$(tar -tzf "$LOCAL/volumes/${full}_system_var.tar.gz") || fail "cannot list the archived system_var"
etc_list=$(tar -tzf "$LOCAL/volumes/${full}_system_etc.tar.gz") || fail "cannot list the archived system_etc"
grep -q 'cache/apt/archives/p9m-test.deb' <<<"$var_list" && fail "the apt cache is in the archive"
grep -qx '\./log/journal/\?' <<<"$var_list" || fail "the archive has no /var/log/journal folder (only its contents are left out)"
grep -q 'systemd/system/web.service' <<<"$etc_list" && pass "...its web.service unit in system_etc, without the apt cache" || fail "no web.service in the archived /etc"
left=$(docker volume ls -q --filter "label=com.docker.compose.project=$full")
[ -z "$left" ] && pass "No volume of $full is left" || fail "volumes left: $left"
docker inspect "$full-holder" >/dev/null 2>&1 && fail "$full-holder is still there" || pass "...nor its holder"
full=
rm -rf "$LOCAL"

echo ""
echo "=== All checks passed ==="
