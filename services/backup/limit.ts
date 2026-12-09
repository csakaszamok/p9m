import { formatDuration } from '../duration'

/** How long what was aborted may take to end before it is left to itself (restic's container gets 20 s to stop) */
export const GRACE_MS = 60_000

/** What p gives. Once aborted, p may still end for graceMs; then it is left to itself, and the abort's reason thrown. */
export function orAbort<T>(p: Promise<T>, signal: AbortSignal, graceMs: number): Promise<T> {
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined
    const aborted = () => { timer = setTimeout(() => reject(signal.reason), graceMs) }
    if (signal.aborted) aborted()
    else signal.addEventListener('abort', aborted, { once: true })
    p.then(resolve, reject).finally(() => {
      clearTimeout(timer)
      signal.removeEventListener('abort', aborted)
    })
  })
}

/** What p gives within that time; then it is aborted, if it goes by `abort`, and left to itself after graceMs. */
export async function within<T>(p: Promise<T>, ms: number, abort = new AbortController(), graceMs = 0): Promise<T> {
  const timer = setTimeout(() => abort.abort(new Error(`it took longer than ${formatDuration(ms)}`)), ms)
  try { return await orAbort(p, abort.signal, graceMs) } finally { clearTimeout(timer) }
}
