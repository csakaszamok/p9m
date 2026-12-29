#!/usr/bin/env bash
# Integration test: the registry with a real Docker client (this host's), now that p9m-executor signs its tokens
# (docs/security.md):
#   - docker login with a sandbox's registry password and with an access token; a wrong password and a made-up token not;
#   - push and pull by both; what is pulled is what was pushed; another user's private image is refused, both ways, and
#     to who has no login;
#   - the secret scan, which pulls as Purgatorium itself: an image without a secret is clean, one with a .env is flagged;
#   - after many wrong passwords no other is tried (429), but the one that was right before and a token still push;
#   - after a restart of p9m-executor (its key pair kept, the registry not restarted) login, push and pull work;
#   - a version deleted through the API is gone for every client, the others stay; the garbage collection frees it, asked
#     for as p9m-executor asks (through docker-filter);
#   - a layer of another's image cannot be taken over into one's own repository (a cross-repository blob mount);
#   - no create takes a name, so nobody gets a removed sandbox's (its owner only by a restore under its old name, which
#     tests/backup.sh has); the name stays its owner's with the images, until the admin frees it (DELETE /names/:name),
#     which deletes them;
#   - the summary counts for each owner what their sandboxes and images take, after a delete the archive and the images
#     left, and nothing once those are gone (USER_DISK, of which nobody is refused anything);
#   - a sandbox whose images take more than SANDBOX_REGISTRY pushes nothing more, whatever it is, and still pulls; deleting
#     makes room at once, until what was deleted takes as much again: then the garbage collection does;
#   - with REGISTRY_PUBLIC_PULL=true a clean image is pulled without a login, a flagged one is not, and nothing is pushed.
# Not here: a token after its five minutes (docker gets a new one for each push and pull; the wait would be the test).
# It sets REGISTRY_PUBLIC_PULL and SANDBOX_REGISTRY in .env, and puts .env back at the end.
#
# Run it from the root of the checkout the stack runs from (its .env names the compose files, COMPOSE_FILE), on the host
# itself: Docker takes a registry without TLS only on 127.0.0.0/8, where registry.lvh.me is.
# Usage: P9M_TOKEN=... bash tests/registry.sh
# Env vars (optional): P9M_API (http://localhost:8081), HOST_DOMAIN (lvh.me)

set -euo pipefail
. "$(dirname "$0")/sandbox-exec.sh"   # name_of, unnamed

RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
info() { echo -e "${YELLOW}----${RESET} $*"; }
fail() {
  echo -e "${RED}FAIL${RESET}: $*"
  docker compose ps -a 2>&1 | cut -c1-200 || true
  # A request the registry's log does not show was answered before it: by Traefik, or by nobody
  for u in "https://$REG/v2/" "http://$REG/v2/"; do echo "$u: $(curl -sk -m 10 -w ' [%{http_code}]' "$u" 2>&1 | head -c 200)"; done
  docker compose logs --no-color --tail 40 registry p9m p9m-login p9m-executor traefik 2>&1 | cut -c1-400 | tail -170 || true
  exit 1
}

P9M_API="${P9M_API:-http://localhost:8081}"
HOST_DOMAIN="${HOST_DOMAIN:-lvh.me}"
# Without a port, as an owner writes it: Docker asks by HTTPS first, on 443. Not ":80": Traefik takes TLS on that port as
# well and has no route for it, so a push gets its "404 page not found" and stays with it (a login tries HTTP next)
REG="registry.$HOST_DOMAIN"
: "${P9M_TOKEN:?set P9M_TOKEN to the ADMIN_TOKEN of the stack}"
[ -f .env ] && [ -f docker-compose.yml ] || { echo "run this from the root of the checkout the stack runs from"; exit 1; }

hex() { head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; }
id=$(hex 3)
# The admin's, and another user's: their names without the prefix, set once the server has named them
ONE= OTHER=
work=$(mktemp -d)
cp .env "$work/env"
scoped=''
images=()

