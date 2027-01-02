/**
 * What an uninstall finds: how much of the user's is there, and the exact names of what Docker holds for this install.
 * The launcher deletes by this list, so a name is on it only when a sandbox's own compose file says it and it is one that
 * sandbox may have, or when it is one of Purgatorium's own. What cannot be read makes the list shorter, and is said.
 */
import fs from 'node:fs'
import path from 'node:path'
import yaml from 'js-yaml'
import { EGRESS_IMAGE } from '../egress/image'
import { HELPER_IMAGE } from '../helperImage'
import { RESTIC_IMAGE, runtimeImages, sandboxImageAllowed } from '../dockerFilter/images'
import { backupFolderOf } from '../dockerFilter/p9mHost'
import { hostMountRoots } from '../hostMounts'
import { baseKeyOf, hostRootVolume, isOwnVolume, sandboxesVolume, SYSTEM_LABEL } from '../dockerFilter/volumeNames'
import { POOL_DIR, POOL_MARKER, SANDBOX_NAME } from '../sandboxPaths'
import { readEnv } from './envFile'
import { ownEnv } from './setup'
import { Refused, text } from './texts'

export interface Inventory {
  /** SANDBOX_PREFIX as docker compose reads it from .env */
  prefix: string
  /** The names of the sandboxes' folders, each of which is a compose project in Docker, also where its file says less */
  projects: string[]
  /** Those of them whose file cannot be read, so nothing of them is in the lists below */
  unreadable: string[]
  /** Folders of sandboxes that cannot be read: nobody knows what was in them */
  unread: string[]
  /** HOST_MOUNT_ROOTS cannot be read: volumes of its folders may be missing below */
  rootsUnread: boolean
  sandboxes: number
  archives: number
  /** In a folder on this computer */
  backups: boolean
  volumes: string[]
  networks: string[]
  containers: string[]
  /** What Purgatorium pulls beside the stack's own. An image of the user's making is never one of them */
  images: string[]
}

/** The compose project of a local install (the launcher's -p) */
const STACK = 'p9m'
/** Purgatorium's own volumes. One that a release no longer has stays on the list: an older one may have made it */
export const STACK_VOLUMES = [
  sandboxesVolume(STACK),
  'p9m_gvisor', // docker-compose.desktop.yml names it so
  ...['registry_data', 'sablier_data', 'registry_cache_data', 'registry_cache_ghcr_data', 'sablier_themes', 'sablier_plugin', 'registry_conf',
    'docker_filter_traefik', 'docker_filter_sablier', 'docker_filter_executor', 'p9m_executor', 'p9m_web', 'p9m_certs', 'p9m_login', 'p9m_login_scripts',
    'p9m_login_key', 'p9m_inner_ops', 'p9m_inner_carry', 'p9m_registry_key', 'p9m_registry_cert', 'p9m_login_invites', 'p9m_gateway', 'p9m_keys', 'p9m_keys_store', 'p9m_keys_master', 'p9m_login_gateway', 'p9m_quota'].map(key => `${STACK}_${key}`),
]

