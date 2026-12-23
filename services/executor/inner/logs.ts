import type { Readable } from 'node:stream'
import { hasDocker } from '../../capabilities'
import { concurrency } from '../../concurrency'
import type { LogEvent } from '../../innerTypes'
import { lineSplitter, serviceOf, splitTimestamp, timeKey, truncate } from '../../logLines'
import { NO_DOCKER } from '../../noDocker'
import { ExecutorError } from '../errors'
import { InnerError } from './carry'
import { innerDocker, innerStream } from './docker'

/**
 * What the containers in a sandbox write, for one viewer: the last lines of each, then new ones. That Docker belongs to
 * the sandbox: it may list anything, answer never or without end, and break off at any moment. That may end what the
 * viewer sees of it, and take no more of the executor than its share.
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
/** The logs open for all sandboxes: half the connections there are, so that they take none from the rounds over the apps */
const STREAMS_IN_ALL = 1000
/** What waits for the web, about in bytes. Past the first nothing more is read of its containers, for so long at most; past the second, or then, the viewer is ended */
const BEHIND = 1024 * 1024, BEHIND_MS = 5_000, MAX_QUEUED = 4 * 1024 * 1024
const LIST_BYTES = 4 * 1024 * 1024, ENTRIES_MAX = 20_000, NAME_MAX = 255
/** Not followed: the end, whatever is still missing */
const ONCE_MS = 30_000
const RETRY_MS = 5_000, RETRY_MAX_MS = 30_000
/** A log that was open for this long did not break at once */
const LASTED_MS = 60_000

/** What a list says of its containers, only what is of its type: an id goes into an address */
export function containersFrom(list: unknown, only?: string): LogContainer[] {
  if (!Array.isArray(list) || list.length > ENTRIES_MAX) throw new Error("the sandbox's Docker gave no list of containers")
  const found = new Map<string, LogContainer>()
  for (const v of list as unknown[]) {
    const { Id, Names, Labels } = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
    if (typeof Id !== 'string' || !/^[0-9a-f]{64}$/.test(Id)) continue
    const first: unknown = Array.isArray(Names) ? Names[0] : undefined
    const service = (Labels && typeof Labels === 'object' ? Labels as Record<string, unknown> : {})['com.docker.compose.service']
    const own = typeof first === 'string' ? first.slice(0, NAME_MAX + 1) : ''
    const name = serviceOf({ Names: [own], Labels: typeof service === 'string' ? { 'com.docker.compose.service': service.slice(0, NAME_MAX) } : {} })
    if (only === undefined || only === name || own === `/${only}`) found.set(Id, { id: Id, name })
  }
  return [...found.values()]
}

/** Whoever asks for a sandbox's list while one is under way has the same one */
const lists = new Map<string, Promise<unknown>>()
function listOf(name: string): Promise<unknown> {
  const now = lists.get(name)
  if (now) return now
  const asked = innerDocker(name, { maxBytes: LIST_BYTES }).listContainers().finally(() => { lists.delete(name) })
  lists.set(name, asked)
  return asked
}

