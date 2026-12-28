import { composeStop, startUnderWay } from '../compose'
import { projectContainers } from '../docker'

/** How long Docker's list may lag behind a stop that has ended */
const LIST_TRIES = 20, LIST_PAUSE_MS = 100

/** The looks under way, per sandbox: a second start waits for the first one's, instead of stopping what that one starts */
const looks = new Map<string, Promise<void>>()

/**
 * Before the containers of a sleeping sandbox are started: ends a stop of them that is still under way. Sablier stops
 * them side by side, and a visit in that same second finds the sandbox stopped but one beside it still running.
 * `docker compose start` leaves a running container as it is, so that one would stop a moment later and stay stopped:
 * the sandbox runs, and its apps never answer. The stop here waits until all of them have stopped.
 */
export function endStopUnderWay(name: string, composePath: string): Promise<void> {
  let p = looks.get(name)
  if (!p) {
    p = look(name, composePath).finally(() => looks.delete(name))
    looks.set(name, p)
  }
  return p
}

async function look(name: string, composePath: string): Promise<void> {
  try {
    const all = await projectContainers(name)
    if (all.some(c => c.service === 'sandbox' && c.state === 'running')) return
    const left = all.filter(c => c.state === 'running').map(c => c.service)
    // Half started looks the same as half stopped. Asked last: nothing may begin between this and the stop
    if (!left.length || startUnderWay(composePath)) return
    console.log(`[start] ${name} is still falling asleep (${left.join(', ')}): started once all of it has stopped`)
    await composeStop(composePath)
    // Docker's list may still call the last one running for a moment, and `docker compose start` goes by that list
    for (let i = 0; i < LIST_TRIES && (await projectContainers(name)).some(c => c.state === 'running'); i++) {
      await new Promise(res => setTimeout(res, LIST_PAUSE_MS))
    }
  } catch (err) {
    // Not a reason to leave it asleep: if something is wrong, the start itself says what
    console.warn(`[start] ${name}: could not wait for the end of its stop (${err instanceof Error ? err.message : String(err)})`)
  }
}
