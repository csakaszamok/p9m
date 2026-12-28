import type { LogEvent } from './innerTypes'

/** Log text kept in memory for one viewer, in bytes: what it has not read yet. */
const MAX_QUEUED = 4 * 1024 * 1024

const viewers = new Map<string, number>()

/** A viewer slot for a sandbox's logs (at most `max` at once); the returned release may be called twice. */
export function acquireViewer(name: string, max = 5): (() => void) | null {
  const n = viewers.get(name) ?? 0
  if (n >= max) return null
  viewers.set(name, n + 1)
  let released = false
  return () => {
    if (released) return
    released = true
    const left = (viewers.get(name) ?? 1) - 1
    if (left > 0) viewers.set(name, left); else viewers.delete(name)
  }
}

/** A sandbox's logs (Executor.logs) as Server-Sent Events; null for one that is not running: "asleep" (never woken).
 *  Lines that come faster than the viewer reads them are left out past maxQueued bytes, and their number is said.
 *  stop: ends the events, called once when nobody needs them any more. watch: calls what it is given when the viewer may
 *  not see them any more; its answer ends that. */
export function sseLogStream(o: { events: AsyncIterable<LogEvent> | null; stop: () => void; watch?: (gone: () => void) => () => void; keepaliveMs?: number; maxQueued?: number }): ReadableStream<Uint8Array> {
  const enc = new TextEncoder()
  let keepalive: NodeJS.Timeout | undefined
  let unwatch: (() => void) | undefined
  let finished = false
  let skipped = 0
  const finish = () => {
    if (finished) return
    finished = true
    clearInterval(keepalive)
    unwatch?.()
    o.stop()
  }
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const send = (event: string, data: unknown) => { if (!finished) controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)) }
      const close = () => { if (finished) return; finish(); controller.close() }
      const { events } = o
      if (!events) { send('status', { status: 'asleep', text: 'asleep — start it to see its logs' }); close(); return }
      keepalive = setInterval(() => { if (!finished) controller.enqueue(enc.encode(': keepalive\n\n')) }, o.keepaliveMs ?? 15_000)
      unwatch = o.watch?.(() => { send('status', { status: 'stopped', text: 'stopped following: your sign-in or your client certificate does not count any more' }); close() })
      const tell = (e: LogEvent) => {
        if ('line' in e) {
          const l = { t: e.t, service: e.container, stream: e.stream, line: e.line }
          if ((controller.desiredSize ?? 1) <= 0) { skipped++; return }
          if (skipped) send('line', { ...l, stream: 'err', line: `… ${skipped} lines left out: they came faster than this view could show them` })
          skipped = 0
          send('line', l)
        }
        else if (e.container !== undefined) send('stopped', { service: e.container })
        else send('status', { status: e.status ?? 'following', text: e.note })
      }
      void (async () => {
        try {
          for await (const e of events) { if (finished) return; tell(e) }
        } catch { send('status', { status: 'stopped', text: 'stopped following: the connection to the sandbox was lost' }) }
        close()
      })()
    },
    cancel() { finish() },
  }, new ByteLengthQueuingStrategy({ highWaterMark: o.maxQueued ?? MAX_QUEUED }))
}
