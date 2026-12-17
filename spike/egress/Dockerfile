FROM node:22-bookworm-slim AS node
WORKDIR /d
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
FROM envoyproxy/envoy:v1.40.2
RUN apt-get update -q && apt-get install -y -q --no-install-recommends nftables iproute2 procps && rm -rf /var/lib/apt/lists/*
COPY --from=node /usr/local/bin/node /usr/local/bin/node
COPY --from=node /d/node_modules /d/node_modules
COPY decider.js authz.proto envoy.yaml entry.sh /d/
ENTRYPOINT ["bash", "/d/entry.sh"]