export function innerLogSource(name: string, container?: string): LogSource {
  const { modem } = innerStream(name)
  return {
    list: async () => containersFrom(await listOf(name), container),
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

const after = (ms: number) => new Promise<void>(r => { setTimeout(r, ms) })

/**
 * Reading lines is work, and whoever writes them decides how much. So it is done a piece at a time for all viewers, each
 * in its turn, and after a piece that took long three times as long is left to everything else.
 */
const oneAtATime = concurrency(1)
const aPiece = (work: () => void): Promise<void> => oneAtATime(async () => {
  const from = performance.now()
  work()
  const took = performance.now() - from
  await (took < 1 ? new Promise<void>(r => { setImmediate(r) }) : after(took * 3))
})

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
  /** Waits while the viewer is behind */
  room?: () => Promise<void>
}

/** Tells emit what every container writes. Ends (done) on stop(), when the sandbox cannot be reached or, not followed, when all is told */
export function followLogs(source: LogSource, emit: (e: LogEvent) => void, o: FollowOptions) {
  const now = o.now ?? Date.now, place = o.place ?? (() => () => {})
  interface Known { name: string; stream?: Readable; open: boolean; lastT?: string; broke: number; notBefore: number }
  const known = new Map<string, Known>()
  const over = new AbortController()
  let stopped = false, busy = false, listed = false
  let said = ''
  let unread = 0
  let timer: NodeJS.Timeout | undefined, settleTimer: NodeJS.Timeout | undefined
  // The first lines of all containers arrive together: held briefly, then given in time order
  type Line = Extract<LogEvent, { line: string }>
  let settling: Line[] | null = [], settlingSize = 0
  let resolveDone!: () => void
  const done = new Promise<void>(r => { resolveDone = r })
  const out = (e: LogEvent) => { if (!stopped) emit(e) }

  function settle(): void {
    clearTimeout(settleTimer)
    const first = (settling ?? []).map(l => ({ l, key: timeKey(l.t) }))
    settling = null
    first.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    for (const { l } of first) out(l)
  }
  const line = (l: Line) => {
    if (!settling) return out(l)
    settling.push(l)
    settlingSize += l.line.length + 100
    if (settlingSize > BEHIND) settle()
  }

  // Pieces of the logs in the order they came: at most one of each, whose log waits meanwhile
  const pieces: Array<() => void> = []
  let working = false
  async function work(): Promise<void> {
    if (working) return
    working = true
    while (pieces.length) {
      await o.room?.()
      // Called by an event in the end: what is thrown here would end the process
      await aPiece(() => { try { if (!stopped) pieces.shift()?.() } catch { stop() } })
    }
    working = false
  }
  const later = (piece: () => void) => {
    if (stopped) return
    pieces.push(piece)
    void work()
  }

  /** Not open any more. err: it could not be opened */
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
      s = await source.logs(id, { follow: o.follow, ...(k.lastT ? { since: sinceAfter(k.lastT) } : { tail: o.tail }) }, over.signal)
    } catch (err) {
      free()
      return closed(k, 0, err ?? 'no reason')
    }
    // Before anything else: it may break at any time
    s.on('error', () => {})
    if (stopped || known.get(id) !== k) { free(); return void s.destroy() }
    k.stream = s
    const from = now()
    let split: ReturnType<typeof lineSplitter> | undefined
    s.on('data', (c: Buffer) => {
      s.pause()
      later(() => {
        // Each line begins with its time, a frame with a number up to 3: so a container with a terminal, which has no frames, is told apart
        split ??= lineSplitter(c[0] > 3, (stream, raw) => {
          if (stopped) return
          const { t, text } = splitTimestamp(raw)
          k.lastT = t
          line({ container: k.name, stream, line: truncate(text), t })
        })
        split.push(c)
        s.resume()
      })
    })
    let gone = false
    const end = () => {
      if (gone) return
      gone = true
      free()
      s.destroy()
      later(() => {
        if (known.get(id) !== k) return
        split?.end()
        closed(k, now() - from)
      })
    }
    s.on('end', end); s.on('error', end); s.on('close', end)
  }

  function say(e: LogEvent & { note: string }): void {
    if (e.note !== said) out(e)
    said = e.note
  }

  async function relist(): Promise<void> {
    if (busy || stopped) return
    busy = true
    const first = !listed
    try {
      let list: LogContainer[]
      try { list = await source.list() } catch {
        out(first
          ? { status: 'error', note: 'cannot reach the apps in this sandbox right now' }
          : { status: 'stopped', note: 'stopped following: the sandbox is asleep or stopped' })
        return stop()
      }
      listed = true
      if (stopped) return
      const ids = new Set(list.map(c => c.id))
      for (const [id, k] of known) {
        if (ids.has(id)) continue
        known.delete(id)
        k.stream?.destroy()
        out({ container: k.name, note: 'stopped' })
      }
      let left = 0
      for (const c of list) {
        let k = known.get(c.id)
        if (k && (k.open || now() < k.notBefore)) continue
        const free = place()
        if (!free) { left++; continue }
        if (!k) known.set(c.id, k = { name: c.name, open: false, broke: 0, notBefore: 0 })
        // Not waited for: one that does not answer holds up neither the others nor the next list
        void open(c.id, k, free)
      }
      if (left) say({ status: 'following', note: `following ${list.length - left} of ${list.length} containers: no more can be followed at once` })
      else if (!list.length) say({ status: 'empty', note: 'no apps running in this sandbox yet' })
      else if (o.follow) say({ status: 'following', note: 'following' })
    } finally { busy = false }
  }

  /** Not followed: whether that was all */
  function allTold(): void {
    if (stopped || !listed || [...known.values()].some(k => k.open)) return
    settle()
    if (unread) out({ note: `the logs of ${unread} containers could not be read` })
    stop()
  }

  function stop(): void {
    if (stopped) return
    stopped = true
    clearInterval(timer)
    clearTimeout(settleTimer)
    pieces.length = 0
    settling = null
    over.abort()
    for (const k of known.values()) k.stream?.destroy()
    known.clear()
    resolveDone()
  }

  const ready = (async () => {
    // Its list may take as long as its logs: the end is for both
    if (!o.follow) settleTimer = setTimeout(() => { settle(); out({ note: 'not every log could be read in time' }); stop() }, o.onceMs ?? ONCE_MS)
    await relist()
    if (stopped) return
    if (!o.follow) return allTold()
    if (settling) settleTimer = setTimeout(settle, o.settleMs ?? 500)
    timer = setInterval(() => { void relist() }, o.relistMs ?? RETRY_MS)
  })()

  return { stop, done, ready, relist }
}

