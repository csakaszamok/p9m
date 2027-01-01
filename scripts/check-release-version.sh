#!/usr/bin/env bash
# Release guard: the files of tag vX.Y.Z (or vX.Y.Z-preview) name that version, so the attached docker-compose.yml runs the image
# just built (all fourteen image defaults: p9m, p9m-engine, p9m-login, p9m-login-data, p9m-invite, p9m-gateway, p9m-keys, p9m-web-data, p9m-executor, p9m-executor-data, p9m-inner, p9m-quota, p9m-init and docker-filter) and the topbar shows it.
#   scripts/check-release-version.sh v0.5.0
set -euo pipefail
cd "$(dirname "$0")/.."
v=${1#v}
kind=$(bash scripts/release-kind.sh "v$v")
n=$(grep -cF "ghcr.io/csakaszamok/p9m:\${P9M_VERSION:-$v}" docker-compose.yml || true)
[ "$n" = 14 ] || { echo "docker-compose.yml: $n of its 14 image defaults (p9m, p9m-engine, p9m-login, p9m-login-data, p9m-invite, p9m-gateway, p9m-keys, p9m-web-data, p9m-executor, p9m-executor-data, p9m-inner, p9m-quota, p9m-init, docker-filter) name $v" >&2; exit 1; }
grep -q "^  \"version\": \"$v\"," package.json || { echo "package.json is not version $v" >&2; exit 1; }
# Its own version is in the lockfile twice: at the top, and in the entry of the package itself
lock=$(sed -n -e 's/^  "version": "\([^"]*\)".*/\1/p' -e '/^    "": {/,/^    }/s/^      "version": "\([^"]*\)".*/\1/p' package-lock.json)
[ "$lock" = "$v"$'\n'"$v" ] || { echo "package-lock.json is not version $v at both its places, but: ${lock//$'\n'/, } (npm install --package-lock-only)" >&2; exit 1; }
grep -q "^  \"version\": \"$v\"," server.json || { echo "server.json (MCP Registry) is not version $v" >&2; exit 1; }
grep -q "^  \"version\": \"$v\"," plugins/p9m/.claude-plugin/plugin.json || { echo "plugins/p9m/.claude-plugin/plugin.json (Claude Code plugin) is not version $v" >&2; exit 1; }
# The sign-in test's provider runs from the same image
grep -qF "ghcr.io/csakaszamok/p9m:\${P9M_VERSION:-$v}" tests/compose/oidc-provider.yml || { echo "tests/compose/oidc-provider.yml: its image default does not name $v" >&2; exit 1; }
# The install commands download the files of this release, never of whatever is newest
links_in() { grep -oE 'github\.com/csakaszamok/p9m/releases/(latest/download|download/[^/]+)/' "$1" | sort -u || true; }
name_only() {
  local want=$1 f links; shift
  for f in "$@"; do
    links=$(links_in "$f")
    [ "$links" = "github.com/csakaszamok/p9m/releases/download/v$want/" ] || { echo "$f: its install links do not all name v$want: ${links//$'\n'/ }" >&2; exit 1; }
  done
}
name_only "$v" setup.sh check-host.sh scripts/windows-vm/cloud-init.yaml
# Whoever reads the documentation installs a final version: beside a preview it stays at the last one, all of it at the same
docs=$v
if [ "$kind" = preview ]; then
  docs=$(links_in README.md | sed -n '1s#.*/download/v\(.*\)/$#\1#p')
  [ "$(bash scripts/release-kind.sh "v$docs")" = final ] || { echo "README.md: its install links name a preview, v$docs" >&2; exit 1; }
fi
name_only "$docs" README.md docs/install.md docs/upgrading.md docs/windows-vm.md
# The line for a computer of one's own (Windows), whole: what is copied is run at once
line="irm https://github.com/csakaszamok/p9m/releases/download/v$docs/install.ps1 | iex"
for f in README.md docs/install.md; do
  grep -Fxq -- "$line" "$f" || { echo "$f has no line of its own: $line" >&2; exit 1; }
done
echo "version $v: docker-compose.yml, package.json, package-lock.json, server.json, the Claude Code plugin and the install links agree"
