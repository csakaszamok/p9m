#!/usr/bin/env bash
# SPIKE, not for release: what Docker itself does with a few inputs the filter's rules depend on.
set -u
img=ghcr.io/csakaszamok/alpine:3.22
api() { curl -s --unix-socket /var/run/docker.sock -H 'Content-Type: application/json' "$@"; }
priv() { docker inspect -f '{{.HostConfig.Privileged}}' "$1" 2>&1; docker rm -f "$1" >/dev/null 2>&1; }
docker pull -q "$img" >/dev/null
docker version --format 'FACT docker server {{.Server.Version}} api {{.Server.APIVersion}}'; docker compose version | sed 's/^/FACT /'
d=$(mktemp -d); mkdir "$d/real"; echo inside > "$d/real/f"; ln -s /etc "$d/live"; ln -s /nowhere-yet "$d/dangling"
echo "FACT symlinked bind source (live -> /etc): $(docker run --rm -v "$d/live:/m:ro" "$img" sh -c 'test -f /m/hostname && echo FOLLOWED || echo not-followed' 2>&1 | tail -1)"
echo "FACT dangling symlink bind source (-v): $(docker run --rm -v "$d/dangling:/m" "$img" sh -c 'echo x > /m/made; echo ran' 2>&1 | tail -1); host /nowhere-yet: $(ls /nowhere-yet 2>&1 | tr '\n' ' ')"
echo "FACT duplicate HostConfig, privileged first: $(api -X POST 'http://d/containers/create?name=spike-dup1' -d "{\"Image\":\"$img\",\"HostConfig\":{\"Privileged\":true},\"HostConfig\":{}}" >/dev/null; priv spike-dup1)"
echo "FACT duplicate HostConfig, privileged last: $(api -X POST 'http://d/containers/create?name=spike-dup2' -d "{\"Image\":\"$img\",\"HostConfig\":{},\"HostConfig\":{\"Privileged\":true}}" >/dev/null; priv spike-dup2)"
echo "FACT lower-case hostconfig: $(api -X POST 'http://d/containers/create?name=spike-low' -d "{\"Image\":\"$img\",\"hostconfig\":{\"privileged\":true}}" >/dev/null; priv spike-low)"
echo "FACT HostConfig then hostconfig: $(api -X POST 'http://d/containers/create?name=spike-mix' -d "{\"Image\":\"$img\",\"HostConfig\":{\"Privileged\":false},\"hostconfig\":{\"Privileged\":true}}" >/dev/null; priv spike-mix)"
docker create --name spike-sp --security-opt systempaths=unconfined "$img" true >/dev/null
echo "FACT systempaths=unconfined via CLI: $(docker inspect -f 'SecurityOpt={{json .HostConfig.SecurityOpt}} MaskedPaths={{json .HostConfig.MaskedPaths}} ReadonlyPaths={{json .HostConfig.ReadonlyPaths}}' spike-sp)"; docker rm -f spike-sp >/dev/null
docker create --name spike-def "$img" true >/dev/null
echo "FACT default create via CLI: $(docker inspect -f 'MaskedPaths={{len .HostConfig.MaskedPaths}} IpcMode={{.HostConfig.IpcMode}} CgroupnsMode={{.HostConfig.CgroupnsMode}} NetworkMode={{.HostConfig.NetworkMode}} Runtime={{.HostConfig.Runtime}}' spike-def)"; docker rm -f spike-def >/dev/null
echo "FACT volume mount with DriverConfig bind of /etc: $(api -X POST 'http://d/containers/create?name=spike-vol' -d "{\"Image\":\"$img\",\"Cmd\":[\"cat\",\"/m/hostname\"],\"HostConfig\":{\"Mounts\":[{\"Type\":\"volume\",\"Source\":\"spike-vol-x\",\"Target\":\"/m\",\"VolumeOptions\":{\"DriverConfig\":{\"Name\":\"local\",\"Options\":{\"type\":\"none\",\"o\":\"bind\",\"device\":\"/etc\"}}}}]}}" >/dev/null; docker start -a spike-vol 2>&1 | tail -1)"; docker rm -f spike-vol >/dev/null 2>&1; docker volume rm spike-vol-x >/dev/null 2>&1
echo "FACT cleaned path /images/../version: $(api -o /dev/null -w '%{http_code}' --path-as-is 'http://d/images/../version')"
echo "FACT h2c upgrade on /_ping: $(curl -s -o /dev/null -w '%{http_code} http%{http_version}' --unix-socket /var/run/docker.sock --http2 http://d/_ping)"
echo "FACT apparmor: $(docker info --format '{{json .SecurityOptions}}')"
rm -rf "$d"; sudo rm -rf /nowhere-yet 2>/dev/null || true
