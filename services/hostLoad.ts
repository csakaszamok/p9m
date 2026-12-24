import { readFileSync } from 'node:fs'

/**
 * The whole server's CPU and memory use now, not only the sandboxes': Purgatorium itself, Traefik, Sablier, the
 * host's dockerd and containerd, the kernel and anything else running there. /proc/stat and /proc/meminfo are not
 * namespaced: in the executor's container they are the host's (on Docker Desktop, its VM's). Sampled and kept in the
 * executor's process: the web asks for it (host.info: load).
 */
export interface HostLoad { cpu: number; memory: number }

export interface CpuTimes { busy: number; total: number; cpus: number }

/** The `cpu` line of /proc/stat: busy is everything but idle and iowait; cpus counts the cpuN lines. */
export function parseProcStat(text: string): CpuTimes | null {
  const m = /^cpu\s+(.+)$/m.exec(text)
  if (!m) return null
  const f = m[1].trim().split(/\s+/).map(Number)
  if (f.length < 4 || f.some(n => !Number.isFinite(n))) return null
  // user nice system idle iowait irq softirq steal (guest and guest_nice are already in user and nice)
  const total = f.slice(0, 8).reduce((a, b) => a + b, 0)
  const idle = f[3] + (f[4] ?? 0)
  const cpus = (text.match(/^cpu\d+\s/gm) ?? []).length
  return { busy: total - idle, total, cpus: cpus || 1 }
}

/** MemTotal - MemAvailable, in bytes (what `free` shows as used); null without MemAvailable. */
export function parseMeminfo(text: string): number | null {
  const kb = (key: string) => { const m = new RegExp(`^${key}:\\s+(\\d+) kB$`, 'm').exec(text); return m ? Number(m[1]) : null }
  const total = kb('MemTotal'), avail = kb('MemAvailable')
  return total === null || avail === null ? null : Math.max(0, total - avail) * 1024
}

/** MemAvailable, in bytes: what a new sandbox could take; null where it cannot be read */
export function memoryAvailable(read: (path: string) => string = p => readFileSync(p, 'utf8')): number | null {
  try { const m = /^MemAvailable:\s+(\d+) kB$/m.exec(read('/proc/meminfo')); return m ? Number(m[1]) * 1024 : null } catch { return null }
}

/** Cores busy between two readings. */
export function coresBusy(prev: CpuTimes, cur: CpuTimes): number | null {
  const dTotal = cur.total - prev.total, dBusy = cur.busy - prev.busy
  if (dTotal <= 0 || dBusy < 0) return null
  return Math.round((dBusy / dTotal) * cur.cpus * 100) / 100
}

let last: CpuTimes | null = null
let load: HostLoad | null = null

/** One round of the usage sampler: the CPU rate needs the reading before, so the first round gives nothing yet. */
export function sampleHost(read: (path: string) => string = p => readFileSync(p, 'utf8')): void {
  try {
    const cur = parseProcStat(read('/proc/stat'))
    const memory = parseMeminfo(read('/proc/meminfo'))
    const cpu = cur && last ? coresBusy(last, cur) : null
    last = cur
    load = cpu === null || memory === null ? null : { cpu, memory }
  } catch {
    last = null; load = null
  }
}

/** The last round's whole-server use; null before two rounds or where /proc cannot be read. */
export function hostLoad(): HostLoad | null { return load }

/** For tests. */
export function resetHostLoad(): void { last = null; load = null }
