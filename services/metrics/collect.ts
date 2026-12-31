import { executor, systemCaller } from '../executor'
import { hostInfo } from '../hostInfo'
import { serverLimit } from '../quota'
import { limitsOf } from '../resourceSettings'
import type { Limits } from '../resources'
import { listSandboxStates } from '../sandboxView'
import type { Family, Sample } from './text'

/**
 * What GET /metrics says of the sandboxes as they are now. Collected in the background, as the admin's Overview reads it
 * (the task 'summary'): every value is one p9m-executor has measured already. A scrape only prints what is here: however
 * often one comes, no Docker call, no measuring, no Sablier session, so no sandbox wakes or stays awake for it.
 */

const EVERY_MS = 15_000
/** The disks are measured far less often than that, and all of them are asked for */
const DISK_EVERY_MS = 60_000
/** Values older than this are not given any more: an old number looks like a good one */
const OLD_MS = { sandboxes: 120_000, disk: 300_000 }
/** A sandbox's limits are in its compose file */
const LIMITS_KEPT_MS = 60_000

export interface CollectDeps {
  list: () => Promise<Array<{ name: string; status: string }>>
  usage: (names: string[]) => Promise<Record<string, { cpu: number; memory: number } | null>>
  disk: (names: string[]) => Promise<Record<string, { used: number | null; limit: number; over: boolean }>>
  host: () => Promise<{ cpus: number; memory: number }>
  limitsOf: (name: string) => Limits | null
  serverLimit: () => number | null
  /** METRICS_SANDBOXES */
  named: boolean
  now: () => number
  log: (message: string) => void
}

const ask = systemCaller('summary')
const defaults: CollectDeps = {
  list: () => listSandboxStates(ask),
  usage: names => executor().call(ask, 'sandbox.usage', { names }),
  disk: names => executor().call(ask, 'sandbox.disk', { names }),
  host: async () => (await hostInfo(ask, ['resources'])).resources,
  limitsOf: name => limitsOf(name),
  serverLimit: () => serverLimit(),
  named: false,
  now: Date.now,
  log: message => console.log(`[metrics] ${message}`),
}

type Part = keyof typeof OLD_MS
/** cpu, memory: null while not measured yet */
interface Running { name: string; cpu: number | null; memory: number | null; limits: Limits | null }
interface Sandboxes { states: Record<'running' | 'asleep' | 'deep_sleep', number>; limit: number | null; host: { cpus: number; memory: number }; running: Running[] }

