#!/usr/bin/env bash
set -euo pipefail
API=http://localhost:8081
A=(-H "Authorization: Bearer $P9M_TOKEN")
mkdir -p out/shots out/frames
SECRET=$(grep '^SESSION_SECRET=' .env | cut -d= -f2-)
b64() { base64 -w0 | tr '+/' '-_' | tr -d '='; }
at=$(date +%s)
s=$(jq -ncj --argjson t "$at" '{sub: "demo@example.com", role: "user", exp: ($t + 7200), seen: $t, id: "00112233445566778899aabbccddeeff", iat: ($t * 1000)}' | b64)
SESSION="$s.$(printf '%s' "$s" | openssl dgst -sha256 -hmac "$SECRET" -binary | b64)"
# The images are pulled by one made and deleted before the recording
curl -sf -X POST "${A[@]}" -H 'Content-Type: application/json' -d '{"name":"warmup","template":"starter"}' $API/sandboxes | jq -r .name
for i in $(seq 1 60); do curl -s -m 5 -H 'Host: warmup-inner-http-echo-port5678.lvh.me' http://localhost/ | grep -q hello && break; sleep 2; done
curl -sf -X DELETE "${A[@]}" $API/sandboxes/p9m-warmup >/dev/null
sleep 5
ip=$(docker inspect -f '{{with index .NetworkSettings.Networks "traefik-net"}}{{.IPAddress}}{{end}}' "$(docker ps -q --filter label=com.docker.compose.service=traefik | head -n 1)")
docker run --rm --network traefik-net -e SESSION="$SESSION" -e TARGET_IP="$ip" -e P9M_PASSWORD="$(grep '^ADMIN_PASSWORD=' .env | cut -d= -f2-)" \
  -v "$PWD/pictures:/pictures:ro" -v "$PWD/out:/out" mcr.microsoft.com/playwright:v1.64.1-noble \
  sh -c 'apt-get update -q >/dev/null && apt-get install -y -q fonts-inter fonts-jetbrains-mono >/dev/null; mkdir /run/t && cd /run/t && npm i --silent --no-save --no-audit --no-fund playwright@1.64.1 >/dev/null && cp /pictures/*.mjs . && node record.mjs'
sudo apt-get install -y -q ffmpeg >/dev/null
cd out
ffmpeg -v error -y -f concat -safe 0 -i frames/list.txt -vf 'fps=30,scale=960:570:flags=lanczos,format=yuv420p' -c:v libx264 -preset veryslow -crf 23 -movflags +faststart -an demo.mp4
ffmpeg -v error -y -f concat -safe 0 -i frames/list.txt -vf 'fps=12,scale=960:570:flags=lanczos,split[a][b];[a]palettegen=max_colors=128:stats_mode=diff[p];[b][p]paletteuse=dither=none:diff_mode=rectangle' demo.gif
ffmpeg -v error -y -i demo.mp4 -vf 'fps=1.5,scale=640:-1,tile=4x8' -frames:v 1 sheet.png
ffprobe -v error -show_entries format=duration,size -of csv demo.mp4 demo.gif 2>/dev/null || ffprobe -v error -show_entries format=duration,size -of csv demo.mp4
rm -rf frames; ls -l . shots
