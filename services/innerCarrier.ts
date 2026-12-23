import { setMaxListeners } from 'node:events'
import net, { type Socket } from 'node:net'
import { pipeline, type Duplex } from 'node:stream'
import { openInner } from './inner/open'
import { SANDBOX_NAME } from './sandboxPaths'

/**
 * The web's side of the connections to the sandboxes' Docker (services/inner/carry.ts): p9m-inner speaks TLS
 * with them and has no network, so the web connects for it and copies bytes it cannot read. Only to this one port, and
 * only of a sandbox that is there, whatever it asks for.
 */

const DOCKER_PORT = 2376
const CONNECT_MS = 5_000
/**
 * Between two tries to open the control connection: doubled each time, from the first to the last. A reader that had to
 * end is there again within two seconds, and is not to wait for this
 */
const FIRST_MS = 100, LAST_MS = 400
/** Away for so long, it is said: not for a start a little before the reader's */
const AWAY_MS = 3_000
/** How long a connection stays when one side of it has ended */
const HALF_CLOSED_MS = 30_000
const LINE_MAX = 512
const ID = /^[0-9a-f]{32}$/

/** What the reader asks for in one line; null: not of its form */
function parse(line: string): { id: string; name: string } | null {
  try {
    const { id, name, ...more } = JSON.parse(line) as Record<string, unknown>
    if (typeof id === 'string' && ID.test(id) && typeof name === 'string' && !Object.keys(more).length) return { id, name }
  } catch { /* below */ }
  return null
}

/** null once it is connected, else why not */
function connected(s: Socket): Promise<string | null> {
  return new Promise(resolve => {
    const timer = setTimeout(() => resolve('ETIMEDOUT'), CONNECT_MS)
    const say = (why: string | null) => { clearTimeout(timer); resolve(why) }
    s.once('connect', () => say(null))
    s.once('error', (err: NodeJS.ErrnoException) => say(err.code ?? 'ERROR'))
    s.once('close', () => say('CLOSED'))
  })
}

/** Bytes both ways, no faster than the slower side reads; either one's failure ends both */
function copy(a: Duplex, b: Duplex): void {
  let half: ReturnType<typeof setTimeout> | null = null
  const gone = () => a.destroyed && b.destroyed
  const oneWayDone = () => { if (!gone()) half ??= setTimeout(() => { a.destroy(); b.destroy() }, HALF_CLOSED_MS).unref() }
  // Each pipeline listens to both, more than Node takes for right
  for (const s of [a, b]) s.setMaxListeners(30).once('close', () => { if (gone() && half) clearTimeout(half) })
  pipeline(a, b, oneWayDone)
  pipeline(b, a, oneWayDone)
}

/** Where p9m-inner takes them */
export const CARRY_SOCKET = (env: NodeJS.ProcessEnv = process.env): string => env.P9M_INNER_CARRY ?? '/run/p9m-inner-carry/carry.sock'

export function startInnerCarrier(o: { socketPath: string; connect?: (host: string, port: number) => Socket; known: (name: string) => boolean }): { stop(): void } {
  const connect = o.connect ?? ((host, port) => net.connect({ host, port, allowHalfOpen: true }))
  const open = new Set<Duplex>()
  const over = new AbortController()
  setMaxListeners(0, over.signal)
  let timer: ReturnType<typeof setTimeout> | null = null
  let wait = FIRST_MS, awayFrom = Date.now()
  let said = false

  /** Closed at the web's end; never an error nobody listens for */
  function hold<T extends Duplex>(s: T): T {
    s.on('error', () => {})
    open.add(s)
    s.once('close', () => open.delete(s))
    if (over.signal.aborted) s.destroy()
    return s
  }
  const isKnown = (name: string) => { try { return SANDBOX_NAME.test(name) && o.known(name) } catch { return false } }

  async function carry({ id, name }: { id: string; name: string }): Promise<void> {
    const tell = async (error: string) => { (await openInner(o.socketPath, 'inner.carry', { id, error }, over.signal))?.destroy() }
    if (!isKnown(name)) return tell('UNKNOWN')
    const docker = hold(connect(name, DOCKER_PORT))
    try {
      const why = await connected(docker)
      if (why) { docker.destroy(); return await tell(why) }
      // A key press is sent as it comes; a sandbox that is gone without a word is noticed
      docker.setNoDelay(true).setKeepAlive(true, 30_000)
      const way = await openInner(o.socketPath, 'inner.carry', { id }, over.signal)
      // Nobody waits for it any more
      if (!way) return void docker.destroy()
      copy(docker, hold(way))
    } catch (err) {
      docker.destroy()
      throw err
    }
  }

  /** Until it ends: each line carried out, the first bad one ends it */
  function listen(c: Duplex): Promise<void> {
    return new Promise(resolve => {
      let rest = Buffer.alloc(0)
      c.once('close', () => resolve())
      c.once('end', () => c.destroy())
      c.on('data', (chunk: Buffer) => {
        rest = Buffer.concat([rest, chunk])
        for (let at = rest.indexOf(10); at >= 0; at = rest.indexOf(10)) {
          const ask = at <= LINE_MAX ? parse(rest.toString('utf8', 0, at)) : null
          if (!ask) return void c.destroy()
          rest = rest.subarray(at + 1)
          // The reader went away meanwhile, or the web stops: whoever asked is gone as well
          void carry(ask).catch(() => {})
        }
        if (rest.length > LINE_MAX) c.destroy()
      })
      if (c.destroyed) resolve()
    })
  }

  async function round(): Promise<void> {
    let why = 'refused'
    let since: number | null = null
    try {
      const c = await openInner(o.socketPath, 'inner.dial', {}, over.signal)
      if (c) {
        since = Date.now()
        said = false
        await listen(hold(c))
        why = 'it ended'
      }
    } catch (err) { why = err instanceof Error ? err.message : String(err) }
    if (over.signal.aborted) return
    if (since !== null) awayFrom = Date.now()
    if (since !== null && Date.now() - since >= AWAY_MS) wait = FIRST_MS
    // Once for each time it is away
    if (Date.now() - awayFrom >= AWAY_MS && !said) { said = true; console.warn(`[inner] no connection to p9m-inner for the sandboxes' Docker (${why}): tried again every ${LAST_MS / 1000} s`) }
    timer = setTimeout(() => void round(), wait)
    wait = Math.min(wait * 2, LAST_MS)
  }
  void round()

  return {
    stop() {
      over.abort()
      if (timer) clearTimeout(timer)
      for (const s of open) s.destroy()
    },
  }
}
