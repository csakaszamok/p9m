import { randomUUID } from 'crypto'
import fs from 'fs'
import path from 'path'

/** Where a reader is: the journal's start (its boot) and the last event it has */
export interface Cursor { boot: string; seq: number }

export interface Journal<T extends object> {
  /** This journal's start: a cursor of another one is a gap */
  readonly boot: string
  /** Adds an event, in order; on the disk soon after (not synced: a journal holds hints a snapshot can rebuild) */
  append(event: T): Cursor
  /** The events after a cursor (null: from the oldest kept), at most max of them and about maxBytes. gap: the cursor is
   * of another start, ahead of the journal, or older than what is kept: its reader has missed some */
  read(after: Cursor | null, max: number, maxBytes: number): Promise<{ events: Array<T & Cursor> } | { gap: true }>
  /** Resolves once there is an event after the cursor (at once if there is one), after ms, or when the signal aborts */
  waitFor(after: Cursor | null, ms: number, signal?: AbortSignal): Promise<void>
  /** The newest event's cursor (seq 0: none yet) */
  head(): Cursor
  /** The oldest kept event's, null while there is none */
  oldest(): Cursor | null
  /** What the kept segments take on the disk */
  bytes(): number
  /** Everything written; no append after it */
  close(): Promise<void>
}

interface Segment { n: number; first: number; last: number; bytes: number; file: string; lines: string[] | null; out: fs.WriteStream | null; done: Promise<void>; failed: boolean }

/**
 * An append-only journal in segments of JSONL in its own folder (`<boot>-<n>.jsonl`): a segment is closed at
 * segmentBytes and only the newest `segments` are kept, so it never takes more than about segmentBytes × segments.
 * Each start is a new boot: the files of an earlier one are removed. One writer per segment, in order. A segment that
 * could not be written, or reads back other than it was written, is a gap to its reader: it rebuilds from a snapshot.
 */
export function createJournal<T extends object>(o: { dir: string; segmentBytes?: number; segments?: number }): Journal<T> {
  const segmentBytes = o.segmentBytes ?? 1024 * 1024
  const keep = o.segments ?? 16
  const boot = randomUUID()
  fs.mkdirSync(o.dir, { recursive: true, mode: 0o700 })
  // An earlier start's segments: its cursors are gaps now
  let old: string[] = []
  try { old = fs.readdirSync(o.dir) } catch { /* not there: nothing of an earlier start */ }
  for (const f of old) if (f.endsWith('.jsonl')) fs.rmSync(path.join(o.dir, f), { force: true })
  const segs: Segment[] = []
  let seq = 0
  let closed = false
  const waiters = new Set<() => void>()

  const open = (n: number): Segment => {
    const file = path.join(o.dir, `${boot}-${n}.jsonl`)
    const out = fs.createWriteStream(file, { flags: 'a', mode: 0o600 })
    const done = new Promise<void>(resolve => {
      out.on('close', resolve)
      out.on('error', err => { s.failed = true; console.error('[journal] writing failed:', err.message); resolve() })
    })
    const s: Segment = { n, first: seq + 1, last: seq, bytes: 0, file, lines: [], out, done, failed: false }
    segs.push(s)
    return s
  }
  const seal = (s: Segment) => { s.out?.end(); s.out = null; s.lines = null }
  /** A sealed segment's lines from its file: each of its events, in order, or null (not written, cut short, changed) */
  const sealedLines = async (s: Segment): Promise<string[] | null> => {
    await s.done
    if (s.failed) return null
    try {
      const lines = fs.readFileSync(s.file, 'utf8').split('\n').filter(Boolean)
      const ok = lines.length === s.last - s.first + 1 && lines.every((l, i) => (JSON.parse(l) as Cursor).seq === s.first + i)
      if (ok) return lines
    } catch { /* unreadable: as cut short */ }
    console.error(`[journal] ${path.basename(s.file)} does not read back as written: its readers rebuild from a snapshot`)
    return null
  }

  const journal: Journal<T> = {
    boot,
    append(event) {
      if (closed) throw new Error('the journal is closed')
      let s = segs.at(-1)
      if (!s || (s.bytes >= segmentBytes && s.last >= s.first)) {
        if (s) seal(s)
        s = open((s?.n ?? 0) + 1)
        while (segs.length > keep) {
          const old = segs.shift()!
          void old.done.then(() => fs.rmSync(old.file, { force: true }))
        }
      }
      seq += 1
      const line = JSON.stringify({ ...event, boot, seq })
      s.out!.write(`${line}\n`)
      s.lines!.push(line)
      s.last = seq
      s.bytes += Buffer.byteLength(line) + 1
      for (const wake of [...waiters]) wake()
      return { boot, seq }
    },
    async read(after, max, maxBytes) {
      const from = after?.seq ?? 0
      if (after && (after.boot !== boot || after.seq > seq)) return { gap: true }
      const first = segs[0]?.first ?? seq + 1
      if (after && from < first - 1) return { gap: true }
      const events: Array<T & Cursor> = []
      let bytes = 0
      for (const s of [...segs]) {
        if (s.last <= from) continue
        const lines = s.lines ?? await sealedLines(s)
        if (!lines) return { gap: true }
        for (const line of lines) {
          const e = JSON.parse(line) as T & Cursor
          if (e.seq <= from) continue
          const size = Buffer.byteLength(line) + 1
          if (events.length >= max || (events.length && bytes + size > maxBytes)) return { events }
          events.push(e)
          bytes += size
        }
      }
      return { events }
    },
    waitFor(after, ms, signal) {
      if ((after && after.boot !== boot) || seq > (after?.seq ?? 0) || signal?.aborted) return Promise.resolve()
      return new Promise<void>(resolve => {
        const done = () => { clearTimeout(timer); waiters.delete(done); signal?.removeEventListener('abort', done); resolve() }
        const timer = setTimeout(done, ms)
        waiters.add(done)
        signal?.addEventListener('abort', done, { once: true })
      })
    },
    head: () => ({ boot, seq }),
    oldest: () => (segs.length && segs[0].last >= segs[0].first ? { boot, seq: segs[0].first } : null),
    bytes: () => segs.reduce((n, s) => n + s.bytes, 0),
    async close() {
      closed = true
      const last = segs.at(-1)
      if (last) seal(last)
      await Promise.all(segs.map(s => s.done))
      for (const wake of [...waiters]) wake()
    },
  }
  return journal
}
