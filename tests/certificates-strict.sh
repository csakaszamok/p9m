#!/usr/bin/env bash
# Integration test: the strict mode of the client certificates (docs/security.md): from outside nothing gets behind
# Traefik without one. In front of p9m, and of a sandbox's apps and Docker, the kernel counts what Traefik sends there:
#   - off, and with the switch on but not strict: something comes, so the counter counts, and the -docker address answers;
#   - strict: nothing without a certificate, with another CA's or an expired one, on ports 80 and 443, at the -docker
#     address too; a connection opened before gets no further than a refusal;
#   - the -tcp addresses, SSH among them, get as far as p9m-gateway, which asks for the certificate itself: a revoked one,
#     another user's, another sandbox's and one for a sandbox's apps open nothing and wake nothing, the owner's and its
#     program's do;
#   - so with a sandbox's Docker at its -docker-tcp address, in every mode: a build, run and exec with an input, without
#     the sandbox's own keys;
#   - so with Traefik or p9m-login restarted or stopped, dynamic/console.yml broken, empty or gone, certificates.json
#     lost, and strict.json with it: never open, until scripts/certificates.mjs off, which works without a certificate;
#   - it does not go on while p9m's own port is open to the network;
#   - a terminal, a followed log, SSH and `docker logs -f` end within 10 seconds once the certificate they came with is revoked;
#   - from inside a sandbox the console is not there: no page, session, ADMIN_TOKEN or another token, only the sandbox's
#     own token and the registry;
#   - a device without a certificate opens an invitation link: the page and the certificate, once, from p9m-invite, at an
#     address where nothing else is, and nothing at all once no invitation is open; the audit log has it;
#   - the command of Connect a project gives its folder there too, once: a token and a certificate for that sandbox alone;
#   - Purgatorium's own requests get through: a sandbox falls asleep, and wakes for a visitor with a certificate.
# It makes one sandbox, and puts everything back at the end, as tests/certificates.sh does.
#
# Run it from the root of the checkout the stack runs from.
# Usage: P9M_TOKEN=… P9M_PASSWORD=… (ADMIN_LOGIN=on) bash tests/certificates-strict.sh
# Env vars (optional): as tests/certificates.sh

set -euo pipefail
. "$(dirname "$0")/certificate-calls.sh"   # sbx, api, https, at, make, switch, …; puts all back at the end
image=$(sed -n "s/^export const EGRESS_IMAGE = '\(.*\)'.*/\1/p" "$(dirname "$0")/../services/egress/image.ts")   # it has nft

INVITE="invite.$HOST_DOMAIN"

in_login() { docker compose exec -T p9m-login "$@"; }
# What a step below took away
before_cleanup() {
  docker compose start p9m-login >/dev/null 2>&1
  in_login sh -c 'test ! -f /app/data/login/kept.json || mv /app/data/login/kept.json /app/data/login/certificates.json' 2>/dev/null
  for _ in $(seq 20); do back_in >/dev/null 2>&1 && break; sleep 2; done
  local id; for id in ${limited_id:-} ${project_id:-}; do api DELETE "/tokens/$id" >/dev/null; done
  [ -z "${OTHER:-}" ] || api DELETE "/sandboxes/$OTHER" >/dev/null
}

# The counters live in the containers' own network: on each start of p9m new ones
nft_at() { docker run --rm -i --network "container:$1" --user 0 --cap-drop ALL --cap-add NET_ADMIN --entrypoint nft "$image" "${@:2}"; }
GATE=p9m-gateway   # empty: not counted there
places() { docker compose ps -q p9m $GATE; [ -z "$FULL" ] || docker ps -q --filter "name=^$FULL-(socat|frps)\$"; }
runs() { [ "$(docker inspect -f '{{.State.Running}}' "$1" 2>/dev/null)" = true ]; }   # it may fall asleep meanwhile
# What Traefik sends, and p9m-gateway to a sandbox. A request over a connection that is open already counts too: every
# packet with something in it. On p9m's port 3001 Traefik also asks for its settings, every 2 s: there only the questions
# about a visitor (GET /auth/app)
count_anew() {
  local ips c
  ips=$(docker compose ps -q traefik p9m-gateway | xargs docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}} {{end}}' | xargs | tr ' ' ',')
  for c in $(places); do
    nft_at "$c" -f - <<<"table inet p9mtest
delete table inet p9mtest
table inet p9mtest {
  counter seen { }
  chain in {
    type filter hook input priority -300;
    ip saddr != { $ips } return
    tcp dport 3001 tcp flags & psh == psh @ih,0,72 0x474554202f61757468 counter name seen
    tcp dport 3001 return
    tcp flags & (syn | ack) == syn counter name seen
    tcp flags & psh == psh counter name seen
  }
}" 2>"$work/nft" || ! runs "$c" || fail "the counter in $c: $(cat "$work/nft")"
  done
}
# How many; ? when one that ran has no counter, as it started since
counted() {
  local c n sum=0
  for c in $(places); do
    n=$(nft_at "$c" list counter inet p9mtest seen 2>/dev/null | sed -n 's/.*packets \([0-9]*\).*/\1/p') || true
    if [ -n "$n" ]; then sum=$((sum + n)); elif runs "$c"; then echo '?'; return; fi
  done
  echo "$sum"
}

