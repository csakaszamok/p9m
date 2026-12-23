#!/usr/bin/env bash
# Release guard: the commit checked out here, which the tag vX.Y.Z names, is on main or on release/X.Y as they are at
# origin now. A tag can be put on any commit; only what went through one of these branches is released.
#   scripts/check-release-branch.sh v0.26.0     (needs the whole history: actions/checkout with fetch-depth: 0)
set -euo pipefail
tag=${1-}
[[ "$tag" =~ ^v([0-9]+)\.([0-9]+)\.[0-9]+$ ]] || { echo "'$tag' is not a release's tag (vX.Y.Z)" >&2; exit 1; }
series=release/${BASH_REMATCH[1]}.${BASH_REMATCH[2]}
commit=$(git rev-parse --verify 'HEAD^{commit}')
[ "$(git rev-parse --is-shallow-repository)" = false ] || { echo "not the whole history is here, so nobody can tell which branch $commit is on: check out with fetch-depth: 0" >&2; exit 1; }
git fetch --quiet --prune --no-tags origin '+refs/heads/*:refs/remotes/origin/*'
for branch in main "$series"; do
  ref=refs/remotes/origin/$branch
  git show-ref --verify --quiet "$ref" || continue
  if git merge-base --is-ancestor "$commit" "$ref"; then echo "$tag: its commit $commit is on $branch"; exit 0; fi
done
echo "$tag: its commit $commit is neither on main nor on $series: nothing is released. Push the commit to one of them together with the tag (git push --atomic origin HEAD:refs/heads/$series refs/tags/$tag), or take the tag away" >&2
exit 1