api_up() { for _ in $(seq 1 90); do curl -sf -m 5 -o /dev/null -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes" && return 0; sleep 2; done; return 1; }
said() { head -c 300 "$work/body"; }
# with <token> <METHOD> <path> [curl args]: the status; the body is in $work/body
with() { curl -s -m 600 -o "$work/body" -w '%{http_code}' -X "$2" -H "Authorization: Bearer $1" -H 'Content-Type: application/json' "$P9M_API$3" "${@:4}" || true; }
cleanup() {
  local r=$? n v mine
  set +e
  # The sandboxes this run made, as the answers named them
  mine=$(cat "$work"/names 2>/dev/null)
  info "cleanup: .env put back"
  cp "$work/env" .env
  docker compose up -d --wait >/dev/null 2>&1 || docker compose up -d --wait || r=1
  api_up || r=1
  for n in $mine; do
    with "$P9M_TOKEN" GET "/sandboxes/$n/registry" >/dev/null
    for v in $(jq -r '.repos[]? | (.repo | split("/")[1]) as $app | .versions[] | $app + "/" + .digest' "$work/body" 2>/dev/null); do with "$P9M_TOKEN" DELETE "/sandboxes/$n/registry/$v" >/dev/null; done
  done
  [ -z "$scoped" ] || curl -s -m 30 -o /dev/null -X DELETE -H "Authorization: Bearer $scoped" "$P9M_API/tokens/self"
  for n in $mine; do curl -s -m 600 -o /dev/null -X DELETE -H "Authorization: Bearer $P9M_TOKEN" "$P9M_API/sandboxes/$n"; done
  [ "${#images[@]}" = 0 ] || docker rmi -f "${images[@]}" >/dev/null 2>&1
  rm -rf "${work:?}"
  exit "$r"
}
trap cleanup EXIT

# ── Docker clients, each with sign-ins of its own ────────────────────────────
# as <client> <docker arguments>: its output is in $work/out
as() { DOCKER_CONFIG="$work/docker-$1" timeout 120 docker "${@:2}" > "$work/out" 2>&1; }
out() { tail -4 "$work/out" | cut -c1-400; }
# signin <client> <user> <password>
signin() { printf '%s' "$3" | DOCKER_CONFIG="$work/docker-$1" timeout 60 docker login --username "$2" --password-stdin "$REG" > "$work/out" 2>&1; }
# Refused, not only failed: a registry that is away takes nobody either
denied() { grep -qiE 'unauthorized|denied|insufficient_scope|authorization failed' "$work/out" || fail "$1 fails, but is not refused: $(out)"; }
# image <repository:tag> [file] [bytes]: a new small image of one layer, unlike any other. file: one more in it, with a
# secret's name; bytes: that much more in it, which no packing makes smaller
image() {
  local d="$work/layer"
  rm -rf "$d"; mkdir "$d"; hex 32 > "$d/hello"
  [ -z "${2:-}" ] || echo 'COLOUR=blue' > "$d/$2"
  [ -z "${3:-}" ] || head -c "$3" /dev/urandom > "$d/large"
  tar -C "$d" -cf - . | docker import - "$REG/$1" >/dev/null || fail "docker import of $1"
  images+=("$REG/$1")
}
# push <client> <repository:tag> <who>: $digest is the version it made
push() {
  as "$1" push "$REG/$2" || fail "$3 cannot push $2: $(out)"
  digest=$(sed -n 's/.*digest: \(sha256:[0-9a-f]\{64\}\).*/\1/p' "$work/out" | tail -1)
  [ -n "$digest" ] || fail "docker push of $2 names no digest: $(out)"
}
push_refused() { if as "$1" push "$REG/$2"; then fail "$3 pushes $2"; fi; denied "$3 pushing $2"; }
# Not from what this host has already
forget() { docker rmi -f "$REG/$1" >/dev/null 2>&1 || true; ! docker image inspect "$REG/$1" >/dev/null 2>&1 || fail "$1 is still on this host"; }
# pull <client> <repository:tag> <digest> <who>: it comes, and is that version
pull() {
  forget "$2"
  as "$1" pull "$REG/$2" || fail "$4 cannot pull $2: $(out)"
  docker image inspect --format '{{json .RepoDigests}}' "$REG/$2" | grep -qF "$3" || fail "$4 pulled another $2 than was pushed: $(docker image inspect --format '{{json .RepoDigests}}' "$REG/$2")"
}
pull_refused() { forget "$2"; if as "$1" pull "$REG/$2"; then fail "$3 pulls $2"; fi; denied "$3 pulling $2"; }
# asked <user> <password>: the status of the registry's sign-in, without Docker
asked() { curl -s -m 30 -o "$work/body" -w '%{http_code}' -G -u "$1:$2" --data-urlencode "service=registry.$HOST_DOMAIN" --data-urlencode "scope=repository:$1/app:pull,push" "$P9M_API/v2/auth" || true; }
# state <raw name> <repository> <digest>: what the scan says
state() {
  local code
  code=$(with "$P9M_TOKEN" GET "/sandboxes/p9m-$1/registry")
  [ "$code" = 200 ] || { echo "($code)"; return; }
  jq -r --arg r "$2" --arg d "$3" '[.repos[] | select(.repo == $r) | .versions[] | select(.digest == $d) | .state][0] // "not known"' "$work/body"
}
wait_state() { # wait_state <raw name> <repository> <digest> <state>
  local is=''
  for _ in $(seq 1 60); do is=$(state "$1" "$2" "$3"); [ "$is" = "$4" ] && return 0; sleep 1; done
  fail "the scan of $2 says '$is' instead of '$4': $(said)"
}

echo ""
echo "=== The registry ==="

# settings <REGISTRY_PUBLIC_PULL> <SANDBOX_REGISTRY>
settings() {
  { grep -vE '^(REGISTRY_PUBLIC_PULL|SANDBOX_REGISTRY)=' "$work/env" || true; echo "REGISTRY_PUBLIC_PULL=$1"; echo "SANDBOX_REGISTRY=$2"; } > .env
  docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "docker compose up -d with REGISTRY_PUBLIC_PULL=$1 and SANDBOX_REGISTRY=$2"; }
  api_up || fail "the API does not answer with REGISTRY_PUBLIC_PULL=$1 and SANDBOX_REGISTRY=$2"
}
settings false 10g

