import fs from 'fs'
import path from 'path'
import { hashOf, ZERO_HASH, SYSTEM } from './event'
import type { AuditEvent, EventInput } from './event'

export interface AuditWriter {
  record(input: EventInput): Promise<AuditEvent | null>   // null when the write failed
  head(): { seq: number; hash: string }
  idle(): Promise<void>                                    // resolves when the queue is empty (tests, shutdown)
}
export interface WriterOptions {
  dir: string
  now?: () => Date
  clock?: () => number                                     // milliseconds that never step back (waits), default performance.now
  log?: (line: string) => void                             // container log, default console.error
  append?: (file: string, text: string) => void            // default: fs.appendFileSync with mode 0o600
  onWrite?: (e: AuditEvent) => void                        // after each event appended, the writer's own too (forwarding)
}

/** The month file an event at this time belongs to (UTC). */
export const fileOf = (at: Date): string => at.toISOString().slice(0, 7) + '.jsonl'

const MONTH_FILE = /^\d{4}-\d{2}\.jsonl$/
const BLOCK = 64 * 1024
/** The longest last line read back; a longer one counts as torn (events are far smaller) */
const MAX_LINE = 1024 * 1024
/** After a repair of a torn tail failed (a full disk), the next try waits this long; the events meanwhile are lost */
const REPAIR_RETRY_MS = 1000

// The position of the last newline before `end`, or -1: read backwards a block at a time, never the whole file.
function lastNewline(fd: number, end: number): number {
  const buf = Buffer.alloc(BLOCK)
  for (let pos = end; pos > 0;) {
    const start = Math.max(0, pos - BLOCK)
    const n = fs.readSync(fd, buf, 0, pos - start, start)
    const i = buf.subarray(0, n).lastIndexOf(0x0a)
    if (i !== -1) return start + i
    pos = start
  }
  return -1
}

function readRange(fd: number, from: number, to: number): string {
  const buf = Buffer.alloc(Math.min(to - from, MAX_LINE))
  const n = fs.readSync(fd, buf, 0, buf.length, from)
  return buf.subarray(0, n).toString('utf8')
}

/**
 * The end of a month file, read from the end only: its size, the bytes after the last newline (torn: a crash or a failed
 * append left them), and the last whole line with where it starts. Texts are cut at 1 MiB.
 */
export function tailOf(file: string): { size: number; torn: { at: number; text: string } | null; last: { at: number; text: string } | null } {
  const fd = fs.openSync(file, 'r')
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile()) throw Object.assign(new Error(`${file} is not a file`), { code: 'EISDIR' })
    const size = stat.size
    if (size === 0) return { size, torn: null, last: null }
    const nl = lastNewline(fd, size)
    const torn = nl + 1 < size ? { at: nl + 1, text: readRange(fd, nl + 1, size) } : null
    if (nl === -1) return { size, torn, last: null }
    const start = lastNewline(fd, nl) + 1
    return { size, torn, last: { at: start, text: nl - start > MAX_LINE ? '' : readRange(fd, start, nl) } }
  } finally {
    fs.closeSync(fd)
  }
}

/** The seq and hash of a month file's last whole line, read from its end; null when it is empty or that line is no event. */
export function lastEventOf(file: string): { seq: number; hash: string } | null {
  try {
    const last = tailOf(file).last
    const ev = last ? JSON.parse(last.text) : null
    return ev && typeof ev.seq === 'number' && typeof ev.hash === 'string' ? { seq: ev.seq, hash: ev.hash } : null
  } catch {
    return null
  }
}

/**
 * The one writer: events are appended in the order record() was called, each carrying the hash of the one before.
 * A failed write loses the event but never throws; the next good write starts with an audit.gap event.
 * Files are named by the UTC month of `at`, but never go back to an older name than the last one written: a clock set
 * back (NTP, a resumed VM) keeps appending to the newer file, so the files' order stays the chain's order.
 */
