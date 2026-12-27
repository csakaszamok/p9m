#!/usr/bin/env bash
# Release guard: p9m-egress, p9m-gvisor and p9m-workspace go by a version of their own (images/<name>/VERSION), and each
# is pushed once: a release whose version is there already takes the image that is there. So a release with other files
# under the same version would run an image without its change, above all where two series go on side by side (a
# preview's 0.3.3 and a fix's 0.3.3). The files of each version are compared with those of every release that had it.
#   scripts/check-image-versions.sh     (needs the tags: actions/checkout with fetch-depth: 0)
set -euo pipefail
cd "$(dirname "$0")/.."
tags=$(git tag --list 'v*')
[ -n "$tags" ] || { echo "no release tags here, so nothing can be compared: check out with fetch-depth: 0" >&2; exit 1; }
bad=0
for dir in images/egress images/gvisor images/workspace; do
  version=$(git show "HEAD:$dir/VERSION") files=$(git rev-parse "HEAD:$dir")
  for tag in $tags; do
    [ "$(git show "$tag:$dir/VERSION" 2>/dev/null || true)" = "$version" ] || continue
    [ "$(git rev-parse "$tag:$dir")" != "$files" ] || continue
    echo "$dir is not as in $tag, but both are version $version, which is pushed only once: give it a version that no release has" >&2
    bad=1
  done
done
[ $bad = 0 ] || exit 1
echo "the images' own versions: each has the same files as in every release that had it"
