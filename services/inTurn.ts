/**
 * Work that reads something, decides, and has it written elsewhere: one at a time per key, in the order it was asked
 * for, so each reads what the one before wrote. One that fails does not stop the next.
 */
export function turns(): <T>(key: string, work: () => Promise<T>) => Promise<T> {
  const last = new Map<string, Promise<void>>()
  return (key, work) => {
    const p = (last.get(key) ?? Promise.resolve()).then(work)
    const over = p.then(() => {}, () => {})
    last.set(key, over)
    void over.then(() => { if (last.get(key) === over) last.delete(key) })
    return p
  }
}