# What a visitor may knock on without a certificate that counts. $tried: what was answered
tls_at() { timeout 5 openssl s_client -connect "$IP:443" -servername "$1" </dev/null 2>/dev/null || true; }
# Whose certificate an address shows. Traefik shows its own, before it asks for the visitor's: past it is another one
shown_at() { tls_at "$1" | openssl x509 -noout -fingerprint -sha256 2>/dev/null || true; }
passed_on() { local c; c=$(shown_at "$1"); [ -n "$c" ] && [ "$c" != "$(shown_at "$UI_HOST")" ]; }
docker_answers() { passed_on "$RAW-docker.$HOST_DOMAIN"; }
knock() {
  local h c code
  tried=
  for h in "$UI_HOST" "hub.$HOST_DOMAIN" "registry.$HOST_DOMAIN" "no-such-app.$HOST_DOMAIN" "$INVITE" ${PUB:-}; do
    for c in - other expired; do code=$(at "$c" "$h" / -m 10); tried+=" 443/$h/$c=$code"; done
    code=$(curl -s -m 10 -o /dev/null -w '%{http_code}' -H "Host: $h" -H 'X-P9m-Inside: 1' "http://$IP/" || true); tried+=" 80/$h=$code"
    code=$(curl -s -m 10 -o /dev/null -w '%{http_code}' --request-target '*' -H "Host: $h" "http://$IP/" || true); tried+=" 80/$h/*=$code"
  done
  if passed_on "$RAW-docker.$HOST_DOMAIN"; then tried+=" 443/$RAW-docker.$HOST_DOMAIN=open"; fi
  tried+=' '
}
# ssh_at <certificate, or -> [seconds] [name]: SSH when the sandbox's sshd says hello through p9m-gateway, else nothing
ssh_at() {
  local cert=() l=
  [ "$1" = - ] || cert=(-cert "$work/$1.pem")
  IFS= read -r -t "${2:-5}" l < <(exec timeout "${2:-5}" openssl s_client -quiet -connect "$IP:443" -servername "${3:-$RAW-shell-tcp}.$HOST_DOMAIN" "${cert[@]}" </dev/null 2>/dev/null) || true
  case "$l" in SSH-*) echo SSH ;; '') echo nothing ;; *) echo "something else" ;; esac
}
# its_docker <certificate, or -> <docker args>: Docker's own command at the sandbox's -docker-tcp address, with no other keys.
# With no CA named it wants ~/.docker/ca.pem, and without that file it stops before it connects
its_docker() {
  local cert=()
  [ "$1" = - ] || cert=(--tlscert "$work/$1.pem" --tlskey "$work/$1.pem")
  timeout 110 docker --host "tcp://$RAW-docker-tcp.$HOST_DOMAIN:443" --tls --tlscacert '' "${cert[@]}" "${@:2}"
}
# Its reason goes where fail looks for one
docker_ps() {
  if its_docker "$1" ps --format '{{.Image}}' > "$work/out" 2>"$work/body" && grep -q whoami "$work/out"; then echo there
  elif grep -q 'Failed to initialize' "$work/body"; then echo 'not tried'; else echo nothing; fi
}
knock_tcp() {
  local h c said pids=()
  tried=
  # Side by side: where Traefik has no way there, it finishes the handshake itself and says nothing, so each waits to its end
  for h in "$RAW-shell-tcp" "$RAW-db-tcp" "$RAW-docker-tcp" no-such-one-tcp; do for c in - other expired ${NOT_SSH:-}; do
    ssh_at "$c" 8 "$h" > "$work/knock.$h.$c" & pids+=("$!")
  done; done
  wait "${pids[@]}" || true
  for h in "$RAW-shell-tcp" "$RAW-db-tcp" "$RAW-docker-tcp" no-such-one-tcp; do for c in - other expired ${NOT_SSH:-}; do
    said=$(cat "$work/knock.$h.$c"); [ "$said" = nothing ] || tried+=" 443/$h/$c=open"
  done; done
  tried+=' '
}
# quiet <what> <knock or knock_tcp>. Purgatorium's own requests to a running sandbox get there, now and then: a knock that
# got through would count each time, so one quiet round of four is enough
quiet() {
  local n
  for _ in 1 2 3 4; do
    count_anew; "$2"; n=$(counted)
    if grep -Eq ' 443/[^ ]*=([1235]..|40[0-35-9]|open) | 80/[^ ]*=(200|40[0-35-9]|5..) ' <<<"$tried"; then fail "$1: something answers:$tried"; fi
    [ "$n" != 0 ] || return 0
    sleep 2
  done
  fail "$1: $n packets came through (?: no telling), $2:$tried"
}
# closed <what>: nothing gets behind Traefik, and at the -tcp addresses nothing behind p9m-gateway. $web: what the web's
# addresses answered
closed() {
  quiet "$1" knock; web=$tried
  GATE=; quiet "$1" knock_tcp; GATE=p9m-gateway
  pass "$1: nothing gets behind Traefik without a certificate, and at the -tcp addresses nothing past p9m-gateway"
}

echo ""
echo "=== Strict: nothing gets behind Traefik without a client certificate ==="

