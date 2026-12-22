#!/usr/bin/env bash
# What scripts/sign-release.sh must refuse, tried on small images and files of its own: a changed file, another key, an
# image without its SBOM or provenance. Signed with keys of the moment (DRY_RUN), nothing public.
# Usage: bash tests/sign-release.sh <registry>   (its images are left there: a throwaway one, e.g. localhost:5000).
# Needs docker with a buildx builder that reaches the registry and can attest (a docker-container one), and jq.
set -euo pipefail
cd "$(dirname "$0")/.."
name=${1:?a throwaway registry, e.g. localhost:5000}/p9m-sign-test
pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*" >&2; exit 1; }
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
export DRY_RUN=true
# What GitHub sets, when run elsewhere
: "${GITHUB_SERVER_URL:=https://github.com}" "${GITHUB_REPOSITORY:=o/r}" "${GITHUB_REF:=refs/heads/x}" "${GITHUB_SHA:=0}" \
  "${GITHUB_WORKFLOW_REF:=o/r/.github/workflows/w.yml@refs/heads/x}" "${GITHUB_EVENT_NAME:=test}" "${GITHUB_RUN_ID:=1}" "${GITHUB_RUN_ATTEMPT:=1}"
export GITHUB_SERVER_URL GITHUB_REPOSITORY GITHUB_REF GITHUB_SHA GITHUB_WORKFLOW_REF GITHUB_EVENT_NAME GITHUB_RUN_ID GITHUB_RUN_ATTEMPT
# Two signers, each with a key of its own; Cosign itself is taken once
one() { RUNNER_TEMP=$tmp/one bash scripts/sign-release.sh "$@"; }
other() { RUNNER_TEMP=$tmp/other bash scripts/sign-release.sh "$@"; }

# refused <what> <the words it must say> <command...>
refused() {
  local what=$1 words=$2 out; shift 2
  if out=$("$@" 2>&1); then fail "$what was taken"; fi
  grep -qF "$words" <<<"$out" || fail "$what: refused, but not for that: $out"
  pass "$what is refused"
}

# build <build options...> → the digest
build() {
  docker buildx build -q --platform linux/amd64 "$@" --metadata-file "$tmp/meta.json" \
    --output "type=image,name=$name,push-by-digest=true,name-canonical=true,push=true" "$tmp/ctx" >/dev/null
  jq -r '."containerimage.digest"' "$tmp/meta.json"
}
mkdir "$tmp/ctx"
printf 'FROM ghcr.io/csakaszamok/alpine:3.22\nRUN echo %s > /made\n' "$RANDOM" > "$tmp/ctx/Dockerfile"
sbom=${SBOM:-true} provenance=${PROVENANCE:-mode=max,version=v1}

good=$(build --sbom="$sbom" --provenance="$provenance")
one image "$name" "$good" "$tmp/good.spdx.json" >/dev/null 2>&1 || fail "a good image was not signed"
one check-image "$name" "$good" 2>/dev/null || fail "a signed image does not check"
pass "an image with both is signed"
mkdir -p "$tmp/other/p9m-sign" && cp "$tmp/one/p9m-sign/cosign" "$tmp/other/p9m-sign/cosign"
refused "an image signed with another key" "accepted signatures do not match threshold" other check-image "$name" "$good"

bare=$(build --sbom=false --provenance="$provenance")
refused "an image without an SBOM" "has no SBOM" one image "$name" "$bare"
refused "an image nobody signed" "no signatures found" one check-image "$name" "$bare"
refused "an image without provenance" "has no provenance" one image "$name" "$(build --sbom="$sbom" --provenance=false)"

mkdir "$tmp/files" && echo a > "$tmp/files/a.sh" && echo b > "$tmp/files/b.yml"
one files "$tmp/files" >/dev/null 2>&1 || fail "the files were not signed"
one check-files "$tmp/files" >/dev/null 2>&1 || fail "signed files do not check"
pass "the files are signed"
refused "a list signed with another key" "failed to verify signature" other check-files "$tmp/files"
cp -r "$tmp/files" "$tmp/changed" && echo x >> "$tmp/changed/a.sh"
refused "a changed file" "a.sh: FAILED" one check-files "$tmp/changed"
(cd "$tmp/changed" && sha256sum a.sh b.yml > SHA256SUMS)
refused "a changed file with a list to match" "failed to verify signature" one check-files "$tmp/changed"
echo "sign-release: all checks passed"
