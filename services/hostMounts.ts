import fs from 'fs'
import path from 'path'
import yaml from 'js-yaml'
import { composePathOf } from './sleepSettings'
import { volumeTarget } from './dataVolumes'
import { ownFolderProblem } from './dockerFilter/ownFolders'

/**
 * Host folders the admin mounts into a sandbox (its outer container, so the apps in its own Docker can bind them
 * too). Only folders at or under HOST_MOUNT_ROOTS; unset or empty: the feature is off. A mount gives whoever owns
 * the sandbox (root in it) that host folder, read-only or not.
 *
 * Kept in the sandbox's compose file: a long-syntax bind per mount on the sandbox service, and the list itself in its
 * p9m.mounts label (JSON), which says which binds are ours. Both travel with the file through sleep, deep sleep and
 * the migrations.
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

/** HOST_MOUNT_ROOTS: the usable roots, and the entries left out (not absolute, or with ..). */
export function parseHostMountRoots(raw: string | undefined): { roots: string[]; invalid: string[] } {
  const roots: string[] = [], invalid: string[] = []
  for (const entry of (raw ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
    const root = cleanPath(entry)
    if (root) { if (!roots.includes(root)) roots.push(root) } else invalid.push(entry)
  }
  return { roots, invalid }
}

export const hostMountRoots = (env: NodeJS.ProcessEnv = process.env) => parseHostMountRoots(env.HOST_MOUNT_ROOTS).roots

const within = (p: string, dir: string) => dir === '/' || p === dir || p.startsWith(`${dir}/`)

/** At or under one of the roots: /srv/shared2 is not under /srv/shared. */
export function underRoot(host: string, roots: string[]): boolean {
  return roots.some(r => within(host, r))
}

type Service = { volumes?: unknown[]; labels?: Record<string, string> }
type Doc = { services?: Record<string, Service | undefined> }

function load(text: string): Doc | null {
  try { return yaml.load(text) as Doc | null } catch { return null }
}

/** Where the guest's root is in the sandbox container (the p9m.guest-root label of a qemu sandbox: /vm/rootfs); '' for the others, whose container is the sandbox. */
export function guestRootOf(text: string): string {
  const raw = load(text)?.services?.sandbox?.labels?.[GUEST_ROOT_LABEL]
  return typeof raw === 'string' ? raw.replace(/\/+$/, '') : ''
}

/** The mounts as the p9m.mounts label lists them; [] without the label, or with one that cannot be read. */
export function readMounts(text: string): HostMount[] {
  const raw = load(text)?.services?.sandbox?.labels?.[MOUNTS_LABEL]
  if (typeof raw !== 'string') return []
  try {
    const list = JSON.parse(raw) as unknown
    return Array.isArray(list) ? list.filter((m): m is HostMount => typeof m?.host === 'string' && typeof m?.target === 'string')
      .map(m => ({ host: m.host, target: m.target, readonly: m.readonly === true })) : []
  } catch { return [] }
}

/** Ours among the sandbox's volumes: a bind on one of the label's targets. */
const isOurs = (v: unknown, targets: Set<string>) =>
  typeof v === 'object' && v !== null && (v as { type?: unknown }).type === 'bind' && targets.has(String((v as { target?: unknown }).target))

/** Where the sandbox container mounts its own things (docker_data, the data volumes, its files): from its compose
 * file, as the runtime made it; the host mounts are not among them. */
export function ownTargets(text: string): string[] {
  const sb = load(text)?.services?.sandbox
  const root = guestRootOf(text)
  const ours = new Set(readMounts(text).map(m => root + m.target))
  // As the guest sees them: under a guest root the container paths start with it
  const inGuest = (t: string) => root && t.startsWith(`${root}/`) ? t.slice(root.length) : t
  return (sb?.volumes ?? []).filter(v => !isOurs(v, ours)).map(volumeTarget).filter((t): t is string => !!t).map(inGuest)
}

/**
 * opt/sandboxes as the host has it, from where the sandbox's own files are mounted
 * (<sandboxes>/<owner>/<name>/instance-name, in every runtime); null when its compose file does not say, as one made since 0.26: then the executor and docker-filter
 * refuse a folder of Purgatorium's.
 */
export function hostSandboxesOf(text: string): string | null {
  for (const v of load(text)?.services?.sandbox?.volumes ?? []) {
    const m = typeof v === 'string' ? /^(.+)\/[^/:]+\/[^/:]+\/instance-name:/.exec(v) : null
    if (m) return m[1]
  }
  return null
}

/** The compose file with exactly these mounts: binds that fail on a missing host folder (no empty one made), and the label. */
export function withMounts(text: string, mounts: HostMount[]): string {
  const doc = load(text)
  const sb = doc?.services?.sandbox
  if (!doc || !sb) throw new Error('its compose file has no sandbox service')
  // A qemu sandbox's container holds the guest's root at /vm/rootfs: the bind goes there, the label keeps the guest's path
  const root = guestRootOf(text)
  const before = new Set(readMounts(text).map(m => root + m.target))
  sb.volumes = [
    ...(sb.volumes ?? []).filter(v => !isOurs(v, before)),
    ...mounts.map(m => ({ type: 'bind', source: m.host, target: root + m.target, read_only: m.readonly, bind: { create_host_path: false } })),
  ]
  sb.labels = { ...(sb.labels ?? {}) }
  if (mounts.length) sb.labels[MOUNTS_LABEL] = JSON.stringify(mounts)
  else delete sb.labels[MOUNTS_LABEL]
  return yaml.dump(doc, { lineWidth: -1 })
}

/** A request body → the mount to add, or why not. sandboxes: hostSandboxesOf its compose file */
export function validateMount(body: unknown, ctx: { roots: string[]; existing: HostMount[]; own: string[]; sandboxes?: string | null }): HostMount | string {
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return 'Body must be a JSON object'
  const b = body as Record<string, unknown>
  if (b.host === undefined) return 'host is required: the host folder to mount'
  const host = cleanPath(b.host)
  if (!host) return 'host must be an absolute path, without .., $, a comma, a backslash or a control character'
  if (!underRoot(host, ctx.roots)) return `${host} is not under HOST_MOUNT_ROOTS (${ctx.roots.join(', ')})`
  // The one own folder the web knows; the executor asks about all of them (executor/settings.ts), and docker-filter
  const problem = ctx.sandboxes ? ownFolderProblem(host, [{ path: ctx.sandboxes, what: "the sandboxes' own files and keys" }]) : null
  if (problem) return `${problem}: choose another folder`
  const defaultTarget = b.target === undefined || b.target === ''
  if (defaultTarget && host === '/') return 'give a target for the host folder /'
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

/** The sandbox's mounts from its compose file; [] if it has none or it cannot be read. */
export function mountsOf(name: string, composePath?: string): HostMount[] {
  try { return readMounts(fs.readFileSync(composePath ?? composePathOf(name), 'utf8')) } catch { return [] }
}

/** A refusal for the API: its HTTP status with it. */
export class MountError extends Error {
  constructor(message: string, readonly status: number) { super(message) }
}

