#!/bin/bash
# GW_IP: this container's address on the sandbox's network; VIP: the address the sandbox has as its default gateway
set -eu
SB=$(ip -o -4 addr | awk -v g="$GW_IP" 'index($4, g "/") == 1 { print $2 }')
OUT=$(ip -o -4 addr | awk -v s="$SB" '$2 != s && $2 != "lo" { print $2; exit }')
ip addr add "$VIP/28" dev "$SB"
NET=$(ip -o -4 route show dev "$OUT" scope link | awk '{print $1; exit}')
VIA=$(echo "${NET%/*}" | awk -F. '{print $1"."$2"."$3"."$4+1}')
ip route replace default via "$VIA" dev "$OUT"
nft -f - <<N
table inet egress {
  chain early { type filter hook prerouting priority mangle; policy accept;
    iifname "$SB" ip daddr { $GW_IP, $VIP } accept
    iifname "$SB" udp dport 53 accept
    iifname "$SB" meta l4proto udp counter reject
    iifname "$SB" meta l4proto != { tcp, udp } counter drop
  }
  chain divert { type nat hook prerouting priority dstnat; policy accept;
    iifname "$SB" udp dport 53 redirect to :53
    iifname "$SB" ip daddr != { $GW_IP, $VIP } meta l4proto tcp redirect to :15001
  }
  chain incoming { type filter hook input priority filter; policy accept;
    iifname "$SB" ct state established,related accept
    iifname "$SB" udp dport 53 accept
    iifname "$SB" tcp dport 15001 ct status dnat accept
    iifname "$SB" meta l4proto icmp accept
    iifname "$SB" counter drop
    iifname "$OUT" ct state established,related accept
    iifname "$OUT" counter drop
  }
  chain through { type filter hook forward priority filter; policy drop; }
}
N
echo "gateway: sandbox side $SB, out $OUT via $VIA"
ip -4 addr; ip route; cat /etc/resolv.conf
mkdir -p /state; node /d/decider.js &
cp /d/envoy.yaml /tmp/envoy.yaml; chmod 644 /tmp/envoy.yaml
# Monitor mode: connect at once, so a server that speaks first is heard
[ -f /state/immediate ] && sed -i "/upstream_connect_mode/d; /max_early_data_bytes/d" /tmp/envoy.yaml
exec /docker-entrypoint.sh envoy -c /tmp/envoy.yaml --concurrency 1 --log-level warn
