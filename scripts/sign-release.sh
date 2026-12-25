#!/usr/bin/env bash
# What the release workflows (release.yml, claude-code-images.yml, codex-image.yml) sign, and how: Cosign, with the workflow's own
# identity from GitHub (no key is kept anywhere), each signature checked right after. docs/verify.md is the other end.
#   scripts/sign-release.sh image <name> <sha256:digest> [<file>]  sign an image; its SBOM into the file (of one for
#     more platforms than amd64, an SBOM each: <x>.spdx.json amd64's, <x>-arm64.spdx.json)
#   scripts/sign-release.sh tag   <name> <sha256:digest> <tag>...  give the signed image its tags (name:tag)
#   scripts/sign-release.sh files <dir>                           SHA256SUMS of a folder's files, its signature, provenance
#   scripts/sign-release.sh sbom  <name:tag> <file>               the SBOM of an image that is out, if it has one
#   scripts/sign-release.sh check-image <name> <sha256:digest> | check-files <dir>   the checks alone
# DRY_RUN=true signs with a key made on the spot and sends nothing to Sigstore's public log.
# Needs docker with buildx, and jq.
set -euo pipefail

# v3.1.7
COSIGN_IMAGE=gcr.io/projectsigstore/cosign@sha256:14c59b6bf8c81a92558aef3628978860e0ca4997797cff8d1bb363d61266134d

work=${RUNNER_TEMP:-/tmp}/p9m-sign
mkdir -p "$work"
if [ ! -x "$work/cosign" ]; then
  id=$(docker create "$COSIGN_IMAGE")
  docker cp -q "$id:/ko-app/cosign" "$work/cosign"
  docker rm "$id" >/dev/null
fi
cosign() { "$work/cosign" "$@"; }

if [ "${DRY_RUN:-}" = true ]; then
  export COSIGN_PASSWORD=
  if [ ! -f "$work/key.key" ]; then
    cosign generate-key-pair --output-key-prefix "$work/key"
    # No services in it: no public log, no timestamps
    cosign signing-config create --out "$work/no-services.json"
  fi
  sign=(--yes --key "$work/key.key" --signing-config "$work/no-services.json")
  check=(--key "$work/key.pub" --rekor-threshold=0 --timestamp-threshold=0)
else
  # Who signed: this workflow, on this ref and commit
  # Without it Cosign would wait for someone to sign in with a browser
  : "${ACTIONS_ID_TOKEN_REQUEST_URL:?the job needs the permission id-token: write}"
  sign=(--yes)
  check=(--certificate-identity "https://github.com/$GITHUB_WORKFLOW_REF"
    --certificate-oidc-issuer https://token.actions.githubusercontent.com
    --certificate-github-workflow-sha "$GITHUB_SHA")
fi

# The platforms of an image with more than one, each on its line; else one empty line. buildx keeps the SBOMs and
# provenance of such an image by platform. (The "unknown" entries of the index are the attestations themselves)
image_platforms() {
  docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' | jq -r '
    [.manifests // [] | .[].platform | select(.os != "unknown")
      # As buildx names them: with the variant, save for the v8 of arm64
      | "\(.os)/\(.architecture)" + (if .variant and .architecture != "arm64" then "/\(.variant)" else "" end)]
    | if length < 2 then "" else .[] end'
}

# part <SBOM|Provenance> <platform or empty>: where buildx's template has it
part() { if [ -n "$2" ]; then echo "(index .$1 \"$2\")"; else echo ".$1"; fi; }

image_sbom() {
  local platforms platform file
  platforms=$(image_platforms "$1") || return 1
  # docker reads none of the loop's own input, the list of platforms
  while read -r platform; do
    case $platform in
      ""|linux/amd64) file=$2 ;;
      *) file=${platform#*/}; file=${2%.spdx.json}-${file//\//-}.spdx.json ;;
    esac
    docker buildx imagetools inspect "$1" --format "{{json $(part SBOM "$platform").SPDX}}" </dev/null > "$file" \
      && jq -e '((.spdxVersion // "") | startswith("SPDX-")) and (.packages | length > 0)' "$file" >/dev/null \
      || { rm -f "$file"; return 1; }
  done <<<"$platforms"
}

