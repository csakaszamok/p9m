import { selfContainerId } from './selfContainer'
import { measureBinds } from './dataVolumes'
import { holdOf } from './hold'
import { lineSplitter } from './logLines'
import { orAbort } from './backup/limit'
import { diskDefault, save, store, type Measured } from './diskUsage'
import { formatDuration } from './duration'
import { BASES_DIR } from './dockerFilter/p9mRules'
import { SYSTEM_LABEL } from './dockerFilter/volumeNames'
import { helperCommand, helperUser } from './helperCommands'

export { DU_COMMAND } from './helperCommands'

// Measuring the sandboxes' disk use (diskUsage.ts keeps and shows it): the executor's alone

/** The writable layers of a sandbox's containers, in bytes. Docker walks each file of a layer to size it, but only of the
 * containers the filter leaves: never ask for those of all sandboxes, the sleeping ones too. */
export async function containerLayers(name: string): Promise<number> {
  const { dockerode } = await import('./dockerClient')
  const list = await dockerode().listContainers({ all: true, size: true, filters: { label: [`com.docker.compose.project=${name}`] } }) as Array<{ SizeRw?: number }>
  // Docker leaves out a size of 0
  return list.reduce((sum, c) => sum + (c.SizeRw ?? 0), 0)
}

interface MountConfig { Type: 'volume'; Source: string; Target: string; ReadOnly: true; VolumeOptions: { NoCopy: true; Subpath: string } }

const MINUTE = 60_000
const HALF_A_CORE = 500_000_000
/** One measurement ends by then, the sizes of the containers included */
const LONGEST = 30 * MINUTE
/** A round begins no other one after this: the next round looks again which are due, and who comes first */
const ROUND = 5 * MINUTE
/** How long after one that took so long the next may come: it costs at most a twentieth of the time, but for the very
 * slow ones */
const pause = (took = 0, least = 15 * MINUTE): number => Math.min(Math.max(least, 20 * took), 360 * MINUTE)

const textOf = (err: unknown): unknown => err instanceof Error ? err.message : err

/** Measuring containers Docker did not remove, and whose: they hold its volumes, so it is tried again */
const left = new Map<{ remove(o: { force: true }): Promise<unknown> }, string>()

async function drop(container: { remove(o: { force: true }): Promise<unknown> }, name: string): Promise<void> {
  try { await container.remove({ force: true }) } catch (err) {
    if ((err as { statusCode?: number }).statusCode !== 404) {
      if (!left.has(container)) console.error(`[disk] ${name}: its measuring container could not be removed yet:`, textOf(err))
      left.set(container, name)
      return
    }
  }
  left.delete(container)
}

async function dropLeft(of?: string): Promise<void> {
  for (const [container, name] of [...left]) if (of === undefined || name === of) await drop(container, name)
}

/** ended: its volumes are needed (measurementDone); else an abort is the time limit */
interface Measuring { abort: AbortController; over: Promise<unknown>; ended: boolean }
const measuring = new Map<string, Measuring>()

/** For who needs the sandbox's volumes, which the measuring container holds: ends a measurement of it, and is done once
 * that container is gone. The caller keeps the next one off: the sandbox is held, or being deleted (measureOnce). */
export async function measurementDone(name: string): Promise<void> {
  const m = measuring.get(name)
  if (m) {
    m.ended = true
    m.abort.abort(new Error('its volumes are needed'))
    await m.over.catch(() => {})
  }
  await dropLeft(name)
}

/** Its size is another than when it was measured asleep: once more, also if it sleeps by then */
function countAsRun(name: string): boolean {
  const last = store().get(name)
  if (!last || last.running) return false
  store().set(name, { ...last, running: true })
  return true
}
/** For a restore, once it has loaded the sandbox's volumes: it may sleep on */
export function volumesReplaced(name: string): void { if (countAsRun(name)) save() }

/** Which are measured first: 0 those just made or just stopped, 1 the others that run, 2 those that sleep since long.
 * Thousands of the last may be due at once, after the first start. */
const turn = (running: boolean, last?: Measured): number =>
  (running ? !last?.at : last?.running) ? 0 : running ? 1 : 2

/**
 * One round: a running sandbox again once `pause` passed since the last time ended; an asleep one once after it stopped
 * (its size does not change while it sleeps). One at a time. One that failed, or was ended (measurementDone), keeps the
 * last measurement and waits by what it took. After its 5 minutes a round begins only one that sleeps since long, if it
 * had none yet: many others cannot keep those waiting for good.
 */
