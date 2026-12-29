#!/usr/bin/env bash
# Integration test: Traefik, Sablier and Purgatorium reach Docker only through docker-filter.
#   - none of them mounts the Docker socket;
#   - what the scripts before this one did (create, sleep, wake...) needed no call the filter refuses;
#   - through Traefik's socket, creating a container, reading its files or its logs is refused, and a container's
#     details come without its environment (the login service's holds ADMIN_TOKEN);
#   - an exec's command line is not in the event stream;
#   - from inside the executor's container (p9m-executor, the one that reaches Docker since 0.24.0): a privileged container, a bind of / or of the Docker socket, the host's
#     pid namespace, a capability, a backup's SYS_ADMIN without its seccomp profile, a container that is not a sandbox's or a helper, an image Purgatorium does not run, a second spelling of HostConfig, and
#     anything done to Traefik's container are refused; a plain helper is not; a command runs in a sandbox itself, not in
#     its frps, and nothing attaches to either; a sandbox's container mounts its own files by name, not another
#     sandbox's folder nor its own docker-compose.yml, and has the command and the OCI runtime of its runtime;
#   - DOCKER_RULES=report lets a call through and logs it, off lets it through without a word (.env is changed for it
#     and put back, the executor and the filter recreated);
#   - a runtime of one's own, added as docs/runtimes-templates.md says (its docker-compose.override.yml, word for word):
#     a sandbox is made from it, on an image that the shipped runtimes do not name;
#   - with HOST_MOUNT_ROOTS naming the folder above the install folder, which is not taken, and one beside it, which is:
#     a folder of that one is mounted into that sandbox
#     and unmounted; the install folder, what holds it and what is in it are refused, by the filter to the executor's own
#     container and by the API;
#   - with the filter recreated under them, Traefik and Sablier carry on: a sandbox sleeps and wakes (sablier-wake.sh).
#
# Run it from the stack's folder (where docker compose finds the stack), after the other scripts.
# Usage: bash tests/docker-filter.sh
#
# Env vars (optional):
#   P9M_API (http://localhost:8081), P9M_TOKEN (abc123)
#   FILTER_RESTART - 1 (default): also try DOCKER_RULES=report and off, a runtime of one's own, recreate the filter and run
#                    tests/sablier-wake.sh; 0: skip those parts (nothing is recreated, .env is not touched)

set -euo pipefail

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

here=$(cd "$(dirname "$0")" && pwd)
. "$here/sandbox-exec.sh"   # name_of, unnamed
p9m_id=$(docker compose ps -q p9m)
[ -n "$p9m_id" ] || fail "no p9m container: run this where docker compose finds the stack"
image=$(docker inspect --format '{{.Config.Image}}' "$p9m_id")
project=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project"}}' "$p9m_id")
executor_id=$(docker compose ps -q p9m-executor)
[ -n "$executor_id" ] || fail "no p9m-executor container: the docker-compose.yml of 0.24.0 or later runs one"
filter_log() { docker compose logs --no-color --no-log-prefix docker-filter 2>/dev/null; }
# has <text> <pattern>: the text in a variable, never a pipe into grep -q (it leaves at the first match, and with
# pipefail the writer's broken pipe would fail the check)
has() { grep -q -- "$2" <<<"$1"; }

