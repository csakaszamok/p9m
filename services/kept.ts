/**
 * A slow answer shared for a moment: the calls made while it is being asked wait for that one asking, and those made
 * within `keepMs` of when it was asked get it too. Kept per key. A failed asking is not kept. `forget` drops what is
 * kept (all of it, or one key), so the next call asks afresh: for a caller that just changed what the answer says.
 */
export interface Kept<T> {
  (key?: string): Promise<T>
  forget(key?: string): void
}

export function kept<T>(ask: (key: string) => Promise<T>, opts: { keepMs: number; now?: () => number }): Kept<T> {
  const now = opts.now ?? Date.now
  const entries = new Map<string, { at: number; answer: Promise<T> }>()
  const call = ((key = '') => {
    const at = now()
    const hit = entries.get(key)
    if (hit && at - hit.at < opts.keepMs) return hit.answer
    const answer = ask(key)
    if (opts.keepMs > 0) {
      const entry = { at, answer }
      entries.set(key, entry)
      answer.catch(() => { if (entries.get(key) === entry) entries.delete(key) })
    }
    return answer
  }) as Kept<T>
  call.forget = (key?: string) => { if (key === undefined) entries.clear(); else entries.delete(key) }
  return call
}
