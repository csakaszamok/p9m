import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import { object, type Check } from '../executor/schema'
import { bodyLimit, CallRefused, MAX_BODY, ProofRefused, type LoginApi, type LoginOps } from './ops'
import type { ForGateway, ForGatewayApi } from './forGateway'
import type { InvitesApi, InvitesOps } from './invites'
import { FOR_GATEWAY_SCHEMAS, INVITES_SCHEMAS, LOGIN_SCHEMAS, MAX_CERTIFICATE } from './wire'

/**
 * The login service's sockets: the web's (POST /v1/<call> with JSON), the admin scripts' (their proof, nothing else),
 * p9m-invite's (what an invitation link gives, nothing else) and p9m-gateway's (whether a certificate counts). Whoever
 * asks may be hostile: each call's arguments have a schema, a connection that is slow or silent is closed, and no answer
 * or log line holds a value that was sent.
 */

export { MAX_BODY }

export interface Limits {
  /** A request's headers, and all of it, must be there after this long; so must the first one of a connection */
  headersMs: number
  requestMs: number
  /** Nothing sent or read for this long, an answer that is being worked on too (the provider takes up to 30 s) */
  idleMs: number
  /** Between two calls; the client leaves earlier (client.ts), so that no call meets a closing connection */
  keepAliveMs: number
  /** Open at once; one more is closed. More than the web's client has */
  connections: number
  /** Calls under way at once, however they came; one more is a 503. Those that wait for the provider have fewer, so they leave room */
  calls: number
  oidcCalls: number
  /** Requests of one connection that wait for their answer: more, and it is closed. The client sends one at a time */
  waiting: number
  /** At the stop: calls under way have this long to end */
  stopMs: number
}
export const LIMITS: Limits = { headersMs: 5_000, requestMs: 10_000, idleMs: 60_000, keepAliveMs: 10_000, connections: 256, calls: 256, oidcCalls: 32, waiting: 64, stopMs: 3_000 }

type Closing = { close(): Promise<void> }

const OP_PATH = /^\/v1\/([A-Za-z]+(?:\.[A-Za-z]+)?)$/

/** A request's headers at most: everything of a call is in its body */
const MAX_HEADERS = 4096

class TooLarge extends Error {}
class TooMany extends Error {}
/** Whoever asked went away, or took too long: nobody is there to answer */
class Gone extends Error {}

/** The body; past max the rest is read and dropped, so that the answer still arrives */
function readBody(req: http.IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    let chunks: Buffer[] = []
    let size = 0
    const over = () => { chunks = []; reject(new TooLarge()) }
    req.on('data', (c: Buffer) => { size += c.length; if (size > max) over(); else chunks.push(c) })
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => reject(new Gone()))
    req.on('close', () => reject(new Gone()))
    if (Number(req.headers['content-length']) > max) over()
  })
}

/** Every text in what was sent, at any depth */
function textsIn(v: unknown): string[] {
  if (typeof v === 'string') return v ? [v] : []
  return typeof v === 'object' && v !== null ? Object.values(v).flatMap(textsIn) : []
}

/** What broke, for the log: without the error's words when they repeat what was given */
function logFailure(op: string, err: unknown, args: unknown): void {
  const e = err instanceof Error ? err : new Error('not an error')
  const code = (e as NodeJS.ErrnoException).code ?? ((e.cause as NodeJS.ErrnoException | undefined)?.code)
  const said = textsIn(args)
  const clean = (s: string) => !said.some(t => s.includes(t))
  const at = (e.stack ?? '').split('\n').filter(l => /^\s+at /.test(l)).slice(0, 4).map(l => l.trim()).join(' ')
  console.error([`[login] ${op} failed: ${e.name}`, typeof code === 'string' ? `(${code})` : '', clean(e.message) ? `: ${e.message}` : '', clean(at) ? at : ''].filter(Boolean).join(' '))
}

/**
 * Throws when a socket is in use: another process of the same volumes. Taking its socket away, or its key, would leave
 * it running with proofs that nobody takes. Nobody there, or a dead process's file: fine.
 */
export function refuseIfAnswered(at: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = net.connect(at)
    s.once('connect', () => { s.destroy(); reject(new Error(`another p9m-login answers on ${at}: stop it first`)) })
    s.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') resolve()
      else reject(new Error(`cannot tell whether another p9m-login answers on ${at} (${err.code})`))
    })
  })
}

interface Op { check: Check<unknown>; max: number; run(args: unknown): Promise<unknown> }

