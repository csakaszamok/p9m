import fs from 'node:fs'
import http from 'node:http'
import { readBody } from '../http'
import { goneSignal } from '../webAnswer'
import { GATEWAY_SCHEMAS, type GatewayApi, type GatewayOps } from './wire'

/** A name, an address and a certificate */
const BODY_MAX = 12 * 1024
/** The gateway asks for 256 connections at once at most, and once in a while for the open ones */
const CONNECTIONS = 512

/** The web's side of the socket: the four calls of wire.ts and nothing else, whoever took the gateway over */
export async function startGatewayServer(o: { path: string; api: GatewayApi }): Promise<http.Server> {
  const answer = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    const say = (status: number, body?: unknown) => { if (!res.destroyed) res.writeHead(status, { 'content-type': 'application/json' }).end(body === undefined ? '' : JSON.stringify(body)) }
    const op = (req.method === 'POST' ? /^\/v1\/([a-z]+)$/.exec(req.url ?? '')?.[1] : undefined) as keyof GatewayOps | undefined
    if (!op || !Object.hasOwn(GATEWAY_SCHEMAS, op)) { req.resume(); return say(404) }
    // Its client left while the sandbox was waking: nobody waits for the port any more
    const gone = goneSignal(res)
    let args: unknown
    try { args = JSON.parse((await readBody(req, BODY_MAX)).toString('utf8')) } catch { return say(400) }
    const checked = GATEWAY_SCHEMAS[op](args, 'args')
    if (!checked.ok) return say(400)
    try { say(200, await o.api.call(op, checked.value as never, gone)) } catch (err) {
      console.error(`[tcp] ${op}:`, err instanceof Error ? err.message : err)
      say(500)
    }
  }
  const server = http.createServer((req, res) => { void answer(req, res) })
  server.maxConnections = CONNECTIONS
  const pipe = process.platform === 'win32' && o.path.startsWith('\\\\')
  // An earlier run's
  if (!pipe) fs.rmSync(o.path, { force: true })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(o.path, () => { server.off('error', reject); resolve() }) })
  server.on('error', err => console.error(`[tcp] ${o.path}: ${err.message}`))
  // Its folder is the web's, and open to the gateway's group alone (services/webData.ts)
  if (!pipe) fs.chmodSync(o.path, 0o666)
  return server
}
