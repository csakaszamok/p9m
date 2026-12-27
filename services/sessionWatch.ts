import { comingUp, executor, systemCaller } from './executor'
import { holdOf } from './hold'
import { lockOf } from './lock'
import { openSleepSession, primeSablierSession } from './sleepSession'
import { sleepSettingsOf } from './sleepSettings'
import { sleptByHand } from './sleptByHand'
import { sablierStopping } from './wake'
import { readSessionInstances } from './sleepTimes'
import { deepSleepIntervalMs } from './deepSleep'
import { recordWake, refusedStart } from './audit/wakeEvent'
import { SYSTEM } from './audit/event'

const CALLER = systemCaller('session-watch')

/**
 * Sablier only puts a sandbox to sleep once it has a session, and p9m opens one after every start it makes.
 * A sandbox started any other way (Docker restarting it, `docker compose start`, or p9m restarted while it was
 * opening the session) would run without one: never sleeping, "no traffic yet" until someone opens an app.
 * Each scan finds those and opens their session.
 *
 * A session can also cover only a part of a sandbox. Sablier learns of new containers from Docker's events, and hears
 * none for some seconds after docker-filter restarted: of a sandbox made then it may know socat alone, and the request
 * that opens the session opens it for what is known. Sablier finds the rest within 30 s, but gives it no session: socat
 * would stop after the idle timeout, the sandbox run on out of reach. Each scan opens the session of those again.
 *
 * A sandbox can also run while its frps and socat are stopped: Sablier stopped them when their session ran out, but
 * not the sandbox container, made anew since (an image migration at p9m's start) and so outside that session. Without
 * socat it has no router: its apps are out of reach, and no session can be opened for it. Each scan starts those again.
 *
 * A sandbox that never sleeps (idle_timeout off) can still be stopped by something else than a Sleep: Docker, a host
 * restart, a migration that made it anew without starting it. Nothing would wake it: an address routed to it past
 * Sablier (a domain of its own) answers 502. Each scan starts those again, unless put to sleep on purpose.
 *
 * Every start it sees also means a stop before it, and Sablier's do not pass p9m: what the cleaning of that stop freed is
 * counted then (sleepPrune), while the line is still near the end of the container's log.
 */
export interface SessionWatchDeps {
  running: () => Promise<{ name: string; startedAt: string }[]>
  /** The containers that have a session, per group, or null when Sablier's /metrics cannot be read */
  sessions: () => Promise<Map<string, Set<string>> | null>
  prime: (name: string) => Promise<boolean>
  /** Starts the sandbox's frps, socat and egress gateway again when they have been stopped for a while (not a stop under way), and opens its session; which of them were stopped */
  restartCompanions: (name: string) => Promise<string[]>
  /** The sandbox has an egress gateway (its compose file names one) */
  hasGateway: (name: string) => Promise<boolean>
  /** Stopped sandboxes that never sleep, not put to sleep on purpose, not held or busy; since: when they stopped */
  stoppedNeverSleep: () => Promise<{ name: string; since: string }[]>
  /** Wakes the sandbox as Start does (within its owner's limits); false when this call did not wake it */
  start: (name: string) => Promise<boolean | void>
  /** The audit log: a start of it that succeeded, or failed (sandbox.wake) */
  woke: (name: string, ok: boolean) => void
  /** The sandbox started since the last scan (or p9m did): counts what its last stop freed */
  started: (name: string) => Promise<void>
  log: (msg: string) => void
}

async function runningSandboxes(): Promise<{ name: string; startedAt: string }[]> {
  const out: { name: string; startedAt: string }[] = []
  for (const { name, status } of await executor().call(CALLER, 'sandboxes.list', {})) {
    if (status !== 'running') continue
    const state = await executor().call(CALLER, 'sandbox.state', { name })
    if (state?.status === 'running') out.push({ name, startedAt: state.startedAt ?? '' })
  }
  return out
}

async function restartCompanions(name: string): Promise<string[]> {
  // Being stopped by p9m: stopped on purpose
  if (sablierStopping(name)) return []
  const { stopped } = await executor().call(CALLER, 'timers.restartCompanions', { name })
  if (stopped.length) openSleepSession(name)
  return stopped
}

export async function stoppedNeverSleep(): Promise<{ name: string; since: string }[]> {
  const out: { name: string; since: string }[] = []
  for (const { name, status } of await executor().call(CALLER, 'sandboxes.list', {})) {
    if (status !== 'exited' && status !== 'created') continue
    if (sleepSettingsOf(name).idle_timeout !== 'off' || sleptByHand(name) || lockOf(name)) continue
    if (holdOf(name) !== null || sablierStopping(name)) continue
    const state = await executor().call(CALLER, 'sandbox.state', { name })
    // paused: the whole server is being stopped, and its next start wakes it
    if (comingUp(state?.busy) || state?.busy?.removing || state?.busy?.paused) continue
    if (state && state.status !== 'running') out.push({ name, since: `${state.status} ${state.finishedAt} ${state.createdAt ?? ''}` })
  }
  return out
}

