import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import path from 'node:path'
import { LoginDownError } from '../login/client'
import type { InvitesApi } from '../login/invites'
import { invitePageHtml } from '../ui/invitePage'
import { CODE, COMMAND_OVER, COMMAND_TOO_MANY, OVER, TOO_MANY } from './answer'
import { projectTar } from './project'
import { readProxyHeader } from './proxyHeader'

/**
 * p9m-invite: the one thing a device without a certificate reaches while nobody else gets in without one. The page of an
 * invitation link, and the certificate, once (ui/invite.js); and the .p9m folder of a project, to the command that the
 * console gave (link.ts). It holds no secret and knows no session. It listens only while one of these is open. One request per connection, and few of them: whoever asks may be anybody.
 */

export interface Limits {
  /** Open at once: from one address, and from all, where the one that takes the longest to ask makes room for the next */
  perAddress: number
  connections: number
  /** Requests of one address in a minute. The page takes seven, and an office is behind one address */
  perMinute: number
  /** The whole request must be there after this long */
  requestMs: number
  /** And the answer sent: making the keys takes a while, and others may be before it */
  answerMs: number
}
export const LIMITS: Limits = { perAddress: 10, connections: 100, perMinute: 120, requestMs: 10_000, answerMs: 45_000 }
const MAX_BODY = 1024
const MAX_HEADERS = 16 * 1024
const MINUTE_MS = 60_000

const FILES: Record<string, string> = { 'style.css': 'text/css', 'panel.js': 'text/javascript', 'invite.js': 'text/javascript', 'logo.svg': 'image/svg+xml' }

const SAFE = {
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY', 'referrer-policy': 'no-referrer',
  'content-security-policy': "script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
}
/** A phone may drop the page while its Settings app is open, and by then this may not listen any more: the browser has it
 * still, and in it what the link gave (sessionStorage). The certificate's answer itself is never kept */
const KEPT = 'private, max-age=3600'

/** Who counts as one: an IPv6 network of a home or a phone has a /64 */
export function sameOne(address: string): string {
  if (!address.includes(':')) return address
  const [head, tail] = address.toLowerCase().split('::')
  const groups = (s: string | undefined) => s ? s.split(':') : []
  const a = groups(head), b = groups(tail)
  return [...a, ...Array<string>(tail === undefined ? 0 : Math.max(0, 8 - a.length - b.length)).fill('0'), ...b].slice(0, 4).map(g => g.replace(/^0+(?=.)/, '')).join(':')
}

/** The body; null when it is larger than a code needs */
function bodyOf(req: http.IncomingMessage): Promise<string | null> {
  return new Promise((resolve, reject) => {
    let text = ''
    req.setEncoding('utf8')
    req.on('data', (c: string) => { if (text.length <= MAX_BODY) text += c })
    req.on('end', () => resolve(text.length > MAX_BODY ? null : text))
    req.on('error', reject)
    req.on('close', () => reject(new Error('gone')))
  })
}
function codeIn(text: string): string | null {
  try {
    const { code } = (JSON.parse(text) ?? {}) as { code?: unknown }
    return typeof code === 'string' && CODE.test(code) ? code : null
  } catch { return null }
}

export interface Door {
  /** Whether it is to listen. Off ends what is open, but for an answer under way: the last one took the invitation itself */
  set(open: boolean): Promise<void>
  /** Where it listens; null: nowhere */
  port(): number | null
}

