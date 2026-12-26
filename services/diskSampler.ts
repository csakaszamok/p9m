import { selfContainerId } from './selfContainer'
import { measureBinds } from './dataVolumes'
import { holdOf } from './hold'
import { lineSplitter } from './logLines'
import { diskDefault, layersByProject, save, store } from './diskUsage'
import { BASES_DIR } from './dockerFilter/p9mRules'
import { SYSTEM_LABEL } from './dockerFilter/volumeNames'
import { helperCommand, helperUser } from './helperCommands'

export { DU_COMMAND } from './helperCommands'

// Measuring the sandboxes' disk use (diskUsage.ts keeps and shows it): the executor's alone

/** Every container's writable layer, per compose project: one call for all sandboxes (size=1 is slow). */
export async function containerLayers(): Promise<Map<string, number>> {
  const { dockerode } = await import('./dockerClient')
  const docker = dockerode()
  return layersByProject(await docker.listContainers({ all: true, size: true }))
}

interface MountConfig { Type: 'volume'; Source: string; Target: string; ReadOnly: true; VolumeOptions: { NoCopy: true; Subpath: string } }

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

/**
 * `du` of every volume of the sandbox's compose project (whatever its runtime: docker_data, /opt, /root, /home, /srv;
 * sysbox-vm's /etc, /usr, /var: their upper folders when they are overlays) in one short-lived container of our own image (no pull, no network); each under its
 * name in the compose file.
 */
export async function measureVolumes(name: string): Promise<Record<string, number>> {
  const { dockerode } = await import('./dockerClient')
  const docker = dockerode()
  const { Volumes } = await docker.listVolumes({ filters: JSON.stringify({ label: [`com.docker.compose.project=${name}`] }) })
  const partOf = new Map((Volumes ?? []).map(v => [v.Name, v.Labels?.['com.docker.compose.volume'] || v.Name.replace(`${name}_`, '')]))
  // The one behind a sysbox-vm sandbox's system folders: measured folder by folder, in place of their overlays
  const system = (Volumes ?? []).find(v => v.Labels?.[SYSTEM_LABEL] !== undefined)?.Name
  // One of a sandbox made before 0.26 that is not moved yet is left out: its changes are in the sandbox's folder, and
  // measured itself it would count the base that others share
  const old = (v: { Options?: Record<string, string> | null }) => v.Options?.o?.includes(`/${BASES_DIR}/`) ?? false
  const overlays = (Volumes ?? []).filter(v => v.Options?.type === 'overlay' && !old(v))
  const volumes = (Volumes ?? []).filter(v => v.Name !== system && !old(v)).map(v => v.Name)
  if (!volumes.length) throw new Error('no volume')
  const mounts: MountConfig[] = []
  if (system) for (const v of overlays) {
    const dir = /_system_([a-z]{1,16})$/.exec(v.Name)?.[1]
    if (dir) mounts.push({ Type: 'volume', Source: system, Target: `/d/${v.Name}`, ReadOnly: true, VolumeOptions: { NoCopy: true, Subpath: `${dir}/upper` } })
  }
  const self = await docker.getContainer(selfContainerId()).inspect()
  const { entrypoint, cmd } = helperCommand('disk-usage')
  const container = await docker.createContainer({
    Image: self.Image,
    Entrypoint: entrypoint!,
    Cmd: cmd,
    User: helperUser('disk-usage'),
    NetworkDisabled: true,
    HostConfig: { Binds: measureBinds(volumes.filter(v => !mounts.some(m => m.Target === `/d/${v}`))), ...(mounts.length ? { Mounts: mounts as never } : {}), AutoRemove: false },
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

/**
 * At the executor's start: a measurement it was stopped in left its container behind, which would hold the sandbox's
 * volumes for good. before: when this process began (ms); its own come later
 */
export async function dropLeftMeasurements(sandboxes: string[], before = Date.now() - process.uptime() * 1000): Promise<void> {
  const { dockerode } = await import('./dockerClient')
  const docker = dockerode()
  for (const c of await docker.listContainers({ all: true, filters: { label: ['p9m.helper=disk-usage'] } })) {
    // Another Purgatorium on this Docker has its own
    if (c.Created * 1000 >= before || !c.Mounts.some(m => sandboxes.some(s => m.Name?.startsWith(`${s}_`)))) continue
    await docker.getContainer(c.Id).remove({ force: true }).catch(err => console.error('[disk] a measurement left behind stays:', err instanceof Error ? err.message : err))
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
    Promise.all([import('./executor/list'), import('./executor/busy')])
      .then(([{ sandboxStates }, { changing }]) => measureOnce({ list: sandboxStates, measure: measureVolumes, layers: containerLayers, busy: changing }))
      .catch(err => console.error('[disk]', err instanceof Error ? err.message : err))
      .finally(() => { busy = false })
  }
  timer = setInterval(tick, 60_000)
  setTimeout(tick, 30_000).unref?.()
}
