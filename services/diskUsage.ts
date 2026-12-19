import fs from 'fs'
import { selfContainerId } from './selfContainer'
import yaml from 'js-yaml'
import { parseMemory } from './resources'
import { writeFileAtomic } from './atomicWrite'
import { composePathOf } from './sleepSettings'
import { measureBinds, volumeTarget } from './dataVolumes'
import { parseComposeText } from './composeCache'
import { isRemoving } from './removing'
import { holdOf } from './hold'
import { lineSplitter } from './logLines'

/**
 * Disk use per sandbox, against a limit that only warns: everything a sandbox keeps on the host, every volume of its
 * compose project (`docker_data` with the inner Docker's images, containers and volumes; /root, /home, ...) measured
 * from outside with `du`, and the writable layers of its containers (Docker's SizeRw). The shared base images are not
 * counted. Nothing is stopped or refused.
 */

const LABEL = 'p9m.disk_limit'
const FALLBACK = '20g'

/** used: the total; parts: volume (its name in the compose file) or `containers` → bytes; paths: volume → where the
 * sandbox sees it */
export interface DiskInfo { limit: number; used: number | null; parts: Record<string, number> | null; paths: Record<string, string>; measured_at: string | null; over: boolean }
/** parts: missing in an entry kept before they were (only docker_data's total) */
interface Measured { used: number; parts?: Record<string, number>; at: string; running: boolean }

function file(): string {
  return process.env.DISK_USAGE_FILE ?? '/app/data/disk-usage.json'
}

let cache: Map<string, Measured> | null = null
function store(): Map<string, Measured> {
  if (!cache) {
    cache = new Map()
    try { for (const [k, v] of Object.entries(JSON.parse(fs.readFileSync(file(), 'utf8')) as Record<string, Measured>)) cache.set(k, v) } catch { /* none yet */ }
  }
  return cache
}
function save(): void {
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
  const volumes = (parseComposeText(composeText) as Doc | null)?.services?.sandbox?.volumes
  for (const v of Array.isArray(volumes) ? volumes : []) {
    const source = typeof v === 'string' ? v.split(':')[0] : (v as { source?: unknown } | null)?.source
    const target = volumeTarget(v)
    if (typeof source !== 'string' || !/^[A-Za-z0-9][\w.-]*$/.test(source) || !target) continue
    out[source] = target.replace(/^\/vm\/rootfs(?=\/)/, '')
  }
  return out
}

/** The sandbox's own disk limit (a label the admin set), else SANDBOX_DISK. */
export function diskLimitOf(name: string, composePath = composePathOf(name)): number {
  try {
    const labels = (parseComposeText(fs.readFileSync(composePath, 'utf8')) as Doc | null)?.services?.sandbox?.labels
    const v = labels && !Array.isArray(labels) ? parseMemory(String(labels[LABEL] ?? '')) : null
    if (v !== null) return v
  } catch { /* no compose file: the default */ }
  return diskDefault().bytes
}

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

export async function setDiskLimit(name: string, bytes: number, composePath = composePathOf(name)): Promise<void> {
  fs.writeFileSync(composePath, withDiskLimit(fs.readFileSync(composePath, 'utf8'), bytes))
}

export function diskOf(name: string, composePath = composePathOf(name)): DiskInfo {
  const limit = diskLimitOf(name, composePath)
  let paths: Record<string, string> = {}
  try { paths = diskPaths(fs.readFileSync(composePath, 'utf8')) } catch { /* no compose file */ }
  const m = store().get(name)
  return { limit, used: m?.used ?? null, parts: m?.parts ?? null, paths, measured_at: m?.at ?? null, over: m ? m.used > limit : false }
}

/** Container list entries (`GET /containers/json?all=1&size=1`) → compose project → the sum of their writable layers. */
export function layersByProject(list: Array<{ Labels?: Record<string, string> | null; SizeRw?: number }>): Map<string, number> {
  const out = new Map<string, number>()
  for (const c of list) {
    const project = c.Labels?.['com.docker.compose.project']
    if (project) out.set(project, (out.get(project) ?? 0) + (c.SizeRw ?? 0))
  }
  return out
}

/** Every container's writable layer, per compose project: one call for all sandboxes (size=1 is slow). */
export async function containerLayers(): Promise<Map<string, number>> {
  const { default: Dockerode } = await import('dockerode')
  const docker = new Dockerode({ socketPath: '/var/run/docker.sock' })
  return layersByProject(await docker.listContainers({ all: true, size: true }))
}

const measuring = new Map<string, Promise<unknown>>()

/** When the sandbox is not being measured (any more): the measuring container holds its volumes. */
export async function measurementDone(name: string): Promise<void> {
  await measuring.get(name)?.catch(() => {})
}

/**
 * One round: a running sandbox again once `intervalMs` passed; an asleep one once after it stopped
 * (its size does not change while it sleeps). One at a time; a failure keeps the last measurement.
 */
