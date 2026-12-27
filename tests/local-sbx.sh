#!/usr/bin/env bash
# Integration test: tests/sbx.sh on an install made by install.sh, all of it from this checkout, the terminal's image too.
# A sandbox pulls that image with its own Docker, so one that is only on the computer does not do. It goes to a registry
# here, and Purgatorium's cache for ghcr.io, which every sandbox reaches as registry-cache:5001, takes its images from that
# registry for the test. The template names the image there: that name is all that differs from what is released.
#
# Only on a throw-away computer (a GitHub runner): it installs gVisor with sudo, changes /etc/fstab, and leaves
# Purgatorium there. It needs ports 80, 443, 8081 and 5099 free, jq, script and sudo without a password.
# Usage: bash tests/local-sbx.sh   (SBX_PART: as for tests/sbx.sh)
set -euo pipefail
# install.sh and the p9m command it leaves refuse without it: they are not for users yet
export P9M_UNRELEASED=1
cd "$(dirname "$0")/.."
root=$PWD
fail() { echo "FAIL: $*" >&2; exit 1; }
info() { echo "---- $*"; }

[ -z "$(docker ps -aq --filter label=com.docker.compose.project=p9m)" ] || fail "this Docker already runs Purgatorium: only on a throw-away computer"

# A preview has no launcher, which takes a final version only: its files are tried under the number alone
version=$(jq -r .version package.json); version=${version%-preview}
p9m=ghcr.io/csakaszamok/p9m:$version
workspace=csakaszamok/p9m-workspace:$(cat images/workspace/VERSION)
egress=$(sed -n "s/^export const EGRESS_IMAGE = '\(.*\)'$/\1/p" services/egress/image.ts)
[ -n "$egress" ] || fail "no EGRESS_IMAGE"

info "building the images of this checkout"
docker build -q -t "localhost:5099/$workspace" images/workspace >/dev/null
docker build -q -t "$egress" images/egress >/dev/null
docker build -q -t p9m-test:checkout . >/dev/null
template=/app/templates/workspace/compose.yaml
docker build -q -t "$p9m" - >/dev/null <<END
FROM p9m-test:checkout
USER 0:0
RUN sed -i 's#image: ghcr.io/$workspace#image: registry-cache:5001/$workspace#' $template && grep -q 'image: registry-cache:5001/$workspace' $template
USER 10001:10001
END

info "the registry it is pulled from"
bridge=$(docker network inspect bridge -f '{{(index .IPAM.Config 0).Gateway}}')
docker run -d --name p9m-test-registry -p 127.0.0.1:5099:5000 -p "$bridge:5099:5000" ghcr.io/csakaszamok/registry:3.1.2 >/dev/null
for ((i = 0; i < 30; i++)); do curl -sf -o /dev/null http://127.0.0.1:5099/v2/ && break; sleep 1; done
docker push -q "localhost:5099/$workspace" >/dev/null

info "the install line"
base=$(mktemp -d)
export P9M_HOME=$base
sed "s/^P9M_RELEASE=\$/P9M_RELEASE=v$version/" install.sh > "$base/install.sh"
rc=0; sh "$base/install.sh" --yes > "$base/out" 2>&1 || rc=$?
sed 's/^\( *Password: *\)[^ ]*/\1(not shown here)/' "$base/out"
[ "$rc" = 0 ] || fail "the install: exit status $rc"

info "the cache for ghcr.io takes its images from that registry"
cd "$base/p9m"
cat > docker-compose.test.yml <<END
services:
  registry-cache-ghcr:
    environment:
      REGISTRY_PROXY_REMOTEURL: http://$bridge:5099
END
sed -i '/^COMPOSE_FILE=/s/$/:docker-compose.test.yml/' .env
docker compose up -d --wait
of=$(docker compose exec -T registry-cache-ghcr printenv REGISTRY_PROXY_REMOTEURL)
[ "$of" = "http://$bridge:5099" ] || fail "the cache takes its images from $of"

rc=0
P9M_TOKEN=$(sed -n 's/^ADMIN_TOKEN=//p' .env) bash "$root/tests/sbx.sh" || rc=$?
if [ "$rc" != 0 ]; then docker compose ps -a || true; docker compose logs --no-color --tail 60 || true; fi
exit "$rc"
