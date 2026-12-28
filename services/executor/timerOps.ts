import { composeStart, composeStop, startUnderWay } from '../compose'
import { containerRunState, getSandboxState } from '../docker'
import { envoyBeforeStart } from '../egress/beforeStart'
import { readNote } from '../egress/moveNote'
import { assertMayStart } from './hostRoots'
import { isBarred, startedAgain } from './moveState'
import { holdOf, resumingOf } from '../hold'
import { lockOf } from '../lock'
import { markAsleep } from '../lockWrite'
import { isRemoving } from '../removing'
import { claimStart } from '../startClaim'
import { sandboxDir, sandboxParent } from '../sandboxPaths'
import { changing, markWoken } from './busy'
import { notMadeAgain } from './notMadeAgain'
import { isPaused } from './pausedList'
import { takeDownNow } from './takeDown'

/** What the web's timers ask for, where the look and the act must be one. */

const STOPPED = new Set(['exited', 'created', 'dead'])

/** A create, a start, a delete or its container being made anew; or held for a backup or a restore, or still to be started after one, after a stop of the whole server, or once its containers may be started */
const underWay = (name: string): boolean => changing(name) || startUnderWay(`${sandboxParent(name)}/${name}/docker-compose.yml`)
  || holdOf(name) !== null || resumingOf(name) !== null || isPaused(name) || isBarred(name)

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
export const companionsOf = (name: string): string[] => [`${name}-frps`, `${name}-socat`, `${name}-egress`, `${name}-dns`]

/** Its last failed try to make the rest of it, by name: the watch comes back every minute, and each would be a line and an audit event */
const triedInVain = new Map<string, string>()

/** What a renew cut short left to be made. A failure is said and thrown once per reason */
async function makeTheRest(name: string): Promise<void> {
  try { await envoyBeforeStart(name); triedInVain.delete(name) } catch (err) {
    const why = err instanceof Error ? err.message : String(err)
    const reason = why.replace(/[0-9a-f]{12,}/g, '') // Docker's ids differ each time
    if (triedInVain.get(name) === reason) return
    triedInVain.set(name, reason)
    console.error(`[egress] ${name}: ${why}. Tried again every minute or so while it runs; said again only when the reason changes`)
    throw err
  }
}

function halfRenewed(dir: string): boolean {
  try { return !!readNote(dir)?.renew?.length } catch { return false }
}

/**
 * Starts the sandbox's stopped containers when some beside it have been stopped for long; which they were. Only of one
 * that runs: this start starts the whole project, and one that sleeps wakes within its owner's limits (sandbox.start).
 * One made anew only in part (egress/renew.ts) lacks a container, and none has stopped: the rest is made here.
 */
export async function restartCompanionsOnce(name: string): Promise<{ stopped: string[] }> {
  const dir = sandboxDir(name)
  // Held (a backup, a restore), on its way out, or stopped with the whole server: stopped on purpose
  const onPurpose = () => holdOf(name) !== null || isRemoving(name) || isPaused(name)
  const runs = async () => (await containerRunState(name))?.running === true
  if (!dir || onPurpose() || !await runs()) return { stopped: [] }
  const stopped = longStopped(await Promise.all(companionsOf(name).map(async n => ({ name: n, state: await containerRunState(n) }))), Date.now())
  if (onPurpose()) return { stopped: [] }
  if (!stopped.length) {
    // Not while it is being started or made anew: the note may be of that, and goes at its end
    const own = halfRenewed(dir) && !underWay(name) ? claimStart(name) : null
    try { if (own) await makeTheRest(name) } finally { own?.release() }
    return { stopped: [] }
  }
  await assertMayStart(name)
  // A stopped gateway among them starts with its Envoy file as the rules say now
  await envoyBeforeStart(name)
  // Asked again, last: it may have been put to sleep meanwhile
  if (!await runs() || onPurpose()) return { stopped: [] }
  markWoken(name)
  await composeStart(`${dir}/docker-compose.yml`)
  startedAgain(name)
  return { stopped }
}