const defaults: SessionWatchDeps = {
  running: runningSandboxes,
  sessions: readSessionInstances,
  prime: name => primeSablierSession(name, 3),
  restartCompanions,
  hasGateway: async name => (await import('./egress/gateways')).gatewayOf(name) !== null,
  stoppedNeverSleep,
  // Only when no other start of it is under way (that one is the wake the audit log names)
  start: async name => (await (await import('./sandbox')).sandboxService.startSandbox(CALLER, name, { unlessUnderWay: true })) === 'started',
  woke: (name, ok) => recordWake(name, ok, { by: 'session watch', channel: 'system', actor: SYSTEM }),
  started: name => executor().call(CALLER, 'timers.keepPrune', { name }),
  log: msg => console.log(`[sleep] ${msg}`),
}

/**
 * How often a session that covers only a part is opened again before the sandbox is left as it is. Each time renews the
 * part that has one: a container that never gets one (a runtime of the admin's own without its Sablier labels) would
 * otherwise keep the sandbox awake for good.
 */
export const PARTIAL_TRIES = 3

/** Every container of a sandbox that sleeps with it (the runtimes' sablier.group); not kata's dns, harmless if it runs on. */
const membersOf = (name: string, gateway: boolean): string[] => [name, `${name}-frps`, `${name}-socat`, ...(gateway ? [`${name}-egress`] : [])]

export function createSessionWatch(over: Partial<SessionWatchDeps> = {}) {
  const d = { ...defaults, ...over }
  // Sandbox → its start time, when the last scan saw it running without a session, or with one for a part of it. Only the second sighting of
  // the same run counts: right after a session runs out, Sablier is stopping the sandbox, and a new session would
  // wake it again.
  let missing = new Map<string, string>()
  // Sandbox → how often its session was opened again for covering only a part; forgotten once it covers all of it
  const partial = new Map<string, number>()
  // A sandbox that never sleeps → its stop, when the last scan saw it stopped; the last failed start's message
  let stopped = new Map<string, string>()
  const failed = new Map<string, string>()
  // Sandbox → its start time at the last scan
  let starts = new Map<string, string>()
  const woke = (name: string, ok: boolean): void => { try { d.woke(name, ok) } catch { /* never in the way of the scan */ } }
  async function startNeverSleep(): Promise<void> {
    const seen = new Map<string, string>()
    for (const { name, since } of await d.stoppedNeverSleep()) {
      // The second sighting of the same stop: a restart stops it for a moment, then starts it
      if (stopped.get(name) !== since) { seen.set(name, since); continue }
      seen.set(name, since)
      try {
        if (!failed.has(name)) d.log(`${name} never sleeps, but was stopped (not by a Sleep): starting it`)
        const started = await d.start(name)
        failed.delete(name)
        if (started !== false) woke(name, true)
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (failed.get(name) !== msg) {
          d.log(`${name}: could not start it: ${msg}`)
          // A limit or a hold started nothing: no wake. A failure once per reason, as the log line
          if (!refusedStart(err)) woke(name, false)
        }
        failed.set(name, msg)
      }
    }
    for (const name of failed.keys()) if (!seen.has(name)) failed.delete(name)
    stopped = seen
  }
  return {
    async runOnce(): Promise<void> {
      try {
        await startNeverSleep().catch(err => console.error('[sleep] never-sleep scan failed:', err instanceof Error ? err.message : err))
        const running = await d.running()
        const before = starts
        starts = new Map(running.map(r => [r.name, r.startedAt]))
        for (const { name, startedAt } of running) if (before.get(name) !== startedAt) await d.started(name).catch(() => {})
        const healed = new Set<string>()
        for (const { name } of running) {
          try {
            const down = await d.restartCompanions(name)
            if (!down.length) continue
            d.log(`${name} ran, but ${down.join(' and ')} had stopped: started again, so its apps are reachable and it sleeps after its idle timeout`)
          } catch (err) { d.log(`${name}: could not start its stopped containers again: ${err instanceof Error ? err.message : err}`) }
          healed.add(name)
        }
        const sessions = await d.sessions()
        if (!sessions) return
        const seen = new Map<string, string>()
        for (const { name, startedAt } of running) {
          const open = sessions.get(name)
          if (open && membersOf(name, await d.hasGateway(name).catch(() => false)).every(c => open.has(c))) { partial.delete(name); continue }
          if (healed.has(name) || (open && (partial.get(name) ?? 0) >= PARTIAL_TRIES)) continue
          if (missing.get(name) !== startedAt) { seen.set(name, startedAt); continue }
          if (open) partial.set(name, (partial.get(name) ?? 0) + 1)
          d.log(open
            ? `${name} has a Sablier session for only a part of it (${[...open].join(', ')}): opening it again, so all of it sleeps after its idle timeout`
            : `${name} was running without a Sablier session (started outside p9m?): opening one, so it sleeps after its idle timeout`)
          await d.prime(name)
        }
        for (const name of partial.keys()) if (!running.some(r => r.name === name)) partial.delete(name)
        missing = seen
      } catch (err) {
        console.error('[sleep] session scan failed:', err instanceof Error ? err.message : err)
      }
    },
  }
}

export function startSessionWatch(): void {
  const w = createSessionWatch()
  setInterval(() => { void w.runOnce() }, deepSleepIntervalMs())
}
