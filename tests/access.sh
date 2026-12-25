#!/usr/bin/env bash
# Integration test: app access (p9m.access). Run the stack with ADMIN_USER/ADMIN_PASSWORD set and ADMIN_LOGIN=on, on lvh.me (or set
# DOMAIN to a domain whose names reach this machine). Creates a sandbox with three whoami apps — public, domain,
# owner —, then checks what an anonymous visitor and the signed-in admin get, that the app never sees Purgatorium's
# app cookie, and that a client-sent X-P9m-User is removed. Archives the sandbox at the end.
# Usage: P9M_TOKEN=<ADMIN_TOKEN> ADMIN_USER=admin ADMIN_PASSWORD=… bash tests/access.sh
set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"   # name_of, unnamed
P9M_API="${P9M_API:-http://localhost:8081}"
P9M_TOKEN="${P9M_TOKEN:?set P9M_TOKEN}"
DOMAIN="${DOMAIN:-lvh.me}"
UI="https://p9m.$DOMAIN"
NAME= FULL=   # from the create's answer
JAR="$(mktemp)"
PY="${PYTHON:-python3}"   # PYTHON=python where python3 is not the interpreter (Windows)
pass() { printf '\033[0;32mPASS\033[0m: %s\n' "$1"; }
fail() { printf '\033[0;31mFAIL\033[0m: %s\n' "$1"; exit 1; }
api() { curl -sf -H "Authorization: Bearer $P9M_TOKEN" "$@"; }
web() { curl -sk -b "$JAR" -c "$JAR" "$@"; }
cleanup() { [ -z "$FULL" ] || api -X DELETE "$P9M_API/sandboxes/$FULL" >/dev/null 2>&1 || true; rm -f "$JAR"; }
trap cleanup EXIT

svc() { printf '  %s:\n    image: ghcr.io/traefik/whoami:latest\n    ports: ["%s:80"]\n    labels:\n      p9m.subdomain: %s\n      p9m.access: %s\n    restart: unless-stopped\n' "$1" "$2" "$1" "$3"; }
compose="services:
$(svc pub 8081 public)
$(svc dom 8082 domain)
$(svc own 8083 owner)"
created=$(api -X POST -H 'Content-Type: application/json' -d '{"template":"empty","idle_timeout":"off"}' "$P9M_API/sandboxes") || { unnamed "create"; fail "create a sandbox"; }
FULL=$(name_of "$created") || { unnamed "create"; fail "create a sandbox: no name in the answer"; }
NAME=${FULL#p9m-}
pass "created $FULL"
# Its apps, deployed in its own Docker as a user does it: a create takes no compose
for _ in $(seq 1 60); do sbx "$FULL" docker info >/dev/null 2>&1 && break; sleep 2; done
printf '%s\n' "$compose" | sbx -i "$FULL" sh -c 'mkdir -p /root/apps && cd /root/apps && cat > docker-compose.yml && docker compose up -d' >/dev/null || fail "the apps do not start in $FULL"
PUB="https://$NAME-pub.$DOMAIN"; DOM="https://$NAME-dom.$DOMAIN"; OWN="https://$NAME-own.$DOMAIN"

# Purgatorium learns the levels from the labels (every 10 s), Traefik reads the middlewares (every 2 s)
for i in $(seq 1 40); do
  levels=$(api "$P9M_API/sandboxes/$FULL" | "$PY" -c 'import json,sys;print(" ".join(sorted(a.get("access","?") for a in json.load(sys.stdin)["apps"])))' 2>/dev/null || true)
  [ "$levels" = "domain owner public" ] && break; sleep 2
done
[ "$levels" = "domain owner public" ] || fail "the apps' access levels: '$levels'"
pass "the API lists the three levels"
for i in $(seq 1 30); do
  [ "$(curl -sk -o /dev/null -w '%{http_code}' "$OWN/")" = 302 ] && break; sleep 2
done

code() { curl -sk -o /dev/null -w '%{http_code}' "$@"; }
[ "$(code "$PUB/")" = 200 ] || fail "anonymous: the public app does not open"
for app in "$DOM" "$OWN"; do
  loc=$(curl -sk -o /dev/null -w '%{redirect_url}' "$app/x?y=1")
  case "$loc" in "$UI/auth/app/start?rd="*) ;; *) fail "anonymous $app: not sent to Purgatorium's sign-in ($loc)";; esac
