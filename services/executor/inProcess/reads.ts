import type { Principal } from '../../principal'
import type { Handler } from '../ops'
import type { Busy } from '../types'

/** With what is being done with it, when anything is */
async function withBusy<T extends { name: string }>(s: T): Promise<T & { busy?: Busy }> {
  const { busyOf } = await import('../busy')
  const busy = await busyOf(s.name)
  return busy ? { ...s, busy } : s
}

const list: Handler<'sandboxes.list'> = async (_caller, { name }) => (await import('../list')).listSandboxes(name)
const archived: Handler<'archive.owners'> = async () => (await import('../archived')).archivedOwners()
const storage: Handler<'storage.owners'> = async () => (await import('../ownerStorage')).ownersStorage()
const archives: Handler<'archive.list'> = async caller => (await import('../archives')).listArchives(caller as Principal)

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
  const [{ diskOf }, { hardDisks }] = await Promise.all([import('../../diskUsage'), import('../../hardDisk')])
  const disks = await hardDisks()
  return Object.fromEntries(names.map(n => [n, diskOf(n, undefined, disks)]))
}

const remember: Handler<'sandbox.remember'> = async (_caller, { name, what, value }) => {
  const { sandboxParent } = await import('../../sandboxPaths')
  const fs = await import('node:fs')
  const dir = `${sandboxParent(name)}/${name}`
  if (!fs.existsSync(dir)) return null // gone meanwhile
  ;(await import('../../atomicWrite')).writeFileAtomic(`${dir}/${what}.json`, JSON.stringify(value))
  return null
}

const lastPrune: Handler<'sandbox.lastPrune'> = async (_caller, { name }) => (await import('../../sleepPrune')).pruneOf(name)

export const readOps = {
  'sandboxes.list': list, 'archive.owners': archived, 'storage.owners': storage, 'archive.list': archives, 'sandbox.state': state, 'sandbox.busy': busy, 'sandbox.stats': stats,
  'sandbox.usage': usage, 'sandbox.disk': disk, 'sandbox.lastPrune': lastPrune, 'sandbox.remember': remember,
}
