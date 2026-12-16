import { recordEvent } from './audit'
import { SYSTEM } from './audit/event'
import { sandboxOwner } from './audit/owner'
import { lockedNames, lockOf, markAsleep, type Lock } from './lock'

/**
 * Sees a locked sandbox (lock.ts) fall asleep, marks it so, and removes its containers, as deep sleep does. Sablier can
 * start a stopped sandbox without Purgatorium while Traefik still has its router: without containers there is nothing to
 * start. One it started all the same is taken down again.
 */
export const LOCK_WATCH_MS = 5000

export interface LockWatchDeps {
  locked(): string[]
  lockOf(name: string): Lock | null
  markAsleep(name: string): void
  /** Before underWay and held are asked without states */
  ready(): Promise<void>
  /** The status of each sandbox that has a container; it throws when Docker does not answer */
  states(): Promise<Map<string, string>>
  /** A create, a start, a restart, a stop or a delete, or its container being made anew */
  underWay(name: string): boolean
  /** Held for a backup or a restore, or let go and still to be started again */
  held(name: string): boolean
  takeDown(name: string): Promise<void>
  /** It ran although it was locked and asleep, and was taken down */
  enforced(name: string): void
  log(msg: string): void
}

// Imported when they are used: sandbox.ts asks this module for a look
const load = async () => {
  const [docker, compose, hold, wake, removing, claim, paths, deepSleep] = await Promise.all([
    import('./docker'), import('./compose'), import('./hold'), import('./wake'), import('./removing'), import('./startClaim'), import('./sandboxPaths'), import('./deepSleep')])
  return { docker, compose, hold, wake, removing, claim, paths, deepSleep }
}
let loaded: Awaited<ReturnType<typeof load>> | undefined

const defaults: LockWatchDeps = {
  locked: lockedNames,
  lockOf,
  markAsleep,
  ready: async () => { loaded ??= await load() },
  states: async () => {
    loaded ??= await load()
    return new Map((await loaded.docker.listManagedContainers()).map(c => [c.name, c.status]))
  },
  // After states(), so loaded; synchronous, so that nothing begins between the question and the mark
  underWay: name => {
    const { compose, wake, removing, claim, paths } = loaded!
    return claim.startInProgress(name) || wake.isCreating(name) || wake.sablierStopping(name) || removing.isRemoving(name)
      || compose.startUnderWay(`${paths.sandboxParent(name)}/${name}/docker-compose.yml`)
  },
  held: name => loaded!.hold.holdOf(name) !== null || loaded!.hold.resumingOf(name) !== null,
  takeDown: async name => {
    const { wake, deepSleep } = loaded!
    // As in stopSandbox: a session probe that reaches its router once it is stopped would start it again
    await wake.cancelSablierPrime(name)
    try { await deepSleep.takeDownNow(name) } finally { wake.sablierStopDone(name) }
  },
  enforced: name => {
    try {
      const owner = sandboxOwner(name)
      void recordEvent({ action: 'sandbox.lock.enforced', outcome: 'ok', channel: 'system', actor: SYSTEM, target: { kind: 'sandbox', name, ...(owner ? { owner } : {}) } })
    } catch { /* the audit log never gets in the way */ }
  },
  log: msg => console.log(`[lock] ${msg}`),
}

const STOPPED = new Set(['exited', 'created', 'dead'])
const errMsg = (err: unknown) => err instanceof Error ? err.message : String(err)

export function createLockWatch(over: Partial<LockWatchDeps> = {}) {
  const d = { ...defaults, ...over }
  // Seen stopped by the last round: a stop that a start follows at once (an upgrade, say) is no sleep
  let stopped = new Set<string>()
  const failed = new Map<string, string>()
  /** Being taken down: a stop can take minutes, and nothing else waits for it */
  const working = new Map<string, Promise<void>>()
  let asking = false

  async function down(name: string, enforced: boolean): Promise<void> {
    try {
      await d.takeDown(name)
      failed.delete(name)
      if (!enforced) return
      d.log(`${name} was started although it is locked: taken down again`)
      d.enforced(name)
    } catch (err) { tell(name, err) }
  }

  /** An error, once per message; the next round tries again. */
  function tell(name: string, err: unknown): void {
    const msg = errMsg(err)
    if (failed.get(name) !== msg) d.log(`${name}: could not take it down: ${msg}`)
    failed.set(name, msg)
  }

  /**
   * now: one sighting is enough (it was put to sleep by hand, or slept when it was locked). Synchronous: nothing begins
   * between the questions and the mark. What it begins is in `working`. Whether it was seen stopped, and not marked yet.
   */
  function check(name: string, status: string | undefined, now: boolean): boolean {
    const lock = d.lockOf(name)
    if (!lock || working.has(name) || d.underWay(name) || d.held(name)) return false
    const running = status !== undefined && !STOPPED.has(status)
    if (!lock.asleep) {
      if (running) return false
      if (!now && !stopped.has(name)) return true
      try { d.markAsleep(name) } catch (err) { tell(name, err); return true }
      d.log(`${name} is locked and asleep: nothing starts it until it is unlocked`)
    }
    if (status !== undefined) {
      const p = down(name, lock.asleep === true && running).finally(() => working.delete(name))
      working.set(name, p)
    }
    return false
  }

  return {
    /** One round over the locked sandboxes; resolves once what it began has ended. Skipped while another asks Docker. */
    async runOnce(): Promise<void> {
      if (asking) return
      asking = true
      const names: string[] = []
      try {
        names.push(...d.locked())
        // A Docker error: what was seen before still counts
        const states = names.length ? await d.states() : new Map<string, string>()
        stopped = new Set(names.filter(name => check(name, states.get(name), false)))
      } catch { /* the next round */ } finally { asking = false }
      await Promise.all(names.map(name => working.get(name)))
    },
    /** Right after a Lock, a Sleep or a Deep sleep. Never throws. */
    async look(name: string): Promise<void> {
      if (!d.lockOf(name)) return
      try { await d.ready() } catch { return }
      // Starting already: Docker's answer may be from before that ends. The rounds look at it
      if (d.underWay(name) || d.held(name)) return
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
