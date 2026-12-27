import fs from 'fs'
import path from 'path'
import { identityOf, NOBODY, writtenIdentity, type Identity } from './sandboxIdentity'

/**
 * Where a sandbox's files live: opt/sandboxes/<owner>/<name>/ (in the container /opt/sandboxes/…), archives under
 * opt/archive/<owner>/. One made for the pool of ready sandboxes is in opt/sandboxes/Pool/<name>/ for life, also once it
 * is somebody's.
 */

/** A sandbox directory name (= sandbox name). */
export const SANDBOX_NAME = /^[a-z0-9][a-z0-9_-]{0,70}$/

export const sandboxesDir = () => process.env.SANDBOXES_DIR ?? '/opt/sandboxes'
export const archiveDir = () => process.env.ARCHIVE_DIR ?? '/opt/archive'

/** The directory name for an owner id (admin, or an OIDC e-mail): safe on any file system. */
export function ownerDirName(owner: string): string {
  const s = owner.toLowerCase().replace(/[^a-z0-9._@-]/g, '_')
  return s === '' || s === '.' || s === '..' ? '_' : s
}

/**
 * An owner kept outside a compose file (the list of deleted sandboxes, a backup's manifest and tags) by a release before
 * 0.26, which may have written each $ as $$: whether it is a$$b's or a$b's cannot be told.
 */
export const unsureOwner = (owner: string): boolean => owner.includes('$$')

/**
 * Whether opt/sandboxes is a mount of its own (a bind from the host), not p9m's container layer, where files would be
 * lost with the container and the host paths in compose files would not exist. An explicit SANDBOXES_DIR is taken as is.
 */
export function sandboxesMounted(): boolean {
  if (process.env.SANDBOXES_DIR) return true
  try { return fs.statSync(sandboxesDir()).dev !== fs.statSync('/').dev } catch { return false }
}

/** The folder of the sandboxes made for the pool: no owner's has a capital letter (ownerDirName) */
export const POOL_DIR = 'Pool'
/** In the folder of one of them for as long as it is nobody's: its removal gives it to the owner its compose file names */
export const POOL_MARKER = 'pool.json'

export interface SandboxDirEntry { name: string; owner: string; dir: string }

const subdirs = (p: string): string[] => {
  try { return fs.readdirSync(p, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name) } catch { return [] }
}
// A sandbox's owner never changes: read once per directory (listings run on every wake request)
const owners = new Map<string, string>()

/** What each compose file said, for as long as it is the same file: a list asks for that of every sandbox */
const said = new Map<string, { seen: string; identity: Identity | null }>()

/** null: it cannot be read, or does not say */
function saidIn(dir: string): Identity | null {
  try {
    const file = `${dir}/docker-compose.yml`
    // Before the read: changed in between, it is read again the next time
    const { mtimeNs, size, ino } = fs.statSync(file, { bigint: true }), seen = `${mtimeNs} ${size} ${ino}`
    const known = said.get(dir)
    if (known?.seen === seen) return known.identity
    const text = fs.readFileSync(file, 'utf8')
    const identity = writtenIdentity(text).owner === null ? null : identityOf(text)
    said.set(dir, { seen, identity })
    return identity
  } catch { return null }
}

/** Only "there is none" is no marker: one that cannot be looked at keeps the sandbox closed */
function marked(dir: string): boolean {
  try { fs.lstatSync(`${dir}/${POOL_MARKER}`); return true } catch (err) { return (err as NodeJS.ErrnoException).code !== 'ENOENT' }
}

/** Whose the sandbox in this directory is; null: nobody's, it waits in the pool (or was lost there without its marker) */
function ownerOfDir(dir: string): string | null {
  if (path.basename(path.dirname(dir)) === POOL_DIR) {
    // The marker first, and each time: once it is gone the file names the owner
    if (marked(dir)) return null
    const o = saidIn(dir)?.owner ?? 'admin'
    return o === NOBODY ? null : o
  }
  let o = owners.get(dir)
  if (o === undefined) {
    // Not kept unless the file says it: one being written just now may be read empty
    o = saidIn(dir)?.owner
    if (o === undefined) return 'admin'
    owners.set(dir, o)
  }
  return o
}

let cache = new Map<string, string>()

