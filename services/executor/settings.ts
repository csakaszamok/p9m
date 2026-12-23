import fs from 'fs'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import yaml from 'js-yaml'
import { memoryTooSmall } from '../capacity'
import { composeUpService } from '../compose'
import { withDiskLimit } from '../diskUsage'
import { containerStats, updateResources } from '../docker'
import { HELPER_IMAGE } from '../helperImage'
import { helperCommand } from '../helperCommands'
import { assertNotHeld } from '../hold'
import { ownFolderProblem, type OwnFolder } from '../dockerFilter/ownFolders'
import { MountError, readMounts, sameMount, withMounts, type HostMount } from '../hostMounts'
import { nudgeTraefik } from '../project'
import { formatBytes, readLimits, resourceDefaults, withLimits, type Limits } from '../resources'
import { runtimeOf } from '../resourceSettings'
import { composePathOf, readSleepSettings, withSleepSettings, type SleepSettings } from '../sleepSettings'
import { usageFromStats } from '../usageSampler'
import { markWoken } from './busy'
import { assertMadeAgain } from './notMadeAgain'
import { sandboxOps } from './sandboxOps'

/** A sandbox's settings: written into its compose file, and into its containers where they have them. */

export const statusOf = async (name: string): Promise<string> => (await sandboxOps.getSandbox(name)).status

/** What a running sandbox uses right now (a fresh docker stats reading), null if it cannot be read. */
async function memoryNow(name: string): Promise<number | null> {
  try { return usageFromStats(await containerStats(name))?.memory ?? null } catch { return null }
}

/** New limits for a sandbox: live into its container (docker update, no restart), then into its compose file. */
export async function applyLimits(
  name: string, status: string, change: Partial<Limits>,
  deps: { composePath: (n: string) => string; update: (n: string, l: Limits) => Promise<void>; freshUsage: (n: string) => Promise<number | null>; runtime: (n: string) => string | null } = { composePath: composePathOf, update: updateResources, freshUsage: memoryNow, runtime: n => runtimeOf(n) }
): Promise<Limits> {
  const file = deps.composePath(name)
  const text = fs.readFileSync(file, 'utf8')
  const current = readLimits(text)
  const next: Limits = { ...(current ?? resourceDefaults().limits), ...change }
  // Running or stopped: a qemu container with less never boots its VM (400)
  const tooSmall = memoryTooSmall(deps.runtime(name), next.memory)
  if (tooSmall) throw Object.assign(new Error(tooSmall), { code: 'QEMU_MEMORY' })
  // A qemu VM keeps the memory it booted with: a smaller container limit would get QEMU OOM-killed. Refuse before changing anything
  if (status === 'running' && deps.runtime(name) === 'qemu' && next.memory < (current ?? resourceDefaults().limits).memory) {
    throw Object.assign(new Error('stop the sandbox first: its VM keeps the memory it started with'), { code: 'VM_MEMORY' })
  }
  // Lowering memory under what it uses would make the kernel kill processes in it: check now, not a cached sample
  if (status === 'running' && (current === null || next.memory < current.memory)) {
    const used = await deps.freshUsage(name)
    if (used === null) throw new Error('cannot check its memory use right now: try again in a few seconds')
    if (next.memory < used) throw new Error(`now using ${formatBytes(used)}: stop the sandbox first or choose more`)
  }
  // The container first: if Docker refuses, the compose file still says what the container has
  if (status !== 'deep_sleep') await deps.update(name, next)
  fs.writeFileSync(file, withLimits(text, next))
  return next
}

/**
 * Writes the new settings into the compose file. A changed sleep time needs the
 * socat container recreated (Traefik reads the middleware from its labels);
 * the DinD container and the inner stack are left alone. The deep sleep time
 * is read from the compose file, so no container changes for it.
 * renew: its running session still has the old time.
 */
export async function updateSleepSettings(
  name: string, status: string, changes: Partial<SleepSettings>, composePath = composePathOf(name),
): Promise<{ settings: SleepSettings; renew: boolean }> {
  const before = fs.readFileSync(composePath, 'utf8')
  const after = withSleepSettings(before, name, changes)
  const idleChanged = readSleepSettings(before, name).idle_timeout !== readSleepSettings(after, name).idle_timeout
  if (idleChanged && status === 'running') assertNotHeld(composePath) // before anything is changed
  if (idleChanged && status !== 'deep_sleep') assertMadeAgain(name) // the old socat goes before the new one is made
  fs.writeFileSync(composePath, after)
  if (idleChanged && status !== 'deep_sleep') {
    await composeUpService(composePath, 'socat', status === 'running')
    await nudgeTraefik()
  }
  return { settings: readSleepSettings(after, name) as SleepSettings, renew: idleChanged && status === 'running' }
}

export async function setDiskLimit(name: string, bytes: number, composePath = composePathOf(name)): Promise<void> {
  fs.writeFileSync(composePath, withDiskLimit(fs.readFileSync(composePath, 'utf8'), bytes))
}

export interface MountDeps {
  composePath?: (name: string) => string
  /** Recreates the sandbox container from the compose file: started, or left stopped */
  recreate?: (composePath: string, start: boolean) => Promise<void>
  /** The mount options of the host filesystem a folder is on (Kata check) */
  mountOptions?: (host: string) => Promise<string[]>
  /** The host folders with Purgatorium's own files */
  ownFolders?: () => Promise<OwnFolder[]>
  /** What the sandbox does now */
  statusOf?: (name: string) => Promise<string>
}

const execFileAsync = promisify(execFile)

