import http from 'node:http'
import type { GatewayApi, GatewayOps } from './wire'

/** A sandbox's wake, and its port's start after it, take their time: only a web that hangs reaches this */
const RESOLVE_MS = 10 * 60_000
const OTHERS_MS = 10_000

/** p9m-gateway's side of the socket (wire.ts). signal: the client left, which the web is told by the closed connection */
export function createGatewayClient(o: { path: string; timeoutMs?: number }): GatewayApi {
  return {
    call: <K extends keyof GatewayOps>(op: K, args: GatewayOps[K]['in'], signal?: AbortSignal) => new Promise<GatewayOps[K]['out']>((resolve, reject) => {
      const body = JSON.stringify(args)
      const req = http.request({ socketPath: o.path, method: 'POST', path: `/v1/${op}`, agent: false, signal, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } })
      const fail = (err: Error) => { clearTimeout(late); req.destroy(); reject(err) }
      const late = setTimeout(() => fail(new Error('no answer in time')), o.timeoutMs ?? (op === 'resolve' || op === 'engine' ? RESOLVE_MS : OTHERS_MS))
      req.on('error', fail)
      req.on('response', res => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('error', fail)
        res.on('end', () => {
          clearTimeout(late)
          if (res.statusCode !== 200) return reject(new Error(`the web service said ${res.statusCode} to ${op}`))
          try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { reject(new Error(`the web service's answer to ${op} is not of its form`)) }
        })
      })
      req.end(body)
    }),
  }
}
