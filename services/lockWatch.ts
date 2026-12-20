import { recordEvent } from './audit'
import { SYSTEM } from './audit/event'
import { sandboxOwner } from './audit/owner'
import { comingUp, executor, systemCaller } from './executor'
import type { Busy } from './executor/types'
import { isFinishing } from './finishingCreates'
import { holdOf, resumingOf } from './hold'
import { lockedNames, lockOf, type Lock } from './lock'
import { withoutProbes } from './sleepSession'
import { sablierStopping } from './wake'

/**
 * Sees a locked sandbox (lock.ts) fall asleep, and has it marked so and its containers removed, as deep sleep does
 * (timers.enforceLock, which looks again before it acts). Sablier can start a stopped sandbox without Purgatorium while
 * Traefik still has its router: without containers there is nothing to start. One it started all the same is taken down again.
 */
export const LOCK_WATCH_MS = 5000

export interface LockWatchDeps {
  locked(): string[]
  lockOf(name: string): Lock | null
  /** The sandboxes; it throws when Docker does not answer */
  states(): Promise<Map<string, Seen>>
  /** Being stopped, or its create not answered yet: what only the web knows */
  underWay(name: string): boolean
  /** Held for a backup or a restore, or let go and still to be started again */
  held(name: string): boolean
  /** Marks it asleep when it sleeps, and removes its containers. Whether it ran although it was marked */
  enforce(name: string): Promise<boolean>
  /** It ran although it was locked and asleep, and was taken down */
  enforced(name: string): void
  log(msg: string): void
}
/** status: deep_sleep for one without containers */
export interface Seen { status: string; busy?: Busy }

const CALLER = systemCaller('lock-watch')

const defaults: LockWatchDeps = {
  locked: lockedNames,
  lockOf,
  states: async () => new Map((await executor().call(CALLER, 'sandboxes.list', {})).map(s => [s.name, s])),
  underWay: name => sablierStopping(name) || isFinishing(name),
  held: name => holdOf(name) !== null || resumingOf(name) !== null,
  // As in a stop: a session probe that reaches its router once it is stopped would start it again
  enforce: name => withoutProbes(name, async () => (await executor().call(CALLER, 'timers.enforceLock', { name })).enforced),
  enforced: name => {
    try {
      const owner = sandboxOwner(name)
      void recordEvent({ action: 'sandbox.lock.enforced', outcome: 'ok', channel: 'system', actor: SYSTEM, target: { kind: 'sandbox', name, ...(owner ? { owner } : {}) } })
    } catch { /* the audit log never gets in the way */ }
  },
  log: msg => console.log(`[lock] ${msg}`),
}

const ASLEEP = new Set(['exited', 'created', 'dead', 'deep_sleep'])
const errMsg = (err: unknown) => err instanceof Error ? err.message : String(err)

export function createLockWatch(over: Partial<LockWatchDeps> = {}) {
  const d = { ...defaults, ...over }
  // Seen stopped by the last round: a stop that a start follows at once (an upgrade, say) is no sleep
  let stopped = new Set<string>()
  const failed = new Map<string, string>()
  /** Being enforced: a stop can take minutes, and nothing else waits for it */
  const working = new Map<string, Promise<void>>()
  let asking = false

  async function enforce(name: string): Promise<void> {
    try {
      const enforced = await d.enforce(name)
      failed.delete(name)
      if (!enforced) return
      d.log(`${name} was started although it is locked: taken down again`)
      d.enforced(name)
    } catch (err) {
      // Once per message; the next round tries again
      const msg = errMsg(err)
      if (failed.get(name) !== msg) d.log(`${name}: could not take it down: ${msg}`)
      failed.set(name, msg)
      stopped.add(name)
    }
  }

  /**
   * now: one sighting is enough (it was put to sleep by hand, or slept when it was locked). What it begins is in
   * `working`. Whether it was seen stopped, and is not marked yet.
   */
  function check(name: string, s: Seen | undefined, now: boolean): boolean {
    const lock = d.lockOf(name)
    if (!lock || working.has(name) || busy(name, s)) return false
    const status = s?.status ?? 'deep_sleep'
    if (lock.asleep ? status === 'deep_sleep' : !ASLEEP.has(status)) return false
    if (!lock.asleep && !now && !stopped.has(name)) return true
    working.set(name, enforce(name).finally(() => working.delete(name)))
    return false
  }

  const busy = (name: string, s?: Seen): boolean => comingUp(s?.busy) || !!s?.busy?.removing || !!s?.busy?.startUnderWay || d.underWay(name) || d.held(name)

  return {
    /** One round over the locked sandboxes; resolves once what it began has ended. Skipped while another asks Docker. */
    async runOnce(): Promise<void> {
      if (asking) return
      asking = true
      const names: string[] = []
      try {
        names.push(...d.locked())
        // A Docker error: what was seen before still counts
        const states = names.length ? await d.states() : new Map<string, Seen>()
        stopped = new Set(names.filter(name => check(name, states.get(name), false)))
      } catch { /* the next round */ } finally { asking = false }
      await Promise.all(names.map(name => working.get(name)))
    },
    /** Right after a Lock, a Sleep or a Deep sleep. Never throws. */
    async look(name: string): Promise<void> {
      if (!d.lockOf(name)) return
      const states = await d.states().catch(() => null)
      if (!states) return
      check(name, states.get(name), true)
      await working.get(name)
    },
    /** Once what the watch is doing with it has ended: it can be started then. */
    async settled(name: string): Promise<void> { await working.get(name) },
  }
}

export const lockWatch = createLockWatch()

export function startLockWatch(): void {
  void lockWatch.runOnce()
  setInterval(() => { void lockWatch.runOnce() }, LOCK_WATCH_MS)
}
