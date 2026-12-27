#!/usr/bin/env bash
# What a release may do now, asked again each time: a job run again keeps what an earlier job found out, and a newer
# version, or this very release, may have come out since.
#   scripts/release-state.sh <vX.Y.Z or vX.Y.Z-preview> [--unreleased]
# Prints released=, is_latest= (the highest final version) and image_tags= (X.Y.Z; X.Y for the highest of its series;
# latest for the highest of all; a preview has its own version only). --unreleased: fails when the release is out.
# DRY_RUN=true asks nobody: the version's tag only.
# Needs gh (GH_TOKEN) and a checkout.
set -euo pipefail
tag=${1:?the tag, vX.Y.Z}
bash "$(dirname "$0")/release-kind.sh" "$tag" >/dev/null
version=${tag#v}; series=${version%.*}

if [ "${DRY_RUN:-}" = true ]; then
  printf '%s\n' released=false is_latest=false "image_tags=$version"
  exit 0
fi

# A draft left by a failed run does not count (without the right to write, GitHub does not even show it)
err=$(mktemp); trap 'rm -f "$err"' EXIT
if draft=$(gh release view "$tag" --json isDraft -q .isDraft 2>"$err"); then
  if [ "$draft" = false ]; then released=true; else released=false; fi
elif grep -qi 'release not found' "$err"; then
  released=false
else
  cat "$err" >&2; exit 1
fi
if [ "$released" = true ] && [ "${2:-}" = --unreleased ]; then
  echo "$tag is out already: its images and files are not made again" >&2; exit 1
fi

# From GitHub, not from this checkout, which is as old as the run
there=$(git ls-remote --tags --refs origin 'v*' | sed -n 's#^.*refs/tags/\(v.*\)$#\1#p')
grep -qxF "$tag" <<<"$there" || { echo "GitHub has no tag $tag" >&2; exit 1; }
tags=$version is_latest=false
# Only the final ones count: a preview moves no other tag, and a tag that is none of a release (v0.29.0) stops nobody
versions=$(while read -r t; do
  if [ "$(bash "$(dirname "$0")/release-kind.sh" "$t" 2>/dev/null)" = final ]; then echo "${t#v}"; fi
done <<<"$there" | sort -V)
# A fix for an older series (v0.3.2 after v0.4.0) must not become latest, nor an older one of its series (v0.3.1 after v0.3.2) 0.3
if [ "$(awk -v s="$series." 'index($0, s) == 1' <<<"$versions" | tail -1)" = "$version" ]; then tags="$tags $series"; fi
if [ "$(tail -1 <<<"$versions")" = "$version" ]; then tags="$tags latest"; is_latest=true; fi
printf '%s\n' "released=$released" "is_latest=$is_latest" "image_tags=$tags"
