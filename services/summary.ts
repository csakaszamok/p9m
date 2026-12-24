import fs from 'fs'
import { isAdminOwner } from './allowlist'
import { quotaLimit, serverLimit, runningLimit } from './quota'
import { identityOf } from './sandboxIdentity'
import { archiveDir } from './sandboxPaths'
import type { Capacity } from './capacity'
import type { Principal } from './principal'
import type { HostInfo } from './executor/types'

export interface Counts { max_running?: number | null; quota: number | null; total: number; free: number | null; running: number; asleep: number; deep_sleep: number; archived: number }
/** The host's CPU (cores) and memory (bytes): what running sandboxes use now, what their limits reserve, and what the
 *  whole server uses now (`server`: the sandboxes and everything else on the host; absent where it cannot be read); disk
 *  as measured. */
export interface Resources { cpu: { used: number; reserved: number; host: number; server?: number }; memory: { used: number; reserved: number; host: number; server?: number }; disk: { used: number; over: number }; capacity?: Capacity | null; pool?: HostInfo['pool'] }
export type Summary = Counts & {
  by_owner?: Array<Counts & { owner: string }>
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
  quota: () => number | null
  server: () => number | null
  /** The running limit per user (SANDBOX_QUOTA) */
  running: () => number | null
  /** by: the admin, who alone may see the whole server's use */
  resources: (live: Live, by: Principal) => Promise<Resources | null>
}

const defaultDeps: Deps = {
  list: async () => { const { sandboxService } = await import('./sandbox'); return sandboxService.listSandboxStates((await import('./executor')).systemCaller('summary')) },
  archived: () => archivedOwners(),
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

/** A user: their own sandboxes against their quota. The admin: the whole server, and per owner. */
export async function summaryFor(p: Principal, deps: Deps = defaultDeps): Promise<Summary> {
  const [live, archived] = await Promise.all([deps.list(), deps.archived()])
  // The admin has no quota (as at create)
  const quotaOf = (owner: string) => (isAdminOwner(owner) ? null : deps.quota())
  const server = deps.server()
  // Places on the server (SANDBOX_MAX_TOTAL): the running sandboxes, the admin's too; asleep ones take none
  const used = live.filter(s => s.status === 'running').length
  if (p.role !== 'admin') {
    return { ...counts(live.filter(s => s.owner === p.sub), archived.filter(o => o === p.sub).length, deps.quota()), max_running: deps.running(), server_full: server !== null && used >= server }
  }
  const owners = [...new Set([...live.map(s => s.owner), ...archived])].sort()
  return {
    ...counts(live, archived.length, null),
    by_owner: owners.map(owner => ({ owner, ...counts(live.filter(s => s.owner === owner), archived.filter(o => o === owner).length, quotaOf(owner)), max_running: isAdminOwner(owner) ? null : deps.running() })),
    server_limit: server,
    server_used: used,
    resources: await deps.resources(live, p),
  }
}

let cached: { dir: string; at: number; owners: string[] } | null = null

/**
 * The owner of every archive: opt/archive/<owner>/<entry>/ (manifest `owner`, else its compose file's label), and
 * flat opt/archive/<entry>/ ones not moved yet (the label, admin without one). An archive has a manifest and the
 * sandbox's config: a save of orphan volumes has no config.
 */
export async function archivedOwners(dir = archiveDir()): Promise<string[]> {
  if (cached && cached.dir === dir && Date.now() - cached.at < 30_000) return cached.owners
  let names: string[]
  try { names = fs.readdirSync(dir).map(String) } catch { return [] }
  const owners: string[] = []
  const ownerOf = (entry: string): string | null => {
    if (!fs.existsSync(`${entry}/manifest.json`) || !fs.existsSync(`${entry}/config`)) return null
    try {
      const m = JSON.parse(fs.readFileSync(`${entry}/manifest.json`, 'utf8')) as { owner?: unknown }
      if (typeof m.owner === 'string' && m.owner) return m.owner
    } catch { /* unreadable manifest: the label */ }
    try { return identityOf(fs.readFileSync(`${entry}/config/docker-compose.yml`, 'utf8')).owner } catch { return 'admin' }
  }
  for (const n of names) {
    const flat = ownerOf(`${dir}/${n}`)
    if (flat !== null) { owners.push(flat); continue }
    if (fs.existsSync(`${dir}/${n}/manifest.json`)) continue // orphan volumes
    let inner: string[] = []
    try { inner = fs.readdirSync(`${dir}/${n}`).map(String) } catch { continue }
    for (const e of inner) {
      const o = ownerOf(`${dir}/${n}/${e}`)
      if (o !== null) owners.push(o)
    }
  }
  cached = { dir, at: Date.now(), owners }
  return owners
}