type Obj = Record<string, unknown>
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
const code = (err: unknown) => (err as NodeJS.ErrnoException).code
/** A compose file is a few KB, with few aliases: a small file can hold more of them than anybody can write out */
const MOST_BYTES = 256 * 1024, MOST_ALIASES = 100
const ALIAS = /(?<![^\s,:[{?-])\*[^\s,[\]{}]/g
/** Text or nothing: a list or an object under a name is no compose file, and to write it out may take for ever */
const textOf = (v: unknown): string | undefined => {
  if (v === undefined || v === null) return undefined
  if (typeof v !== 'string') throw new Error('no text')
  return v
}

/** A regular file's text, never through a link; null: there is none, or it cannot be read */
function readPlain(file: string): string | null {
  let fd: number | undefined
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
    const s = fs.fstatSync(fd)
    return s.isFile() && s.size <= MOST_BYTES ? fs.readFileSync(fd, 'utf8') : null
  } catch { return null } finally { if (fd !== undefined) fs.closeSync(fd) }
}

/** The names a sandbox's file gives, those that are its own only; null: the file does not read as a compose file. May throw */
function namesIn(name: string, content: string, strange: (what: string) => void): Pick<Inventory, 'volumes' | 'networks' | 'containers' | 'images'> | null {
  let doc: unknown
  if ((content.match(ALIAS)?.length ?? 0) > MOST_ALIASES) return null
  try { doc = yaml.load(content) } catch { return null }
  if (!isObj(doc) || !isObj(doc.services) || !isObj(doc.volumes ?? {}) || !isObj(doc.networks ?? {})) return null
  const out = { volumes: [] as string[], networks: [] as string[], containers: [] as string[], images: [] as string[] }
  const own = (full: string, separator: string) => full.startsWith(name + separator) && /^[a-z0-9_-]+$/.test(full.slice(name.length + 1))
  const services = Object.values(doc.services).filter(isObj)

  for (const s of services) {
    const c = textOf(s.container_name)
    if (c !== undefined) { if (c === name || own(c, '-')) out.containers.push(c); else strange(c) }
    if (typeof s.image === 'string') out.images.push(s.image)
  }

  let system = false
  for (const [key, value] of Object.entries((doc.volumes ?? {}) as Obj)) {
    const v = isObj(value) ? value : {}
    const full = textOf(v.name) ?? (isObj(v.external) ? textOf(v.external.name) : undefined) ?? (v.external ? key : `${name}_${key}`)
    // What it takes from elsewhere is Purgatorium's: the sandboxes' files, a host folder
    if (v.external ? isOwnVolume(full, STACK) : own(full, '_')) out.volumes.push(full); else strange(full)
    if (isObj(v.labels) && v.labels[SYSTEM_LABEL] !== undefined) system = true
    // The base that its system folders lie over is named in the overlay's options only
    if (isObj(v.driver_opts)) for (const [, base] of (textOf(v.driver_opts.o) ?? '').matchAll(/\/([a-z0-9_.]+)\/_data\//g)) if (baseKeyOf(base, STACK)) out.volumes.push(base)
  }
  // The container that holds the system folders is started beside the file (executor/holders.ts)
  if (system) out.containers.push(`${name}-holder`)

  for (const [key, value] of Object.entries((doc.networks ?? {}) as Obj)) {
    const n = isObj(value) ? value : {}
    if (n.external) continue // Purgatorium's, which go with it
    const full = textOf(n.name) ?? `${name}_${key}`
    if (own(full, '_')) out.networks.push(full); else strange(full)
  }
  // Compose makes this one also where the file does not name it
  if (services.some(s => s.networks === undefined && s.network_mode === undefined || (Array.isArray(s.networks) ? s.networks.includes('default') : isObj(s.networks) && 'default' in s.networks))) out.networks.push(`${name}_default`)
  return out
}

export function inventory(dir: string, say: (line: string) => void = () => {}, shipped = runtimeImages()): Inventory {
  const env = readEnv(ownEnv(dir))
  const prefix = env.get('SANDBOX_PREFIX') || 'p9m'
  const backupFolder = backupFolderOf(env.get('BACKUP_REPOSITORY'))

  /** The folders in one of ours; links are left out. None there is none, anything else is said, and goes to unread */
  const folders = (at: string, unread: (at: string) => void = () => {}): string[] => {
    const full = path.join(dir, at)
    try {
      if (!fs.lstatSync(full).isDirectory()) { say(text.noFolder(at)); unread(at); return [] }
      return fs.readdirSync(full, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()
    } catch (err) {
      if (code(err) !== 'ENOENT') { say(text.noFolder(at)); unread(at) }
      return []
    }
  }
  const isThere = (at: string): boolean => { try { fs.lstatSync(path.join(dir, at)); return true } catch { return false } }

  const found = { volumes: new Set<string>(), networks: new Set<string>(), containers: new Set<string>(), images: new Set([...shipped, EGRESS_IMAGE, HELPER_IMAGE, RESTIC_IMAGE]) }
  const projects = new Set<string>(), unreadable = new Set<string>(), unread: string[] = []
  // docker-filter makes one for each folder of the setting at its start, whether a sandbox has it or not. It only points
  // at the folder: without it, the user's files are there as before
  let rootsUnread = false
  try {
    for (const root of hostMountRoots({ HOST_MOUNT_ROOTS: env.get('HOST_MOUNT_ROOTS') })) found.volumes.add(hostRootVolume(STACK, root))
  } catch (err) {
    if (!(err instanceof Refused)) throw err
    rootsUnread = true
    say(text.unreadableRoots)
  }
  let sandboxes = 0
  // A line each for the launcher: a name with a line break would make a second one
  const missed = (at: string) => { unread.push(at.replace(/[\0-\x1f\x7f]/g, '?')) }
  /** Links in a folder of sandboxes: they are not followed, but Docker may know what is behind them */
  const links = (at: string): string[] => { try { return fs.readdirSync(path.join(dir, at), { withFileTypes: true }).filter(d => d.isSymbolicLink()).map(d => d.name).sort() } catch { return [] } }
  const owners = folders('opt/sandboxes', missed)
  if (!unread.length) for (const link of links('opt/sandboxes')) { say(text.noFolder(`opt/sandboxes/${link}`)); missed(`opt/sandboxes/${link}`) }
  for (const owner of owners) {
    const own = folders(`opt/sandboxes/${owner}`, missed)
    for (const link of links(`opt/sandboxes/${owner}`)) if (SANDBOX_NAME.test(link)) { projects.add(link); unreadable.add(link); say(text.unreadableSandbox(`opt/sandboxes/${owner}/${link}`)) }
    for (const name of own) {
      const at = `opt/sandboxes/${owner}/${name}`
      if (SANDBOX_NAME.test(name)) projects.add(name)
      // Its name is its compose project: another's may be a project of the user's
      if (!SANDBOX_NAME.test(name) || !name.startsWith(`${prefix}-`)) { say(text.noSandbox(at)); continue }
      if (owner !== POOL_DIR || !isThere(`${at}/${POOL_MARKER}`)) sandboxes++
      const content = readPlain(path.join(dir, at, 'docker-compose.yml'))
      let names: ReturnType<typeof namesIn> = null
      // One odd file is no reason for the others to stay
      try { names = content === null ? null : namesIn(name, content, what => say(text.notItsOwn(name, what))) } catch { /* as one that cannot be read */ }
      if (!names) { say(text.unreadableSandbox(at)); unreadable.add(name); continue }
      for (const kind of ['volumes', 'networks', 'containers', 'images'] as const) {
        for (const n of names[kind]) if (kind !== 'images' || (sandboxImageAllowed(n, shipped) && /^[a-z0-9][A-Za-z0-9._/:@-]*$/.test(n))) found[kind].add(n)
      }
    }
  }

  // As services/summary.ts counts them: in their owner's folder or, before there were any, beside those
  let archives = 0
  const isArchive = (at: string) => isThere(`${at}/manifest.json`) && isThere(`${at}/config`)
  for (const entry of folders('opt/archive')) {
    const at = `opt/archive/${entry}`
    if (isArchive(at)) archives++
    else if (!isThere(`${at}/manifest.json`)) archives += folders(at).filter(e => isArchive(`${at}/${e}`)).length
  }

  if (backupFolder !== null) say(text.backupsThere(backupFolder))
  const others = [...found.volumes].filter(v => !STACK_VOLUMES.includes(v)).sort()
  return {
    prefix, projects: [...projects].sort(), unreadable: [...unreadable].sort(), unread, rootsUnread,
    sandboxes, archives, backups: backupFolder !== null,
    volumes: [...STACK_VOLUMES, ...others], networks: [...found.networks].sort(), containers: [...found.containers].sort(), images: [...found.images].sort(),
  }
}
