// A syslog collector for tests/audit.sh: TCP, RFC 6587 octet counting ("<length> <message>", the length in bytes).
// Prints `listening <port>` once, then one line per frame: `FRAME <the message as a JSON string>`, or `BAD <why>` when
// the stream is not octet-counted (that connection is then dropped). Plain Node, no packages.
//   node listener.mjs [port]
import net from 'node:net'

const port = Number(process.argv[2] ?? 5140)
const MAX_FRAME = 1024 * 1024

/** Takes the whole frames off the front of buf: { frames, rest } or { error }. */
function takeFrames(buf) {
  const frames = []
  let at = 0
  for (;;) {
    const space = buf.indexOf(0x20, at)
    if (space === -1) {
      // Not even the whole length yet: only digits may be waiting
      const head = buf.subarray(at).toString('latin1')
      if (!/^\d{0,7}$/.test(head)) return { error: `not an octet count: ${JSON.stringify(head.slice(0, 40))}` }
      break
    }
    const head = buf.subarray(at, space).toString('latin1')
    if (!/^[1-9]\d{0,6}$/.test(head)) return { error: `not an octet count: ${JSON.stringify(head.slice(0, 40))}` }
    const len = Number(head)
    if (len > MAX_FRAME) return { error: `a frame of ${len} bytes` }
    if (buf.length < space + 1 + len) break
    frames.push(buf.subarray(space + 1, space + 1 + len).toString('utf8'))
    at = space + 1 + len
  }
  return { frames, rest: buf.subarray(at) }
}

const server = net.createServer(sock => {
  let buf = Buffer.alloc(0)
  sock.on('data', chunk => {
    buf = Buffer.concat([buf, chunk])
    const r = takeFrames(buf)
    if (r.error) { console.log(`BAD ${r.error}`); sock.destroy(); return }
    for (const f of r.frames) console.log(`FRAME ${JSON.stringify(f)}`)
    buf = r.rest
  })
  sock.on('error', () => { /* the sender went away */ })
})
server.listen(port, '0.0.0.0', () => console.log(`listening ${port}`))
process.on('SIGTERM', () => process.exit(0))
