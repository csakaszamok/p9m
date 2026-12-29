#!/usr/bin/env bash
# Integration test: a running sandbox on an older foxglove image moves to the runtime's image at Purgatorium's start,
# and its app comes back (on sysbox: the sandbox's dockerd and its data move to a new Docker). Its files in /opt, /root,
# /home and /srv and its inner Docker's data (a volume, a container with a restart policy) are there afterwards, its
# container has the kernel settings the runtime's file gives, and it answers over SSH and at its Docker address. Made as
# before the egress firewall (no gateway, no egress.json), it is put behind its gateway in the same step, in monitor mode
# with private addresses open (services/egress/migration.ts).
#
# Usage: bash tests/image-migration.sh   (needs docker, jq, curl, ssh, openssl)
#
# Env vars (all optional):
#   P9M_API     - default http://localhost:8081
#   P9M_TOKEN   - default abc123
#   HOST_DOMAIN - default lvh.me
#   TRAEFIK_URL - default http://localhost  (requests are sent here with a Host header)
#   OLD_TAG     - default 0.11.0  (the foxglove version the sandbox is put back on; on gvisor, where that version has no
#                 image, the current image gets its tag: the first -gvisor image is 0.17.0)
#   KEEP_FORM   - 1: the older sandbox is as the release before this one made it, with its gateway and rules, its stop
#                 grace period and SLEEP_PRUNE; only its image and the runtime's kernel settings are taken back
#   DEADLINE    - default 180  (seconds for each wait)
#   TCP_GATEWAY - default 127.0.0.1:443  (Purgatorium's TLS gateway, for SSH and Docker)

set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"   # sbx, is_vm, name_of, unnamed

P9M_API="${P9M_API:-http://localhost:8081}"
P9M_TOKEN="${P9M_TOKEN:-abc123}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
TRAEFIK_URL="${TRAEFIK_URL:-http://localhost}"
OLD_TAG="${OLD_TAG:-0.11.0}"
KEEP_FORM="${KEEP_FORM:-}"; [ "$KEEP_FORM" = 1 ] || KEEP_FORM=""
DEADLINE="${DEADLINE:-180}"
GATEWAY="${TCP_GATEWAY:-127.0.0.1:443}"

pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; exit 1; }

FULL="" ECHO_HOST=""   # from the create's answer
STAND_IN=""            # the older tag this script made
MARKER="kept-$RANDOM$RANDOM"
TMP=$(mktemp -d)       # the sandbox's SSH key and Docker client key
cleanup() {
  rm -rf "$TMP"
  [ -z "$FULL" ] || curl -sf -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL" >/dev/null || true
  [ -z "$STAND_IN" ] || docker rmi "$STAND_IN" >/dev/null 2>&1 || true
}
trap cleanup EXIT

# Waits until the command succeeds; $1 says what for
wait_for() {
  local what=$1; shift
  local end=$((SECONDS + DEADLINE))
  rm -f "$TMP"/*.err
  until "$@"; do
    [ "$SECONDS" -lt "$end" ] || fail "$what: not within ${DEADLINE}s$(cat "$TMP"/*.err 2>/dev/null | tail -3 | sed 's/^/; last error: /')"
    sleep 3
  done
  pass "$what"
}
app_answers() { curl -s -m 5 -H "Host: $ECHO_HOST" "$TRAEFIK_URL/" | grep -q hello; }
# The image's name: in docker-filter's label, beside the id its container is made by; an older release's container has it itself
image() { docker inspect -f '{{or (index .Config.Labels "p9m.image_ref") .Config.Image}}' "$FULL" 2>/dev/null; }
api_up() { curl -sf -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes"; }
on_old_image() { [[ "$(image)" == *":$OLD_TAG-"* ]]; }
moved() { local i; i=$(image); [[ "$i" == *"/foxglove:"* && "$i" != *":$OLD_TAG-"* ]]; }
# The kernel settings its container was made with: {} for none
sysctls() { docker inspect -f '{{json .HostConfig.Sysctls}}' "$FULL" | jq -cS '. // {}'; }
rules() { docker compose exec -T p9m-executor sh -c "cat \$(ls -d /opt/sandboxes/*/$FULL)/egress.json" | jq -c '{mode, privateOpen, baseList, gateway}'; }
# over_ssh CMD: a command in the sandbox over SSH, with its own key; its host keys must be the ones it had at first
over_ssh() {
  timeout 60 ssh -i "$TMP/key" -o IdentitiesOnly=yes -o BatchMode=yes -o ConnectTimeout=30 -o LogLevel=ERROR \
    -o StrictHostKeyChecking=yes -o UserKnownHostsFile="$TMP/known" \
    -o ProxyCommand="openssl s_client -quiet -servername %h -connect $GATEWAY" "root@$SSH_HOST" "$@" 2>"$TMP/ssh.err" </dev/null
}
ssh_answers() { [ "$(over_ssh cat /root/p9m-kept)" = "$MARKER" ]; }
# over_docker PATH: asks the sandbox's Docker at its own address, with the sandbox's client key
over_docker() {
  curl -sS -f -m 15 --connect-to "::$GATEWAY" --cacert "$TMP/ca.pem" --cert "$TMP/cert.pem" --key "$TMP/key.pem" "https://$DOCKER_HOST_NAME$1" 2>"$TMP/docker.err"
}
# The container made before, by its ID, and running again
docker_answers() { over_docker /containers/p9m-kept/json | jq -e --arg id "$KEPT" '.Id == $id and .State.Running' >/dev/null; }