/** Every sandbox directory (opt/sandboxes/<owner>/<name>), whosever it is. */
function everyDir(): Array<{ name: string; dir: string }> {
  const seen = new Map<string, string>()
  for (const o of subdirs(sandboxesDir())) {
    for (const name of subdirs(`${sandboxesDir()}/${o}`)) {
      if (SANDBOX_NAME.test(name) && !seen.has(name)) seen.set(name, `${sandboxesDir()}/${o}/${name}`)
    }
  }
  cache = seen
  return [...seen].map(([name, dir]) => ({ name, dir }))
}

const withOwner = ({ name, dir }: { name: string; dir: string }): SandboxDirEntry[] => {
  const owner = ownerOfDir(dir)
  return owner === null ? [] : [{ name, owner, dir }]
}

/** Every sandbox somebody has: not the ready ones of the pool. */
export function listSandboxDirs(): SandboxDirEntry[] {
  return everyDir().flatMap(withOwner)
}

/** Those that are nobody's too: for what is taken (names, addresses, bases), never for what is shown or done. */
export function allSandboxDirs(): Array<{ name: string; dir: string; nobodys: boolean }> {
  return everyDir().map(e => ({ ...e, nobodys: ownerOfDir(e.dir) === null }))
}

/** Every sandbox (listSandboxDirs), or the sandboxes of one directory when given (tests). */
export function entriesIn(flatDir?: string): SandboxDirEntry[] {
  if (flatDir === undefined) return listSandboxDirs()
  return subdirs(flatDir).filter(n => SANDBOX_NAME.test(n))
    .flatMap(name => withOwner({ name, dir: `${flatDir}/${name}` }))
}

/** The sandbox's directory, or null. Of one that is nobody's too: ask ownerOfSandbox before anything is shown or done. */
export function sandboxDir(name: string): string | null {
  if (!SANDBOX_NAME.test(name)) return null
  const hit = cache.get(name)
  if (hit && fs.existsSync(hit)) return hit
  everyDir()
  return cache.get(name) ?? null
}

/** Whose sandbox it is, from its own folder; null when there is no such sandbox, and for one that is nobody's. */
export function ownerOfSandbox(name: string): string | null {
  const dir = sandboxDir(name)
  return dir ? ownerOfDir(dir) : null
}

/** It is there, and nobody's: a ready one of the pool. For everybody, the admin too, there is no such sandbox. */
export function isNobodys(name: string): boolean {
  const dir = sandboxDir(name)
  return dir !== null && ownerOfDir(dir) === null
}

export interface Whose { owner: string | null; said: Identity | null }

/**
 * Of a list of sandboxes, those with a folder: whose each is (null: nobody's), and what its compose file says of it as
 * it is now (null: it does not). The folders are looked through once at most, however many have none.
 */
export function whoseAre(names: string[]): Map<string, Whose> {
  const out = new Map<string, Whose>()
  let looked = false
  for (const name of names) {
    let dir = cache.get(name)
    if (!looked && !(dir && fs.existsSync(dir))) { everyDir(); looked = true; dir = cache.get(name) }
    if (dir) out.set(name, { owner: ownerOfDir(dir), said: saidIn(dir) })
  }
  return out
}

/** The directory holding the sandbox's directory; for an unknown sandbox opt/sandboxes (its paths then do not exist). */
export function sandboxParent(name: string): string {
  const d = sandboxDir(name)
  // posix: these are container paths, also when the tests run on Windows
  return d ? path.posix.dirname(d) : sandboxesDir()
}

export const newSandboxDir = (owner: string, name: string) => `${sandboxesDir()}/${ownerDirName(owner)}/${name}`
/** An archive's folder is <sandbox>-<when>: which sandbox, and when it was archived; null for another name */
export function archivedAs(folder: string): { name: string; at: string } | null {
  const m = /^(.+)-(\d{4}-\d\d-\d\d)T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z$/.exec(folder)
  return m && { name: m[1], at: `${m[2]}T${m[3]}:${m[4]}:${m[5]}.${m[6]}Z` }
}
export const archiveRoot = (owner: string) => `${archiveDir()}/${ownerDirName(owner)}`

/** Drops a cached lookup (all of them without a name). */
export function forgetSandboxDir(name?: string): void {
  // Its owner by its folder's name: a listing since its removal has dropped it from the cache already
  if (name) { for (const known of [owners, said]) for (const d of known.keys()) if (d.endsWith(`/${name}`)) known.delete(d); cache.delete(name) }
  else { cache = new Map(); owners.clear(); said.clear() }
}