/** The options of the mount holding this host folder: a bind keeps its source mount's flags, so a throw-away container reads them from the bind, in its /proc/self/mounts (alpine has no findmnt; the last line for /m is the one in effect). --mount, not -v: it errors on a missing folder instead of creating it on the host, and a colon in the path is safe. The timeout keeps a pull or a hung docker from hanging the request. */
export async function hostMountOptions(host: string): Promise<string[]> {
  const { stdout } = await execFileAsync('docker', ['run', '--rm', '--label', 'p9m.helper=mount-options', '--network', 'none', '--mount', `type=bind,src=${host},dst=/m,readonly`, HELPER_IMAGE, ...helperCommand('mount-options').cmd], { timeout: 60_000 })
  return stdout.trim().split(',').filter(Boolean)
}

/** Whether the sandbox's compose file says it runs under Kata (an old sandbox's empty runtime label is not). */
function isKata(text: string): boolean {
  try { return (yaml.load(text) as { services?: { sandbox?: { labels?: Record<string, unknown> } } } | null)?.services?.sandbox?.labels?.['p9m.runtime'] === 'kata' } catch { return false }
}

/** What Docker said (compose's stderr), not "Command failed: docker compose …". */
const dockerWords = (err: unknown) => {
  const stderr = (err as { stderr?: unknown })?.stderr
  return (typeof stderr === 'string' && stderr.trim()) || (err instanceof Error ? err.message : String(err))
}

/** Guest root of a Kata VM reaches a read-write folder through virtiofsd as host root and could leave setuid-root files there: only nosuid,nodev on the host defuses that. The mounts it has already are not asked about again. */
async function checkKataMounts(text: string, mounts: HostMount[], mountOptions: (host: string) => Promise<string[]>): Promise<void> {
  const has = readMounts(text)
  for (const m of mounts) {
    if (m.readonly || has.some(h => h.host === m.host && h.target === m.target && !h.readonly)) continue
    let options: string[]
    try { options = await mountOptions(m.host) } catch (err) {
      // A missing host folder lands here too (--mount does not create it)
      throw new MountError(`could not read the mount options of ${m.host} on the host (does the folder exist?): ${dockerWords(err)}`, 400)
    }
    if (!options.includes('nosuid') || !options.includes('nodev')) {
      throw new MountError('A Kata sandbox gets a read-write host folder only where the host mounts it nosuid,nodev; mount it read-only', 400)
    }
  }
}

/**
 * These mounts without any that has Purgatorium's own files. A new one of those is refused. One the sandbox has from
 * before that was refused goes with whatever is taken away (its container is made with none of them), and is to be
 * unmounted first when something is added.
 */
async function withoutOwnFolders(name: string, text: string, mounts: HostMount[], ownFolders: () => Promise<OwnFolder[]>): Promise<HostMount[]> {
  if (!mounts.length) return mounts
  const has = readMounts(text)
  const isNew = (m: HostMount) => !has.some(sameMount(m))
  const adds = mounts.some(isNew)
  let own: OwnFolder[]
  try { own = await ownFolders() } catch (err) {
    if (adds) throw err
    return mounts // taking one away is always allowed; docker-filter still looks at the rest
  }
  const kept: HostMount[] = []
  for (const m of mounts) {
    const problem = ownFolderProblem(m.host, own)
    if (!problem) { kept.push(m); continue }
    if (isNew(m)) throw new MountError(`${problem}: choose another folder`, 400)
    if (adds) throw new MountError(`the sandbox has a mount on ${m.target} that is no longer allowed (${problem}): unmount it first`, 400)
    console.log(`[mounts] ${name}: ${m.target} unmounted too: ${problem}`)
  }
  return kept
}

/** A running sandbox's container recreated: its address shows the waiting page meanwhile. */
async function recreateSandbox(name: string, composePath: string, start: boolean): Promise<void> {
  if (start) markWoken(name)
  await composeUpService(composePath, 'sandbox', start)
  if (start) markWoken(name)
}

/**
 * Writes these mounts into the compose file and recreates the sandbox container (the bind mounts are part of it):
 * started if it was running, else left stopped (asleep); in deep sleep it has none, so they apply when it wakes.
 * If Docker refuses (e.g. the host folder does not exist) the file goes back as it was, the container is recreated
 * from it, and the error says what Docker said; also when that container could not be made either.
 */
export async function setMounts(name: string, status: string, asked: HostMount[], deps: MountDeps = {}): Promise<HostMount[]> {
  const file = (deps.composePath ?? composePathOf)(name)
  const recreate = deps.recreate ?? ((f: string, start: boolean) => recreateSandbox(name, f, start))
  const text = fs.readFileSync(file, 'utf8')
  const mounts = await withoutOwnFolders(name, text, asked, deps.ownFolders ?? (await import('./ownFolders')).ownFolders)
  if (isKata(text)) await checkKataMounts(text, mounts, deps.mountOptions ?? hostMountOptions)
  if (status === 'running') assertNotHeld(file) // before anything is changed
  if (status !== 'deep_sleep') assertMadeAgain(name) // the old container goes before the new one is made
  // Read again: that check can take a minute, and the file may have changed since
  const before = fs.readFileSync(file, 'utf8')
  fs.writeFileSync(file, withMounts(before, mounts))
  if (status === 'deep_sleep') return mounts
  const start = status === 'running'
  try {
    await recreate(file, start)
  } catch (err) {
    fs.writeFileSync(file, before)
    try { await recreate(file, start) } catch (again) {
      const now = await (deps.statusOf ?? statusOf)(name).catch(() => '')
      throw new MountError(`Docker refused it: ${dockerWords(err)}. The mounts are as they were, but the sandbox's container could not be brought back: ${dockerWords(again)}.${now === 'deep_sleep' ? ' The sandbox is now in deep sleep: its data is there, start it once that is solved' : ''}`, 409)
    }
    throw new MountError(`Docker refused it, nothing changed: ${dockerWords(err)}`, 409)
  }
  return mounts
}
