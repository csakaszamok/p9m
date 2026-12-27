#!/usr/bin/env bash
# Writes a version into every file that names it, then checks them (scripts/check-release-version.sh). Of a preview the
# README and the documentation do not speak: their install links stay at the last final version. Needs GNU sed.
#   scripts/set-version.sh 0.30.0
set -euo pipefail
cd "$(dirname "$0")/.."
v=${1-}; v=${v#v}
kind=$(bash scripts/release-kind.sh "v$v")
any='[0-9][0-9A-Za-z.-]*'
sed -i "s#\(ghcr\.io/csakaszamok/p9m:\${P9M_VERSION:-\)$any}#\1$v}#" docker-compose.yml tests/compose/oidc-provider.yml
sed -i "s/^  \"version\": \"$any\"/  \"version\": \"$v\"/" package.json package-lock.json server.json plugins/p9m/.claude-plugin/plugin.json
sed -i "/^    \"\": {/,/^    }/s/^      \"version\": \"$any\"/      \"version\": \"$v\"/" package-lock.json
link="s#\(github\.com/csakaszamok/p9m/releases/download/v\)$any/#\1$v/#g"
sed -i "$link" setup.sh check-host.sh scripts/windows-vm/cloud-init.yaml
if [ "$kind" = final ]; then
  sed -i "$link" README.md docs/install.md docs/upgrading.md docs/windows-vm.md
  sed -i "s/(for another, change \`v$any\`/(for another, change \`v$v\`/" docs/upgrading.md
  sed -i "s#ghcr\.io/csakaszamok/p9m:$any -C /app/runtimes#ghcr.io/csakaszamok/p9m:$v -C /app/runtimes#" docs/runtimes-templates.md
fi
bash scripts/check-release-version.sh "v$v"
