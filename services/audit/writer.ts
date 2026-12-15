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
  log?: (line: string) => void                             // container log, default console.error
  append?: (file: string, text: string) => void            // default: fs.appendFileSync with mode 0o600
  onWrite?: (e: AuditEvent) => void                        // after each event appended, the writer's own too (forwarding)
}

/** The month file an event at this time belongs to (UTC). */
export const fileOf = (at: Date): string => at.toISOString().slice(0, 7) + '.jsonl'

const MONTH_FILE = /^\d{4}-\d{2}\.jsonl$/

/**
 * The one writer: events are appended in the order record() was called, each carrying the hash of the one before.
 * A failed write loses the event but never throws; the next good write starts with an audit.gap event.
 */
export function createAuditWriter(o: WriterOptions): AuditWriter {
  const now = o.now ?? (() => new Date())
  const log = o.log ?? ((line: string) => console.error(line))
  const append = o.append ?? ((file: string, text: string) => fs.appendFileSync(file, text, { mode: 0o600 }))
  let seq = 0, hash = ZERO_HASH
  let lost: { from: string; to: string; count: number } | null = null
  let dirty: string | null = null                              // a file a failed append may have left half a line in
  let tail: Promise<unknown> = Promise.resolve()

  fs.mkdirSync(o.dir, { recursive: true, mode: 0o700 })
  const recovered = recover()

  function safeLog(line: string): void {
    try { log(line) } catch { /* the log must not break the writer */ }
  }

  // Continue seq and the chain from the newest whole line. A torn last line (no newline, or not JSON) is cut off and
  // kept in a torn-*.txt; the file name is returned so the caller can say so in an audit.recovered event.
  function recover(): string | null {
    let recoveredFile: string | null = null
    for (const name of fs.readdirSync(o.dir).filter(f => MONTH_FILE.test(f)).sort().reverse()) {
      const file = path.join(o.dir, name)
      for (;;) {
        const buf = fs.readFileSync(file)
        const wholeEnd = buf.lastIndexOf(0x0a) + 1             // bytes up to and including the last newline
        if (wholeEnd < buf.length) {
          keepTorn(buf.subarray(wholeEnd).toString('utf8'))
          fs.truncateSync(file, wholeEnd)
          recoveredFile ??= name
          continue
        }
        if (buf.length === 0) break                            // nothing left: look in the older file
        const start = buf.lastIndexOf(0x0a, buf.length - 2) + 1
        const last = buf.subarray(start, buf.length - 1).toString('utf8')
        try {
          const ev = JSON.parse(last)
          if (typeof ev.seq === 'number' && typeof ev.hash === 'string') { seq = ev.seq; hash = ev.hash; return recoveredFile }
        } catch { /* not JSON */ }
        keepTorn(last)
        fs.truncateSync(file, start)
        recoveredFile ??= name
      }
    }
    return recoveredFile
  }

  function keepTorn(fragment: string): void {
    const name = `torn-${now().toISOString().replace(/:/g, '-')}.txt`
    fs.appendFileSync(path.join(o.dir, name), fragment + '\n', { mode: 0o600 })
  }

  // A failed append may have left half a line: before the next write, cut it off the same way recovery does.
  function repairTail(file: string): void {
    if (!fs.existsSync(file)) return
    const buf = fs.readFileSync(file)
    const wholeEnd = buf.lastIndexOf(0x0a) + 1
    if (wholeEnd === buf.length) return
    keepTorn(buf.subarray(wholeEnd).toString('utf8'))
    fs.truncateSync(file, wholeEnd)
  }

  // Writes one event; null (seq and chain unchanged, the loss counted) when anything in it throws.
  function write(input: EventInput): AuditEvent | null {
    let when = ''
    let event: AuditEvent
    try {
      const at = now()
      when = at.toISOString()
      const file = path.join(o.dir, fileOf(at))
      if (dirty) { repairTail(dirty); dirty = null }
      const body: Omit<AuditEvent, 'hash'> = { v: 1, seq: seq + 1, at: when, ...input, prev: hash }
      event = { ...body, hash: hashOf(hash, body) }
      try {
        append(file, JSON.stringify(event) + '\n')
      } catch (err) {
        dirty = file
        throw err
      }
    } catch (err) {
      when ||= new Date().toISOString()
      if (!lost) { lost = { from: when, to: when, count: 1 }; safeLog(`[audit] write failed: ${err instanceof Error ? err.message : String(err)}`) }
      else { lost.to = when; lost.count++ }
      return null
    }
    seq = event.seq
    hash = event.hash
    if (o.onWrite) try { o.onWrite(event) } catch { /* the event is written: a callback must not change that */ }
    return event
  }

  function writeWithGap(input: EventInput): AuditEvent | null {
    if (lost) {
      const gap = write({ action: 'audit.gap', outcome: 'ok', channel: 'system', actor: SYSTEM, detail: { from: lost.from, to: lost.to, lost: lost.count } })
      if (!gap) return null                                     // write() counted the loss of the event waiting behind it
      lost = null
    }
    return write(input)
  }

  if (recovered) void enqueue({ action: 'audit.recovered', outcome: 'ok', channel: 'system', actor: SYSTEM, detail: { file: recovered } })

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
