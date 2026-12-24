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
