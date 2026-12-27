import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { composePathOf } from './sleepSettings'
import { volumeTarget } from './dataVolumes'
import { wayIn } from './dockerFilter/ownFolders'
import { hostRootId, hostRootVolume } from './dockerFilter/volumeNames'

/**
 * Host folders the admin mounts into a sandbox (its outer container, so the apps in its own Docker can bind them
 * too). Only folders at or under HOST_MOUNT_ROOTS; unset or empty: the feature is off. A mount gives whoever owns
 * the sandbox (root in it) that host folder, read-only or not.
 *
 * Kept in the sandbox's compose file: per mount a subpath of the volume docker-filter makes of its root, on the sandbox
 * service, and the list itself in its p9m.mounts label (JSON). Before 0.26 each was a long-syntax bind, which the label
 * tells from the runtime's own. Both travel with the file through sleep, deep sleep and the migrations.
 */
export interface HostMount {
  /** The folder on the host */
  host: string
  /** Where it appears in the sandbox container */
  target: string
  readonly: boolean
}

export const sameMount = (a: HostMount) => (b: HostMount): boolean => a.host === b.host && a.target === b.target && a.readonly === b.readonly

export const MOUNTS_LABEL = 'p9m.mounts'
const GUEST_ROOT_LABEL = 'p9m.guest-root'

/** Never a mount target, nor anything under one: the container's own system. */
export const SYSTEM_DIRS = ['/bin', '/boot', '/dev', '/etc', '/lib', '/lib32', '/lib64', '/libx32', '/proc', '/run', '/sbin', '/sys', '/usr', '/var/run']

/** An absolute path, normalized and without a trailing slash; null if relative, with a .. part, a $ (compose would
 * read it as a variable), a backslash, a comma or a control character. */
export function cleanPath(p: unknown): string | null {
  if (typeof p !== 'string' || !p.startsWith('/')) return null
  if (/[\\$,\x00-\x1f\x7f]/.test(p) || p.split('/').includes('..')) return null
  const n = path.posix.normalize(p)
  return n.length > 1 ? n.replace(/\/+$/, '') : n
}