done
pass "anonymous: public opens, domain and owner go to Purgatorium's sign-in"

web -o /dev/null -H "Origin: $UI" -d "username=${ADMIN_USER:?}&password=${ADMIN_PASSWORD:?}" "$UI/login"
start=$(curl -sk -o /dev/null -w '%{redirect_url}' "$OWN/x?y=1")
landing=$(web -o /dev/null -w '%{redirect_url}' "$start")
case "$landing" in "$OWN/__p9m/auth?ticket="*) ;; *) fail "signed in: no ticket for the app ($landing)";; esac
back=$(web -o /dev/null -w '%{redirect_url}' "$landing")
[ "$back" = "$OWN/x?y=1" ] || fail "the ticket does not lead back to the page ($back)"
grep -q "__p9m_app" "$JAR" || fail "no app cookie"
pass "the admin signs in once and gets the owner app's cookie"

seen=$(web -H "Cookie: theirs=1" "$OWN/")
echo "$seen" | grep -qi "^X-P9m-User: admin" || fail "the app does not see who is viewing: $seen"
echo "$seen" | grep -i "^Cookie:" | grep -q "__p9m_app" && fail "the app sees Purgatorium's app cookie"
pass "the app sees X-P9m-User and not the app cookie"

[ "$(web -o /dev/null -w '%{http_code}' "$DOM/")" = 302 ] || fail "the owner app's cookie opens another app"
pass "the cookie is for its own app only"

spoof=$(curl -sk -H "X-P9m-User: someone@evil.example" "$PUB/")
echo "$spoof" | grep -qi "someone@evil.example" && fail "a client-sent X-P9m-User reaches the app"
pass "a client-sent X-P9m-User is removed"

# Internal only: not on the published API port
[ "$(code "$P9M_API/traefik/access")" = 404 ] || fail "/traefik/access answers on the published port"
[ "$(code -H "X-Forwarded-Host: $NAME-own.$DOMAIN" "$P9M_API/auth/app")" = 404 ] || fail "/auth/app answers on the published port"
pass "the forwardAuth and the HTTP provider are not on the published port"

# Asleep: an anonymous visitor does not wake it; the signed-in owner gets through the hop (the ticket survives /wake)
api -X POST "$P9M_API/sandboxes/$FULL/stop" >/dev/null || fail "stop"
for i in $(seq 1 30); do
  [ "$(api "$P9M_API/sandboxes/$FULL" | "$PY" -c 'import json,sys;print(json.load(sys.stdin)["status"])')" != running ] && break; sleep 2
done
grep -v "__p9m_app" "$JAR" > "$JAR.2" && mv "$JAR.2" "$JAR"   # keep the Purgatorium session, drop the app cookie
loc=$(curl -sk -o /dev/null -w '%{redirect_url}' "$OWN/x?y=1")
case "$loc" in "$UI/auth/app/start?rd="*) ;; *) fail "asleep, anonymous: not sent to sign-in ($loc)";; esac
[ "$(api "$P9M_API/sandboxes/$FULL" | "$PY" -c 'import json,sys;print(json.load(sys.stdin)["status"])')" != running ] || fail "an anonymous visitor woke it"
pass "asleep: an anonymous visitor is sent to sign in, and nothing wakes"
start=$(web -o /dev/null -w '%{redirect_url}' "$OWN/x?y=1")
landing=$(web -o /dev/null -w '%{redirect_url}' "$start")
back=$(web -o /dev/null -w '%{redirect_url}' "$landing")
[ "$back" = "$OWN/x?y=1" ] || fail "asleep: the hop does not come back to the page ($back): the ticket was lost on /wake"
page=$(web "$OWN/x?y=1")
echo "$page" | grep -q "data-p9m-waiting\|waking up" || fail "asleep: the owner does not get the waking page"
pass "asleep: the signed-in owner makes the hop and the sandbox wakes"
