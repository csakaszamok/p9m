#!/usr/bin/env bash
# What a release's tag makes: "final" or "preview". An odd minor version is for new features and is always a preview
# (v0.29.0-preview, v0.29.1-preview); an even one is final and never has the suffix (v0.30.0). Anything else fails.
# Up to 0.27 the odd ones were final too: a fix of such a series still is.
#   scripts/release-kind.sh <tag>
set -euo pipefail
tag=${1-}
n='(0|[1-9][0-9]*)'
[[ "$tag" =~ ^v$n\.$n\.$n(-preview)?$ ]] || { echo "'$tag' is not a release's tag (vX.Y.Z, or vX.Y.Z-preview for an odd Y)" >&2; exit 1; }
kind=final
if ((BASH_REMATCH[2] % 2 == 1 && (BASH_REMATCH[1] > 0 || BASH_REMATCH[2] >= 29))); then kind=preview; fi
if [ $kind = preview ] && [ -z "${BASH_REMATCH[4]}" ]; then echo "'$tag': an odd minor version is a preview, so its tag is $tag-preview" >&2; exit 1; fi
if [ $kind = final ] && [ -n "${BASH_REMATCH[4]}" ]; then echo "'$tag': an even minor version is final, so its tag is ${tag%-preview}" >&2; exit 1; fi
echo $kind