# via <traefik|sablier> <METHOD> <path>: the call as that client would make it, from a throw-away container with no
# network that mounts only that client's socket folder. Prints the status, then the body.
via() {
  docker run --rm --network none -v "${project}_docker_filter_$1:/f:ro" --entrypoint node "$image" -e '
    const http = require("http")
    const [method, path] = process.argv.slice(1)
    const req = http.request({ socketPath: "/f/docker.sock", method, path }, res => {
      let body = ""
      res.on("data", c => { body += c })
      res.on("end", () => { console.log(res.statusCode); console.log(body) })
    })
    req.on("error", e => { console.log("ERR " + e.message) })
    req.end()' "$2" "$3"
}
status_of() { head -1 <<<"$1"; }
# as_p9m <METHOD> <path> [body] [its type, JSON when not given]: the call from inside the executor's container, on the socket its Docker clients
# use (DOCKER_HOST). Prints the status, then the body.
as_p9m() {
  docker compose exec -T p9m-executor node -e '
    const http = require("http")
    const [method, path, body, type] = process.argv.slice(1)
    const headers = body ? { "content-type": type || "application/json", "content-length": Buffer.byteLength(body) } : {}
    const socketPath = (process.env.DOCKER_HOST || "unix:///var/run/docker.sock").replace(/^unix:\/\//, "")
    const req = http.request({ socketPath, method, path, headers }, res => {
      let text = ""
      res.on("data", c => { text += c })
      res.on("end", () => { console.log(res.statusCode); console.log(text) })
    })
    req.on("error", e => { console.log("ERR " + e.message) })
    req.end(body || undefined)' "$@"
}
p9m_refused() { # p9m_refused <what> <the field and the rule it is refused for> <METHOD> <path> [body] [its type]
  local what=$1 why=$2 out; shift 2
  out=$(as_p9m "$@")
  [ "$(status_of "$out")" = 403 ] || fail "Purgatorium: $what was not refused: ${out:0:300}"
  # Another rule than this one's would hide that this one is gone
  [[ "$out" = *'docker-filter: refused: '*"$why"* ]] || fail "Purgatorium: $what was refused, but not for '$why': ${out:0:300}"
  pass "Purgatorium: $what is refused"
}
HELPER_IMAGE=ghcr.io/csakaszamok/alpine:3.22
# helper <HostConfig as json> [more top-level fields, with a leading comma]: the create body of a helper container
helper() { printf '{"Image":"%s","Cmd":["true"],"Labels":{"p9m.helper":"nudge"},"HostConfig":%s%s}' "$HELPER_IMAGE" "$1" "${2:-}"; }
refused() { # refused <client> <METHOD> <path> <what>
  local out; out=$(via "$1" "$2" "$3")
  [ "$(status_of "$out")" = 403 ] && pass "$1: $4 is refused" || fail "$1: $4 was not refused: ${out:0:300}"
}

echo ""
echo "=== Docker filter integration test ==="

# ── 1. No socket in Traefik, Sablier, the web and the executor ───────────────
for svc in traefik sablier p9m p9m-executor; do
  id=$(docker compose ps -q "$svc")
  [ -n "$id" ] || fail "no $svc container"
  mounts=$(docker inspect --format '{{range .Mounts}}{{println .Source}}{{end}}' "$id")
  if has "$mounts" 'docker\.sock$'; then fail "$svc mounts the Docker socket"; fi
  pass "$svc does not mount the Docker socket"
done
# The web reaches no Docker at all: no filter socket either
web_mounts=$(docker inspect --format '{{range .Mounts}}{{println .Destination}}{{end}}' "$p9m_id")
if has "$web_mounts" '^/run/docker-filter'; then fail "the web mounts a docker-filter socket"; fi
pass "the web mounts no docker-filter socket"
[ "$(docker inspect --format '{{.HostConfig.NetworkMode}}' "$(docker compose ps -q docker-filter)")" = none ] \
  && pass "docker-filter has no network" || fail "docker-filter has a network"

# ── 2. Nothing they needed was refused ───────────────────────────────────────
log=$(filter_log)
if has "$log" ' refused '; then
  grep ' refused ' <<<"$log" | sort | uniq -c
  fail "the filter refused calls of Traefik, Sablier or Purgatorium (above): a rule is missing in services/dockerFilter/rules.ts or p9mRules.ts, or they call more than they should"
fi
pass "the filter refused nothing so far"

# ── 3. The calls each client really makes (for the record) ───────────────────
info "calls seen so far:"
grep ' first ' <<<"$log" | sed 's/^/     /' || true

# ── 4. What Traefik's socket does not give ───────────────────────────────────
refused traefik POST /containers/create "creating a container"
refused traefik GET "/containers/$p9m_id/archive?path=/app/data" "downloading a container's files"
refused traefik GET "/containers/$p9m_id/logs?stdout=1" "reading a container's logs"
refused traefik POST "/containers/$p9m_id/exec" "running a command in a container"
refused traefik GET /images/json "listing images"
refused traefik POST "/containers/$p9m_id/stop" "stopping a container"
refused traefik GET "/containers/$p9m_id/../../images/json" "a path that climbs out"
refused sablier POST /containers/create "creating a container"
refused sablier GET "/containers/$p9m_id/archive?path=/app/data" "downloading a container's files"
# Only a sandbox's (sablier-wake.sh, below, has one stopped and woken). Start: were it let through, nothing would stop
for svc in p9m traefik docker-filter; do refused sablier POST "/containers/$(docker compose ps -q "$svc")/start" "starting $svc, a container of the stack"; done
has "$(filter_log)" 'refused sablier POST /containers/.*/start: whose: container' || fail "the log does not say why Sablier's start was refused"

# ── 4a. The volume of the sandboxes' files: the filter's own ─────────────────
boxes=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/opt/sandboxes"}}{{.Source}}{{end}}{{end}}' "$(docker compose ps -q docker-filter)")
[ "$(docker volume inspect --format '{{.Driver}} {{.Options.type}} {{.Options.o}} {{.Options.device}}' "${project}_sandboxes")" = "local none bind,slave $boxes" ] \
  && pass "docker-filter made ${project}_sandboxes, a bind of $boxes" || fail "${project}_sandboxes: $(docker volume inspect "${project}_sandboxes" 2>&1)"
out=$(as_p9m GET "/volumes/${project}_sandboxes")
[ "$(status_of "$out")" = 200 ] && pass "Purgatorium: reads that volume, as compose does with an external one" || fail "the executor cannot read ${project}_sandboxes: ${out:0:300}"
# Gone (docker volume prune -a): compose looks it up before any create, and must find it. A container that has it keeps it
if docker volume rm "${project}_sandboxes" >/dev/null 2>&1; then
  out=$(as_p9m GET "/volumes/${project}_sandboxes")
  [ "$(status_of "$out")" = 200 ] && [ "$(docker volume inspect --format '{{.Options.device}}' "${project}_sandboxes")" = "$boxes" ] \
    && pass "that volume, removed, is made again when it is looked up" || fail "${project}_sandboxes was removed and is not made again: ${out:0:300}"
else info "${project}_sandboxes is in use: not removed to see it made again"; fi
p9m_refused "removing the volume of the sandboxes' files" "volume (rule: whose)" DELETE "/volumes/${project}_sandboxes"
p9m_refused "making a volume of that name" "Labels.com.docker.compose.project (rule: whose)" POST /volumes/create "{\"Name\":\"${project}_sandboxes\",\"Labels\":{\"com.docker.compose.project\":\"$project\"}}"
probe_volume() { # probe_volume <DriverOpts as json>: the create of a volume of a sandbox's
  printf '{"Name":"p9m-filter-probe_system_etc","Driver":"local","Labels":{"com.docker.compose.project":"p9m-filter-probe"},"DriverOpts":%s}' "$1"
}
p9m_refused "a volume of a sandbox's that is a folder of the host" "DriverOpts (rule: overlay" POST /volumes/create "$(probe_volume '{"type":"none","o":"bind","device":"/etc"}')"
p9m_refused "an overlay on a folder the executor can write (a base from before 0.26)" "DriverOpts.o (rule: overlay" POST /volumes/create \
  "$(probe_volume "{\"type\":\"overlay\",\"device\":\"overlay\",\"o\":\"lowerdir=$boxes/.Bases/x/etc,upperdir=$boxes/admin/p9m-filter-probe/system/etc/upper,workdir=$boxes/admin/p9m-filter-probe/system/etc/work\"}")"
# The volume behind a sandbox's system folders, swapped: Docker lets it go while a container waits on its overlay, and at
# that container's start mounts whatever has its name then. So nothing else ever gets the name, nor a mount of it
probe=p9m-filter-probe probe_key="sha256.$(printf 'e%.0s' $(seq 64)).1.1" probe_helper=''
drop_probe_volumes() {
  [ -z "$probe_helper" ] || docker rm -f "$probe_helper" >/dev/null 2>&1 || true
  docker volume rm -f "${probe}_system_etc" "${probe}_system" "${project}_base_$probe_key" >/dev/null 2>&1 || true
}
trap drop_probe_volumes EXIT
made_volume() { # made_volume <what> <body>
  local out; out=$(as_p9m POST /volumes/create "$2")
  [ "$(status_of "$out")" = 201 ] || fail "Purgatorium cannot make $1: ${out:0:300}"
}
own_labels="\"com.docker.compose.project\":\"$probe\""
reads() { printf '{"Image":"%s","Cmd":["tar","czf","-","-C","/data","."],"Labels":{"p9m.helper":"export"},"HostConfig":{"NetworkMode":"none","Mounts":[{"Type":"volume","Source":"%s","Target":"/data","VolumeOptions":{"NoCopy":true}}]}}' "$HELPER_IMAGE" "$1"; }
made_volume "a base" "{\"Name\":\"${project}_base_$probe_key\",\"Labels\":{\"p9m.base\":\"$project\"}}"
made_volume "the volume behind a sandbox's system folders" "{\"Name\":\"${probe}_system\",\"Labels\":{$own_labels,\"p9m.system\":\"$project\"}}"
base_at=$(docker volume inspect --format '{{.Mountpoint}}' "${project}_base_$probe_key") system_at=$(docker volume inspect --format '{{.Mountpoint}}' "${probe}_system")
made_volume "their overlay" "$(probe_volume "{\"type\":\"overlay\",\"device\":\"overlay\",\"o\":\"lowerdir=$base_at/etc,upperdir=$system_at/etc/upper,workdir=$system_at/etc/work\"}")"
out=$(as_p9m POST /containers/create "$(reads "${probe}_system_etc")")
[ "$(status_of "$out")" = 201 ] || fail "Purgatorium cannot make a helper on that overlay: ${out:0:300}"
probe_helper=$(sed -n 's/.*"Id":"\([0-9a-f]*\)".*/\1/p' <<<"$out")
out=$(as_p9m DELETE "/volumes/${probe}_system")
[ "$(status_of "$out")" = 204 ] || fail "the volume behind the overlay was not removed, so the next check shows nothing: ${out:0:300}"
p9m_refused "an ordinary volume in the place of the one behind a sandbox's system folders" "Name (rule: a volume whose name ends with _system" POST /volumes/create "{\"Name\":\"${probe}_system\",\"Labels\":{$own_labels}}"
docker volume create --label "com.docker.compose.project=$probe" "${probe}_system" >/dev/null || fail "cannot make ${probe}_system without its label"
p9m_refused "a helper on such a volume, made without the label" "HostConfig.Mounts[0].Source (rule: the volumes behind a sandbox's system folders" POST /containers/create "$(reads "${probe}_system")"
drop_probe_volumes; trap - EXIT
p9m_refused "a helper with every sandbox's files" "HostConfig.Mounts[0].Source (rule: volume)" POST /containers/create "$(helper "{\"Mounts\":[{\"Type\":\"volume\",\"Source\":\"${project}_sandboxes\",\"Target\":\"/x\"}]}")"

# ── 5. A container's details, without its secrets ────────────────────────────
# The login service's: it holds them
login_id=$(docker compose ps -q p9m-login)
[ -n "$login_id" ] || fail "no p9m-login container: the docker-compose.yml of 0.26.0 or later runs one"
out=$(via traefik GET "/containers/$login_id/json")
[ "$(status_of "$out")" = 200 ] || fail "Traefik cannot read a container's details: ${out:0:300}"
has "$out" 'com.docker.compose.service' && pass "Traefik reads a container's labels" || fail "no labels in the details"
if has "$out" '"Env"\|ADMIN_TOKEN\|"Cmd"\|"Mounts"\|"Binds"'; then fail "a container's details still hold its environment, command or mounts"; fi
own=$(docker inspect "$login_id")
has "$own" 'ADMIN_TOKEN' || fail "the test proves nothing: Docker's own answer has no ADMIN_TOKEN"
pass "the details hold no environment, command or mounts (Docker's own answer has ADMIN_TOKEN)"
out=$(via traefik GET "/containers/json")
[ "$(status_of "$out")" = 200 ] || fail "Traefik cannot list the containers"
if has "$out" '"Command"\|"Mounts"'; then fail "the list still holds commands or mounts"; fi
pass "the list holds no command or mounts"
# Traefik gets the running containers with a router only, though it asks for all: a list of every sleeping one is slow
off_id=$(docker create --label traefik.enable=true "$HELPER_IMAGE" true) || fail "cannot make a stopped container with a router's label"
out=$(via traefik GET "/containers/json?all=1")
all=$(via sablier GET "/containers/json?all=1")
docker rm "$off_id" >/dev/null
has "$all" "\"Id\":\"$off_id\"" || fail "the test proves nothing: Sablier's list, of all containers, does not have the stopped one"
has "$out" "\"Id\":\"$p9m_id\"" || fail "Traefik's list does not have Purgatorium's own container, which it routes to: ${out:0:300}"
if has "$out" "\"Id\":\"$off_id\""; then fail "Traefik's list has a stopped container"; fi
if has "$out" "\"Id\":\"$login_id\""; then fail "Traefik's list has the login service, which has no router"; fi
pass "Traefik's list has the running containers with a router only, though it asks for all"

# ── 6. No exec in the event stream ───────────────────────────────────────────
probe="filter-probe-$$-$RANDOM"
since=$(date +%s)
docker compose exec -T p9m sh -c "true $probe" >/dev/null
sleep 2
now=$(date +%s)
own=$(docker events --since "$since" --until "$now")
has "$own" "$probe" || fail "the test proves nothing: Docker's own events hold no exec with $probe"
out=$(via traefik GET "/events?since=$since&until=$now")
[ "$(status_of "$out")" = 200 ] || fail "Traefik cannot read the events: ${out:0:300}"
if has "$out" "$probe\|exec_"; then fail "an exec's command line is in the event stream"; fi
pass "an exec's command line is not in the event stream (it is in Docker's own)"

# ── 7. What Purgatorium's socket does not give ───────────────────────────────
traefik_id=$(docker compose ps -q traefik)
p9m_refused "a CPU weight for a container of the stack" "container (rule: whose)" POST "/containers/$traefik_id/update" '{"CpuShares":1024}'
p9m_refused "a privileged container" "HostConfig.Privileged (rule: not allowed)" POST /containers/create "$(helper '{"Privileged":true}')"
p9m_refused "a bind of the host's root" "HostConfig.Binds[0] (rule: bind)" POST /containers/create "$(helper '{"Binds":["/:/host"]}')"
p9m_refused "a bind of /etc, read-only" "HostConfig.Binds[0] (rule: bind)" POST /containers/create "$(helper '{"Binds":["/etc:/host-etc:ro"]}')"
p9m_refused "a bind of the Docker socket" "HostConfig.Binds[0] (rule: bind)" POST /containers/create "$(helper '{"Binds":["/var/run/docker.sock:/var/run/docker.sock"]}')"
p9m_refused "a mount of the host's root" "HostConfig.Mounts[0].Source (rule: bind)" POST /containers/create "$(helper '{"Mounts":[{"Type":"bind","Source":"/","Target":"/host"}]}')"
p9m_refused "the host's pid namespace" "HostConfig.PidMode (rule: not allowed)" POST /containers/create "$(helper '{"PidMode":"host"}')"
p9m_refused "the host's network" "HostConfig.NetworkMode (rule: network)" POST /containers/create "$(helper '{"NetworkMode":"host"}')"
p9m_refused "a capability" "HostConfig.CapAdd (rule: capability)" POST /containers/create "$(helper '{"CapAdd":["SYS_ADMIN"]}')"
restic_image=$(sed -n "s/^export const RESTIC_IMAGE = '\(.*\)'\r\{0,1\}$/\1/p" "$here/../services/backup/restic.ts")
[ -n "$restic_image" ] || fail "restic's image was not found in services/backup/restic.ts"
for security in '[]' '["seccomp=unconfined"]' '["seccomp={}"]'; do
  p9m_refused "a backup's SYS_ADMIN without its seccomp profile ($security)" "HostConfig.SecurityOpt (rule: security option)" POST /containers/create \
    "{\"Image\":\"$restic_image\",\"Cmd\":[\"snapshots\",\"--json\"],\"Labels\":{\"p9m.helper\":\"restic\"},\"HostConfig\":{\"CapAdd\":[\"SYS_ADMIN\"],\"SecurityOpt\":$security}}"
done
p9m_refused "a device" "HostConfig.Devices[0].PathOnHost (rule: value)" POST /containers/create "$(helper '{"Devices":[{"PathOnHost":"/dev/sda","PathInContainer":"/dev/sda","CgroupPermissions":"rwm"}]}')"
p9m_refused "another container's volumes" "HostConfig.VolumesFrom (rule: not allowed)" POST /containers/create "$(helper "{\"VolumesFrom\":[\"$p9m_id\"]}")"
p9m_refused "the executor's own volumes" "HostConfig.VolumesFrom (rule: not allowed)" POST /containers/create "$(helper "{\"VolumesFrom\":[\"$executor_id\"]}")"
p9m_refused "a second spelling of HostConfig" "hostconfig (rule: a key given twice)" POST /containers/create "$(helper '{}' ',"hostconfig":{"Privileged":true}')"
p9m_refused "a field the rules do not know" "HostConfig.NoSuchField (rule: not allowed)" POST /containers/create "$(helper '{"NoSuchField":"x"}')"
p9m_refused "a helper with another command" "Cmd (rule: helper)" POST /containers/create "{\"Image\":\"$HELPER_IMAGE\",\"Cmd\":[\"id\"],\"Labels\":{\"p9m.helper\":\"nudge\"}}"
p9m_refused "a helper of an unknown kind" "Cmd (rule: helper)" POST /containers/create "{\"Image\":\"$HELPER_IMAGE\",\"Cmd\":[\"true\"],\"Labels\":{\"p9m.helper\":\"probe\"}}"
p9m_refused "a helper on another image" "Image (rule: image)" POST /containers/create '{"Image":"alpine:3.22","Cmd":["true"],"Labels":{"p9m.helper":"nudge"}}'
p9m_refused "pulling an image Purgatorium does not run" "fromImage (rule: image)" POST "/images/create?fromImage=ghcr.io%2Fcsakaszamok%2Fbusybox&tag=1.36"
p9m_refused "a pull whose form body names another image" "Content-Type (rule: form)" POST "/images/create?fromImage=ghcr.io%2Fcsakaszamok%2Falpine&tag=3.22" \
  "fromImage=ghcr.io/csakaszamok/busybox&tag=1.36" application/x-www-form-urlencoded
p9m_refused "a container that is nobody's" "Labels (rule: shape)" POST /containers/create "{\"Image\":\"$HELPER_IMAGE\",\"Cmd\":[\"true\"]}"
p9m_refused "a container in Purgatorium's own project" "Labels.com.docker.compose.project (rule: whose)" POST /containers/create \
  "{\"Image\":\"$HELPER_IMAGE\",\"Cmd\":[\"true\"],\"Labels\":{\"com.docker.compose.project\":\"$project\"}}"
p9m_refused "stopping Traefik" "container (rule: whose)" POST "/containers/$traefik_id/stop"
p9m_refused "removing Traefik" "container (rule: whose)" DELETE "/containers/$traefik_id?force=true"
p9m_refused "running a command in Traefik" "container (rule: whose)" POST "/containers/$traefik_id/exec" '{"Cmd":["true"]}'
p9m_refused "downloading a container's files" "(rule: call)" GET "/containers/$p9m_id/archive?path=/app/data"
p9m_refused "building an image" "(rule: call)" POST /build
p9m_refused "the event stream" "(rule: call)" GET "/events?since=0&until=1"
p9m_refused "pruning volumes" "(rule: call)" POST /volumes/prune
p9m_refused "removing a volume that is not a sandbox's" "volume (rule: whose)" DELETE "/volumes/${project}_registry_data"
p9m_refused "a path that climbs out" "path (rule: path)" GET "/images/../containers/$traefik_id/json"
# Someone else's anonymous volume (any image with a VOLUME line makes one): named like the sandboxes' own, held by none
anon=$(docker volume create "$(printf 'f%.0s' $(seq 64))")
p9m_refused "mounting someone else's anonymous volume" "HostConfig.Binds[0] (rule: volume)" POST /containers/create "$(helper "{\"Binds\":[\"$anon:/stolen\"]}")"
p9m_refused "removing someone else's anonymous volume" "volume (rule: whose)" DELETE "/volumes/$anon"
docker volume rm "$anon" >/dev/null || fail "the anonymous volume is gone: the filter let its removal through"
[ "$(docker inspect --format '{{.State.Running}}' "$traefik_id")" = true ] || fail "Traefik is not running after all that"
# The same helper without the extras passes: the refusals above are the rules', not a filter that refuses everything
out=$(as_p9m POST /containers/create "$(helper '{"NetworkMode":"none"}')")
[ "$(status_of "$out")" = 201 ] || fail "Purgatorium cannot create a plain helper container: ${out:0:300}"
made=$(sed -n 's/.*"Id":"\([0-9a-f]*\)".*/\1/p' <<<"$out")
out=$(as_p9m DELETE "/containers/$made")
[ "$(status_of "$out")" = 204 ] || fail "Purgatorium cannot remove its helper container: ${out:0:300}"
pass "Purgatorium creates and removes a plain helper container"
# Two stand-ins for a sandbox's containers, by the labels compose writes (this script may run where no sandbox is):
# commands run in the sandbox itself only, and nothing attaches to either
probe_sandbox="p9m-filter-probe-$$"
stand_in() { # stand_in <service> <name> [network] [the sandboxes folder in its label]
  docker run -d --name "$2" --network "${3:-none}" --label "com.docker.compose.project=$probe_sandbox" --label "com.docker.compose.service=$1" \
    --label "com.docker.compose.project.working_dir=${4:-/opt/sandboxes}/admin/$probe_sandbox" "$HELPER_IMAGE" sleep 300 >/dev/null || fail "cannot start the stand-in $2"
}
drop_stand_ins() { docker rm -f "$probe_sandbox" "$probe_sandbox-dns" "$probe_sandbox-frps" "$probe_sandbox-socat" >/dev/null 2>&1 || true; }
trap drop_stand_ins EXIT
stand_in sandbox "$probe_sandbox"
stand_in frps "$probe_sandbox-frps" bridge
# The stand-in runs on the host's kernel, as a qemu sandbox's container does: only a command for its VM (made, not started)
out=$(as_p9m POST "/containers/$probe_sandbox/exec" '{"Cmd":["p9m-vm-exec","--","true"]}')
[ "$(status_of "$out")" = 201 ] || fail "Purgatorium cannot make a command in a sandbox: ${out:0:300}"
pass "Purgatorium makes a command in a sandbox"
p9m_refused "running a command beside a sandbox's VM" "Cmd (rule: in a sandbox that is a VM" POST "/containers/$probe_sandbox/exec" '{"Cmd":["true"]}'
p9m_refused "running a command in a sandbox's frps" "container (rule: exec)" POST "/containers/$probe_sandbox-frps/exec" '{"Cmd":["true"]}'
p9m_refused "attaching to a sandbox" "container (rule: attach)" POST "/containers/$probe_sandbox/attach?stream=1&stdin=1"
p9m_refused "attaching to a sandbox's frps" "container (rule: attach)" POST "/containers/$probe_sandbox-frps/attach?stream=1&stdin=1"
p9m_refused "renaming a sandbox to another name" "name (rule: name)" POST "/containers/$probe_sandbox/rename?name=traefik"
p9m_refused "a container under a name that is not its own" "name (rule: name)" POST "/containers/create?name=traefik" "$(helper '{}')"
p9m_refused "killing a sandbox's container" "container (rule: kill)" POST "/containers/$probe_sandbox/kill"
# What it mounts of the sandboxes folder: its own files, by name
sandboxes=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/opt/sandboxes"}}{{.Source}}{{end}}{{end}}' "$(docker compose ps -q docker-filter)")
[ -n "$sandboxes" ] || fail "docker-filter does not mount the sandboxes folder"
# beside <path below the sandboxes folder> [command] [more of HostConfig, with a leading comma]: the create body of that
# sandbox's dns container (on the stand-ins' image), which mounts it read-only where its settings file goes
beside() {
  printf '{"Image":"%s","Cmd":%s,"Labels":{"com.docker.compose.project":"%s","com.docker.compose.service":"dns","com.docker.compose.project.working_dir":"/opt/sandboxes/admin/%s"},"HostConfig":{"NetworkMode":"none","Mounts":[{"Type":"volume","Source":"%s_sandboxes","Target":"/etc/coredns/Corefile","ReadOnly":true,"VolumeOptions":{"NoCopy":true,"Subpath":"%s"}}]%s}}' \
    "$HELPER_IMAGE" "${2:-[\"-conf\",\"/etc/coredns/Corefile\"]}" "$probe_sandbox" "$probe_sandbox" "$project" "$1" "${3:-}"
}
# made <what> <answer>: it passed the rules. Docker looks a subpath up at the start only, so there is a container: gone again
made() {
  [ "$(status_of "$2")" = 201 ] || fail "Purgatorium: $1 did not pass the rules: ${2:0:300}"
  docker rm -f "$probe_sandbox-dns" >/dev/null
  pass "Purgatorium: $1 passes the rules"
}
p9m_refused "another sandbox's folder" "HostConfig.Mounts[0] (rule: a sandbox's container mounts only its own files" POST "/containers/create?name=$probe_sandbox-dns" "$(beside "admin/$probe_sandbox-other")"
p9m_refused "another sandbox's certificate" "HostConfig.Mounts[0] (rule: a sandbox's container mounts only its own files" POST "/containers/create?name=$probe_sandbox-dns" "$(beside "admin/$probe_sandbox-other/certs/server")"
p9m_refused "a sandbox's docker-compose.yml" "HostConfig.Mounts[0] (rule: a sandbox's container mounts only its own files" POST "/containers/create?name=$probe_sandbox-dns" "$(beside "admin/$probe_sandbox/docker-compose.yml")"
made "a sandbox's own Corefile" "$(as_p9m POST "/containers/create?name=$probe_sandbox-dns" "$(beside "admin/$probe_sandbox/Corefile")")"
# That same file by its path on the host, as releases before 0.26 mounted it
by_path=$(beside "admin/$probe_sandbox/Corefile" | sed "s#\"Mounts\":\[[^]]*\]#\"Binds\":[\"$sandboxes/admin/$probe_sandbox/Corefile:/etc/coredns/Corefile:ro\"]#")
out=$(as_p9m POST "/containers/create?name=$probe_sandbox-dns" "$by_path")
[ "$(status_of "$out")" = 403 ] && has "$out" 'a path of the host instead of a subpath' || fail "Purgatorium: a sandbox's own file by its path on the host was not refused: ${out:0:300}"
pass "Purgatorium: a sandbox's own file by its path on the host is refused, with the reason"
# One brought up by hand on the host has the host's folder in its label: Sablier and Purgatorium reach it (it runs: 304),
# but Purgatorium makes none like it
stand_in socat "$probe_sandbox-socat" none "$sandboxes"
out=$(via sablier POST "/containers/$probe_sandbox-socat/start")
[ "$(status_of "$out")" = 304 ] || fail "Sablier: a sandbox brought up by hand is refused: ${out:0:300}"
out=$(as_p9m POST "/containers/$probe_sandbox-socat/start")
[ "$(status_of "$out")" = 304 ] || fail "Purgatorium: a sandbox brought up by hand is refused: ${out:0:300}"
pass "a sandbox brought up by hand on the host is Sablier's and Purgatorium's to start"
body=$(beside "admin/$probe_sandbox/Corefile")
p9m_refused "a container with the host's folder in its label" "Labels.com.docker.compose.project (rule: whose)" POST "/containers/create?name=$probe_sandbox-dns" "${body/working_dir\":\"\/opt\/sandboxes/working_dir\":\"$sandboxes}"
# Its shape: that same container (accepted just now) with another command, on another OCI runtime, or as a service no
# runtime has
not_its_shape() { # not_its_shape <what> <the rule's words> <body>
  local out; out=$(as_p9m POST "/containers/create?name=$probe_sandbox-dns" "$3")
  [ "$(status_of "$out")" = 403 ] && has "$out" "$2" || fail "Purgatorium: $1 was not refused for its shape: ${out:0:300}"
  pass "Purgatorium: $1 is refused, with the reason"
}
not_its_shape "a sandbox's dns with a command of its own" 'only the command, user and health check' "$(beside "admin/$probe_sandbox/Corefile" '["sh"]')"
not_its_shape "a sandbox's dns on Kata" 'only on the OCI runtime' "$(beside "admin/$probe_sandbox/Corefile" '' ',"Runtime":"kata"')"
not_its_shape "a variable for a sandbox's dns" 'only the variables its runtime gives it' "$(beside "admin/$probe_sandbox/Corefile" | sed 's/"Labels":{/"Env":["X=1"],&/')"
not_its_shape "a second health check, spelled healthcheck" 'a key given twice' "$(beside "admin/$probe_sandbox/Corefile" | sed 's/"Labels":{/"Healthcheck":{},"healthcheck":{"Test":["CMD","id"]},&/')"
# Without the mount: which files one mounts is by its service too, and looked at first
other_service=$(beside "admin/$probe_sandbox/Corefile" | sed 's/"com.docker.compose.service":"dns"/"com.docker.compose.service":"extra"/; s/,"Mounts":\[[^]]*\]//')
out=$(as_p9m POST "/containers/create?name=$probe_sandbox-extra" "$other_service")
[ "$(status_of "$out")" = 403 ] && has "$out" 'a sandbox has only the containers' || fail "Purgatorium: a container no runtime has was not refused: ${out:0:300}"
pass "Purgatorium: a sandbox's container that no runtime has is refused, with the reason"
# What Traefik and Sablier read of it: that same container with a sandbox's Sablier labels passes, with a router it does not
labelled() { beside "admin/$probe_sandbox/Corefile" | sed "s/\"Labels\":{/&$1,/"; } # labelled <more labels, as JSON>
out=$(as_p9m POST "/containers/create?name=$probe_sandbox-dns" "$(labelled "\"sablier.enable\":\"true\",\"sablier.group\":\"$probe_sandbox\"")")
made "a container with its sandbox's own Sablier labels" "$out"
not_its_shape "a router of its own on a sandbox's container" 'only the Traefik and Sablier labels' "$(labelled '"traefik.http.routers.x.rule":"PathPrefix(`\/`)"')"
# Its names on traefik-net, where Purgatorium's services are
out=$(as_p9m POST /networks/traefik-net/connect "{\"Container\":\"$probe_sandbox-frps\",\"EndpointConfig\":{\"Aliases\":[\"p9m-registry-cache\"]}}")
[ "$(status_of "$out")" = 403 ] && has "$out" 'on traefik-net a sandbox has only its own names' || fail "Purgatorium: a sandbox's frps under the registry cache's name was not refused: ${out:0:300}"
pass "Purgatorium: a sandbox's frps under the registry cache's name is refused, with the reason"
out=$(as_p9m POST /networks/traefik-net/connect "{\"Container\":\"$probe_sandbox-frps\",\"EndpointConfig\":{\"Aliases\":[\"p9m\"]}}")
[ "$(status_of "$out")" = 403 ] && has "$out" 'on traefik-net a sandbox has only its own names' || fail "Purgatorium: a sandbox's frps under Purgatorium's own name was not refused: ${out:0:300}"
pass "Purgatorium: a sandbox's frps under Purgatorium's own name is refused, with the reason"
out=$(as_p9m POST /networks/traefik-net/connect "{\"Container\":\"$probe_sandbox-frps\",\"EndpointConfig\":{\"Aliases\":[\"frps\",\"$probe_sandbox\"]}}")
[ "$(status_of "$out")" = 200 ] || fail "Purgatorium: a sandbox's frps cannot join traefik-net under its own names: ${out:0:300}"
pass "Purgatorium: a sandbox's frps joins traefik-net under its own names"
p9m_refused "disconnecting a sandbox from a network" "(rule: call)" POST /networks/traefik-net/disconnect "{\"Container\":\"$probe_sandbox\"}"
# gVisor: a sandbox's image may have every capability there, its kernel being its own. No other image, and not on runc.
# The frps stand-in, still there, makes the stand-ins' image one the project has
if has "$(docker info --format '{{json .Runtimes}}')" '"gvisor"'; then
  docker rm -f "$probe_sandbox" >/dev/null
  gvisor_image=$(sed -n 's/^ *image: *\([^ ]*foxglove:[^ ]*-gvisor\) *$/\1/p' "$here/../runtimes/gvisor.yaml" | head -1)
  [ -n "$gvisor_image" ] || fail "runtimes/gvisor.yaml names no foxglove image"
  own_kernel() { # own_kernel <image> <OCI runtime>: the create body of a sandbox with what only a kernel of its own makes safe
    printf '{"Image":"%s","Labels":{"com.docker.compose.project":"%s","com.docker.compose.service":"sandbox","com.docker.compose.project.working_dir":"/opt/sandboxes/admin/%s"},"HostConfig":{"Runtime":"%s","NetworkMode":"none","CapAdd":["ALL"],"SecurityOpt":["seccomp=unconfined","apparmor=unconfined"],"MaskedPaths":[],"ReadonlyPaths":[]}}' \
      "$1" "$probe_sandbox" "$probe_sandbox" "$2"
  }
  out=$(as_p9m POST "/containers/create?name=$probe_sandbox" "$(own_kernel "$gvisor_image" gvisor)")
  # 404: it passed the rules, and this host has not pulled the image
  [ "$(status_of "$out")" = 201 ] || { [ "$(status_of "$out")" = 404 ] && has "$out" 'No such image'; } || fail "Purgatorium: a gVisor sandbox did not pass the rules: ${out:0:300}"
  docker rm -f "$probe_sandbox" >/dev/null 2>&1 || true
  pass "Purgatorium: a gVisor sandbox with every capability passes the rules"
  p9m_refused "another image on gVisor" "HostConfig.Runtime (rule: an image runs only on the OCI runtime" POST "/containers/create?name=$probe_sandbox" "$(own_kernel "$HELPER_IMAGE" gvisor)"
  p9m_refused "the same sandbox on runc" "HostConfig.CapAdd (rule: capability)" POST "/containers/create?name=$probe_sandbox" "$(own_kernel "$gvisor_image" runc)"
else
  info "no gvisor runtime in Docker: its rules are not tried here"
fi
drop_stand_ins
trap - EXIT

# A sandbox is told by its name's beginning, never by a folder: someone's compose project that is down, with a folder of
# its name beside the sandboxes (the executor writes there), stays theirs. The same under a sandbox's name is one's own
prefix=$(docker compose exec -T p9m-executor printenv SANDBOX_PREFIX | tr -d '\r')
[ -n "$prefix" ] || fail "p9m-executor has no SANDBOX_PREFIX: is docker-compose.yml this release's?"
theirs="filterprobe$$"; ours="$prefix-filterprobe$$"
name_probe() { docker compose exec -T p9m-executor sh -c "$1" || fail "the executor cannot write in the sandboxes folder"; }
drop_name_probe() {
  docker volume rm "${theirs}_data" "${ours}_data" >/dev/null 2>&1 || true
  docker compose exec -T p9m-executor sh -c "rm -f /opt/sandboxes/admin/$theirs/docker-compose.yml; rmdir /opt/sandboxes/admin/$theirs; rmdir /opt/sandboxes/admin" >/dev/null 2>&1 || true
}
trap drop_name_probe EXIT
name_probe "mkdir -p /opt/sandboxes/admin/$theirs && echo 'services: {}' > /opt/sandboxes/admin/$theirs/docker-compose.yml"
for of in "$theirs" "$ours"; do docker volume create --label "com.docker.compose.project=$of" "${of}_data" >/dev/null; done
p9m_refused "removing a volume of someone's project that is down, with a folder of its name" "volume (rule: whose)" DELETE "/volumes/${theirs}_data"
out=$(as_p9m DELETE "/volumes/${ours}_data")
[ "$(status_of "$out")" = 204 ] || fail "Purgatorium cannot remove a volume under a sandbox's name: ${out:0:300}"
pass "Purgatorium removes a volume under a sandbox's name"
drop_name_probe
trap - EXIT

# The SSH keys of an sftp backup: ./backup/ssh as the host names it, read-only and no other way, in a create as
# services/backup/restic.ts sends it. Made, never started: nothing is asked of a storage
backup_dir=$(docker inspect --format '{{range .Mounts}}{{if eq .Destination "/app/backup"}}{{.Source}}{{end}}{{end}}' "$executor_id")
[ -n "$backup_dir" ] || fail "p9m-executor does not mount ./backup"
docker image inspect "$restic_image" >/dev/null 2>&1 || docker pull -q "$restic_image" >/dev/null || fail "cannot pull restic's image"
restic_name="p9m-restic-$(head -c 6 /dev/urandom | od -An -tx1 | tr -d ' \n')"
sftp_backup() { # sftp_backup <the keys' mount, what comes after its Target>
  printf '{"Image":"%s","Cmd":["snapshots","--json"],"Labels":{"p9m.helper":"restic"},"AttachStdout":true,"AttachStderr":true,"Env":["RESTIC_PASSWORD=x","RESTIC_REPOSITORY=sftp:nobody@backup.invalid:/p9m","RESTIC_CACHE_DIR=/cache"],"HostConfig":{"AutoRemove":true,"LogConfig":{"Type":"none"},"Binds":["p9m-restic-cache:/cache"],"Mounts":[{"Type":"bind","Source":"%s/ssh","Target":"/root/.ssh"%s}]}}' \
    "$restic_image" "$backup_dir" "$1"
}
had_cache=1; docker volume inspect p9m-restic-cache >/dev/null 2>&1 || had_cache=0
had_keys=1; [ -d "$backup_dir/ssh" ] || { had_keys=0; docker run --rm --network none -v "$backup_dir:/b" "$HELPER_IMAGE" mkdir /b/ssh; }
out=$(as_p9m POST "/containers/create?name=$restic_name" "$(sftp_backup ',"ReadOnly":true')")
[ "$(status_of "$out")" = 201 ] || fail "an sftp backup cannot mount backup/ssh: ${out:0:300}"
made=$(sed -n 's/.*"Id":"\([0-9a-f]*\)".*/\1/p' <<<"$out")
out=$(as_p9m DELETE "/containers/$made")
[ "$(status_of "$out")" = 204 ] || fail "Purgatorium cannot remove its helper container: ${out:0:300}"
pass "an sftp backup mounts backup/ssh, read-only"
p9m_refused "backup/ssh, writable" "HostConfig.Mounts[0].Source (rule: bind)" POST "/containers/create?name=$restic_name" "$(sftp_backup '')"
[ "$had_keys" = 1 ] || docker run --rm --network none -v "$backup_dir:/b" "$HELPER_IMAGE" rmdir /b/ssh
[ "$had_cache" = 1 ] || docker volume rm p9m-restic-cache >/dev/null
log=$(filter_log)
has "$log" 'refused p9m POST /containers/create: ' || fail "the filter's log does not name the refused create and its rule"
if has "$log" '"Image"\|"Labels"'; then fail "the filter's log holds a request body"; fi
pass "the filter's log names each refused call and its rule, without the body"

# ── 8. DOCKER_RULES=report and off ───────────────────────────────────────────
if [ "${FILTER_RESTART:-1}" = 1 ]; then
  [ -f .env ] || fail "no .env here: run this from the root of the checkout the stack runs from"
  env_save=$(mktemp)
  cp .env "$env_save"
  put_env_back() { [ ! -f "$env_save" ] || { cp "$env_save" .env; rm -f "$env_save"; }; }
  trap put_env_back EXIT
  for mode in report off; do
    info "DOCKER_RULES=$mode"
    cp "$env_save" .env
    printf '\nDOCKER_RULES=%s\n' "$mode" >> .env
    docker compose up -d --wait docker-filter p9m-executor p9m >/dev/null 2>&1 \
      || { docker compose logs --no-color --tail=50 docker-filter p9m-executor p9m; fail "the stack did not come back healthy with DOCKER_RULES=$mode"; }
    # A call the rules refuse and that changes nothing: the list of images
    out=$(as_p9m GET /images/json)
    [ "$(status_of "$out")" = 200 ] || fail "DOCKER_RULES=$mode: a call the rules refuse did not pass: ${out:0:300}"
    log=$(filter_log)
    if has "$log" ' refused '; then fail "DOCKER_RULES=$mode: the filter refused a call"; fi
    if [ "$mode" = report ]; then
      has "$log" 'would refuse p9m GET /images/json' || fail "DOCKER_RULES=report: the call that passed is not in the filter's log"
    elif has "$log" 'would refuse'; then fail "DOCKER_RULES=off: the filter still logs what it would refuse"
    fi
    # The executor warns (services/executor/background.ts); it may still be starting its background work
    for _ in $(seq 30); do
      wait_log=$(docker compose logs --no-color --no-log-prefix p9m-executor 2>/dev/null)
      has "$wait_log" "DOCKER_RULES=$mode: docker-filter" && break; sleep 2
    done
    has "$wait_log" "DOCKER_RULES=$mode: docker-filter" || fail "DOCKER_RULES=$mode: the executor does not warn about it at start"
    pass "DOCKER_RULES=$mode: the call passes, $([ "$mode" = report ] && echo 'the filter logs it' || echo 'the filter logs nothing'), Purgatorium warns at start"
  done
  put_env_back
  trap - EXIT
  docker compose up -d --wait docker-filter p9m-executor p9m >/dev/null 2>&1 \
    || { docker compose logs --no-color --tail=50 docker-filter p9m-executor p9m; fail "the stack did not come back healthy with .env put back"; }
  out=$(as_p9m GET /images/json)
  [ "$(status_of "$out")" = 403 ] && pass "with .env put back the rules are enforced again" || fail "with .env put back the call still passes: ${out:0:300}"
fi

# ── 8b. A runtime of one's own (docs/runtimes-templates.md, Adding a runtime) ─
if [ "${FILTER_RESTART:-1}" = 1 ]; then
  info "a runtime of one's own, as the docs add it"
  own_work=$(mktemp -d)
  cp .env "$own_work/env"
  own_sandbox=''   # its name without the prefix, from the create's answer
  own_api() { curl -s -m 600 -H "Authorization: Bearer ${P9M_TOKEN:-abc123}" -H 'Content-Type: application/json' "$@" || true; }
  own_back() {
    local r=$?
    [ -z "$own_sandbox" ] || own_api -o /dev/null -X DELETE "${P9M_API:-http://localhost:8081}/sandboxes/p9m-$own_sandbox"
    cp "$own_work/env" .env
    docker compose up -d --wait docker-filter p9m-executor p9m >/dev/null 2>&1 \
      || { docker compose logs --no-color --tail=50 docker-filter p9m-executor p9m; echo "the stack did not come back healthy without the override"; r=1; }
    [ -z "${own_image:-}" ] || docker rmi "$own_image" >/dev/null 2>&1 || true
    # What is still mounted there would be emptied with it
    ! mountpoint -q "${beside_dir:-/none}/media/disk1" || sudo umount -l "$beside_dir/media/disk1" || return 1
    [ -z "${beside_dir:-}" ] || rm -rf "$beside_dir"
    rm -rf "$own_work"
    return "$r"
  }
  trap 'own_back || exit 1' EXIT
  # A copy of the stack's default runtime under another name: sysbox, gvisor
  own_base=$(own_api "${P9M_API:-http://localhost:8081}/runtimes" | jq -r '.[] | select(.default) | .name' || true)
  [ -n "$own_base" ] || fail "GET /runtimes names no default runtime"
  own_image=example.test/my-foxglove:0.15.0-$own_base
  # A root for host folders that holds Purgatorium's own folder: not taken. And a folder beside that one, named itself. The executor was made anew
  # since the start of this script (DOCKER_RULES): its id is asked again
  install=$(docker inspect --format '{{index .Config.Labels "com.docker.compose.project.working_dir"}}' "$(docker compose ps -q p9m-executor)")
  [ -n "$install" ] || fail "p9m-executor has no label with the install folder"
  above=$(dirname "$install")
  [ "$above" != / ] || fail "the stack is installed right under /: no folder above it to name in HOST_MOUNT_ROOTS"
  beside_dir=$(mktemp -d "$above/p9m-mount-XXXXXX")
  echo seen > "$beside_dir/file"
  chmod -R a+rX "$beside_dir"
  # The docs' commands, with the image under test and a folder beside the checkout's own runtimes/
  mkdir "$own_work/runtimes"
  docker run --rm --entrypoint tar "$image" -C /app/runtimes -cf - . | tar -C "$own_work/runtimes" -xf - || fail "the image's runtimes cannot be taken out as the docs say"
  shipped=$(sed -n 's/^ *image: *\([^ ]*foxglove:[^ ]*-'"$own_base"'\) *$/\1/p' "$own_work/runtimes/$own_base.yaml" | head -1)
  [ -n "$shipped" ] || fail "runtimes/$own_base.yaml names no foxglove image"
  own_oci=$(sed -n 's/^ *runtime: *\([a-z-]*\) *$/\1/p' "$own_work/runtimes/$own_base.yaml" | head -1)
  [ -n "$own_oci" ] || fail "runtimes/$own_base.yaml names no OCI runtime"
  docker image inspect "$shipped" >/dev/null 2>&1 || docker pull -q "$shipped" >/dev/null || fail "cannot pull $shipped"
  docker tag "$shipped" "$own_image"
  sed "s#$shipped#$own_image#" "$own_work/runtimes/$own_base.yaml" > "$own_work/runtimes/my-runtime.yaml"
  # One written for a release before 0.26, beside it
  sed 's#^\( *\)- {.*target: /inner,.*#\1- "${sandbox_dir}/inner:/inner:ro"#' "$own_work/runtimes/my-runtime.yaml" > "$own_work/runtimes/old-runtime.yaml"
  grep -q 'sandbox_dir' "$own_work/runtimes/old-runtime.yaml" || fail "runtimes/$own_base.yaml mounts no /inner to put back into its old form"
  chmod -R a+rX "$own_work/runtimes"
  tr -d '\r' < "$here/../docs/runtimes-templates.md" | sed -n '/^# docker-compose.override.yml/,/^```$/p' | sed '$d' | sed "s#\./runtimes:#$own_work/runtimes:#" > "$own_work/override.yml"
  [ "$(grep -c "$own_work/runtimes:/app/runtimes:ro" "$own_work/override.yml")" = 3 ] || { cat "$own_work/override.yml"; fail "the docs' docker-compose.override.yml does not mount the folder into three services"; }
  files=$(sed -n 's/^COMPOSE_FILE=//p' .env | tail -1)
  { grep -v '^COMPOSE_FILE=\|^ALLOWED_RUNTIMES=\|^HOST_MOUNT_ROOTS=' "$own_work/env"; echo "COMPOSE_FILE=${files:-docker-compose.yml}:$own_work/override.yml"; echo "ALLOWED_RUNTIMES=$own_base,my-runtime,old-runtime"; echo "HOST_MOUNT_ROOTS=$above,$beside_dir"; } > .env
  docker compose up -d --wait docker-filter p9m-executor p9m > "$own_work/up" 2>&1 \
    || { cat "$own_work/up"; docker compose logs --no-color --tail=50 docker-filter p9m-executor p9m; fail "the stack does not come up with the docs' docker-compose.override.yml"; }
  code=$(own_api -o "$own_work/body" -w '%{http_code}' -X POST "${P9M_API:-http://localhost:8081}/sandboxes" -d '{"runtime":"my-runtime","template":"empty"}')
  case "$code" in 201|4*) ;; *) unnamed "the create on my-runtime ($code)";; esac
  if [ "$code" = 201 ]; then
    own_sandbox=$(name_of "$(cat "$own_work/body")") || { unnamed "the create on my-runtime"; fail "its answer has no name"; }
    own_sandbox=${own_sandbox#p9m-}
  fi
  above_volume="${project}_host_$(printf %s "$above" | sha256sum | cut -c1-12)"
  if docker volume inspect "$above_volume" >/dev/null 2>&1; then fail "docker-filter made a volume of $above, which holds Purgatorium's own folder"; fi
  has "$(docker compose logs --no-color docker-filter)" "$above in HOST_MOUNT_ROOTS is not taken" || fail "docker-filter's log does not say that $above is not taken"
  beside_volume="${project}_host_$(printf %s "$beside_dir" | sha256sum | cut -c1-12)"
  [ "$(docker volume inspect --format '{{.Options.type}} {{.Options.o}} {{.Options.device}}' "$beside_volume")" = "none rbind,rslave $beside_dir" ] || fail "the volume of $beside_dir: $(docker volume inspect "$beside_volume" 2>&1)"
  log=$(filter_log)
  if has "$log" ' refused '; then grep ' refused ' <<<"$log"; fail "the filter refused calls for a runtime of one's own"; fi
  [ "$code" = 201 ] || fail "no sandbox from a runtime of one's own: $code $(head -c 300 "$own_work/body")"
  made=$(docker inspect --format '{{index .Config.Labels "p9m.image_ref"}} {{.State.Running}}' "p9m-$own_sandbox")
  [ "$made" = "$own_image true" ] || fail "the sandbox from a runtime of one's own is: $made"
  # Its containers are made by their images' ids: Docker looks the image of one made by a name up again at every list
  by_id=0
  for c in $(docker ps -aq --filter "label=com.docker.compose.project=p9m-$own_sandbox"); do
    read -r its_image its_id its_name <<<"$(docker inspect --format '{{.Config.Image}} {{.Image}} {{index .Config.Labels "p9m.image_ref"}}' "$c")"
    [ "$its_image" = "$its_id" ] && [ "$(docker image inspect --format '{{.Id}}' "$its_name")" = "$its_id" ] \
      || fail "a container of the sandbox is made on $its_image (image $its_id, name '$its_name')"
    by_id=$((by_id + 1))
  done
  [ "$by_id" -ge 3 ] || fail "the sandbox has $by_id containers"
  pass "a sandbox's $by_id containers are made by their images' ids, with the name in a label"
  p9m_refused "that label from the executor" "Labels.p9m.image_ref (rule: not allowed)" POST "/containers/create?name=p9m-$own_sandbox" \
    "{\"Image\":\"$own_image\",\"Labels\":{\"com.docker.compose.project\":\"p9m-$own_sandbox\",\"p9m.image_ref\":\"$own_image\"}}"

  code=$(own_api -o "$own_work/body" -w '%{http_code}' -X POST "${P9M_API:-http://localhost:8081}/sandboxes" -d '{"runtime":"old-runtime","template":"empty"}')
  # Refused; were it made after all, it is removed
  [ "$code" != 201 ] || own_api -o /dev/null -X DELETE "${P9M_API:-http://localhost:8081}/sandboxes/$(name_of "$(cat "$own_work/body")")"
  [ "$code" = 400 ] && has "$(cat "$own_work/body")" 'runtime old-runtime is written for a Purgatorium before 0.26' || fail "a runtime file from before 0.26: $code $(head -c 300 "$own_work/body")"
  pass "a runtime file from before 0.26 is refused by its name; the others go on"

  # Its CPU weight: up to the one of a new sandbox, and nothing with it; the containers beside it none
  out=$(as_p9m POST "/containers/p9m-$own_sandbox/update" '{"CpuShares":4096}')
  [ "$(status_of "$out")" = 200 ] && [ "$(docker inspect --format '{{.HostConfig.CpuShares}}' "p9m-$own_sandbox")" = 4096 ] || fail "a sandbox's CPU weight cannot be set: ${out:0:300}"
  pass "Purgatorium: sets a sandbox's CPU weight"
  p9m_refused "a higher CPU weight" "CpuShares (rule: value)" POST "/containers/p9m-$own_sandbox/update" '{"CpuShares":4097}'
  p9m_refused "a CPU weight with another setting" "CpusetCpus (rule: not allowed)" POST "/containers/p9m-$own_sandbox/update" '{"CpuShares":1024,"CpusetCpus":"0"}'
  p9m_refused "a CPU weight for frps" "CpuShares (rule: not allowed)" POST "/containers/$(docker ps -q --filter "label=com.docker.compose.project=p9m-$own_sandbox" --filter label=com.docker.compose.service=frps)/update" '{"CpuShares":1024}'

  # Host folders. From inside the executor's container, as a container of that sandbox
  with_folder() { # with_folder <a mount as JSON>: the create body of a container of the sandbox that has it
    printf '{"Image":"%s","Labels":{"com.docker.compose.project":"p9m-%s","com.docker.compose.service":"sandbox","com.docker.compose.project.working_dir":"/opt/sandboxes/admin/p9m-%s"},"HostConfig":{"Runtime":"%s","NetworkMode":"none","Mounts":[%s]}}' \
      "$own_image" "$own_sandbox" "$own_sandbox" "$own_oci" "$1"
  }
  by_its_path() { printf '{"Type":"bind","Source":"%s","Target":"/x","ReadOnly":true}' "$1"; }
  of_root() { printf '{"Type":"volume","Source":"%s_host_%s","Target":"/x","ReadOnly":true,"VolumeOptions":{"NoCopy":true}}' "$project" "$(printf %s "$1" | sha256sum | cut -c1-12)"; }
  for folder in "$above" "$install" "$install/data" "$install/certs" "$sandboxes" "$beside_dir"; do
    p9m_refused "a mount of $folder by its path" "HostConfig.Mounts[0].Source (rule: a path of the host instead of a subpath" POST "/containers/create?name=p9m-$own_sandbox" "$(with_folder "$(by_its_path "$folder")")"
  done
  p9m_refused "the volume of $above, which is not taken" "HostConfig.Mounts[0] (rule: a host folder whose entry in HOST_MOUNT_ROOTS" POST "/containers/create?name=p9m-$own_sandbox" "$(with_folder "$(of_root "$above")")"
  # The sandbox runs, so Docker itself says that the name is taken
  out=$(as_p9m POST "/containers/create?name=p9m-$own_sandbox" "$(with_folder "$(of_root "$beside_dir")")")
  [ "$(status_of "$out")" = 409 ] || fail "a folder beside Purgatorium's did not get to Docker, where the name is taken: ${out:0:300}"
  pass "Purgatorium: the volume of a folder beside its own passes the rules"
  # And through the API
  mounts="${P9M_API:-http://localhost:8081}/sandboxes/p9m-$own_sandbox/mounts"
  for folder in "$above" "$install" "$install/data"; do
    code=$(own_api -o "$own_work/body" -w '%{http_code}' -X POST "$mounts" -d "{\"host\":\"$folder\",\"target\":\"/mnt/x\",\"readonly\":true}")
    [ "$code" = 400 ] || fail "the API took a mount of $folder: $code $(head -c 300 "$own_work/body")"
  done
  code=$(own_api -o "$own_work/body" -w '%{http_code}' -X POST "$mounts" -d "{\"host\":\"$beside_dir\",\"target\":\"/mnt/x\",\"readonly\":true}")
  [ "$code" = 200 ] || fail "a folder beside Purgatorium's is not mounted: $code $(head -c 300 "$own_work/body")"
  [ "$(docker exec "p9m-$own_sandbox" cat /mnt/x/file)" = seen ] || fail "the mounted folder is not in the sandbox"
  code=$(own_api -o "$own_work/body" -w '%{http_code}' -X DELETE "$mounts?target=/mnt/x")
  [ "$code" = 200 ] || fail "the folder is not unmounted: $code $(head -c 300 "$own_work/body")"
  # It is a subpath of its root's volume. The root itself is that volume whole
  add_mount() { own_api -o "$own_work/body" -w '%{http_code}' -X POST "$mounts" -d "{\"host\":\"$1\",\"target\":\"/mnt/x\",\"readonly\":true}"; }
  mount_type() { docker inspect --format '{{range .Mounts}}{{if eq .Destination "/mnt/x"}}{{.Type}} {{.Name}}{{end}}{{end}}' "p9m-$own_sandbox"; }
  mkdir "$beside_dir/a b"; echo below > "$beside_dir/a b/file"; ln -s /etc "$beside_dir/out"; ln -s ../../../../../../../../etc "$beside_dir/up"
  code=$(add_mount "$beside_dir/a b")
  [ "$code" = 200 ] && [ "$(docker exec "p9m-$own_sandbox" cat /mnt/x/file)" = below ] || fail "a folder with a space is not mounted: $code $(head -c 300 "$own_work/body")"
  has "$(mount_type)" "volume ${project}_host_" || fail "a host folder is not mounted from its root's volume: $(mount_type)"
  own_api -o /dev/null -X DELETE "$mounts?target=/mnt/x"
  # Docker finds these at the start only: refused with the folder's own path, and the sandbox runs on without
  code=$(add_mount "$beside_dir/none")
  [ "$code" != 200 ] && has "$(cat "$own_work/body")" "the host folder $beside_dir/none does not exist" || fail "a missing host folder: $code $(head -c 400 "$own_work/body")"
  code=$(add_mount "$beside_dir/out")
  [ "$code" != 200 ] && has "$(cat "$own_work/body")" "the host folder $beside_dir/out is behind a link" || fail "a link that leads out of its root: $code $(head -c 400 "$own_work/body")"
  # Docker looks a relative one up beside its own folder of the volume, and may find nothing there
  code=$(add_mount "$beside_dir/up")
  [ "$code" != 200 ] && has "$(cat "$own_work/body")" "behind a link that leads out of $beside_dir" || fail "a relative link that leads out of its root: $code $(head -c 400 "$own_work/body")"
  # A disk below a folder: Docker mounts a subpath without it. Refused, and the sandbox is not taken down
  mkdir -p "$beside_dir/media/disk1" "$beside_dir/plain"
  sudo mount -t tmpfs p9m-probe "$beside_dir/media/disk1"; sudo sh -c "echo disk > '$beside_dir/media/disk1/file'"
  bare=$(docker run --rm --network none --mount "type=volume,src=$beside_volume,dst=/m,volume-subpath=media,volume-nocopy,readonly" "$HELPER_IMAGE" sh -c 'cat /m/disk1/file 2>/dev/null || echo unseen')
  [ "$bare" = unseen ] || info "this Docker shows a disk below a subpath: the check for it could go"
  code=$(add_mount "$beside_dir/media")
  [ "$code" = 400 ] && has "$(cat "$own_work/body")" "$beside_dir/media/disk1" && has "$(cat "$own_work/body")" "name $beside_dir/media in HOST_MOUNT_ROOTS instead of $beside_dir" \
    || fail "a folder with a disk below it: $code $(head -c 400 "$own_work/body")"
  # The disk itself, and the root whole, have it
  for folder in "$beside_dir/media/disk1:/mnt/x/file" "$beside_dir:/mnt/x/media/disk1/file"; do
    code=$(add_mount "${folder%%:*}")
    [ "$code" = 200 ] && [ "$(docker exec "p9m-$own_sandbox" cat "${folder#*:}")" = disk ] || fail "the disk is not seen through ${folder%%:*}: $code $(head -c 400 "$own_work/body")"
    own_api -o /dev/null -X DELETE "$mounts?target=/mnt/x"
  done
  pass "a disk below a mounted folder is not left out without a word: refused, and seen when the disk or the root is mounted"
  # One it has that is gone: another change does not take the running sandbox down
  code=$(add_mount "$beside_dir/plain"); [ "$code" = 200 ] || fail "a plain folder is not mounted: $code $(head -c 300 "$own_work/body")"
  started=$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "p9m-$own_sandbox")
  mv "$beside_dir/plain" "$beside_dir/plain.was"
  code=$(own_api -o "$own_work/body" -w '%{http_code}' -X POST "$mounts" -d "{\"host\":\"$beside_dir/a b\",\"target\":\"/mnt/y\",\"readonly\":true}")
  [ "$code" = 400 ] && has "$(cat "$own_work/body")" "$beside_dir/plain does not exist" || fail "a second folder while the first is gone: $code $(head -c 400 "$own_work/body")"
  [ "$(docker inspect --format '{{.Id}} {{.State.StartedAt}}' "p9m-$own_sandbox")" = "$started" ] || fail "the sandbox was made anew for a mount that was refused"
  own_api -o /dev/null -X DELETE "$mounts?target=/mnt/x"
  sudo umount -l "$beside_dir/media/disk1"
  pass "a mounted folder that is gone: the sandbox runs on, and the refusal names it"
  [ "$(docker inspect --format '{{.State.Running}}' "p9m-$own_sandbox")" = true ] || fail "the sandbox does not run after the refused mounts"
  pass "the API mounts and unmounts a folder beside Purgatorium's, and refuses its own, a missing one and one behind a link out"

  # A mount an older release left, which this one does not take. The executor refuses to add one whatever DOCKER_RULES says, so it is written into the
  # sandbox's compose file as that release did, and the container made from it while the filter checks nothing
  rules_are() { # rules_are <DOCKER_RULES>
    { cat "$own_work/env8b"; echo "DOCKER_RULES=$1"; } > .env
    docker compose up -d --wait docker-filter p9m-executor p9m > "$own_work/up" 2>&1 \
      || { cat "$own_work/up"; docker compose logs --no-color --tail=50 docker-filter p9m-executor p9m; fail "the stack did not come back healthy with DOCKER_RULES=$1"; }
  }
  grep -v '^DOCKER_RULES=' .env > "$own_work/env8b"
  own_url="${P9M_API:-http://localhost:8081}/sandboxes/p9m-$own_sandbox"
  docker exec "p9m-$own_sandbox" sh -c 'echo kept > /home/p9m-kept' || fail "cannot write into the sandbox"
  rules_are off
  docker compose exec -T -e NAME="p9m-$own_sandbox" -e FOLDER="$above" p9m-executor node_modules/.bin/tsx -e "(async () => {
    const fs = await import('fs'), yaml = (await import('js-yaml')).default, { composeUpService } = await import('./services/compose'), { composePathOf } = await import('./services/sleepSettings')
    const file = composePathOf(process.env.NAME)
    const doc = yaml.load(fs.readFileSync(file, 'utf8')), sb = doc.services.sandbox, host = process.env.FOLDER, target = '/mnt/old'
    sb.volumes.push({ type: 'bind', source: host, target, read_only: true, bind: { create_host_path: false } })
    sb.labels = { ...sb.labels, 'p9m.mounts': JSON.stringify([{ host, target, readonly: true }]) }
    fs.writeFileSync(file, yaml.dump(doc, { lineWidth: -1 }))
    await composeUpService(file, 'sandbox', true)
  })().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1) })" || fail "the sandbox could not be given the mount of an older release"
  has "$(docker inspect --format '{{range .Mounts}}{{.Source}} {{end}}' "p9m-$own_sandbox") " "$above " || fail "the sandbox does not have the mount of an older release"
  rules_are enforce
  # The round at the start cannot make it anew: it runs on as it is, and the list says why
  for _ in $(seq 1 60); do own_api -o "$own_work/body" "$own_url"; grep -q "\"not_moved\":[^}]*$above" "$own_work/body" && break; sleep 1; done
  grep -q "\"not_moved\":[^}]*$above" "$own_work/body" || fail "the sandbox does not say that $above keeps it from being made anew: $(head -c 900 "$own_work/body")"
  code=$(own_api -o "$own_work/body" -w '%{http_code}' -X POST "$own_url/deep-sleep")
  [ "$code" != 200 ] && has "$(cat "$own_work/body")" "$above" || fail "its containers were taken away, or the error does not say why not: $code $(head -c 600 "$own_work/body")"
  [ "$(docker inspect --format '{{.State.Running}}' "p9m-$own_sandbox")" = true ] || fail "the sandbox does not run on with the mount of an older release"
  code=$(own_api -o "$own_work/body" -w '%{http_code}' -X DELETE "$mounts?target=/mnt/old")
  [ "$code" = 200 ] || fail "the mount of an older release cannot be taken away: $code $(head -c 300 "$own_work/body")"
  binds=$(docker inspect --format '{{range .Mounts}}{{if eq .Type "bind"}}{{.Source}} {{end}}{{end}}' "p9m-$own_sandbox")
  [ -z "$binds" ] || fail "the sandbox still has paths of the host after it was made anew: $binds"
  [ "$(docker exec "p9m-$own_sandbox" cat /home/p9m-kept)" = kept ] || fail "the sandbox came back without its data"
  pass "a mount an older release left: the sandbox runs on and says why it is not made anew, unmounted it is, with its data"
  trap - EXIT
  own_back || fail "the stack could not be put back"
  pass "a runtime of one's own, added as the docs say: a sandbox runs on its image, the filter refused nothing"
