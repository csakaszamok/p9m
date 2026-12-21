import type { Busy, SandboxMeta } from './types'

async function withBusy<T extends { name: string }>(s: T): Promise<T & { busy?: Busy }> {
  const { busyOf } = await import('./busy')
  const busy = await busyOf(s.name)
  return busy ? { ...s, busy } : s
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

/** For the executor's own work (backups, the disk sampler): one being created reads as creating */
export async function sandboxStates(): Promise<SandboxMeta[]> {
  return (await listSandboxes()).map(({ busy, ...s }) => busy?.creating ? { ...s, status: 'creating' } : s)
}
