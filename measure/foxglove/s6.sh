#!/bin/sh
# MEASUREMENT ONLY: the five programs as s6 services; the same order at a stop as supervisord's priorities
set -e
svc() { mkdir -p /etc/s6/$1; printf '#!/bin/sh\nexec 2>&1\n%s\n' "$2" > /etc/s6/$1/run; chmod 755 /etc/s6/$1/run; [ -z "$3" ] || echo "$3" > /etc/s6/$1/timeout-kill; }
svc dockerd 'exec /usr/local/bin/run-dockerd.sh' 60000
svc prune-on-stop 'exec /usr/local/bin/prune-on-stop.sh' 100000
svc frpc 'exec /usr/local/bin/run-frpc.sh' 10000
svc docker-gen '/usr/local/bin/wait-for-docker.sh || exit 1
exec docker-gen -notify /usr/local/bin/frpc-reload.sh -watch /etc/frpc/frpc.tmpl /etc/frpc/frpc.toml' 10000
svc sshd 'exec /usr/sbin/sshd -D -e' 10000
mkdir -p /etc/s6/.s6-svscan
cat > /etc/s6/.s6-svscan/SIGTERM <<'EOF'
#!/bin/sh
cd /etc/s6
s6-svc -wD -T 15000 -d sshd; s6-svc -d frpc; s6-svc -d docker-gen
s6-svc -wD -T 105000 -d prune-on-stop
s6-svc -wD -T 65000 -d dockerd
exec s6-svscanctl -t /etc/s6
EOF
chmod 755 /etc/s6/.s6-svscan/SIGTERM
