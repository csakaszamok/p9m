import { execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { unescaped } from '../diskInFolder'
import { composeConfig } from '../compose'
import { dockerode } from '../dockerClient'
import { rootsBeside, rootRefusal, wayIn, type OwnFolder } from '../dockerFilter/ownFolders'
import { hostRootVolume } from '../dockerFilter/volumeNames'
import { helperCommand, linksCommand } from '../helperCommands'
import { HELPER_IMAGE } from '../helperImage'
import { cleanPath, folderWords, guestRootOf, hostMountOf, hostMountRoots, mountForms, MountError, readMounts, type HostMount } from '../hostMounts'
import { onDockerDesktop } from '../qemuHost'

/**
 * Whether the host folders of a sandbox can be mounted, asked before its container is taken down for a new one: Docker
 * says so at the start only, and the old container is gone by then.
 */
export interface FolderLook {
  /** The options of the mount the folder is on */
  options: string[]
  /** Disks mounted below it, by their host path. A subpath is a plain bind: they would be empty folders in the sandbox */
  below: string[]
  /** Of a root mounted whole: the disks below it, by their host path, that are not mounted nosuid,nodev */
  bare?: string[]
}
/** host: the folder; root: the folder of HOST_MOUNT_ROOTS that holds it */
export type Look = (host: string, root: string, stack: string) => Promise<FolderLook>

const execFileAsync = promisify(execFile)
const within = (p: string, dir: string) => p === dir || p.startsWith(dir === '/' ? '/' : `${dir}/`)

/** How long one round takes a look for true: the admin may have put a folder right meanwhile */
const LOOK_KEEP_MS = 5 * 60_000

/**
 * The same look for the many sandboxes of one round: a folder is looked at once, and what has nothing to do with the
 * folder (no image, a pull that hangs for its whole minute) is not tried again for the next one.
 */
export function rememberLooks(ask: Look = lookAtFolder, now: () => number = Date.now): Look {
  const looks = new Map<string, { at: number; look: Promise<FolderLook> }>()
  let failed: { at: number; err: unknown } | null = null
  return async (host, root, stack) => {
    if (failed && now() - failed.at < LOOK_KEEP_MS) throw failed.err
    const key = JSON.stringify([host, root, stack]), hit = looks.get(key)
    if (hit && now() - hit.at < LOOK_KEEP_MS) return hit.look
    const look = ask(host, root, stack)
    looks.set(key, { at: now(), look })
    try { return await look } catch (err) {
      if (!aboutFolder(err, hostRootVolume(stack, root))) failed = { at: now(), err }
      throw err
    }
  }
}

/**
 * Whether Docker or docker-filter says it of the folder. A missing image or socket "does not exist" too: only with the
 * volume's name. Not one that ran into the time limit: Node's words for it hold the whole command, that name with it.
 */
function aboutFolder(err: unknown, volume: string): boolean {
  if ((err as { killed?: unknown })?.killed === true) return false
  const words = dockerWords(err)
  return /\(rule: /.test(words) || words.includes(volume) || folderWords(words, { host: '', root: '' })?.missing === false
}

const hardened = (options: string[]): boolean => options.includes('nosuid') && options.includes('nodev')

/** From /proc/self/mountinfo of a container with the folder at /m and its root at /r; sub: the folder's way below the root */
export function lookOf(mountinfo: string, root: string, sub: string): FolderLook {
  const mounts = mountinfo.split('\n').map(l => l.split(' ')).filter(f => f.length > 6)
    .map(f => ({ dev: f[2], from: unescaped(f[3]), at: unescaped(f[4]), options: f[5].split(',') }))
  const it = mounts.filter(m => m.at === '/m').pop()
  const inRoot = mounts.filter(m => within(m.at, '/r')), named = `/r/${sub}`
  // Where the folder really is in its root: elsewhere than its name says when a link that stays inside leads there
  const places = !it ? [] : inRoot.filter(m => m.dev === it.dev && within(it.from, m.from)).map(m => m.at + (it.from === m.from ? '' : m.from === '/' ? it.from : it.from.slice(m.from.length)))
  const below = new Set<string>()
  if (sub) for (const place of !places.length || places.includes(named) ? [named] : places) {
    for (const m of inRoot) if (m.at.startsWith(`${place}/`)) below.add(`${root}/${sub}${m.at.slice(place.length)}`)
  }
  // A root mounted whole has its disks with it, each with options of its own; the upper of two at one place counts
  const disks = new Map(sub ? [] : mounts.filter(m => m.at !== '/m' && within(m.at, '/m')).map(m => [m.at, m.options]))
  const bare = [...disks].filter(([, options]) => !hardened(options)).map(([at]) => `${root}${at.slice('/m'.length)}`)
  return { options: it?.options ?? [], below: [...below], ...(bare.length ? { bare } : {}) }
}

/** Mounts it as the sandbox would, in a throw-away container, so it fails where the sandbox's start would. The timeout keeps a pull or a hung Docker from hanging the request. */
export async function lookAtFolder(host: string, root: string, stack: string): Promise<FolderLook> {
  const sub = wayIn(host, root) ?? host.slice(root.length + 1), volume = `type=volume,src=${hostRootVolume(stack, root)}`
  // With docker-filter's rules off `docker run` would make a missing one itself, empty: asked for, it is made as it should be
  await dockerode().getVolume(hostRootVolume(stack, root)).inspect().catch(() => {})
  const mounts = ['--mount', `${volume},dst=/m,readonly,volume-nocopy${sub && `,volume-subpath=${sub}`}`, ...(sub ? ['--mount', `${volume},dst=/r,readonly,volume-nocopy`] : [])]
  const run = async (mounts: string[], cmd: string[]) => (await execFileAsync('docker', ['run', '--rm', '--label', 'p9m.helper=mount-options', '--network', 'none', ...mounts, HELPER_IMAGE, ...cmd], { timeout: 60_000 })).stdout
  try { return lookOf(await run(mounts, helperCommand('mount-options').cmd), root, sub) } catch (err) {
    const words = dockerWords(err)
    if (!sub || !aboutFolder(err, hostRootVolume(stack, root)) || !folderWords(words, { host, root })?.missing) throw err
    // A relative link that leads out Docker looks up beside its own folder of the volume, and finds nothing: told apart
    const ways = waysTo(sub), links = await run(mounts.slice(2), linksCommand(ways)).catch(() => '')
    throw leadsOut(ways, links.split('\n')) ? new Error(`${hostRootVolume(stack, root)}: path escapes the base directory`) : err
  }
}

const waysTo = (sub: string): string[] => sub.split('/').map((_, i, parts) => parts.slice(0, i + 1).join('/'))

/** links: per way, where it leads when it is a link, else '' */
export const leadsOut = (ways: string[], links: string[]): boolean =>
  ways.some((way, i) => !!links[i] && (links[i].startsWith('/') || path.posix.join(path.posix.dirname(way), links[i]).split('/')[0] === '..'))

/** What Docker said (compose's stderr), not "Command failed: docker compose …". */
export const dockerWords = (err: unknown): string => {
  const stderr = (err as { stderr?: unknown })?.stderr
  return (typeof stderr === 'string' && stderr.trim()) || (err instanceof Error ? err.message : String(err))
}

export interface MountsOn {
  stack: string
  /** HOST_MOUNT_ROOTS, those not taken too */
  roots: string[]
  own: OwnFolder[]
  /** docker-filter refuses what its rules do not allow */
  enforce: boolean
  look?: Look
}

/** Why a folder no root holds is not mounted */
export function noRootWords(host: string, o: Pick<MountsOn, 'roots' | 'own'>): string {
  const { inside, refused } = rootsBeside(o.roots, o.own)
  const narrow = inside.find(r => within(host, r.root))
  if (narrow) return `the host folder ${host} is mounted from ${narrow.by} of HOST_MOUNT_ROOTS now, which holds ${narrow.root} there, and its compose file does not say so yet: restart p9m-executor`
  const wide = refused.find(r => within(host, r.root))
  return wide ? `${host}: ${rootRefusal(wide)}` : `the host folder ${host} is not at or under a folder of HOST_MOUNT_ROOTS: name it there`
}

/**
 * The host folders of this compose file that a container made from it would not have, or not whole, each with why. A
 * bind of 0.25 is looked at as the subpath it becomes, which has no disks below it and follows no link out of the root.
 * only: just these of them. What else goes wrong with a look (no image, a Docker that hangs) is no reason to refuse.
 */
export async function brokenMounts(text: string, o: MountsOn, only: (m: HostMount) => boolean = () => true): Promise<{ mount: HostMount; problem: string }[]> {
  const { roots } = rootsBeside(o.roots, o.own), broken: { mount: HostMount; problem: string }[] = []
  for (const { mount, volume } of mountForms(text)) {
    if (!only(mount)) continue
    const root = volume === null ? hostMountOf(mount, { roots })?.root : roots.find(r => hostRootVolume(o.stack, r) === volume)
    if (root === undefined) {
      if (volume !== null || o.enforce) broken.push({ mount, problem: noRootWords(mount.host, o) })
      continue
    }
    let problem: string | null = null
    try {
      const { below } = await (o.look ?? lookAtFolder)(mount.host, root, o.stack)
      if (below.length) problem = `${below.join(', ')} ${below.length > 1 ? 'are disks' : 'is a disk'} mounted below the host folder ${mount.host}, which the sandbox would not see: name ${mount.host} in HOST_MOUNT_ROOTS instead of ${root}, and the other folders of ${root} one by one: it is then mounted whole`
    } catch (err) {
      const words = dockerWords(err), said = aboutFolder(err, hostRootVolume(o.stack, root)) ? folderWords(words, { host: mount.host, root }) : null
      problem = said?.text ?? (/\(rule: /.test(words) ? `docker-filter refuses the host folder ${mount.host}: ${words}` : null)
      if (!said && !problem) console.warn(`[mounts] ${mount.host} could not be looked at before it is mounted: ${words}`)
    }
    if (problem) broken.push({ mount, problem })
  }
  return broken
}

interface Config {
  services?: Record<string, { volumes?: { type?: string; source?: string; target?: string; read_only?: boolean; volume?: { subpath?: string } }[] }>
  volumes?: Record<string, { name?: string } | null>
}

/**
 * A read-write mount of a folder at or under a root, in any service of what compose makes of a file. bind: a bind has the
 * disks below its source with it, a volume's subpath does not
 */
interface Writable { key: string; host: string; root: string; bind: boolean }
const keyOf = (service: string, target: unknown, host: string): string => JSON.stringify([service, target, host])

async function writableFolders(text: string, o: { dir: string; stack: string; roots: string[] }): Promise<Writable[]> {
  const config = await composeConfig(text, o.dir) as Config
  const found: Writable[] = []
  for (const [service, s] of Object.entries(config.services ?? {})) {
    for (const v of s.volumes ?? []) {
      if (v.read_only) continue
      let root: string | undefined, host: string | undefined
      if (v.type === 'volume') {
        // By the volume's name, as docker-filter goes: however the file declares it
        const name = config.volumes?.[String(v.source)]?.name
        root = o.roots.find(r => hostRootVolume(o.stack, r) === name)
        if (root) host = path.posix.join(root, v.volume?.subpath ?? '')
      } else if (v.type === 'bind') {
        const source = cleanPath(v.source) ?? String(v.source)
        root = hostMountOf({ host: source }, o)?.root
        host = source
      }
      if (root && host) found.push({ key: keyOf(service, v.target, host), host, root, bind: v.type === 'bind' })
    }
  }
  return found
}

const REFUSED_PLACE = 'A sandbox gets a read-write host folder only where the host mounts it nosuid,nodev'
const REFUSED = `${REFUSED_PLACE}; mount it read-only, or mount it so on the host`

/**
 * Through a read-write folder programs in a sandbox could get rights on the host: only a mount with nosuid,nodev is
 * taken. Asked of the finished compose file, so whatever put the mount there: after is the file a container is to be made
 * from, before the one it has (null: none), whose mounts do not count again. Not on Docker Desktop: its VM has no other
 * users, and Windows drives cannot be mounted so (when Docker cannot say, the rule holds).
 */
export async function assertHardened(before: string | null, after: string, o: { dir: string; stack: string; look?: Look; own?: OwnFolder[] }): Promise<void> {
  const roots = hostMountRoots()
  if (!roots.length) return
  const at = { ...o, roots }
  let added = await writableFolders(after, at)
  if (added.length && before !== null) {
    const guest = guestRootOf(before)
    // The sandbox's own by its label too, which says the folder also where HOST_MOUNT_ROOTS has changed since
    const labelled = new Set(readMounts(before).filter(m => !m.readonly).map(m => keyOf('sandbox', guest + m.target, m.host)))
    added = added.filter(w => !labelled.has(w.key))
    if (added.length) {
      const had = new Set((await writableFolders(before, at)).map(w => w.key))
      added = added.filter(w => !had.has(w.key))
    }
  }
  if (!added.length || await onDockerDesktop().catch(() => false)) return
  // By the names of all of them above, so that no such mount is missed; looked at from the one it is mounted from
  const taken = rootsBeside(roots, o.own ?? await (await import('./ownFolders')).ownFolders()).roots
  for (const { host, root: named, bind } of added) {
    const root = hostMountOf({ host }, { roots: taken })?.root ?? named
    let look: FolderLook
    try { look = await (o.look ?? lookAtFolder)(host, root, o.stack) } catch (err) {
      throw new MountError(`could not read the mount options of ${host} on the host (does the folder exist?): ${dockerWords(err)}`, 400)
    }
    const bare = hardened(look.options) ? look.bare?.[0] : host
    // The root's volume stays mounted, with the options it had, while a running sandbox has a folder of it
    if (bare) throw new MountError(`${REFUSED} (${bare} is not; a change counts once no running sandbox has a folder of ${root})`, 400)
    // Their options are not looked at, only the root's own disks are (look.bare)
    if (bind && look.below.length) throw new MountError(`${REFUSED_PLACE}; mount it read-only, or name ${host} in HOST_MOUNT_ROOTS instead of ${root} (${look.below[0]} is a disk mounted below ${host}, which a bind brings along)`, 400)
  }
}
