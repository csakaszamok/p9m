/**
 * A slow async answer shared for a moment, per arguments: the calls made while it is being asked wait for that one
 * asking, and those made within `keepMs` of when it was asked get it too. A failed asking is not kept. `forget` drops
 * what is kept (everything, or the answer for those arguments), so the next call asks afresh: for a caller that just
 * changed what the answer says. The arguments are told apart by `key` (by default their JSON).
 */
export interface Memoized<A extends unknown[], T> {
  (...args: A): Promise<T>
  forget(...args: A | []): void
}

export function memoize<A extends unknown[], T>(fn: (...args: A) => Promise<T>, opts: { keepMs: number; key?: (...args: A) => string; now?: () => number }): Memoized<A, T> {
  const now = opts.now ?? Date.now
  const keyOf = opts.key ?? ((...args: A) => JSON.stringify(args))
  const entries = new Map<string, { at: number; answer: Promise<T> }>()
  const call = ((...args: A) => {
    const key = keyOf(...args)
    const at = now()
    const hit = entries.get(key)
    if (hit && at - hit.at < opts.keepMs) return hit.answer
    const answer = fn(...args)
    if (opts.keepMs > 0) {
      const entry = { at, answer }
      entries.set(key, entry)
      answer.catch(() => { if (entries.get(key) === entry) entries.delete(key) })
    }
    return answer
  }) as Memoized<A, T>
  call.forget = (...args: A | []) => { if (!args.length) entries.clear(); else entries.delete(keyOf(...args as A)) }
  return call
}
