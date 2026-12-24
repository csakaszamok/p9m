import { totalmem } from 'node:os'
import { listManagedContainers, containerStats, type DockerStats } from './docker'
import { readCgroup, hostCgroupsReadable, hostCgroupRoot, type CgroupReading } from './cgroupUsage'
import { sampleHost } from './hostLoad'

export interface Usage { cpu: number; memory: number; memory_limit: number }
const cache = new Map<string, Usage>()
/** The last cgroup reading of each running sandbox, for the CPU rate between two rounds. */
const previous = new Map<string, { id: string; usageUsec: number; at: number }>()

/** CPU in cores (as docker stats: Δcontainer / Δsystem × CPUs), memory without the page cache. */
export function usageFromStats(s: DockerStats): Usage | null {
  const dCpu = s.cpu_stats.cpu_usage.total_usage - (s.precpu_stats.cpu_usage?.total_usage ?? 0)
  const dSys = (s.cpu_stats.system_cpu_usage ?? 0) - (s.precpu_stats.system_cpu_usage ?? 0)
  if (!s.precpu_stats.system_cpu_usage || dSys <= 0) return null
  const cpus = s.cpu_stats.online_cpus ?? 1
  const inactive = s.memory_stats.stats?.inactive_file ?? s.memory_stats.stats?.total_inactive_file ?? 0
  return {
    cpu: Math.round((dCpu / dSys) * cpus * 100) / 100,
    memory: Math.max(0, (s.memory_stats.usage ?? 0) - inactive),
    memory_limit: s.memory_stats.limit ?? 0,
  }
}

/** The last sample of a running sandbox; null if none yet (or it is not running). */
export function usageOf(name: string): Usage | null { return cache.get(name) ?? null }

type SampleDeps = {
  list: () => Promise<Array<{ name: string; status: string; container_id?: string }>>
  stats: (n: string) => Promise<DockerStats>
  timeoutMs?: number
  /** The sandbox's own cgroup on the host; null where it cannot be read (then Docker's stats count). */
  cgroup?: (containerId: string) => CgroupReading | null
  now?: () => number
  hostMemory?: () => number
}

/** The ready sandboxes too (nobody's): the admin's Overview says what they use */
export async function sampleOnce(deps: SampleDeps = { list: () => listManagedContainers({ nobodys: true }), stats: containerStats, cgroup: id => readCgroup(id) }): Promise<void> {
  const timeoutMs = deps.timeoutMs ?? 4000
  const now = deps.now ?? Date.now
  const hostMemory = deps.hostMemory ?? totalmem
  // A stats call can hang (a container in a bad state): one must not stop the sampling for good
  const within = <T>(p: Promise<T>) => Promise.race([p, new Promise<never>((_, reject) => setTimeout(() => reject(new Error('stats timed out')), timeoutMs).unref?.())])
  const all = await deps.list().catch(() => [])
  const running = new Map(all.filter(s => s.status === 'running').map(s => [s.name, s.container_id]))
  for (const name of [...cache.keys()]) if (!running.has(name)) cache.delete(name)
  for (const name of [...previous.keys()]) if (!running.has(name)) previous.delete(name)
  await Promise.all([...running].map(async ([name, id]) => {
    // The whole sandbox from its cgroup: Docker's stats miss a sysbox sandbox's inner containers
    const reading = id && deps.cgroup ? deps.cgroup(id) : null
    if (reading && id) {
      const at = now(), last = previous.get(name)
      previous.set(name, { id, usageUsec: reading.usageUsec, at })
      // The first reading of a container gives no rate yet: wait for the next round rather than show Docker's number
      if (!last || last.id !== id || at <= last.at || reading.usageUsec < last.usageUsec) return
      cache.set(name, {
        cpu: Math.round(((reading.usageUsec - last.usageUsec) / ((at - last.at) * 1000)) * 100) / 100,
        memory: reading.memory,
        memory_limit: reading.memoryMax ?? hostMemory(),
      })
      return
    }
    previous.delete(name)
    // A sandbox can go between the list and its stats: drop it, do not fail the round
    try { const u = usageFromStats(await within(deps.stats(name))); if (u) cache.set(name, u) } catch { cache.delete(name) }
  }))
}

let timer: NodeJS.Timeout | undefined
/** Samples every running sandbox every `intervalMs`; the API reads the cache (no slow stats call per request). */
export function startUsageSampler(intervalMs = 5000): void {
  if (timer) return
  if (!hostCgroupsReadable()) {
    console.warn(`[usage] the host's cgroups are not at ${hostCgroupRoot()} (mount /sys/fs/cgroup there read-only, as docker-compose.yml does): CPU and memory come from Docker's stats, which leave out a sysbox sandbox's inner containers`)
  }
  let busy = false
  timer = setInterval(() => {
    if (busy) return
    busy = true
    sampleHost()
    sampleOnce().finally(() => { busy = false })
  }, intervalMs)
}