fi

# ── 9. The filter recreated under Traefik, Sablier and Purgatorium ───────────
if [ "${FILTER_RESTART:-1}" = 1 ]; then
  # The volume of a host folder that is no longer in HOST_MOUNT_ROOTS: the filter removes it at its start, never the folder's
  # files. Used once before, so that Docker has mounted it
  root_dir=$(mktemp -d); mkdir "$root_dir/sub"; echo kept > "$root_dir/sub/file"; ln -s /etc "$root_dir/link"
  root_volume="${project}_host_$(printf %s "$root_dir" | sha256sum | cut -c1-12)"
  root_files() { (cd "$root_dir" && find . -printf '%p %y %U:%G %m %s %T@ %l\n' | LC_ALL=C sort; cat "$root_dir/sub/file"); }
  root_before=$(root_files)
  docker volume create --opt type=none --opt o=rbind --opt "device=$root_dir" "$root_volume" >/dev/null
  [ "$(docker run --rm --network none -v "$root_volume:/m" "$HELPER_IMAGE" cat /m/sub/file)" = kept ] || fail "a container does not see the folder through $root_volume"

  # A disk below the folder of such a volume stays the host's own. Docker's unmount, when the last container ends, goes on
  # to where the folder's mount is shared, as systemd shares every mount: made shared here, whatever this host does
  disk_dir=$(mktemp -d); disk_volume="p9m-disk-probe-$$"; disk_holder=''
  disks_off() {
    [ -z "$disk_holder" ] || docker rm -f "$disk_holder" >/dev/null 2>&1 || true
    docker volume rm "$disk_volume" >/dev/null 2>&1 || true
    ! mountpoint -q "$disk_dir" || sudo umount -R -l "$disk_dir" || true
    # Never rm -r: what is still mounted there would be emptied
    sudo rmdir "$disk_dir/early" "$disk_dir/late" 2>/dev/null || true
  }
  trap 'disks_off; rmdir "$disk_dir" 2>/dev/null || true' EXIT
  # disks_after <the volume's o>: one disk mounted before a container has the volume, one while it runs. What is left on
  # the host after the last container, and whether a container started later saw the second
  disks_after() {
    mkdir "$disk_dir/early" "$disk_dir/late"
    sudo mount --bind "$disk_dir" "$disk_dir"; sudo mount --make-shared "$disk_dir"
    sudo mount -t tmpfs p9m-probe "$disk_dir/early"
    docker volume create --opt type=none --opt "o=$1" --opt "device=$disk_dir" "$disk_volume" >/dev/null
    disk_holder=$(docker run -d --network none -v "$disk_volume:/m" "$HELPER_IMAGE" sleep 300)
    sudo mount -t tmpfs p9m-probe "$disk_dir/late"; echo seen > "$disk_dir/late/file"
    disks=$(docker run --rm --network none -v "$disk_volume:/m" "$HELPER_IMAGE" cat /m/late/file 2>/dev/null || echo unseen)
    docker rm -f "$disk_holder" >/dev/null; disk_holder=''
    for d in early late; do if mountpoint -q "$disk_dir/$d"; then disks="$disks $d"; else disks="$disks -"; fi; done
    disks_off
  }
  disks_after rbind
  # Without rslave the host does lose them: were it not so here, the two checks below would pass whatever Docker does
  [ "$disks" = 'seen - -' ] || fail "a volume with plain rbind: '$disks', wanted 'seen - -': the checks below would prove nothing. Likely a dockerd in a mount namespace of its own (systemd's PrivateMounts or MountFlags, a rootless Docker): its unmounts do not reach the host"
  for o in rbind,rslave bind,slave; do
    disks_after "$o"
    [ "$disks" = 'seen early late' ] || fail "a volume with o=$o: '$disks', wanted 'seen early late' (- is a disk the host itself lost)"
  done
  rmdir "$disk_dir"
  trap - EXIT
  pass "disks below the folder of a volume stay mounted on the host after its last container, and one mounted later is seen inside"

  info "recreating docker-filter"
  docker compose up -d --force-recreate --no-deps --wait docker-filter >/dev/null 2>&1 \
    || { docker compose logs --no-color --tail=50 docker-filter; fail "docker-filter did not come back healthy"; }
  pass "docker-filter is healthy again"
  if docker volume inspect "$root_volume" >/dev/null 2>&1; then fail "docker-filter left $root_volume, whose folder is not in HOST_MOUNT_ROOTS"; fi
  [ "$(root_files)" = "$root_before" ] || fail "the folder of the removed $root_volume changed: $(root_files)"
  pass "docker-filter removed the volume of a folder no longer in HOST_MOUNT_ROOTS, and none of the folder's files"
  # At once: Sablier reopens its event stream by itself, a few seconds later each time the filter went away (here four
  # times in a row), and may see only a part of a sandbox made before that; it must fall asleep all the same
  # (partial-session.sh tests that case by itself)
  if has "$(filter_log)" 'first sablier GET /events'; then info "Sablier listens already"; else info "Sablier does not listen yet"; fi
  since=$(date -u +%Y-%m-%dT%H:%M:%SZ)
  # Without the volume its files are in, as after a docker volume prune -a: the create below must do all the same
  if docker volume rm "${project}_sandboxes" >/dev/null 2>&1; then info "removed ${project}_sandboxes"; else info "${project}_sandboxes is in use: it stays"; fi
  # A new sandbox (Purgatorium), its route (Traefik), a stop when idle and a wake on a request (Sablier), all through
  # the new sockets. The deadline is shorter than the 5 minutes after which the watch finds a socat stopped alone
  IDLE_TIMEOUT=90s STOP_DEADLINE=280 bash "$here/sablier-wake.sh"
  info "the session watch, on sessions that covered only a part: $(docker compose logs --no-color --no-log-prefix --since "$since" p9m 2>/dev/null | grep -c 'for only a part of it' || true)"
  docker compose logs --no-color --no-log-prefix --since "$since" sablier 2>/dev/null | grep -E 'event stream|added to group|instance expired' || true
  log=$(filter_log)
  if has "$log" ' refused '; then grep ' refused ' <<<"$log"; fail "the filter refused calls after it was recreated"; fi
  pass "a sandbox got its route, fell asleep and woke after the filter was recreated"
fi

echo ""
echo -e "${GREEN}=== Docker filter test passed ===${RESET}"
