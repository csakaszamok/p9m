#!/usr/bin/env bash
# Measurement, not a test: the same sandboxes on one host under 0.23.9 (one process) and this checkout (the executor
# apart), in turn: old, new, old, new. Both run as release images with their own release's docker-compose.yml.
set -euo pipefail
: "${P9M_TOKEN:?}" "${P9M_PASSWORD:?}"
OLD_TAG=v0.23.9; N=${N:-40}; API=http://localhost:8081; OUT=$(mktemp -d); export API P9M_TOKEN P9M_PASSWORD OUT N
docker compose down --remove-orphans >/dev/null 2>&1
sed -i '/^DEEP_SLEEP_CHECK_INTERVAL=/d; /^COMPOSE_FILE=/d; /^DEFAULT_RUNTIME=/d' .env; echo DEFAULT_RUNTIME=sysbox >> .env
docker build -q -t ghcr.io/csakaszamok/p9m:under-test . >/dev/null
git fetch -q --depth=1 origin tag $OLD_TAG; git show $OLD_TAG:docker-compose.yml > .m-old.yml; cp docker-compose.yml .m-new.yml
dc() { local v=$1; shift; local ver=under-test; [ "$v" = old ] && ver=0.23.9; P9M_VERSION=$ver docker compose -f .m-$v.yml -f tests/compose/loopback-443.yml "$@"; }
dc old pull -q p9m; (cd "$OUT" && npm i --silent ws >/dev/null); cp tests/measure-executor.mjs "$OUT/m.mjs"
up() { dc "$1" up -d --wait --remove-orphans >/dev/null 2>"$OUT/up" || { cat "$OUT/up"; dc "$1" logs --tail=80; exit 1; }
  docker inspect -f '{{.Name}} {{.Config.Image}}' $(dc "$1" ps -q p9m $([ "$1" = new ] && echo p9m-executor)); }
trap 'for v in old new; do dc $v logs --tail=60 p9m 2>/dev/null; done; docker logs --tail=60 p9m-p9m-executor-1 2>&1 || true' ERR
up old; date -u; node "$OUT/m.mjs" fill; date -u; docker ps -aq | wc -l
ORDER='old new'; [ $((${SHARD:-1} % 2)) = 1 ] || ORDER='new old'
i=0; for v in $ORDER; do i=$((i+1)); up $v; echo "== round $i: $v"; sleep 75; LABEL=$i-$v node "$OUT/m.mjs" round; date -u; done
node "$OUT/m.mjs" table | tee -a "${GITHUB_STEP_SUMMARY:-/dev/null}"
