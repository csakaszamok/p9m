#!/usr/bin/env bash
# Release guard: the files of tag vX.Y.Z name version X.Y.Z, so the attached docker-compose.yml runs the image
# just built (all ten image defaults: p9m, p9m-engine, p9m-login, p9m-login-data, p9m-web-data, p9m-executor, p9m-executor-data, p9m-inner, p9m-init and docker-filter) and the topbar shows it.
#   scripts/check-release-version.sh v0.5.0
set -euo pipefail
cd "$(dirname "$0")/.."
v=${1#v}
n=$(grep -cF "ghcr.io/csakaszamok/p9m:\${P9M_VERSION:-$v}" docker-compose.yml || true)
[ "$n" = 10 ] || { echo "docker-compose.yml: $n of its 10 image defaults (p9m, p9m-engine, p9m-login, p9m-login-data, p9m-web-data, p9m-executor, p9m-executor-data, p9m-inner, p9m-init, docker-filter) name $v" >&2; exit 1; }
grep -q "^  \"version\": \"$v\"," package.json || { echo "package.json is not version $v" >&2; exit 1; }
# Its own version is in the lockfile twice: at the top, and in the entry of the package itself
lock=$(sed -n -e 's/^  "version": "\([^"]*\)".*/\1/p' -e '/^    "": {/,/^    }/s/^      "version": "\([^"]*\)".*/\1/p' package-lock.json)
[ "$lock" = "$v"$'\n'"$v" ] || { echo "package-lock.json is not version $v at both its places, but: ${lock//$'\n'/, } (npm install --package-lock-only)" >&2; exit 1; }
grep -q "^  \"version\": \"$v\"," server.json || { echo "server.json (MCP Registry) is not version $v" >&2; exit 1; }
grep -q "^  \"version\": \"$v\"," plugins/p9m/.claude-plugin/plugin.json || { echo "plugins/p9m/.claude-plugin/plugin.json (Claude Code plugin) is not version $v" >&2; exit 1; }
# The sign-in test's provider runs from the same image
grep -qF "ghcr.io/csakaszamok/p9m:\${P9M_VERSION:-$v}" tests/compose/oidc-provider.yml || { echo "tests/compose/oidc-provider.yml: its image default does not name $v" >&2; exit 1; }
# The install commands download the files of this release, never of whatever is newest
for f in README.md docs/install.md docs/upgrading.md docs/windows-vm.md setup.sh check-host.sh scripts/windows-vm/cloud-init.yaml; do
  links=$(grep -oE 'github\.com/csakaszamok/p9m/releases/(latest/download|download/[^/]+)/' "$f" | sort -u || true)
  [ "$links" = "github.com/csakaszamok/p9m/releases/download/v$v/" ] || { echo "$f: its install links do not all name v$v: ${links//$'\n'/ }" >&2; exit 1; }
done
# The line for a computer of one's own (Windows), whole: what is copied is run at once
line="irm https://github.com/csakaszamok/p9m/releases/download/v$v/install.ps1 | iex"
for f in README.md docs/install.md; do
  grep -Fxq -- "$line" "$f" || { echo "$f has no line of its own: $line" >&2; exit 1; }
done
echo "version $v: docker-compose.yml, package.json, package-lock.json, server.json, the Claude Code plugin and the install links agree"
