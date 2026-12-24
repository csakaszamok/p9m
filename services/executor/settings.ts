import fs from 'fs'
import yaml from 'js-yaml'
import { memoryTooSmall } from '../capacity'
import { composeDown, composeUpService } from '../compose'
import { withDiskLimit } from '../diskUsage'
import { containerStats, updateResources } from '../docker'
import { assertNotHeld } from '../hold'
import { modeOf } from '../dockerFilter/p9mProxy'
import { ownFolderProblem, rootsBeside, type OwnFolder } from '../dockerFilter/ownFolders'
import { hostFolderWords, hostMountOf, hostMountRoots, MountError, readMounts, sameMount, withMounts, type HostMount } from '../hostMounts'
import { nudgeTraefik } from '../project'
import { refuseIfRemoving } from '../removing'
import { formatBytes, readLimits, resourceDefaults, withLimits, type Limits } from '../resources'
import { runtimeOf } from '../resourceSettings'
import { composePathOf, readSleepSettings, withSleepSettings, type SleepSettings } from '../sleepSettings'
import { usageFromStats } from '../usageSampler'
import { markWoken } from './busy'
import { brokenMounts, dockerWords, lookAtFolder, noRootWords, type FolderLook, type Look, type MountsOn } from './hostFolders'
import { fileTurn, notMovedWhy } from './moveState'
import { assertMadeAgain, nameNotMadeAgain } from './notMadeAgain'
import { sandboxOps } from './sandboxOps'
import { rewriteSandboxFile } from '../sandboxFs'

/** A sandbox's settings: written into its compose file, and into its containers where they have them. */

export const statusOf = async (name: string): Promise<string> => (await sandboxOps.getSandbox(name)).status

/** What a running sandbox uses right now (a fresh docker stats reading), null if it cannot be read. */
async function memoryNow(name: string): Promise<number | null> {
  try { return usageFromStats(await containerStats(name))?.memory ?? null } catch { return null }
}

/** New limits for a sandbox: live into its container (docker update, no restart), then into its compose file. */
export const applyLimits: typeof limitsNow = (name, ...rest) => fileTurn(name, () => limitsNow(name, ...rest))

async function limitsNow(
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
  rewriteSandboxFile(file, withLimits(text, next))
  return next
}

/**
 * Writes the new settings into the compose file. A changed sleep time needs the
 * socat container recreated (Traefik reads the middleware from its labels);
 * the DinD container and the inner stack are left alone. The deep sleep time
 * is read from the compose file, so no container changes for it.
 * renew: its running session still has the old time.
 */
export const updateSleepSettings: typeof sleepNow = (name, ...rest) => fileTurn(name, () => sleepNow(name, ...rest))

async function sleepNow(
  name: string, status: string, changes: Partial<SleepSettings>, composePath = composePathOf(name),
): Promise<{ settings: SleepSettings; renew: boolean }> {
  refuseIfRemoving(name) // it may have begun while this waited for its turn
  const before = fs.readFileSync(composePath, 'utf8')
  const after = withSleepSettings(before, name, changes)
  const idleChanged = readSleepSettings(before, name).idle_timeout !== readSleepSettings(after, name).idle_timeout
  if (idleChanged && status === 'running') assertNotHeld(composePath) // before anything is changed
  if (idleChanged && status !== 'deep_sleep') assertMadeAgain(name) // the old socat goes before the new one is made
  rewriteSandboxFile(composePath, after)
  if (idleChanged && status !== 'deep_sleep') {
    await composeUpService(composePath, 'socat', status === 'running')
    await nudgeTraefik()
  }
  return { settings: readSleepSettings(after, name) as SleepSettings, renew: idleChanged && status === 'running' }
}

export async function setDiskLimit(name: string, bytes: number, composePath = composePathOf(name)): Promise<void> {
  await fileTurn(name, async () => rewriteSandboxFile(composePath, withDiskLimit(fs.readFileSync(composePath, 'utf8'), bytes)))
}

export interface MountDeps {
  composePath?: (name: string) => string
  /** Recreates the sandbox container from the compose file: started, or left stopped */
  recreate?: (composePath: string, start: boolean) => Promise<void>
  /** The look at a folder, mounted as the sandbox would have it (hostFolders.ts) */
  look?: Look
  /** Purgatorium's own compose project, which the roots' volumes are named after */
  stack?: () => Promise<string>
  /** The host folders with Purgatorium's own files */
  ownFolders?: () => Promise<OwnFolder[]>
  /** What the sandbox does now */
  statusOf?: (name: string) => Promise<string>
}

/** Whether the sandbox's compose file says it runs under Kata (an old sandbox's empty runtime label is not). */
function isKata(text: string): boolean {
  try { return (yaml.load(text) as { services?: { sandbox?: { labels?: Record<string, unknown> } } } | null)?.services?.sandbox?.labels?.['p9m.runtime'] === 'kata' } catch { return false }
}

