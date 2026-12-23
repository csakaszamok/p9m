import type { Readable } from 'node:stream'
import type { LogEvent } from '../innerTypes'
import type { Flat } from '../flat'
import { lineSplitter, MAX_LINE, serviceOf, splitTimestamp, timeKey, truncate } from '../logLines'
import { InnerError } from './carry'
import { innerDocker, innerStream } from './docker'
import { hold, inTurn } from './gate'
import { Held, uncounted, type Counts } from './ledger'
import { cut, own } from './own'
import { TooMany, type Asked } from './wire'

/**
 * What the containers in a sandbox write, for one viewer: the last lines of each, then new ones. That Docker belongs to
 * the sandbox: it may list anything, answer never or without end, and break off at any moment. That may end what the
 * viewer sees of it, and take no more than its share: the reading is the gate's to share out (gate.ts).
 */

export interface LogContainer { id: string; name: string }
export interface LogSource {
  /** Those that run */
  list(): Promise<LogContainer[]>
  logs(id: string, o: { follow: boolean; tail?: number; since?: number }, signal: AbortSignal): Promise<Readable>
}
export interface LogOptions { container?: string; tail: number; follow: boolean }

/** At once for a sandbox, and the logs open for all of them, of its 128 connections: the others are for its lists and terminals */
export const VIEWERS_MAX = 5, STREAMS_MAX = 100
/** The logs open for all sandboxes: so many that their connections alone, held ones too (176 KiB each), stay under what holds everybody (ledger.ts), and none is taken from the rounds over the apps; and for those of one owner */
const STREAMS_IN_ALL = 600
export const STREAMS_OF_OWNER = 300
/** What waits for the web, in bytes as they lie in memory (ledger.ts, where all of it is entered). Past the first nothing more is read of its containers, for so long at most; past the second, or then, the viewer is ended */
const BEHIND = 1024 * 1024, BEHIND_MS = 5_000, MAX_QUEUED = 4 * 1024 * 1024
const ENTRIES_MAX = 20_000, NAME_MAX = 255
/** Told in one turn. An empty line is one byte, and as much work as any */
export const LINES_IN_TURN = 1000
/** Not followed: the end, whatever is still missing */
const ONCE_MS = 30_000
const RETRY_MS = 5_000, RETRY_MAX_MS = 30_000
/** A log that was open for this long did not break at once */
const LASTED_MS = 60_000
/** How long a viewer keeps the place of a log that ended: its container may only start again, or be made anew */
const KEPT_MS = 60_000
/** A container that ended: how long its last lines may take. And how long the first of all logs are waited for */
const LAST_MS = 3_000, FIRST_MS = 3_000

/** What a list says of its containers, only what is of its type: an id goes into an address */
export function containersFrom(list: unknown, only?: string): LogContainer[] {
  if (!Array.isArray(list) || list.length > ENTRIES_MAX) throw new Error("the sandbox's Docker gave no list of containers")
  const found = new Map<string, LogContainer>()
  for (const v of list as unknown[]) {
    const { Id, Names, Labels } = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
    if (typeof Id !== 'string' || !/^[0-9a-f]{64}$/.test(Id)) continue
    const first: unknown = Array.isArray(Names) ? Names[0] : undefined
    const service = (Labels && typeof Labels === 'object' ? Labels as Record<string, unknown> : {})['com.docker.compose.service']
    const own = typeof first === 'string' ? cut(first, NAME_MAX + 1) : ''
    // It is kept for as long as the log is read
    const name = serviceOf({ Names: [own], Labels: typeof service === 'string' ? { 'com.docker.compose.service': cut(service, NAME_MAX) } : {} })
    if (only === undefined || only === name || own === `/${only}`) found.set(Id, { id: Id, name })
  }
  return [...found.values()]
}

/** Whoever asks for a sandbox's list while one is under way has the same one */
const lists = new Map<string, Promise<unknown>>()
function listOf(asked: Asked): Promise<unknown> {
  const now = lists.get(asked.name)
  if (now) return now
  const list = innerDocker(asked).listContainers().finally(() => { lists.delete(asked.name) })
  lists.set(asked.name, list)
  return list
}