export function createDoor(o: { invites: InvitesApi; port: number; host?: string; ui?: string; limits?: Partial<Limits>; now?: () => number }): Door {
  const limits = { ...LIMITS, ...o.limits }
  const now = o.now ?? (() => performance.now())
  const ui = o.ui ?? path.join(process.cwd(), 'ui')
  const files = new Map<string, { type: string; body: Buffer }>(Object.entries(FILES).map(([name, type]) => [`/assets/${name}`, { type, body: fs.readFileSync(path.join(ui, name)) }]))
  files.set('/invite', { type: 'text/html; charset=utf-8', body: Buffer.from(invitePageHtml()) })

  /** Every connection there is, and whose. answering: its request is whole */
  const open = new Map<net.Socket, { address: string; one: string; answering: boolean; late: NodeJS.Timeout }>()
  let asked = new Map<string, number>(), since = now()

  function tooOften(one: string): boolean {
    if (now() - since >= MINUTE_MS) { asked = new Map(); since = now() }
    const n = (asked.get(one) ?? 0) + 1
    asked.set(one, n)
    return n > limits.perMinute
  }

  function send(res: http.ServerResponse, status: number, type: string, body: string | Buffer, cache: string): void {
    res.writeHead(status, { ...SAFE, 'content-type': type, 'content-length': Buffer.byteLength(body), 'cache-control': cache, connection: 'close' })
    res.end(res.req.method === 'HEAD' ? undefined : body)
  }
  const json = (res: http.ServerResponse, status: number, body: unknown) => send(res, status, 'application/json', JSON.stringify(body), 'no-store')

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const at = open.get(req.socket)
    if (!at) { req.socket.destroy(); return }
    const url = (req.url ?? '').split('?')[0]
    const text = req.method === 'POST' ? await bodyOf(req) : ''
    clearTimeout(at.late)
    at.answering = true
    at.late = setTimeout(() => req.socket.destroy(), limits.answerMs)
    if (tooOften(at.one)) return json(res, 429, { error: 'Too many requests from your network. Try again in a minute.' })
    const file = req.method === 'GET' || req.method === 'HEAD' ? files.get(url) : undefined
    if (file) return send(res, 200, file.type, file.body, KEPT)
    if (req.method === 'POST' && url === '/project') {
      const code = new URLSearchParams(text ?? '').get('code') ?? ''
      const r = CODE.test(code) ? await o.invites.call('project', { code, address: at.address }) : null
      if (r && !('error' in r)) return send(res, 200, 'application/x-tar', projectTar(r), 'no-store')
      console.log(`[invite] ${at.address}: ${r ? 'as many certificates as a user may have' : 'a command that is over'}`)
      return send(res, r ? r.status : 410, 'text/plain; charset=utf-8', `${r ? COMMAND_TOO_MANY : COMMAND_OVER}\n`, 'no-store')
    }
    if (req.method !== 'POST' || (url !== '/invite' && url !== '/invite/look')) return send(res, 404, 'text/plain', 'Not Found', 'no-store')
    // A page of another site can send no JSON without asking first, and nobody here says yes
    if (!/^application\/json\b/i.test(req.headers['content-type'] ?? '')) return json(res, 415, { error: 'Send JSON' })
    const code = text === null ? null : codeIn(text)
    if (code === null) return json(res, 410, { error: OVER })
    if (url === '/invite/look') {
      const i = await o.invites.call('look', { code })
      return i ? json(res, 200, i) : json(res, 410, { error: OVER })
    }
    const r = await o.invites.call('use', { code, address: at.address })
    if (r && !('error' in r)) return json(res, 201, r)
    console.log(`[invite] ${at.address}: ${r ? 'as many certificates as a user may have' : 'a link that is over'}`)
    return r ? json(res, r.status, { error: TOO_MANY }) : json(res, 410, { error: OVER })
  }

  // It listens nowhere itself: it gets each connection once the address in front of it is read
  const web = http.createServer({ maxHeaderSize: MAX_HEADERS, keepAliveTimeout: 1 }, (req, res) => {
    void handle(req, res).catch(err => {
      if (res.headersSent || req.socket.destroyed) { req.socket.destroy(); return }
      if (!(err instanceof LoginDownError)) console.error('[invite]', err instanceof Error ? err.message : err)
      json(res, 503, { error: 'The server is not ready just now. Try again in a minute.' })
    })
  })
  web.maxRequestsPerSocket = 1
  web.on('clientError', (_err, socket) => { socket.destroy() })

  async function take(socket: net.Socket): Promise<void> {
    socket.on('error', () => {})
    const at = { address: '', one: '', answering: false, late: setTimeout(() => socket.destroy(), limits.requestMs) }
    open.set(socket, at)
    socket.once('close', () => { clearTimeout(at.late); open.delete(socket) })
    if (open.size > limits.connections) {
      const slow = [...open].find(([s, v]) => s !== socket && !v.answering)?.[0] ?? socket
      open.delete(slow)
      slow.destroy()
      if (slow === socket) return
    }
    const address = await readProxyHeader(socket)
    if (address === null || socket.destroyed) { socket.destroy(); return }
    at.address = address
    at.one = sameOne(address)
    if ([...open.values()].filter(v => v.one === at.one).length > limits.perAddress) { socket.destroy(); return }
    web.emit('connection', socket)
    socket.resume()
  }

  let listening: net.Server | null = null
  /** One at a time */
  let last: Promise<void> = Promise.resolve()
  function on(): Promise<void> {
    if (listening) return Promise.resolve()
    const server = net.createServer({ allowHalfOpen: true, noDelay: true }, s => { void take(s) })
    return new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(o.port, o.host, () => {
        server.off('error', reject)
        server.on('error', err => console.error('[invite]', err.message))
        listening = server
        console.log('[invite] an invitation is open: listening')
        resolve()
      })
    })
  }
  function off(): Promise<void> {
    if (!listening) return Promise.resolve()
    const server = listening
    listening = null
    // Not waited for: an answer under way has its own end
    server.close()
    for (const [socket, at] of open) if (!at.answering) socket.destroy()
    console.log('[invite] no invitation is open: not listening')
    return Promise.resolve()
  }

  return {
    set: to => {
      const next = last.then(() => to ? on() : off())
      last = next.catch(() => {})
      return next
    },
    port: () => (listening?.address() as net.AddressInfo | undefined)?.port ?? null,
  }
}
