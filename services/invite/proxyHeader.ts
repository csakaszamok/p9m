import type net from 'node:net'

/**
 * The line Traefik sends before a connection's own bytes (the PROXY protocol, version 1): who is at the other end.
 * p9m-invite's network has nobody else on it, so what the line says is true (docker-compose.yml, invite-net).
 */

/** The longest one there is, its line end included */
const MAX = 107
const LINE = /^PROXY TCP[46] ([0-9a-fA-F.:]{2,45}) [0-9a-fA-F.:]{2,45} \d{1,5} \d{1,5}$/

/** The visitor's address; the rest stays in the socket for whoever reads it next. null: no such line */
export function readProxyHeader(socket: net.Socket): Promise<string | null> {
  return new Promise(resolve => {
    let had = Buffer.alloc(0)
    const over = (address: string | null, rest?: Buffer) => {
      socket.off('data', data); socket.off('close', gone); socket.off('end', gone)
      socket.pause()
      if (rest?.length) socket.unshift(rest)
      resolve(address)
    }
    const gone = () => over(null)
    const data = (b: Buffer) => {
      had = Buffer.concat([had, b])
      const end = had.subarray(0, MAX).indexOf('\r\n')
      if (end < 0) { if (had.length >= MAX) over(null); return }
      over(LINE.exec(had.toString('latin1', 0, end))?.[1].replace(/^::ffff:(?=\d+\.)/i, '') ?? null, had.subarray(end + 2))
    }
    socket.on('data', data)
    socket.once('close', gone)
    socket.once('end', gone)
  })
}