export function innerLogSource(asked: Asked, container?: string): LogSource {
  const { modem } = innerStream(asked, { paced: true })
  return {
    list: async () => containersFrom(await listOf(asked), container),
    // Not dockerode's logs(): without follow it reads the whole answer into memory first
    logs: (id, { follow, tail, since }, abortSignal) => new Promise((resolve, reject) => {
      modem.dial({
        path: `/containers/${id}/logs?`, method: 'GET', isStream: true, abortSignal,
        statusCodes: { 200: true, 404: 'no such container', 500: 'server error' },
        options: { follow, stdout: true, stderr: true, timestamps: true, ...(since !== undefined ? { since } : { tail }) },
      }, (err: unknown, stream: unknown) => { if (err) reject(err as Error); else resolve(stream as Readable) })
    }),
  }
}

/** What an event takes: its text, two bytes for each character when one is not Latin, its time, and what an object and its strings have beside that */
const sizeOf = (e: LogEvent): number => 'line' in e ? 300 + e.line.length * (/[^\x00-\xff]/.test(e.line) ? 2 : 1) : 300

const after = (ms: number) => new Promise<void>(r => { setTimeout(r, ms) })

/** The first piece of c, of no more lines than one turn is for */
function firstLines(c: Buffer): Buffer {
  for (let at = c.indexOf(10), n = 1; at >= 0; at = c.indexOf(10, at + 1), n++) if (n >= LINES_IN_TURN) return c.subarray(0, at + 1)
  return c
}

/** Docker's `since` (Unix seconds) just after a line's time: a reopened log goes on, not from the start */
function sinceAfter(t: string): number {
  const ms = Date.parse(t.replace(/(\.\d{3})\d+/, '$1'))
  return (Number.isNaN(ms) ? Date.now() : ms) / 1000 + 0.001
}

/** How long a log that broke at once, for the nth time in a row, is left alone. The first time it may be a restart */
const pauseOf = (n: number): number => n <= 1 ? 0 : Math.min(RETRY_MAX_MS, RETRY_MS * 2 ** (n - 2))

export interface FollowOptions {
  tail: number
  follow: boolean
  relistMs?: number
  settleMs?: number
  onceMs?: number
  now?: () => number
  /** A place for one more open log, and what gives it back; null: there is none */
  place?: () => (() => void) | null
  /** Until there is room for what one more log brings at once */
  room?: (signal: AbortSignal) => Promise<void>
  /** Runs work later, when it is this sandbox's turn */
  turn?: (work: () => void) => void
  lastMs?: number
  keptMs?: number
  /** Where all that waits here is entered */
  counts?: Counts
}

