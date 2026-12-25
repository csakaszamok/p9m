#!/bin/bash
# The gateway's start. SB_IP: its address on the sandbox's network; VIP: the sandbox's default gateway, held here too;
# OUT_IP: its address on egress-net; OUT_VIA: egress-net's bridge, the way out. Any step that fails stops the start:
# a gateway half set up must not pass traffic.
set -eu

for v in SB_IP VIP OUT_IP OUT_VIA; do
  eval "a=\${$v:-}"
  echo "$a" | grep -Eqx '((25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])\.){3}(25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])' \
    || { echo "p9m-egress: $v is not an IPv4 address: '$a'" >&2; exit 1; }
done

iface() { ip -o -4 addr show | awk -v a="$1" 'index($4, a "/") == 1 { print $2; exit }'; }
SB=$(iface "$SB_IP"); OUT=$(iface "$OUT_IP")
[ -n "$SB" ] || { echo "p9m-egress: no interface has $SB_IP" >&2; exit 1; }
[ -n "$OUT" ] || { echo "p9m-egress: no interface has $OUT_IP" >&2; exit 1; }
OUT_NET=$(ip -o -4 route show dev "$OUT" scope link proto kernel | awk '{ print $1; exit }')
[ -n "$OUT_NET" ] || { echo "p9m-egress: no subnet on $OUT" >&2; exit 1; }
# The sandbox's own subnet (its /28: the sandbox, Kata's dns service, socat, frps, the gateway): the only sources it takes
SB_NET=$(ip -o -4 route show dev "$SB" scope link proto kernel | awk '{ print $1; exit }')
[ -n "$SB_NET" ] || { echo "p9m-egress: no subnet on $SB" >&2; exit 1; }
# In it, after the gateway: socat and frps (services/subnetPool.ts). They ask nothing here
COMPANIONS="${SB_IP%.*}.$((${SB_IP##*.} + 1)), ${SB_IP%.*}.$((${SB_IP##*.} + 2))"

# Where ping never goes, whatever the set ping_ok holds (services/egress/addresses.ts PRIVATE_RANGES; Purgatorium puts
# none of them there either), and the gateway's own two networks
PRIVATE="0.0.0.0/8, 10.0.0.0/8, 100.64.0.0/10, 127.0.0.0/8, 169.254.0.0/16, 172.16.0.0/12, 192.0.0.0/24, 192.168.0.0/16, 198.18.0.0/15, 224.0.0.0/4, 240.0.0.0/4"

# Forwarding is off when the container starts (compose's sysctl net.ipv4.ip_forward=0), and off here again on every
# device, whatever the kernel gave a device attached since: nothing is forwarded until the rules below are loaded.
# Then it is turned on for the two devices ping passes through (p9m-forward, per input device), and the rules say what
# is forwarded: ping to ping_ok, and its answers
p9m-forward off --all

