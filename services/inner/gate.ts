import { Duplex, type Readable } from 'node:stream'

/**
 * What a sandbox's Docker sends is worth work, and it decides how much. So its bytes come in only here: a slice at a
 * time, one sandbox after another, and between two slices everything else has its turn. What a slice cost, all that was
 * done with it included, its sandbox pays for with three times as long of being left alone; nobody else waits.
 */

export const SLICE = 4096
const TIMES = 3, WAIT_MAX_MS = 60_000
/** How far a sandbox may be behind with that before it waits: an ordinary list costs less, and is read without a pause */
const AHEAD_MS = 30

/** One sandbox's pieces of work, in their order; until: when it has paid for those before */
interface Line { work: Array<() => void>; until: number }
/** The one that had its turn last is the last of them */
const lines = new Map<string, Line>()
let running = false, timer: ReturnType<typeof setTimeout> | undefined
let now: { name: string; line: Line; from: number; cpu: NodeJS.CpuUsage } | null = null
let tell: (name: string | null) => void = () => {}

/** Who is told whose turn it is, null after it (the watchdog) */
export function watchTurns(f: (name: string | null) => void): void { tell = f }

/** Runs work when it is the sandbox's turn. It may throw: that is said, and ends nothing */
export function inTurn(name: string, work: () => void): void {
  let line = lines.get(name)
  if (!line) lines.set(name, line = { work: [], until: 0 })
  line.work.push(work)
  if (running) return
  clearTimeout(timer)
  running = true
  next()
}

/** Whether the sandbox waits because of what it cost before */
export const owes = (name: string): boolean => (lines.get(name)?.until ?? 0) - AHEAD_MS > performance.now()

/** The second runs right after the first and after all the first left to do at once (promises, the stream's own events) */
function next(): void {
  setImmediate(turn)
  setImmediate(paid)
}

function turn(): void {
  const at = performance.now()
  let soonest = Infinity
  for (const [name, line] of lines) {
    const wait = line.until - AHEAD_MS - at
    if (!line.work.length) { if (wait <= 0) lines.delete(name); continue }
    if (wait > 0) { soonest = Math.min(soonest, wait); continue }
    lines.delete(name)
    lines.set(name, line)
    now = { name, line, from: at, cpu: process.cpuUsage() }
    tell(name)
    try { line.work.shift()!() } catch (err) { console.error(`[inner] ${name}: a piece of its answer could not be read:`, err) }
    return
  }
  running = false
  if (soonest < Infinity) timer = setTimeout(() => { if (!running) { running = true; next() } }, Math.ceil(soonest))
}

function paid(): void {
  if (!now) return
  const { line, from, cpu } = now, at = performance.now(), used = process.cpuUsage(cpu)
  now = null
  tell(null)
  // The lesser of the clock's time and the processor's: a busy machine is not the sandbox's doing
  const took = Math.min(at - from, (used.user + used.system) / 1000)
  line.until = Math.min(Math.max(line.until, at) + TIMES * took, at + WAIT_MAX_MS)
  next()
}

/** `inner`'s bytes at the gate's pace. What an http client asks of a socket is here too */
export class Gated extends Duplex {
  private wanted = false
  private queued = false
  private held = false
  private over = false
  private lost: { err?: Error } | null = null
  private quiet: ReturnType<typeof setTimeout> | undefined
  /** http's agent looks at it */
  timeout = 0

  constructor(private readonly sandbox: string, private readonly inner: Duplex) {
    // What is made of its bytes further on has the same limit (an http answer takes it from here)
    super({ allowHalfOpen: false, readableHighWaterMark: SLICE })
    inner.on('readable', () => { this.heard(); this.ask() })
    inner.on('end', () => { this.over = true; this.push(null) })
    inner.on('error', err => { this.broke(err) })
    inner.on('close', () => { this.broke() })
  }

  /** It is gone, and what it had sent before may still wait for its turn: an answer that was whole stays whole */
  private broke(err?: Error): void {
    if (this.over || this.destroyed) return
    this.lost ??= {}
    this.lost.err ??= err
    if (this.inner.readableLength) return this.ask()
    this.over = true
    const ended = (this.inner as Duplex & { _readableState: { ended: boolean } })._readableState.ended
    if (ended && !this.lost.err) this.push(null); else this.destroy(this.lost.err)
  }

  /** Nothing more is read while it is held: whoever its bytes are for is behind */
  hold(on: boolean): void {
    this.held = on
    if (!on) this.ask()
  }

  override _read(): void { this.wanted = true; this.ask() }

  private ask(): void {
    if (!this.wanted || this.held || this.queued || this.over || this.destroyed) return
    // Empty: this makes it tell when there is more, or that it ended
    if (!this.inner.readableLength) return this.lost ? this.broke() : void this.inner.read()
    this.queued = true
    inTurn(this.sandbox, () => {
      this.queued = false
      if (this.held || this.destroyed) return
      const slice = this.inner.read(Math.min(SLICE, this.inner.readableLength)) as Buffer | null
      if (!slice) return
      this.wanted = false
      this.heard()
      // Whoever reads this does so here and now, within the turn
      this.push(slice)
    })
  }

  override _write(chunk: Buffer, encoding: BufferEncoding, done: (err?: Error | null) => void): void {
    this.heard()
    this.inner.write(chunk, encoding, done)
  }
  override _final(done: (err?: Error | null) => void): void {
    if (this.inner.writable) this.inner.end()
    done()
  }
  override _destroy(err: Error | null, done: (err?: Error | null) => void): void {
    clearTimeout(this.quiet)
    this.inner.destroy(err ?? undefined)
    done(err)
  }

  /** As a socket's: 'timeout' when nothing was said either way for so long. What waits here was said */
  setTimeout(ms: number, then?: () => void): this {
    this.timeout = ms
    if (then) { if (ms) this.once('timeout', then); else this.off('timeout', then) }
    this.heard()
    return this
  }
  private heard(): void {
    clearTimeout(this.quiet)
    if (!this.timeout || this.destroyed) return
    this.quiet = setTimeout(() => {
      if (this.queued || this.held || this.inner.readableLength || owes(this.sandbox)) return this.heard()
      this.emit('timeout')
    }, this.timeout)
  }
  setNoDelay(): this { return this }
  setKeepAlive(): this { return this }
  ref(): this { return this }
  unref(): this { return this }
  destroySoon(): void {
    if (this.writable) this.end()
    if (this.writableFinished) this.destroy(); else this.once('finish', () => this.destroy())
  }
}

/** Bytes of a sandbox's Docker come in only here, in slices, each sandbox in its turn; it pays for what they cost */
export const gated = (name: string, socket: Duplex): Gated => new Gated(name, socket)

/** Stops or goes on with what an answer is read from */
export function hold(answer: Readable, on: boolean): void {
  const socket = (answer as { socket?: unknown }).socket
  if (socket instanceof Gated) socket.hold(on)
  else if (on) answer.pause()
  else answer.resume()
}
