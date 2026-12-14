#!/usr/bin/env bash
# Spike: rootless Docker inside a Sysbox sandbox, run by a user other than the agent.
# Question: can the agent drive Docker while nothing it starts in Docker can read the agent's home?
# Runs on a Linux host with sysbox-runc. Prints PASS/FAIL/INFO lines; never stops at a failure.
set -u
IMAGE=${SANDBOX_IMAGE:-ghcr.io/csakaszamok/foxglove:0.13.3-sysbox}
DOCKER_VERSION=${DOCKER_VERSION:-27.5.1}
ALPINE=mirror.gcr.io/library/alpine:3.20
NGINX=mirror.gcr.io/library/nginx:1.27-alpine
SB=rl-sb
fails=0
pass() { echo "PASS: $*"; }
fail() { echo "FAIL: $*"; fails=$((fails + 1)); }
info() { echo "INFO: $*"; }
ex() { docker exec "$SB" sh -c "$1"; }
# As the agent, with the rootless daemon's socket
agent() { docker exec -u agent -e DOCKER_HOST=unix:///run/docker-rootless/docker.sock -e HOME=/home/agent "$SB" sh -c "$1"; }

info "host kernel $(uname -r); apparmor_restrict_unprivileged_userns=$(cat /proc/sys/kernel/apparmor_restrict_unprivileged_userns 2>/dev/null || echo n/a)"
docker rm -f "$SB" >/dev/null 2>&1
docker run -d --runtime sysbox-runc --name "$SB" --hostname "$SB" --entrypoint sleep "$IMAGE" infinity >/dev/null \
  && pass "a sysbox container from $IMAGE runs" || { fail "sysbox container"; exit 1; }
info "os: $(ex '. /etc/os-release; echo $PRETTY_NAME')"
info "uid_map in the sandbox: $(ex 'cat /proc/self/uid_map' | tr -s ' ' | tr '\n' ';')"

echo "== setup: users, packages, static docker + rootless extras"
ex 'set -e
  if command -v apt-get >/dev/null; then
    export DEBIAN_FRONTEND=noninteractive; apt-get update -q >/dev/null
    apt-get install -y -q uidmap slirp4netns iptables curl openssl ca-certificates procps util-linux >/dev/null
  else apk add -q shadow-uidmap slirp4netns iptables curl openssl ca-certificates procps util-linux; fi
  # the sandbox has 65536 ids: the rootless daemon gets 1001..? as its own and 100000-? cannot exist; subordinate ids
  # inside the sandbox are 10000-65535
  groupadd -g 2000 dsock
  useradd -m -u 1000 -s /bin/sh agent
  useradd -m -u 1001 -g dsock -s /bin/sh dockeruser
  usermod -aG dsock agent
  echo "dockeruser:10000:55536" > /etc/subuid; echo "dockeruser:10000:55536" > /etc/subgid
  chmod 700 /home/agent
  mkdir -p /home/agent/.claude && echo TOPSECRET > /home/agent/.claude/.credentials.json
  chown -R agent:agent /home/agent; chmod 600 /home/agent/.claude/.credentials.json
  mkdir -p /run/user/1001 /run/docker-rootless && chown dockeruser:dsock /run/user/1001 /run/docker-rootless
  chmod 700 /run/user/1001; chmod 750 /run/docker-rootless
  cd /tmp
  curl -fsSL https://download.docker.com/linux/static/stable/x86_64/docker-'"$DOCKER_VERSION"'.tgz | tar xz
  curl -fsSL https://download.docker.com/linux/static/stable/x86_64/docker-rootless-extras-'"$DOCKER_VERSION"'.tgz | tar xz
  mkdir -p /opt/rl/bin; cp docker/* docker-rootless-extras/* /opt/rl/bin/; ln -sf /opt/rl/bin/docker /usr/local/bin/docker
  # shared project folder: the agent owns it, the docker user reads and writes through the group
  mkdir -p /project && chown agent:dsock /project && chmod 2770 /project' \
  && pass "setup" || fail "setup"
info "newuidmap: $(ex 'ls -l $(command -v newuidmap)')"
info "/dev/net/tun: $(ex 'ls -l /dev/net/tun 2>&1')"

echo "== TLS for :2376 (what Purgatorium uses to reach a sandbox's Docker)"
T=$(mktemp -d)
( cd "$T" && openssl req -x509 -newkey rsa:2048 -nodes -keyout ca-key.pem -out ca.pem -days 2 -subj /CN=spike-ca 2>/dev/null \
  && openssl req -newkey rsa:2048 -nodes -keyout key.pem -out s.csr -subj /CN=$SB 2>/dev/null \
  && printf 'subjectAltName=DNS:%s,IP:127.0.0.1\n' "$SB" > ext \
  && openssl x509 -req -in s.csr -CA ca.pem -CAkey ca-key.pem -CAcreateserial -out cert.pem -days 2 -extfile ext 2>/dev/null \
  && openssl req -newkey rsa:2048 -nodes -keyout ckey.pem -out c.csr -subj /CN=client 2>/dev/null \
  && printf 'extendedKeyUsage=clientAuth\n' > cext \
  && openssl x509 -req -in c.csr -CA ca.pem -CAkey ca-key.pem -CAcreateserial -out ccert.pem -days 2 -extfile cext 2>/dev/null ) \
  && pass "certificates" || fail "certificates"
docker exec "$SB" mkdir -p /etc/rl-tls
for f in ca.pem cert.pem key.pem; do docker cp "$T/$f" "$SB:/etc/rl-tls/$f"; done
ex 'chown -R dockeruser:dsock /etc/rl-tls; chmod 600 /etc/rl-tls/key.pem'

echo "== start the rootless daemon as dockeruser"
ex 'sysctl -w net.ipv4.ip_unprivileged_port_start=0 2>&1' && pass "low ports allowed for unprivileged users" || info "ip_unprivileged_port_start not settable"
ex 'cat > /opt/rl/start.sh <<EOF
export XDG_RUNTIME_DIR=/run/user/1001 HOME=/home/dockeruser PATH=/opt/rl/bin:/usr/sbin:/usr/bin:/sbin:/bin
export DOCKERD_ROOTLESS_ROOTLESSKIT_NET=slirp4netns
export DOCKERD_ROOTLESS_ROOTLESSKIT_FLAGS="-p 0.0.0.0:2376:2376/tcp"
exec dockerd-rootless.sh -H unix:///run/docker-rootless/docker.sock -H tcp://0.0.0.0:2376 \
  --tlsverify --tlscacert /etc/rl-tls/ca.pem --tlscert /etc/rl-tls/cert.pem --tlskey /etc/rl-tls/key.pem
EOF
chmod 755 /opt/rl/start.sh'
docker exec -d -u dockeruser "$SB" sh -c '/opt/rl/start.sh > /tmp/rootless.log 2>&1'
up=0; for i in $(seq 1 60); do agent 'docker version --format "{{.Server.Version}}"' >/dev/null 2>&1 && { up=1; break; }; sleep 1; done
if [ $up = 1 ]; then pass "rootless dockerd answers the agent on the shared socket"; else fail "rootless dockerd did not come up"; ex 'tail -40 /tmp/rootless.log'; fi
info "daemon: $(agent 'docker info --format "rootless={{.SecurityOptions}} driver={{.Driver}} cgroup={{.CgroupDriver}}/{{.CgroupVersion}}"' 2>&1)"
info "daemon runs as: $(ex 'ps -o user=,comm= -C dockerd,rootlesskit,containerd 2>/dev/null | sort -u | tr "\n" ";"')"

echo "== the agent uses Docker"
agent "docker pull -q $ALPINE >/dev/null && docker run --rm $ALPINE echo hello-from-rootless" | grep -q hello-from-rootless \
  && pass "agent runs a container" || fail "agent runs a container"

echo "== isolation: nothing the agent starts in Docker reads the agent's home"
out=$(agent "docker run --rm -v /home/agent:/x $ALPINE cat /x/.claude/.credentials.json" 2>&1)
echo "$out" | grep -q TOPSECRET && fail "bind mount of /home/agent reads the login" || pass "bind mount of /home/agent: no ($(echo "$out" | tail -1))"
out=$(agent "docker run --rm --privileged -v /:/host $ALPINE cat /host/home/agent/.claude/.credentials.json" 2>&1)
echo "$out" | grep -q TOPSECRET && fail "--privileged with / mounted reads the login" || pass "--privileged with / mounted: no ($(echo "$out" | tail -1))"
out=$(agent "docker run --rm --pid host --privileged $ALPINE sh -c 'cat /proc/1/root/home/agent/.claude/.credentials.json'" 2>&1)
echo "$out" | grep -q TOPSECRET && fail "--pid host reads the login" || pass "--pid host: no ($(echo "$out" | tail -1))"
out=$(agent "docker run --rm --privileged $ALPINE sh -c 'mkdir -p /m && for d in \$(ls /dev | grep -E \"^(sd|vd|nvme|loop)\"); do mount /dev/\$d /m 2>/dev/null && find /m -path \"*home/agent/.claude*\" 2>/dev/null | head -1; done; echo done'" 2>&1)
echo "$out" | grep -q '.claude' && fail "a block device mount reaches the agent's home: $out" || pass "block devices: nothing mountable reaches it"
out=$(agent "docker run --rm -v /run/docker-rootless/docker.sock:/s $ALPINE ls -l /s" 2>&1)
info "the socket inside a container (a container driving the same rootless daemon is fine): $(echo "$out" | tail -1)"
out=$(ex 'ls /home/dockeruser/.local/share/docker 2>&1 | head -3; su agent -s /bin/sh -c "ls /home/dockeruser/.local/share/docker" 2>&1 | tail -1')
info "the docker user's data, as the agent: $(echo "$out" | tail -1)"

echo "== bind mounts on the same paths"
agent "echo from-agent > /project/a.txt && docker run --rm -v /project:/p $ALPINE cat /p/a.txt" | grep -q from-agent \
  && pass "a container reads the agent's project file at the same path" || fail "project bind mount read"
agent "docker run --rm -v /project:/p $ALPINE sh -c 'echo from-root > /p/b.txt; adduser -D -u 1000 u; su u -c \"echo from-uid1000 > /p/c.txt\"'" 2>&1 | tail -2
info "owners after the container wrote (agent's view): $(ex 'ls -ln /project | tr -s " " | tr "\n" ";"')"
agent 'echo edited >> /project/b.txt' && pass "agent edits a file container-root wrote" || fail "agent cannot edit a file container-root wrote"
agent 'echo edited >> /project/c.txt' 2>/dev/null && pass "agent edits a file container-uid-1000 wrote" || info "agent cannot edit a file container-uid-1000 wrote (subordinate uid)"

echo "== ids: an image with high uids"
out=$(agent "docker run --rm $ALPINE sh -c 'touch /tmp/x && chown 65534 /tmp/x && chown 60000 /tmp/x && echo ok'" 2>&1)
echo "$out" | grep -q ok && pass "uids up to 65534 map" || info "high uids do not map: $(echo "$out" | tail -1)"
agent "docker pull -q $NGINX >/dev/null" && pass "nginx image (uid 101 files) unpacks" || fail "nginx image pull/unpack"

echo "== ports"
agent "docker run -d --name web -p 8080:80 $NGINX >/dev/null && docker run -d --name low -p 80:80 $NGINX >/dev/null" 2>&1 | tail -2
sleep 3
SBIP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$SB")
curl -fsS -m 5 "http://$SBIP:8080" | grep -q nginx && pass "port 8080 reachable from the host ($SBIP)" || fail "port 8080 from the host"
curl -fsS -m 5 "http://$SBIP:80" | grep -q nginx && pass "port 80 reachable from the host" || fail "port 80 from the host"

echo "== Purgatorium's view: TLS on :2376 with labels"
agent "docker run -d --name labelled -l p9m.subdomain=demo $ALPINE sleep 600 >/dev/null"
out=$(docker run --rm --network container:"$SB" -v "$T:/c:ro" -e DOCKER_HOST=tcp://127.0.0.1:2376 -e DOCKER_TLS_VERIFY=1 -e DOCKER_CERT_PATH=/c \
  mirror.gcr.io/library/docker:27-cli sh -c 'cp /c/ccert.pem /tmp/cert.pem; cp /c/ckey.pem /tmp/key.pem; cp /c/ca.pem /tmp/ca.pem; DOCKER_CERT_PATH=/tmp docker ps --filter label=p9m.subdomain --format "{{.Names}} {{.Label \"p9m.subdomain\"}}"' 2>&1)
echo "$out" | grep -q 'labelled demo' && pass "TLS :2376 lists the labelled container" || fail "TLS :2376: $out"
out=$(curl -s -m 5 -o /dev/null -w '%{http_code}' --cacert "$T/ca.pem" --cert "$T/ccert.pem" --key "$T/ckey.pem" "https://$SB:2376/_ping" --resolve "$SB:2376:$SBIP")
[ "$out" = 200 ] && pass "TLS :2376 from the host network: 200" || fail "TLS :2376 from the host network: $out"

echo "== limits"
out=$(agent "docker run --rm --memory 64m $ALPINE cat /sys/fs/cgroup/memory.max" 2>&1)
echo "$out" | grep -q 67108864 && pass "--memory works" || info "--memory: $(echo "$out" | tail -1)"
out=$(agent "docker run --rm --cpus 0.5 $ALPINE cat /sys/fs/cgroup/cpu.max" 2>&1)
echo "$out" | grep -q 50000 && pass "--cpus works" || info "--cpus: $(echo "$out" | tail -1)"

echo "== restart: the sandbox stops and starts, data stays"
agent "docker volume create keep >/dev/null && docker run --rm -v keep:/k $ALPINE sh -c 'echo kept > /k/f'"
agent "docker update --restart unless-stopped web >/dev/null"
docker restart -t 20 "$SB" >/dev/null && pass "sandbox restarted" || fail "sandbox restart"
ex 'mkdir -p /run/user/1001 /run/docker-rootless && chown dockeruser:dsock /run/user/1001 /run/docker-rootless && chmod 700 /run/user/1001 && chmod 750 /run/docker-rootless; sysctl -qw net.ipv4.ip_unprivileged_port_start=0'
docker exec -d -u dockeruser "$SB" sh -c '/opt/rl/start.sh > /tmp/rootless.log 2>&1'
up=0; for i in $(seq 1 60); do agent 'docker version >/dev/null' >/dev/null 2>&1 && { up=1; break; }; sleep 1; done
[ $up = 1 ] && pass "rootless dockerd back after the restart" || { fail "not back after restart"; ex 'tail -30 /tmp/rootless.log'; }
agent "docker run --rm -v keep:/k $ALPINE cat /k/f" 2>&1 | grep -q kept && pass "volume data kept" || fail "volume data lost"
sleep 5
agent "docker ps --format '{{.Names}}'" | grep -qx web && pass "restart policy brings the app back" || info "web not back by itself"
SBIP=$(docker inspect -f '{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}' "$SB")
curl -fsS -m 5 "http://$SBIP:8080" | grep -q nginx && pass "port 8080 again after the restart" || info "port 8080 not back"

echo "== the agent cannot touch the daemon or its data"
agent 'kill -0 $(pgrep -u dockeruser dockerd | head -1)' 2>/dev/null && fail "agent can signal dockerd" || pass "agent cannot signal dockerd"
agent 'cat /etc/rl-tls/key.pem' >/dev/null 2>&1 && fail "agent reads the TLS key" || pass "agent cannot read the TLS key"

echo "== rootless.log tail"; ex 'tail -15 /tmp/rootless.log'
echo "RESULT: $fails failed"
exit 0