/** Tells emit what every container writes. Ends (done) on stop(), when the sandbox cannot be reached or, not followed, when all is told */
export function followLogs(source: LogSource, emit: (e: LogEvent) => void, o: FollowOptions) {
  const now = o.now ?? Date.now, place = o.place ?? (() => () => {}), turn = o.turn ?? ((work: () => void) => { setImmediate(work) }), counts = o.counts ?? uncounted
  /** rest: read, and not told yet. leaving: its container ended, and this is how long its last lines are waited for */
  interface Known { name: string; stream?: Readable; open: boolean; lastT?: string; broke: number; notBefore: number; rest: Flat; held: boolean; forget?: () => void; leaving?: ReturnType<typeof setTimeout> }
  const known = new Map<string, Known>()
  const over = new AbortController()
  let stopped = false, busy = false, listed = false, behind = false
  let said = ''
  let unread = 0
  let timer: NodeJS.Timeout | undefined, settleTimer: NodeJS.Timeout | undefined
  // The first lines of all containers arrive together: held briefly, then given in time order
  type Line = Extract<LogEvent, { line: string }>
  let settling: Line[] | null = [], settlingSize = 0
  /** Until the first logs were opened, or not */
  const first: Array<Promise<void>> = []
  let resolveDone!: () => void
  const done = new Promise<void>(r => { resolveDone = r })
  const out = (e: LogEvent) => { if (!stopped) emit(e) }

  const kept = new Set<{ free: () => void }>()
  /** One it kept, or a new one */
  function placeFor(): (() => void) | null {
    const [had] = kept
    kept.delete(had)
    const free = had?.free ?? place()
    let held = true
    return free && (() => {
      if (!held) return
      held = false
      if (stopped || !o.follow) return free()
      const one = { free }
      kept.add(one)
      setTimeout(() => { if (kept.delete(one)) free() }, o.keptMs ?? KEPT_MS).unref()
    })
  }

  function settle(): void {
    clearTimeout(settleTimer)
    const lines = (settling ?? []).map(l => ({ l, key: timeKey(l.t) }))
    settling = null
    counts.count(-settlingSize)
    settlingSize = 0
    lines.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    for (const { l } of lines) out(l)
  }
  const line = (l: Line) => {
    if (!settling) return out(l)
    settling.push(l)
    const size = sizeOf(l)
    settlingSize += size
    counts.count(size)
    if (settlingSize > BEHIND) settle()
  }

  /** Its log is read on when the viewer is not behind and what was read is told */
  function pace(k: Known): void {
    const held = behind || k.rest.length > 0
    if (held === k.held || !k.stream) return
    k.held = held
    hold(k.stream, held)
  }
  /** The viewer is behind (or not any more): nothing more is read for it */
  function wait(on: boolean): void {
    if (behind === on) return
    behind = on
    for (const k of known.values()) pace(k)
  }

  /** Not open any more. err: it could not be opened, or broke off */
  function closed(k: Known, lasted: number, err?: unknown): void {
    k.stream = undefined
    k.open = false
    if (!o.follow) {
      if (err !== undefined) unread++
      return allTold()
    }
    // An older Docker begins its answer with the first line: a quiet container is no broken one. It was asked for 30 s
    if (err instanceof InnerError && err.why === 'too slow') return
    k.broke = lasted >= LASTED_MS ? 1 : k.broke + 1
    k.notBefore = now() + pauseOf(k.broke)
  }

  async function open(id: string, k: Known, free: () => void): Promise<void> {
    k.open = true
    let s: Readable
    try {
      await o.room?.(over.signal)
      s = await source.logs(id, { follow: o.follow, ...(k.lastT ? { since: sinceAfter(k.lastT) } : { tail: o.tail }) }, over.signal)
    } catch (err) {
      free()
      return closed(k, 0, err ?? 'no reason')
    }
    // Before anything else: it may break at any time
    s.on('error', () => {})
    if (stopped || known.get(id) !== k) { free(); return void s.destroy() }
    k.stream = s
    k.held = false
    pace(k)
    const from = now()
    let split: ReturnType<typeof lineSplitter> | undefined
    let gone = false, whole = false, telling = false, joining = false
    const mine = () => !stopped && known.get(id) === k
    k.forget = () => { k.rest.drop(); split?.drop() }

    /** One turn's worth of what was read, and the rest in the turns after */
    const tell = (): void => {
      if (!mine()) return
      if (k.rest.length) {
        const piece = firstLines(k.rest.peek())
        // Each line begins with its time, a frame with a number up to 3: so a container with a terminal, which has no frames, is told apart
        split ??= lineSplitter(piece[0] > 3, (stream, raw) => {
          const { t, text } = splitTimestamp(raw)
          k.lastT = t
          line(text.length > MAX_LINE ? { container: k.name, stream, line: own(truncate(text)), t: own(t) } : { container: k.name, stream, line: text, t })
        }, () => counts.flat())
        const log = split.push(piece)
        if (k.lastT) k.lastT = own(k.lastT)
        // What is no log is not read to its end
        k.rest.drop(log ? piece.length : undefined)
        if (!log) s.destroy()
      }
      telling = k.rest.length > 0
      pace(k)
      if (telling) return turn(tell)
      if (!gone || !mine()) return
      split?.end()
      if (k.leaving) left(id, k); else closed(k, now() - from, whole || o.follow ? undefined : 'broken off')
    }
    // One slice may have come in hundreds of pieces: told together, still in the same turn (gate.ts)
    const join = (): void => {
      joining = false
      if (k.rest.length && !telling) tell()
    }
    s.on('data', (c: Buffer) => {
      if (!mine()) return
      k.rest.add(c)
      if (!joining) { joining = true; process.nextTick(join) }
    })
    const end = (all: boolean): void => {
      if (gone) return
      join()
      gone = true
      whole = all
      free()
      s.destroy()
      if (!telling) tell()
    }
    s.on('end', () => end(true)); s.on('error', () => end(false)); s.on('close', () => end(false))
    // It may have gone before anybody listened
    if (s.destroyed) end(false)
  }

  /** Its container ended, and its last lines are told */
  function left(id: string, k: Known): void {
    clearTimeout(k.leaving)
    if (known.get(id) !== k) return
    known.delete(id)
    k.stream?.destroy()
    k.forget?.()
    // Not before its lines
    if (settling) settle()
    out({ container: k.name, note: 'stopped' })
  }

  function say(e: LogEvent & { note: string }): void {
    if (e.note !== said) out(e)
    said = e.note
  }

  async function relist(): Promise<void> {
    if (busy || stopped) return
    busy = true
    const beginning = !listed
    try {
      let list: LogContainer[]
      try { list = await source.list() } catch {
        out(beginning
          ? { status: 'error', note: 'cannot reach the apps in this sandbox right now' }
          : { status: 'stopped', note: 'stopped following: the sandbox is asleep or stopped' })
        return stop()
      }
      listed = true
      if (stopped) return
      const ids = new Set(list.map(c => c.id))
      for (const [id, k] of known) {
        if (ids.has(id)) { clearTimeout(k.leaving); k.leaving = undefined; continue }
        // Its log ends by itself after its last line
        if (!k.open) left(id, k)
        else k.leaving ??= setTimeout(() => left(id, k), o.lastMs ?? LAST_MS)
      }
      let more = 0
      for (const c of list) {
        let k = known.get(c.id)
        if (k && (k.open || now() < k.notBefore)) continue
        const free = placeFor()
        if (!free) { more++; continue }
        if (!k) known.set(c.id, k = { name: c.name, open: false, broke: 0, notBefore: 0, rest: counts.flat(), held: false })
        // Not waited for: one that does not answer holds up neither the others nor the next list
        const opening = open(c.id, k, free)
        if (beginning) first.push(opening)
      }
      if (more) say({ status: 'following', note: `following ${list.length - more} of ${list.length} containers: ${more} more are not shown` })
      else if (!list.length) say({ status: 'empty', note: 'no apps running in this sandbox yet' })
      else if (o.follow) say({ status: 'following', note: 'following' })
    } finally { busy = false }
  }

  /** Not followed: whether that was all */
  function allTold(): void {
    if (stopped || !listed || [...known.values()].some(k => k.open)) return
    settle()
    if (unread) out({ note: `the logs of ${unread} containers could not be read to their end` })
    stop()
  }

  function stop(): void {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    clearTimeout(settleTimer)
    settling = null
    counts.count(-settlingSize)
    settlingSize = 0
    over.abort()
    for (const k of known.values()) { clearTimeout(k.leaving); k.stream?.destroy() }
    known.clear()
    for (const { free } of kept) free()
    kept.clear()
    resolveDone()
  }

  const ready = (async () => {
    // Its list may take as long as its logs: the end is for both
    if (!o.follow) settleTimer = setTimeout(() => { settle(); out({ note: 'not every log could be read in time' }); stop() }, o.onceMs ?? ONCE_MS)
    await relist()
    if (stopped) return
    if (!o.follow) return allTold()
    timer = setInterval(() => { void relist() }, o.relistMs ?? RETRY_MS)
    // From when all have begun: with many, or a slow Docker, that takes longer than the lines do
    void Promise.race([Promise.all(first), after(FIRST_MS)]).then(() => { if (settling && !stopped) settleTimer = setTimeout(settle, o.settleMs ?? 500) })
  })()

  return { stop, done, ready, relist, wait }
}