# On this checkout's stack (only the sandbox's image is put back afterwards), so no name is given
CREATED=$(curl -sf -X POST -H "Content-Type: application/json" -H "Authorization: Bearer $P9M_TOKEN" \
  -d '{"template":"starter"}' "$P9M_API/sandboxes") || { unnamed "create"; fail "POST /sandboxes"; }
FULL=$(name_of "$CREATED") || { unnamed "create"; fail "POST /sandboxes: no name in the answer"; }
ECHO_HOST="${FULL#p9m-}-inner-http-echo-port5678.$HOST_DOMAIN"
SSH_HOST="${FULL#p9m-}-shell-tcp.$HOST_DOMAIN" DOCKER_HOST_NAME="${FULL#p9m-}-docker.$HOST_DOMAIN"
NEW_IMAGE=$(image)
NEW_SYSCTLS=$(sysctls)   # as the runtime's file gives them to a new one
wait_for "the app answers on $NEW_IMAGE" app_answers
OLD_IMAGE=${NEW_IMAGE%:*}:$OLD_TAG-${NEW_IMAGE##*-}
if [[ "$NEW_IMAGE" == *-gvisor ]] && ! docker image inspect "$OLD_IMAGE" >/dev/null 2>&1 && ! docker pull -q "$OLD_IMAGE" >/dev/null 2>&1; then
  docker tag "$NEW_IMAGE" "$OLD_IMAGE" || fail "tagging $NEW_IMAGE as $OLD_IMAGE"
  STAND_IN=$OLD_IMAGE
  echo "  note: there is no $OLD_IMAGE: the same image under that tag stands in for it"
fi

# Its keys, and its host keys before the move
curl -sf -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL/ssh-key" > "$TMP/key" || fail "its SSH key"
chmod 600 "$TMP/key"
for f in ca cert key; do
  docker compose exec -T p9m-executor sh -c "cat /opt/sandboxes/*/$FULL/certs/client/$f.pem" </dev/null > "$TMP/$f.pem" || fail "its Docker client key: $f.pem"
done
curl -sf -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL" | jq -r --arg host "$SSH_HOST" '.ssh.host_keys[] | "\($host) \(.)"' > "$TMP/known" || fail "its SSH host keys"
[ -s "$TMP/known" ] || fail "it has no SSH host keys"

# For the inner container below: pulled while it is as it was made
sbx "$FULL" docker pull -q ghcr.io/csakaszamok/alpine:3.22 >/dev/null || fail "pulling an image in it"

# As a sandbox made by an older Purgatorium: no egress gateway and no egress.json (taken off with Purgatorium's own
# code), the older image, no stop grace period, no SLEEP_PRUNE. Taken down first, as the migration does: its network
# goes from the gateway's internal macvlan back to a bridge, which compose does not change in place.
# With KEEP_FORM only what this release changed: the older image, no kernel settings of the runtime's
docker compose exec -T p9m-executor node_modules/.bin/tsx -e "(async () => {
  const fs = await import('node:fs'), yaml = (await import('js-yaml')).default
  const { sandboxDir } = await import('./services/sandboxPaths'), { withoutGateway } = await import('./services/egress/compose')
  const dir = sandboxDir('$FULL'), f = dir + '/docker-compose.yml', doc = yaml.load(fs.readFileSync(f, 'utf8'))
  delete doc.services.sandbox.sysctls
  if (!'$KEEP_FORM') { withoutGateway(doc, '$FULL'); fs.rmSync(dir + '/egress.json', { force: true }) }
  fs.writeFileSync(f, yaml.dump(doc, { lineWidth: -1 }))
})().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1) })" || fail "making its file an older one"
OLDER="s|(/foxglove:)[0-9.]+-|\\1$OLD_TAG-|"
[ -n "$KEEP_FORM" ] || OLDER="$OLDER; /^ *stop_grace_period:/d; /^ *SLEEP_PRUNE:/d"
docker compose exec -T p9m-executor sh -c "f=\$(ls -d /opt/sandboxes/*/$FULL)/docker-compose.yml
  sed -i -E '$OLDER' \"\$f\" && docker compose -f \"\$f\" down --remove-orphans && docker compose -f \"\$f\" up -d --pull missing"
if [ -n "$KEEP_FORM" ]; then
  [ "$(docker inspect -f '{{.State.Status}}' "$FULL-egress" 2>&1)" = running ] || fail "its gateway does not run"
  WANT_RULES=$(rules)
  pass "made as the release before made it: behind its gateway, with its rules"
else
  [ -z "$(docker ps -aq --filter "name=^$FULL-egress\$")" ] || fail "its gateway container is still there"
  WANT_RULES='{"mode":"monitor","privateOpen":true,"baseList":true,"gateway":true}'
  pass "made as before the egress firewall: no gateway, no egress.json"
