#!/usr/bin/env bash
# A rehearsal of "Update sysbox" (docs/install.md) on a throw-away runner: the page's own commands, taken out of it, on a
# host with an older sysbox, where Purgatorium runs with four sandboxes (sysbox; sysbox-vm; one asleep; one that never
# sleeps) and two containers that are not Purgatorium's. Afterwards the new sysbox runs, everything has its data, no
# container was made anew, Docker was not restarted, and the other containers did not notice. It prints how long each step
# took and how long the apps were down.
# It changes sysbox and /etc/docker/daemon.json: only by hand, from sysbox.yml (inputs.only), never on a server.
# Usage: P9M_TOKEN=… bash tests/sysbox-upgrade.sh   (from the root of the checkout, against its running stack)
set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }
[ "${GITHUB_ACTIONS:-}" = true ] || [ "${THROW_AWAY_HOST:-}" = yes ] || fail "this replaces the host's sysbox: only on a throw-away host (THROW_AWAY_HOST=yes)"
P9M_TOKEN=${P9M_TOKEN:-abc123}
API=${P9M_API:-http://localhost:8081} APP=${APP_BASE:-http://localhost} DOMAIN=${HOST_DOMAIN:-lvh.me}
api() { curl -sf -m 300 -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$@"; }
wait_for() { local secs=$1 what=$2; local end=$((SECONDS + secs)); shift 2; until "$@"; do [ "$SECONDS" -lt "$end" ] || fail "$what: not within ${secs}s"; sleep 2; done; }
TMP=$(mktemp -d)
id=$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n')
POLLERS=()
declare -A SB=()   # role (run, asleep, ...) -> the name the server gave its sandbox
cleanup() {
  set +e
  [ ${#POLLERS[@]} = 0 ] || kill "${POLLERS[@]}" 2>/dev/null
  for n in "${SB[@]}"; do api -X DELETE "$API/sandboxes/$n" >/dev/null 2>&1; done
  docker rm -f "other-up$id" "other-down$id" >/dev/null 2>&1
  rm -rf "$TMP"
}
trap cleanup EXIT

# The page's three blocks
tr -d '\r' < docs/install.md | awk '/^## /{on = ($0 == "## Update sysbox")} on' > "$TMP/section"
awk -v dir="$TMP" '/^```bash$/{n++; f = dir "/step" n; next} /^```$/{f = ""} f != "" {print > f}' "$TMP/section"
[ "$(ls "$TMP" | grep -c '^step')" = 3 ] || fail "docs/install.md, Update sysbox: not three blocks of commands"
NEW=$(sed -n 's|.*/sysbox-ce_\([0-9.]*\)\.linux_amd64\.deb$|\1|p' "$TMP/step1" | head -1)
[ -n "$NEW" ] || fail "no version in the page's first block"
sysbox_now() { sysbox-runc --version | awk '/version:/ {print $2; exit}'; }
OLD=$(sysbox_now)
[ "$OLD" != "$NEW" ] || fail "sysbox is $NEW already: nothing to rehearse"
info "sysbox $OLD → $NEW"

# --- Before -----------------------------------------------------------------
create() { # ROLE JSON-REST
  local out
  out=$(api -X POST "$API/sandboxes" -d "{$2}") || { unnamed "create $1"; fail "create $1"; }
  SB[$1]=$(name_of "$out") || { unset "SB[$1]"; unnamed "create $1"; fail "create $1: no name in the answer"; }
}
host_of() { echo "${SB[$1]#p9m-}"; }   # ROLE: the name in its addresses
create run '"runtime":"sysbox","template":"starter"'
create asleep '"runtime":"sysbox","template":"starter"'
create never '"runtime":"sysbox","template":"starter","idle_timeout":"off"'
create vm '"runtime":"sysbox-vm","template":"empty"'
hello() { curl -s -m 5 -H "Host: $(host_of "$1")-inner-http-echo-port5678.$DOMAIN" "$APP/" | grep -q hello; }
page() { curl -s -m 5 -H "Host: $(host_of vm)-web.$DOMAIN" "$APP/" | grep -q vm-ok; }
for n in run asleep never; do wait_for 240 "$n: its app answers" hello "$n"; done
booted() { local s; s=$(sbx "${SB[vm]}" systemctl is-system-running 2>/dev/null) || true; [[ $s =~ ^(running|degraded)$ ]]; }
wait_for 180 "the VM sandbox started" booted
sbx "${SB[vm]}" sh -c 'apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq python3-minimal >/dev/null' || fail "apt-get install in the VM sandbox"
sbx -i "${SB[vm]}" sh -s <<'IN' || fail "web.service in the VM sandbox"
set -e
mkdir -p /srv/www
echo vm-ok > /srv/www/index.html
printf '%s\n' '[Service]' 'WorkingDirectory=/srv/www' 'ExecStart=/usr/bin/python3 -m http.server 8080' 'Restart=always' '[Install]' 'WantedBy=multi-user.target' > /etc/systemd/system/web.service
systemctl daemon-reload
systemctl enable --now web.service
IN
api -X PUT "$API/sandboxes/${SB[vm]}/ports" -d '{"ports":[{"port":8080,"name":"web","type":"http","access":"public"}]}' >/dev/null || fail "PUT ports"
wait_for 60 "the VM sandbox's page answers" page
# Data: a file of the sandbox's own; in its inner Docker a volume; in the VM a file in an overlay system folder too
for n in run asleep never; do
  sbx "${SB[$n]}" sh -c "echo mark-$n > /root/mark && docker volume create mark >/dev/null && echo inner-$n > /var/lib/docker/volumes/mark/_data/mark && sync" || fail "marks in $n"
done
sbx "${SB[vm]}" sh -c 'echo mark-vm > /root/mark && echo inner-vm > /etc/mark && sync' || fail "marks in the VM sandbox"
marks() { # NAME
  local inner=/var/lib/docker/volumes/mark/_data/mark
  [ "$1" != vm ] || inner=/etc/mark
  [ "$(sbx "${SB[$1]}" cat /root/mark "$inner" 2>/dev/null | paste -sd ' ')" = "mark-$1 inner-$1" ]
}
for n in run asleep never vm; do marks "$n" || fail "the marks of $n cannot be read"; done
state() { docker inspect -f '{{.State.Status}}' "${SB[$1]}" 2>/dev/null; }
is() { [ "$(state "$1")" = "$2" ]; }
api -X POST "$API/sandboxes/${SB[asleep]}/stop" >/dev/null || fail "stop ${SB[asleep]}"
wait_for 240 "asleep: it sleeps" is asleep exited
# Two containers of somebody else, one of them stopped: the installer's own check counts that one too
docker run -d --name "other-up$id" --restart always ghcr.io/csakaszamok/alpine:3.22 tail -f /dev/null >/dev/null
docker run --name "other-down$id" ghcr.io/csakaszamok/alpine:3.22 true
others() { docker inspect -f '{{.Id}} {{.State.Status}} {{.State.StartedAt}} {{.RestartCount}}' "other-up$id" "other-down$id"; }
ours=$(IFS='|'; echo "${SB[*]}")
ids() { docker ps -a --filter label=com.docker.compose.project --format '{{.Label "com.docker.compose.project"}} {{.Names}} {{.ID}}' | grep -E "^($ours) " | sort; }
others > "$TMP/others"; ids > "$TMP/ids"
grep -q "${SB[vm]}" "$TMP/ids" || fail "the sandboxes' containers are not in the list: $(cat "$TMP/ids")"
dockerd=$(systemctl show -p MainPID --value docker)  # not pidof: it finds the sandboxes' own dockerds too
# The worst daemon.json there is on a real server: on one line, as docs/install.md once gave it, and without bip. The
# installer takes neither for set, and would refuse to install beside other containers
sudo jq -c 'del(.bip)' /etc/docker/daemon.json > "$TMP/daemon.json" && sudo cp "$TMP/daemon.json" /etc/docker/daemon.json
info "daemon.json before: $(cat /etc/docker/daemon.json)"
pass "Before: four sandboxes with data, one of them asleep, and two other containers"

# --- The page's commands ----------------------------------------------------
# A visitor who tries every second. Each answer's change of mind is written down
poll() { # NAME CMD...
  local name=$1 was=up now; shift
  while :; do
    if "$@"; then now=up; else now=down; fi
    [ "$now" = "$was" ] || echo "$(date +%s) $now" >> "$TMP/poll-$name"
    was=$now
    sleep 1
  done
}
poll run hello run & POLLERS+=($!)
poll vm page & POLLERS+=($!)
# As pasted at a prompt: a command that fails does not stop the next, so what the page says to look at is checked here
step() {
  local t=$SECONDS
  echo; info "Step $1 of the page"; sed 's/^/    /' "$TMP/step$1"
  bash "$TMP/step$1" 2>&1 < /dev/null | tee "$TMP/out$1"
  took[$1]=$((SECONDS - t))
}
took=()
step 1 || true
grep -q "sysbox-ce_$NEW.linux_amd64.deb: OK" "$TMP/out1" || fail "step 1: the checksum did not say OK"
[ "$(tail -2 "$TMP/out1" | grep -cE '^ +"(bip|default-address-pools)"')" = 2 ] || fail "step 1: not two lines at its end"
diff <(sudo jq -S 'del(.bip)' /etc/docker/daemon.json) <(jq -S . "$TMP/daemon.json") && pass "Step 1 only added bip to daemon.json" || fail "step 1 changed more than bip in daemon.json"
hello run && page && pass "Everything still runs after step 1" || fail "an app is down after step 1"

down_from=$SECONDS
step 2 || true
left=$(docker ps -q | xargs -r docker inspect -f '{{.HostConfig.Runtime}} {{.Name}}' | grep sysbox-runc || true)
[ -z "$left" ] && pass "Step 2: no container runs on sysbox" || fail "step 2: still on sysbox: $left"
[ "$(docker inspect -f '{{.State.ExitCode}}' "${SB[run]}" "${SB[never]}" "${SB[vm]}" | grep -c '^137$' || true)" = 0 ] \
  && pass "The sandboxes stopped by themselves, none was killed" || fail "a sandbox was killed at its stop (137)"

step 3 || true
[ "$(sysbox_now)" = "$NEW" ] && grep -q "$NEW" "$TMP/out3" && pass "Step 3: sysbox is $NEW" || fail "sysbox is $(sysbox_now), not $NEW"
[ "$(grep -cx active "$TMP/out3" || true)" = 2 ] && pass "sysbox-mgr and sysbox-fs run" \
  || { sudo journalctl -u sysbox-mgr -u sysbox-fs --no-pager | tail -40; fail "sysbox-mgr or sysbox-fs does not run"; }
stack_up=$((SECONDS - down_from))

# --- After ------------------------------------------------------------------
api_up() { api -o /dev/null "$API/sandboxes"; }
wait_for 180 "Purgatorium answers" api_up
api_back=$((SECONDS - down_from))
wait_for 300 "run: its app answers a visitor" hello run
wait_for 300 "the VM sandbox's page answers a visitor" page
sleep 2 # the visitors' last lines
kill "${POLLERS[@]}" 2>/dev/null || true; POLLERS=()
is asleep exited && pass "The sleeping one still sleeps: nobody visited it" || fail "asleep is $(state asleep)"
wait_for 300 "never: started by Purgatorium, without a visit" is never running
never_back=$((SECONDS - down_from))
wait_for 180 "never: its app answers" hello never
t=$SECONDS
wait_for 300 "asleep: a visit wakes it" hello asleep
woke=$((SECONDS - t))
for n in run vm never asleep; do marks "$n" && pass "$n: its app answers, its data is there" || fail "$n lost its data"; done

ids > "$TMP/ids-after"
diff "$TMP/ids" "$TMP/ids-after" && pass "No container of a sandbox was made anew" || fail "containers of the sandboxes were made anew"
others > "$TMP/others-after"
diff "$TMP/others" "$TMP/others-after" && pass "The other containers ran on, not restarted" || fail "the update touched the other containers"
[ "$(systemctl show -p MainPID --value docker)" = "$dockerd" ] && pass "Docker was not restarted" || fail "Docker was restarted"
create new '"runtime":"sysbox","template":"starter"'
wait_for 240 "a new sandbox's app answers" hello new
pass "A new sandbox works"
report=$(bash check-host.sh 2>&1 || true)
grep -q 'sysbox works' <<<"$report" && ! grep -q 'known security holes' <<<"$report" && pass "check-host.sh is content with sysbox" \
  || fail "check-host.sh: $(grep -i sysbox <<<"$report")"

# The time from an app's first missed answer to its last way back up
down_for() { [ -s "$TMP/poll-$1" ] && awk '$2 == "down" && !a {a = $1} $2 == "up" {b = $1} END {print b - a}' "$TMP/poll-$1"; }
{
  echo "### sysbox $OLD → $NEW, docs/install.md's commands"
  echo "| | seconds |"; echo "|---|---|"
  echo "| Step 1, get ready (everything runs) | ${took[1]} |"
  echo "| Step 2, stop | ${took[2]} |"
  echo "| Step 3, replace, start Purgatorium | ${took[3]} |"
  echo "| From the start of step 2 until the last command returned | $stack_up |"
  echo "| ... until Purgatorium answered | $api_back |"
  echo "| ... until the one that never sleeps ran, at most | $never_back |"
  echo "| An app in a sysbox sandbox was down for a visitor | $(down_for run || echo '?') |"
  echo "| A page in a sysbox-vm sandbox was down for a visitor | $(down_for vm || echo '?') |"
  echo "| The sleeping one: from the visit until its app answered | $woke |"
} | tee "$TMP/table"
[ -z "${GITHUB_STEP_SUMMARY:-}" ] || cat "$TMP/table" >> "$GITHUB_STEP_SUMMARY"
pass "Done"
