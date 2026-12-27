#!/usr/bin/env bash
# Integration test: a folder of the host in a sandbox of its own, as `p9m sbx .` asks for it (scripts/sbx.mjs), and at the
# end by `p9m sbx .` itself, if the stack is an install's (its folder has bin/p9m). On Linux: the folder and a disk's flags under it are made with sudo.
# A folder is allowed (services/local/run.ts allow) while a sandbox runs, which is not restarted by it. Then: one is made
# for the folder and found again; files are seen from both sides, and who owns what is made inside is said; a
# container started from the folder has it by a relative path; the home is there after sleep and deep sleep; it runs as long as it is kept awake and sleeps afterwards, a terminal left behind or
# not; a read-only one refuses a write.
# The image of templates/workspace has to be one a sandbox can pull. It recreates services of the stack (HOST_MOUNT_ROOTS
# in its .env, put back at the end), and p9m sbx . adds a line to /etc/fstab (put back too): for a throw-away server.
#
# Usage: P9M_TOKEN=… bash tests/sbx.sh   (in the folder of the stack's docker-compose.yml and .env)
#
# Env vars (optional): P9M_API (http://localhost:8081), SBX_ROOT (/srv/p9m-sbx-test: made here, must not be there),
# SBX_PART: a part alone, each on a server of its own: sandbox (scripts/sbx.mjs), command (p9m sbx . itself; empty: both)

set -euo pipefail
# The p9m command of an install refuses without it: it is not for users yet
export P9M_UNRELEASED=1
. "$(dirname "$0")/sandbox-exec.sh"   # sbx, name_of, unnamed

P9M_API="${P9M_API:-http://localhost:8081}"
SBX_ROOT="${SBX_ROOT:-/srv/p9m-sbx-test}"
SBX_PART="${SBX_PART:-}"
case "$SBX_PART" in '' | sandbox | command) ;; *) echo "SBX_PART is sandbox, command or empty, not $SBX_PART"; exit 2 ;; esac
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
# An owner that neither the host nor the image has
OWNER=12345:12346

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

[ -f .env ] || fail "no .env here: run this in the folder of the stack"
[ ! -e "$SBX_ROOT" ] || fail "$SBX_ROOT is there already"
MADE=() env_saved='' fstab_saved='' window='' mine=''   # the sandboxes of this test, from the creates' answers; whether .env and /etc/fstab have to be put back
work=$(mktemp -d) FSTAB=/etc/fstab

# The computer's own fstab, as it was. A second Ctrl+C does not end this one, nor what it runs
fstab_back() {
  local code=0
  trap '' INT TERM HUP
  sudo cp "$work/fstab" "$FSTAB" || code=1
  trap - INT TERM HUP
  return "$code"
}
cleanup() {
  local kept=''
  set +e
  # First: what follows takes minutes, and may be cut off
  if [ -n "$fstab_saved" ] && ! fstab_back; then
    kept=1
    echo "WARN: $FSTAB was not put back (above). As it was it is in $work/fstab. To put it back: sudo cp $work/fstab $FSTAB"
  fi
  [ -z "$window" ] || kill -- "-$window" 2>/dev/null
  for n in "${MADE[@]}"; do
    info "Cleanup: deleting $n"
    curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$n"
  done
  if [ -n "$env_saved" ]; then
    cat "$work/env" > .env
    docker compose up -d --wait >/dev/null 2>&1 || echo "WARN: the stack did not come back with its old .env"
  fi
  [ -n "$mine" ] && mountpoint -q "$mine" && sudo umount "$mine"
  mountpoint -q "$SBX_ROOT" && sudo umount "$SBX_ROOT"
  sudo rm -rf --one-file-system "$SBX_ROOT"
  if [ -z "$kept" ]; then rm -rf "$work"; return; fi
  # The only copy stays, the rest does not: .env is in there too
  find "$work" -mindepth 1 ! -path "$work/fstab" -delete
  echo "WARN: $FSTAB is still not as it was. To put it back: sudo cp $work/fstab $FSTAB"
  exit 1
}
trap cleanup EXIT

