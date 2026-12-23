import http from 'node:http'
import net from 'node:net'
import type { Duplex } from 'node:stream'

/** How long the executor has to answer an upgrade of the web's own */
const INNER_MS = 5_000

/**
 * The web's own two upgrades, without a user (services/innerCarrier.ts): inner.dial, on which the executor asks for a
 * connection to a sandbox's Docker, and inner.carry, which brings one, or says with `error` why there is none. null:
 * answered without a connection (nobody waits for it, or it was only told of an error).
 */
export function openInner(path: string, op: 'inner.dial' | 'inner.carry', args: { id?: string; error?: string }, signal: AbortSignal): Promise<Duplex | null> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason as Error)
    const req = http.request({
      // Half open, or the end of what the executor says would cut off what is still on its way to it
      createConnection: () => net.connect({ path, allowHalfOpen: true }), method: 'POST', path: `/v1/${op}`,
      headers: { connection: 'Upgrade', upgrade: 'p9m-inner', 'x-p9m-args': JSON.stringify(args) },
    })
    const settled = () => { clearTimeout(timer); signal.removeEventListener('abort', aborted) }
    const aborted = () => { req.destroy(signal.reason as Error) }
    const timer = setTimeout(() => req.destroy(new Error('the executor did not answer')), INNER_MS)
    signal.addEventListener('abort', aborted, { once: true })
    req.on('upgrade', (_res, socket: Duplex, head: Buffer) => {
      settled()
      socket.on('error', () => {})
      if (head.length) socket.unshift(head)
      resolve(socket)
    })
    req.on('response', res => { settled(); res.on('error', () => {}); res.resume(); resolve(null) })
    req.on('error', err => { settled(); reject(err) })
    req.end()
  })
}