make() { # make <whose> <owner>: its answer, with the registry password, is in $work/<whose>.made; its name in $work/names
  curl -s -m 600 -o "$work/$1.made" -w '%{http_code}' -X POST -H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json' \
    -d "{\"template\":\"empty\",\"owner\":\"$2\",\"idle_timeout\":\"2h\"}" "$P9M_API/sandboxes" > "$work/$1.code" || true
  case "$(cat "$work/$1.code")" in
    201) name_of "$(cat "$work/$1.made")" >> "$work/names" || unnamed "the $1 sandbox";;
    4*) ;;
    *) unnamed "the $1 sandbox ($(cat "$work/$1.code"))";;
  esac
}
# raw_of <whose>: the name of the sandbox in $work/<whose>.made, without the prefix
raw_of() { local n; n=$(name_of "$(cat "$work/$1.made")") && echo "${n#p9m-}"; }
make one admin & make other "registry-$id@example.com" & wait
# Only a refusal is shown: the answer holds keys
for n in one other; do [ "$(cat "$work/$n.code")" = 201 ] || fail "POST /sandboxes ($n): $(cat "$work/$n.code") $(head -c 300 "$work/$n.made")"; done
ONE=$(raw_of one) && OTHER=$(raw_of other) || fail "a create gives no name"
password=$(jq -r .registry_password "$work/one.made"); other_password=$(jq -r .registry_password "$work/other.made")
[ "${#password}" -ge 20 ] && [ "${#other_password}" -ge 20 ] || fail "a create gives no registry password"
[ "$(jq -r .registry_username "$work/one.made")" = "$ONE" ] || fail "the registry's user name is not $ONE but $(jq -r .registry_username "$work/one.made")"
code=$(with "$P9M_TOKEN" POST /tokens -d "{\"name\":\"registry-$id\",\"expires_in\":\"30d\",\"sandbox\":\"p9m-$ONE\"}"); [ "$code" = 201 ] || fail "POST /tokens: $code $(said)"
scoped=$(jq -r .token "$work/body")
pass "two sandboxes, $ONE the admin's and $OTHER another user's"

