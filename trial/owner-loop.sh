# ONLY ON test/instant-runtimes. Appended to sections 0-5 of tests/pool.sh: its step "two at once with two ready", many times, in the same order
info "Two at once, $PAIRS times"
settings "${COMMON[@]}" SANDBOX_POOL=2
: > "$work/odd"; ASKED=0
one() { # NAME OWNER
  local c rc=0 at; at=$(date -u +%H:%M:%S.%3N)
  c=$(curl -sS -m 60 -o "$work/one" -w '%{http_code} %{time_total}' -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$1" 2>"$work/one.err") || rc=$?
  ASKED=$((ASKED + 1))
  [ "${c%% *}" = 200 ] && [ "$(jq -r .owner "$work/one")" = "$2" ] || { echo "$at $1: curl $rc, $c, $(head -c 300 "$work/one" | tr '\n' ' ') $(cat "$work/one.err")"; docker compose logs --no-color --no-log-prefix --since 5s p9m p9m-executor p9m-login 2>&1 | grep -v '\[tcp\]' | cut -c1-200 | tail -12; } >> "$work/odd"
}
for i in $(seq 1 "$PAIRS"); do
  wait_for 180 "no two ready ones" two; sleep 5
  create "${TOKEN[$ANN]}" '{}' "$work/at4" & create "${TOKEN[$BOB]}" '{}' "$work/at5" & wait
  X=$(made "$work/at4") Y=$(made "$work/at5"); rm -f "$work"/at[45].{ssh,docker}
  answers "$work/at4" "$work/$ANN"; answers "$work/at5" "$work/$BOB"
  one "$X" "$ANN"; one "$Y" "$BOB"
  delete "$X"; delete "$Y"
done
echo "MEASURE $ASKED answers, $(grep -c 'curl' "$work/odd" || true) not as they should be"
[ ! -s "$work/odd" ] || { cut -c1-330 "$work/odd" | head -12; fail "not as they should be"; }
pass "Every answer was right"