# Prints the status (000: no answer); the body is in $work/body
token() { curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "${@:3}" "$P9M_API$2" || true; }
script() { docker compose exec -T p9m-executor node /app/scripts/sbx.mjs "$@"; }
value() { sed -n "s/^$1=//p" <<<"$2"; }
# found SOURCE: what find answers, in FOUND; its failure is not "none"
found() { FOUND=$(script find --source "$1") || fail "sbx.mjs find --source $1"; }
# writable SANDBOX: what it answers for one that may change the files
writable() { printf 'NAME=%s\nWRITES=%s' "$1" "$1"; }
runs() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null || true)" = true ]; }
started() { docker inspect -f '{{.Id}} {{.State.StartedAt}}' "$1"; }
# dev SANDBOX TEXT: a command of the terminal's user in the folder
dev() { sbx "$1" docker exec -u dev -w /mnt/workspace workspace bash -lc "$2"; }
# Waits until the terminal can be opened; its words are then in WORDS
words() {
  local out line
  out=$(script shell "$1") || fail "sbx.mjs shell $1"
  WORDS=(); while IFS= read -r line; do WORDS+=("${line#ARG=}"); done <<<"$out"
}
# make SOURCE [--readonly]: a new sandbox, its name in NEW
make() {
  local out
  out=$(script create --source "$@") || fail "sbx.mjs create --source $*"
  NEW=$(value NAME "$out")
  [ -n "$NEW" ] || { unnamed "create"; fail "sbx.mjs create says: $out"; }
  MADE+=("$NEW")
  [[ "$(value URL "$out")" == http*"$NEW" ]] || fail "create gave no address: $out"
}

echo ""
echo "=== A folder in a sandbox: integration test ==="

# ── The folder is allowed ────────────────────────────────────────────────────
folder="$SBX_ROOT/it's é shop" other="$SBX_ROOT/read only"
sudo mkdir -p "$folder" "$other"
sudo chown "$OWNER" "$folder" "$other"
sudo mount --bind "$SBX_ROOT" "$SBX_ROOT"
sudo mount -o remount,bind,nosuid,nodev "$SBX_ROOT"

code=$(token POST /sandboxes -d '{"template":"empty"}')
bystander=$(name_of "$(cat "$work/body")") || { unnamed "create ($code)"; fail "POST /sandboxes answered $code: $(head -c 300 "$work/body")"; }
MADE+=("$bystander")
before=$(started "$bystander")
# p9m sbx . writes in it too
cat .env > "$work/env"; env_saved=1

# Not indented, up to its fi
if [ "$SBX_PART" != command ]; then
if script create --source "$folder" > "$work/out" 2> "$work/err"; then
  MADE+=("$(value NAME "$(cat "$work/out")")"); fail "a folder that is not allowed was taken"
fi
grep -q 'HOST_MOUNT_ROOTS' "$work/err" || fail "refused, but not for HOST_MOUNT_ROOTS: $(cat "$work/err")"
found "$folder"; [ -z "$FOUND" ] || fail "a refused create left a sandbox"
pass "a folder that is not allowed: refused, no sandbox made"

image=$(docker inspect -f '{{.Config.Image}}' "$(docker compose ps -q p9m)")
for f in "$folder" "$other"; do
  if out=$(docker run --rm --network none --user "$(stat -c %u:%g .env)" -v "$PWD:/p9m" --entrypoint node_modules/.bin/tsx "$image" services/local/run.ts allow --source "$f" --p9m "$PWD" --docker "$(docker info -f '{{.DockerRootDir}}')" 2> "$work/err"); then
    [ "$out" = ADDED=yes ] || fail "allow says: $out"
  else
    # A stack that no install made: allow leaves its .env alone
    info "allow: $(cat "$work/err")"
    had=$(sed -n 's/^HOST_MOUNT_ROOTS=//p' .env | tail -1)
    printf '\nHOST_MOUNT_ROOTS="%s"\n' "$(sed 's/^"\(.*\)"$/\1/' <<<"${had:+$had,}$f" | tr -d '"')" >> .env
  fi