export async function measureOnce(deps: {
  list: () => Promise<Array<{ name: string; status: string }>>
  /** Its volumes: name in the compose file → bytes */
  measure: (name: string, signal: AbortSignal) => Promise<Record<string, number>>
  /** The writable layers of its containers, in bytes */
  layers?: (name: string) => Promise<number>
  /** Being created, woken or deleted: not now (a create taken back and a delete remove its volumes, and a bind by name
   * would make one again) */
  busy?: (name: string) => boolean
  /** When its last start began (ms), if this process knows of one */
  wokenAt?: (name: string) => number | undefined
  /** The kernel counts what it uses: never measured */
  counted?: (name: string) => boolean
  now?: () => Date
  intervalMs?: number
}): Promise<void> {
  const now = deps.now ?? (() => new Date())
  await dropLeft()
  const began = now().getTime()
  const all = await deps.list().catch(() => null)
  if (!all) return
  const s = store()
  const names = new Set(all.map(x => x.name))
  let changed = false
  for (const name of [...s.keys()]) if (!names.has(name)) { s.delete(name); changed = true }
  // Not one from the future (the clock was set back): it would count again after each measurement
  const wokeSince = (name: string, ms: number) => { const woke = deps.wokenAt?.(name) ?? NaN; return woke >= ms && woke <= now().getTime() }
  // Awake since it was measured asleep, now or for a while between two rounds
  for (const { name, status } of all) {
    const last = s.get(name)
    if ((status === 'running' || (last?.at && wokeSince(name, Date.parse(last.at) - (last.took ?? 0)))) && countAsRun(name)) changed = true
  }
  // Now: a measurement may take long
  if (changed) save()
  // Held: its volumes are being backed up or restored
  const off = (name: string) => holdOf(name) !== null || !!deps.busy?.(name)
  const due = all.flatMap(({ name, status }) => {
    if (deps.counted?.(name)) return []
    const last = s.get(name)
    const running = status === 'running'
    // An entry kept before the parts were: once more, also an asleep one
    if (!running && last?.parts && !last.running) return []
    const tried = last?.failed ?? (running && last?.parts ? last : undefined)
    const age = tried?.at ? began - Date.parse(tried.at) : -1
    // From the future: the clock was set back
    if (age >= 0 && age < pause(tried?.took, deps.intervalMs)) return []
    return [{ name, running, last, turn: turn(running, last), since: Date.parse(last?.failed?.at ?? last?.at ?? '') || 0 }]
  }).sort((a, b) => a.turn - b.turn || a.since - b.since)
  let hadAsleep = false
  for (const { name, running, last, turn } of due) {
    const from = now().getTime()
    if (from - began >= ROUND && (turn !== 2 || hadAsleep)) continue
    if (off(name)) continue
    if (turn === 2) hadAsleep = true
    const took = () => ({ at: now().toISOString(), took: now().getTime() - from })
    const abort = new AbortController()
    const limit = setTimeout(() => abort.abort(new Error(`it took longer than ${formatDuration(LONGEST)}`)), LONGEST)
    const m: Measuring = { abort, over: Promise.resolve(), ended: false }
    try {
      const over = deps.measure(name, abort.signal)
      m.over = over
      measuring.set(name, m)
      const parts = { ...await over }
      if (deps.layers) {
        try { parts.containers = await orAbort(deps.layers(name), abort.signal, 0) } catch (err) {
          if (!m.ended) console.error(`[disk] ${name}: cannot read its containers' sizes:`, textOf(err))
        }
      }
      // Ended meanwhile: its volumes may be others by now
      if (m.ended) throw abort.signal.reason
      const used = Object.values(parts).reduce((a, b) => a + b, 0)
      // It may have run since the list was made
      s.set(name, { used, parts, running: running || wokeSince(name, began), ...took() })
    } catch (err) {
      if (!m.ended) console.error(`[disk] ${name}: cannot measure:`, textOf(err))
      s.set(name, { ...(last ?? { used: null, at: null, running }), failed: took() })
    } finally {
      clearTimeout(limit)
      measuring.delete(name)
    }
    save()
  }
}

/**
 * `du` of every volume of the sandbox's compose project (whatever its runtime: docker_data, /opt, /root, /home, /srv;
 * sysbox-vm's /etc, /usr, /var: their upper folders when they are overlays) in one short-lived container of our own image (no pull, no network); each under its
 * name in the compose file.
 * Aborted: over once that container is gone.
 */
export async function measureVolumes(name: string, signal: AbortSignal = new AbortController().signal): Promise<Record<string, number>> {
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
  signal.throwIfAborted()
  const container = await docker.createContainer({
    Image: self.Image,
    Entrypoint: entrypoint!,
    Cmd: cmd,
    User: helperUser('disk-usage'),
    NetworkDisabled: true,
    HostConfig: { NanoCpus: HALF_A_CORE, Binds: measureBinds(volumes.filter(v => !mounts.some(m => m.Target === `/d/${v}`))), ...(mounts.length ? { Mounts: mounts as never } : {}), AutoRemove: false },
    Labels: { 'p9m.helper': 'disk-usage' },
  })
  try {
    signal.throwIfAborted()
    await container.start()
    signal.throwIfAborted()
    const { StatusCode } = await orAbort(container.wait() as Promise<{ StatusCode: number }>, signal, 0)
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
    await drop(container, name)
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
    Promise.all([import('./executor/list'), import('./executor/busy'), import('./hardDisk')])
      .then(async ([{ sandboxStates }, { changing, wokenAtOf }, { hardDisks, sameLimits }]) => {
        const disks = await hardDisks()
        // Not known now which ones the kernel counts: none is measured for nothing
        if (!disks) return
        await sameLimits(disks)
        await measureOnce({ list: sandboxStates, measure: measureVolumes, layers: containerLayers, busy: changing, wokenAt: wokenAtOf, counted: n => disks.hard && !!disks.sandboxes[n]?.held })
      })
      .catch(err => console.error('[disk]', err instanceof Error ? err.message : err))
      .finally(() => { busy = false })
  }
  timer = setInterval(tick, 60_000)
  setTimeout(tick, 30_000).unref?.()
}
