import path from 'path'
import { asleepSince } from '../deepSleepDue'
import { readKept, writeKept } from '../lastRunning'
import type { SandboxState } from './types'

/**
 * A sandbox's containers made anew while it sleeps (an upgrade): Docker's time of its last stop goes with the old one, so
 * it is noted in the sandbox's folder (services/lastRunning.ts). Else its wait for deep sleep would begin again each time.
 */

/** Its container's state; null: it has none, or Docker does not say */
async function stateNow(dir: string): Promise<SandboxState | null> {
  try { return await (await import('../docker')).getSandboxState(path.basename(dir)) } catch { return null }
}

/** Before the containers of the sandbox in this folder are taken down to be made anew: since when it sleeps, if it does. Never throws */
export async function noteAsleep(dir: string): Promise<void> {
  const state = await stateNow(dir), since = state && asleepSince(state)
  if (!state || !since) return
  const iso = new Date(since).toISOString()
  // Only a stop tells when it last ran: what an earlier note says of that stays
  const at = state.status === 'exited' ? iso : readKept(dir).at
  writeKept(dir, { ...(at ? { at } : {}), asleepSince: iso })
}

/** Makes them (make), still stopped: the new ones sleep since the old ones did */
export async function remadeAsleep(dir: string, make: () => Promise<void>): Promise<void> {
  await noteAsleep(dir)
  await make()
  const state = await stateNow(dir), kept = readKept(dir)
  if (state?.status === 'created' && state.createdAt && kept.asleepSince) writeKept(dir, { ...kept, container: state.createdAt })
}
