/**
 * An answer is parsed in one go, and meanwhile the executor does nothing else. A sandbox's Docker can make that take a
 * second, at every question. So a sandbox pays for a slow one with time: its next questions wait, nobody else's.
 */

/** Above what an ordinary large list takes (1000 containers: 20 ms) */
const SLOW_MS = 50
const TIMES = 20, WAIT_MAX_MS = 60_000

/** until: no question of it starts before; waiting: those that would */
interface Pause { until: number; waiting: Set<() => void> }
const pauses = new Map<string, Pause>()

/** Parses for `name`. The lesser of the clock's time and the processor's: a busy machine is not the sandbox's doing */
export function timed<T>(name: string, parse: () => T): T {
  const from = performance.now(), cpu = process.cpuUsage()
  try { return parse() } finally {
    const used = process.cpuUsage(cpu), now = performance.now()
    const took = Math.min(now - from, (used.user + used.system) / 1000)
    if (took > SLOW_MS) {
      let p = pauses.get(name)
      if (!p) pauses.set(name, p = { until: 0, waiting: new Set() })
      // One after another: several answers at once are not cheaper
      p.until = Math.min(Math.max(p.until, now) + TIMES * took, now + WAIT_MAX_MS)
    }
  }
}

/** Starts a question of `name`, now or once its turn has come */
export function inTurn(name: string, start: () => void): void {
  const p = pauses.get(name), left = p ? p.until - performance.now() : 0
  if (!p || left <= 0) {
    if (p && !p.waiting.size) pauses.delete(name)
    return start()
  }
  const go = (): void => { clearTimeout(timer); p.waiting.delete(go); inTurn(name, start) }
  const timer = setTimeout(go, Math.ceil(left))
  p.waiting.add(go)
}

/** Forgets what `name` has to wait: who waits goes on at once */
export function clearPause(name: string): void {
  const p = pauses.get(name)
  pauses.delete(name)
  for (const go of [...p?.waiting ?? []]) go()
}