export function createCollector(over: Partial<CollectDeps> = {}) {
  const d: CollectDeps = { ...defaults, ...over }
  const values: { sandboxes?: Sandboxes; disk?: Awaited<ReturnType<CollectDeps['disk']>> } = {}
  /** at: when the values are from */
  const parts: Record<Part, { ok: boolean; at: number | null; busy: boolean; failing: boolean }> = {
    sandboxes: { ok: false, at: null, busy: false, failing: false }, disk: { ok: false, at: null, busy: false, failing: false },
  }
  let limits = new Map<string, Limits | null>(), limitsAt = -Infinity

  /** One at a time: a slow one is waited for, never joined by a second. Never rejects */
  async function round(part: Part, collect: () => Promise<void>): Promise<void> {
    const p = parts[part]
    if (p.busy) return
    p.busy = true
    try {
      await collect()
      Object.assign(p, { ok: true, at: d.now() })
      if (p.failing) d.log(`${part}: collected again`)
      p.failing = false
    } catch (err) {
      p.ok = false
      if (!p.failing) d.log(`${part}: could not be collected (${err instanceof Error ? err.message : err}), tried again until it can`)
      p.failing = true
    } finally { p.busy = false }
  }

  function limitsNow(names: string[]): Map<string, Limits | null> {
    const again = d.now() - limitsAt >= LIMITS_KEPT_MS
    if (again) limitsAt = d.now()
    limits = new Map(names.map(n => [n, !again && limits.has(n) ? limits.get(n)! : d.limitsOf(n)]))
    return limits
  }

  const sandboxes = () => round('sandboxes', async () => {
    const live = await d.list()
    const up = live.filter(s => s.status === 'running').map(s => s.name)
    const [usage, host] = await Promise.all([d.usage(up), d.host()])
    const limited = limitsNow(up)
    // As the Overview counts them (summary.ts): one being created takes a place already
    const running = live.filter(s => s.status === 'running' || s.status === 'creating').length
    const deep_sleep = live.filter(s => s.status === 'deep_sleep').length
    values.sandboxes = {
      states: { running, asleep: live.length - running - deep_sleep, deep_sleep }, limit: d.serverLimit(), host,
      running: up.map(name => ({ name, cpu: usage[name]?.cpu ?? null, memory: usage[name]?.memory ?? null, limits: limited.get(name) ?? null })),
    }
  })

  const disk = () => round('disk', async () => { values.disk = await d.disk((await d.list()).map(s => s.name)) })

  const young = (part: Part): boolean => parts[part].at !== null && d.now() - parts[part].at! <= OLD_MS[part]

  function families(): Family[] {
    const s = young('sandboxes') ? values.sandboxes : undefined
    const disks = young('disk') ? values.disk : undefined
    const running = s?.running ?? []
    const gauge = (name: string, help: string, samples: Sample[]): Family => ({ name, type: 'gauge', help, samples })
    /** One value of the whole server; none: not known */
    const one = (name: string, help: string, value: number | null | undefined) => gauge(name, help, typeof value === 'number' ? [{ value }] : [])
    const each = (name: string, help: string, of: (r: Running) => number | null | undefined) =>
      gauge(name, help, running.flatMap(r => { const value = of(r); return typeof value === 'number' ? [{ labels: { sandbox: r.name }, value }] : [] }))
    const sum = (of: (r: Running) => number | null | undefined) => s && running.reduce((all, r) => all + (of(r) ?? 0), 0)
    const all = Object.keys(parts) as Part[]
    return [
      gauge('p9m_metrics_collect_success', 'Whether the values of this part could be collected the last time (1), every 15 seconds and for the disk every minute.', all.map(part => ({ labels: { part }, value: parts[part].ok && young(part) ? 1 : 0 }))),
      gauge('p9m_metrics_last_success_timestamp_seconds', 'When the values of this part were last collected.', all.flatMap(part => parts[part].at === null ? [] : [{ labels: { part }, value: Math.floor(parts[part].at! / 1000) }])),
      gauge('p9m_sandboxes', 'Sandboxes by state: running (one being created too), asleep, deep_sleep.', Object.entries(s?.states ?? {}).map(([state, value]) => ({ labels: { state }, value }))),
      one('p9m_sandboxes_running_limit', 'How many sandboxes may run at once (SANDBOX_MAX_TOTAL).', s?.limit),
      one('p9m_sandboxes_cpu_used_cores', 'CPU the running sandboxes use now.', sum(r => r.cpu)),
      one('p9m_sandboxes_cpu_reserved_cores', "The running sandboxes' CPU limits together.", sum(r => r.limits?.cpus)),
      one('p9m_host_cpu_cores', "The host's CPU cores.", s?.host.cpus),
      one('p9m_sandboxes_memory_used_bytes', 'Memory the running sandboxes use now.', sum(r => r.memory)),
      one('p9m_sandboxes_memory_reserved_bytes', "The running sandboxes' memory limits together.", sum(r => r.limits?.memory)),
      one('p9m_host_memory_bytes', "The host's memory.", s?.host.memory),
      one('p9m_sandboxes_disk_used_bytes', 'Disk all sandboxes use, asleep ones too, as last measured.', disks && Object.values(disks).reduce((n, x) => n + (x.used ?? 0), 0)),
      one('p9m_sandboxes_over_disk_limit', 'Sandboxes that use more disk than their limit.', disks && Object.values(disks).filter(x => x.over).length),
      ...(d.named ? [
        each('p9m_sandbox_cpu_used_cores', 'CPU a running sandbox uses now.', r => r.cpu),
        each('p9m_sandbox_cpu_limit_cores', "A running sandbox's CPU limit.", r => r.limits?.cpus),
        each('p9m_sandbox_memory_used_bytes', 'Memory a running sandbox uses now.', r => r.memory),
        each('p9m_sandbox_memory_limit_bytes', "A running sandbox's memory limit.", r => r.limits?.memory),
        each('p9m_sandbox_disk_used_bytes', 'Disk a running sandbox uses, as last measured.', r => disks?.[r.name]?.used),
        each('p9m_sandbox_disk_limit_bytes', "A running sandbox's disk limit.", r => disks?.[r.name]?.limit),
      ] : []),
    ]
  }

  return {
    sandboxes, disk, families,
    start(): void {
      void sandboxes(); void disk()
      setInterval(() => void sandboxes(), EVERY_MS).unref()
      setInterval(() => void disk(), DISK_EVERY_MS).unref()
    },
  }
}