answers || fail "p9m does not answer"
strong=$(openssl rand -hex 24)
stack "https://$UI_HOST" "$strong" || fail "p9m with an https:// PUBLIC_URL: $(cat "$work/up")"
P9M_TOKEN=$strong
RAW=no-such-one
if [ "${SANDBOX:-}" != off ]; then
  code=$(api POST /sandboxes -d '{"template":"empty","idle_timeout":"2m"}')
  FULL=$(name_of "$(cat "$work/body")") || { unnamed "create"; fail "create a sandbox: $code $(said)"; }
  RAW=${FULL#p9m-}; PUB="$RAW-pub.$HOST_DOMAIN"
  # Another one, only for a certificate of it
  code=$(api POST /sandboxes -d '{"template":"empty","idle_timeout":"2m"}'); OTHER=$(name_of "$(cat "$work/body")") || { OTHER=; fail "create another sandbox: $code $(said)"; }
  for _ in $(seq 60); do sbx "$FULL" docker info >/dev/null 2>&1 && break; sleep 2; done
  printf 'services:\n  pub:\n    image: ghcr.io/traefik/whoami:latest\n    ports: ["8081:80"]\n    labels: { p9m.subdomain: pub, p9m.access: public }\n    restart: unless-stopped\n' |
    sbx -i "$FULL" sh -c 'mkdir -p /root/apps && cd /root/apps && cat > docker-compose.yml && docker compose up -d' > "$work/apps" 2>&1 || fail "the app does not start: $(tail -5 "$work/apps")"
  becomes 200 90 "the public app" at - "$PUB" /
fi
t=$(date +%s)
until session=$(sign_in - "$P9M_PASSWORD"); [ -n "$session" ]; do [ $(( $(date +%s) - t )) -lt 60 ] || fail "the admin's password does not sign in: $(said)"; sleep 1; done
make admin; make second; make user "someone@example.com"
openssl req -x509 -newkey rsa:2048 -nodes -days 2 -subj "/O=Purgatorium/CN=admin" -keyout "$work/other.key" -out "$work/other.crt" 2>"$work/openssl" || fail "$(cat "$work/openssl")"
cat "$work/other.key" "$work/other.crt" > "$work/other.pem"
# Signed by this server's own CA, and over at once
in_login cat /app/data/login/certificates.json > "$work/ca.json"
jq -r .ca.cert "$work/ca.json" > "$work/ca.crt"; jq -r .ca.key "$work/ca.json" > "$work/ca.key"
openssl req -newkey rsa:2048 -nodes -subj "/CN=admin" -keyout "$work/expired.key" -out "$work/expired.csr" 2>"$work/openssl" &&
  openssl x509 -req -in "$work/expired.csr" -CA "$work/ca.crt" -CAkey "$work/ca.key" -set_serial 7 -days 0 -out "$work/expired.crt" 2>"$work/openssl" || fail "$(cat "$work/openssl")"
cat "$work/expired.key" "$work/expired.crt" > "$work/expired.pem"
rm -f "$work/ca.json" "$work/ca.key"
code=$(api POST /tokens -d '{"name":"test-strict","expires_in":"30d"}'); expect 201 "$code" "an access token"
token=$(jq -r .token "$work/body"); token_id=$(jq -r .id "$work/body")
[ -z "$FULL" ] || { code=$(api POST /tokens -d "{\"name\":\"test-strict-one\",\"expires_in\":\"30d\",\"sandbox\":\"$FULL\"}"); expect 201 "$code" "a token for the sandbox"; limited=$(jq -r .token "$work/body"); limited_id=$(jq -r .id "$work/body"); }

# The two other modes. The counter has to count there, or its zeros below would say nothing
# A knock may wake the sandbox, and what has just started has no counter yet: then once more
open_as() { local n; for _ in 1 2 3 4 5 6; do count_anew; knock; n=$(counted); [ "$n" = '?' ] || break; sleep 5; done; [[ "$n" =~ ^[1-9] ]] || fail "$1: the counter counts nothing ($n):$tried"; [ -z "$FULL" ] || docker_answers || fail "$1: the sandbox's Docker address does not answer"; }
open_as off; grep -Eq " 443/$UI_HOST/-=(200|302) " <<<"$tried" || fail "off: the console:$tried"
if [ -n "$FULL" ]; then
  becomes SSH 60 "off: SSH without a certificate" ssh_at -
  becomes there 60 "off: the sandbox's Docker with the admin's certificate" docker_ps admin
  for c in - other expired user; do [ "$(docker_ps "$c")" = nothing ] || fail "off: the sandbox's Docker opens with this certificate: $c"; done
  GATE=; count_anew; knock_tcp; n=$(counted); GATE=p9m-gateway
  [[ "$n" =~ ^[1-9] ]] && [[ "$tried" == *" 443/$RAW-shell-tcp/-=open "* ]] || fail "off: the counter behind p9m-gateway counts nothing ($n):$tried"
fi
pass "off: the console, the sandbox's Docker and its SSH answer, and the counter sees it; at its -docker-tcp address its Docker asks for a certificate"
becomes 200 30 "the switch on, once Traefik passes the certificate on" switch admin true
BY=admin
becomes 403 20 "an address without a certificate" at - "no-such-app.$HOST_DOMAIN" /
open_as "the switch on"
pass "the switch on: Purgatorium itself refuses, and the sandbox's Docker answers"

# Not with a way past Traefik
P9M_API_BIND=0.0.0.0 stack "https://$UI_HOST" "$strong" || fail "p9m with its port open to the network: $(cat "$work/up")"
becomes 200 30 "the session after p9m's restart" me admin
code=$(switch admin true strict); expect 409 "$code" "strict with port 8081 open to the network"
grep -q '0\.0\.0\.0:[0-9]* (p9m)' "$work/body" || fail "it does not name the port: $(said)"
stack "https://$UI_HOST" "$strong" || fail "p9m with its port closed again: $(cat "$work/up")"
becomes 200 30 "the session after p9m's restart" me admin
pass "strict does not go on while p9m's own port is open to the network"

# A connection from before, without a certificate, as a browser keeps one
coproc OLD { openssl s_client -quiet -connect "$IP:443" -servername "$UI_HOST" 2>/dev/null; }
exec {to}>&"${OLD[1]}" {from}<&"${OLD[0]}"
over_old() { local l; trap '' PIPE; printf 'GET %s HTTP/1.1\r\nHost: %s\r\n\r\n' "$1" "$UI_HOST" 1>&"$to" 2>/dev/null || true; while IFS= read -r -t 10 l <&"$from"; do [[ "$l" =~ HTTP/1\.1\ ([0-9]{3}) ]] && { echo "${BASH_REMATCH[1]}"; return; }; done; echo closed; }
code=$(over_old /login); expect 200 "$code" "the sign-in page over a connection that stays open"

code=$(https admin PUT /certificates/required -H "Cookie: $session" -H 'Content-Type: application/json' -d '{"required":false,"strict":true}'); expect 400 "$code" "strict without the switch"
code=$(api PUT /certificates/required -d '{"required":true,"strict":true}'); expect 403 "$code" "strict with ADMIN_TOKEN"
code=$(switch user true strict); expect 401 "$code" "strict with another user's certificate"
code=$(switch admin true strict); expect 200 "$code" "strict"
becomes 000 20 "the console without a certificate" https - GET /login
code=$(over_old /login); [[ "$code" =~ ^(403|closed)$ ]] || fail "a connection from before strict still gets $code"
closed strict
grep -q " 80/$UI_HOST=302 " <<<"$web" || fail "port 80 does not send on to HTTPS:$web"
[ -z "$FULL" ] || ! docker_answers || fail "the sandbox's Docker address answers"

if [ -n "$FULL" ]; then
  # --- SSH, as the way into every -tcp address: whose certificate opens it
  make program "" "$FULL" program; make visitor "" "$FULL"; make elsewhere "" "$OTHER" program; make gone
  becomes SSH 30 "SSH with the owner's certificate" ssh_at admin
  becomes SSH 30 "SSH with a certificate that is revoked in a moment" ssh_at gone
  code=$(api DELETE "/certificates/$(cat "$work/gone.id")"); expect 200 "$code" "revoking it"
  NOT_SSH="gone user visitor elsewhere"
  quiet_ssh() { GATE=; quiet "$1" knock_tcp; GATE=p9m-gateway; }
  quiet_ssh "SSH with a certificate that does not open this sandbox"
  code=$(api GET "/sandboxes/$FULL/ssh-key"); expect 200 "$code" "the sandbox's own SSH key"; install -m 600 "$work/body" "$work/key"
  install -m 600 "$work/program.program.pem" "$work/client.pem"
  over_ssh() {
    timeout 60 ssh -i "$work/key" -o IdentitiesOnly=yes -o BatchMode=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR \
      -o ProxyCommand="openssl s_client -quiet -connect $IP:443 -servername %h${1:+ -cert $1}" "root@$RAW-shell-tcp.$HOST_DOMAIN" echo in </dev/null 2>"$work/why" || echo "not in"
  }
  becomes in 60 "ssh with the certificate of the sandbox's program" over_ssh "$work/client.pem"
  [ "$(over_ssh)" = "not in" ] || fail "ssh gets in without a certificate"
  pass "SSH opens with the certificate of the sandbox's owner and of its program, and with no other"

  # --- Its Docker, with Docker's own command
  becomes there 30 "its Docker with the owner's certificate" docker_ps admin
  becomes there 30 "its Docker with the certificate of the sandbox's program" docker_ps program
  for c in - other expired $NOT_SSH; do [ "$(docker_ps "$c")" = nothing ] || fail "its Docker opens with this certificate: $c"; done
  small=ghcr.io/csakaszamok/alpine:3.22
  mkdir "$work/build"; head -c 3000000 /dev/urandom > "$work/build/blob"
  printf 'FROM scratch\nCOPY blob /blob\nLABEL p9m.test=%s\n' "$RAW" > "$work/build/Dockerfile"
  its_docker program build -t p9m-test:built "$work/build" > "$work/out" 2>&1 || fail "a build at its Docker: $(tail -5 "$work/out")"
  [ "$(its_docker program image inspect -f '{{index .Config.Labels "p9m.test"}}' p9m-test:built 2>&1)" = "$RAW" ] || fail "its Docker does not have what was built"
  its_docker program run -d --restart unless-stopped --name talker "$small" sh -c 'while :; do date; sleep 1; done' > "$work/out" 2>&1 || fail "docker run: $(tail -5 "$work/out")"
  # The answer comes after the input is at an end
  for how in "run -i --rm $small" "exec -i talker"; do
    got=$(printf 'hello' | its_docker program $how sh -c 'cat; sleep 1; echo ", and the end"' 2>"$work/why") || fail "docker $how: $(tail -3 "$work/why")"
    [ "$got" = 'hello, and the end' ] || fail "docker $how says: $got"
  done
  pass "its Docker opens with the certificate of the sandbox's owner and of its program, and with no other: a build, run and exec"
fi

code=$(me admin); expect 200 "$code" "the session with its certificate"
code=$(me admin -H 'X-P9m-Inside: 1'); expect 200 "$code" "the same with a header of the inner entrance"
code=$(me user); expect 401 "$code" "the session with another user's certificate"
code=$(at user "hub.$HOST_DOMAIN" /login); expect 200 "$code" "the Hub with a certificate"
code=$(at user "no-such-app.$HOST_DOMAIN" /); expect 404 "$code" "an address that nobody has, with a certificate"
code=$(at admin.program "registry.$HOST_DOMAIN" /v2/); expect 401 "$code" "the registry with a certificate, not signed in"
[ -z "$FULL" ] || { code=$(at user "$PUB" /); expect 200 "$code" "the public app with a certificate"; }
pass "with a certificate everything is as before"

# --- An invitation link, on a device that has no certificate yet
# to_door: what p9m-invite says to a connection from Traefik's container
to_door() { local said; said=$(docker compose exec -T traefik wget -T 5 -q -O- http://invite.p9m.internal:8080/invite 2>&1 || true); case "$said" in *'Connection refused'*) echo refused ;; *'bad address'*) echo 'no such name' ;; *) echo listens ;; esac; }
invite() { local code; code=$(https admin POST /certificates/invitations -H "Cookie: $session" -H 'Content-Type: application/json' -d "{\"name\":\"test-$1\"}"); expect 201 "$code" "making an invitation"; link=$(jq -r .url "$work/body"); invited=$(jq -r .id "$work/body"); }
# asks <path>: with the link's code, as its page does, without a certificate
asks() { at - "$INVITE" "$1" -H "Origin: https://$INVITE" -H 'Content-Type: application/json' -d "{\"code\":\"$2\"}"; }
code=$(to_door); expect refused "$code" "p9m-invite while no invitation is open"
invite invited; first=${link#*#}
[[ "$link" =~ ^https://$INVITE/invite#[A-Za-z0-9_-]{43}$ ]] || fail "the invitation's link is not at the invitations' address: ${link%%#*}"
becomes 200 30 "the invitation's page without a certificate" at - "$INVITE" /invite
grep -q 'data-steps="iphone"' "$work/body" || fail "the invitation's page has no steps: $(said)"
for f in $(grep -o '\(src\|href\)="/[^"]*"' "$work/body" | cut -d'"' -f2 | sort -u); do code=$(at - "$INVITE" "$f"); expect 200 "$code" "the page's $f"; done
code=$(at user "$INVITE" /invite); expect 200 "$code" "the invitation's page with a certificate"
closed "an invitation open"
for p in / /login /me /sandboxes /settings/certificates /swagger /assets/app.js /auth/oidc/start /wake /v2/ /certificates; do
  code=$(at - "$INVITE" "$p"); expect 404 "$code" "the invitations' $p"
  code=$(at - "$INVITE" "$p" -H "Host: $UI_HOST"); expect 404 "$code" "the console's $p, asked for at the invitations' address"
  code=$(https - GET "$p" -H "Host: $INVITE"); expect 000 "$code" "the invitations' $p, asked for at the console's address"
done
code=$(at - "$INVITE" /login --data-urlencode username=admin --data-urlencode "password=$P9M_PASSWORD"); expect 404 "$code" "a sign-in at the invitations' address"
[ -z "$FULL" ] || { code=$(sbx "$FULL" curl -sk -m 10 -o /dev/null -w '%{http_code}' "https://$INVITE/invite" 2>/dev/null || true); expect 200 "$code" "the invitations' address from inside a sandbox, as from anywhere"; }
invite open; second=${link#*#}; second_id=$invited
code=$(asks /invite AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA); expect 410 "$code" "a code that nobody made"
for _ in 1 2; do code=$(asks /invite/look "$first"); expect 200 "$code" "looking at the invitation"; done
code=$(asks /invite "$first"); expect 201 "$code" "the invitation's certificate"
jq -r .file "$work/body" | base64 -d > "$work/invited.p12"
openssl pkcs12 -in "$work/invited.p12" -passin "pass:$(jq -r .password "$work/body")" -nodes -out "$work/invited.pem" 2>"$work/openssl" || fail "the invitation's file does not open with its password: $(cat "$work/openssl")"
code=$(asks /invite "$first"); expect 410 "$code" "the invitation a second time"
code=$(me invited); expect 200 "$code" "the session with the invitation's certificate"
api GET /certificates >/dev/null; its=$(jq -r '[.[] | select(.name == "test-invited")] | last | .id' "$work/body"); made+=("$its")
in_log() { api GET "/audit?limit=20&action=$1" >/dev/null; jq -c "[.events[] | select($2)] | first // empty" "$work/body"; }
its_use() { in_log certificate.create ".target.name == \"$its\" and .detail.invitation" > "$work/use"; [ -s "$work/use" ] && echo there || echo 'not there'; }
becomes there 30 "the use of the invitation in the audit log" its_use
made_at=$(in_log certificate.invite ".target.name == \"$second_id\" or .detail.name == \"test-open\"" | jq -r .ip)
[ "$(jq -r '[.outcome, .actor.sub, .actor.via, .ip, .detail.name] | join(" ")' "$work/use")" = "ok admin one-time $made_at test-invited" ] || fail "the audit log's words on the invitation (from $made_at): $(cat "$work/use")"
code=$(https admin DELETE "/certificates/invitations/$second_id" -H "Cookie: $session"); expect 200 "$code" "cancelling the other invitation"
becomes 000 30 "the invitations' address with none open" at - "$INVITE" /invite
becomes refused 10 "p9m-invite with none open" to_door
closed "no invitation open any more"
docker compose logs --no-color p9m-invite p9m-login p9m traefik > "$work/logs" 2>&1; ! grep -qF -e "$first" -e "$second" "$work/logs" || fail "a link's code is in a log"
pass "an invitation link opens on a device without a certificate, gives one, once, and nothing else is there"

# --- Connect a project: the command, run on a device that has no certificate yet
if [ -n "$FULL" ]; then
  # folder <code>: what the command does, at this stack
  folder() { at - "$INVITE" /project -d "code=$1"; }
  code=$(https admin GET / -H "Cookie: $session"); expect 200 "$code" "the console"; grep -q '<body[^>]* data-strict' "$work/body" || fail "the console does not offer Connect a project"
  code=$(api POST "/sandboxes/$FULL/project-command"); expect 201 "$code" "the command of Connect a project"
  command=$(jq -r .command "$work/body"); first=${command#*code=}; first=${first%% *}
  [ "$command" = "curl -sSf -d code=$first https://$INVITE/project | tar -xf -" ] && [[ "$first" =~ ^[A-Za-z0-9_-]{43}$ ]] || fail "not the command: ${command/$first/…}"
  becomes 410 30 "a code that nobody made, at the project's folder" folder AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA
  code=$(folder "$first"); expect 200 "$code" "the project's folder"
  mkdir "$work/project"; tar -xf "$work/body" -C "$work/project" || fail "the project's folder is no tar"
  [ "$(cd "$work/project" && find . -type f | sort | xargs)" = './.p9m/.gitignore ./.p9m/README.md ./.p9m/client.pem ./.p9m/p9m.env' ] || fail "the folder has: $(cd "$work/project" && find . -type f | xargs)"
  code=$(folder "$first"); expect 410 "$code" "the project's folder a second time"
  its() { sed -n "s/^$1=//p" "$work/project/.p9m/p9m.env"; }
  cp "$work/project/.p9m/client.pem" "$work/project.pem"; its_api=$(its P9M_URL); its_api=${its_api#https://}; its_token=$(its P9M_TOKEN)
  [ "$(its P9M_SANDBOX)" = "$FULL" ] || fail "the folder is for $(its P9M_SANDBOX)"
  api GET /certificates >/dev/null; made+=("$(jq -r --arg s "$FULL" '[.[] | select(.sandbox == $s and .program and (.name | startswith("project ")))] | last | .id' "$work/body")")
  api GET /tokens >/dev/null; project_id=$(jq -r --arg s "$FULL" '[.[] | select(.sandbox == $s and (.name | startswith("project ")))] | max_by(.created_at) | .id // empty' "$work/body")
  [ -n "$project_id" ] || fail "the folder's token is not in the list"
  code=$(at project "$its_api" "/sandboxes/$FULL" -H "Authorization: Bearer $its_token"); expect 200 "$code" "the sandbox, with what the folder has"
  code=$(at project "$its_api" /sandboxes -H "Authorization: Bearer $its_token"); expect 200 "$code" "the list, with what the folder has"
  [ "$(jq -r 'map(.name) | join(" ")' "$work/body")" = "$FULL" ] || fail "the folder opens more than its sandbox: $(said)"
  code=$(at - "$its_api" "/sandboxes/$FULL" -H "Authorization: Bearer $its_token"); expect 000 "$code" "the folder's token without its certificate"
  code=$(at project "$its_api" "/sandboxes/$FULL" -H "Authorization: Bearer $P9M_TOKEN"); expect 401 "$code" "ADMIN_TOKEN with the folder's certificate"
  code=$(at project "$its_api" "/sandboxes/$FULL/project-command" -X POST -H "Authorization: Bearer $its_token"); expect 403 "$code" "a further command with the folder's token"
  # Its Docker, with the README's own command. The stack's certificate is no public one, so the client is told not to check it
  [ "$(its P9M_DOCKER_HOST)" = "tcp://$RAW-docker-tcp.$HOST_DOMAIN:443" ] || fail "the folder's Docker is at $(its P9M_DOCKER_HOST)"
  its_context() { (cd "$work/project" && DOCKER_CONFIG="$work/docker-config" timeout 60 "$@") > "$work/out" 2>&1; }
  how=$(sed -n 's/^    \(docker context create .*\/client\.pem\)"$/\1,skip-tls-verify=true"/p' "$work/project/.p9m/README.md")
  [ "$(printf '%s\n' "$how" | grep -c .)" = 1 ] || fail "the README has no one command for the docker context: $how"
  its_context bash -c "$how" || fail "the README's docker context: $(tail -3 "$work/out")"
  by_context() { its_context docker --context "p9m-$RAW" ps --format '{{.Image}}' && grep -q whoami "$work/out" && echo there || echo nothing; }
  becomes there 30 "the sandbox's Docker with the README's context" by_context
  # The old keys: no way gives them out
  code=$(api GET "/sandboxes/$FULL"); expect 200 "$code" "the sandbox"
  [ "$(jq -r '.docker_access | [.host, .certificate] | join(" ")' "$work/body")" = "$RAW-docker-tcp.$HOST_DOMAIN true" ] || fail "docker_access says $(jq -c .docker_access "$work/body")"
  for ask in "GET /sandboxes/$FULL?include_keys=true" "POST /sandboxes/$FULL/export" "POST /sandboxes/$FULL/project-link"; do
    code=$(api $ask); expect 409 "$code" "the sandbox's Docker keys: $ask"; ! grep -q 'BEGIN' "$work/body" || fail "$ask gives a key"
  done
  given() { local c t; c=$(in_log certificate.create ".detail.invitation and .detail.sandbox == \"$FULL\""); t=$(in_log token.create ".detail.invitation and .detail.scope == \"$FULL\""); [ -n "$c" ] && [ -n "$t" ] && echo there || echo 'not there'; }
  becomes there 30 "the folder's certificate and token in the audit log" given
  becomes 000 30 "the invitations' address once the folder was given" at - "$INVITE" /project
  docker compose logs --no-color p9m-invite p9m-login p9m traefik > "$work/logs" 2>&1; ! grep -qF -e "$first" -e "$its_token" "$work/logs" || fail "the command's code or the token is in a log"
  pass "Connect a project: the command gives its folder on a device without a certificate, once, for that sandbox alone; it opens the sandbox's Docker, and no Docker keys are given out"
fi

if [ -n "$FULL" ]; then
  # From inside: 000 is no answer at all
  ins() { sbx "$FULL" curl -sk -m 30 -w '\n%{http_code}' "$@" > "$work/inside" 2>/dev/null || true; head -n -1 "$work/inside" > "$work/body"; tail -1 "$work/inside"; }
  c="https://$UI_HOST"
  code=$(ins "$c/sandboxes/$FULL" -H "Authorization: Bearer $limited"); expect 200 "$code" "inside, the sandbox's own token"
  for p in / /login /invite /activate /swagger /assets/app.js /auth/oidc/start /wake /me /sandboxes; do
    code=$(ins "$c$p"); expect 401 "$code" "inside, the console's $p"
    code=$(ins "$c$p" -H "Cookie: $session" -H 'X-P9m-Inside;'); expect 401 "$code" "inside, $p with the admin's session"
    code=$(ins "$c$p" -H "Authorization: Bearer $limited"); ! grep -qi '<html' "$work/body" || fail "inside, a page at $p with the sandbox's token: $code"
  done
  for a in "$P9M_TOKEN" "$token"; do code=$(ins "$c/sandboxes" -H "Authorization: Bearer $a"); expect 401 "$code" "inside, a token that is not the sandbox's"; done
  code=$(ins "$c/login" --data-urlencode username=admin --data-urlencode "password=$P9M_PASSWORD"); expect 401 "$code" "inside, a sign-in with the password"
  registry="registry.$HOST_DOMAIN"
  code=$(ins "https://$registry/v2/"); expect 401 "$code" "inside, the registry"
  code=$(ins "$c/v2/auth?service=$registry&account=p9m&scope=repository:$RAW/x:pull,push" -u "p9m:$limited"); expect 200 "$code" "inside, the registry's sign-in"
  its=$(jq -r .token "$work/body"); code=$(ins "https://$registry/v2/" -H "Authorization: Bearer $its"); expect 200 "$code" "inside, signed in at the registry"
  for h in "$PUB" "hub.$HOST_DOMAIN" "no-such-app.$HOST_DOMAIN"; do code=$(ins "https://$h/"); expect 000 "$code" "inside, $h without a certificate"; done
  pass "inside a sandbox: its own token and the registry, and no console"

  code=$(api POST "/sandboxes/$FULL/stop"); expect 200 "$code" "putting the sandbox to sleep"
  for _ in $(seq 30); do [ "$(status)" = exited ] && break; sleep 2; done
  closed "asleep"
  [ "$(docker_ps program)" = nothing ] || fail "its Docker answers while it is asleep"
  [ "$(status)" = exited ] || fail "a visitor without a certificate, SSH with one that does not open it, or its Docker woke it"
  becomes 200 20 "asleep, the public app with a certificate" at user "$PUB" /
  if grep -q data-p9m-waiting "$work/body"; then
    grep -q ' data-ready-asks' "$work/body" || fail "the waiting page does not ask with the certificate"
    ready=$(sed -n 's/.* data-ready="\([^"]*\)".*/\1/p' "$work/body" | sed 's/&amp;/\&/g'); ready="/${ready#https://*/}"
    code=$(at user "$UI_HOST" "$ready" -H "Origin: https://$PUB"); expect 200 "$code" "the waiting page's question"
    [ "$(tr -d '\r' < "$work/headers" | grep -ic "^access-control-allow-origin: https://$PUB\$\|^access-control-allow-credentials: true\$")" = 2 ] || fail "a browser would not take the answer: $(cat "$work/headers")"
    code=$(https - GET "$ready"); expect 000 "$code" "the same without a certificate"
  fi
  t=$(date +%s)
  until grep -q '^Hostname:' "$work/body"; do [ $(( $(date +%s) - t )) -lt 120 ] || fail "the app does not wake: $(said)"; sleep 2; at user "$PUB" / >/dev/null; done
  pass "asleep: only a visitor with a certificate wakes it"

  # What stays open, with a certificate that is revoked meanwhile. stays <file> <path> [curl args]
  make third
  stays() {
    curl -skN --http1.1 -m 120 -o "$work/$1.open" --resolve "$UI_HOST:443:$IP" --cert "$work/third.pem" -H "Cookie: $session" -H "Origin: https://$UI_HOST" "https://$UI_HOST/sandboxes/$FULL/$2" "${@:3}" || true
    date +%s > "$work/$1.over"
  }
  stays terminal terminal -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' -H 'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==' &
  stays logs logs/stream &
  # stays_ssh <file> <certificate>: sshd waits two minutes for who signs in
  stays_ssh() { timeout 110 openssl s_client -quiet -connect "$IP:443" -servername "$RAW-shell-tcp.$HOST_DOMAIN" -cert "$work/$2.pem" </dev/null > "$work/$1.open" 2>/dev/null || true; date +%s > "$work/$1.over"; }
  becomes SSH 60 "SSH once it is awake" ssh_at third
  stays_ssh ssh third &
  stays_ssh program program &
  becomes there 60 "its Docker once it is awake" docker_ps third
  { its_docker third logs -f --tail 1 talker > "$work/docker.open" 2>/dev/null || true; date +%s > "$work/docker.over"; } &
  stay() { local w n=0 o=0; for w in terminal logs ssh docker; do [ ! -s "$work/$w.open" ] || n=$((n + 1)); [ ! -s "$work/$w.over" ] || o=$((o + 1)); done; case "$n $o" in '4 0') echo open ;; '4 4') echo over ;; *) echo "$n came, $o ended" ;; esac; }
  becomes open 30 "a terminal, the logs, SSH and docker logs -f" stay
  sleep 9; [ "$(stay)" = open ] || fail "a terminal, the logs and SSH, with their certificate: $(stay): $(head -c 300 "$work/terminal.open" "$work/logs.open" | tr -d '\0')"
  t=$(date +%s)
  code=$(https admin DELETE "/certificates/$(cat "$work/third.id")" -H "Cookie: $session"); expect 200 "$code" "revoking the certificate they came with"
  becomes over 20 "a terminal, the logs and SSH after that" stay
  for w in terminal logs ssh docker; do
    [ $(( $(cat "$work/$w.over") - t )) -le 10 ] || fail "$w: open for $(( $(cat "$work/$w.over") - t )) s after its certificate was revoked"
    [ "$w" = ssh ] || [ "$w" = docker ] || grep -aq 'does not count any more' "$work/$w.open" || fail "$w ends without saying why: $(tail -c 300 "$work/$w.open" | tr -d '\0')"
  done
  pass "a terminal, a followed log, SSH and docker logs -f end with their certificate"
  # What came with another one goes on, through a restart of the web service too
  docker compose restart p9m > "$work/up" 2>&1 || fail "restarting p9m: $(cat "$work/up")"
  answers || fail "p9m does not answer after its restart"
  becomes 200 30 "the session after p9m's restart" me admin
  sleep 5; [ -s "$work/program.open" ] && [ ! -e "$work/program.over" ] || fail "SSH with another certificate has ended: $(docker compose logs --no-color --tail 20 p9m-gateway)"
  woke=$(date +%s)   # a terminal keeps it awake
  pass "SSH with a certificate that counts goes on, through a restart of the web service too"
fi

# --- What can go wrong at the server
# traefik_anew <status>: restarted, and there again: with a certificate it answers this
traefik_anew() { docker compose restart traefik > "$work/up" 2>&1 || fail "restarting Traefik: $(cat "$work/up")"; becomes "$1" 60 "Traefik after its restart" me admin -m 5; }
traefik_anew 200; closed "Traefik restarted"

file=/app/traefik-dynamic/console.yml
docker compose stop p9m-login > "$work/up" 2>&1 || fail "stopping p9m-login: $(cat "$work/up")"
closed "p9m-login stopped"
docker compose exec -T p9m sh -c "echo 'http: [' > $file"; sleep 2
closed "console.yml broken"
traefik_anew 404; closed "console.yml broken, Traefik restarted"
docker compose exec -T p9m sh -c ": > $file"; sleep 2
closed "console.yml empty"
docker compose exec -T p9m rm -f "$file"; docker compose restart p9m > "$work/up" 2>&1 || fail "restarting p9m: $(cat "$work/up")"
answers || fail "p9m does not answer after its restart"
becomes 0 30 "p9m writes a closed console.yml" sh -c "docker compose exec -T p9m grep -q '^# Closed' $file; echo \$?"
closed "console.yml gone, p9m restarted without p9m-login"
docker compose start p9m-login > "$work/up" 2>&1 || fail "starting p9m-login: $(cat "$work/up")"
becomes 200 60 "the session once p9m-login is back" me admin
closed "p9m-login back"

in_login mv /app/data/login/certificates.json /app/data/login/kept.json
becomes 404 30 "the console with the certificate, certificates.json lost" https admin GET /login
closed "certificates.json lost"
docker compose restart p9m-login > "$work/up" 2>&1 || fail "restarting p9m-login: $(cat "$work/up")"
sleep 8
closed "certificates.json lost, p9m-login restarted"
[ -n "$(docker compose logs --no-color --since 60s p9m-login | grep 'certificates.json is lost')" ] || fail "p9m-login does not say that certificates.json is lost"
# Nothing says strict any more but what p9m wrote for Traefik
in_login rm -f /app/data/login/strict.json
becomes 0 30 "p9m-login hears from p9m that it was strict" sh -c 'docker compose exec -T p9m-login test -f /app/data/login/strict.json; echo $?'
closed "strict.json lost too"
in_login mv /app/data/login/kept.json /app/data/login/certificates.json
becomes 200 30 "the session with certificates.json put back" me admin
closed "certificates.json put back"

if [ -n "$FULL" ]; then
  # Nobody visits it: Purgatorium's own requests, with a certificate of their own, are what its idle time counts from
  until [ "$(status)" = exited ]; do [ $(( $(date +%s) - woke )) -lt 420 ] || fail "the sandbox does not fall asleep by itself"; sleep 3; done
  pass "the sandbox falls asleep by itself"
  quiet_ssh "asleep again"
  [ "$(status)" = exited ] || fail "SSH with a certificate that does not open it woke it"
  becomes SSH 60 "SSH into the sleeping sandbox with its program's certificate" ssh_at program 60
  pass "SSH wakes it, with a certificate that opens it only"
fi

invite later; later=${link#*#}
becomes 200 30 "the page of a link made in strict" at - "$INVITE" /invite

# --- The way back, with no certificate that counts
for c in admin second; do
  code=$(https second DELETE "/certificates/$(cat "$work/$c.id")" -H "Cookie: $session"); expect 200 "$code" "revoking the certificate $c"
done
for c in admin second; do code=$(me "$c"); expect 401 "$code" "the session with the revoked certificate $c"; done
closed "the admin's certificates revoked"
BY=
back_in > "$work/out" 2>&1 || fail "scripts/certificates.mjs off: $(cat "$work/out")"
becomes 200 30 "the console after the switch is off" https - GET /login
code=$(me -); expect 200 "$code" "the session after the switch is off"
becomes 200 20 "a link from strict after the switch is off" at - "$INVITE" /invite
code=$(asks /invite/look "$later"); expect 200 "$code" "looking at it there"
code=$(api DELETE "/certificates/invitations/$invited"); expect 200 "$code" "cancelling it"
open_as "off again"
[ -z "$FULL" ] || becomes SSH 60 "SSH without a certificate after the switch is off" ssh_at - 30
pass "certificates.mjs off is the way back in"

echo ""
echo "=== All checks passed ==="