async function listen(o: { path: string; mode: number; limits: Limits }, find: (op: string) => Op | null): Promise<Closing> {
  const { limits } = o
  let closing: Promise<void> | null = null
  // Counted until the work itself ends: a connection that closes stops nothing in the core
  let calls = 0, oidcCalls = 0
  const waiting = new WeakMap<net.Socket, number>()

  async function run(name: string, op: Op, args: unknown): Promise<unknown> {
    const oidc = name.startsWith('oidc.')
    if (calls >= limits.calls || (oidc && oidcCalls >= limits.oidcCalls)) throw new TooMany()
    calls++
    if (oidc) oidcCalls++
    try { return await op.run(args) } finally {
      calls--
      if (oidc) oidcCalls--
    }
  }

  /** Node takes requests off a connection before the ones in front are answered: without a limit they pile up */
  function hasRoom(req: http.IncomingMessage, res: http.ServerResponse): boolean {
    const s = req.socket
    if (s.destroyed) return false
    const n = (waiting.get(s) ?? 0) + 1
    if (n > limits.waiting) { s.destroy(); return false }
    waiting.set(s, n)
    res.once('close', () => waiting.set(s, waiting.get(s)! - 1))
    return true
  }

  function answer(res: http.ServerResponse, status: number, body?: unknown): void {
    const text = body === undefined ? '' : JSON.stringify(body)
    res.writeHead(status, {
      'content-length': Buffer.byteLength(text), ...(text ? { 'content-type': 'application/json' } : {}), ...(closing || status === 503 ? { connection: 'close' } : {}),
    })
    res.end(text)
  }

  async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!hasRoom(req, res)) return
    // The path as it was sent: no query, and nothing that only comes to a call's name
    const name = req.method === 'POST' ? OP_PATH.exec(req.url ?? '')?.[1] : undefined
    const op = name === undefined ? null : find(name)
    if (!name || !op) { req.resume(); return answer(res, 404) }
    let args: unknown
    try {
      const text = await readBody(req, op.max)
      try { args = text ? JSON.parse(text) : {} } catch { throw new CallRefused('body: not JSON') }
      const shape = op.check(args, 'args')
      if (!shape.ok) throw new CallRefused(shape.rule)
      answer(res, 200, await run(name, op, shape.value) ?? null)
    } catch (err) {
      if (err instanceof Gone) return
      if (err instanceof TooLarge) return answer(res, 413)
      if (err instanceof TooMany) return answer(res, 503)
      if (err instanceof ProofRefused) return answer(res, 401, { why: err.why })
      if (err instanceof CallRefused) return answer(res, 400, { rule: err.message })
      logFailure(name, err, args)
      answer(res, 500)
    }
  }

  const server = http.createServer({
    headersTimeout: limits.headersMs, requestTimeout: limits.requestMs, keepAliveTimeout: limits.keepAliveMs,
    maxHeaderSize: MAX_HEADERS, connectionsCheckingInterval: Math.min(1000, limits.headersMs),
  }, (req, res) => { void handle(req, res) })
  server.timeout = limits.idleMs
  server.maxConnections = limits.connections
  // Not HTTP, or not there in time: no answer
  server.on('clientError', (_err, socket) => { socket.destroy() })

  const pipe = process.platform === 'win32' && o.path.startsWith('\\\\')
  if (!pipe) {
    // An earlier run's, killed before it could take it away
    const old = fs.lstatSync(o.path, { throwIfNoEntry: false })
    if (old && !old.isSocket()) throw new Error(`${o.path} is there and is not a socket`)
    await refuseIfAnswered(o.path)
    if (old) fs.unlinkSync(o.path)
  }
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(o.path, () => { server.off('error', reject); resolve() }) })
  // Without a listener an error of the socket would end the process
  server.on('error', err => console.error(`[login] ${o.path}: ${err.message}`))
  if (!pipe) fs.chmodSync(o.path, o.mode)

  return {
    close: () => closing ??= new Promise<void>(resolve => {
      const late = setTimeout(() => server.closeAllConnections(), limits.stopMs)
      server.close(() => { clearTimeout(late); resolve() })
    }),
  }
}

/** The web's socket. Open to every user: only the web mounts its volume, whichever user it runs as */
export function startLoginServer(o: { path: string; core: LoginApi; limits?: Partial<Limits> }): Promise<Closing> {
  return listen({ path: o.path, mode: 0o666, limits: { ...LIMITS, ...o.limits } }, op => Object.hasOwn(LOGIN_SCHEMAS, op) ? {
    check: LOGIN_SCHEMAS[op as keyof LoginOps], max: bodyLimit(op), run: args => o.core.call(op as keyof LoginOps, args as never),
  } : null)
}

/** The scripts' socket: POST /v1/scriptProof → { proof }; nothing else */
export function startScriptProofServer(o: { path: string; proof: () => string; limits?: Partial<Limits> }): Promise<Closing> {
  const nothing = object<{}>({})
  return listen({ path: o.path, mode: 0o600, limits: { ...LIMITS, ...o.limits } }, op => op === 'scriptProof' ? {
    check: nothing, max: 1024, run: async () => ({ proof: o.proof() }),
  } : null)
}

/** p9m-invite's socket: only it mounts its volume, and it is what anybody on the internet talks to */
export function startInvitesServer(o: { path: string; invites: InvitesApi; limits?: Partial<Limits> }): Promise<Closing> {
  return listen({ path: o.path, mode: 0o666, limits: { ...LIMITS, connections: 32, calls: 32, ...o.limits } }, op => Object.hasOwn(INVITES_SCHEMAS, op) ? {
    check: INVITES_SCHEMAS[op as keyof InvitesOps], max: 1024, run: args => o.invites.call(op as keyof InvitesOps, args as never),
  } : null)
}

/** p9m-gateway's socket: only it mounts its volume, and strangers talk to it too, in the strict mode as far as the TLS handshake */
export function startForGatewayServer(o: { path: string; api: ForGatewayApi; limits?: Partial<Limits> }): Promise<Closing> {
  return listen({ path: o.path, mode: 0o666, limits: { ...LIMITS, connections: 32, calls: 32, ...o.limits } }, op => Object.hasOwn(FOR_GATEWAY_SCHEMAS, op) ? {
    check: FOR_GATEWAY_SCHEMAS[op as keyof ForGateway], max: MAX_CERTIFICATE + 1024, run: args => o.api.call(op as keyof ForGateway, args as never),
  } : null)
}
