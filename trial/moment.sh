#!/bin/bash
# ONLY ON test/instant-runtimes. The filter of tests/subpath-upgrade.sh's facts() on times of both forms
set -euo pipefail
f=$(grep -F '| .created_at |= ' tests/subpath-upgrade.sh | sed "s/' \"\$work.*//; s/^ *| //" | paste -sd '|')
echo "$f"
is() { got=$(jq -nr --arg t "$1" "{created_at: \$t} | $f | .created_at"); [ "$got" = "$2" ] || { echo "FAIL: $1 gives $got, not $2"; exit 1; }; echo "PASS: $1 -> $got"; }
is '2026-12-24 11:27:58.22 +0000 UTC' 2026-12-24T11:27:58.22Z;  is 2026-12-24T11:27:58.220Z 2026-12-24T11:27:58.22Z
is '2026-12-24 11:27:50 +0000 UTC' 2026-12-24T11:27:50Z;        is 2026-12-24T11:27:50.000Z 2026-12-24T11:27:50Z
is '2026-12-24 11:01:38.392 +0000 UTC' 2026-12-24T11:01:38.392Z; is 2026-12-24T11:01:38.392Z 2026-12-24T11:01:38.392Z
is 2026-12-24T11:01:38.002Z 2026-12-24T11:01:38.002Z