# The table is made anew on every start (the first line makes sure there is one to delete), before the gateway takes
# the sandbox's default gateway address and its own route out
nft -f - <<N
table inet egress
delete table inet egress
table inet egress {
  # What the rules below drop for good (other protocols than TCP and UDP, ping but to ping_ok among them; UDP other than DNS), per
  # destination: its address, protocol and UDP port (0 for the rest), with a count. An element goes 24 hours after its
  # last packet; at 100 nothing new is added (the packets are dropped all the same) until one goes. Purgatorium reads it
  # with nft -j list set inet egress dropped (services/egress/dropped.ts), and lists it on the sandbox's Outgoing tab
  set dropped {
    type ipv4_addr . inet_proto . inet_service
    size 100
    flags dynamic,timeout
    timeout 24h
    counter
  }
  # Where ping may go: the addresses of what an admin allowed ping to, put here by Purgatorium (services/egress/ping.ts,
  # with nft add element / delete element / flush set, the only other commands the Docker filter lets run in a
  # gateway), each until its timeout or for good. Empty at every start: Purgatorium fills it again
  set ping_ok {
    type ipv4_addr
    size 1024
    flags timeout
  }
  chain early {
    type filter hook prerouting priority mangle; policy accept;
    iifname != "$SB" accept
    # Only from the sandbox's own subnet, and never as the gateway itself: root in the sandbox can write any source,
    # and what the gateway answers (DNS, the refusal of other UDP) goes back to it, which would carry what the
    # sandbox chose to a host it chose
    meta nfproto != ipv4 counter drop
    ip saddr != $SB_NET counter drop
    ip saddr { $SB_IP, $VIP } counter drop
    # Nor as socat or frps, which send the gateway nothing
    ip saddr { $COMPANIONS } counter drop
    # The gateway's own addresses (egress-net's, loopback) are no destination, whatever Purgatorium says: Envoy
    # would connect to itself
    ip daddr 127.0.0.0/8 counter drop
    fib daddr type local ip daddr != { $SB_IP, $VIP } counter drop
    # Ping to an address in ping_ok, never a private one nor the gateway's own networks: forwarded (the chain through),
    # at most 50 a second (bursts of 100) and 1500 bytes each; more, or larger, is dropped and noted as any other ping
    icmp type echo-request ip length <= 1500 ip daddr @ping_ok ip daddr != { $PRIVATE } ip daddr != { $SB_NET, $OUT_NET } limit rate 50/second burst 100 packets accept
    # Noted in a rule of its own: when the set is full the update fails, and only this rule ends, never the drop
    meta l4proto != { tcp, udp } update @dropped { ip daddr . meta l4proto . 0 }
    meta l4proto != { tcp, udp } counter drop
    udp dport 53 accept
    meta l4proto udp update @dropped { ip daddr . meta l4proto . udp dport }
    # Refused at once, so that QUIC falls back to TCP
    meta l4proto udp counter reject
    tcp dport 53 accept
    ip daddr { $SB_IP, $VIP } tcp dport != 80 counter drop
  }
  chain divert {
    type nat hook prerouting priority dstnat; policy accept;
    iifname != "$SB" accept
    udp dport 53 redirect to :15053
    tcp dport 53 redirect to :15053
    ip daddr { $SB_IP, $VIP } tcp dport 80 redirect to :15080
    meta l4proto tcp redirect to :15001
  }
  chain incoming {
    type filter hook input priority filter; policy drop;
    iif lo accept
    # From egress-net only the answers to the gateway's own connections
    ct state established,related accept
    iifname "$SB" ct status dnat tcp dport { 15001, 15053, 15080 } accept
    iifname "$SB" ct status dnat udp dport 15053 accept
  }
  chain through {
    type filter hook forward priority filter; policy drop;
    # Only ping out to what the early chain let through, and its answers (echo replies, the errors about it) back
    iifname "$SB" oifname "$OUT" icmp type echo-request ip length <= 1500 ip daddr @ping_ok ip daddr != { $PRIVATE } ip daddr != { $SB_NET, $OUT_NET } accept
    iifname "$OUT" oifname "$SB" ct state established,related meta l4proto icmp accept
    counter
  }
  chain out {
    type nat hook postrouting priority srcnat; policy accept;
    # Out as the gateway itself, as Envoy's connections go: the host passes egress-net's addresses out
    oifname "$OUT" ip saddr $SB_NET meta l4proto icmp snat ip to $OUT_IP
  }
  chain leaving {
    type filter hook output priority filter; policy accept;
    # The cloud's metadata service, whatever Purgatorium says
    ip daddr 169.254.0.0/16 counter drop
    oif lo accept
    meta nfproto != ipv4 counter drop
    # Out on egress-net only as itself (Envoy's connections, the DNS path's questions to Purgatorium); towards the
    # sandbox only to its subnet: nothing it answers goes anywhere else, whatever source a packet came with
    oifname "$OUT" ip saddr != $OUT_IP counter drop
    oifname "$SB" ip daddr != $SB_NET counter drop
    # The host's side of egress-net, and on egress-net only Purgatorium's ports (gateways take nothing new from it)
    ip daddr $OUT_VIA counter drop
    ip daddr $OUT_NET ct state new meta l4proto { tcp, udp } th dport { 53, 9001, 9002, 9003 } accept
    ip daddr $OUT_NET ct state new counter drop
  }
}
N
ip addr replace "$VIP/32" dev "$SB"
# Docker gives the default route to either network, whichever it attached first
ip route replace default via "$OUT_VIA" dev "$OUT"
# The rules are in: forwarding on for what comes in from the sandbox (ping out) and on egress-net (its answers back)
p9m-forward on "$SB" "$OUT"
echo "p9m-egress: sandbox side $SB ($SB_NET), out $OUT ($OUT_NET) via $OUT_VIA"

exec setpriv --reuid=envoy --regid=envoy --clear-groups --inh-caps=-all \
  envoy -c /etc/p9m/envoy.yaml --disable-hot-restart --concurrency 1 --log-level warn
