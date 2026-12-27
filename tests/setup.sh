#!/usr/bin/env bash
# Test for setup.sh: works in the current directory, from a checkout or piped from a release, and again.
# Usage: bash tests/setup.sh
set -euo pipefail
cd "$(dirname "$0")/.."
RED='\033[0;31m'; GREEN='\033[0;32m'; RESET='\033[0m'
pass() { echo -e "${GREEN}PASS${RESET}: $*"; }
fail() { echo -e "${RED}FAIL${RESET}: $*"; exit 1; }
repo=$PWD
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

# A stand-in docker for every case, so none depends on the host: FAKE_OS is what `docker info` says it runs on
# (default a Linux server; "-": Docker does not answer)
mkdir "$tmp/docker" && cat > "$tmp/docker/docker" <<'DOCKER'
#!/usr/bin/env bash
case "$*" in
  "compose version") ;;
  "info --format {{.OperatingSystem}}") [ "${FAKE_OS:-}" != - ] || { echo "permission denied while trying to connect to the Docker daemon socket" >&2; exit 1; }; echo "${FAKE_OS:-Ubuntu 24.04}" ;;
  "info --format {{.DockerRootDir}}") [ "${FAKE_OS:-}" != - ] || exit 1; echo /var/lib/docker ;;
  *) exit 1 ;;
esac
DOCKER
chmod +x "$tmp/docker/docker"
export PATH="$tmp/docker:$PATH"

