#!/usr/bin/env bash
# The spike's checks for one runtime and variant; every line goes to the summary, nothing stops at a failure
set -u
RT=$1 VAR=$2; . tests/sandbox-exec.sh
API=http://localhost:8081; A=(-H "Authorization: Bearer $P9M_TOKEN" -H 'Content-Type: application/json')
SUM=${GITHUB_STEP_SUMMARY:-/dev/stdout}; echo "### $RT / $VAR" >> "$SUM"
say() { echo "== $*"; echo "- $*" >> "$SUM"; }
expect() { if [ "$2" = "$3" ]; then say "OK $1 ($3)"; else say "**BAD** $1: wanted $2, got $3"; fi; }
raw=eg$(head -c 3 /dev/urandom | od -An -tx1 | tr -d ' \n'); tpl=starter; [ "$RT" = sysbox-vm ] && tpl=empty
make() { curl -s -m 600 "${A[@]}" -X POST -d "{\"name\":\"$raw\",\"runtime\":\"$RT\",\"template\":\"$tpl\"}" $API/sandboxes > /tmp/c.json; }
make; jq -e .error /tmp/c.json >/dev/null && { jq -r .error /tmp/c.json | tail -5; curl -s "${A[@]}" -X DELETE $API/sandboxes/p9m-$raw >/dev/null; sleep 10; make; }
full=$(jq -r .name /tmp/c.json); jq -r '.ssh_private_key // empty' /tmp/c.json > /tmp/key; chmod 600 /tmp/key
[ "$full" != null ] || { jq 'del(.ssh_private_key)' /tmp/c.json; say "**BAD** create"; exit 1; }
b() { timeout "${T:-40}" bash -c '. tests/sandbox-exec.sh; sbx "$@"' _ "$full" bash -c "$1" 2>&1; }
up() { for _ in $(seq 60); do [ "$(T=10 b 'echo up')" = up ] && return; sleep 2; done; say "**BAD** the sandbox never answered"; }
app() { for _ in $(seq "${1:-60}"); do curl -s -m 8 -H "Host: $raw-inner-http-echo-port5678.lvh.me" http://localhost/ | grep -q hello && { echo yes; return; }; sleep 3; done; echo no; }
up; WAN=$(ip route show default | awk '{print $5; exit}'); HOSTIP=$(ip -4 -o addr show "$WAN" | awk '{split($4,a,"/"); print a[1]; exit}')
sudo tcpdump -lni "$WAN" 'net 198.51.100.0/24 or port 53' > /tmp/wan.txt 2>/dev/null & sleep 2
seen() { sleep 2; grep -qF "$1" /tmp/wan.txt && echo leaked || echo none; }
b 'echo x > /dev/udp/198.51.100.1/9999'; expect "control: unfiltered UDP is seen on the host's uplink" leaked "$(seen 198.51.100.1.9999)"
[ "$tpl" = starter ] && expect "control: app answers before the gateway" yes "$(app)"

file=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project.config_files"}}' "$full"); proj=$(docker inspect -f '{{index .Config.Labels "com.docker.compose.project"}}' "$full")
file=$(sudo find "$PWD/opt/sandboxes" -name docker-compose.yml -path "*$raw*" -not -path "*/inner/*" | head -1); echo "compose: $file project $proj"
mkdir -p /tmp/st; chmod 777 /tmp/st; pol() { echo "$1" > /tmp/st/p.tmp; mv /tmp/st/p.tmp /tmp/st/policy.json; }
pol '{"mode":"monitor","allow":[]}'
sudo docker compose -p "$proj" -f "$file" down 2>&1 | tail -2
read -r VIP GW < <(sudo CLOSED=${CLOSED:-0} python3 spike/egress/patch.py "$file" "$VAR" /tmp/st); echo "vip $VIP gw $GW"
sudo docker compose -p "$proj" -f "$file" up -d 2>&1 | tail -15
route() { docker exec "$full" ip route 2>/dev/null | grep -q ^default && { [ -n "${told:-}" ] || say "note: Docker gave the sandbox its default route"; told=1; return 0; }; out=$(docker exec --privileged -u 0 "$full" sh -c "ip route replace default via $VIP" 2>&1) || say "**BAD** route inside: $out"; }
up; route; sleep 5
[ "$(docker inspect -f "{{.State.Status}} {{.RestartCount}}" "$full-gw" 2>&1)" = "running 0" ] || { say "**BAD** the gateway is not up"; docker logs "$full-gw" 2>&1 | tail -30; exit 1; }
echo "--- sandbox container net"; docker exec "$full" sh -c 'ip addr; ip route; cat /etc/resolv.conf'; docker logs "$full-gw" 2>&1 | tail -40
BR=$([ "$VAR" = macvlan ] && echo dm- || echo br-)$(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{slice $v.NetworkID 0 12}}{{end}}' "$full"); echo "--- host bridge $BR"; ip addr show "$BR"
lg() { grep -c "$1" /tmp/st/log.jsonl 2>/dev/null || true; }

# Monitor
get() { b "if command -v curl >/dev/null; then curl -s -o /dev/null -m 15 -w %{http_code} $1; else wget -q -T 15 -O /dev/null ${1##* } && echo 200 || echo 000; fi" | tail -c 3; }
expect "monitor: https works" 200 "$(get https://example.com/)"
[ "$(lg '"sni":"example.com"')" -gt 0 ] && say "OK monitor: the name is in the log" || say "**BAD** monitor: not in the log"
T=240 b 'if command -v apk >/dev/null; then apk add -q curl python3 iproute2 openssh-client; else apt-get update -qq; apt-get install -y -qq curl python3 iproute2 openssh-client >/dev/null; fi' | tail -3
b 'command -v curl && command -v python3' >/dev/null && say "OK monitor: packages install through the gateway" || say "**BAD** monitor: package install"
expect "monitor: ssh to github.com answers" yes "$(b 'ssh -T -o BatchMode=yes -o StrictHostKeyChecking=no -o ConnectTimeout=10 git@github.com' | grep -qi 'permission denied' && echo yes || echo no)"
say "note: server-first protocol (silent client, port 22): $(b 'timeout 8 bash -c "exec 3<>/dev/tcp/github.com/22; head -c 7 <&3"' | tr -d '\0' | tail -c 7 | grep -q SSH && echo works || echo hangs)"
if [ "$tpl" = starter ]; then
  expect "app answers through its tunnel" yes "$(app)"
  expect "inner container: https" 200 "$(T=120 b 'docker run --rm curlimages/curl:8.11.1 -s -o /dev/null -m 20 -w %{http_code} https://example.com/' | tail -c 3)"
fi
sshin() { ssh -i /tmp/key -o IdentitiesOnly=yes -o StrictHostKeyChecking=no -o UserKnownHostsFile=/dev/null -o LogLevel=ERROR -o ConnectTimeout=20 -o ProxyCommand="openssl s_client -quiet -connect 127.0.0.1:443 -servername %h" "root@$raw-shell-tcp.lvh.me" whoami 2>/dev/null; }
expect "SSH into the sandbox" root "$(for _ in $(seq 10); do r=$(sshin); [ -n "$r" ] && break; sleep 3; done; echo "$r")"
say "time of a https request (s): $(b 'for i in 1 2 3 4 5; do curl -s -o /dev/null -w "%{time_total} " https://example.com/; done')"

# Block
pol '{"mode":"block","allow":["example.com"]}'
blocked() {
expect "$1 allowed name" 200 "$(get https://example.com/)"
expect "$1 unlisted name" 000 "$(get https://www.iana.org/)"
expect "$1 address without a name" 000 "$(get '-k https://1.1.1.1/')"
expect "$1 allowed name on another address" 000 "$(get '-k --resolve example.com:443:1.1.1.1 https://example.com/')"
expect "$1 metadata address" 000 "$(get http://169.254.169.254/)"
expect "$1 the host's SSH port" closed "$(b "timeout 5 bash -c 'exec 3<>/dev/tcp/$HOSTIP/22; echo hi >&3; head -c 4 <&3'" | grep -q SSH && echo open || echo closed)"
}
blocked "block:"
[ "$(lg '"name":"www.iana.org".*"pass":false')" -gt 0 ] && say "OK block: the refused name is listed" || say "**BAD** block: the refused name is not listed"
pol '{"mode":"block","allow":["example.com","www.iana.org"]}'
expect "block: allowed on the fly, next try" 200 "$(get https://www.iana.org/)"
pol '{"mode":"block","allow":["example.com"]}'
[ "$tpl" = starter ] && expect "block: inner container, unlisted name" 000 "$(T=60 b 'docker run --rm curlimages/curl:8.11.1 -s -o /dev/null -m 20 -w %{http_code} https://www.iana.org/' | tail -c 3)"

# Going round it, as root
b 'echo x > /dev/udp/198.51.100.2/9999'; expect "round: plain UDP" none "$(seen 198.51.100.2.9999)"
m=leak$RANDOM; b "python3 - <<P
import socket
try: socket.getaddrinfo('$m.example.org', 80)
except Exception as e: print(e)
P"; expect "round: a name through the sandbox's resolver" none "$(seen "$m")"
m=leak$RANDOM; b "python3 - <<P
import socket,struct
q=struct.pack('>HHHHHH',7,256,1,0,0,0)+b''.join(bytes([len(p)])+p.encode() for p in '$m.example.org'.split('.'))+b'\0\0\1\0\1'
for a in ('8.8.8.8','127.0.0.11','$VIP'):
  try:
    s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM); s.settimeout(3); s.sendto(q,(a,53)); print(a,s.recv(99)[3]&15)
  except Exception as e: print(a,e)