/** HOST_MOUNT_ROOTS: the usable roots, the entries left out (not absolute, or with ..), and whether / was among them, which is not taken. */
export function parseHostMountRoots(raw: string | undefined): { roots: string[]; invalid: string[]; whole: boolean } {
  const roots: string[] = [], invalid: string[] = []
  let whole = false
  for (const entry of (raw ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    const root = cleanPath(entry)?.replace(/^\/+$/, '/')
    if (root === '/') whole = true
    else if (root) { if (!roots.includes(root)) roots.push(root) } else invalid.push(entry)
  }
  return { roots, invalid, whole }
}

/** What to do about a / there */
export const WHOLE_ROOT = 'HOST_MOUNT_ROOTS: / (the whole host) is not taken, since Purgatorium\'s own files are in it: name the folders themselves, for example /srv/shared'

export const hostMountRoots = (env: NodeJS.ProcessEnv = process.env) => parseHostMountRoots(env.HOST_MOUNT_ROOTS).roots

const within = (p: string, dir: string) => p === dir || p.startsWith(`${dir}/`)

/** At or under one of the roots: /srv/shared2 is not under /srv/shared. */
export function underRoot(host: string, roots: string[]): boolean {
  return roots.some(r => within(host, r))
}

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
type Service = { volumes?: unknown[]; labels?: Record<string, string> }
type Doc = { services?: Record<string, Service | undefined>; volumes?: Obj }

function load(text: string): Doc | null {
  try { return yaml.load(text) as Doc | null } catch { return null }
}

/** Where the guest's root is in the sandbox container (the p9m.guest-root label of a qemu sandbox: /vm/rootfs); '' for the others, whose container is the sandbox. */
export function guestRootOf(text: string): string {
  const raw = load(text)?.services?.sandbox?.labels?.[GUEST_ROOT_LABEL]
  return typeof raw === 'string' ? raw.replace(/\/+$/, '') : ''
}

/** The mounts as the p9m.mounts label lists them; [] without the label, or with one that cannot be read. */
function labelled(doc: Doc | null): HostMount[] {
  const raw = doc?.services?.sandbox?.labels?.[MOUNTS_LABEL]
  if (typeof raw !== 'string') return []
  try {
    const list = JSON.parse(raw) as unknown
    return Array.isArray(list) ? list.filter((m): m is HostMount => typeof m?.host === 'string' && typeof m?.target === 'string')
      .map(m => ({ host: m.host, target: m.target, readonly: m.readonly === true })) : []
  } catch { return [] }
}

/** The root that holds a mount's folder and the folder's way below it ('' for the root itself). roots: those that are
 * taken (rootsBeside), none of them in another; the widest, should one be. Null: none does. */
export function hostMountOf(mount: Pick<HostMount, 'host'>, o: { roots: string[] }): { root: string; subpath: string } | null {
  if (cleanPath(mount.host) !== mount.host) return null
  const all = o.roots.flatMap(root => { const subpath = wayIn(mount.host, root); return subpath === null ? [] : [{ root, subpath }] })
  return all.find(at => all.every(other => wayIn(other.root, at.root) !== null)) ?? null
}

/** The volume of a root inside a compose file; its own name is <stack>_host_<id> (dockerFilter/volumeNames.ts) */
const rootKey = (id: string) => `p9m_host_${id}`
const ROOT_VOLUME = /_host_([0-9a-f]{12})$/

/** The name Docker knows such a volume by, when it is one that docker-filter makes of a root */
function rootVolumeName(doc: Doc | null, v: unknown): string | null {
  if (!isObj(v) || v.type !== 'volume') return null
  const declared = isObj(doc?.volumes) ? doc.volumes[String(v.source)] : undefined
  return isObj(declared) && declared.external === true && typeof declared.name === 'string' && ROOT_VOLUME.test(declared.name) ? declared.name : null
}

/** Whether this mount of a compose file is a host folder in the form it has since 0.26 */
export const isRootMount = (doc: unknown, v: unknown): boolean => rootVolumeName(doc as Doc | null, v) !== null

/** volume: the name of its root's volume; null: a bind, as before 0.26 */
type Found = { entry: Obj; mount: HostMount; volume: string | null }

/** The host mounts of the file, from the mounts themselves: a label changed by hand does not hide one. */
function mountsIn(doc: Doc | null, root: string, roots: string[]): Found[] {
  const labels = new Map(labelled(doc).map(m => [root + m.target, m]))
  const found: Found[] = []
  for (const v of Array.isArray(doc?.services?.sandbox?.volumes) ? doc.services.sandbox.volumes : []) {
    if (!isObj(v)) continue
    const at = String(v.target), label = labels.get(at), volume = rootVolumeName(doc, v)
    // A bind without the label is the runtime's own
    if (volume === null && !(v.type === 'bind' && label)) continue
    const mount = (host: string) => ({ host, target: root && at.startsWith(`${root}/`) ? at.slice(root.length) : at, readonly: v.read_only === true })
    if (volume === null) { found.push({ entry: v, mount: mount(String(v.source)), volume }); continue }
    // The volume's name only holds a hash of its folder: the label's path when it fits both, else a root of now
    const id = ROOT_VOLUME.exec(volume)![1], sub = isObj(v.volume) && typeof v.volume.subpath === 'string' ? v.volume.subpath : ''
    const below = sub && `/${sub}`
    const of = label?.host.endsWith(below) ? label.host.slice(0, label.host.length - below.length) : undefined
    const from = of !== undefined && hostRootId(of) === id ? of : roots.find(r => hostRootId(r) === id)
    // Another name of the same Windows folder stays as it was given
    const host = label && from && from !== of && wayIn(label.host, from) === sub ? label.host : `${from ?? `/?${rootKey(id)}`}${below}`
    found.push({ entry: v, mount: mount(host), volume })
  }
  return found
}

/** The same with the form of each: the volume of its root, or null for a bind of 0.25 */
export const mountForms = (text: string): { mount: HostMount; volume: string | null }[] =>
  mountsIn(load(text), guestRootOf(text), hostMountRoots()).map(({ mount, volume }) => ({ mount, volume }))

/** The host folders this compose file mounts; [] for one that cannot be read. */
export function readMounts(text: string, roots: string[] = hostMountRoots()): HostMount[] {
  return mountsIn(load(text), guestRootOf(text), roots).map(f => f.mount)
}

/** Where the sandbox container mounts its own things (docker_data, the data volumes, its files): from its compose
 * file, as the runtime made it; the host mounts are not among them. */
export function ownTargets(text: string): string[] {
  const doc = load(text), root = guestRootOf(text)
  const ours = new Set<unknown>(mountsIn(doc, root, []).map(f => f.entry))
  // As the guest sees them: under a guest root the container paths start with it
  const inGuest = (t: string) => root && t.startsWith(`${root}/`) ? t.slice(root.length) : t
  return (doc?.services?.sandbox?.volumes ?? []).filter(v => !ours.has(v)).map(volumeTarget).filter((t): t is string => !!t).map(inGuest)
}

/** These mounts in place of the file's, each as its entry; the label and the roots' volumes with them. */
function put(doc: Doc, root: string, mounts: { entry: Obj; mount: HostMount; volume: string | null }[]): void {
  const sb = doc.services!.sandbox!
  const before = mountsIn(doc, root, [])
  const old = new Set<unknown>(before.map(f => f.entry)), keys = new Set(before.filter(f => f.volume).map(f => String(f.entry.source)))
  sb.volumes = [...(sb.volumes ?? []).filter(v => !old.has(v)), ...mounts.map(m => m.entry)]
  const volumes: Obj = Object.fromEntries(Object.entries(doc.volumes ?? {}).filter(([key]) => !keys.has(key)))
  for (const m of mounts) if (m.volume) volumes[String(m.entry.source)] = { external: true, name: m.volume }
  if (Object.keys(volumes).length) doc.volumes = volumes
  else delete doc.volumes
  sb.labels = { ...(sb.labels ?? {}) }
  if (mounts.length) sb.labels[MOUNTS_LABEL] = JSON.stringify(mounts.map(m => m.mount))
  else delete sb.labels[MOUNTS_LABEL]
}

/**
 * The compose file with exactly these mounts, and the label. stack: Purgatorium's own compose project; roots:
 * those of HOST_MOUNT_ROOTS that are taken (rootsBeside). Each is mounted from the root that holds it, a bind of 0.25 too;
 * one it has already that none holds now stays as it is there. Throws for a new one that none holds.
 */
export function withMounts(text: string, mounts: HostMount[], o: { stack: string; roots: string[] }): string {
  const doc = load(text)
  if (!doc?.services?.sandbox) throw new Error('its compose file has no sandbox service')
  // A qemu sandbox's container holds the guest's root at /vm/rootfs: the mount goes there, the label keeps the guest's path
  const root = guestRootOf(text)
  const has = mountsIn(doc, root, o.roots)
  put(doc, root, mounts.map(mount => {
    const same = has.find(f => sameMount(mount)(f.mount)), at = hostMountOf(mount, o)
    if (same && (!at || same.volume === hostRootVolume(o.stack, at.root))) return same
    if (!at) throw new Error(`${mount.host} is not under HOST_MOUNT_ROOTS (${o.roots.join(', ')})`)
    const common = { target: root + mount.target, read_only: mount.readonly }
    const volume = { ...(at.subpath ? { subpath: at.subpath } : {}), nocopy: true }
    return { mount, volume: hostRootVolume(o.stack, at.root), entry: { type: 'volume', source: rootKey(hostRootId(at.root)), ...common, volume } }
  }))
  return yaml.dump(doc, { lineWidth: -1 })
}

/** A compose file of the sandbox with the host mounts another one of it has, as they are there. */
export function copyMounts(into: string, from: string): string {
  const doc = load(into), root = guestRootOf(from)
  if (!doc?.services?.sandbox) throw new Error('its compose file has no sandbox service')
  const all = (d: Doc | null) => JSON.stringify(mountsIn(d, root, hostMountRoots()))
  const source = load(from)
  if (all(doc) === all(source)) return into
  put(doc, root, mountsIn(source, root, hostMountRoots()))
  return yaml.dump(doc, { lineWidth: -1 })
}

/** What Docker's words say of this folder, by its own path; missing: it may just not be there. Null: something else. */
export function folderWords(words: string, m: { host: string; root: string }): { text: string; missing: boolean } | null {
  const to = 'mount the folder the link leads to, at or under a folder of HOST_MOUNT_ROOTS'
  if (/escapes the base directory/.test(words)) return { text: `the host folder ${m.host} is behind a link that leads out of ${m.root}, or that is an absolute path: ${to}`, missing: false }
  if (/too many (links|levels of symbolic links)/.test(words)) return { text: `the host folder ${m.host} is behind links that lead in a circle`, missing: false }
  if (!/no such file or directory|does not exist/.test(words)) return null
  // A relative link that leads out Docker looks up beside its own folder of the volume, and finds nothing there
  return { text: `the host folder ${m.host} does not exist${m.host === m.root ? '' : `, or is behind a link that leads out of ${m.root}`}`, missing: true }
}

/**
 * What Docker says of a host folder that is not there, or is behind a link it does not follow out of the root, by the
 * folder's own path: Docker names only its own path of the volume. Null: it is about something else.
 */
export function hostFolderWords(words: string, text: string): string | null {
  const noVolume = /external volume .* not found|not in HOST_MOUNT_ROOTS/.test(words)
  if (!noVolume && !folderWords(words, { host: '', root: '' })) return null
  const doc = load(text)
  const named = mountsIn(doc, guestRootOf(text), hostMountRoots()).filter(f => f.volume && words.includes(f.volume)).map(f => {
    const sub = isObj(f.entry.volume) ? String(f.entry.volume.subpath ?? '') : ''
    return { host: f.mount.host, sub, root: sub ? f.mount.host.slice(0, -sub.length - 1) : f.mount.host }
  })
  if (noVolume) return named.length ? `the host folder ${named.map(n => n.host).join(', ')} is not at or under a folder of HOST_MOUNT_ROOTS: name it there, or unmount it` : null
  // Several folders of one root: the one whose way below it is named, to its end
  const ends = (sub: string) => sub !== '' && new RegExp(`[/ "']${sub.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[\\s:;,"'])`).test(words)
  const m = named.filter(n => ends(n.sub)).sort((a, b) => b.sub.length - a.sub.length)[0]
  if (m) return folderWords(words, m)!.text
  const root = named[0]?.root
  return root && words.includes(root) && folderWords(words, { host: root, root })!.missing ? `the host folder ${root} does not exist` : null
}

/** A request body → the mount to add, or why not. Whether the folder has Purgatorium's own files the executor says
 * (executor/settings.ts), and docker-filter: the web does not know where on the host they are. */
export function validateMount(body: unknown, ctx: { roots: string[]; existing: HostMount[]; own: string[] }): HostMount | string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'Body must be a JSON object'
  const b = body as Record<string, unknown>
  if (b.host === undefined) return 'host is required: the host folder to mount'
  const host = cleanPath(b.host)
  if (!host) return 'host must be an absolute path, without .., $, a comma, a backslash or a control character'
  if (!underRoot(host, ctx.roots)) return `${host} is not under HOST_MOUNT_ROOTS (${ctx.roots.join(', ')})`
  const defaultTarget = b.target === undefined || b.target === ''
  const target = defaultTarget ? `/mnt/${path.posix.basename(host)}` : cleanPath(b.target)
  if (!target) return 'target must be an absolute path, without .., $, a comma, a backslash or a control character'
  if (target === '/') return 'target: not / itself'
  const system = SYSTEM_DIRS.find(d => within(target, d))
  if (system) return `target: ${system} is a system directory of the sandbox container`
  const own = ctx.own.find(o => within(target, o) || within(o, target))
  if (own) return `target: ${target} overlaps the sandbox's own mount ${own}`
  if (ctx.existing.some(m => m.target === target)) return `target: ${target} is already mounted`
  if (b.readonly !== undefined && typeof b.readonly !== 'boolean') return 'readonly must be true or false'
  return { host, target, readonly: b.readonly === true }
}