/** Places by name, and in all; what gives one back may be called twice */
function places(max: number, inAll = Infinity): (name: string) => (() => void) | null {
  const taken = new Map<string, number>()
  let all = 0
  return name => {
    const n = taken.get(name) ?? 0
    if (n >= max || all >= inAll) return null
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
const viewer = places(VIEWERS_MAX), stream = places(STREAMS_MAX, STREAMS_IN_ALL)

/** One of the web's viewers may have gone a moment ago, and its end not have come here yet */
async function viewerPlace(name: string, signal: AbortSignal): Promise<() => void> {
  for (let i = 0; i < 10; i++) {
    signal.throwIfAborted()
    const free = viewer(name)
    if (free) return free
    await after(50)
  }
  throw new ExecutorError(409, 'logs: too many viewers for this sandbox')
}

/** Until signal, or without follow until all is told. A viewer that does not read is ended with an error */
export async function logsOf(name: string, o: LogOptions, signal: AbortSignal, make: typeof innerLogSource = innerLogSource): Promise<AsyncIterable<LogEvent>> {
  if (!hasDocker(name)) throw new Error(NO_DOCKER)
  const free = await viewerPlace(name, signal)
  let source: LogSource
  try { source = make(name, o.container) } catch (err) { free(); throw err }

  let events: LogEvent[] = [], size = 0, full = false, over = false
  let wake = () => {}
  const sizeOf = (e: LogEvent) => 'line' in e ? e.line.length + e.container.length + 100 : 200
  const tooSlow = () => {
    full = true
    events = []
    follow.stop()
  }
  const room = async () => {
    for (const from = performance.now(); size > BEHIND && !over; await after(20)) if (performance.now() - from > BEHIND_MS) return tooSlow()
  }
  const follow = followLogs(source, e => {
    events.push(e)
    size += sizeOf(e)
    if (size > MAX_QUEUED) tooSlow()
    wake()
  }, {
    tail: o.tail, follow: o.follow, place: () => stream(name), room,
  })
  signal.addEventListener('abort', follow.stop, { once: true })
  if (signal.aborted) follow.stop()
  void follow.done.then(() => {
    over = true
    signal.removeEventListener('abort', follow.stop)
    free()
    wake()
  })

  async function* read(): AsyncGenerator<LogEvent> {
    try {
      for (;;) {
        const some = events
        events = []
        for (const e of some) {
          if (full || signal.aborted) break
          size -= sizeOf(e)
          yield e
        }
        if (signal.aborted) return
        if (full) throw new ExecutorError(409, 'logs: not read fast enough')
        if (events.length) continue
        if (over) return
        await new Promise<void>(r => { wake = r })
      }
    } finally { follow.stop() }
  }
  return read()
}
