#!/usr/bin/env bash
# scripts/sysbox-bench.sh on a host with sysbox: it measures both variants with both sets of images, its JSON holds what
# it should, and after a run, or one stopped half-way, exactly the containers, networks and volumes from before are there.
# Purgatorium is not needed. Needs jq.
#
# Usage: bash tests/sysbox-bench.sh
set -euo pipefail
cd "$(dirname "$0")/.."

out=$(mktemp -d)
other=bench-other-$$
trap 'docker rm -f "$other" >/dev/null 2>&1 || true; docker volume rm "$other" >/dev/null 2>&1 || true; rm -rf "$out"' EXIT
all() { docker ps -a --no-trunc --format '{{.ID}} {{.State}}' | sort; docker network ls -q --no-trunc | sort; docker volume ls -q | sort; }
same() { all >"$out/after"; diff "$out/before" "$out/after" || { echo "FAIL: $1: not what was there before"; exit 1; }; echo "ok: $1: what was there before, no more and no less"; }

# Somebody else's, which must stay
docker volume create "$other" >/dev/null
docker run -d --name "$other" -v "$other:/data" busybox:1.37 sleep 3600 >/dev/null
all >"$out/before"

echo "== the table, foxglove's images, with everything added"
bash scripts/sysbox-bench.sh --images foxglove --full --rounds 2 | tee "$out/table"
grep -q 'the Docker inside answers' "$out/table"
grep -q 'systemd has started' "$out/table"
same "after the table"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then { echo '```'; cat "$out/table"; echo '```'; } >>"$GITHUB_STEP_SUMMARY"; fi

echo "== JSON, the public images, two at a time"
bash scripts/sysbox-bench.sh --rounds 2 --parallel 2 --json >"$out/json"
cat "$out/json"
jq -e '
  def steps($v; $r): .results[] | select(.variant == $v and .runtime == $r) | .steps;
  (.results | length) == 4
  and ([.results[].steps[] | select(.n != 4 or (.samples | length) != 4 or .fastest > .median or .median > .slowest)] == [])
  and (steps("docker"; "sysbox-runc") | [has("create", "start", "exec", "dockerd", "ready", "load", "run", "remove")] | all)
  and (steps("vm"; "sysbox-runc") | [has("create", "start", "exec", "systemd", "ready", "remove")] | all)
  and (steps("docker"; "runc") | keys == ["create", "exec", "remove", "start"])
  and ([.results[] | select(.systemd) | .systemd[]] | add) == 4
  and .host.cpus > 0 and .host.sysbox != "unknown"' "$out/json" >/dev/null || { echo "FAIL: the JSON is not as it should be"; exit 1; }
echo "ok: the JSON"
same "after the JSON"

echo "== stopped half-way"
for wait in 1 3 6; do
  bash scripts/sysbox-bench.sh --full --no-bare --variant docker --rounds 20 2>"$out/stopped" & pid=$!
  for _ in $(seq 1 300); do [ -z "$(docker ps -aq --filter label=sysbox-bench.run)" ] || break; sleep 0.1; done
  [ -n "$(docker ps -aq --filter label=sysbox-bench.run)" ] || { cat "$out/stopped"; echo "FAIL: it made no container"; exit 1; }
  sleep "$wait"
  kill -TERM "$pid"
  code=0; wait "$pid" || code=$?
  [ "$code" = 143 ] || { cat "$out/stopped"; echo "FAIL: stopped, it ended with $code"; exit 1; }
  same "stopped after $wait s"
done

echo "== an image that does not fit"
if bash scripts/sysbox-bench.sh --variant vm --vm-image busybox:1.37 --rounds 1 --timeout 10 2>"$out/unfit"; then echo "FAIL: busybox passed for a vm"; exit 1; fi
tail -n 8 "$out/unfit"
same "after an image that does not fit"
echo "PASS"
