#!/usr/bin/env bash
# The vscode template's image: it does not start without a password, asks for it, and has what the template needs.
# Builds it on the published minimal image, unless SKIP_BUILD=1. IMAGE: another one to test
set -euo pipefail
cd "$(dirname "$0")/.."
IMAGE=${IMAGE:-p9m-vscode:test} NAME=p9m-vscode-test-$$
fail() { echo "FAIL: $*" >&2; exit 1; }
[ "${SKIP_BUILD:-}" = 1 ] || docker build -t "$IMAGE" images/vscode
trap 'docker rm -f "$NAME" >/dev/null 2>&1 || true' EXIT

if out=$(docker run --rm --name "$NAME" "$IMAGE" 2>&1); then fail "it started without a password"; fi
grep -q 'no PASSWORD' <<<"$out" || fail "without a password: $out"

docker run -d --init --name "$NAME" -e PASSWORD=not-this-one-x "$IMAGE" >/dev/null
for _ in $(seq 60); do docker exec "$NAME" curl -fs localhost:8080/healthz >/dev/null 2>&1 && break; sleep 0.5; done
at() { docker exec "$NAME" curl -s -o /dev/null -w '%{http_code} %{redirect_url}' "$@"; }
[[ "$(at localhost:8080/)" == "302 http://localhost:8080/login"* ]] || fail "no sign-in asked: $(at localhost:8080/)"
[[ "$(at -d password=wrong localhost:8080/login)" == 200* ]] || fail "a wrong password got in"
[[ "$(at -d password=not-this-one-x localhost:8080/login)" == 302* ]] || fail "the right password did not get in"
[[ "$(at localhost:8080/proxy/22/)" != 200* ]] || fail "its proxy answers"
docker exec "$NAME" sh -c 'command -v claude docker git tmux pgrep ps >/dev/null && jq -e . ~/.local/share/code-server/User/settings.json >/dev/null && test -w ~/.local/share/code-server/User/settings.json && test "$(id -un)" = agent' || fail "something is missing in it"
echo "vscode image: OK"
