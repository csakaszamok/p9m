import crypto from 'node:crypto'
import type { ClientRequest } from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import type { Duplex } from 'node:stream'
import Dockerode from 'dockerode'
import { CONNECT_MS, InnerError, type Dial } from './carry'
import { gated, SLICE } from './gate'
import { cameFrom, Held, type Kind } from './ledger'
import { innerFault, limitAnswers } from './limits'
import type { Asked } from './wire'

/**
 * The Docker daemon inside a sandbox. The TLS is done here, with the sandbox's client certificate, over a connection the
 * web carries (carry.ts): the web never sees the keys, nor what is said. The keys come with each question and are kept
 * only by the connections made with them.
 */

/** Longer than the 10 s round over all apps, which so makes no new handshake each time */
const IDLE_MS = 30_000
const KEPT = 4
/** What a connection takes beside what came on it: its TLS, its streams and an http parser (measured: tests/services/inner/crowd.test.ts) */
const CONNECTION = 96 * 1024
/** The longest piece Node reads from a socket at once; TLS gives a quarter of it */
const READ_ON = 64 * 1024
/** The longest a handshake may take, however long the sandbox had to wait for its turns */
const HANDSHAKE_MAX_MS = 30_000

let dial: Dial = name => Promise.reject(new InnerError('no web', name))
/** How a sandbox is reached: set once, at the start (main.ts) */
export function setDial(d: Dial): void { dial = d }

/** One for all connections of an agent: with its own, each would take as much memory again, and as long to make */
const contextOf = (k: Asked['keys']): tls.SecureContext => tls.createSecureContext({ ca: k.ca, cert: k.cert, key: k.key, minVersion: 'TLSv1.2' })

/** The errors of a connection that broke; any other during a handshake is about who answered */
const BROKEN = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ENOTCONN', 'ECANCELED', 'EHOSTUNREACH', 'ENETUNREACH'])

/** A connection on which that sandbox's own Docker has shown its certificate. The dial has its own 5 s; the handshake
 * has what they left of it. paced: it is read on only while its owner has not too much (ledger.ts) */
async function connect(asked: Asked, context: () => tls.SecureContext, signal: AbortSignal, kind: Kind, paced: boolean): Promise<Duplex> {
  const { name } = asked, from = performance.now()
  const raw = await dial(name, signal)
  const held = new Held(asked, () => failed(new InnerError('full', name)), kind)
  let failed = (_: Error) => { raw.destroy() }
  let given: Duplex | undefined
  // Gone, and what it had sent may still wait for its turn
  raw.once('close', () => { if (!given || given.destroyed) held.close() })
  if (raw.destroyed) held.close()
  held.count(CONNECTION, true)
  const slow = gated(asked, raw, held, READ_ON, { soon: !paced })
  raw.on('data', (c: Buffer) => cameFrom(name, c.length))
  return new Promise((resolve, reject) => {
    const settled = () => { clearTimeout(timer); signal.removeEventListener('abort', dropped) }
    failed = err => { settled(); socket?.destroy(); raw.destroy(); reject(err) }
    const dropped = () => failed(signal.reason as Error)
    // The time it waits for its turn is not its Docker's
    const late = () => {
      if (slow.waits && performance.now() - from < HANDSHAKE_MAX_MS) timer = setTimeout(late, 500)
      else failed(new InnerError('timeout', name))
    }
    let timer = setTimeout(late, Math.max(0, CONNECT_MS - (performance.now() - from)))
    let socket: tls.TLSSocket | undefined
    if (signal.aborted) return dropped()
    signal.addEventListener('abort', dropped, { once: true })
    try {
      // Gated on both sides of TLS: a record may have one byte, and a full one has four slices
      const o: tls.ConnectionOptions & { highWaterMark: number } = {
        socket: slow, secureContext: context(), servername: name, rejectUnauthorized: true, highWaterMark: SLICE,
      }
      socket = tls.connect(o)
    } catch (err) { return failed(innerFault(name, 'refused', err)) } // its key files are no keys
    const s = socket
    // Stays for its whole life: between two questions nobody else may be listening
    s.on('error', (err: NodeJS.ErrnoException) => failed(innerFault(name, BROKEN.has(String(err.code)) ? 'refused' : 'tls', err)))
    s.once('close', () => failed(innerFault(name, 'refused', null)))
    s.once('secureConnect', () => {
      settled()
      const g = given = gated(asked, s, held, READ_ON / 4, { soon: !paced, under: slow })
      g.on('error', () => {})
      g.once('close', () => held.close())
      if (paced) held.paced(on => slow.stop(on))
      resolve(g)
    })
  })
}

/** What comes between two questions is an answer to none */
function unasked(this: Duplex): void { this.destroy() }