export function createAuditWriter(o: WriterOptions): AuditWriter {
  const now = o.now ?? (() => new Date())
  const clock = o.clock ?? (() => performance.now())
  const log = o.log ?? ((line: string) => console.error(line))
  const append = o.append ?? ((file: string, text: string) => fs.appendFileSync(file, text, { mode: 0o600 }))
  let seq = 0, hash = ZERO_HASH
  let lost: { from: string; to: string; count: number } | null = null
  // A file a failed append may have left half a line in, the torn file for it, and when to try the repair again
  let dirty: { file: string; torn: string; retryAt: number } | null = null
  let current: string | null = null                            // the newest month file: never write to an older one
  let warnedClock = false
  let tail: Promise<unknown> = Promise.resolve()

  fs.mkdirSync(o.dir, { recursive: true, mode: 0o700 })
  const recovered = recover()

  function safeLog(line: string): void {
    try { log(line) } catch { /* the log must not break the writer */ }
  }

  // Continue seq and the chain from the newest whole line. A torn last line (no newline, or not JSON) is cut off and
  // kept in a torn-*.txt; the file names are returned so the caller can say so in an audit.recovered event.
  function recover(): { file: string; torn: string } | null {
    let found: { file: string; torn: string } | null = null
    const torn = tornName(now())
    for (const name of fs.readdirSync(o.dir).filter(f => MONTH_FILE.test(f)).sort().reverse()) {
      current ??= name
      const file = path.join(o.dir, name)
      for (;;) {
        const t = tailOf(file)
        if (t.torn) {
          keepTorn(t.torn.text, torn)
          fs.truncateSync(file, t.torn.at)
          found ??= { file: name, torn }
          continue
        }
        if (!t.last) break                                      // nothing left: look in the older file
        try {
          const ev = JSON.parse(t.last.text)
          if (typeof ev.seq === 'number' && typeof ev.hash === 'string') { seq = ev.seq; hash = ev.hash; return found }
        } catch { /* not JSON */ }
        keepTorn(t.last.text, torn)
        fs.truncateSync(file, t.last.at)
        found ??= { file: name, torn }
      }
    }
    return found
  }

  function tornName(at: Date): string {
    return `torn-${at.toISOString().replace(/:/g, '-')}.txt`
  }

  function keepTorn(fragment: string, name: string): void {
    fs.appendFileSync(path.join(o.dir, name), fragment + '\n', { mode: 0o600 })
  }

  function lose(when: string, err: unknown): null {
    if (!lost) { lost = { from: when, to: when, count: 1 }; safeLog(`[audit] write failed: ${err instanceof Error ? err.message : String(err)}`) }
    else { lost.to = when; lost.count++ }
    return null
  }

  // Writes one event; null (seq and chain unchanged, the loss counted) when anything in it throws.
  function write(input: EventInput): AuditEvent | null {
    let when = ''
    let event: AuditEvent
    let name: string
    try {
      const at = now()
      when = at.toISOString()
      name = fileOf(at)
      if (current && current > name) {
        if (!warnedClock) { warnedClock = true; safeLog(`[audit] the clock is behind the newest file ${current}: writing on in it`) }
        name = current
      }
      const file = path.join(o.dir, name)
      const body: Omit<AuditEvent, 'hash'> = { v: 1, seq: seq + 1, at: when, ...input, prev: hash }
      event = { ...body, hash: hashOf(hash, body) }
      try {
        append(file, JSON.stringify(event) + '\n')
      } catch (err) {
        dirty = { file, torn: tornName(at), retryAt: 0 }
        throw err
      }
    } catch (err) {
      return lose(when || new Date().toISOString(), err)
    }
    seq = event.seq
    hash = event.hash
    current = name
    if (o.onWrite) try { o.onWrite(event) } catch { /* the event is written: a callback must not change that */ }
    return event
  }

  // A failed append may have left half a line: before the next write, cut it off the same way recovery does, once a
  // second at most while it fails (a full disk), and say so in an audit.recovered event. False: not repaired yet.
  function repair(): boolean {
    if (!dirty) return true
    const d = dirty
    let when = ''
    try {
      when = now().toISOString()
      const t = clock()
      if (t < d.retryAt) throw new Error('the torn end of the file is not repaired yet')
      const torn = fs.existsSync(d.file) ? tailOf(d.file).torn : null
      if (torn) {
        try {
          keepTorn(torn.text, d.torn)
          fs.truncateSync(d.file, torn.at)
        } catch (err) {
          d.retryAt = t + REPAIR_RETRY_MS
          throw err
        }
      }
      dirty = null
      if (torn && !write({ action: 'audit.recovered', outcome: 'ok', channel: 'system', actor: SYSTEM, detail: { file: path.basename(d.file), torn: d.torn } })) {
        // write() counted one loss: it stands for the event waiting behind this one, which is not written either. What
        // the failed append left is cut on the next try, a second from now, into the same torn file
        if (dirty) dirty = { ...(dirty as { file: string }), torn: d.torn, retryAt: t + REPAIR_RETRY_MS }
        return false
      }
      return true
    } catch (err) {
      lose(when || new Date().toISOString(), err)
      return false
    }
  }

  function writeWithGap(input: EventInput): AuditEvent | null {
    if (!repair()) return null                                 // repair() counted the loss of this event
    if (lost) {
      const gap = write({ action: 'audit.gap', outcome: 'ok', channel: 'system', actor: SYSTEM, detail: { from: lost.from, to: lost.to, lost: lost.count } })
      if (!gap) return null                                     // write() counted the loss of the event waiting behind it
      lost = null
    }
    return write(input)
  }

  if (recovered) void enqueue({ action: 'audit.recovered', outcome: 'ok', channel: 'system', actor: SYSTEM, detail: { ...recovered } })

  function enqueue(input: EventInput): Promise<AuditEvent | null> {
    const run = tail.then(() => writeWithGap(input), () => writeWithGap(input))
    tail = run.catch(() => null)
    return run.catch(() => null)
  }

  return {
    record: enqueue,
    head: () => ({ seq, hash }),
    idle: async () => { await tail },
  }
}
