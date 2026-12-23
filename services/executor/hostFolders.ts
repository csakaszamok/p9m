import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { unescaped } from '../diskInFolder'
import { rootsBeside, rootRefusal, type OwnFolder } from '../dockerFilter/ownFolders'
import { hostRootVolume } from '../dockerFilter/volumeNames'
import { helperCommand } from '../helperCommands'
import { HELPER_IMAGE } from '../helperImage'
import { folderWords, hostMountOf, mountForms, type HostMount } from '../hostMounts'

/**
 * Whether the host folders of a sandbox can be mounted, asked before its container is taken down for a new one: Docker
 * says so at the start only, and the old container is gone by then.
 */
export interface FolderLook {
  /** The options of the mount the folder is on */
  options: string[]
  /** Disks mounted below it, by their host path. A subpath is a plain bind: they would be empty folders in the sandbox */
  below: string[]
}
/** host: the folder; root: the folder of HOST_MOUNT_ROOTS that holds it */
export type Look = (host: string, root: string, stack: string) => Promise<FolderLook>

const execFileAsync = promisify(execFile)
const within = (p: string, dir: string) => p === dir || p.startsWith(dir === '/' ? '/' : `${dir}/`)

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
  return { options: it?.options ?? [], below: [...below] }
}

/** Mounts it as the sandbox would, in a throw-away container, so it fails where the sandbox's start would. The timeout keeps a pull or a hung Docker from hanging the request. */
export async function lookAtFolder(host: string, root: string, stack: string): Promise<FolderLook> {
  const sub = host.slice(root.length + 1), volume = `type=volume,src=${hostRootVolume(stack, root)}`
  const mounts = ['--mount', `${volume},dst=/m,readonly,volume-nocopy${sub && `,volume-subpath=${sub}`}`, ...(sub ? ['--mount', `${volume},dst=/r,readonly,volume-nocopy`] : [])]
  const { stdout } = await execFileAsync('docker', ['run', '--rm', '--label', 'p9m.helper=mount-options', '--network', 'none', ...mounts, HELPER_IMAGE, ...helperCommand('mount-options').cmd], { timeout: 60_000 })
  return lookOf(stdout, root, sub)
}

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
  const wide = rootsBeside(o.roots, o.own).refused.find(r => within(host, r.root))
  return wide ? `${host}: ${rootRefusal(wide)}` : `the host folder ${host} is not at or under a folder of HOST_MOUNT_ROOTS: name it there`
}

/**
 * The host folders of this compose file that a container made from it would not have, or not whole, each with why.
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
      // A bind of 0.25 has them
      if (below.length && volume !== null) problem = `${below.join(', ')} ${below.length > 1 ? 'are disks' : 'is a disk'} mounted below the host folder ${mount.host}, which the sandbox would not see: name ${mount.host} itself in HOST_MOUNT_ROOTS too, it is then mounted whole`
    } catch (err) {
      const words = dockerWords(err), said = folderWords(words, { host: mount.host, root })
      if (volume === null) problem = said?.missing ? said.text : null // and follows links wherever they lead
      else problem = said?.text ?? (/\(rule: /.test(words) ? `docker-filter refuses the host folder ${mount.host}: ${words}` : null)
      if (!said && !problem) console.warn(`[mounts] ${mount.host} could not be looked at before it is mounted: ${words}`)
    }
    if (problem) broken.push({ mount, problem })
  }
  return broken
}
