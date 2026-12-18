# The gateway beside every sandbox: entry.sh sets its addresses and nftables rules, then runs Envoy as user envoy.
# Purgatorium writes Envoy's configuration (services/egress/envoyConfig.ts) and mounts it at /etc/p9m/envoy.yaml.
FROM envoyproxy/envoy:v1.40.2@sha256:8de97e654644827d62afdbf7e1d3dc9fee01a8690d410dd1c63a30dc6b6cecbb
RUN apt-get update \
 && apt-get install -y --no-install-recommends nftables iproute2 util-linux \
 && rm -rf /var/lib/apt/lists/*
COPY entry.sh /usr/local/bin/p9m-egress
RUN chmod 755 /usr/local/bin/p9m-egress
ENTRYPOINT ["/usr/local/bin/p9m-egress"]
