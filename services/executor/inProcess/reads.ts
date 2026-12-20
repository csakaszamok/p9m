import type { Handler } from '../ops'

const list: Handler<'sandboxes.list'> = async (_caller, { name }) => {
  const { listManagedContainers } = await import('../../docker')
  const { deepSleepingSandboxes, deepSleepMeta } = await import('../../deepSleeping')
  const live = await listManagedContainers()
  if (name === undefined) return [...live, ...deepSleepingSandboxes(live)]
  const one = live.find(s => s.name === name) ?? deepSleepMeta(name)
  return one ? [one] : []
}

const state: Handler<'sandbox.state'> = async (_caller, { name, listed }) => {
  const docker = await import('../../docker')
  return listed ? docker.listedSandboxState(name) : docker.getSandboxState(name)
}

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
  'sandboxes.list': list, 'sandbox.state': state, 'sandbox.stats': stats,
  'sandbox.usage': usage, 'sandbox.disk': disk, 'sandbox.lastPrune': lastPrune,
}
