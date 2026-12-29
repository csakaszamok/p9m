import { isAdminOwner } from './allowlist'
import { quotaLimit, serverLimit, runningLimit } from './quota'
import type { Capacity } from './capacity'
import type { Principal } from './principal'
import type { HostInfo, OwnerStorage, StorageByOwner } from './executor/types'

export interface Counts { max_running?: number | null; quota: number | null; total: number; free: number | null; running: number; asleep: number; deep_sleep: number; archived: number }
/** The host's CPU (cores) and memory (bytes): what running sandboxes use now, what their limits reserve, and what the
 *  whole server uses now (`server`: the sandboxes and everything else on the host; absent where it cannot be read); disk
 *  as counted or measured, and whether its limits are hard ones (why: if not, why not; both absent while not known). */
export interface Resources { cpu: { used: number; reserved: number; host: number; server?: number }; memory: { used: number; reserved: number; host: number; server?: number }; disk: { used: number; over: number; hard?: boolean; why?: string | null }; capacity?: Capacity | null; pool?: HostInfo['pool'] }
/** What the sandboxes, images and archives of one owner take, of what they may have (limit null: no limit), as counted at `at` */
export type Storage = OwnerStorage & { limit: number | null; at: string }
export type Summary = Counts & {
  /** A user's own. null: being counted, ask again in a moment; absent: it could not be asked for */
  storage?: Storage | null
  by_owner?: Array<Counts & { owner: string; storage?: Storage | null }>
  /** The admin: SANDBOX_MAX_TOTAL and the users' sandboxes counted against it */
  server_limit?: number | null
  server_used?: number
  resources?: Resources | null
  /** A user: whether the server limit stops them creating one, whatever their own quota says */
  server_full?: boolean
}

type Live = Array<{ name?: string; owner: string; status: string }>
interface Deps {
  list: () => Promise<Live>
  /** The owner of every archived (deleted) sandbox */
  archived: () => Promise<string[]>
  /** null: being counted; undefined: it could not be asked for */
  storage: () => Promise<StorageByOwner | null | undefined>
  quota: () => number | null
  server: () => number | null
  /** The running limit per user (SANDBOX_QUOTA) */
  running: () => number | null
  /** by: the admin, who alone may see the whole server's use */
  resources: (live: Live, by: Principal) => Promise<Resources | null>
}

const defaultDeps: Deps = {
  list: async () => { const { sandboxService } = await import('./sandbox'); return sandboxService.listSandboxStates((await import('./executor')).systemCaller('summary')) },
  // The executor's to read: no other container has the archive's folder
  archived: async () => { const { executor, systemCaller } = await import('./executor'); return executor().call(systemCaller('summary'), 'archive.owners', {}) },
  storage: async () => {
    const { executor, systemCaller } = await import('./executor')
    try { return await executor().call(systemCaller('summary'), 'storage.owners', {}) } catch (err) {
      console.error('[storage] what the owners have cannot be asked for:', err instanceof Error ? err.message : err)
      return undefined
    }
  },
  quota: () => quotaLimit(),
  running: () => runningLimit(),
  server: () => serverLimit(),
  resources: async (live, by) => {
    try {
      const [{ hostInfo }, { capacity, vmOverhead }, { resourceDefaults }, { executor, systemCaller }] = await Promise.all([import('./hostInfo'), import('./capacity'), import('./resources'), import('./executor')])
      // Apart: the boundary test sees by name what is read of these two (services/executor/boundary.ts)
      const { limitsOf } = await import('./resourceSettings')
      const { diskDefault } = await import('./diskUsage')
      const ask = systemCaller('summary')
      const host = (await hostInfo(ask, ['resources'])).resources
      const running = live.filter(s => s.status === 'running' && s.name)
      const r: Resources = { cpu: { used: 0, reserved: 0, host: host.cpus }, memory: { used: 0, reserved: 0, host: host.memory }, disk: { used: 0, over: 0 } }
      const usage = await executor().call(ask, 'sandbox.usage', { names: running.map(s => s.name!) })
      for (const s of running) {
        const u = usage[s.name!], l = limitsOf(s.name!)
        r.cpu.used += u?.cpu ?? 0; r.memory.used += u?.memory ?? 0
        r.cpu.reserved += l?.cpus ?? 0; r.memory.reserved += l?.memory ?? 0
      }
      for (const d of Object.values(await executor().call(ask, 'sandbox.disk', { names: live.flatMap(s => s.name ? [s.name] : []) }))) { r.disk.used += d.used ?? 0; if (d.over) r.disk.over++ }
      r.cpu.used = Math.round(r.cpu.used * 100) / 100
      // As the admin, with their proof: no system task gets it (executor/checks.ts). Without it the rest still shows
      const { load } = await hostInfo(by, ['load']).catch(() => ({ load: null }))
      if (isLoad(load)) withServer(r, load)
      const { pool } = await hostInfo(by, ['pool']).catch(() => ({ pool: undefined }))
      if (pool) r.pool = pool
      const { hardDisk } = await hostInfo(by, ['hardDisk']).catch(() => ({ hardDisk: null }))
      if (hardDisk) Object.assign(r.disk, hardDisk)
      // The disk for sandboxes: what is free, and what theirs already take
      const free = (await hostInfo(ask, ['diskFree'])).diskFree
      r.capacity = capacity({ ...host, disk: free === null ? null : free + r.disk.used }, { ...resourceDefaults().limits, disk: diskDefault().bytes }, vmOverhead((await hostInfo(ask, ['defaultRuntime'])).defaultRuntime))
      return r
    } catch { return null }
  },
}