# From a checkout: the script's own .env.example, into the current directory
repo_env=$(md5sum "$repo/.env" 2>/dev/null || true)
mkdir "$tmp/a" && cd "$tmp/a"
bash "$repo/setup.sh" >/dev/null
[ "$(md5sum "$repo/.env" 2>/dev/null || true)" = "$repo_env" ] || fail "touched the checkout's .env"
[ -f .env ] && pass "checkout: .env in the current directory" || fail "no .env"
for d in data opt/sandboxes opt/archive certs dynamic; do [ -d "$d" ] || fail "no $d/"; done; pass "directories created"
token=$(sed -n 's/^ADMIN_TOKEN=//p' .env)
[ ${#token} -eq 64 ] && pass "random ADMIN_TOKEN" || fail "ADMIN_TOKEN=$token"
echo HOST_DOMAIN=dev.example.com >> .env   # a value of the user's own
before=$(md5sum .env)
bash "$repo/setup.sh" >/dev/null
[ "$(md5sum .env)" = "$before" ] && pass "second run changes nothing" || fail "second run changed .env"

# What the web service runs as is left to docker-compose.yml's default, which a later release changes
if grep -q '^WEB_USER=' .env; then fail "setup pins WEB_USER in .env"; fi
pass "setup leaves WEB_USER out"
# Piped from a release: no script directory; env.example from the release (a file:// stand-in here)
mkdir -p "$tmp/rel/v9.9.9" && cp "$repo/.env.example" "$tmp/rel/v9.9.9/env.example"
# curl on Windows (Git Bash) needs a Windows path in a file:// URL
rel="file://$tmp/rel"; command -v cygpath >/dev/null && rel="file:///$(cygpath -m "$tmp/rel")"
mkdir "$tmp/b" && cd "$tmp/b"
sed 's/^P9M_RELEASE=.*/P9M_RELEASE=v9.9.9/' "$repo/setup.sh" | P9M_RELEASE_BASE="$rel" bash >/dev/null
[ -f .env ] && grep -q '^SESSION_SECRET=' .env && pass "piped: .env from the release's env.example" || fail "piped setup"

# Downloaded with its env.example beside it (checked by the user, docs/verify.md): that one is used, nothing is fetched
mkdir "$tmp/v" && cd "$tmp/v"
sed 's/^P9M_RELEASE=.*/P9M_RELEASE=v0.0.0/' "$repo/setup.sh" > setup.sh
{ cat "$repo/.env.example"; echo CHECKED=yes; } > env.example
P9M_RELEASE_BASE="$rel" bash setup.sh >/dev/null
grep -qx CHECKED=yes .env && pass "downloaded: the env.example beside it" || fail "the env.example beside setup.sh was not used"
# Piped, one that happens to lie there is not
mkdir "$tmp/w" && cd "$tmp/w" && echo CHECKED=old > env.example
sed 's/^P9M_RELEASE=.*/P9M_RELEASE=v9.9.9/' "$repo/setup.sh" | P9M_RELEASE_BASE="$rel" bash >/dev/null
if grep -q CHECKED .env; then fail "piped: took an env.example that lay there"; fi
pass "piped: not an env.example that lies there"

# A release whose env.example cannot be fetched: a clear failure, no half .env
mkdir "$tmp/c" && cd "$tmp/c"
if sed 's/^P9M_RELEASE=.*/P9M_RELEASE=v0.0.0/' "$repo/setup.sh" | P9M_RELEASE_BASE="$rel" bash >/dev/null 2>&1; then fail "missing env.example must fail"; fi
[ ! -f .env ] && pass "missing env.example: fails, no .env" || fail ".env left behind"

# The domain as an argument (as check-host.sh takes it): HOST_DOMAIN, and PUBLIC_URL while it is the example's
mkdir "$tmp/d" && cd "$tmp/d"
out=$(bash "$repo/setup.sh" dev.example.com)
grep -qx 'HOST_DOMAIN=dev.example.com' .env && pass "domain: HOST_DOMAIN set" || fail "HOST_DOMAIN: $(grep HOST_DOMAIN .env)"
grep -qx 'PUBLIC_URL=http://p9m.dev.example.com' .env && pass "domain: PUBLIC_URL from it (no certificate: http)" || fail "PUBLIC_URL: $(grep PUBLIC_URL .env)"
echo "$out" | grep -q 'HOST_DOMAIN is lvh.me' && fail "warned about lvh.me with a domain given" || pass "no lvh.me warning with a domain"
mkdir "$tmp/e" && cd "$tmp/e" && mkdir certs && touch certs/tls.crt certs/tls.key
bash "$repo/setup.sh" dev.example.com >/dev/null
grep -qx 'PUBLIC_URL=https://p9m.dev.example.com' .env && pass "domain + certificate: https" || fail "PUBLIC_URL: $(grep PUBLIC_URL .env)"
sed -i 's|^PUBLIC_URL=.*|PUBLIC_URL=https://purgatorium.example.org|' .env
bash "$repo/setup.sh" other.example.com >/dev/null
grep -qx 'PUBLIC_URL=https://purgatorium.example.org' .env && grep -qx 'HOST_DOMAIN=other.example.com' .env \
  && pass "a PUBLIC_URL of the user's own is kept" || fail "PUBLIC_URL: $(grep PUBLIC_URL .env)"
# UI_HOST in .env: PUBLIC_URL is made from it
mkdir "$tmp/h" && cd "$tmp/h" && bash "$repo/setup.sh" >/dev/null && echo 'UI_HOST=console.dev.example.com' >> .env
bash "$repo/setup.sh" dev.example.com >/dev/null
grep -qx 'PUBLIC_URL=http://console.dev.example.com' .env && pass "UI_HOST: PUBLIC_URL from it" || fail "PUBLIC_URL: $(grep PUBLIC_URL .env)"
# SANDBOX_MAX_TOTAL: the example's 200 becomes the suggestion for the host; one of your own stays
mkdir "$tmp/i" && cd "$tmp/i"
P9M_HOST_CPUS=8 P9M_HOST_MEMORY_MB=32768 P9M_HOST_DISK_GB=1000 bash "$repo/setup.sh" >/dev/null
grep -qx 'SANDBOX_MAX_TOTAL=8' .env && pass "8 CPUs, 32 GB: SANDBOX_MAX_TOTAL=8" || fail "$(grep SANDBOX_MAX_TOTAL .env)"
sed -i 's|^SANDBOX_MAX_TOTAL=.*|SANDBOX_MAX_TOTAL=50|' .env
P9M_HOST_CPUS=8 P9M_HOST_MEMORY_MB=32768 P9M_HOST_DISK_GB=1000 bash "$repo/setup.sh" >/dev/null
grep -qx 'SANDBOX_MAX_TOTAL=50' .env && pass "a SANDBOX_MAX_TOTAL of your own is kept" || fail "$(grep SANDBOX_MAX_TOTAL .env)"
mkdir "$tmp/j" && cd "$tmp/j"
P9M_HOST_CPUS=8 P9M_HOST_MEMORY_MB=32768 P9M_HOST_DISK_GB=100 bash "$repo/setup.sh" >/dev/null
grep -qx 'SANDBOX_MAX_TOTAL=5' .env && pass "100 GB of disk: 5 at 20 GB" || fail "$(grep SANDBOX_MAX_TOTAL .env)"
# Without a domain on a fresh directory: it says lvh.me only works on this machine
mkdir "$tmp/f" && cd "$tmp/f"
out=$(bash "$repo/setup.sh")
echo "$out" | grep -q 'HOST_DOMAIN is lvh.me' && pass "no domain: lvh.me warning" || fail "no lvh.me warning"

# HOST_ADDRESSES: the host's global IPv4 addresses, read from its interfaces (a stand-in ip here), Docker's own bridges
# left out; a public one only because an interface has it, nothing asked of an outside service
mkdir -p "$tmp/bin" && cat > "$tmp/bin/ip" <<'IP'
#!/usr/bin/env bash
[ "$*" = "-4 -o addr show scope global" ] || exit 1
cat <<'OUT'
2: eth0    inet 203.0.113.7/24 brd 203.0.113.255 scope global eth0\       valid_lft forever preferred_lft forever
3: wg0    inet 10.1.2.3/32 scope global wg0\       valid_lft forever preferred_lft forever
4: docker0    inet 172.17.0.1/16 brd 172.17.255.255 scope global docker0\       valid_lft forever preferred_lft forever
5: br-0a1b2c3d4e5f    inet 10.80.0.1/24 brd 10.80.0.255 scope global br-0a1b2c3d4e5f\       valid_lft forever preferred_lft forever
6: eth1    inet 203.0.113.7/24 brd 203.0.113.255 scope global secondary eth1\       valid_lft forever preferred_lft forever
OUT
IP
chmod +x "$tmp/bin/ip"
# Whatever could ask an outside service, noted if called
for c in curl wget dig nslookup host; do printf '#!/usr/bin/env bash\necho "%s $*" >> "%s"\nexit 1\n' "$c" "$tmp/asked" > "$tmp/bin/$c"; chmod +x "$tmp/bin/$c"; done
mkdir "$tmp/k" && cd "$tmp/k"
PATH="$tmp/bin:$PATH" bash "$repo/setup.sh" >/dev/null
grep -qx 'HOST_ADDRESSES=10.1.2.3,203.0.113.7' .env && pass "HOST_ADDRESSES from the interfaces, Docker's bridges left out, once each" || fail "$(grep HOST_ADDRESSES .env || echo 'no HOST_ADDRESSES')"
[ ! -e "$tmp/asked" ] && pass "no outside service asked for the address" || fail "it asked: $(cat "$tmp/asked")"
sed -i 's|^HOST_ADDRESSES=.*|HOST_ADDRESSES=198.51.100.0/24|' .env
PATH="$tmp/bin:$PATH" bash "$repo/setup.sh" >/dev/null
grep -qx 'HOST_ADDRESSES=198.51.100.0/24' .env && pass "a HOST_ADDRESSES of your own is kept" || fail "$(grep HOST_ADDRESSES .env)"
# No global address (or no ip): nothing written, check-host.sh says it is missing
printf '#!/usr/bin/env bash\nexit 0\n' > "$tmp/bin/ip"
mkdir "$tmp/l" && cd "$tmp/l"
PATH="$tmp/bin:$PATH" bash "$repo/setup.sh" >/dev/null
! grep -q '^HOST_ADDRESSES=.' .env && pass "no address found: HOST_ADDRESSES left empty" || fail "$(grep HOST_ADDRESSES .env)"

# .env holds the secrets: only its owner may read it (Linux; Git Bash on Windows has no Unix permissions)
if [ "$(uname -s)" = Linux ]; then
  mkdir "$tmp/g" && cd "$tmp/g" && bash "$repo/setup.sh" >/dev/null
  [ "$(stat -c %a .env)" = 600 ] && pass ".env readable by its owner only" || fail ".env mode $(stat -c %a .env)"
  chmod 644 .env && bash "$repo/setup.sh" >/dev/null
  [ "$(stat -c %a .env)" = 600 ] && pass "an existing .env is made private too" || fail ".env mode $(stat -c %a .env)"
fi

# Docker Desktop, a new .env: gVisor from the start, through the second compose file
export FAKE_OS='Docker Desktop'
desktop_lines() { grep -E '^COMPOSE_(FILE|PATH_SEPARATOR)=' .env || true; }
with_gvisor=$'COMPOSE_PATH_SEPARATOR=:\nCOMPOSE_FILE=docker-compose.yml:docker-compose.desktop.yml'
# none <what>: nothing of it in .env, no file, nothing said
none() { [ -z "$(desktop_lines)" ] && [ ! -e docker-compose.desktop.yml ] && ! grep -q p9m-gvisor <<<"$out" && pass "$1" || fail "$1: $(desktop_lines) $(ls) $out"; }

mkdir "$tmp/m" && cd "$tmp/m"
out=$(bash "$repo/setup.sh")
[ "$(desktop_lines)" = "$with_gvisor" ] && pass "Docker Desktop: COMPOSE_FILE with the second file" || fail "$(desktop_lines)"
cmp -s docker-compose.desktop.yml "$repo/docker-compose.desktop.yml" && pass "Docker Desktop: the file is there" || fail "no docker-compose.desktop.yml"
for said in p9m-gvisor "root in Docker Desktop's VM" "folders shared into it" --no-gvisor; do
  grep -qF -- "$said" <<<"$out" || fail "Docker Desktop: the output does not say '$said': $out"
done
pass "Docker Desktop: what p9m-gvisor may do, and how to leave it out"
before=$(md5sum .env)
out=$(bash "$repo/setup.sh")
[ "$(md5sum .env)" = "$before" ] && ! grep -q p9m-gvisor <<<"$out" && pass "Docker Desktop: the second run changes nothing and says nothing of it" || fail "second run: $out"

for args in "--no-gvisor dev.example.com" "dev.example.com --no-gvisor"; do
  mkdir "$tmp/n-${args%% *}" && cd "$tmp/n-${args%% *}"
  out=$(bash "$repo/setup.sh" $args)
  grep -qx HOST_DOMAIN=dev.example.com .env || fail "$args: $(grep HOST_DOMAIN .env)"
  none "$args: no gVisor"
done
mkdir "$tmp/o" && cd "$tmp/o"
out=$(FAKE_OS='Ubuntu 24.04' bash "$repo/setup.sh")
none "a Linux server: none of it"

# An .env that was there before, with a COMPOSE_FILE of the user's own or none: left as it is
for own in "" COMPOSE_FILE=docker-compose.yml:mine.yml; do
  mkdir "$tmp/p$own" && cd "$tmp/p$own" && cp "$repo/.env.example" .env && echo "$own" >> .env
  out=$(bash "$repo/setup.sh")
  [ "$(desktop_lines)" = "$own" ] && [ ! -e docker-compose.desktop.yml ] && ! grep -q p9m-gvisor <<<"$out" \
    && pass "an .env that was there before${own:+, with its own COMPOSE_FILE}: none of it" || fail "$(desktop_lines) $out"
done

# docker compose reads an override file by itself only without COMPOSE_FILE: the one it reads here stays in use, the
# first there is of these (compose-go, DefaultOverrideFileNames), and only that
names=(compose.override.yml compose.override.yaml docker-compose.override.yml docker-compose.override.yaml)
for i in 0 1 2 3; do
  mkdir "$tmp/q$i" && cd "$tmp/q$i"
  for f in "${names[@]:i}"; do echo 'services: {}' > "$f"; done
  bash "$repo/setup.sh" >/dev/null
  grep -qx "COMPOSE_FILE=docker-compose.yml:docker-compose.desktop.yml:${names[i]}" .env \
    && pass "${names[i]} stays in use, those after it not" || fail "$(desktop_lines)"
done

# One made later is not read by itself any more: said, on the screen and in .env
mkdir "$tmp/q" && cd "$tmp/q"
out=$(bash "$repo/setup.sh")
grep -qF 'add its name to COMPOSE_FILE' <<<"$out" && grep -q '^#.*add its name to COMPOSE_FILE' .env \
  && pass "an override file made later: said how it takes effect" || fail "$out"

# A run stopped after .env is there has said what p9m-gvisor may do: the next run says nothing of it
mkdir "$tmp/q-stopped" && cd "$tmp/q-stopped" && touch data
if out=$(bash "$repo/setup.sh" 2>&1); then fail "the stand-in failure did not stop setup.sh"; fi
[ -f .env ] && grep -qF "root in Docker Desktop's VM" <<<"$out" && pass "stopped after .env: it was said" || fail "$out"

# Piped from a release: the file of that release
cp "$repo/docker-compose.desktop.yml" "$tmp/rel/v9.9.9/" && echo '# of v9.9.9' >> "$tmp/rel/v9.9.9/docker-compose.desktop.yml"
piped() { sed "s/^P9M_RELEASE=.*/P9M_RELEASE=$1/" "$repo/setup.sh" | P9M_RELEASE_BASE="$rel" bash; }
mkdir "$tmp/r" && cd "$tmp/r"
piped v9.9.9 >/dev/null
[ "$(desktop_lines)" = "$with_gvisor" ] && grep -q '^# of v9.9.9' docker-compose.desktop.yml && pass "piped: the release's docker-compose.desktop.yml" || fail "$(ls)"

# Downloaded with the files beside it (checked by the user): those are used, in their own folder and from another
mkdir "$tmp/s" && cd "$tmp/s"
sed 's/^P9M_RELEASE=.*/P9M_RELEASE=v0.0.0/' "$repo/setup.sh" > setup.sh
cp "$repo/.env.example" env.example
{ cat "$repo/docker-compose.desktop.yml"; echo '# checked'; } > docker-compose.desktop.yml
P9M_RELEASE_BASE="$rel" bash setup.sh >/dev/null
[ "$(desktop_lines)" = "$with_gvisor" ] && grep -qx '# checked' docker-compose.desktop.yml && pass "downloaded: the file beside it" || fail "$(desktop_lines)"
mkdir "$tmp/t" && cd "$tmp/t"
P9M_RELEASE_BASE="$rel" bash "$tmp/s/setup.sh" >/dev/null
grep -qx '# checked' docker-compose.desktop.yml && pass "downloaded, run from another folder: that file" || fail "$(ls)"

# Checked files beside it, but not the second compose file: it is downloaded, and said not to be checked
mkdir "$tmp/s2" && cd "$tmp/s2"
sed 's/^P9M_RELEASE=.*/P9M_RELEASE=v9.9.9/' "$repo/setup.sh" > setup.sh
cp "$repo/.env.example" env.example
out=$(P9M_RELEASE_BASE="$rel" bash setup.sh)
grep -q '^# of v9.9.9' docker-compose.desktop.yml && grep -qF 'docker-compose.desktop.yml was not beside setup.sh: downloaded, not checked' <<<"$out" \
  && pass "downloaded beside checked files: said not to be checked" || fail "$out"
mkdir "$tmp/s3" && cd "$tmp/s3"
out=$(piped v9.9.9)
! grep -q 'not checked' <<<"$out" && pass "piped: nothing was checked, so nothing said of it" || fail "$out"

# The file cannot be downloaded: a clear failure, and no .env that the next run would take for done
mkdir "$tmp/rel/v8.8.8" && cp "$repo/.env.example" "$tmp/rel/v8.8.8/env.example"
mkdir "$tmp/u" && cd "$tmp/u"
if out=$(piped v8.8.8 2>&1); then fail "a missing docker-compose.desktop.yml must fail"; fi
grep -qF 'could not download docker-compose.desktop.yml of v8.8.8' <<<"$out" && pass "missing file: says so" || fail "$out"
[ ! -e .env ] && [ ! -e docker-compose.desktop.yml ] && pass "missing file: no .env, so COMPOSE_FILE is not set" || fail "$(ls -a) $(desktop_lines)"
piped v9.9.9 >/dev/null
[ "$(desktop_lines)" = "$with_gvisor" ] && pass "and the next run sets it up" || fail "$(desktop_lines)"

# Docker does not answer: it may be a Docker Desktop that is just starting, so nothing is written on a guess
export FAKE_OS=-
mkdir "$tmp/x" && cd "$tmp/x"
if out=$(bash "$repo/setup.sh" 2>&1); then fail "no answer from Docker must fail for a new .env"; fi
grep -qF 'permission denied while trying to connect' <<<"$out" && grep -qF 'docker group' <<<"$out" \
  && pass "Docker does not answer: its own error, and the socket's access named" || fail "$out"
grep -qF 'Docker does not answer' <<<"$out" && grep -qF -- --no-gvisor <<<"$out" && [ ! -e .env ] && pass "Docker does not answer: says so, no .env" || fail "$out"
out=$(bash "$repo/setup.sh" --no-gvisor)
none "Docker does not answer, --no-gvisor: goes on"
bash "$repo/setup.sh" >/dev/null && pass "an .env that is there: Docker is not asked" || fail "second run without Docker's answer"
export FAKE_OS='Ubuntu 24.04'

mkdir "$tmp/y" && cd "$tmp/y"
if bash "$repo/setup.sh" --no-gvisr >/dev/null 2>&1; then fail "an unknown option was taken for the domain"; fi
[ ! -e .env ] && pass "an unknown option is refused" || fail ".env written"

# Other ports: PUBLIC_URL has the one of its scheme, and the registry's sign-in address none (a sandbox reaches 80 and 443)
mkdir "$tmp/z" && cd "$tmp/z" && bash "$repo/setup.sh" >/dev/null
sed -i -e 's|^HTTP_PORT=.*|HTTP_PORT="8080" # ours|' -e 's|^HTTPS_PORT=.*|HTTPS_PORT=8443|' .env
urls() { sed -n -e 's/^PUBLIC_URL=//p' -e 's/^REGISTRY_TOKEN_URL=//p' .env | sort | tr '\n' ' '; }
bash "$repo/setup.sh" dev.example.com >/dev/null
[ "$(urls)" = 'http://p9m.dev.example.com http://p9m.dev.example.com:8080 ' ] && pass "HTTP_PORT: in PUBLIC_URL, not in REGISTRY_TOKEN_URL" || fail "$(urls)"
touch certs/tls.crt certs/tls.key
bash "$repo/setup.sh" other.example.com >/dev/null
[ "$(urls)" = 'https://p9m.other.example.com https://p9m.other.example.com:8443 ' ] && pass "a new domain and a certificate: both follow, with HTTPS_PORT" || fail "$(urls)"
sed -i -e 's|^PUBLIC_URL=.*|PUBLIC_URL=https://purgatorium.example.org|' -e 's|^REGISTRY_TOKEN_URL=.*|REGISTRY_TOKEN_URL=https://sign-in.example.org|' .env
bash "$repo/setup.sh" dev.example.com >/dev/null
[ "$(urls)" = 'https://purgatorium.example.org https://sign-in.example.org ' ] && pass "addresses of the user's own are kept" || fail "$(urls)"
sed -i -e 's|^PUBLIC_URL=.*|PUBLIC_URL=|' -e 's|^REGISTRY_TOKEN_URL=.*|REGISTRY_TOKEN_URL=|' -e 's|^HTTP_PORT=.*|HTTP_PORT=80|' -e 's|^HTTPS_PORT=.*|HTTPS_PORT=443|' .env
bash "$repo/setup.sh" dev.example.com >/dev/null
[ "$(urls)" = ' https://p9m.dev.example.com ' ] && pass "80 and 443 written out: no port, REGISTRY_TOKEN_URL left empty" || fail "$(urls)"
for bad in 0 65536 '80|x'; do
  sed -i "s/^HTTP_PORT=.*/HTTP_PORT=$bad/" .env; before=$(md5sum .env)
  if out=$(bash "$repo/setup.sh" third.example.com 2>&1); then fail "HTTP_PORT=$bad was taken"; fi
  grep -q 'HTTP_PORT' <<<"$out" && [ "$(md5sum .env)" = "$before" ] || fail "HTTP_PORT=$bad: $out"
done
pass "a port that is none: refused by name, .env as it was"
