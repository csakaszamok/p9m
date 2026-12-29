import fs from 'fs'
import { executorFile } from './dataPaths'
import yaml from 'js-yaml'
import { parseMemory } from './resources'
import { writeFileAtomic } from './atomicWrite'
import { composePathOf } from './sleepSettings'
import { isRootMount } from './hostMounts'
import { volumeTarget } from './dataVolumes'
import { fileOf } from './composeFiles'
import { parseComposeText } from './composeCache'

/**
 * Disk use per sandbox, against a limit that only warns: everything a sandbox keeps on the host, every volume of its
 * compose project (`docker_data` with the inner Docker's images, containers and volumes; /root, /home, ...) measured
 * from outside with `du`, and the writable layers of its containers (Docker's SizeRw). The shared base images are not
 * counted. Nothing is stopped or refused. Measuring is the executor's (diskSampler.ts); this reads and sets limits.
 */

const LABEL = 'p9m.disk_limit'
const FALLBACK = '20g'

/** used: the total; parts: volume (its name in the compose file) or `containers` → bytes; paths: volume → where the
 * sandbox sees it */
export interface DiskInfo { limit: number; used: number | null; parts: Record<string, number> | null; paths: Record<string, string>; measured_at: string | null; over: boolean }
/** used and at: null when it was never measured, only tried. parts: missing in an entry kept before they were (only
 * docker_data's total). at: when it ended; took: how long it took (ms), missing in an entry kept before it was. failed:
 * the last try since, which gave nothing */
export interface Measured { used: number | null; parts?: Record<string, number>; at: string | null; took?: number; running: boolean; failed?: { at: string; took: number } }

function file(): string {
  return process.env.DISK_USAGE_FILE ?? executorFile('disk-usage.json')
}

let cache: Map<string, Measured> | null = null
/** The measurements: the disk sampler (diskSampler.ts) writes them, everything else reads */
export function store(): Map<string, Measured> {
  if (!cache) {
    cache = new Map()
    try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(file(), 'utf8')) as Record<string, Measured>)) cache.set(k, v) } catch { /* none yet */ }
  }
  return cache
}
export function save(): void {
  try { writeFileAtomic(file(), JSON.stringify(Object.fromEntries(store()), null, 2)) } catch (err) { console.error('[disk] cannot save the measurements:', err instanceof Error ? err.message : err) }
}

/** Tests: forget the measurements (and their file, unless `keepFile`: as after a restart). */
export function _resetDiskUsage(opts: { keepFile?: boolean } = {}): void {
  cache = null
  if (!opts.keepFile) fs.rmSync(file(), { force: true })
}

/** SANDBOX_DISK: what a sandbox may use before it is warned about, 20 GB by default. */
export function diskDefault(env: NodeJS.ProcessEnv = process.env): { bytes: number; warnings: string[] } {
  const raw = env.SANDBOX_DISK
  if (raw === undefined || raw === '') return { bytes: parseMemory(FALLBACK)!, warnings: [] }
  const v = parseMemory(raw)
  return v === null
    ? { bytes: parseMemory(FALLBACK)!, warnings: [`SANDBOX_DISK=${raw} is not a size like 20g: using ${FALLBACK}`] }
    : { bytes: v, warnings: [] }
}

type Doc = { services?: Record<string, { labels?: Record<string, string> | string[]; environment?: Record<string, string> | string[]; volumes?: unknown[] }> }

/** The sandbox service's named volumes and where the sandbox sees them (a qemu VM's root, /vm/rootfs, left off). */
export function diskPaths(composeText: string): Record<string, string> {
  const out: Record<string, string> = {}
  const doc = parseComposeText(composeText) as Doc | null
  const volumes = doc?.services?.sandbox?.volumes
  for (const v of Array.isArray(volumes) ? volumes : []) {
    if (fileOf(v) || isRootMount(doc, v)) continue // its settings and keys, or the host's folders: not its data
    const source = typeof v === 'string' ? v.split(':')[0] : (v as { source?: unknown } | null)?.source
    const target = volumeTarget(v)
    if (typeof source !== 'string' || !/^[A-Za-z0-9][\w.-]*$/.test(source) || !target) continue
    out[source] = target.replace(/^\/vm\/rootfs(?=\/)/, '')
  }
  return out
}

/** The sandbox's own disk limit (a label the admin set); null: it has the server's */
export function ownDiskLimitOf(name: string, composePath = composePathOf(name)): number | null {
  try {
    const labels = (parseComposeText(fs.readFileSync(composePath, 'utf8')) as Doc | null)?.services?.sandbox?.labels
    return labels && !Array.isArray(labels) ? parseMemory(String(labels[LABEL] ?? '')) : null
  } catch { return null /* no compose file */ }
}

/** Its own, else SANDBOX_DISK. */
export const diskLimitOf = (name: string, composePath?: string): number => ownDiskLimitOf(name, composePath) ?? diskDefault().bytes

export function withDiskLimit(composeText: string, bytes: number): string {
  const doc = (yaml.load(composeText) ?? {}) as Doc
  const sb = doc.services?.sandbox
  if (!sb) throw new Error('This sandbox has no sandbox service in its compose file')
  if (Array.isArray(sb.labels)) throw new Error('This sandbox lists its labels as an array: its disk limit cannot be changed')
  const mib = Math.round(bytes / 1024 ** 2)
  sb.labels = { ...sb.labels, [LABEL]: `${mib}m` }
  // A qemu sandbox's inner Docker disk is the same size (applied when its container is next created anew, not on a plain start)
  const env = sb.environment
  if (env && !Array.isArray(env) && 'VM_DOCKER_DISK_MB' in env) sb.environment = { ...env, VM_DOCKER_DISK_MB: String(mib) }
  return yaml.dump(doc, { lineWidth: -1 })
}

export function diskOf(name: string, composePath = composePathOf(name)): DiskInfo {
  const limit = diskLimitOf(name, composePath)
  let paths: Record<string, string> = {}
  try { paths = diskPaths(fs.readFileSync(composePath, 'utf8')) } catch { /* no compose file */ }
  const m = store().get(name)
  return { limit, used: m?.used ?? null, parts: m?.parts ?? null, paths, measured_at: m?.at ?? null, over: (m?.used ?? 0) > limit }
}
