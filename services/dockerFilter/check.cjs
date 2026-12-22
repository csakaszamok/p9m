// The docker-filter container's health check: 0 when every socket given takes a connection.
//   node services/dockerFilter/check.cjs /run/docker-filter/traefik/docker.sock /run/docker-filter/sablier/docker.sock
// Plain node (no tsx: it runs every few seconds, and Traefik's start waits for it), and no call to Docker.
const net = require('node:net')

// The web's own socket went with 0.25.0, but the docker-compose.yml of 0.21.29 to 0.23 still asks about it here: with a
// filter never healthy, neither Traefik and Sablier nor the web, whose log says what to do, would be started
const paths = process.argv.slice(2).filter(p => p !== '/run/docker-filter/p9m/docker.sock')
if (!paths.length) process.exit(1)
let left = paths.length
const timer = setTimeout(() => process.exit(1), 3000)
for (const path of paths) {
  const socket = net.connect(path)
  socket.on('error', () => process.exit(1))
  socket.on('connect', () => {
    socket.destroy()
    if (--left === 0) { clearTimeout(timer); process.exit(0) }
  })
}
