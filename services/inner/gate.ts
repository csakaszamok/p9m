import { Duplex, type Readable } from 'node:stream'
import type { Flat } from '../flat'
import { ownerKey, uncounted, type Counts, type Who } from './ledger'

/**
 * What a sandbox's Docker sends is worth work, and it decides how much. So its bytes come in only here: a slice at a
 * time, one owner after another and of each one sandbox after another, who has cost least first, and between two slices
 * everything else has its turn. What a slice cost, all that was done with it included, its sandbox pays for with three
 * times as long of being left alone, and its owner's others with once as long: nobody else waits.
 */

export const SLICE = 4096
const TIMES = 3, OWNER_TIMES = 1, WAIT_MAX_MS = 60_000
/** So many of what somebody waits for, then one of the logs, or lists asked for without a pause would silence them */
const SOON_FIRST = 3
/** How far a sandbox may be behind with that before it waits: an ordinary list costs less, and is read without a pause */
const AHEAD_MS = 30

/** One sandbox's pieces of work, in their order; soon: before those, what somebody waits for (a list, a terminal), or it would stand behind a hundred logs; ahead: how many of those went before work that waits; until: when it has paid for those before */
interface Line { soon: Array<() => void>; work: Array<() => void>; ahead: number; until: number }
/** The one that had its turn last is the last of them; until: when they have paid together */
interface Owner { lines: Map<string, Line>; until: number }
/** The same */
const owners = new Map<string, Owner>()
let running = false, timer: ReturnType<typeof setTimeout> | undefined
let now: { owner: Owner; line: Line; from: number; cpu: NodeJS.CpuUsage } | null = null
let tell: (name: string | null) => void = () => {}

/** Who is told whose turn it is, null after it (the watchdog) */
export function watchTurns(f: (name: string | null) => void): void { tell = f }

/** Runs work when it is the sandbox's turn. It may throw: that is said, and ends nothing. soon: before what else waits of the same sandbox */
export function inTurn(who: Who, work: () => void, soon = false): void {
  const key = ownerKey(who)
  let owner = owners.get(key)
  if (!owner) owners.set(key, owner = { lines: new Map(), until: 0 })
  let line = owner.lines.get(who.name)
  if (!line) owner.lines.set(who.name, line = { soon: [], work: [], ahead: 0, until: 0 })
  line[soon ? 'soon' : 'work'].push(work)
  if (running) return
  clearTimeout(timer)
  running = true
  next()
}

/** Whether the sandbox waits because of what it or its owner's others cost before */
function owes(who: Who): boolean {
  const owner = owners.get(ownerKey(who))
  return !!owner && Math.max(owner.until, owner.lines.get(who.name)?.until ?? 0) - AHEAD_MS > performance.now()
}

/** The second runs right after the first and after all the first left to do at once (promises, the stream's own events) */
function next(): void {
  setImmediate(turn)
  setImmediate(paid)
}

/** Of those that need not wait: the owner that owes least, and of theirs the sandbox that does; of equals the one whose turn is longest ago */
function turn(): void {
  const at = performance.now(), owed = (until: number) => Math.max(0, until - at)
  let soonest = Infinity
  let first: { key: string; owner: Owner; name: string; line: Line; owes: number } | null = null
  for (const [key, owner] of owners) {
    let least: [string, Line] | null = null
    for (const [name, line] of owner.lines) {
      const wait = Math.max(owed(owner.until), owed(line.until)) - AHEAD_MS
      if (!line.work.length && !line.soon.length) { if (wait <= 0) owner.lines.delete(name); continue }
      if (wait > 0) { soonest = Math.min(soonest, wait); continue }
      if (!least || owed(line.until) < owed(least[1].until)) least = [name, line]
    }
    if (least) { if (!first || owed(owner.until) < first.owes) first = { key, owner, name: least[0], line: least[1], owes: owed(owner.until) } }
    else if (!owner.lines.size && owed(owner.until) <= AHEAD_MS) owners.delete(key)
  }
  if (!first) {
    running = false
    if (soonest < Infinity) timer = setTimeout(() => { if (!running) { running = true; next() } }, Math.ceil(soonest))
    return
  }
  const { key, owner, name, line } = first
  owner.lines.delete(name)
  owner.lines.set(name, line)
  owners.delete(key)
  owners.set(key, owner)
  now = { owner, line, from: at, cpu: process.cpuUsage() }
  tell(name)
  const soon = line.soon.length > 0 && (!line.work.length || line.ahead < SOON_FIRST)
  line.ahead = soon && line.work.length ? line.ahead + 1 : 0
  try { (soon ? line.soon : line.work).shift()!() } catch (err) { console.error('[inner] %s: a piece of its answer could not be read:', name, err) }
}

