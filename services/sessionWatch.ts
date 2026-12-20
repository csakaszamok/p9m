import { comingUp, executor, systemCaller } from './executor'
import { listManagedContainers, getSandboxState, containerRunState } from './docker'
import { readSessionInstances } from './sleepTimes'
import { deepSleepIntervalMs } from './deepSleep'
import { recordWake, refusedStart } from './audit/wakeEvent'
import { SYSTEM } from './audit/event'
import { claimStart, type StartClaim } from './startClaim'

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
  /** The sandbox's frps, socat and egress gateway containers that have been stopped for a while (not a stop under way) */
  stoppedCompanions: (name: string) => Promise<string[]>
  /** The sandbox has an egress gateway (its compose file names one) */
  hasGateway: (name: string) => Promise<boolean>
  /** Starts the sandbox's stopped containers and opens its session */
  heal: (name: string) => Promise<void>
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

/** Longer than any runtime's stop grace period (qemu 4 min): a stop under way stops the companions first. */
export const COMPANION_GRACE_MS = 5 * 60_000

/** Of the given container states, the names stopped for at least COMPANION_GRACE_MS; a missing container is not counted. */
export function longStopped(states: { name: string; state: { running: boolean; finishedAt: string } | null }[], now: number): string[] {
  return states
    .filter(({ state }) => state && !state.running && now - Date.parse(state.finishedAt) >= COMPANION_GRACE_MS)
    .map(({ name }) => name)
}

async function runningSandboxes(): Promise<{ name: string; startedAt: string }[]> {
  const out: { name: string; startedAt: string }[] = []
  for (const { name, status } of await listManagedContainers()) {
    if (status !== 'running') continue
    const state = await getSandboxState(name)
    if (state?.status === 'running') out.push({ name, startedAt: state.startedAt ?? '' })
  }
  return out
}

/** The containers beside the sandbox that sleep and wake with it; one it does not have is missing, and not counted. */
export const companionsOf = (name: string): string[] => [`${name}-frps`, `${name}-socat`, `${name}-egress`]

async function stoppedCompanions(name: string): Promise<string[]> {
  const [{ holdOf }, { sablierStopping }] = await Promise.all([import('./hold'), import('./wake')])
  // Held (a backup, a restore) or being stopped by p9m: stopped on purpose
  if (holdOf(name) !== null || sablierStopping(name)) return []
  return longStopped(await Promise.all(companionsOf(name).map(async n => ({ name: n, state: await containerRunState(n) }))), Date.now())
}

async function heal(name: string): Promise<void> {
  const [{ composeStart }, { sandboxDir }, { markWoken, primeSablierSession }] = await Promise.all([import('./compose'), import('./sandboxPaths'), import('./wake')])
  const dir = sandboxDir(name)
  if (!dir) return
  markWoken(name)
  // A stopped gateway among them starts with its Envoy file as the rules say now
  await (await import('./egress/beforeStart')).envoyBeforeStart(name)
  await composeStart(`${dir}/docker-compose.yml`)
  // Up to 2.5 min: the router appears once socat is healthy
  primeSablierSession(name, 150).catch(() => {})
}

export async function stoppedNeverSleep(): Promise<{ name: string; since: string }[]> {
  const [{ sleepSettingsOf }, { sleptByHand }, { holdOf }, { lockOf }, { sablierStopping }] = await Promise.all([
    import('./sleepSettings'), import('./sleptByHand'), import('./hold'), import('./lock'), import('./wake')])
  const out: { name: string; since: string }[] = []
  for (const { name, status } of await listManagedContainers()) {
    if (status !== 'exited' && status !== 'created') continue
    if (sleepSettingsOf(name).idle_timeout !== 'off' || sleptByHand(name) || lockOf(name)) continue
    if (holdOf(name) !== null || sablierStopping(name)) continue
    const state = await executor().call(systemCaller('session-watch'), 'sandbox.state', { name })
    if (comingUp(state?.busy) || state?.busy?.removing) continue
    if (state && state.status !== 'running') out.push({ name, since: `${state.status} ${state.finishedAt} ${state.createdAt ?? ''}` })
  }
  return out
}

/**
 * The session watch's start: only when no other start of the sandbox is under way (that one is the wake the audit log
 * names), within its claim. True when this call woke it, false when it did not (another start, or it ran already).
 */
export async function startNeverSleeping(name: string, start: (name: string, opts: { claim: StartClaim }) => Promise<'started' | 'running'>): Promise<boolean> {
  const claim = claimStart(name)
  if (!claim) return false
  try { return (await start(name, { claim })) !== 'running' } finally { claim.release() }
}

const defaults: SessionWatchDeps = {
  running: runningSandboxes,
  sessions: readSessionInstances,
  prime: async name => (await import('./wake')).primeSablierSession(name, 3),
  stoppedCompanions,
  hasGateway: async name => (await import('./egress/gateways')).gatewayOf(name) !== null,
  heal,
  stoppedNeverSleep,
  start: async name => startNeverSleeping(name, async (n, o) => (await import('./sandbox')).sandboxService.startSandbox(n, o)),
  woke: (name, ok) => recordWake(name, ok, { by: 'session watch', channel: 'system', actor: SYSTEM }),
  started: async name => (await import('./sleepPrune')).keepLastPrune(name),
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
          const down = await d.stoppedCompanions(name)
          if (!down.length) continue
          d.log(`${name} runs, but ${down.join(' and ')} stopped: starting them, so its apps are reachable and it sleeps after its idle timeout`)
          healed.add(name)
          try { await d.heal(name) } catch (err) { d.log(`${name}: could not start them: ${err instanceof Error ? err.message : err}`) }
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
