// The docker-filter container's health check: 0 when every socket given takes a connection.
//   node services/dockerFilter/check.cjs /run/docker-filter/traefik/docker.sock /run/docker-filter/sablier/docker.sock
// Plain node (no tsx: it runs every few seconds, and Traefik's start waits for it), and no call to Docker.
const net = require('node:net')

const paths = process.argv.slice(2)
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
