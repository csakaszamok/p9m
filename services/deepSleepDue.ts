import { parseDuration } from './duration'
import type { SandboxState } from './executor/types'

/** When an asleep sandbox goes into deep sleep: the web's scheduler asks it, and the executor again before it acts. */

const EPOCH_2000 = Date.UTC(2000, 0, 1)

/**
 * Exited, labeled, and stopped for at least deep_sleep_after — or exited with a
 * network that no longer exists: it could never start again, and taking it down
 * lets the next request rebuild it (Purgatorium /wake) on the current networks.
 */
export function isDeepSleepDue(state: SandboxState, now: Date): boolean {
  if (state.status !== 'exited' && state.status !== 'created') return false
  if (state.staleNetwork) return true
  const after = parseDuration(state.deepSleepAfter, 'mhd')
  if (after === null) return false
  const since = asleepSince(state)
  return since !== null && now.getTime() - since >= after
}

/**
 * Since when an asleep sandbox has not run (ms), or null: when its container stopped; or, for a container
 * recreated while asleep (a migration) and never started ("created", no FinishedAt), what was noted then
 * (lastRunning.ts), else when it was created, which is after it last ran: deep sleep never comes earlier than it should.
 */
export function asleepSince(state: Pick<SandboxState, 'status' | 'finishedAt' | 'createdAt' | 'asleepSince'>): number | null {
  const valid = (iso: string | undefined) => { const t = iso ? Date.parse(iso) : NaN; return !isNaN(t) && t >= EPOCH_2000 ? t : null }
  if (state.status === 'exited') return valid(state.finishedAt)
  if (state.status === 'created') return valid(state.finishedAt) ?? valid(state.asleepSince) ?? valid(state.createdAt)
  return null
}
