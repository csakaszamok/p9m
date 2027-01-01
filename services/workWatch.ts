import { parseDuration } from './duration'
import { executor, systemCaller } from './executor'
import type { InUse } from './inner/session'
import { readSessionExpiries } from './sleepTimes'
import { primeSablierSession } from './wake'

/**
 * Only web requests keep a sandbox awake. An agent at work makes none once its terminal's tab is closed, nor does who
 * edits in the browser's VS Code, which has one open connection. Shortly before a sandbox would fall asleep it is asked
 * whether something works in a terminal it keeps, or somebody has it open (inner/session.ts); if so its countdown starts over. Nobody is asked before that, so this costs next to nothing.
 */
export const DEFAULT_MAX_MS = 12 * 3_600_000
const ROUND_MS = 20_000
/** Asked this long before the end: a few rounds, should one fail */
const BEFORE_MS = 90_000

/** SANDBOX_WORK_AWAKE: how long without anybody at its terminal; null: off */
export function workAwakeMs(value = process.env.SANDBOX_WORK_AWAKE, warn: (m: string) => void = console.warn): number | null {
  if (!value) return DEFAULT_MAX_MS
  if (value === 'off') return null
  const ms = parseDuration(value)
  if (ms === null) warn(`[sleep] SANDBOX_WORK_AWAKE=${value} is no time (such as 12h) nor off: 12h is used`)
  return ms ?? DEFAULT_MAX_MS
}

export interface WorkWatchDeps {
  /** When each awake sandbox falls asleep, in seconds; null: not known now */
  expiries(): Promise<Map<string, number> | null>
  inUse(name: string): Promise<InUse>
  keepAwake(name: string): Promise<unknown>
  now(): number
  log(msg: string): void
}
const defaults: WorkWatchDeps = {
  expiries: readSessionExpiries,
  inUse: name => executor().call(systemCaller('session-watch'), 'inner.inUse', { name }),
  keepAwake: name => primeSablierSession(name, 1),
  now: Date.now,
  log: msg => console.log(`[sleep] ${msg}`),
}

/** Since when each has been kept awake with nobody at its terminal. A restart of p9m begins it again */
const alone = new Map<string, number>()
/** Somebody opened or left a terminal of it: the time begins again */
export function someoneAtTerminal(name: string): void { alone.delete(name) }

export function createWorkWatch(maxMs: number, over: Partial<WorkWatchDeps> = {}) {
  const d = { ...defaults, ...over }
  let busy = false
  async function look(name: string): Promise<void> {
    const { working, open } = await d.inUse(name)
    // As an open terminal: somebody is there
    if (open) { alone.delete(name); await d.keepAwake(name); return }
    const since = alone.get(name) ?? d.now()
    if (!working || d.now() - since >= maxMs) return
    await d.keepAwake(name)
    if (alone.has(name)) return
    alone.set(name, since)
    d.log(`${name}: something works in its terminal, so it stays awake`)
  }
  return {
    async runOnce(): Promise<void> {
      if (busy) return
      busy = true
      try {
        const ends = await d.expiries()
        if (!ends) return
        for (const name of alone.keys()) if (!ends.has(name)) alone.delete(name)
        const soon = [...ends].filter(([, at]) => at * 1000 > d.now() && at * 1000 - d.now() < BEFORE_MS)
        // One without Docker, or whose Docker does not answer: it sleeps as ever
        await Promise.all(soon.map(([name]) => look(name).catch(() => {})))
      } finally { busy = false }
    },
  }
}

export function startWorkWatch(): void {
  const maxMs = workAwakeMs()
  if (maxMs === null) return
  const w = createWorkWatch(maxMs)
  setInterval(() => { void w.runOnce().catch(() => {}) }, ROUND_MS).unref()
}
