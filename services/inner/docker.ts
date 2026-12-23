import crypto from 'node:crypto'
import type { ClientRequest } from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import type { Duplex } from 'node:stream'
import Dockerode from 'dockerode'
import { CONNECT_MS, InnerError, type Dial } from './carry'
import { gated, SLICE } from './gate'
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

let dial: Dial = name => Promise.reject(new InnerError('no web', name))
/** How a sandbox is reached: set once, at the start (main.ts) */
export function setDial(d: Dial): void { dial = d }

/** The errors of a connection that broke; any other during a handshake is about who answered */
const BROKEN = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ENOTCONN', 'ECANCELED', 'EHOSTUNREACH', 'ENETUNREACH'])

/** A connection on which that sandbox's own Docker has shown its certificate. The dial has its own 5 s; the handshake
 * has what they left of it */
async function connect({ name, keys }: Asked, signal: AbortSignal): Promise<Duplex> {
  const from = performance.now()
  const raw = await dial(name, signal)
  return new Promise((resolve, reject) => {
    const settled = () => { clearTimeout(timer); signal.removeEventListener('abort', dropped) }
    const failed = (err: Error) => { settled(); socket?.destroy(); raw.destroy(); reject(err) }
    const dropped = () => failed(signal.reason as Error)
    const timer = setTimeout(() => failed(new InnerError('timeout', name)), Math.max(0, CONNECT_MS - (performance.now() - from)))
    let socket: tls.TLSSocket | undefined
    if (signal.aborted) return dropped()
    signal.addEventListener('abort', dropped, { once: true })
    try {
      // Gated on both sides of TLS: a record may have one byte, and a full one has four slices
      const o: tls.ConnectionOptions & { highWaterMark: number } = {
        socket: gated(name, raw), ca: keys.ca, cert: keys.cert, key: keys.key, servername: name, minVersion: 'TLSv1.2', rejectUnauthorized: true, highWaterMark: SLICE,
      }
      socket = tls.connect(o)
    } catch (err) { return failed(innerFault(name, 'refused', err)) } // its key files are no keys
    const s = socket
    // Stays for its whole life: between two questions nobody else may be listening
    s.on('error', (err: NodeJS.ErrnoException) => failed(innerFault(name, BROKEN.has(String(err.code)) ? 'refused' : 'tls', err)))
    s.once('close', () => failed(innerFault(name, 'refused', null)))
    s.once('secureConnect', () => {
      settled()
      const g = gated(name, s)
      g.on('error', () => {})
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
  /** When each kept one goes. Not the agent's own timeout: the other end can set that back by sending something */
  private readonly idle = new WeakMap<Duplex, ReturnType<typeof setTimeout>>()
  constructor(private readonly asked: Asked, private readonly keep: boolean) {
    super(keep ? { keepAlive: true, maxFreeSockets: KEPT } : { keepAlive: false })
  }
  override createConnection(_options: unknown, cb?: (err: Error | null, socket: Duplex) => void): undefined {
    const none = undefined as unknown as Duplex, { signal } = this.over
    void connect(this.asked, signal).then(s => {
      if (!signal.aborted) return cb!(null, s)
      s.destroy()
      cb!(signal.reason as Error, none)
    }, (err: Error) => cb!(err, none))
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

const client = (name: string, agent: () => https.Agent, stale: () => void, maxBytes?: number): Dockerode =>
  limitAnswers(new Dockerode({ host: name, port: 2376, protocol: 'https' }), name, { agent, stale }, maxBytes)

/** For lists: connections are kept and used again. maxBytes: of an answer, when less than ANSWER_MAX will do */
export function innerDocker(asked: Asked, o: { maxBytes?: number } = {}): Dockerode {
  return client(asked.name, () => poolOf(asked), () => pools.get(asked.name)?.agent.dropIdle(), o.maxBytes)
}

/** For a stream: a connection of its own, no end in time once it has begun */
export function innerStream(asked: Asked): Dockerode {
  const agent = new InnerAgent(asked, false)
  return client(asked.name, () => agent, () => {})
}

/** Its kept connections end, and the questions on them: its keys are new, or it stops. Its streams are the server's to end */
export function dropPool(name: string): void {
  const pool = pools.get(name)
  pools.delete(name)
  pool?.agent.drop()
}