export async function measureOnce(deps: {
  list: () => Promise<Array<{ name: string; status: string }>>
  /** Its volumes: name in the compose file → bytes */
  measure: (name: string) => Promise<Record<string, number>>
  /** The writable layers of all containers, per compose project: asked once a round, only when one is measured */
  layers?: () => Promise<Map<string, number>>
  /** Being created, woken or deleted: not now (a create taken back and a delete remove its volumes, and a bind by name
   * would make one again) */
  busy?: (name: string) => boolean
  now?: () => Date
  intervalMs?: number
}): Promise<void> {
  const now = deps.now ?? (() => new Date())
  const interval = deps.intervalMs ?? 15 * 60_000
  const all = await deps.list().catch(() => null)
  if (!all) return
  const s = store()
  const names = new Set(all.map(x => x.name))
  let changed = false
  let layers: Promise<Map<string, number> | null> | undefined
  for (const name of [...s.keys()]) if (!names.has(name)) { s.delete(name); changed = true }
  for (const sb of all) {
    const last = s.get(sb.name)
    const running = sb.status === 'running'
    // An entry kept before the parts were: once more, also an asleep one
    const due = !last || !last.parts || (running ? now().getTime() - Date.parse(last.at) >= interval : last.running)
    // Held: its volumes are being backed up or restored
    if (!due || holdOf(sb.name) || deps.busy?.(sb.name)) continue
    try {
      const p = deps.measure(sb.name)
      measuring.set(sb.name, p)
      const parts = { ...await p }
      layers ??= deps.layers?.().catch(err => { console.error('[disk] cannot read the containers\' sizes:', err instanceof Error ? err.message : err); return null }) ?? Promise.resolve(null)
      const sizes = await layers
      if (sizes) parts.containers = sizes.get(sb.name) ?? 0
      const used = Object.values(parts).reduce((a, b) => a + b, 0)
      s.set(sb.name, { used, parts, at: now().toISOString(), running })
      changed = true
    } catch (err) {
      console.error(`[disk] ${sb.name}: cannot measure:`, err instanceof Error ? err.message : err)
    } finally {
      measuring.delete(sb.name)
    }
  }
  if (changed) save()
}

/** Allocated blocks, not file sizes: the qemu runtime's inner Docker disk is one sparse file as large as the limit, mostly
 * holes. One line per volume (`<KiB>\t/d/<volume>`) */
export const DU_COMMAND = 'nice -n 19 du -sk /d/*'

/**
 * `du` of every volume of the sandbox's compose project (whatever its runtime: docker_data, /opt, /root, /home, /srv;
 * sysbox-vm's /etc, /usr, /var) in one short-lived container of our own image (no pull, no network); each under its
 * name in the compose file.
 */
export async function measureVolumes(name: string): Promise<Record<string, number>> {
  const { default: Dockerode } = await import('dockerode')
  const docker = new Dockerode({ socketPath: '/var/run/docker.sock' })
  const { Volumes } = await docker.listVolumes({ filters: JSON.stringify({ label: [`com.docker.compose.project=${name}`] }) })
  const partOf = new Map((Volumes ?? []).map(v => [v.Name, v.Labels?.['com.docker.compose.volume'] || v.Name.replace(`${name}_`, '')]))
  const volumes = [...partOf.keys()]
  if (!volumes.length) throw new Error('no volume')
  const self = await docker.getContainer(selfContainerId()).inspect()
  const container = await docker.createContainer({
    Image: self.Image,
    Entrypoint: ['sh', '-c', DU_COMMAND],
    Cmd: [],
    NetworkDisabled: true,
    HostConfig: { Binds: measureBinds(volumes), AutoRemove: false },
    Labels: { 'p9m.helper': 'disk-usage' },
  })
  try {
    await container.start()
    const { StatusCode } = await Promise.race([
      container.wait() as Promise<{ StatusCode: number }>,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error('du took longer than 10 minutes')), 10 * 60_000).unref?.()),
    ])
    // Without a TTY the log comes in frames, each with an 8-byte header that may hold digits
    const lines: string[] = []
    const split = lineSplitter(false, (stream, line) => { if (stream === 'out') lines.push(line) })
    split.push(await container.logs({ stdout: true, stderr: false }) as unknown as Buffer)
    split.end()
    const parts: Record<string, number> = {}
    for (const line of lines) {
      const m = /^(\d+)\s+\/d\/(\S+)$/.exec(line.trim())
      const part = m ? partOf.get(m[2]) : undefined
      if (m && part !== undefined) parts[part] = (parts[part] ?? 0) + Number(m[1]) * 1024
    }
    if (!Object.keys(parts).length) throw new Error(StatusCode !== 0 ? `du exited with ${StatusCode}` : 'du gave no size')
    return parts
  } finally {
    await container.remove({ force: true }).catch(() => {})
  }
}

let timer: NodeJS.Timeout | undefined
/** Checks every minute which sandboxes are due (see measureOnce); one round at a time. */
export function startDiskSampler(): void {
  if (timer) return
  for (const w of diskDefault().warnings) console.warn(`[disk] ${w}`)
  let busy = false
  const tick = () => {
    if (busy) return
    busy = true
    Promise.all([import('./sandbox'), import('./wake')])
      .then(([{ sandboxService }, { wakeInProgress }]) => measureOnce({ list: () => sandboxService.listSandboxStates(), measure: measureVolumes, layers: containerLayers, busy: name => wakeInProgress(name) || isRemoving(name) }))
      .catch(err => console.error('[disk]', err instanceof Error ? err.message : err))
      .finally(() => { busy = false })
  }
  timer = setInterval(tick, 60_000)
  setTimeout(tick, 30_000).unref?.()
}
