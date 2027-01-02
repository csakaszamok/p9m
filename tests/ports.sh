#!/usr/bin/env bash
# Integration test: other public ports than 80, 443 and 8081 (HTTP_PORT, HTTPS_PORT, P9M_API_PORT; docs/configuration.md).
# Starts the stack on 8080, 8443 and 8181 and fails on the first address that does not answer as it was given:
#   - signing in at PUBLIC_URL, and the console's page;
#   - every address in a sandbox's JSON has its port; its apps open there, over the whole sign-in;
#   - the Hub: its sign-in, and the published app from its list;
#   - SSH, Docker (with its client certificate) and Postgres, at the addresses given for them, through 8443;
#   - the agent export and the project link: Purgatorium and the sandbox's Docker as they name them;
#   - docker login and a push from inside the sandbox, with the registry's name without a port;
#   - asleep, a visit wakes it and gets to the app; the 404 page's link leads home.
# Every redirect on the way is followed to its end, and none may leave the port out.
# It sets the ports in .env, and puts .env back at the end.
#
# Run it from the root of the checkout the stack runs from (its .env names the compose files, COMPOSE_FILE).
# Usage: P9M_TOKEN=... P9M_PASSWORD=... (ADMIN_LOGIN=on) bash tests/ports.sh   (needs docker, jq, ssh, openssl, unzip)
# Env vars (optional): P9M_API (http://localhost:8081, the API before and after), HOST_DOMAIN (lvh.me)

set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"   # sbx, name_of, unnamed

: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
: "${P9M_PASSWORD:?set P9M_PASSWORD to the ADMIN_PASSWORD of the stack}"
[ -f .env ] && [ -f docker-compose.yml ] || { echo "run this from the root of the checkout the stack runs from"; exit 1; }
BEFORE="${P9M_API:-http://localhost:8081}"
DOMAIN="${HOST_DOMAIN:-lvh.me}"
HTTP=8080 HTTPS=8443 API=http://localhost:8181
UI="http://p9m.$DOMAIN:$HTTP"

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
info() { echo -e "${YELLOW}----${RESET} $*"; }
fail() {
  echo -e "${RED}FAIL${RESET}: $*"
  docker compose ps -a 2>&1 | cut -c1-200 || true
  docker compose logs --no-color --tail 40 p9m p9m-login p9m-executor traefik 2>&1 | cut -c1-400 || true
  exit 1
}

