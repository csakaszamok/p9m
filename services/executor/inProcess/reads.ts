import type { Handler } from '../ops'
import type { Busy } from '../types'

/** With what is being done with it, when anything is */
async function withBusy<T extends { name: string }>(s: T): Promise<T & { busy?: Busy }> {
  const { busyOf } = await import('../busy')
  const busy = await busyOf(s.name)
  return busy ? { ...s, busy } : s
}

const list: Handler<'sandboxes.list'> = async (_caller, { name }) => {
  const { listManagedContainers } = await import('../../docker')
  const { deepSleepingSandboxes, deepSleepMeta } = await import('../../deepSleeping')
  const live = await listManagedContainers()
  if (name === undefined) return Promise.all([...live, ...deepSleepingSandboxes(live)].map(withBusy))
  const one = live.find(s => s.name === name) ?? deepSleepMeta(name)
  return one ? [await withBusy(one)] : []
}

const state: Handler<'sandbox.state'> = async (_caller, { name, listed }) => {
  const docker = await import('../../docker')
  const s = await (listed ? docker.listedSandboxState(name) : docker.getSandboxState(name))
  return s && withBusy(s)
}

const busy: Handler<'sandbox.busy'> = async (_caller, { name }) => (await (await import('../busy')).busyOf(name)) ?? null

const stats: Handler<'sandbox.stats'> = async (_caller, { name }) => (await import('../../docker')).containerStats(name)

const usage: Handler<'sandbox.usage'> = async (_caller, { names }) => {
  const { usageOf } = await import('../../usageSampler')
  return Object.fromEntries(names.map(n => [n, usageOf(n)]))
}

const disk: Handler<'sandbox.disk'> = async (_caller, { names }) => {
  const { diskOf } = await import('../../diskUsage')
  return Object.fromEntries(names.map(n => [n, diskOf(n)]))
}

const lastPrune: Handler<'sandbox.lastPrune'> = async (_caller, { name }) => (await import('../../sleepPrune')).pruneOf(name)

export const readOps = {
  'sandboxes.list': list, 'sandbox.state': state, 'sandbox.busy': busy, 'sandbox.stats': stats,
  'sandbox.usage': usage, 'sandbox.disk': disk, 'sandbox.lastPrune': lastPrune,
}
