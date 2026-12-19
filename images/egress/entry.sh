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
# The sandbox's own subnet (its /28: the sandbox, Kata's dns service, socat, the gateway): the only sources it takes
SB_NET=$(ip -o -4 route show dev "$SB" scope link proto kernel | awk '{ print $1; exit }')
[ -n "$SB_NET" ] || { echo "p9m-egress: no subnet on $SB" >&2; exit 1; }

ip addr replace "$VIP/32" dev "$SB"
# Docker gives the default route to either network, whichever it attached first
ip route replace default via "$OUT_VIA" dev "$OUT"

# The table is made anew on every start (the first line makes sure there is one to delete)
nft -f - <<N
table inet egress
delete table inet egress
table inet egress {
  # What the rules below drop for good (other protocols than TCP and UDP, ping among them; UDP other than DNS), per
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
  chain early {
    type filter hook prerouting priority mangle; policy accept;
    iifname != "$SB" accept
    # Only from the sandbox's own subnet, and never as the gateway itself: root in the sandbox can write any source,
    # and what the gateway answers (DNS, the refusal of other UDP) goes back to it, which would carry what the
    # sandbox chose to a host it chose
    meta nfproto != ipv4 counter drop
    ip saddr != $SB_NET counter drop
    ip saddr { $SB_IP, $VIP } counter drop
    # The gateway's own addresses (egress-net's, loopback) are no destination, whatever Purgatorium says: Envoy
    # would connect to itself
    ip daddr 127.0.0.0/8 counter drop
    fib daddr type local ip daddr != { $SB_IP, $VIP } counter drop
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
echo "p9m-egress: sandbox side $SB ($SB_NET), out $OUT ($OUT_NET) via $OUT_VIA"

exec setpriv --reuid=envoy --regid=envoy --clear-groups --inh-caps=-all \
  envoy -c /etc/p9m/envoy.yaml --disable-hot-restart --concurrency 1 --log-level warn
