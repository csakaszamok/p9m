import type { ClientRequest } from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import type { Duplex } from 'node:stream'
import Dockerode from 'dockerode'
import { hasDocker } from '../../capabilities'
import { NO_DOCKER } from '../../noDocker'
import { readSandboxFile } from '../../sandboxFs'
import { sandboxParent } from '../../sandboxPaths'
import { CONNECT_MS, InnerError, type Dial } from './carry'
import { innerFault, limitAnswers } from './limits'
import { clearPause } from './pace'

/**
 * The Docker daemon inside a sandbox. The executor does the TLS itself, with the sandbox's client certificate, over a
 * connection the web carries (carry.ts): the web never sees the keys, nor what is said.
 */

/** Longer than the 10 s round over all apps, which so makes no new handshake each time */
const IDLE_MS = 30_000
const KEPT = 4

let dial: Dial = name => Promise.reject(new InnerError('no web', name))
/** How a sandbox is reached: set once, at the start (main.ts) */
export function setDial(d: Dial): void { dial = d }

/** Its keys as they are now: read for each new connection, never kept */
function keysOf(name: string): { ca: string; cert: string; key: string } {
  const read = (f: string) => readSandboxFile(`${sandboxParent(name)}/${name}`, `certs/client/${f}`, 64 * 1024)
  try { return { ca: read('ca.pem'), cert: read('cert.pem'), key: read('key.pem') } } catch (err) { throw innerFault(name, 'refused', err) }
}

/** The errors of a connection that broke; any other during a handshake is about who answered */
const BROKEN = new Set(['ECONNRESET', 'EPIPE', 'ETIMEDOUT', 'ENOTCONN', 'ECANCELED', 'EHOSTUNREACH', 'ENETUNREACH'])

/** A connection on which that sandbox's own Docker has shown its certificate. The dial has its own 5 s; the handshake
 * has what they left of it */
async function connect(name: string, signal: AbortSignal): Promise<tls.TLSSocket> {
  const from = performance.now()
  const keys = keysOf(name)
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
      socket = tls.connect({ socket: raw, ...keys, servername: name, minVersion: 'TLSv1.2', rejectUnauthorized: true })
    } catch (err) { return failed(innerFault(name, 'refused', err)) } // its key files are no keys
    const s = socket
    // Stays for its whole life: between two questions nobody else may be listening
    s.on('error', (err: NodeJS.ErrnoException) => failed(innerFault(name, BROKEN.has(String(err.code)) ? 'refused' : 'tls', err)))
    s.once('close', () => failed(innerFault(name, 'refused', null)))
    s.once('secureConnect', () => { settled(); resolve(s) })
  })
}

/** One sandbox's connections: kept for the next question, or each for one use */
class InnerAgent extends https.Agent {
  private readonly over = new AbortController()
  /** When each kept one goes. Not the agent's own timeout: the other end can set that back by sending something */
  private readonly idle = new WeakMap<Duplex, ReturnType<typeof setTimeout>>()
  constructor(private readonly sandbox: string, keep: boolean) {
    super(keep ? { keepAlive: true, maxFreeSockets: KEPT } : { keepAlive: false })
  }
  override createConnection(_options: unknown, cb?: (err: Error | null, socket: Duplex) => void): undefined {
    const none = undefined as unknown as Duplex, { signal } = this.over
    void connect(this.sandbox, signal).then(s => {
      if (!signal.aborted) return cb!(null, s)
      s.destroy()
      cb!(signal.reason as Error, none)
    }, (err: Error) => cb!(err, none))
  }
  /** Whether to keep it: Node reads the answer, though its types do not say so */
  override keepSocketAlive(socket: Duplex): boolean {
    if (super.keepSocketAlive(socket) as unknown === false) return false
    if (!this.idle.has(socket)) socket.once('close', () => clearTimeout(this.idle.get(socket)))
    this.idle.set(socket, setTimeout(() => socket.destroy(), IDLE_MS))
    return true
  }
  override reuseSocket(socket: Duplex, req: ClientRequest): void {
    clearTimeout(this.idle.get(socket))
    super.reuseSocket(socket, req)
  }
  dropIdle(): void {
    for (const list of Object.values(this.freeSockets)) for (const s of [...list ?? []]) s.destroy()
  }
  /** Every connection of it, those still being made too */
  drop(): void {
    const why = new InnerError('refused', this.sandbox)
    this.over.abort(why)
    // With that as their error, or a question on one would be asked again (limits.ts)
    for (const list of Object.values(this.sockets)) for (const s of [...list ?? []]) s.destroy(why)
    this.destroy()
  }
}

const pools = new Map<string, InnerAgent>()
function poolOf(name: string): InnerAgent {
  let pool = pools.get(name)
  if (pool) return pool
  keysOf(name) // throws for a name that is no sandbox: nothing is kept for one
  pools.set(name, pool = new InnerAgent(name, true))
  return pool
}

function client(name: string, agent: () => https.Agent, stale: () => void, maxBytes?: number): Dockerode {
  if (!hasDocker(name)) throw new Error(NO_DOCKER)
  return limitAnswers(new Dockerode({ host: name, port: 2376, protocol: 'https' }), name, { agent, stale }, maxBytes)
}

/** For lists: connections are kept and used again. maxBytes: of an answer, when less than ANSWER_MAX will do. Throws
 * for a sandbox without Docker */
export function innerDocker(name: string, o: { maxBytes?: number } = {}): Dockerode {
  return client(name, () => poolOf(name), () => pools.get(name)?.dropIdle(), o.maxBytes)
}

/** For a stream: a connection of its own, no end in time once it has begun */
export function innerStream(name: string): Dockerode {
  const agent = new InnerAgent(name, false)
  return client(name, () => agent, () => {})
}

/** Its kept connections end, and the questions on them: its keys are new, or it stops. Its streams go on until it ends them */
export function dropInner(name: string): void {
  const pool = pools.get(name)
  pools.delete(name)
  pool?.drop()
  clearPause(name)
}