/** At most this many with one create, as the executor takes them */
export const MOUNTS_MAX = 50

/** The mounts of a create's body, each a validateMount beside those before it, or why not */
export function validateMounts(body: unknown, ctx: { roots: string[]; own: string[] }): HostMount[] | string {
  if (!Array.isArray(body)) return 'mounts must be a list of { host, target, readonly }'
  if (body.length > MOUNTS_MAX) return `at most ${MOUNTS_MAX} mounts`
  const mounts: HostMount[] = []
  for (const [i, one] of body.entries()) {
    const mount = validateMount(one, { ...ctx, existing: mounts })
    if (typeof mount === 'string') return `mounts[${i}]: ${mount}`
    mounts.push(mount)
  }
  return mounts
}

/** Why no host folder can be mounted on this server; null: HOST_MOUNT_ROOTS names some */
export function mountsOff(): string | null {
  const { roots, whole } = parseHostMountRoots(process.env.HOST_MOUNT_ROOTS)
  if (roots.length) return null
  return whole ? WHOLE_ROOT : 'host mounts are off on this server: set HOST_MOUNT_ROOTS to the host folders that may be mounted'
}

/** The sandbox's mounts from its compose file; [] if it has none or it cannot be read. */
export function mountsOf(name: string, composePath?: string): HostMount[] {
  try { return readMounts(fs.readFileSync(composePath ?? composePathOf(name), 'utf8')) } catch { return [] }
}

/** A refusal for the API: its HTTP status with it. */
export class MountError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