done
docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d"; }
[ "$(started "$bystander")" = "$before" ] || fail "$bystander was restarted by it"
pass "both folders are allowed; $bystander ran on"

# ── One for the folder, found again ──────────────────────────────────────────
echo outside | sudo tee "$folder/from-outside" >/dev/null
make "$folder"; box=$NEW
found "$folder"; [ "$FOUND" = "$(writable "$box")" ] || fail "find: $FOUND, made: $box"
found "$other"; [ -z "$FOUND" ] || fail "find gives a sandbox for a folder that has none"
info "$box runs on $(docker inspect -f '{{index .Config.Labels "p9m.runtime"}}' "$box")"
words "$box"
pass "made, and found by its folder: $box"

# ── Files from both sides ────────────────────────────────────────────────────
[ "$(dev "$box" 'cat from-outside')" = outside ] || fail "the file made outside is not seen inside"
# Through the terminal's own words, on a terminal
printf 'echo inside > from-inside; mkdir d; touch d/f; exit\n' | command script -qec "docker$(printf ' %q' "${WORDS[@]}")" /dev/null > "$work/tty" || { cat "$work/tty"; fail "the terminal ended with an error"; }
[ "$(sudo cat "$folder/from-inside")" = inside ] || fail "the file made in the terminal is not seen outside"
for f in from-inside d d/f; do
  is=$(sudo stat -c %u:%g "$folder/$f")
  [ "$is" = "$OWNER" ] || fail "$f, made inside, belongs to $is on the host; its folder's owner is $OWNER"
done
[ "$(sudo stat -c %u:%g "$folder"):$(sudo stat -c %u:%g "$folder/from-outside")" = "$OWNER:0:0" ] || fail "the owner of the folder, or of a file in it, was changed"
dev "$box" 'docker ps >/dev/null && git --version >/dev/null && sudo -n true' || fail "docker, git or sudo does not work in the terminal"
pass "files are seen from both sides; what is made inside belongs to the folder's owner ($OWNER)"

# ── The folder in containers started from it ──────────────────────────────────
# The sandbox's Docker gets the path as the terminal has it. The image is the terminal's own, so nothing is pulled
own=$(sbx "$box" docker inspect -f '{{.Config.Image}}' workspace)
sudo mkdir "$folder/src"; echo source | sudo tee "$folder/src/file" >/dev/null
sudo tee "$folder/compose.yaml" >/dev/null <<END
services:
  app:
    image: $own
    pull_policy: never
    entrypoint: [cat, /app/file]
    volumes: ["./src:/app"]
END
out=$(dev "$box" 'docker compose run --rm -T app </dev/null') || fail "a compose file with ./src:/app does not start in the terminal"
[ "$out" = source ] || fail "a compose file with ./src:/app does not see the folder's file: $out"
out=$(dev "$box" "docker run --rm --pull never -v \"\$PWD\":/app --entrypoint cat $own /app/from-outside") || fail "docker run -v \"\$PWD\":/app does not see the folder's file"
[ "$out" = outside ] || fail "docker run -v \"\$PWD\":/app sees another folder: $out"
pass "./src:/app in a compose file and docker run -v \"\$PWD\":/app, started in the terminal, have the folder's files"

# ── The home stays ───────────────────────────────────────────────────────────
dev "$box" 'mkdir -p ~/.tool && echo kept > ~/.tool/session.json'
for way in stop deep-sleep; do
  code=$(token POST "/sandboxes/$box/$way"); [ "$code" = 200 ] || fail "$way: $code $(head -c 300 "$work/body")"
  ! runs "$box" || fail "$box runs after $way"
  found "$folder"; [ "$FOUND" = "$(writable "$box")" ] || fail "not found by its folder after $way"
  script wake "$box" || fail "sbx.mjs wake after $way"
  words "$box"
  [ "$(dev "$box" 'cat ~/.tool/session.json')" = kept ] || fail "the home's file is gone after $way"
  [ "$(dev "$box" 'cat from-inside')" = inside ] || fail "the folder is not there after $way"