# ── Signing in ───────────────────────────────────────────────────────────────
signin password "$ONE" "$password" || fail "docker login with the sandbox's registry password: $(out)"
signin token p9m "$scoped" || fail "docker login with an access token: $(out)"
signin other "$OTHER" "$other_password" || fail "docker login with the other sandbox's registry password: $(out)"
pass "docker login takes a sandbox's registry password and an access token"
# As the other sandbox: the wrong ones of $ONE are counted further down
if signin wrong "$OTHER" "$(hex 16)"; then fail "docker login takes a wrong password"; fi
denied "docker login with a wrong password"
if signin wrong "$OTHER" "$password"; then fail "docker login takes another sandbox's password"; fi
denied "docker login with another sandbox's password"
if signin wrong p9m "p9m_$(hex 20)"; then fail "docker login takes a made-up token"; fi
denied "docker login with a made-up token"
pass "a wrong password, another sandbox's and a made-up token are refused"

# ── Push and pull ────────────────────────────────────────────────────────────
image "$ONE/app:1"; push password "$ONE/app:1" "the password"; first=$digest
image "$ONE/app:2"; push token "$ONE/app:2" "the token"; second=$digest
image "$OTHER/app:1"; push other "$OTHER/app:1" "the other user"; others=$digest
[ "$first" != "$second" ] || fail "two images are one version"
pull token "$ONE/app:1" "$first" "the token"
pull password "$ONE/app:2" "$second" "the password"
pass "the password and the token push, and each pulls what the other pushed"

pull_refused other "$ONE/app:1" "another user"
pull_refused token "$OTHER/app:1" "a token for one sandbox"
image "$ONE/app:evil"; push_refused other "$ONE/app:evil" "another user"
image "$OTHER/app:evil"; push_refused token "$OTHER/app:evil" "a token for one sandbox"
push_refused password "$OTHER/app:evil" "another sandbox's password"
pull_refused nobody "$ONE/app:1" "who has no login"
push_refused nobody "$ONE/app:evil" "who has no login"
pull other "$OTHER/app:1" "$others" "its own user"
pass "another user's private image is refused for pull and push, and without a login too"

# ── The secret scan: Purgatorium pulls by itself ─────────────────────────────
wait_state "$ONE" "$ONE/app" "$first" clean
wait_state "$ONE" "$ONE/app" "$second" clean
image "$ONE/secret:1" .env; push token "$ONE/secret:1" "the token"; flagged=$digest
wait_state "$ONE" "$ONE/secret" "$flagged" flagged
pass "the scan still reads what is pushed: two images clean, one with a .env flagged"
# Only now: a refused push that had got in would have been scanned by now, too
with "$P9M_TOKEN" GET "/sandboxes/p9m-$ONE/registry" >/dev/null
[ "$(jq '[.repos[].versions[]] | length' "$work/body")" = 3 ] || fail "$ONE has other images than the three pushed: $(jq -c '[.repos[] | {repo, tags: [.versions[].tags]}]' "$work/body")"
with "$P9M_TOKEN" GET "/sandboxes/p9m-$OTHER/registry" >/dev/null
[ "$(jq '[.repos[].versions[]] | length' "$work/body")" = 1 ] || fail "$OTHER has other images than the one pushed: $(jq -c '[.repos[] | {repo, tags: [.versions[].tags]}]' "$work/body")"
pass "nothing of the refused pushes is in the registry"

# ── Many wrong passwords ─────────────────────────────────────────────────────
wrong=0
for _ in $(seq 1 25); do
  code=$(asked "$ONE" "$(hex 8)")
  [ "$code" = 429 ] && break
  [ "$code" = 401 ] || fail "a wrong password is answered with $code: $(said)"
  wrong=$((wrong + 1))
done
[ "$code" = 429 ] || fail "$wrong wrong passwords, and the next is still tried"
[ "$wrong" -ge 10 ] || fail "after $wrong wrong passwords no other is tried: too soon"
signin password "$ONE" "$password" || fail "docker login with the right password after $wrong wrong ones: $(out)"
image "$ONE/app:3"; push password "$ONE/app:3" "the right password after $wrong wrong ones"; third=$digest
pull token "$ONE/app:3" "$third" "the token after $wrong wrong passwords"
signin other "$OTHER" "$other_password" || fail "docker login of another sandbox after $wrong wrong passwords for $ONE: $(out)"
pass "after $wrong wrong passwords the next is a 429; the right one and a token still push and pull, another sandbox is not touched"