/** Guest root of a Kata VM reaches a read-write folder through virtiofsd as host root and could leave setuid-root files there: only nosuid,nodev on the host defuses that. The mounts it has already do not count again */
async function checkKataMounts(text: string, mounts: HostMount[], options: (m: HostMount) => Promise<string[]>): Promise<void> {
  const has = readMounts(text)
  for (const m of mounts) {
    if (m.readonly || has.some(h => h.host === m.host && h.target === m.target && !h.readonly)) continue
    let flags: string[]
    try { flags = await options(m) } catch (err) {
      throw new MountError(`could not read the mount options of ${m.host} on the host (does the folder exist?): ${dockerWords(err)}`, 400)
    }
    if (!flags.includes('nosuid') || !flags.includes('nodev')) {
      throw new MountError('A Kata sandbox gets a read-write host folder only where the host mounts it nosuid,nodev; mount it read-only', 400)
    }
  }
}

/**
 * These mounts without any that has Purgatorium's own files. A new one of those is refused. One the sandbox has from
 * before that was refused goes with whatever is taken away (its container is made with none of them), and is to be
 * unmounted first when something is added.
 */
function withoutOwnFolders(name: string, text: string, mounts: HostMount[], own: OwnFolder[]): HostMount[] {
  const has = readMounts(text)
  const isNew = (m: HostMount) => !has.some(sameMount(m))
  const adds = mounts.some(isNew)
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

/**
 * The same for those no folder of HOST_MOUNT_ROOTS holds any more: docker-filter lets no container be made with one,
 * not even one that stays stopped, and the old one would be gone by then. In deep sleep there is none to lose.
 */
function withoutLostRoots(name: string, text: string, mounts: HostMount[], known: Omit<MountsOn, 'look'>, roots: string[]): HostMount[] {
  const has = readMounts(text), isNew = (m: HostMount) => !has.some(sameMount(m)), adds = mounts.some(isNew)
  return mounts.filter(m => {
    if (isNew(m) || hostMountOf(m, { roots }) || !known.enforce) return true
    const problem = noRootWords(m.host, known)
    if (adds) throw new MountError(`nothing was changed: the sandbox could not be made anew with its mount on ${m.target}, since ${problem}. Do that, or unmount it first`, 400)
    console.log(`[mounts] ${name}: ${m.target} unmounted too: ${problem}`)
    return false
  })
}

/** A running sandbox's container recreated: its address shows the waiting page meanwhile. */
async function recreateSandbox(name: string, composePath: string, start: boolean): Promise<void> {
  if (start) markWoken(name)
  await composeUpService(composePath, 'sandbox', start)
  if (start) markWoken(name)
}

/**
 * A sandbox that is not made anew for 0.26 yet: that and its new mounts in one step, the way out for one that a mount kept
 * back. One that does not run may lose a mount though another is still in the way, or two such would never go: it keeps
 * only its file then, as in deep sleep. False: it was made anew meanwhile.
 */
async function withTheMove(name: string, file: string, status: string, mounts: HostMount[], to: { stack: string; roots: string[] }, adds: boolean): Promise<boolean> {
  const { moveSandbox, NotMovedError, stillKept } = await import('../subpathMigration')
  const edit = (text: string) => withMounts(text, mounts, to)
  let did: string
  try { did = await moveSandbox(name, { edit }) } catch (err) {
    if (!(err instanceof NotMovedError)) throw new MountError(`The mounts were changed, but the sandbox did not start: ${dockerWords(err)}. Its data is there, start it once that is solved`, 409)
    if (status === 'running' || adds) throw new MountError(`nothing was changed: ${err.message}`, 400)
    // Not when more than a mount is in the way: without its containers it could never run again
    const other = await stillKept(name, text => withMounts(text, [], to))
    if (other) throw new MountError(`nothing was changed: ${other}`, 400)
    await fileTurn(name, async () => {
      refuseIfRemoving(name)
      rewriteSandboxFile(file, edit(fs.readFileSync(file, 'utf8')))
      await composeDown(file, { orphans: true })
    })
    console.log(`[mounts] ${name}: put into deep sleep without the mount, since it cannot be made anew yet: ${err.message}`)
    // What the list says of it: not that it goes on with its old containers, they are gone
    await moveSandbox(name).catch(() => {})
    return true
  }
  if (did === 'held') throw new MountError(`nothing was changed: ${name} is being started, or held for a backup. Try again when that is done`, 409)
  return did === 'moved'
}

/**
 * Writes these mounts into the compose file and recreates the sandbox container (the mounts are part of it):
 * started if it was running, else left stopped (asleep); in deep sleep it has none, so they apply when it wakes.
 * If Docker refuses (e.g. the host folder does not exist) the file goes back as it was, the container is recreated
 * from it, and the error says what Docker said; also when that container could not be made either.
 */
export async function setMounts(name: string, status: string, asked: HostMount[], deps: MountDeps = {}): Promise<HostMount[]> {
  const file = (deps.composePath ?? composePathOf)(name)
  const recreate = deps.recreate ?? ((f: string, start: boolean) => recreateSandbox(name, f, start))
  const text = fs.readFileSync(file, 'utf8')
  const has = readMounts(text), isNew = (m: HostMount) => !has.some(sameMount(m))
  // Taking one away is always allowed, also while Docker does not say where Purgatorium is: the rest stays as it is, and
  // docker-filter still looks at it
  let mounts = asked, to = { stack: '', roots: [] as string[] }, known: Omit<MountsOn, 'look'> | null = null
  if (asked.length) try {
    const own = await (deps.ownFolders ?? (await import('./ownFolders')).ownFolders)()
    mounts = withoutOwnFolders(name, text, asked, own)
    to = { stack: await (deps.stack ?? (await import('./ownFolders')).stackOfFiles)(), roots: rootsBeside(hostMountRoots(), own).roots }
    known = { stack: to.stack, roots: hostMountRoots(), own, enforce: modeOf(process.env.DOCKER_RULES) === 'enforce' }
    if (status !== 'deep_sleep') mounts = withoutLostRoots(name, text, mounts, known, to.roots)
  } catch (err) {
    if (err instanceof MountError || asked.some(isNew)) throw err
  }
  if (known) for (const m of mounts) if (isNew(m) && !hostMountOf(m, to)) throw new MountError(noRootWords(m.host, known), 400)
  const next = withMounts(text, mounts, to)
  // Before the look, which takes a container and up to a minute; and again after it, for a backup may begin meanwhile
  if (status === 'running') assertNotHeld(file)
  // Before anything is changed. A new one always; those that stay too when it runs, since it would not come back without
  // them. While it does not run they may be broken: so two of them can be taken away one by one
  if (known) {
    const looks = new Map<string, Promise<FolderLook>>(), ask = deps.look ?? lookAtFolder
    const look: Look = (host, root, stack) => {
      const now = looks.get(host) ?? ask(host, root, stack)
      looks.set(host, now)
      return now
    }
    const [broken] = await brokenMounts(next, { ...known, look }, m => status === 'running' || isNew(m))
    if (broken) {
      throw new MountError(isNew(broken.mount) ? broken.problem
        : `nothing was changed, since the sandbox would not start again with its mount on ${broken.mount.target}: ${broken.problem}. Put that right or unmount it first; if several are like that, stop the sandbox and unmount them one by one`, 400)
    }
    if (isKata(text)) await checkKataMounts(text, mounts, async m => (await look(m.host, hostMountOf(m, to)!.root, to.stack)).options)
  }
  if (status === 'running') assertNotHeld(file) // before anything is changed
  if (status !== 'deep_sleep' && !nameNotMadeAgain(name) && notMovedWhy(name) && await withTheMove(name, file, status, mounts, to, mounts.some(isNew))) return mounts
  if (status !== 'deep_sleep') assertMadeAgain(name) // the old container goes before the new one is made
  await fileTurn(name, async () => {
    refuseIfRemoving(name) // its containers may be gone by now: made again, a visit would start them
    // Read again: that check can take a minute, and the file may have changed since
    const before = fs.readFileSync(file, 'utf8')
    rewriteSandboxFile(file, withMounts(before, mounts, to))
    if (status === 'deep_sleep') return
    const start = status === 'running'
    try {
      await recreate(file, start)
    } catch (err) {
      rewriteSandboxFile(file, before)
      try { await recreate(file, start) } catch (again) {
        const now = await (deps.statusOf ?? statusOf)(name).catch(() => '')
        throw new MountError(`Docker refused it: ${dockerWords(err)}. The mounts are as they were, but the sandbox's container could not be brought back: ${dockerWords(again)}.${now === 'deep_sleep' ? ' The sandbox is now in deep sleep: its data is there, start it once that is solved' : ''}`, 409)
      }
      throw new MountError(`Docker refused it, nothing changed: ${hostFolderWords(dockerWords(err), next) ?? dockerWords(err)}`, 409)
    }
  })
  if (status === 'deep_sleep') {
    // One from before 0.26 that this mount kept back: only its file, and what the list says of it
    if (notMovedWhy(name)) await (await import('../subpathMigration')).moveSandbox(name).catch(err => console.warn(`[mounts] ${name}: ${dockerWords(err)}`))
  }
  return mounts
}
