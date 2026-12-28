#!/usr/bin/env bash
# The demo templates with images of other projects, pinned by their digest: a sandbox made from each starts, and what it
# shows works as docs/networking.md says.
#   portainer: Portainer's page and the hello app answer at their addresses; the generated admin password signs in, and
#              Portainer sees the sandbox's containers
#   tcp-demo:  Postgres, Redis and SSH answer at their TLS TCP addresses with the demo password; a row put in with psql
#              shows up in pgweb; an open SSH session outlives a restart of the web
# Against a running stack (gvisor.yml starts one; locally: docker compose up -d), with APPS_ACCESS_DEFAULT=public.
# Usage: P9M_TOKEN=… [TEMPLATES="portainer tcp-demo"] [P9M_API=http://localhost:8081] [APP_BASE=http://localhost] bash tests/templates.sh
set -euo pipefail
# sbx: a command in a sandbox, also in one that is a VM (qemu)
. "$(dirname "$0")/sandbox-exec.sh"
RED='\033[0;31m'; GREEN='\033[0;32m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $* (${SECONDS} s)"; }
fail() {
  echo -e "${RED}FAIL${RESET}: $*"
  [ -z "$FULL" ] || sbx "$FULL" sh -c 'docker ps -a --format "{{.Names}}: {{.Status}}"; for c in $(docker ps -aq); do echo "--- $(docker inspect -f "{{.Name}}" "$c")"; docker logs --tail 15 "$c" 2>&1; done' 2>&1 || true
  exit 1
}
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
API=${P9M_API:-http://localhost:8081} APP=${APP_BASE:-http://localhost} DOMAIN=${HOST_DOMAIN:-lvh.me}
FULL='' RAW='' TMP=$(mktemp -d)
api() { curl -sf -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' "$@"; }
remove() { [ -z "$FULL" ] || api -m 300 -X DELETE "$API/sandboxes/$FULL" >/dev/null 2>&1 || true; FULL=''; }
trap 'remove; rm -rf "$TMP"' EXIT

# create TEMPLATE: a sandbox with its starter stack; sets RAW and FULL, the answer in $TMP/made
create() {
  local code
  FULL='' RAW=''
  code=$(curl -s -m 600 -o "$TMP/made" -w '%{http_code}' -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' \
    -d "{\"template\":\"$1\"}" "$API/sandboxes" || true)
  case "$code" in 201|4*) ;; *) unnamed "$1: create ($code)";; esac
  [ "$code" = 201 ] || fail "$1: create answered $code: $(head -c 1000 "$TMP/made")"
  FULL=$(name_of "$(cat "$TMP/made")") || { unnamed "$1: create"; fail "$1: create gave no name"; }
  RAW=${FULL#p9m-}
  pass "$1: created $FULL"
}
# app LABEL PATH [curl args]: an app of the sandbox, through Traefik
app() { local h=$1 p=$2; shift 2; curl -sk --noproxy '*' -m 10 -H "Host: $h.$DOMAIN" "$@" "$APP$p"; }
# until_ok TRIES COMMAND...: its output, once it succeeds; the last output and 1 when it never does
until_ok() {
  local n=$1 out='' i; shift
  for ((i = 0; i < n; i++)); do
    if out=$("$@" 2>&1); then echo "$out"; return 0; fi
    sleep 3
  done
  echo "$out"; return 1
}
# up TEMPLATE COUNT: all its containers run, and none was restarted
up() {
  local n r
  n=$(sbx "$FULL" docker ps -q | grep -c . || true)
  r=$(sbx "$FULL" sh -c 'docker inspect -f "{{.Name}} {{.RestartCount}}" $(docker ps -aq)' | grep -v ' 0$' || true)
  [ "$n" = "$2" ] && [ -z "$r" ] && pass "$1: its $2 containers run, none was restarted" || fail "$1: $n of $2 containers run; restarted: [$r]"
}

portainer() {
  local pw jwt id
  create portainer
  page() { app "$RAW-portainer" / | grep -i '<title>Portainer'; }
  until_ok 40 page >/dev/null && pass "portainer: its page answers at $RAW-portainer.$DOMAIN" || fail "portainer: its page never answered: $(app "$RAW-portainer" / -i | head -c 600)"
  hello() { app "$RAW-inner-http-echo-port5678" / | grep "hello"; }
  until_ok 20 hello >/dev/null && pass "portainer: the hello app answers" || fail "portainer: the hello app never answered"
  pw=$(jq -r '.extras.portainer_password // empty' "$TMP/made")
  [ -n "$pw" ] || fail "portainer: no portainer_password in the create's answer"
  jwt=$(app "$RAW-portainer" /api/auth -H 'Content-Type: application/json' -d "$(jq -nc --arg p "$pw" '{username: "admin", password: $p}')" | jq -r '.jwt // empty' || true)
  [ -n "$jwt" ] && pass "portainer: the generated password signs in" || fail "portainer: the generated password does not sign in"
  id=$(app "$RAW-portainer" /api/endpoints -H "Authorization: Bearer $jwt" | jq -r '.[0].Id // empty' || true)
  [ -n "$id" ] || fail "portainer: it has no Docker environment"
  app "$RAW-portainer" "/api/endpoints/$id/docker/containers/json" -H "Authorization: Bearer $jwt" > "$TMP/containers" || true
  jq -e 'any(.[]; .Names[0] == "/http-echo")' "$TMP/containers" >/dev/null 2>&1 && pass "portainer: it lists the sandbox's containers" || fail "portainer: its list of containers: $(head -c 600 "$TMP/containers")"
  # What its home page goes by: the environment is up, and it could read the Docker's state
  snapshot() { app "$RAW-portainer" "/api/endpoints/$id" -H "Authorization: Bearer $jwt" | jq -ce '{Status, version: .Snapshots[0].DockerVersion} | select(.Status == 1 and .version != null)'; }
  until_ok 10 snapshot > "$TMP/snapshot" && pass "portainer: its environment is up: $(cat "$TMP/snapshot")" || fail "portainer: its environment is not up: $(app "$RAW-portainer" "/api/endpoints/$id" -H "Authorization: Bearer $jwt" | jq -c '{Status, Snapshots}' | head -c 600)"
  up portainer 2
}

tcp_demo() {
  local pw pg redis mark item
  # The clients, from the template's own images
  pg=$(sed -n 's/^ *image: \(postgres:.*\)$/\1/p' templates/tcp-demo/compose.yaml)
  redis=$(sed -n 's/^ *image: \(redis:.*\)$/\1/p' templates/tcp-demo/compose.yaml)
  docker pull -q "$pg" >/dev/null && docker pull -q "$redis" >/dev/null || fail "tcp-demo: the clients' images could not be pulled"
  create tcp-demo
  pw=$(jq -r '.extras.demo_password // empty' "$TMP/made")
  [ -n "$pw" ] || fail "tcp-demo: no demo_password in the create's answer"
  addresses() { api "$API/sandboxes/$FULL" | jq -r '.tcp_addresses[]? | "\(.address) \(.user // "")"' > "$TMP/tcp"
    for a in "db-tcp.$DOMAIN:443 postgres" "redis-tcp.$DOMAIN:443 " "ssh-tcp.$DOMAIN:443 demo"; do grep -qxF "$RAW-$a" "$TMP/tcp" || { cat "$TMP/tcp"; return 1; }; done; }
  until_ok 20 addresses >/dev/null && pass "tcp-demo: its details name the three TCP addresses, with their users" || fail "tcp-demo: the TCP addresses in its details: $(cat "$TMP/tcp")"

  # As docs/networking.md has them; 443 of this host is Traefik's
  sql() { docker run --rm --network host --add-host "$RAW-db-tcp.$DOMAIN:127.0.0.1" -e PGPASSWORD="$pw" -e PGCONNECT_TIMEOUT=10 "$pg" \
    psql "host=$RAW-db-tcp.$DOMAIN port=443 sslmode=require user=postgres dbname=postgres" -v ON_ERROR_STOP=1 -tAc "$1"; }
  until_ok 20 sql 'select count(*) from orders' > "$TMP/rows" || fail "tcp-demo: Postgres: $(cat "$TMP/rows")"
  [ "$(cat "$TMP/rows")" = 30 ] && pass "tcp-demo: Postgres answers with its 30 orders" || fail "tcp-demo: Postgres has [$(cat "$TMP/rows")] orders, not 30"
  mark="espresso-$RANDOM"
  sql "insert into orders (customer, item, amount) values ('me', '$mark', 3)" >/dev/null || fail "tcp-demo: a row could not be put in"
  pgweb() { app "$RAW-pgweb" /api/query -G -u "demo:$pw" --data-urlencode "query=select item from orders where customer = 'me'" | tee "$TMP/pgweb" | grep -F "$mark"; }
  until_ok 20 pgweb >/dev/null && pass "tcp-demo: the row put in with psql shows up in pgweb" || fail "tcp-demo: pgweb: $(head -c 600 "$TMP/pgweb")"
  item=$(app "$RAW-pgweb" / -o /dev/null -w '%{http_code}' || true)
  [ "$item" = 401 ] && pass "tcp-demo: pgweb asks for its password" || fail "tcp-demo: pgweb without a password answers $item"

  ping() { docker run --rm --network host --add-host "$RAW-redis-tcp.$DOMAIN:127.0.0.1" -e REDISCLI_AUTH="$1" "$redis" \
    timeout 15 redis-cli -h "$RAW-redis-tcp.$DOMAIN" -p 443 --tls --insecure --sni "$RAW-redis-tcp.$DOMAIN" ping 2>&1 | tee "$TMP/redis" | grep -x PONG; }
  until_ok 10 ping "$pw" >/dev/null && pass "tcp-demo: Redis answers" || fail "tcp-demo: Redis: $(cat "$TMP/redis")"
  ! ping wrong >/dev/null && pass "tcp-demo: Redis refuses another password" || fail "tcp-demo: Redis answers with a wrong password"

  printf '#!/bin/sh\necho "$DEMO_PASSWORD"\n' > "$TMP/askpass"; chmod 700 "$TMP/askpass"
  as_demo() { DEMO_PASSWORD="$pw" SSH_ASKPASS="$TMP/askpass" SSH_ASKPASS_REQUIRE=force timeout "$1" ssh -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
    -o PreferredAuthentications=password,keyboard-interactive -o NumberOfPasswordPrompts=1 -o ProxyCommand="openssl s_client -quiet -connect 127.0.0.1:443 -servername %h" \
    "demo@$RAW-ssh-tcp.$DOMAIN" "$2" 2>"$TMP/ssh.err"; }
  shell() { as_demo 30 'id -un' | tee "$TMP/ssh" | grep -x demo; }
  until_ok 10 shell >/dev/null && pass "tcp-demo: SSH lets demo in with the password" || fail "tcp-demo: SSH: $(cat "$TMP/ssh" "$TMP/ssh.err")"

  # Those connections are p9m-gateway's (services/gateway): the web's restart ends none, and new ones get in after it
  local session
  mkfifo "$TMP/typed"
  as_demo 240 'echo open; read -r line; echo "$line"' < "$TMP/typed" > "$TMP/session" & session=$!
  exec 7> "$TMP/typed"
  until_ok 10 grep -x open "$TMP/session" >/dev/null || fail "tcp-demo: no SSH session that stays: $(cat "$TMP/session" "$TMP/ssh.err")"
  docker compose restart p9m >/dev/null 2>&1 || fail "tcp-demo: docker compose restart p9m"
  until_ok 40 api "$API/sandboxes/$FULL" >/dev/null || fail "tcp-demo: the API does not answer after the web's restart"
  kill -0 "$session" 2>/dev/null || fail "tcp-demo: the SSH session ended with the web's restart: $(cat "$TMP/session" "$TMP/ssh.err")"
  echo "still here" >&7; exec 7>&-
  wait "$session" || true
  grep -qx 'still here' "$TMP/session" && pass "tcp-demo: an open SSH session outlives a restart of the web" || fail "tcp-demo: the SSH session ended with the web's restart: $(cat "$TMP/session" "$TMP/ssh.err")"
  until_ok 20 shell >/dev/null && pass "tcp-demo: and a new one gets in after it" || fail "tcp-demo: SSH after the web's restart: $(cat "$TMP/ssh" "$TMP/ssh.err")"
  up tcp-demo 4
}

for t in ${TEMPLATES:-portainer tcp-demo}; do
  case $t in
    portainer) portainer ;;
    tcp-demo) tcp_demo ;;
    *) FULL='' fail "no check for the template $t" ;;
  esac
  remove
done
echo "=== All checks passed ($SECONDS s) ==="