# ── p9m-executor restarted ───────────────────────────────────────────────────
steady() { docker inspect --format '{{.Id}} {{.State.StartedAt}}' "$(docker compose ps -q registry)"; }
before=$(steady)
docker compose restart p9m-executor >/dev/null 2>&1 || fail "docker compose restart p9m-executor"
docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "p9m-executor is not healthy after its restart"; }
api_up || fail "the API does not answer after p9m-executor's restart"
[ "$(steady)" = "$before" ] || fail "the registry was restarted too: this shows nothing about the kept key pair"
signin password "$ONE" "$password" || fail "docker login with the password after p9m-executor's restart: $(out)"
signin token p9m "$scoped" || fail "docker login with the token after p9m-executor's restart: $(out)"
pull password "$ONE/app:1" "$first" "the password after p9m-executor's restart"
image "$ONE/app:4"; push token "$ONE/app:4" "the token after p9m-executor's restart"; fourth=$digest
pull_refused other "$ONE/app:4" "another user after p9m-executor's restart"
pass "after a restart of p9m-executor login, push and pull work with the same registry"

# ── Deleting ─────────────────────────────────────────────────────────────────
blob() { docker compose exec -T registry test -e "/var/lib/registry/docker/registry/v2/blobs/sha256/${1:7:2}/${1#sha256:}"; }
code=$(with "$scoped" DELETE "/sandboxes/p9m-$OTHER/registry/app/$others"); [ "$code" = 404 ] || fail "a token for $ONE deleting $OTHER's image: $code $(said)"
code=$(with "$scoped" DELETE "/sandboxes/p9m-$ONE/registry/app/$second"); [ "$code" = 200 ] || fail "deleting a version through the API: $code $(said)"
[ "$(jq -r .deleted "$work/body")" = "$second" ] || fail "the API deleted something else: $(said)"
# gone <reference>
gone() { forget "$1"; if as token pull "$REG/$1"; then fail "$1 can still be pulled"; fi; grep -qiE 'not found|manifest unknown|unknown blob|blob unknown' "$work/out" || fail "pulling the deleted $1 fails for another reason: $(out)"; }
# manifest <digest>: the registry's status for that version of $ONE/app
manifest() {
  local t
  t=$(curl -s -m 30 -G -u "p9m:$scoped" --data-urlencode "service=registry.$HOST_DOMAIN" --data-urlencode "scope=repository:$ONE/app:pull" "$P9M_API/v2/auth" | jq -r .token)
  curl -sk -m 30 -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $t" -H 'Accept: application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json' "https://$REG/v2/$ONE/app/manifests/$1" || true
}
gone "$ONE/app:2"
# By its digest the registry itself is asked, not by a docker pull: this host's Docker keeps the manifests it has seen, and
# with one it needs only the layers, which the registry has until the garbage collection
[ "$(manifest "$first")" = 200 ] || fail "the registry does not give the version that stays: $(manifest "$first")"
code=$(manifest "$second"); [ "$code" = 404 ] || fail "the registry still gives the deleted version by its digest: $code"
[ "$(state "$ONE" "$ONE/app" "$second")" = "not known" ] || fail "the deleted version is still in the list: $(said)"
pull token "$ONE/app:1" "$first" "the token, of another version of the same image"
pull other "$OTHER/app:1" "$others" "the other user, after somebody else's try to delete it"
pass "a version deleted through the API is gone, by its tag and by its digest; the others stay"

# Its weekly work, now. Its events not: the running p9m-executor writes that log
collect() {
  docker compose exec -T -e AUDIT_LOG=off -e "REGISTRY_GC_FILE=/tmp/registry-gc-$(hex 4).json" p9m-executor node_modules/.bin/tsx -e "
    Promise.all([import('./services/registryGc'), import('./services/dockerClient')]).then(async ([gc, docker]) => { await gc.checkRegistryGc(docker.dockerode()); process.exit(0) })" > "$work/out" 2>&1 \
    || fail "the garbage collection: $(out)"
  grep -q 'garbage collection started' "$work/out" || fail "the garbage collection did not start: $(out)"
}
blob "$second" || fail "the deleted version's file is not there before the garbage collection: this shows nothing"
collect
for _ in $(seq 1 60); do blob "$second" || break; sleep 1; done
if blob "$second"; then fail "the garbage collection left the deleted version"; fi
for d in "$first" "$third" "$fourth" "$flagged" "$others"; do blob "$d" || fail "the garbage collection took $d, which was not deleted"; done
pull password "$ONE/app:3" "$third" "the password after the garbage collection"
# Now not even for who has the manifest
gone "$ONE/app@$second"
pass "the garbage collection takes the deleted version, also for a Docker that knew it, and leaves the others"