done
pass "the home and the folder are there after sleep and deep sleep, and the sandbox is the same"

# ── A terminal that is not there ─────────────────────────────────────────────
# As a create leaves it that failed at the pull of its image
sbx "$box" docker rm -f workspace >/dev/null
words "$box"
[ "$(dev "$box" 'cat ~/.tool/session.json; cat from-inside')" = $'kept\ninside' ] || fail "the terminal that was made again has not its home and folder"
pass "a terminal that is not there is made when it is opened"

# ── Awake as long as it is asked to be ───────────────────────────────────────
code=$(token PATCH "/sandboxes/$box" -d '{"idle_timeout":"1m"}'); [ "$code" = 200 ] || fail "idle_timeout: $code $(head -c 300 "$work/body")"
# Its router is made anew with that time; until Traefik has it, awake says to try again
for ((i = 0; i < 15; i++)); do ! script awake "$box" >/dev/null 2>&1 || break; sleep 2; done
# What a closed window leaves: Docker lets the process of a lost docker exec run on
sbx "$box" docker exec -d -u dev workspace sleep 3600
end=$(( $(date +%s) + 180 ))
while [ "$(date +%s)" -lt "$end" ]; do
  out=$(script awake "$box") || fail "sbx.mjs awake"
  next=$(value NEXT "$out")
  [ "$next" -ge 20 ] && [ "$next" -le 60 ] || fail "awake: NEXT=$next with an idle time of a minute"
  sleep "$next"
  runs "$box" || fail "$box sleeps although it is kept awake"
done
pass "kept awake: it runs after 3 minutes with an idle time of 1"
end=$(( $(date +%s) + 180 ))
while runs "$box"; do [ "$(date +%s)" -lt "$end" ] || fail "$box still runs 3 minutes after the last awake"; sleep 5; done
if script awake "$box" 2> "$work/err"; then fail "awake took a sleeping sandbox"; fi
! runs "$box" || fail "awake woke it"
pass "no longer kept awake: it sleeps, although a process of a terminal was left in it"

# ── Read-only ────────────────────────────────────────────────────────────────
echo outside | sudo tee "$other/from-outside" >/dev/null
make "$other" --readonly
words "$NEW"
[ "$(dev "$NEW" 'cat from-outside')" = outside ] || fail "the read-only folder is not seen inside"
for as in '' 'sudo -n '; do
  if dev "$NEW" "${as}touch new" 2> "$work/err"; then fail "a write in a read-only folder was taken (${as:-as dev})"; fi
  grep -qi 'read-only' "$work/err" || fail "the write failed for another reason: $(cat "$work/err")"
done
[ ! -e "$other/new" ] || fail "the file is there all the same"
pass "a read-only folder refuses a write, root's too"
fi

if [ "$SBX_PART" = sandbox ]; then
  echo ""
  echo "=== All checks of this part passed ==="
  exit 0
fi

# ── The command itself ───────────────────────────────────────────────────────
if [ ! -x bin/p9m ]; then
  [ -z "$SBX_PART" ] || fail "there is no bin/p9m here: this stack is not an install's"
  info "NOT TESTED: p9m sbx . (there is no bin/p9m here: this stack is not an install's)"
  echo ""
  echo "=== All other checks passed ==="
  exit 0
