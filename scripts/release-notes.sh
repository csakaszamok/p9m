#!/usr/bin/env bash
# The text of a GitHub release: its section of CHANGELOG.md, without the heading, and how to check what one installs.
#   scripts/release-notes.sh <vX.Y.Z or vX.Y.Z-preview>
# A preview says first what it is, and how a server gets it: the documentation speaks of final versions only.
set -euo pipefail
cd "$(dirname "$0")/.."
tag=${1:?the tag, vX.Y.Z}
version=${tag#v}
repo=https://github.com/csakaszamok/p9m
if [ "$(bash scripts/release-kind.sh "$tag")" = preview ]; then
  cat <<EOF
**A preview, to try what is new.** It is tested on a Linux server with gVisor only: not with Sysbox, Kata or QEMU, and not on your own computer (Docker Desktop, \`p9m sbx\`). There is no way back to an older version, so make a backup of the whole server first. A server on a final version is not told of it.

On a server, in the install directory:

\`\`\`bash
curl -fsSLO $repo/releases/download/$tag/docker-compose.yml
docker compose pull && docker compose up -d
\`\`\`

If \`.env\` sets \`P9M_VERSION\`, change it to \`$version\` or remove it first.

EOF
fi
awk -v v="$version" '
  /^## / { if (found) exit; if (index($0, "[" v "]")) { found=1; next } }
  found { print }
' CHANGELOG.md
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