check_image() { cosign verify "${check[@]}" "$1@$2" >/dev/null; }

sign_image() {
  local name=$1 digest=$2 sbom=${3:-$work/sbom.json} platforms platform
  # Both are in the image's index, so the signature on its digest covers them
  image_sbom "$name@$digest" "$sbom" || { echo "$name@$digest has no SBOM" >&2; exit 1; }
  platforms=$(image_platforms "$name@$digest")
  while read -r platform; do
    docker buildx imagetools inspect "$name@$digest" --format "{{json $(part Provenance "$platform").SLSA}}" </dev/null \
      | jq -e '.buildDefinition and .runDetails' >/dev/null || { echo "$name@$digest has no provenance" >&2; exit 1; }
  done <<<"$platforms"
  cosign sign "${sign[@]}" "$name@$digest"
  check_image "$name" "$digest"
  echo "signed: $name@$digest"
}

tag_image() {
  local name=$1 digest=$2 tag got
  shift 2
  for tag in "$@"; do
    docker buildx imagetools create --tag "$tag" "$name@$digest"
    got=$(docker buildx imagetools inspect "$tag" --format '{{json .Manifest.Digest}}')
    [ "$got" = "\"$digest\"" ] || { echo "$tag: digest $got, the signed image has $digest" >&2; exit 1; }
  done
}

sign_files() {
  cd "$1"
  local files=(*)
  sha256sum "${files[@]}" > SHA256SUMS
  cosign sign-blob "${sign[@]}" --bundle SHA256SUMS.sigstore.json SHA256SUMS >/dev/null
  # SLSA provenance v1 of the files, in the form GitHub's own attestations have
  jq -Rn --arg repo "$GITHUB_SERVER_URL/$GITHUB_REPOSITORY" --arg ref "$GITHUB_REF" --arg sha "$GITHUB_SHA" \
    --arg wf "$GITHUB_WORKFLOW_REF" --arg event "$GITHUB_EVENT_NAME" --arg run "$GITHUB_RUN_ID/attempts/$GITHUB_RUN_ATTEMPT" '
    { _type: "https://in-toto.io/Statement/v1",
      subject: [inputs | capture("^(?<sha256>[0-9a-f]{64}) [ *](?<name>.+)$") | {name, digest: {sha256}}],
      predicateType: "https://slsa.dev/provenance/v1",
      predicate: {
        buildDefinition: {
          buildType: "https://actions.github.io/buildtypes/workflow/v1",
          externalParameters: {workflow: {ref: $ref, repository: $repo, path: ($wf | sub("^[^/]+/[^/]+/"; "") | sub("@.*$"; ""))}},
          internalParameters: {github: {event_name: $event}},
          resolvedDependencies: [{uri: "git+\($repo)@\($ref)", digest: {gitCommit: $sha}}]
        },
        runDetails: {builder: {id: "https://github.com/\($wf)"}, metadata: {invocationId: "\($repo)/actions/runs/\($run)"}}
      } }' SHA256SUMS > "$work/statement.json"
  cosign attest-blob "${sign[@]}" --statement "$work/statement.json" --bundle provenance.sigstore.json >/dev/null
  check_files .
}

check_files() {
  cd "$1"
  local f
  cosign verify-blob "${check[@]}" --bundle SHA256SUMS.sigstore.json SHA256SUMS
  sha256sum --check --strict SHA256SUMS
  while read -r _ f; do
    cosign verify-blob-attestation "${check[@]}" --type slsaprovenance1 --bundle provenance.sigstore.json "${f#\*}"
  done < SHA256SUMS
}

cmd=${1:-}
[ $# -gt 1 ] && shift
case "$cmd" in
  image) sign_image "$@" ;;
  tag) tag_image "$@" ;;
  files) sign_files "$@" ;;
  sbom) image_sbom "$@" ;;
  check-image) check_image "$@" ;;
  check-files) check_files "$@" ;;
  *) sed -n '2,11p' "$0" >&2; exit 2 ;;
esac
