#!/usr/bin/env bash
# Measurement, not a test, on a branch that is never merged: the same sandboxes on one host under v0.24.2 (its own
# docker-compose.yml) and this checkout (WEB_USER=10001:10001), in turn; the order alternates by SHARD. Both have
# p9m-executor and run as release images. Backups go to a folder of the host, without a network.
# The table goes to the job's summary. All four runners in one: gh run view <run> --log | node tests/measure-executor.mjs pool
set -euo pipefail
: "${P9M_TOKEN:?}"
OLD=0.24.2; N=${N:-16}; API=http://localhost:8081; OUT=$(mktemp -d); SHARD=${SHARD:-1}; export API P9M_TOKEN OUT N SHARD
REPO=/srv/p9m-measure
docker compose down --remove-orphans >/dev/null 2>&1
sed -i '/^DEEP_SLEEP_CHECK_INTERVAL=/d; /^COMPOSE_FILE=/d; /^DEFAULT_RUNTIME=/d; /^WEB_USER=/d; /^BACKUP_/d' .env
sudo mkdir -p "$REPO"
printf 'DEFAULT_RUNTIME=sysbox\nBACKUP_REPOSITORY=%s\nBACKUP_PASSWORD=%s\n' "$REPO" "$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')" >> .env
docker build -q -t ghcr.io/csakaszamok/p9m:under-test . >/dev/null
git fetch -q --depth=1 origin tag "v$OLD"; git show "v$OLD:docker-compose.yml" > .m-old.yml; cp docker-compose.yml .m-new.yml
# The shell's values win over .env
dc() {
  local v=$1 ver=under-test user=10001:10001; shift
  [ "$v" = new ] || { ver=$OLD; user=0:0; }
  P9M_VERSION=$ver WEB_USER=$user docker compose -f ".m-$v.yml" -f tests/compose/loopback-443.yml "$@"
}
dc old pull -q p9m; cp tests/measure-executor.mjs "$OUT/m.mjs"
up() {
  dc "$1" up -d --wait --remove-orphans >/dev/null 2>"$OUT/up" || { cat "$OUT/up"; dc "$1" logs --tail=80; exit 1; }
  # What is measured is what it says: the image and the web's user
  docker inspect -f '{{.Name}} {{.Config.Image}} user={{.Config.User}}' $(dc "$1" ps -q p9m p9m-executor docker-filter)
}
trap 'for v in old new; do dc $v logs --tail=60 p9m p9m-executor docker-filter 2>/dev/null; done || true' ERR
up old; date -u; node "$OUT/m.mjs" fill; date -u; docker ps -aq | wc -l
ORDER='old new'; [ $((SHARD % 2)) = 1 ] || ORDER='new old'
i=0
for v in $ORDER; do
  i=$((i+1)); up "$v"; echo "== round $i: $v"
  # Its start's background work first
  sleep 60; VERSION=$v node "$OUT/m.mjs" round; date -u
  if dc "$v" logs --no-color --no-log-prefix docker-filter | grep ' refused '; then echo "docker-filter refused calls: the figures are not to be used"; exit 1; fi
done
node "$OUT/m.mjs" table | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
