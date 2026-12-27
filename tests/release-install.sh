#!/usr/bin/env bash
# Integration test: the install line for a computer of one's own, from the files a release would have (release.yml's dry
# run). The launcher asks for ghcr.io/csakaszamok/p9m by the digest that is in it, and nobody but the dry run's own
# registry has that image. So it is pulled from there and given its public name, and the launcher has to find it by its
# digest. What the installed p9m command does is tried in tests/local-install.sh.
#
# Only on a throw-away computer (a GitHub runner): it installs gVisor with sudo and leaves it there, and Purgatorium too.
# Docker has to have the containerd image store: the older one knows a digest only under the name it was pulled by.
# Usage: bash tests/release-install.sh <dist> <registry>   (as release.yml: dist localhost:5000)
set -euo pipefail
# install.sh and the p9m command it leaves refuse without it: they are not for users yet
export P9M_UNRELEASED=1
cd "$(dirname "$0")/.."
dist=${1:?the folder with the files of a release} registry=${2:?the registry with its images}
pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }

[ -z "$(docker ps -aq --filter label=com.docker.compose.project=p9m)" ] || fail "this Docker already runs Purgatorium: only on a throw-away computer"

release=$(sed -n 's/^P9M_RELEASE=//p' "$dist/install.sh") digest=$(sed -n 's/^P9M_DIGEST=//p' "$dist/install.sh")
[[ $release =~ ^v[0-9]+\.[0-9]+\.[0-9]+$ && $digest =~ ^sha256:[0-9a-f]{64}$ ]] || fail "dist/install.sh was not filled in: '$release' '$digest'"
version=${release#v} name=ghcr.io/csakaszamok/p9m

docker pull -q "$registry/csakaszamok/p9m@$digest" >/dev/null
docker tag "$registry/csakaszamok/p9m@$digest" "$name:$version"
docker image inspect "$name:$version@$digest" >/dev/null || fail "Docker does not find the image by its public name and digest"

# As `p9m update` looks at the next one
(cd "$dist" && sha256sum --check --strict --ignore-missing SHA256SUMS >/dev/null) || fail "SHA256SUMS does not fit the files"
grep -Eq '^[0-9a-f]{64} [ *]install\.sh$' "$dist/SHA256SUMS" || fail "SHA256SUMS does not name install.sh"

base=$(mktemp -d) out=$(mktemp)
export P9M_HOME=$base
rc=0; sh "$dist/install.sh" --yes > "$out" 2>&1 || rc=$?
sed 's/^\( *Password: *\)[^ ]*/\1(not shown here)/' "$out"
if [ "$rc" != 0 ]; then
  docker compose -p p9m ps -a || true
  docker compose -p p9m logs --no-color --tail 40 || true
  fail "the install: exit status $rc"
fi
pass "installed from $dist"

grep -qx "P9M_VERSION=$version@$digest" "$base/p9m/.env" || fail ".env has $(grep '^P9M_VERSION=' "$base/p9m/.env")"
of=$(docker ps -q --filter label=com.docker.compose.project=p9m --filter label=com.docker.compose.service=p9m)
is=$(docker inspect -f '{{.Config.Image}}' "$of")
[ "$is" = "$name:$version@$digest" ] || fail "it runs on $is"
pass "it runs on the image of this run, by its digest"
cmp "$dist/install.sh" "$base/p9m/bin/p9m" || fail "the p9m command is another file"
pass "the p9m command is the same file"

url=$(sed -n 's/^ *Address: *//p' "$out" | head -1) password=$(sed -n 's/^ *Password: *\([^ ]*\).*/\1/p' "$out" | head -1)
[ -n "$url" ] && [ -n "$password" ] || fail "no address or password was shown"
code=$(printf '%s' "$password" | curl -s -m 20 -o /dev/null -w '%{http_code}' -H "Origin: $url" --data-urlencode username=admin --data-urlencode password@- "$url/login")
[ "$code" = 303 ] || fail "signing in at $url answers $code"
pass "the password it shows signs in at $url"