fi
wait_for "the sandbox runs the older image" on_old_image
[ "$(sysctls)" = '{}' ] || fail "the older container has kernel settings: $(sysctls)"
wait_for "the app answers on the older image" app_answers

# What must be there after the move, made while it runs on the older image
sbx "$FULL" sh -c "for d in opt root home srv; do echo $MARKER > /\$d/p9m-kept || exit 1; done" || fail "writing its files"
sbx "$FULL" docker run -d --name p9m-kept --restart unless-stopped --stop-timeout 1 -v p9m-kept:/d ghcr.io/csakaszamok/alpine:3.22 \
  sleep 86400 >/dev/null || fail "a container in its inner Docker"
# Not by the container's own command: that runs again at each start, and would write it again
sbx "$FULL" docker exec p9m-kept sh -c "echo $MARKER > /d/kept" || fail "writing into the inner volume"
KEPT=$(sbx "$FULL" docker inspect -f '{{.Id}}' p9m-kept)
[[ "$KEPT" =~ ^[0-9a-f]{64}$ ]] || fail "the inner container's ID is [$KEPT]"
# Without its stop grace period it is killed after 10 s. With it nothing is synced here: its stop has to do that
[ -n "$KEEP_FORM" ] || sbx "$FULL" sync

docker compose restart p9m-executor p9m
wait_for "Purgatorium is back" api_up
wait_for "the sandbox moved to a newer image" moved
[ "$(image)" = "$NEW_IMAGE" ] || fail "moved to $(image), not $NEW_IMAGE"
wait_for "the app answers after the move" app_answers
# The move also gave the container the stop time and the setting the inner Docker's cleaning needs
WANT_GRACE=180; [[ "$NEW_IMAGE" == *-qemu ]] && WANT_GRACE=240
GRACE=$(docker inspect -f '{{.Config.StopTimeout}}' "$FULL")
[ "$GRACE" = "$WANT_GRACE" ] || fail "the sandbox container's StopTimeout is $GRACE after the move, expected $WANT_GRACE"
PRUNE_ENV=$(docker inspect -f '{{range .Config.Env}}{{println .}}{{end}}' "$FULL" | grep -xE 'SLEEP_PRUNE=(on|off)' || true)
[ -n "$PRUNE_ENV" ] || fail "no SLEEP_PRUNE in the sandbox container's environment after the move"
pass "stop timeout ${GRACE}s and $PRUNE_ENV after the move"
[ "$(sysctls)" = "$NEW_SYSCTLS" ] || fail "its container's kernel settings are $(sysctls) after the move, a new one's are $NEW_SYSCTLS"
if is_vm "$FULL"; then
  # The container's own network, beside the VM
  [ "$(docker exec "$FULL" cat /proc/sys/net/ipv6/conf/all/disable_ipv6 | tr -d '[:space:]')" = 1 ] || fail "IPv6 is on in its container after the move"
fi
[ "$NEW_SYSCTLS" = '{}' ] || pass "the kernel settings of a new sandbox after the move: $NEW_SYSCTLS"
for d in opt root home srv; do
  [ "$(sbx "$FULL" cat "/$d/p9m-kept" 2>&1)" = "$MARKER" ] || fail "its file in /$d after the move: $(sbx "$FULL" ls -la "/$d" 2>&1)"
done
pass "its files in /opt, /root, /home and /srv are there after the move"
kept_runs() { [ "$(sbx "$FULL" docker inspect -f '{{.Id}} {{.State.Running}}' p9m-kept 2>/dev/null)" = "$KEPT true" ]; }
wait_for "the inner container made before the move runs again" kept_runs
[ "$(sbx "$FULL" docker exec p9m-kept cat /d/kept 2>&1)" = "$MARKER" ] || fail "the inner volume's file after the move: $(sbx "$FULL" docker exec p9m-kept ls -la /d 2>&1)"
pass "...with its volume's data"
wait_for "it answers over SSH after the move, with the host keys it had" ssh_answers
wait_for "its Docker answers at its own address after the move" docker_answers
sbx "$FULL" docker ps --format '{{.Names}} {{.Status}}'
# sed reads all of it: head ends at the first line, and this script with it when runc writes the next (pipefail)
sbx "$FULL" runc --version | sed -n 1p
# Behind its gateway, in the same step: the rules of a sandbox moved, so that nothing it reached before stops working
[ "$(docker inspect -f '{{.State.Status}}' "$FULL-egress" 2>&1)" = running ] || fail "no running gateway after the move: $(docker inspect -f '{{.State.Status}}' "$FULL-egress" 2>&1)"
RULES=$(rules)
[ "$RULES" = "$WANT_RULES" ] || fail "egress.json after the move: $RULES, not $WANT_RULES"
FILTERED=$(curl -sf -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$FULL/egress" | jq -r .filtered)
[ "$FILTERED" = yes ] || fail "GET egress says filtered: $FILTERED"
pass "behind its gateway, with the rules $RULES"
pass "moved from $OLD_TAG to $NEW_IMAGE"
