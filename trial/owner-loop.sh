# ONLY ON test/instant-runtimes. Appended to sections 0-5 of tests/pool.sh: right after each hand-out, what does the web say to its owner, the admin and another user?
info "Two at once, $PAIRS times"
settings "${COMMON[@]}" SANDBOX_POOL=2
# ask WHO TOKEN NAME WANTED T0: many times in the first 3 s after the 201; each answer that is not the wanted one is kept
ask() {
  local f c; f=$(mktemp -p "$work")
  while ! over "$(since "$5")" 3; do
    local at; at=$(since "$5")
    c=$(curl -s -m 20 -o "$f" -w '%{http_code}' -H "Authorization: Bearer $2" "$P9M_API/sandboxes/$3" || echo 000)
    [ "$c" = "$4" ] || echo "$3 asked by $1 at $at s: $c $(head -c 300 "$f" | tr '\n' ' ')" >> "$work/odd"
    [ "$c" != 200 ] || [ "$(jq -r .owner "$f")" = "$6" ] || echo "$3 asked by $1 at $at s: 200, owner $(jq -r .owner "$f")" >> "$work/odd"
    echo x >> "$work/asked"; sleep 0.05
  done
}
inlist() {
  local f; f=$(mktemp -p "$work")
  while ! over "$(since "$4")" 3; do
    local at; at=$(since "$4"); curl -s -m 20 -o "$f" -H "Authorization: Bearer $2" "$P9M_API/sandboxes" || true
    jq -e --arg n "$3" --argjson w "$5" 'any(.[]; .name == $n) == $w' "$f" >/dev/null 2>&1 || echo "$3 in the list of $1 at $at s: not $5: $(head -c 200 "$f")" >> "$work/odd"
    sleep 0.1
  done
}
: > "$work/odd"; : > "$work/asked"
for i in $(seq 1 "$PAIRS"); do
  wait_for 180 "no two ready ones" two; sleep "$((RANDOM % 4)).$((RANDOM % 10))"
  create "${TOKEN[$ANN]}" '{}' "$work/x" & create "${TOKEN[$BOB]}" '{}' "$work/y" & wait
  X=$(made "$work/x") Y=$(made "$work/y"); T=$(now)
  [ -d "$POOL/$X" ] && [ -d "$POOL/$Y" ] || echo "round $i: not both from the pool"
  ask owner "${TOKEN[$ANN]}" "$X" 200 "$T" "$ANN" & ask admin "$P9M_TOKEN" "$X" 200 "$T" "$ANN" & ask other "${TOKEN[$BOB]}" "$X" 404 "$T" - &
  ask owner "${TOKEN[$BOB]}" "$Y" 200 "$T" "$BOB" & ask admin "$P9M_TOKEN" "$Y" 200 "$T" "$BOB" & ask other "${TOKEN[$ANN]}" "$Y" 404 "$T" - &
  inlist owner "${TOKEN[$ANN]}" "$X" "$T" true & inlist other "${TOKEN[$BOB]}" "$X" "$T" false &
  wait
  delete "$X"; delete "$Y"
done
echo "MEASURE $(wc -l < "$work/asked") answers, $(wc -l < "$work/odd") not as they should be"
[ ! -s "$work/odd" ] || { cut -c1-330 "$work/odd" | head -12; fail "not as they should be: $(wc -l < "$work/odd")"; }
pass "Every answer was right"
