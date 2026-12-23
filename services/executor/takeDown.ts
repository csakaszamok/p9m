import fs from 'fs'
import { composeDown, composeStop } from '../compose'
import { asleepSince, isDeepSleepDue } from '../deepSleepDue'
import { getSandboxState } from '../docker'
import { holdOf } from '../hold'
import { resumeDone } from '../holdWrite'
import { rememberLastRunning } from '../lastRunning'
import { markAsleepNow } from '../lockWrite'
import { nudgeTraefik, removeProjectContainers } from '../project'
import { sandboxParent } from '../sandboxPaths'
import { keepLastPrune } from '../sleepPrune'
import { fileTurn } from './moveState'
import { assertMadeAgain, notMadeAgain } from './notMadeAgain'

/** Deep sleep: a sandbox's containers go, its data stays. */

const errMsg = (err: unknown): string => err instanceof Error ? err.message : String(err)

/** Containers and network down, volumes and files kept; the next request (or Wake) rebuilds it. */
const takeDown = (name: string): Promise<void> => fileTurn(name, async () => {
  const composePath = `${sandboxParent(name)}/${name}/docker-compose.yml`
  const there = fs.existsSync(composePath)
  // Stopped first, with the service's own grace period: its prune line is written during the stop. Then the
  // line is kept, as the log goes with the container.
  if (there) await composeStop(composePath).catch(err => console.warn(`[deep-sleep] ${name}: stop before down failed:`, errMsg(err)))
  await keepLastPrune(name)
  if (there) await composeDown(composePath)
  await removeProjectContainers(name)
  await nudgeTraefik()
})

/** Deep sleep on request (the "Deep sleep" button): right away, also for a running sandbox. */
export async function deepSleepNow(name: string): Promise<void> {
  assertMadeAgain(name)
  resumeDone(name)
  await takeDownNow(name)
  markAsleepNow(name) // a locked one: nothing starts it from here on
  console.log(`[deep-sleep] ${name} put into deep sleep on request`)
}

/** The same, also for a held sandbox: without its containers nothing can start it (a restore). */
export async function takeDownNow(name: string): Promise<void> {
  assertMadeAgain(name)
  // Its containers go: keep when it last ran (now, if it was running)
  const state = await getSandboxState(name).catch(() => null)
  if (state) rememberLastRunning(`${sandboxParent(name)}/${name}`, state.status === 'running' ? new Date().toISOString() : state.finishedAt)
  await takeDown(name)
}

/** The scheduler's: only when its time has come, looked at again here. */
export async function deepSleepIfDue(name: string, now = new Date()): Promise<void> {
  // Stopped for a backup or a restore, which starts it again
  if (holdOf(name)) return
  // Never to be made again: it stays asleep on the containers it has
  if (notMadeAgain(name)) return
  // Sablier may have started it since the scan
  const state = await getSandboxState(name)
  if (!state || !isDeepSleepDue(state, now)) return
  // Its container, and with it Docker's FinishedAt, goes: keep when it last ran
  rememberLastRunning(`${sandboxParent(name)}/${name}`, state.finishedAt)
  await takeDown(name)
  console.log(state.staleNetwork
    ? `[deep-sleep] ${name} points at a removed network, down (the next request rebuilds it)`
    : `[deep-sleep] ${name} asleep since ${new Date(asleepSince(state) ?? 0).toISOString()}, down`)
}
