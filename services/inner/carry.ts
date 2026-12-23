import crypto from 'node:crypto'
import net from 'node:net'
import type { Duplex } from 'node:stream'

/**
 * Connections to the sandboxes' Docker, carried by the web: the reader has no network. The web keeps one connection
 * open to it (inner.dial); on it the reader names a sandbox and an id, one line each time. The web connects there and
 * brings that connection back under the id (inner.carry); from then on it only copies bytes. What they say is TLS,
 * checked by the reader: a web that was broken into can cut a connection, not read or change it.
 */

/** A plain connection to <name>:2376, carried by the web. Rejects with InnerError */
export type Dial = (name: string, signal?: AbortSignal) => Promise<Duplex>
/** no web: nobody carries a connection just now; no reader: p9m-inner itself is not there */
export type InnerWhy = 'no web' | 'no reader' | 'timeout' | 'refused' | 'full' | 'tls' | 'too long' | 'too slow'

export const CONNECT_MS = 5_000, PER_SANDBOX = 128, IN_ALL = 2_000
/** How long a connection stays when one side of it has ended */
const HALF_CLOSED_MS = 30_000
/** Lines the web does not read: more than every place there is could ask for */
const UNREAD_MAX = 1024 * 1024

/** As a sandbox's name is (sandboxPaths.ts, which is not for the reader) */
const NAME = /^[a-z0-9][a-z0-9_-]{0,70}$/

const notNow = (name: string) => `Docker in ${name} cannot be reached just now: try again`
const TEXT: Record<InnerWhy, (name: string) => string> = {
  'no web': notNow,
  'no reader': notNow,
  timeout: name => `Docker in ${name} did not answer in ${CONNECT_MS / 1000} s`,
  refused: name => `Docker in ${name} cannot be reached`,
  full: name => `too many connections to Docker in ${name}: try again later`,
  tls: name => `what answered is not Docker in ${name}: its certificate is another one`,
  'too long': () => "the answer of the sandbox's Docker is too large",
  'too slow': () => "the sandbox's Docker took too long to answer",
}

/** A sandbox's Docker could not be asked, and why */
export class InnerError extends Error {
  constructor(readonly why: InnerWhy, name: string) {
    super(TEXT[why](name))
    this.name = 'InnerError'
  }
}

export interface Carry {
  dial: Dial
  /** The web's inner.dial; a new one takes the place of the one before, whose carried connections are ended */
  control(socket: Duplex): void
  /** The web's inner.carry: joined to who waits for id, once; false: nobody does */
  carried(id: string, socket: Duplex | { error: string }): boolean
}

/** One control connection, and how to end what came by it */
interface Session { socket: Duplex; carried: Set<() => void> }
interface Waiting { name: string; until: number; asked: Session | null; join(s: Duplex, by: Session): void; fail(cause: string): void }

export function createCarry(o: { now?: () => number } = {}): Carry {
  const now = o.now ?? Date.now
  let web: Session | null = null
  /** Every dial under way; its key is the id it was last asked for with, a new one for each control connection */
  const waiting = new Map<string, Waiting>()
  const places = new Map<string, number>()
  let all = 0

  /** A place among the sandbox's and all of them, from the dial to the connection's end; what gives it back, once */
  function take(name: string): (() => void) | null {
    const mine = places.get(name) ?? 0
    if (mine >= PER_SANDBOX || all >= IN_ALL) return null
    places.set(name, mine + 1)
    all++
    let held = true
    return () => {
      if (!held) return
      held = false
      all--
      const left = places.get(name)! - 1
      if (left) places.set(name, left); else places.delete(name)
    }
  }

  const newId = () => crypto.randomBytes(16).toString('hex')

  function ask(id: string, w: Waiting, by: Session): void {
    w.asked = by
    by.socket.write(`${JSON.stringify({ id, name: w.name })}\n`)
    if (by.socket.writableLength > UNREAD_MAX) by.socket.destroy()
  }

  function end(s: Session): void {
    if (web === s) web = null
    s.socket.destroy()
    for (const cut of [...s.carried]) cut()
    // Asked for on it and not brought: asked for again on the next one, if that comes in time
    for (const w of waiting.values()) if (w.asked === s) w.asked = null
  }

  function control(socket: Duplex): void {
    const s: Session = { socket, carried: new Set() }
    if (web) end(web)
    web = s
    socket.on('error', () => {})
    socket.once('close', () => end(s))
    // The web has nothing to say here; read, or its end would not be seen
    socket.on('data', () => end(s))
    socket.once('end', () => end(s))
    for (const [old, w] of [...waiting]) {
      const id = newId()
      waiting.delete(old)
      waiting.set(id, w)
      ask(id, w, s)
    }
  }

  const dial: Dial = (name, signal) => new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason as Error)
    if (!NAME.test(name)) return reject(new InnerError('refused', name))
    const free = take(name)
    if (!free) return reject(new InnerError('full', name))

    const over = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', aborted)
      for (const [id, x] of waiting) if (x === w) waiting.delete(id)
    }
    const failed = (err: Error) => { over(); free(); reject(err) }
    const aborted = () => failed(signal!.reason as Error)
    const w: Waiting = {
      name, until: now() + CONNECT_MS, asked: null,
      join(socket, by) {
        over()
        keep(socket, by, free)
        resolve(socket)
      },
      fail(cause) { failed(Object.assign(new InnerError('refused', name), { cause })) },
    }
    const timer = setTimeout(() => failed(new InnerError(w.asked ? 'timeout' : 'no web', name)), CONNECT_MS)
    signal?.addEventListener('abort', aborted, { once: true })
    const id = newId()
    waiting.set(id, w)
    if (web) ask(id, w, web)
  })

  /** A joined connection until its end: its place, and the control connection it goes with */
  function keep(socket: Duplex, by: Session, free: () => void): void {
    let half: ReturnType<typeof setTimeout> | null = null
    const cut = () => {
      if (half) clearTimeout(half)
      by.carried.delete(cut)
      free()
      socket.destroy()
    }
    const halfClosed = () => { half ??= setTimeout(cut, HALF_CLOSED_MS) }
    by.carried.add(cut)
    // The other side's end is the end. TLS takes this over from the socket it runs on, and the http server's sockets stay
    // half open: a sandbox that went away would keep its place for good, as TLS lets neither 'end' nor 'finish' through
    if (socket instanceof net.Socket) socket.allowHalfOpen = false
    socket.on('error', () => {})
    socket.once('end', halfClosed)
    socket.once('finish', halfClosed)
    socket.once('close', cut)
  }

  function carried(id: string, socket: Duplex | { error: string }): boolean {
    const w = waiting.get(id)
    if (!w?.asked || now() >= w.until) return false
    if ('error' in socket) { w.fail(socket.error); return true }
    if (socket.destroyed) return false
    w.join(socket, w.asked)
    return true
  }

  return { dial, control, carried }
}
