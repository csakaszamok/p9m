/** What it gives, or null when that takes longer than ms: it goes on by itself */
export async function within<T>(ms: number, p: Promise<T>): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined
  try { return await Promise.race([p, new Promise<null>(resolve => { timer = setTimeout(resolve, ms, null) })]) } finally { clearTimeout(timer) }
}

/** Runs at most `max` of the functions given to it at once; the others wait their turn, first come first served. One whose signal aborts while it waits is not run. */
export function concurrency(max: number): <T>(fn: () => Promise<T>, signal?: AbortSignal) => Promise<T> {
  let active = 0
  const waiting: Array<() => void> = []
  return async (fn, signal) => {
    signal?.throwIfAborted()
    if (active >= max) await new Promise<void>((resolve, reject) => {
      const go = () => { signal?.removeEventListener('abort', gone); resolve() }
      const gone = () => { waiting.splice(waiting.indexOf(go), 1); reject(signal!.reason) }
      waiting.push(go)
      signal?.addEventListener('abort', gone, { once: true })
    })
    else active++
    try { return await fn() } finally {
      const next = waiting.shift()
      if (next) next(); else active--
    }
  }
}
