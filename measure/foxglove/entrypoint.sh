#!/bin/sh
set -e
# MEASUREMENT ONLY (branch measure/create-3s): marks each step with the CPU time the container used so far (us), and
# P9M_FAST, a comma list of what is tried: frpc poll keys nosup dopts early
m() { read -r _ u < /sys/fs/cgroup/cpu.stat || u=0; echo "@@ $1 $u"; }
fast() { case ",$P9M_FAST," in *",$1,"*) return 0;; esac; return 1; }
m entry

INSTANCE_NAME_FILE=${INSTANCE_NAME_FILE:-/etc/instance/name}
FRPC_CONFIG_DIR=${FRPC_CONFIG_DIR:-/etc/frpc}
FRP_SERVER_ADDR=${FRP_SERVER_ADDR:-frps}
FRP_SERVER_PORT=${FRP_SERVER_PORT:-7000}
# docker-gen renders frpc.tmpl from the environment, so the defaults must be exported
export FRP_SERVER_ADDR FRP_SERVER_PORT

# Default route via the egress gateway (EGRESS_GATEWAY), before anything uses the network. Not fatal: without a route
# nothing gets out, which is the safe side, and the sandbox can still be reached. The script is only in the images that
# p9m puts on a network without a default route (-sysbox, -kata): -dind and -qemu skip it.
EGRESS_ROUTE="${EGRESS_ROUTE:-/usr/local/bin/egress-route.sh}"
if [ -x "$EGRESS_ROUTE" ]; then
    "$EGRESS_ROUTE" || echo "WARNING: no default route: nothing gets out of this sandbox" >&2
fi

m route
if fast early; then /usr/local/bin/run-dockerd.sh & fi
# Validate instance name file
if [ ! -f "$INSTANCE_NAME_FILE" ]; then
    echo "ERROR: Instance name file not found at $INSTANCE_NAME_FILE" >&2
    echo "Mount it with: -v /path/to/name-file:$INSTANCE_NAME_FILE:ro" >&2
    exit 1
fi

INSTANCE_NAME=$(tr -d '[:space:]' < "$INSTANCE_NAME_FILE")
if [ -z "$INSTANCE_NAME" ]; then
    echo "ERROR: Instance name file at $INSTANCE_NAME_FILE is empty" >&2
    exit 1
fi
export INSTANCE_NAME

# Validate required env vars
for var in FRP_TOKEN BASE_DOMAIN; do
    eval val=\$$var
    if [ -z "$val" ]; then
        echo "ERROR: Required environment variable $var is not set" >&2
        exit 1
    fi
done

# Random per-start secret for frpc.tmpl's readiness marker (an stcp proxy
# nobody should ever connect to)
FRPC_READY_SECRET=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')
export FRPC_READY_SECRET

# Generate initial frpc.toml so frpc can start before docker-gen produces its first run
mkdir -p "$FRPC_CONFIG_DIR"
cat > "$FRPC_CONFIG_DIR/frpc.toml" <<EOF
serverAddr = "${FRP_SERVER_ADDR}"
serverPort = ${FRP_SERVER_PORT}

auth.method = "token"
auth.token = "${FRP_TOKEN}"

webServer.addr = "127.0.0.1"
webServer.port = 7400
EOF
# The tunnel for SSH and Docker at once, not only after docker-gen's first run; the readiness marker stays docker-gen's
if fast frpc; then cat >> "$FRPC_CONFIG_DIR/frpc.toml" <<EOF

[[proxies]]
name = "${INSTANCE_NAME}.ssh"
type = "tcp"
localIP = "127.0.0.1"
localPort = 22
remotePort = 22

[[proxies]]
name = "${INSTANCE_NAME}.docker"
type = "tcp"
localIP = "127.0.0.1"
localPort = 2376
remotePort = 2376
EOF
fi
m config

# Prepare sshd host keys. Never fatal: the sandbox must come up regardless.
if [ -x /usr/local/bin/sshd-prepare.sh ]; then
    /usr/local/bin/sshd-prepare.sh || echo "WARNING: sshd preparation failed" >&2
fi


# Kata guest preparation (DNS, /sys, cgroups). Fatal: a half-prepared guest must not start.
KATA_PREPARE="${KATA_PREPARE:-/usr/local/bin/kata-prepare.sh}"
if [ -x "$KATA_PREPARE" ]; then "$KATA_PREPARE"; fi

m sshd-prepared
fast nosup && exec /usr/local/bin/start-all.sh
fast s6 && exec s6-svscan /etc/s6
exec supervisord -c /etc/supervisor/conf.d/supervisord.conf
