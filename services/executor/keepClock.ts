import fs from 'fs'
import { writeFileAtomic } from '../atomicWrite'
import { executorFile } from '../dataPaths'

/**
 * Since when a setting that deletes by itself is as it is now, in data/executor/<file>. Turned on or changed, it deletes
 * nothing for a while: whoever set it by mistake, or did not know of something old, sees the dates in the console first.
 * The same after a week without a look: the server was off for long, or its clock is wrong.
 */
export const WEEK = 7 * 86_400_000
interface State { keep: number; since: number; looked: number }

export interface KeepClock {
  /** When what is of this time is deleted by itself; null: never */
  deletedOn(now?: number): ((at: string) => number) | null
  /** One look, written down. Throws when it cannot be: the while would begin again at each start, so nothing is deleted */
  look(now?: number): void
}

/** keep: for how long, as the setting is now (null: for ever). grace: how long nothing goes after a change */
export function keepClock(name: string, keep: () => number | null, grace: (keep: number) => number): KeepClock {
  const file = () => executorFile(name)
  function read(): State | null {
    try {
      const s = JSON.parse(fs.readFileSync(file(), 'utf8')) as State
      return [s.keep, s.since, s.looked].every(n => Number.isFinite(n)) ? s : null
    } catch { return null }
  }
  /** As it counts now: from now on anew where what was written down does not hold any more */
  function current(ms: number, now: number): State {
    const s = read()
    const holds = s && s.keep === ms && s.since <= now && s.looked <= now && now - s.looked < WEEK
    return { keep: ms, since: holds ? s.since : now, looked: now }
  }
  return {
    deletedOn(now = Date.now()) {
      const ms = keep()
      if (ms === null) return null
      const { since } = current(ms, now)
      return at => Math.max(Date.parse(at) + ms, since + grace(ms))
    },
    look(now = Date.now()) {
      const ms = keep()
      if (ms === null) fs.rmSync(file(), { force: true })
      else writeFileAtomic(file(), JSON.stringify(current(ms, now)))
    },
  }
}