function paid(): void {
  if (!now) return
  const { owner, line, from, cpu } = now, at = performance.now(), used = process.cpuUsage(cpu)
  now = null
  tell(null)
  // The lesser of the clock's time and the processor's: a busy machine is not the sandbox's doing
  const took = Math.min(at - from, (used.user + used.system) / 1000)
  const later = (until: number, times: number) => Math.min(Math.max(until, at) + times * took, at + WAIT_MAX_MS)
  line.until = later(line.until, TIMES)
  owner.until = later(owner.until, OWNER_TIMES)
  next()
}

/** soon: as inTurn's. under: the one inner reads from, when that is gated too */
interface GateOptions { soon?: boolean; under?: Gated }

/** `inner`'s bytes at the gate's pace. What an http client asks of a socket is here too */
export class Gated extends Duplex {
  private wanted = false
  private queued = false
  private held = false
  private over = false
  private stopped = false
  private shut = false
  /** inner ended or broke: nothing is added to what waits */
  private last: { ended: boolean; err?: Error } | null = null
  private quiet: ReturnType<typeof setTimeout> | undefined
  /** What came and was not given on: little more than a slice, or inner waits */
  private readonly came: Flat
  /** http's agent looks at it */
  timeout = 0

  constructor(private readonly who: Who, private readonly inner: Duplex, private readonly counts: Counts, private readonly beyond: number, private readonly o: GateOptions) {
    // What is made of its bytes further on has the same limit (an http answer takes it from here)
    super({ allowHalfOpen: false, readableHighWaterMark: SLICE })
    this.came = counts.flat()
    inner.on('data', (c: Buffer) => {
      if (this.destroyed || this.last) return
      this.came.add(c)
      if (this.came.length >= SLICE || this.shut) this.waiting(true)
      this.heard()
      this.ask()
    })
    inner.on('end', () => { this.last ??= { ended: true }; this.ask() })
    inner.on('error', err => { this.broke(err) })
    inner.on('close', () => { this.broke() })
  }

  /** Whether inner is to wait until there is room here */
  private waiting(on: boolean): void {
    if (on !== this.stopped) { this.stopped = on; this.counts.count(on ? this.beyond : -this.beyond, true) }
    if (on) this.inner.pause(); else this.inner.resume()
  }

  /** It is gone, and what it had sent before may still wait for its turn: an answer that was whole stays whole */
  private broke(err?: Error): void {
    if (this.over || this.destroyed) return
    if (this.last) { if (!this.last.ended) this.last.err ??= err; return }
    this.last = { ended: !err && (this.inner as Duplex & { _readableState: { ended: boolean } })._readableState.ended, err }
    for (let c = this.inner.read() as Buffer | null; c; c = this.inner.read() as Buffer | null) this.came.add(c)
    this.ask()
  }

  /** All that came is given on */
  private finish(): void {
    if (!this.last || this.over) return
    this.over = true
    if (this.last.ended) this.push(null); else this.destroy(this.last.err)
  }

  /** Whether it has something that waits for a turn: what is late then is not the sandbox's doing */
  get waits(): boolean { return this.queued || this.held || this.came.length > 0 || !!this.o.under?.waits || owes(this.who) }

  /** Nothing more is read while it is held: whoever its bytes are for is behind */
  hold(on: boolean): void {
    this.held = on
    if (!on) this.ask()
  }

  /** Nothing more is taken from inner, while what is here still goes on */
  stop(on: boolean): void {
    this.shut = on
    if (!on) this.ask()
  }

  override _read(): void { this.wanted = true; this.ask() }

  private ask(): void {
    if (this.queued || this.over || this.destroyed) return
    if (!this.came.length && this.last) return this.finish()
    if (!this.wanted || this.held) return
    if (!this.came.length) { if (this.inner.isPaused() && !this.shut) this.waiting(false); return }
    this.queued = true
    inTurn(this.who, () => {
      this.queued = false
      if (this.held || this.destroyed) return
      const slice = this.came.take(SLICE)
      if (this.came.length < SLICE && !this.last && !this.shut) this.waiting(false)
      this.wanted = false
      this.heard()
      // Whoever reads this does so here and now, within the turn
      this.push(slice)
      this.ask()
    }, this.o.soon)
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
    this.came.drop()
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
      if (this.waits) return this.heard()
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

/** Bytes of a sandbox's Docker come in only here, in slices, each sandbox in its turn; it pays for what they cost. counts: where what waits here is entered (ledger.ts), and beyond, what the socket itself still reads after it was told to wait: entered while it does */
export const gated = (who: Who, socket: Duplex, counts: Counts = uncounted, beyond = 0, o: GateOptions = {}): Gated => new Gated(who, socket, counts, beyond, o)

/** Stops or goes on with what an answer is read from */
export function hold(answer: Readable, on: boolean): void {
  const socket = (answer as { socket?: unknown }).socket
  if (socket instanceof Gated) socket.hold(on)
  else if (on) answer.pause()
  else answer.resume()
}
