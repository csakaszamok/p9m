import { announce } from '../executor/events'
import { runOf } from '../executor/runs'
import { holdOf } from '../hold'

/**
 * Before a held sandbox is stopped, the web must stop its Sablier session probes (a late one would start it again)
 * and say so: sandbox.holding is announced, sandbox.quiet answers it. Only for this hold, while it is the sandbox's
 * hold and before its deadline: a quiet for anything else counts for nothing. A web that is broken into can lie in
 * it; it then only makes the backup's stop meet a probe, which the backup already handles (it backs up once more).
 */

/** How long a stop waits for the web to go quiet, at most */
export const QUIET_WAIT_MS = 60_000

/** The web did not go quiet in time: the backup is put off, nothing was stopped */
export class QuietTimeoutError extends Error {
  constructor(name: string) { super(`${name}: the web did not stop its session probes in time; the backup is put off`); this.name = 'QuietTimeoutError' }
}

interface Waiting { holdId: string; deadline: number; resolve: (quiet: boolean) => void }
const waiting = new Map<string, Waiting>()

/** Announces the hold and waits for the web's quiet: true once it came, false at the deadline */
export function waitQuiet(name: string, holdId: string, ms: number): Promise<boolean> {
  waiting.get(name)?.resolve(false)
  return new Promise(resolve => {
    const deadline = Date.now() + ms
    const t = setTimeout(() => done(false), ms)
    const done = (quiet: boolean) => { clearTimeout(t); if (waiting.get(name)?.resolve === done) waiting.delete(name); resolve(quiet) }
    waiting.set(name, { holdId, deadline, resolve: done })
    const run = runOf(name)
    announce({ kind: 'sandbox.holding', name, incarnation: run?.incarnation ?? 'unknown', holdId, deadline: new Date(deadline).toISOString() })
  })
}

/** The holds waiting for the web's quiet, for the snapshot */
export const activeHolds = () => [...waiting].filter(([, w]) => Date.now() <= w.deadline).map(([name, w]) => ({ name, holdId: w.holdId, deadline: new Date(w.deadline).toISOString() }))

/** The web's quiet. Counted only for the hold being waited for, while it is the sandbox's hold, before its deadline */
export function quietReceived(name: string, holdId: string): boolean {
  const w = waiting.get(name)
  if (!w || w.holdId !== holdId || Date.now() > w.deadline || holdOf(name)?.since !== holdId) return false
  w.resolve(true)
  return true
}

/** The hold is over (released): the web may probe again */
export function announceHoldEnded(name: string, holdId: string): void {
  // A stop still waiting for its quiet: its hold is over, nothing to wait for
  const w = waiting.get(name)
  if (w?.holdId === holdId) w.resolve(false)
  try {
    const run = runOf(name)
    announce({ kind: 'sandbox.holdEnded', name, incarnation: run?.incarnation ?? 'unknown', holdId })
  } catch (err) { console.error(`[backup] ${name}: the end of its hold not announced:`, err instanceof Error ? err.message : err) }
}
