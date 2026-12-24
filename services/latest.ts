/** Runs one at a time, and of those that came meanwhile only the last: two sizes of a terminal sent together could arrive the other way round */
export function latest<T>(run: (v: T) => Promise<unknown>): (v: T) => Promise<void> {
  let next: [T] | null = null, going: Promise<void> | null = null
  const go = async () => {
    try { while (next) { const [v] = next; next = null; await run(v) } } finally { going = null }
  }
  return v => { next = [v]; return going ??= go() }
}
