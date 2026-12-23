import { StringDecoder } from 'string_decoder'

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

/** A container's log bytes → lines: Docker's 8-byte frame headers (non-TTY) or raw text (TTY, all stdout). */
export function lineSplitter(tty: boolean, onLine: (stream: 'out' | 'err', raw: string) => void) {
  // The frame being read: its header as far as it came, then what is left of it. Its bytes are not gathered: a frame
  // that comes one byte at a time would be copied as many times
  const header = Buffer.alloc(8)
  let got = 0, left = 0
  let broken = false
  const decoders = { out: new StringDecoder('utf8'), err: new StringDecoder('utf8') }
  const partial = { out: '', err: '' }
  // With its time, a line that Docker cut is a little longer than its 16 KiB
  const HELD = MAX_LINE * 2 + 100
  /** whole: a frame ends here. A line may be cut only there: what a read ends with is no end of anything */
  const text = (stream: 'out' | 'err', bytes: Buffer, whole: boolean) => {
    const parts = decoders[stream].write(bytes).split('\n')
    // Only what is new was looked through for line ends. Of a longer line no more is kept: nobody is shown it
    if (partial[stream].length <= HELD) parts[0] = partial[stream] + parts[0]; else parts[0] = partial[stream]
    partial[stream] = parts.pop() ?? ''
    for (const p of parts) onLine(stream, p.endsWith('\r') ? p.slice(0, -1) : p)
    // A "line" with no newline in sight (a progress bar, binary output) is let go rather than held in memory
    if (whole && partial[stream].length > HELD) { onLine(stream, partial[stream]); partial[stream] = '' }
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
        const rest = partial[s] + decoders[s].end()
        partial[s] = ''
        if (rest) onLine(s, rest.endsWith('\r') ? rest.slice(0, -1) : rest)
      }
    },
  }
}
