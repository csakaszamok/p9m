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

ip addr replace "$VIP/32" dev "$SB"
# Docker gives the default route to either network, whichever it attached first
ip route replace default via "$OUT_VIA" dev "$OUT"

# The table is made anew on every start (the first line makes sure there is one to delete)
nft -f - <<N
table inet egress
delete table inet egress
table inet egress {
  chain early {
    type filter hook prerouting priority mangle; policy accept;
    iifname != "$SB" accept
    meta l4proto != { tcp, udp } counter drop
    udp dport 53 accept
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
  }
}
N
echo "p9m-egress: sandbox side $SB, out $OUT via $OUT_VIA"

exec setpriv --reuid=envoy --regid=envoy --clear-groups --inh-caps=-all \
  envoy -c /etc/p9m/envoy.yaml --disable-hot-restart --concurrency 1 --log-level warn
