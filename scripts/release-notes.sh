#!/usr/bin/env bash
# The text of a GitHub release: its section of CHANGELOG.md, without the heading, and how to check what one installs.
#   scripts/release-notes.sh <vX.Y.Z>
set -euo pipefail
cd "$(dirname "$0")/.."
tag=${1:?the tag, vX.Y.Z}
version=${tag#v}
awk -v v="$version" '
  /^## / { if (found) exit; if (index($0, "[" v "]")) { found=1; next } }
  found { print }
' CHANGELOG.md
repo=https://github.com/csakaszamok/p9m
cat <<EOF

### Check what you install

This release's files and the images built for it are signed by its [release workflow]($repo/blob/$tag/.github/workflows/release.yml) (Cosign, no signing key stored anywhere). Each of these images carries the list of its packages (SBOM, also below as \`<image>.spdx.json\`) and how it was built (SLSA provenance). To check the main image, with Cosign 3 or newer:

\`\`\`bash
cosign verify ghcr.io/csakaszamok/p9m:$version \\
  --certificate-identity $repo/.github/workflows/release.yml@refs/tags/$tag \\
  --certificate-oidc-issuer https://token.actions.githubusercontent.com
\`\`\`

The files, the other images, and what a signature does not prove: [Check what you install]($repo/blob/$tag/docs/verify.md).
EOF
