import { Flat } from './flat'

/** One line of a sandbox app's log. */
export interface LogLine { t: string; service: string; stream: 'out' | 'err'; line: string }
export const MAX_LINE = 8192
/** A frame larger than this is not Docker's: it cuts a line at 16 KiB */
const MAX_FRAME = 1024 * 1024

/** The compose service a container belongs to, else the container's own name. */
export function serviceOf(c: { Names?: string[]; Labels?: Record<string, string> }): string {
  return c.Labels?.['com.docker.compose.service'] || (c.Names?.[0] ?? '').replace(/^\//, '') || 'container'
}

/** "2026-10-02T09:00:00.123456789Z text" (docker logs --timestamps) → its time and text. */
export function splitTimestamp(raw: string): { t: string; text: string } {
  const m = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z) ?([\s\S]*)$/.exec(raw)
  return m ? { t: m[1], text: m[2] } : { t: new Date().toISOString(), text: raw }
}

/** A string that sorts like the time: Docker trims trailing zeros (…:00Z, …:00.5Z), so pad the fraction. */
export function timeKey(t: string): string {
  const m = /^(.*T\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z$/.exec(t)
  return m ? `${m[1]}.${(m[2] ?? '').padEnd(9, '0')}` : t
}

export function truncate(text: string): string {
  return text.length > MAX_LINE ? `${text.slice(0, MAX_LINE)}…` : text
}

/** How long a character is by its first byte; 0: it is not a first one */
const lengthOf = (b: number): number => b < 0x80 ? 1 : b < 0xc0 ? 0 : b < 0xe0 ? 2 : b < 0xf0 ? 3 : 4
/** How many bytes at its end are the beginning of a character */
function cutOff(b: Buffer): number {
  for (let n = 1; n <= Math.min(3, b.length); n++) {
    const length = lengthOf(b[b.length - n])
    if (length) return length > n ? n : 0
  }
  return 0
}
const RETURN = 13
const textOf = (b: Buffer): string => b.toString('utf8', 0, b[b.length - 1] === RETURN ? b.length - 1 : b.length)

/** A container's log bytes → lines: Docker's 8-byte frame headers (non-TTY) or raw text (TTY, all stdout). flat: where a line's beginning is kept until its end comes */
export function lineSplitter(tty: boolean, onLine: (stream: 'out' | 'err', raw: string) => void, flat: () => Flat = () => new Flat()) {
  // The frame being read: its header as far as it came, then what is left of it. Its bytes are not gathered: a frame
  // that comes one byte at a time would be copied as many times
  const header = Buffer.alloc(8)
  let got = 0, left = 0
  let broken = false
  // As bytes, and how many characters they are: a line that was cut between two of a character's bytes stays whole
  const partial = { out: { bytes: flat(), chars: 0 }, err: { bytes: flat(), chars: 0 } }
  // With its time, a line that Docker cut is a little longer than its 16 KiB
  const HELD = MAX_LINE * 2 + 100
  // What is no text at all has no characters to count
  const long = (p: typeof partial.out) => p.chars > HELD || p.bytes.length > 3 * HELD
  /** whole: a frame ends here. A line may be cut only there: what a read ends with is no end of anything */
  const text = (stream: 'out' | 'err', bytes: Buffer, whole: boolean) => {
    const p = partial[stream]
    let from = 0
    // Only what is new is looked through for line ends
    for (let at = bytes.indexOf(10); at >= 0; from = at + 1, at = bytes.indexOf(10, from)) {
      if (!p.bytes.length) { onLine(stream, textOf(bytes.subarray(from, at))); continue }
      if (!long(p)) p.bytes.add(bytes.subarray(from, at))
      const line = textOf(p.bytes.peek())
      p.bytes.drop()
      p.chars = 0
      onLine(stream, line)
    }
    // Of a longer line no more is kept: nobody is shown it
    if (from < bytes.length && !long(p)) {
      const rest = bytes.subarray(from)
      p.bytes.add(rest)
      for (const b of rest) { const n = lengthOf(b); if (n) p.chars += n === 4 ? 2 : 1 }
    }
    // A "line" with no newline in sight (a progress bar, binary output) is let go rather than held in memory
    if (whole && long(p)) {
      const all = p.bytes.peek(), over = Buffer.from(all.subarray(all.length - cutOff(all)))
      const line = all.toString('utf8', 0, all.length - over.length)
      p.bytes.drop()
      p.bytes.add(over)
      p.chars = over.length ? 1 : 0
      onLine(stream, line)
    }
  }
  return {
    /** False: this is no log of Docker's, and nothing more of it can be read */
    push(chunk: Buffer): boolean {
      if (tty) { text('out', chunk, true); return true }
      for (let at = 0; at < chunk.length && !broken;) {
        if (left) {
          const bytes = chunk.subarray(at, at + left)
          at += bytes.length
          left -= bytes.length
          text(header[0] === 2 ? 'err' : 'out', bytes, left === 0)
          continue
        }
        const n = chunk.copy(header, got, at, at + 8 - got)
        at += n
        got += n
        if (got < 8) return true
        got = 0
        left = header.readUInt32BE(4)
        // Nor can the next one be found after it
        if (left > MAX_FRAME) broken = true
      }
      return !broken
    },
    end() {
      for (const s of ['out', 'err'] as const) {
        const p = partial[s], rest = p.bytes.length ? textOf(p.bytes.peek()) : null
        p.bytes.drop()
        p.chars = 0
        if (rest !== null) onLine(s, rest)
      }
    },
    /** Nothing more is told of it */
    drop() { for (const p of [partial.out, partial.err]) p.bytes.drop() },
  }
}
