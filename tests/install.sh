#!/usr/bin/env bash
# Integration test: a fresh install from the release files only (no checkout). Builds the image and needs ports
# 80, 443 and 8081.
#
# Only on a machine without Purgatorium (CI, or a throw-away Docker): its networks have fixed names, so a test
# stack next to a real one would join the real sandboxes' networks. On a development machine run it in a
# docker:dind container:
#
#   docker run --rm --privileged -e DOCKER_TLS_CERTDIR= -e DOCKER_HOST=unix:///var/run/docker.sock \
#     -v "$PWD:/src:ro" docker:dind sh -c \
#     'dockerd-entrypoint.sh >/dev/null 2>&1 & until docker info >/dev/null 2>&1; do sleep 1; done; \
#      apk add -q bash curl && cp -r /src /p9m && bash /p9m/tests/install.sh'
#
# Usage: bash tests/install.sh
set -euo pipefail
cd "$(dirname "$0")/.."
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
info() { echo -e "${YELLOW}----${RESET} $*"; }

if docker network inspect traefik-net sablier-net >/dev/null 2>&1 \
  || [ -n "$(docker ps -aq --filter label=p9m.managed=true)" ]; then
  fail "this Docker already runs Purgatorium (or its sandboxes): run the test in docker:dind, see the top of this file"
fi

repo=$PWD
TAG=p9m-install-test
info "building the image"
docker build -q -t "ghcr.io/csakaszamok/p9m:$TAG" . >/dev/null

# Its own compose project, so `down -v` removes only the test's volumes
export COMPOSE_PROJECT_NAME=p9m-install-test
base=$(mktemp -d); dir=$base/p9m; mkdir "$dir"
# Keeps the test's exit code (under set -e a failing command here would replace it); the containers leave
# root-owned files behind, which a non-root runner removes through a container
cleanup() {
  local rc=$?
  (cd "$dir" && docker compose down -v --remove-orphans >/dev/null 2>&1) || true
  docker run --rm --user 0:0 -v "$base:/b" --entrypoint sh "ghcr.io/csakaszamok/p9m:$TAG" -c 'rm -rf /b/*' >/dev/null 2>&1 || true
  rm -rf "$base" 2>/dev/null || true
  exit $rc
}
trap cleanup EXIT

api() { curl -fsS -m 10 -H "Authorization: Bearer $(sed -n 's/^ADMIN_TOKEN=//p' "$dir/.env")" "http://localhost:8081$1"; }
wait_api() {
  for _ in $(seq 1 90); do api /templates >/dev/null 2>&1 && return 0; sleep 2; done
  docker compose ps -a; docker compose logs --tail 40 p9m; api /templates || true
  fail "API not up"
}
# The old starter ran Portainer; the description of today's starter names the portainer template, so look at the image
has_portainer() { api /templates/starter | grep -q 'portainer/portainer'; }

info "fresh install: release files only"
cp "$repo/docker-compose.yml" "$repo/setup.sh" "$dir/"
cp "$repo/.env.example" "$dir/.env.example"   # what setup.sh copies when P9M_RELEASE is empty
cd "$dir"
bash setup.sh >/dev/null && rm .env.example
printf 'P9M_VERSION=%s\n' "$TAG" >> .env
# compose's own words are kept: without them a failed up says only which container did not start, not why
up() { up_out=$(docker compose up -d --quiet-pull 2>&1); }
# Some GitHub runners have a proxy listening on 127.0.0.2:443, and 0.0.0.0:443 then cannot be bound: only then Traefik
# takes 443 on 127.0.0.1 alone, as in the e2e stacks. Otherwise the release file is tested as it is
up_or_443_taken() {
  up && return 0
  grep -qE '0\.0\.0\.0:443(/tcp)?:.*address already in use' <<<"$up_out" || return 1
  info "0.0.0.0:443 is taken on this machine: once more with 443 on 127.0.0.1 only"
  export COMPOSE_FILE="$dir/docker-compose.yml:$repo/tests/compose/loopback-443.yml"
  up
}
if ! up_or_443_taken; then
  echo "$up_out" | tail -40
  docker compose ps -a
  docker compose logs --no-color --tail=40 p9m-init docker-filter traefik sablier 2>&1 || true
  fail "up failed"
fi
[ "$(docker compose ps -a --format '{{.ExitCode}}' p9m-init)" = 0 ] && pass "p9m-init exited 0" || fail "p9m-init"
# Traefik, Sablier and Purgatorium start only after docker-filter is healthy (they reach Docker through it, not the socket)
[ "$(docker compose ps --format '{{.Health}}' docker-filter)" = healthy ] && pass "docker-filter is healthy" || { docker compose logs docker-filter; fail "docker-filter"; }
for svc in traefik sablier p9m; do
  mounts=$(docker inspect --format '{{range .Mounts}}{{println .Source}}{{end}}' "$(docker compose ps -q "$svc")")
  grep -q 'docker\.sock$' <<<"$mounts" && fail "$svc mounts the Docker socket" || pass "$svc does not mount the Docker socket"
done
wait_api
has_portainer && fail "starter has Portainer" || pass "starter from the image (no Portainer)"
[ -f dynamic/errors.yml ] && pass "dynamic/errors.yml written" || fail "no dynamic/errors.yml"
for _ in $(seq 1 15); do curl -s -m 5 -H 'Host: nothing-here.lvh.me' http://localhost/ | grep -q '<h1>Nothing here</h1>' && break; sleep 2; done
curl -s -m 5 -H 'Host: nothing-here.lvh.me' http://localhost/ | grep -q 'id="portal"' && pass "our 404 page" || fail "404 page"
docker run --rm --entrypoint ls -v "${COMPOSE_PROJECT_NAME}_sablier_themes:/t" "ghcr.io/csakaszamok/p9m:$TAG" /t | grep -qx p9m.html && pass "Sablier has the p9m theme" || fail "theme"