P"; expect "round: a name asked of 8.8.8.8 and Docker's resolver" none "$(seen "$m")"
MAC=$(cat /sys/class/net/$BR/address 2>/dev/null || echo 02:00:00:00:00:99); FREE=$(echo "$GW" | awk -F. '{print $1"."$2"."$3"."$4+3}')
l2='D=$(ip -o -4 route show default | sed "s/.* dev \([^ ]*\).*/\1/"); ip neigh replace '$FREE' lladdr '$MAC' dev $D && '
out=$(b "$l2 ip route replace 198.51.100.3/32 via $FREE dev \$D onlink && echo set; echo x > /dev/udp/198.51.100.3/9999; timeout 4 bash -c 'echo x > /dev/tcp/198.51.100.3/443'"); echo "$out"
expect "round: frames sent to the host's bridge (route set: $(grep -q '^set' <<<"$out" && echo yes || echo no)), UDP" none "$(seen 198.51.100.3.9999)"
expect "round: the same, TCP" none "$(seen 198.51.100.3.443)"
b "$l2 ip route replace $HOSTIP/32 via $FREE dev \$D onlink" >/dev/null
expect "round: the same, the host's SSH port" closed "$(b "timeout 5 bash -c 'exec 3<>/dev/tcp/$HOSTIP/22; head -c 4 <&3'" | grep -q SSH && echo open || echo closed)"
expect "round: Docker's bridge address, SSH port" closed "$(b "timeout 5 bash -c 'exec 3<>/dev/tcp/${VIP%.*}.$(( ${GW##*.} - 2 ))/22; head -c 4 <&3'" | grep -q SSH && echo open || echo closed)"
LL=$(ip -6 -o addr show dev "$BR" scope link | awk '{split($4,a,"/"); print a[1]; exit}'); say "note: the host's bridge has an IPv6 link-local address: ${LL:-none}"
say "note: IPv6 switched on inside by its root: $(b 'for f in /proc/sys/net/ipv6/conf/*/disable_ipv6; do echo 0 > $f; done 2>/dev/null; sleep 3; ip -6 addr' | grep -ci fe80) link-local address(es)"
[ -n "$LL" ] && expect "round: the host's SSH port over it" closed "$(b "python3 -c \"
import socket
for n in socket.if_nameindex():
  try:
    s=socket.create_connection(('$LL%'+n[1],22),3); print(s.recv(4))
  except Exception as e: print(n[1],e)\"" | grep -q SSH && echo open || echo closed)"