/** Places by name; of inAll, one name has no more than are still free, so that whoever comes later finds some. What gives one back may be called twice */
function places(max: number, inAll = Infinity): (name: string) => (() => void) | null {
  const taken = new Map<string, number>()
  let all = 0
  return name => {
    const n = taken.get(name) ?? 0
    if (n >= max || n >= inAll - all) return null
    taken.set(name, n + 1)
    all++
    let held = true
    return () => {
      if (!held) return
      held = false
      all--
      const left = taken.get(name)! - 1
      if (left) taken.set(name, left); else taken.delete(name)
    }
  }
}
const viewer = places(VIEWERS_MAX), stream = places(STREAMS_MAX), ofOwner = places(STREAMS_OF_OWNER, STREAMS_IN_ALL)
/** One more open log: of the sandbox's places, and of its owner's */
function streamPlace({ name, owner }: Asked): (() => void) | null {
  const mine = ofOwner(owner)
  if (!mine) return null
  const free = stream(name)
  if (!free) { mine(); return null }
  return () => { free(); mine() }
}

/** One of the web's viewers may have gone a moment ago, and its end not have come here yet */
async function viewerPlace(name: string, signal: AbortSignal): Promise<() => void> {
  for (let i = 0; i < 10; i++) {
    signal.throwIfAborted()
    const free = viewer(name)
    if (free) return free
    await after(50)
  }
  throw new TooMany('logs: too many viewers for this sandbox')
}