# ── Another's layers ─────────────────────────────────────────────────────────
# bearer <user:password> <scope>...: the registry's token for them, without Docker
bearer() {
  local s scopes=()
  for s in "${@:2}"; do scopes+=(--data-urlencode "scope=$s"); done
  curl -s -m 30 -G -u "$1" --data-urlencode "service=registry.$HOST_DOMAIN" "${scopes[@]}" "$P9M_API/v2/auth" | jq -r .token
}
# mount <token> <digest> <to repository> <from repository>: the status. 201: it is there without an upload
mount() { curl -sk -m 30 -o /dev/null -w '%{http_code}' -X POST -H "Authorization: Bearer $1" "https://$REG/v2/$3/blobs/uploads/?mount=$2&from=$4" || true; }
# layer <token> <repository> <manifest's digest>
layer() { curl -sk -m 30 -H "Authorization: Bearer $1" -H 'Accept: application/vnd.docker.distribution.manifest.v2+json, application/vnd.oci.image.manifest.v1+json' "https://$REG/v2/$2/manifests/$3" | jq -r '.layers[0].digest'; }
theirs=$(layer "$(bearer "$OTHER:$other_password" "repository:$OTHER/app:pull")" "$OTHER/app" "$others")
mine=$(bearer "$ONE:$password" "repository:$ONE/mounted:pull,push" "repository:$ONE/app:pull" "repository:$OTHER/app:pull")
ours=$(layer "$mine" "$ONE/app" "$first")
[[ "$theirs" == sha256:* && "$ours" == sha256:* ]] || fail "no layer to mount: '$theirs', '$ours'"
code=$(mount "$mine" "$ours" "$ONE/mounted" "$ONE/app"); [ "$code" = 201 ] || fail "mounting a layer of one's own image: $code (this shows nothing about another's)"
code=$(mount "$mine" "$theirs" "$ONE/mounted" "$OTHER/app"); [ "$code" = 401 ] || fail "mounting a layer of another user's image: $code instead of 401"
code=$(curl -sk -m 30 -I -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $mine" "https://$REG/v2/$ONE/mounted/blobs/$theirs" || true)
[ "$code" = 404 ] || fail "another user's layer is in one's own repository: $code"
pass "a layer is mounted from one's own image, not from another user's"

# ── A removed sandbox's name ─────────────────────────────────────────────────
# stored <owner> <jq condition> <when>: what the summary says that they take. Counted once a minute, and a sandbox's disk
# within two minutes of its start; right after a start of p9m-executor it is null, for nobody known yet
stored() {
  local s=''
  for _ in $(seq 1 60); do
    with "$P9M_TOKEN" GET /sandboxes/summary >/dev/null
    s=$(jq -c --arg o "$1" 'if (.by_owner | length > 0 and all(.storage != null)) then [.by_owner[] | select(.owner == $o) | .storage][0] // {} else empty end' "$work/body" 2>/dev/null || true)
    [ -n "$s" ] && jq -e "$2" >/dev/null 2>&1 <<< "$s" && { info "$1 $3: $s"; return 0; }
    sleep 3
  done
  fail "$3 the summary says that $1 takes '$s', not $2"
}
stored "registry-$id@example.com" '.sandboxes > 0 and .images > 0 and .removed_images == 0 and .archives == 0 and .used == .sandboxes + .images and .limit == 107374182400' "with a sandbox and an image"
remove_other() { code=$(with "$P9M_TOKEN" DELETE "/sandboxes/p9m-$OTHER"); [ "$code" = 200 ] || [ "$code" = 204 ] || fail "DELETE /sandboxes/p9m-$OTHER: $code $(said)"; }
remove_other
# No create takes a name: not another user's under a removed one, not the admin's, not the old owner's
no_name_for() {
  local code
  code=$(with "$P9M_TOKEN" POST /sandboxes -d "{\"name\":\"$OTHER\",\"template\":\"empty\",\"owner\":\"$1\"}")
  [ "$code" != 201 ] || { echo "p9m-$OTHER" >> "$work/names"; fail "a sandbox is made for $1 under the name $OTHER"; }   # keys: not printed
  [ "$code" = 400 ] && jq -r .error "$work/body" | grep -q 'name is not taken' || fail "a create with a name, for $1: $code $(said)"
  code=$(with "$P9M_TOKEN" GET "/sandboxes/p9m-$OTHER"); [ "$code" = 404 ] || fail "after the refused create for $1 there is p9m-$OTHER: $code"
}
for who in "registry2-$id@example.com" admin "registry-$id@example.com"; do no_name_for "$who"; done
pass "a create with a removed sandbox's name is refused (400) for another user, the admin and its owner, and nothing is made"

# The registry's folder of a name: its manifests, tags and links to layers
images_of() { docker compose exec -T registry test -e "/var/lib/registry/docker/registry/v2/repositories/$1"; }
images_of "$OTHER" || fail "the removed sandbox's images are not in the registry's storage: this shows nothing about freeing the name"
code=$(with "$P9M_TOKEN" DELETE "/names/$OTHER"); [ "$code" = 409 ] || fail "freeing a name right after the removal: $code $(said)"
code=$(with "$scoped" DELETE "/names/$OTHER"); [ "$code" = 403 ] || fail "freeing a name with a token for one sandbox: $code $(said)"
# As if it had been removed long ago
docker compose exec -T p9m-executor node -e "
  const fs = require('fs'), f = '/app/data/executor/name-owners.json', long = '2020-01-01T00:00:00.000Z', v = JSON.parse(fs.readFileSync(f))
  v.built = long; v.names['$OTHER'].removedAt = long; fs.writeFileSync(f, JSON.stringify(v))" || fail "the names' file"
docker compose restart p9m-executor >/dev/null 2>&1 || fail "docker compose restart p9m-executor"
docker compose up -d --wait > "$work/up" 2>&1 || { cat "$work/up"; fail "p9m-executor is not healthy after its restart"; }
api_up || fail "the API does not answer after p9m-executor's restart"
code=$(with "$P9M_TOKEN" GET /names); [ "$code" = 200 ] && [ "$(jq -c --arg n "$OTHER" '[.names[] | select(.name == $n) | [.owner, .images]]' "$work/body")" = "[[\"registry-$id@example.com\",true]]" ] || fail "GET /names: $code $(said)"
# By themselves the images go 30 days from now: REGISTRY_KEEP_DELETED, which nobody set here
jq -e --arg n "$OTHER" '.names[] | select(.name == $n) | (.images_until | sub("\\.[0-9]+Z$"; "Z") | fromdate) - now | . > 29 * 86400 and . < 30.1 * 86400' "$work/body" >/dev/null || fail "the day the images go by themselves: $(said)"
stored "registry-$id@example.com" '.sandboxes == 0 and .images == 0 and .removed_images > 0 and .removed_images_until != null and .archives > 0 and .used == .removed_images + .archives' "after the sandbox was deleted"
code=$(with "$P9M_TOKEN" DELETE "/names/$OTHER"); [ "$code" = 200 ] || fail "freeing the name: $code $(said)"
code=$(with "$P9M_TOKEN" GET /names); [ "$code" = 200 ] && [ "$(jq --arg n "$OTHER" '[.names[] | select(.name == $n)] | length' "$work/body")" = 0 ] || fail "GET /names still lists the freed name: $code $(said)"
# Asked so that a docker compose exec that fails does not pass
docker compose exec -T registry test ! -e "/var/lib/registry/docker/registry/v2/repositories/$OTHER" || fail "the freed name's images are still in the registry's storage"
no_name_for "registry2-$id@example.com"
with "$P9M_TOKEN" GET /archives >/dev/null
archive=$(jq -r --arg n "p9m-$OTHER" '[.archives[] | select(.name == $n)] | if length == 1 then .[0].id else empty end' "$work/body")
[ -n "$archive" ] || fail "p9m-$OTHER has no archive, or more than one: $(said)"
code=$(with "$P9M_TOKEN" DELETE "/archives/$archive" -d "{\"name\":\"$OTHER\"}"); [ "$code" = 200 ] || fail "deleting the archive $archive for good: $code $(said)"
stored "registry-$id@example.com" '(.used // 0) == 0' "with the images and the archive gone too"
pass "the summary counts an owner's sandbox and images, then its archive and the images left, and nothing after they are gone"
# Another user's sandbox again, for what follows: it has a name of its own, and none of the removed one's images
make second "registry2-$id@example.com"
[ "$(cat "$work/second.code")" = 201 ] || fail "another sandbox after the name was freed: $(cat "$work/second.code") $(jq -r .error "$work/second.made")"
SECOND=$(raw_of second) || fail "a create gives no name"
[ "$SECOND" != "$OTHER" ] && [ "$SECOND" != "$ONE" ] || fail "the new sandbox has a name that was had before: $SECOND"
signin other "$SECOND" "$(jq -r .registry_password "$work/second.made")" || fail "docker login with the new user's password: $(out)"
with "$P9M_TOKEN" GET "/sandboxes/p9m-$SECOND/registry" >/dev/null
[ "$(jq '.repos | length' "$work/body")" = 0 ] || fail "a new sandbox has images already: $(said)"
image "$SECOND/app:1"; push other "$SECOND/app:1" "the new user"
pull token "$ONE/app:1" "$first" "the token, after another name was freed"
pass "the admin frees the name once no push can come: its images are gone, and it is listed no more"

# ── As much as a sandbox may have ────────────────────────────────────────────
settings false 2m
# usage [what]: what the API says of $SECOND's, or one of it
usage() { local code; code=$(with "$P9M_TOKEN" GET "/sandboxes/p9m-$SECOND/registry"); [ "$code" = 200 ] || { echo "($code)"; return; }; jq -c ".usage${1:-}" "$work/body"; }
# is <used is over the limit: true|false> <full> <when>
is() { local u; u=$(usage); jq -e "((.used >= .limit) == $1) and .limit == 2097152 and .full == $2" >/dev/null 2>&1 <<< "$u" || fail "$3 the use of $SECOND is $u"; }
# too_full <client> <repository:tag> <when>: Docker names the status, or what Purgatorium says
too_full() { if as "$1" push "$REG/$2"; then fail "$3 $2 is still pushed"; fi; grep -qE '413|SANDBOX_REGISTRY|weekly cleaning' "$work/out" || fail "$3 the push of $2 fails for another reason: $(out)"; }
drop() { local code; code=$(with "$P9M_TOKEN" DELETE "/sandboxes/p9m-$SECOND/registry/$1"); [ "$code" = 200 ] || fail "deleting $1 of $SECOND: $code $(said)"; }
is false null "with one small image"
image "$SECOND/large:1" '' 3000000; push other "$SECOND/large:1" "the new user"; large=$digest
is true '"images"' "with an image of 3 MB"
image "$SECOND/app:2"; too_full other "$SECOND/app:2" "over the limit"
info "Docker says: $(out)"
pull other "$SECOND/large:1" "$large" "the user of a sandbox that is over its limit"
image "$ONE/beside:1"; push token "$ONE/beside:1" "the token of another sandbox"
drop "large/$large"
is false null "after the large image was deleted"
push other "$SECOND/app:2" "the user, right after deleting the large image,"
image "$SECOND/large:2" '' 3000000; push other "$SECOND/large:2" "the new user"; drop "large/$digest"
is false '"loose"' "with two large images deleted"
image "$SECOND/app:3"; too_full other "$SECOND/app:3" "with too much deleted"
info "Docker says: $(out)"
collect
for _ in $(seq 1 60); do [ "$(usage .full)" = null ] && break; sleep 1; done
is false null "after the garbage collection"
push other "$SECOND/app:3" "the user, after the garbage collection,"
pass "over its limit a sandbox pushes nothing more and still pulls; deleting, and then the garbage collection, make room"

# ── Images for everybody ─────────────────────────────────────────────────────
for d in "$third" "$fourth"; do wait_state "$ONE" "$ONE/app" "$d" clean; done
settings true 10g
pull nobody "$ONE/app:1" "$first" "who has no login, with REGISTRY_PUBLIC_PULL=true"
pull other "$ONE/app:3" "$third" "another user, with REGISTRY_PUBLIC_PULL=true"
pull_refused nobody "$ONE/secret:1" "who has no login, of a flagged image,"
push_refused nobody "$ONE/app:evil" "who has no login"
push_refused other "$ONE/app:evil" "another user"
pass "a public image is pulled without a login; a flagged one is not, and nobody else pushes"

echo ""
echo -e "${GREEN}The registry: passed${RESET}"