fi
command="$PWD/bin/p9m"
mine="$SBX_ROOT/p9m's é #1" look="$SBX_ROOT/p9m to read"
sudo mkdir -p "$mine" "$look"; sudo chown "$OWNER" "$mine" "$look"
echo outside | sudo tee "$mine/from-outside" "$look/from-outside" >/dev/null
# waits COUNT TEXT: until the window has shown it on so many lines. It fails when p9m ended before, and after 10 minutes,
# which is then in $work/late
waits() {
  local i
  for ((i = 0; i < 600; i++)); do
    [ "$(grep -c "$2" "$work/window")" -lt "$1" ] || return 0
    ! grep -q '^Script done' "$work/window" || return 1
    sleep 1
  done
  echo "$2" > "$work/late"
  return 1
}
# in_window FOLDER ANSWERS TEXT [AFTER [OPEN]]: p9m sbx . there on a terminal: a line of ANSWERS to each of its questions, once
# that is asked (what is typed before, a command of p9m's may take for its own input), and TEXT once the sandbox's
# prompt is there, or p9m has said that it opens none. AFTER: what the window's shell does when p9m ended.
# OPEN: seconds until the terminal's input ends, which ends its shell as Ctrl+D does. Its exit status is p9m's; what was shown: $work/window
in_window() {
  local code=0
  : > "$work/window"; rm -f "$work/late"
  { n=0
    while IFS= read -r answer; do n=$((n + 1)); waits "$n" '\[N\] no' || exit 0; printf '%s\n' "$answer"; done < <(printf '%s' "$2")
    waits 1 ':/mnt/workspace\|was not opened' || exit 0
    printf '%s\n' "$3"; sleep "${5:-2}"; } \
    | command script -qefc "cd $(printf %q "$1") && $(printf %q "$command") sbx .; code=\$?; ${4:-:}; exit \$code" "$work/window" >/dev/null || code=$?
  [ ! -e "$work/late" ] || shown "p9m sbx . did not show this in 10 minutes: $(cat "$work/late")"
  return "$code"
}
shown() { cat "$work/window"; fail "$*"; }
ran=$(started "$bystander")

# Before the first p9m sbx ., which may write in it
[ -f "$FSTAB" ] || fail "no $FSTAB here"
cat "$FSTAB" > "$work/fstab"; fstab_saved=1
in_window "$mine" $'y\n' 'cat from-outside > from-inside; exit 7' && code=0 || code=$?
found "$mine"; box=$(value NAME "$FOUND"); [ -z "$box" ] || MADE+=("$box")
[ "$code" = 7 ] || shown "p9m sbx . ended with $code; its shell ended with 7"
[ "$(sudo cat "$mine/from-inside")" = outside ] || shown "a file is not seen from both sides"
grep -q "sandbox $box, http" "$work/window" || shown "it does not name $box"
[ "$(started "$bystander")" = "$ran" ] || fail "$bystander was restarted by it"
pass "p9m sbx .: made ($box), opened, files seen from both sides, the shell's exit status; $bystander ran on"

in_window "$mine" '' 'exit' || shown "the second p9m sbx . ended with $?"
found "$mine"; [ "$FOUND" = "$(writable "$box")" ] || fail "the second p9m sbx . made another: $FOUND"
grep -q "sandbox $box" "$work/window" || shown "the second one does not name $box"
pass "p9m sbx . again: the same sandbox, without a question"

# The folder is a plain one again, as after a restart of the computer without a line in fstab
# options: those of the mount in the volume that the sandbox has the folder from; Docker keeps them while it runs
options() {
  local volume
  volume=$(docker inspect -f '{{range .Mounts}}{{.Name}}{{println}}{{end}}' "$box" | grep -E '_host_[0-9a-f]{12}$') || fail "$box has no volume of a host folder" >&2
  sudo findmnt -n -o OPTIONS -M "$(docker volume inspect -f '{{.Mountpoint}}' "$volume")" || fail "$volume is not mounted" >&2
}
hard() { [[ ",$1," == *,nosuid,* && ",$1," == *,nodev,* ]]; }
opts=$(options); hard "$opts" || fail "$box was made on a mount with $opts"
script sleep "$box" || fail "sbx.mjs sleep"
sudo umount "$SBX_ROOT"
if in_window "$mine" $'n\n' 'exit'; then shown "p9m sbx . ended with 0 after a no to the mount"; fi
grep -q "$box was not opened" "$work/window" || shown "a no to the mount: it does not say that $box was not opened"
! runs "$box" || shown "a no to the mount: $box was started"
! mountpoint -q "$mine" || shown "a no to the mount: mounted all the same"
cmp -s "$FSTAB" "$work/fstab" || shown "a no to the mount: $FSTAB was changed"
pass "p9m sbx ., the folder no longer mounted with nosuid and nodev, no: the sandbox is not opened"

