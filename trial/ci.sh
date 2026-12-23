#!/bin/bash
# ONLY ON test/instant-runtimes. Runs a test and puts its result in an annotation, readable without signing in: ci.sh <name> <command...>
name=$1; shift
log=$(mktemp)
"$@" 2>&1 | tee "$log"
rc=${PIPESTATUS[0]}
sed -i 's/\x1b\[[0-9;]*m//g' "$log"
if [ "$rc" = 0 ]; then
    kind=notice; text=$(echo "$(grep -c '^PASS' "$log") passed"; grep -E '^(MEASURE|passed |\| |  [A-Za-z].*: (SHARED|differs)$)|^ +(Test Files|Tests) ' "$log" | tail -c 2500; [ -z "$SHOW" ] || grep '^PASS' "$log" | cut -c1-150)
else
    kind=error; text=$(grep -B12 '^FAIL' "$log" | cut -c1-220; grep -E '^FAIL|^ *(FAIL|×) |error TS|AssertionError|^Error: ' "$log" | cut -c1-500 | head -30; echo "--- the last lines"; tail -25 "$log" | cut -c1-220)
fi
text=$(printf %s "$text" | head -c 3800)
text=${text//'%'/'%25'}; text=${text//$'\r'/}; text=${text//$'\n'/'%0A'}
echo "::$kind title=$name::$text"
exit "$rc"