FULL='' RAW=''   # from the create's answer
work=$(mktemp -d)
cp .env "$work/env"
api_up() { for _ in $(seq 1 90); do curl -sf -m 5 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$1/sandboxes" && return 0; sleep 2; done; return 1; }
cleanup() {
  local r=$?
  set +e
  if [ -n "$FULL" ]; then
    info "cleanup: deleting $FULL"
    curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$API/sandboxes/$FULL"
  fi
  info "cleanup: .env put back"
  cat "$work/env" > .env
  docker compose up -d --wait >/dev/null 2>&1 || docker compose up -d --wait || r=1
  api_up "$BEFORE" || r=1
  rm -rf "${work:?}"
  exit "$r"
}
trap cleanup EXIT

# ── What asks ────────────────────────────────────────────────────────────────
# token METHOD PATH [curl arguments]: the API with the ADMIN_TOKEN: the status; the body is in $work/body
token() { curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$1" -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "${@:3}" "$API$2" || true; }
said() { head -c 300 "$work/body"; }
# visit URL [curl arguments]: a browser's one request: its status, then where it is sent. Every name of the domain is
# this machine, on Purgatorium's port alone: an address without it reaches nothing here
visit() { curl -s -m 60 --resolve "*:$HTTP:127.0.0.1" -b "$work/jar" -c "$work/jar" -o "$work/page" -w '%{http_code} %{redirect_url}' "${@:2}" "$1" || true; }
has_port() { [[ "$1" =~ ^http://[a-z0-9.-]+:$HTTP(/|$) ]] || fail "$2 leaves the port out: $1"; }
# walk URL WHAT: opened as a browser does it, over every redirect, signed in where it is asked. $code: the last
# status, $at: the last address, $hops: how many redirects
walk() {
  local to
  at=$1 hops=0
  has_port "$at" "$2"
  while :; do
    # Its sign-in page sends the form to itself
    if [[ "$at" == */login ]]; then read -r code to <<<"$(visit "$at" -H "Origin: ${at%/login}" --data-urlencode username=admin --data-urlencode "password=$P9M_PASSWORD")"
    else read -r code to <<<"$(visit "$at")"; fi
    [ -n "$to" ] || return 0
    has_port "$to" "$2: the redirect from $at"
    hops=$((hops + 1)); [ "$hops" -le 12 ] || fail "$2: redirected without an end, last to $to"
    at=$to
  done
}
# wait_for SECONDS WHAT COMMAND...: until it succeeds; $work/why says why it does not
wait_for() {
  local end=$(($(date +%s) + $1)) what=$2
  shift 2; : > "$work/why"
  until "$@"; do [ "$(date +%s)" -lt "$end" ] || fail "$what: $(head -c 400 "$work/why")"; sleep 2; done
}
# without_port FILE: the lines in FILE with a name of this domain that has neither port behind it
without_port() { grep -E "[a-z0-9-]\.${DOMAIN//./\\.}" "$1" | grep -vE "\.${DOMAIN//./\\.}:($HTTP|$HTTPS)([^0-9]|\$)" || true; }

echo ""
echo "=== Other public ports: $HTTP, $HTTPS, 8181 ==="

# REGISTRY_TOKEN_URL: a sandbox reaches Purgatorium on 80 whatever the public port, so its Docker is sent there to sign in
files=$(sed -n 's/^COMPOSE_FILE=//p' .env | tail -1)
{ grep -vE '^(COMPOSE_FILE|HTTP_PORT|HTTPS_PORT|P9M_API_PORT|PUBLIC_URL|REGISTRY_TOKEN_URL|HUB_ENABLED|APPS_ACCESS_DEFAULT)=' "$work/env" || true
  cat <<SETTINGS
COMPOSE_FILE=${files:-docker-compose.yml}:tests/compose/ports.yml
HTTP_PORT=$HTTP
HTTPS_PORT=$HTTPS
P9M_API_PORT=${API##*:}
PUBLIC_URL=$UI
REGISTRY_TOKEN_URL=http://p9m.$DOMAIN
HUB_ENABLED=true
APPS_ACCESS_DEFAULT=owner
SETTINGS
} > "$work/new"
cat "$work/new" > .env
docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d"; }
api_up "$API" || fail "the API does not answer on ${API##*:}"
for p in 80 443; do ! docker compose ps --format '{{.Ports}}' traefik | grep -qE ":$p->" || fail "Traefik still takes $p"; done
pass "the stack is up on the three ports"

# ── The console ──────────────────────────────────────────────────────────────
walk "$UI/login" "signing in"
[ "$code" = 200 ] && [ "$hops" -ge 1 ] || fail "signing in at $UI ends at $at with $code"
grep -q 'data-app-protocol="http:"' "$work/page" || fail "the console's page does not say how the apps are reached"
[ -z "$(without_port "$work/page")" ] || fail "an address without a port on the console's page: $(without_port "$work/page" | head -3 | cut -c1-300)"
pass "signed in at $UI"

# ── A sandbox ────────────────────────────────────────────────────────────────
code=$(token POST /sandboxes -d '{"template":"empty","idle_timeout":"2h"}')
cp "$work/body" "$work/made"
FULL=$(name_of "$(cat "$work/made")") || { FULL=''; unnamed "create ($code)"; fail "POST /sandboxes answered $code: $(said)"; }
RAW=${FULL#p9m-}
demo_password=$(openssl rand -hex 12)
start_example "$FULL" tcp-demo "DEMO_PASSWORD=$demo_password" > "$work/up" || fail "docs/examples/tcp-demo does not start in $FULL: $(tail -3 "$work/up")"
# One more app in it, published on the Hub
sbx -i "$FULL" sh -c 'mkdir -p /root/seen && cd /root/seen && cat > docker-compose.yml && docker compose up -d' > "$work/up" 2>&1 <<'APP' || fail "the app does not start in $FULL: $(tail -3 "$work/up")"
services:
  seen:
    image: ghcr.io/traefik/whoami:latest
    ports: ["8082:80"]
    labels:
      p9m.subdomain: seen
      p9m.publish: "true"
      p9m.access: domain   # with owner, the default here, it would not be on the Hub
      p9m.title: "Ports test"
    restart: unless-stopped
APP

# As the console asks for it
details() { local is; is=$(visit "$UI/sandboxes/$FULL"); cp "$work/page" "$work/why"; [[ "$is" == 200* ]] && cp "$work/page" "$work/details"; }
field() { jq -r "$1 // empty" "$work/details"; }
all_there() {
  details && [ "$(jq '[.apps[] | select((.service == "seen" or .service == "pgweb") and .answers)] | length' "$work/details")" = 2 ] \
    && [ "$(jq '(.tcp_addresses | length) >= 3 and (.hub.published | length) >= 1' "$work/details")" = true ]
}
wait_for 300 "its apps and addresses are not all there" all_there
# The registry's name is for the sandbox's own Docker; docker_access has its port beside it
jq -r 'paths(strings) as $p | "\($p | map(tostring) | join(".")) \(getpath($p))"' "$work/details" | grep -vE '^(registry_url|docker_access\.host) ' > "$work/strings"
[ -z "$(without_port "$work/strings")" ] || fail "in the sandbox's JSON without a port: $(without_port "$work/strings" | head -5)"
[ "$(field .docker_access.port)" = "$HTTPS" ] || fail "docker_access has not the port $HTTPS: $(field .docker_access)"
pass "created $FULL, every address in its details has its port"

open_apps() { # open_apps WHEN: each opens at its address, with the sign-in on the way
  local s url
  for s in seen pgweb; do
    url=$(jq -r --arg s "$s" '.apps[] | select(.service == $s) | .url' "$work/details")
    walk "http://$url/hello?a=1" "the app $s $1"
    # pgweb has a password of its own
    case "$s $code" in "seen 200"|"pgweb 401"|"pgweb 404") ;; *) fail "the app $s $1 answers $code at $at";; esac
    [ "$at" = "http://$url/hello?a=1" ] || fail "the app $s $1: ended at $at"
  done
}
open_apps "for the first time"
[ "$hops" -ge 2 ] || fail "an app opened without a sign-in: nothing was checked"
for page in lock_page egress_page; do walk "$(field ".$page")" "$page"; [ "$code" = 200 ] || fail "$page answers $code at $at"; done
pass "its apps open over the sign-in, and come back to the page asked for"

hub=$(field .hub.url)
walk "$hub/login" "the Hub's sign-in"
[ "$code" = 200 ] || fail "the Hub's sign-in ends at $at with $code"
on_hub() { local is; is=$(visit "$hub/api/hub"); cp "$work/page" "$work/why"; [[ "$is" == 200* ]] && url=$(jq -r '.apps[] | select(.title == "Ports test") | .url' "$work/page") && [ -n "$url" ]; }
wait_for 60 "the published app is not on the Hub" on_hub
walk "$url" "the app from the Hub"
[ "$code" = 200 ] || fail "the app from the Hub answers $code at $at"
pass "the Hub at $hub lists the app, which opens"

# ── TCP, all through the https port ──────────────────────────────────────────
address=$(field .ssh.address)
[ "${address##*:}" = "$HTTPS" ] || fail "SSH is given at $address"
jq -r '.ssh_private_key // empty' "$work/made" > "$work/key"; chmod 600 "$work/key"
[ -s "$work/key" ] || { code=$(token GET "/sandboxes/$FULL/ssh-key"); [ "$code" = 200 ] || fail "no SSH key of its own: $code"; cat "$work/body" > "$work/key"; }
over_ssh() {
  timeout 60 ssh -i "$work/key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
    -o ProxyCommand="openssl s_client -quiet -connect 127.0.0.1:${address##*:} -servername %h" "root@${address%:*}" echo in </dev/null 2>"$work/why" | grep -qx in
}
wait_for 60 "ssh to $address" over_ssh

db=$(jq -r '.tcp_addresses[] | select(.port == 5432) | .address' "$work/details")
[ "${db##*:}" = "$HTTPS" ] || fail "Postgres is given at $db"
pg=$(sed -n 's/^ *image: \(postgres:.*\)$/\1/p' docs/examples/tcp-demo/compose.yaml)
docker pull -q "$pg" >/dev/null || fail "the client's image could not be pulled"
sql() {
  docker run --rm --network host --add-host "${db%:*}:127.0.0.1" -e PGPASSWORD="$demo_password" -e PGCONNECT_TIMEOUT=10 "$pg" \
    psql "host=${db%:*} port=${db##*:} sslmode=require user=postgres dbname=postgres" -tAc 'select count(*) from orders' > "$work/why" 2>&1 && [ "$(cat "$work/why")" = 30 ]
}
wait_for 60 "psql to $db" sql

# its_docker FOLDER ADDRESS: with the keys in FOLDER
its_docker() {
  timeout 60 docker --host "$2" --tlsverify --tlscacert "$1/ca.pem" --tlscert "$1/cert.pem" --tlskey "$1/key.pem" ps --format '{{.Image}}' > "$work/out" 2>&1 \
    && grep -q whoami "$work/out" || fail "docker at $2: $(tail -3 "$work/out")"
}
mkdir "$work/keys"
[ "$(token GET "/sandboxes/$FULL?include_keys=true")" = 200 ] || fail "its Docker's keys: $(said)"
for k in ca_cert:ca client_cert:cert client_key:key; do jq -r ".${k%:*}" "$work/body" > "$work/keys/${k#*:}.pem"; done
its_docker "$work/keys" "tcp://$(field .docker_access.host):$(field .docker_access.port)"
pass "SSH, Postgres and its Docker answer through $HTTPS"

# ── What an agent gets ───────────────────────────────────────────────────────
# project_dir FOLDER WHAT: Purgatorium and the Docker that its p9m.env names answer
project_dir() {
  local env="$1/.p9m/p9m.env" url docker
  url=$(sed -n 's/^P9M_URL=//p' "$env") docker=$(sed -n 's/^P9M_DOCKER_HOST=//p' "$env")
  walk "$url/login" "P9M_URL of $2"
  [ "$code" = 200 ] || fail "P9M_URL of $2 answers $code at $at"
  its_docker "$1/.p9m/docker" "$docker"
}
code=$(token POST "/sandboxes/$FULL/export" -d '{"expires_in":"30d"}')
[ "$code" = 200 ] || fail "the export answered $code: $(said)"
unzip -q "$work/body" -d "$work/export"
project_dir "$work/export" "the export"
grep -v "registry\.$DOMAIN" "$work/export/.p9m/README.md" > "$work/readme"
[ -z "$(without_port "$work/readme")" ] || fail "the export's README leaves a port out: $(without_port "$work/readme" | head -3)"
scoped=$(sed -n 's/^P9M_TOKEN=//p' "$work/export/.p9m/p9m.env")
[[ "$(visit "$(sed -n 's/^P9M_URL=//p' "$work/export/.p9m/p9m.env")/sandboxes/$FULL" -H "Authorization: Bearer $scoped")" == 200* ]] || fail "the export's token does not open its sandbox at P9M_URL"

code=$(token POST "/sandboxes/$FULL/project-link")
[ "$code" = 200 ] || fail "the project link answered $code: $(said)"
link=$(jq -r .url "$work/body")
has_port "$link" "the project link"
jq -r '.context_commands[]' "$work/body" | grep -qF ":$HTTPS," || fail "the context commands: $(jq -c .context_commands "$work/body")"
mkdir "$work/project"
[[ "$(visit "$link")" == 200* ]] || fail "the project link does not open: $(head -c 200 "$work/page")"
tar -x -f "$work/page" -C "$work/project" || fail "the project link gives no tar"
project_dir "$work/project" "the project link"
pass "the agent export and the project link lead to Purgatorium and to its Docker"

# ── The registry, from inside ────────────────────────────────────────────────
reg="registry.$DOMAIN"
jq -r .registry_password "$work/made" | tr -d '\n' | sbx -i "$FULL" docker login "$reg" --username "$(jq -r .registry_username "$work/made")" --password-stdin > "$work/out" 2>&1 || fail "docker login $reg inside the sandbox: $(tail -3 "$work/out")"
sbx "$FULL" sh -c "docker tag ghcr.io/traefik/whoami:latest $reg/$RAW/ports:1 && docker push $reg/$RAW/ports:1" > "$work/out" 2>&1 || fail "the push inside the sandbox: $(tail -3 "$work/out")"
digest=$(sed -n 's/.*digest: \(sha256:[0-9a-f]\{64\}\).*/\1/p' "$work/out" | tail -1)
code=$(token DELETE "/sandboxes/$FULL/registry/ports/$digest"); case "$code" in 2*) ;; *) fail "the pushed image is not Purgatorium's to delete: $code $(said)";; esac
pass "docker login and a push from inside the sandbox, to $reg"

# ── Asleep, and nowhere ──────────────────────────────────────────────────────
code=$(token POST "/sandboxes/$FULL/stop"); [ "$code" = 200 ] || fail "stop: $code $(said)"
asleep() { details && [ "$(field .status)" != running ]; }
wait_for 180 "it does not fall asleep" asleep
awake() { walk "$url" "the app while it wakes"; echo "$code at $at" > "$work/why"; [ "$code" = 200 ] && grep -q '^Hostname: ' "$work/page"; }
# Only the sign-in to Purgatorium kept: the way to the app is gone through again
grep -v __p9m_app "$work/jar" > "$work/jar.2"; mv "$work/jar.2" "$work/jar"
wait_for 240 "a visit does not wake it" awake
pass "asleep: a visit wakes it and gets to the app"

read -r code _ <<<"$(visit "http://nobody-is-here.$DOMAIN:$HTTP/")"
home=$(sed -n 's/.*href="\([^"]*\)" id="portal".*/\1/p' "$work/page" | head -1)
[ "$code" = 404 ] && [ -n "$home" ] || fail "an address of nobody answers $code, with the link '$home'"
walk "$home" "the 404 page's link"
[ "$code" = 200 ] || fail "the 404 page's link answers $code at $at"
pass "the 404 page leads to $home"

echo ""; echo "=== All checks passed ($SECONDS s) ==="
