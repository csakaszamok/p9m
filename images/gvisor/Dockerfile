# p9m-gvisor, for Docker Desktop only (docker-compose.desktop.yml): the pinned gVisor release and register.sh, which
# puts it into a volume and registers it in Docker Desktop's dockerd. amd64 and arm64.
FROM ghcr.io/csakaszamok/alpine:3.22@sha256:49340b346798875b5592e5d420241f2f9cfba5f47e62ebb1446a1b34734e898f AS base
# GVISOR_VERSION is register.sh's too (tests/gvisor-service.sh compares them)
ENV GVISOR_VERSION=20261224.0

FROM base AS gvisor
ARG TARGETARCH
RUN apk add --no-cache curl zstd \
 && case "$TARGETARCH" in \
      amd64) arch=x86_64 sum=844c787f2a6a2aaf1df37a6d079e2316b82d519cfc3ae57b551f15d51f631b401e4b2f12f28ee3ded0388e41bfe386bc279453f57f67a88a62c3af9e211dd3f9 ;; \
      arm64) arch=aarch64 sum=97a2d3a63f0b5edbc8bce586fde05b835771ec62c298e388ab6963a5510c11b4f56303c73baedbf2cdedb77070a18c1de981f45147a74586d34c9ef5dc2c0e34 ;; \
      *) echo "no gVisor for '$TARGETARCH'" >&2; exit 1 ;; \
    esac \
 && curl -fsSL -o /tmp/gvisor.tar.zstd "https://storage.googleapis.com/gvisor/releases/release/$GVISOR_VERSION/$arch/gvisor.tar.zstd" \
 && echo "$sum  /tmp/gvisor.tar.zstd" | sha512sum -c - \
 && mkdir -p "/opt/gvisor/$GVISOR_VERSION" \
 && zstd -dc /tmp/gvisor.tar.zstd | tar --no-same-owner -xf - -C "/opt/gvisor/$GVISOR_VERSION"

FROM base
# The base is pinned: Alpine's fixes since then come with the upgrade
RUN apk upgrade --no-cache && apk add --no-cache curl jq
COPY --from=gvisor /opt/gvisor /opt/gvisor
COPY --chmod=755 register.sh /usr/local/bin/p9m-gvisor
HEALTHCHECK --interval=10s --timeout=10s --start-period=120s --start-interval=1s CMD ["/usr/local/bin/p9m-gvisor", "healthy"]
# Whoever says no user is not root, and this then only finds no dockerd. docker-compose.desktop.yml makes it root in
# Docker Desktop's VM, which it has to be for its work
USER 65534:65534
ENTRYPOINT ["/usr/local/bin/p9m-gvisor"]