const isLoad = (l: unknown): l is { cpu: number; memory: number } => {
  const { cpu, memory } = (l ?? {}) as { cpu?: unknown; memory?: unknown }
  return [cpu, memory].every(n => typeof n === 'number' && Number.isFinite(n) && n >= 0)
}

/** The whole server's use: never below what the sandboxes alone use (the two are read a moment apart), never above the host. */
export function withServer(r: Resources, load: { cpu: number; memory: number }): Resources {
  r.cpu.server = Math.max(r.cpu.used, Math.min(r.cpu.host, load.cpu))
  r.memory.server = Math.max(r.memory.used, Math.min(r.memory.host, load.memory))
  return r
}

/** Running (also one being created: it takes a place already), deep sleep, and everything else asleep (stopped, also
 *  one that failed to start). */
function counts(live: Array<{ status: string }>, archived: number, quota: number | null): Counts {
  const running = live.filter(s => s.status === 'running' || s.status === 'creating').length
  const deep_sleep = live.filter(s => s.status === 'deep_sleep').length
  const total = live.length
  return { quota, total, free: quota === null ? null : Math.max(0, quota - running), running, asleep: total - running - deep_sleep, deep_sleep, archived }
}

/** Of one owner, to be put into their part of the answer. The admin's own have no limit, as at create */
function storageOf(all: StorageByOwner | null | undefined, owner: string): { storage?: Storage | null } {
  if (!all) return all === null ? { storage: null } : {}
  const none: OwnerStorage = { used: 0, sandboxes: 0, images: 0, removed_images: 0, archives: 0 }
  return { storage: { ...(Object.hasOwn(all.owners, owner) ? all.owners[owner] : none), limit: isAdminOwner(owner) ? null : all.limit, at: all.at } }
}

/** A user: their own sandboxes against their quota. The admin: the whole server, and per owner. */
export async function summaryFor(p: Principal, deps: Deps = defaultDeps): Promise<Summary> {
  const [live, archived, storage] = await Promise.all([deps.list(), deps.archived(), deps.storage()])
  // The admin has no quota (as at create)
  const quotaOf = (owner: string) => (isAdminOwner(owner) ? null : deps.quota())
  const server = deps.server()
  // Places on the server (SANDBOX_MAX_TOTAL): the running sandboxes, the admin's too; asleep ones take none
  const used = live.filter(s => s.status === 'running').length
  if (p.role !== 'admin') {
    return { ...counts(live.filter(s => s.owner === p.sub), archived.filter(o => o === p.sub).length, deps.quota()), max_running: deps.running(), server_full: server !== null && used >= server, ...storageOf(storage, p.sub) }
  }
  // Also who has only images of removed sandboxes left
  const owners = [...new Set([...live.map(s => s.owner), ...archived, ...Object.keys(storage?.owners ?? {})])].sort()
  return {
    ...counts(live, archived.length, null),
    by_owner: owners.map(owner => ({ owner, ...counts(live.filter(s => s.owner === owner), archived.filter(o => o === owner).length, quotaOf(owner)), max_running: isAdminOwner(owner) ? null : deps.running(), ...storageOf(storage, owner) })),
    server_limit: server,
    server_used: used,
    resources: await deps.resources(live, p),
  }
}