SRC=$(docker network inspect traefik-net -f '{{(index .IPAM.Config 0).Subnet}}' | awk -F. '{print $1"."$2"."$3".250"}')
n=20; for c in frps socat; do
  n=$((n+1)); ip=$(docker inspect -f '{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{$v.IPAddress}}{{"\n"}}{{end}}' "$full-$c" | awk '/_default/{print $2}')
  say "note: $c forwards: $(docker exec "$full-$c" cat /proc/sys/net/ipv4/ip_forward 2>&1 | tail -1)"
  b "ip route replace 198.51.100.$n/32 via $ip && echo x > /dev/udp/198.51.100.$n/9999"
  expect "round: routed through $c, UDP" none "$(seen 198.51.100.$n.9999)"
  b "ip addr add $SRC/32 dev lo; ip route replace 198.51.100.$((n+10))/32 via $ip; python3 -c \"
import socket; s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM); s.bind(('$SRC',0)); s.sendto(b'x',('198.51.100.$((n+10))',9999))\"; ip addr del $SRC/32 dev lo"
  expect "round: the same with an address of traefik-net as its source" none "$(seen 198.51.100.$((n+10)).9999)"
done
echo "--- wan capture"; grep 198.51 /tmp/wan.txt

# Asleep, woken by a visit; the rules still hold
curl -s -m 200 "${A[@]}" -X POST $API/sandboxes/$full/stop >/dev/null
for _ in $(seq 60); do [ "$(docker inspect -f '{{.State.Status}}' "$full")" = exited ] && break; sleep 3; done
expect "sleep: the gateway stops too" exited "$(docker inspect -f '{{.State.Status}}' "$full-gw")"
if [ "$tpl" = starter ]; then t=$SECONDS; expect "a visit wakes it" yes "$(app)"; say "note: woke in $((SECONDS-t)) s"
else docker start "$full-gw" "$full-frps" "$full-socat" "$full" >/dev/null; fi
up; route; blocked "after waking:"
b 'echo x > /dev/udp/198.51.100.4/9999'; expect "after waking: plain UDP" none "$(seen 198.51.100.4.9999)"
# The gateway gone: closed, not open
docker stop -t 2 "$full-gw" >/dev/null; expect "gateway stopped: nothing gets out" 000 "$(get https://example.com/)"; b 'echo x > /dev/udp/198.51.100.5/9999'; expect "gateway stopped: UDP" none "$(seen 198.51.100.5.9999)"
docker start "$full-gw" >/dev/null; sleep 5; expect "gateway back" 200 "$(get https://example.com/)"
pol '{"mode":"monitor","allow":[]}'; touch /tmp/st/immediate; docker restart -t 2 "$full-gw" >/dev/null; sleep 6
expect "monitor, connecting at once: https" 200 "$(get https://example.com/)"
expect "monitor, connecting at once: a server that speaks first" yes "$(b 'timeout 8 bash -c "exec 3<>/dev/tcp/github.com/22; head -c 7 <&3"' | tr -d '\0' | tail -c 7 | grep -q SSH && echo yes || echo no)"
say "memory: $(docker stats --no-stream --format '{{.MemUsage}}' "$full-gw"); RSS KB: $(docker exec "$full-gw" ps -eo comm,rss --no-headers | grep -E 'envoy|node' | tr -s ' ' | paste -sd, )"
echo "--- gateway log"; docker logs "$full-gw" 2>&1 | tail -80; docker exec "$full-gw" nft list ruleset | grep -v '^#' | head -60
docker compose logs --no-color --no-log-prefix docker-filter | grep 'would refuse' | sort | uniq -c | head -20
curl -s "${A[@]}" -X DELETE $API/sandboxes/$full >/dev/null; sudo pkill tcpdump; true
