import { moveProblem } from './moveState'
import type { Busy, SandboxMeta } from './types'

async function withBusy<T extends { name: string }>(s: T): Promise<T & { busy?: Busy }> {
  const { busyOf } = await import('./busy')
  const busy = await busyOf(s.name)
  const problem = moveProblem(s.name)
  return { ...s, ...(problem ? { not_moved: problem } : {}), ...(busy ? { busy } : {}) }
}

/** The sandboxes (those in deep sleep too), with what is being done to each; name: only that one */
export async function listSandboxes(name?: string): Promise<Array<SandboxMeta & { busy?: Busy }>> {
  const { listManagedContainers } = await import('../docker')
  const { deepSleepingSandboxes, deepSleepMeta } = await import('../deepSleeping')
  const live = await listManagedContainers()
  if (name === undefined) return Promise.all([...live, ...deepSleepingSandboxes(live)].map(withBusy))
  const one = live.find(s => s.name === name) ?? deepSleepMeta(name)
  return one ? [await withBusy(one)] : []
}

/** As the web lists them (sandboxView.ts listSandboxStates): one being created, or whose create the web still finishes,
 * reads as creating. For the executor's own work (backups, the disk sampler) and the running limits (quota.ts) */
export async function sandboxStates(): Promise<SandboxMeta[]> {
  const { beingCreated } = await import('../finishingCreates')
  return (await listSandboxes()).map(({ busy, ...s }) => beingCreated(s.name, busy) ? { ...s, status: 'creating' } : s)
}