/** One sandbox's connections: kept for the next question, or each for one use */
class InnerAgent extends https.Agent {
  private readonly over = new AbortController()
  private retired = false
  private open = 0
  private context: tls.SecureContext | undefined
  /** When each kept one goes. Not the agent's own timeout: the other end can set that back by sending something */
  private readonly idle = new WeakMap<Duplex, ReturnType<typeof setTimeout>>()
  constructor(private readonly asked: Asked, private readonly keep: boolean, private readonly paced = false) {
    super(keep ? { keepAlive: true, maxFreeSockets: KEPT } : { keepAlive: false })
  }
  override createConnection(_options: unknown, cb?: (err: Error | null, socket: Duplex) => void): undefined {
    const none = undefined as unknown as Duplex, { signal } = this.over
    this.open++
    void connect(this.asked, () => this.context ??= contextOf(this.asked.keys), signal, this.keep ? 'lists' : 'flows', this.paced).then(s => {
      s.once('close', () => this.less())
      if (!signal.aborted) return cb!(null, s)
      s.destroy()
      cb!(signal.reason as Error, none)
    }, (err: Error) => { cb!(err, none); this.less() })
  }
  /** With its last connection its keys go too, also of a question that came after the sandbox had gone */
  private less(): void {
    if (!--this.open && pools.get(this.asked.name)?.agent === this) pools.delete(this.asked.name)
  }
  /** Whether to keep it: Node reads the answer, though its types do not say so */
  override keepSocketAlive(socket: Duplex): boolean {
    if (this.retired || super.keepSocketAlive(socket) as unknown === false) return false
    if (!this.idle.has(socket)) socket.once('close', () => clearTimeout(this.idle.get(socket)))
    this.idle.set(socket, setTimeout(() => socket.destroy(), IDLE_MS))
    socket.on('data', unasked).resume()
    return true
  }
  override reuseSocket(socket: Duplex, req: ClientRequest): void {
    clearTimeout(this.idle.get(socket))
    socket.off('data', unasked)
    super.reuseSocket(socket, req)
  }
  dropIdle(): void {
    for (const list of Object.values(this.freeSockets)) for (const s of [...list ?? []]) s.destroy()
  }
  /** Its questions under way go on, nothing of it is kept after them */
  retire(): void {
    this.retired = true
    this.dropIdle()
  }
  /** Every connection of it, those still being made too */
  drop(): void {
    const why = new InnerError('refused', this.asked.name)
    this.over.abort(why)
    // With that as their error, or a question on one would be asked again (limits.ts)
    for (const list of Object.values(this.sockets)) for (const s of [...list ?? []]) s.destroy(why)
    this.destroy()
  }
}

const hashOf = (k: Asked['keys']): string => crypto.createHash('sha256').update(JSON.stringify([k.ca, k.cert, k.key])).digest('hex')

/** By name, for the keys it was last asked with: a connection made with others is never used again */
const pools = new Map<string, { hash: string; agent: InnerAgent }>()
function poolOf(asked: Asked): InnerAgent {
  const pool = pools.get(asked.name), hash = hashOf(asked.keys)
  if (pool?.hash === hash) return pool.agent
  pool?.agent.retire()
  const agent = new InnerAgent(asked, true)
  pools.set(asked.name, { hash, agent })
  return agent
}

const client = (asked: Asked, agent: () => https.Agent, stale: () => void, o?: { maxBytes?: number; kind?: 'lists' | 'apps' }): Dockerode =>
  limitAnswers(new Dockerode({ host: asked.name, port: 2376, protocol: 'https' }), asked, { agent, stale }, o)

/** For lists: connections are kept and used again. maxBytes: of an answer, when less than ANSWER_MAX will do; kind: apps for the rounds over them, whose room is their own (ledger.ts) */
export function innerDocker(asked: Asked, o: { maxBytes?: number; kind?: 'lists' | 'apps' } = {}): Dockerode {
  return client(asked, () => poolOf(asked), () => pools.get(asked.name)?.agent.dropIdle(), o)
}

/** For a stream: a connection of its own, no end in time once it has begun. paced: it can wait, as a log can and a terminal cannot */
export function innerStream(asked: Asked, { paced = false } = {}): Dockerode {
  const agent = new InnerAgent(asked, false, paced)
  return client(asked, () => agent, () => {})
}

/** How many sandboxes' keys are here now */
export const poolsNow = (): number => pools.size

/** Its kept connections end, and the questions on them: its keys are new, or it stops. Its streams are the server's to end */
export function dropPool(name: string): void {
  const pool = pools.get(name)
  pools.delete(name)
  pool?.agent.drop()
}
