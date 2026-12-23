import { composeStart, composeStop, startUnderWay } from '../compose'
import { containerRunState, getSandboxState } from '../docker'
import { envoyBeforeStart } from '../egress/beforeStart'
import { startedAgain } from './moveState'
import { holdOf, resumingOf } from '../hold'
import { lockOf } from '../lock'
import { markAsleep } from '../lockWrite'
import { isRemoving } from '../removing'
import { sandboxDir, sandboxParent } from '../sandboxPaths'
import { changing, markWoken } from './busy'
import { notMadeAgain } from './notMadeAgain'
import { takeDownNow } from './takeDown'

/** What the web's timers ask for, where the look and the act must be one. */

const STOPPED = new Set(['exited', 'created', 'dead'])

/** A create, a start, a delete or its container being made anew; or held for a backup or a restore, or still to be started after one */
const underWay = (name: string): boolean => changing(name) || startUnderWay(`${sandboxParent(name)}/${name}/docker-compose.yml`)
  || holdOf(name) !== null || resumingOf(name) !== null

/**
 * A locked sandbox that sleeps is marked so, and its containers go: Sablier has nothing left to start. enforced: it ran
 * although it was marked, and was taken down. Nothing while something is under way with it.
 */
export async function enforceLockOnce(name: string): Promise<{ enforced: boolean }> {
  // Before Docker is asked too: its answer may be from before the end of a start
  if (!lockOf(name) || underWay(name)) return { enforced: false }
  const state = await getSandboxState(name)
  // No await from here to the mark: nothing begins between the question and it
  const lock = lockOf(name)
  if (!lock || underWay(name)) return { enforced: false }
  const running = state !== null && !STOPPED.has(state.status)
  if (!lock.asleep) {
    if (running) return { enforced: false }
    markAsleep(name)
    console.log(`[lock] ${name} is locked and asleep: nothing starts it until it is unlocked`)
  }
  if (!state) return { enforced: false }
  // One that could not be made again after an unlock is only stopped: were it started, it is stopped again at the next look
  if (notMadeAgain(name)) { if (running) await composeStop(`${sandboxParent(name)}/${name}/docker-compose.yml`) }
  else await takeDownNow(name)
  return { enforced: lock.asleep === true && running }
}

/** Longer than any runtime's stop grace period (qemu 4 min): a stop under way stops the companions first. */
export const COMPANION_GRACE_MS = 5 * 60_000

/** Of the given container states, the names stopped for at least COMPANION_GRACE_MS; a missing container is not counted. */
export function longStopped(states: { name: string; state: { running: boolean; finishedAt: string } | null }[], now: number): string[] {
  return states
    .filter(({ state }) => state && !state.running && now - Date.parse(state.finishedAt) >= COMPANION_GRACE_MS)
    .map(({ name }) => name)
}

/** The containers beside the sandbox that sleep and wake with it; one it does not have is missing, and not counted. */
export const companionsOf = (name: string): string[] => [`${name}-frps`, `${name}-socat`, `${name}-egress`]

/**
 * Starts the sandbox's stopped containers when some beside it have been stopped for long; which they were. Only of one
 * that runs: this start starts the whole project, and one that sleeps wakes within its owner's limits (sandbox.start).
 */
export async function restartCompanionsOnce(name: string): Promise<{ stopped: string[] }> {
  const dir = sandboxDir(name)
  // Held (a backup, a restore) or on its way out: stopped on purpose
  const onPurpose = () => holdOf(name) !== null || isRemoving(name)
  const runs = async () => (await containerRunState(name))?.running === true
  if (!dir || onPurpose() || !await runs()) return { stopped: [] }
  const stopped = longStopped(await Promise.all(companionsOf(name).map(async n => ({ name: n, state: await containerRunState(n) }))), Date.now())
  if (!stopped.length || onPurpose()) return { stopped: [] }
  // A stopped gateway among them starts with its Envoy file as the rules say now
  await envoyBeforeStart(name)
  // Asked again, last: it may have been put to sleep meanwhile
  if (!await runs() || onPurpose()) return { stopped: [] }
  markWoken(name)
  await composeStart(`${dir}/docker-compose.yml`)
  startedAgain(name)
  return { stopped }
}