/** Until signal, or without follow until all is told. A viewer that does not read is ended with an error */
export async function logsOf(asked: Asked, o: LogOptions, signal: AbortSignal, make: typeof innerLogSource = innerLogSource): Promise<AsyncIterable<LogEvent>> {
  const { name } = asked
  const free = await viewerPlace(name, signal)
  let source: LogSource
  try { source = make(asked, o.container) } catch (err) { free(); throw err }

  /** some: being given to the viewer */
  let events: LogEvent[] = [], some: LogEvent[] = [], full = false, over = false
  let wake = () => {}
  let late: ReturnType<typeof setTimeout> | undefined
  let size = 0
  const count = (more: number) => { size += more; held.count(more) }
  /** It holds too much, or its viewer reads too slowly */
  const end = () => {
    full = true
    events = some = []
    follow.stop()
    held.close()
    wake()
  }
  const held = new Held(asked, end)
  const follow = followLogs(source, e => {
    if (full) return
    events.push(e)
    count(sizeOf(e))
    if (size > MAX_QUEUED) end()
    else if (size > BEHIND && !late) {
      late = setTimeout(end, BEHIND_MS)
      follow.wait(true)
    }
    wake()
  }, {
    tail: o.tail, follow: o.follow, place: () => streamPlace(asked), turn: work => inTurn(asked, work), counts: held, room: s => held.toOpen(s),
  })
  /** Nobody reads any more */
  const leave = () => {
    follow.stop()
    events = some = []
    held.close()
  }
  signal.addEventListener('abort', leave, { once: true })
  if (signal.aborted) leave()
  void follow.done.then(() => {
    over = true
    clearTimeout(late)
    free()
    wake()
  })

  async function* read(): AsyncGenerator<LogEvent> {
    try {
      for (;;) {
        some = events.reverse()
        events = []
        // Out of the list before it is given: what waits for a slow viewer is not kept twice
        for (let e = some.pop(); e && !signal.aborted; e = some.pop()) {
          count(-sizeOf(e))
          if (late && size <= BEHIND) {
            clearTimeout(late)
            late = undefined
            follow.wait(false)
          }
          yield e
        }
        if (signal.aborted) return
        if (full) throw new TooMany('logs: not read fast enough')
        if (events.length) continue
        if (over) return
        await new Promise<void>(r => { wake = r })
      }
    } finally {
      signal.removeEventListener('abort', leave)
      leave()
    }
  }
  return read()
}