# Started past p9m, on the plain folder: a mount made now does not reach the volume that runs
script wake "$box" || fail "sbx.mjs wake"
opts=$(options); ! hard "$opts" || fail "the volume has $opts although the folder is a plain one"
ran_plain=$(started "$box")
if in_window "$mine" $'y\nn\n' 'exit'; then shown "p9m sbx . ended with 0 after a no to the sleep"; fi
mountpoint -q "$mine" || shown "a yes to the mount: not mounted"
grep -q "$box was not opened" "$work/window" || shown "a no to the sleep: it does not say that $box was not opened"
[ "$(started "$box")" = "$ran_plain" ] || shown "a no to the sleep: $box was restarted"
opts=$(options); ! hard "$opts" || fail "this shows nothing: Docker mounted the volume anew while $box ran"
in_window "$mine" $'y\n' 'cat from-outside > after-mount; exit' || shown "p9m sbx . after a yes to the sleep ended with $?"
[ "$(started "$box")" != "$ran_plain" ] || shown "a yes to the sleep: $box was not restarted"
opts=$(options); hard "$opts" || shown "$box runs on a mount with $opts"
[ "$(sudo cat "$mine/after-mount")" = outside ] || shown "the folder is not the same after the mount"
found "$mine"; [ "$FOUND" = "$(writable "$box")" ] || fail "p9m sbx . made another: $FOUND"
pass "p9m sbx ., the folder mounted so again, yes: the sandbox slept and runs on that mount"

in_window "$look" $'r\n' 'touch new; exit' && code=0 || code=$?
found "$look"; NEW=$(value NAME "$FOUND"); [ -n "$NEW" ] || shown "no read-only sandbox was made"
[ "$FOUND" = "NAME=$NEW" ] || shown "find says of the read-only one: $FOUND"
MADE+=("$NEW")
[ "$code" != 0 ] && grep -qi 'read-only file system' "$work/window" && [ ! -e "$look/new" ] || shown "a write in a read-only folder was taken"
pass "p9m sbx ., read-only: refuses a write"

code=$(token PATCH "/sandboxes/$box" -d '{"idle_timeout":"1m"}'); [ "$code" = 200 ] || fail "idle_timeout: $code $(head -c 300 "$work/body")"
# The window stays when p9m is killed, as a person's does
# In a group of its own, so that all of it can be ended
set -m; in_window "$mine" '' 'echo open' 'sleep 900' 900 & window=$!; set +m
for ((i = 0; i < 300; i++)); do ! grep -q ':/mnt/workspace' "$work/window" || break; sleep 1; done
[ "$i" -lt 300 ] || shown "no terminal in 5 minutes"
sleep 180
runs "$box" || shown "$box sleeps although its terminal is open"
pass "p9m sbx .: with the terminal open it runs after 3 minutes with an idle time of 1"
# Not the window's own shell: its words go on after the dot
launcher=$(pgrep -o -f "$command sbx \\.\$") || fail "p9m is not among the processes"
kill -9 "$launcher"
end=$(( $(date +%s) + 180 ))
while runs "$box"; do [ "$(date +%s)" -lt "$end" ] || fail "$box still runs 3 minutes after p9m was killed"; sleep 5; done
! pgrep -f "$command __awake" >/dev/null || fail "a process that keeps it awake is left"
pass "p9m killed with -9, its window still there: the sandbox sleeps, and no process of p9m is left"

echo ""
echo "=== All checks passed ==="
