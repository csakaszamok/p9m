/**
 * A slow async answer shared for a moment, per arguments: the calls made while it is being asked wait for that one
 * asking (`waitMs` at most, so one that never ends does not hold up everyone for ever), and those made within `keepMs`
 * of when the answer came get it too, however long it took. A failed asking is not kept. `forget` drops
 * what is kept (everything, or the answer for those arguments), so the next call asks afresh: for a caller that just
 * changed what the answer says. The arguments are told apart by `key` (by default their JSON).
 */
export interface Memoized<A extends unknown[], T> {
  (...args: A): Promise<T>
  forget(...args: A | []): void
}

export function memoize<A extends unknown[], T>(fn: (...args: A) => Promise<T>, opts: { keepMs: number; waitMs?: number; key?: (...args: A) => string; now?: () => number }): Memoized<A, T> {
  const now = opts.now ?? Date.now
  const keyOf = opts.key ?? ((...args: A) => JSON.stringify(args))
  const waitMs = opts.waitMs ?? 30_000
  // until: how long its answer is given to others: while it is being asked, then once it came
  const entries = new Map<string, { until: number; answer: Promise<T> }>()
  const call = ((...args: A) => {
    const key = keyOf(...args)
    const hit = entries.get(key)
    if (hit && now() < hit.until) return hit.answer
    const answer = fn(...args)
    if (opts.keepMs > 0) {
      const entry = { until: now() + waitMs, answer }
      entries.set(key, entry)
      answer.then(() => { entry.until = now() + opts.keepMs }, () => { if (entries.get(key) === entry) entries.delete(key) })
    }
    return answer
  }) as Memoized<A, T>
  call.forget = (...args: A | []) => { if (!args.length) entries.clear(); else entries.delete(keyOf(...args as A)) }
  return call
}
