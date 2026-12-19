import http from 'node:http'
import type { Socket } from 'node:net'
import { parseTarget } from './addresses'
import { sandboxAt } from './gateways'
import { noteInsideRequest } from './audit'
import { ask, cleanReason, waitingOf } from './seen'
import { settingsProblem } from './settings'

const UNAVAILABLE = "Asking is not possible right now: this server's outgoing traffic settings need its admin. Nothing was asked; try again later."

/**
 * http://egress.p9m, as a sandbox sees it through its gateway: what it was refused lately and how to ask. Who asks is
 * only the gateway's address on egress-net; nothing about rules, the owner or other sandboxes is told.
 */
const MAX_BODY = 4096
const SHOWN = 50
const HOW_TO_ASK = 'To ask for an address, POST /requests with JSON {"host": "example.com", "port": 443, "reason": "why it is needed"} (port optional: 80 and 443); the sandbox\'s owner decides, and a new connection works once it is allowed.'

function send(res: http.ServerResponse, status: number, body: object): void {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }).end(JSON.stringify(body))
}

/** The request body, at most MAX_BODY bytes; null when it is larger */
function readBody(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) return resolve(null)
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_BODY) { req.removeAllListeners('data'); req.resume(); resolve(null); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

/** {host, port?, reason} and nothing else, as a target; null for anything else */
function requestOf(text: string): { target: { host: string; port?: number }; reason: string } | null {
  let x: unknown
  try { x = JSON.parse(text) } catch { return null }
  if (!x || typeof x !== 'object' || Array.isArray(x)) return null
  const b = x as Record<string, unknown>
  if (Object.keys(b).some(k => k !== 'host' && k !== 'port' && k !== 'reason')) return null
  if (typeof b.host !== 'string' || typeof b.reason !== 'string' || b.host.includes(':')) return null
  if (b.port !== undefined && (typeof b.port !== 'number' || !Number.isInteger(b.port))) return null
  const target = parseTarget(b.port === undefined ? b.host : `${b.host}:${b.port}`)
  return target ? { target, reason: b.reason } : null
}

async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const name = sandboxAt(req.socket.remoteAddress ?? '')
  if (!name) return send(res, 403, { error: 'Forbidden' })
  const path = (req.url ?? '/').split('?')[0]
  if (path !== '/' && path !== '/requests') return send(res, 404, { error: 'Not found' })
  if (req.method === 'GET' || req.method === 'HEAD') {
    const refused = waitingOf(name).filter(w => w.count > 0).slice(0, SHOWN)
      .map(w => ({ host: w.host, ...(w.port !== undefined ? { port: w.port } : {}), count: w.count, last: w.last }))
    return send(res, 200, { refused, howToAsk: HOW_TO_ASK })
  }
  if (req.method !== 'POST' || path !== '/requests') {
    res.setHeader('allow', path === '/requests' ? 'GET, POST' : 'GET')
    return send(res, 405, { error: 'Method not allowed' })
  }
  const body = await readBody(req)
  if (body === null) return send(res, 413, { error: `The body is over ${MAX_BODY} bytes` })
  const r = requestOf(body)
  if (!r) return send(res, 400, { error: 'Send JSON {"host": "...", "port": 443, "reason": "..."}: a host name, address or range, an optional port, a reason' })
  // As the API: while data/egress.json is damaged nothing can be allowed, so asking would lead nowhere. A fixed text:
  // what is wrong names the file and may quote it, nothing for a sandbox
  if (settingsProblem()) return send(res, 503, { error: UNAVAILABLE })
  const out = ask(name, r.target, r.reason, 'inside')
  if (out === 'limit') return send(res, 429, { error: 'Too many requests are open: wait for the owner to answer them' })
  if (out === 'asked') noteInsideRequest(name, r.target, cleanReason(r.reason))
  return send(res, 201, out === 'allowed'
    ? { status: 'allowed', message: 'It is allowed already: try again.' }
    : { status: 'asked', message: "Asked: the sandbox's owner decides. Tell the user what you asked for and why." })
}

/** The page's server, with at most `connections` connections, `perPeer` of them from one gateway; the caller listens on Purgatorium's address on egress-net only. */
export function insideServer(limits: { connections: number; perPeer: number } = { connections: 256, perPeer: 4 }): http.Server {
  const server = http.createServer({ maxHeaderSize: 8192, requestTimeout: 10_000, headersTimeout: 5_000 }, (req, res) => {
    handle(req, res).catch(err => {
      console.error(`[egress] the inside page failed (${err instanceof Error ? err.message : err})`)
      if (!res.headersSent) send(res, 500, { error: 'Refused' })
      else res.destroy()
    })
  })
  server.maxConnections = limits.connections
  const peers = new Map<string, number>()
  server.on('connection', (sock: Socket) => {
    const from = sock.remoteAddress ?? ''
    const n = peers.get(from) ?? 0
    if (n >= limits.perPeer) { sock.destroy(); return }
    peers.set(from, n + 1)
    sock.once('close', () => { const left = (peers.get(from) ?? 1) - 1; if (left > 0) peers.set(from, left); else peers.delete(from) })
  })
  return server
}
