import fs from 'fs'
import path from 'path'
import { syncFolder } from './atomicWrite'
import { toWebGroup, WEB_READS } from './webUser'

/**
 * Files in a sandbox's directory that the sandbox can write, or once could (its /inner and /certs were mounted read-write
 * before 0.12.22): root in the sandbox may have put a symlink there, and Purgatorium, which reads and writes them as
 * root in its own file system, would follow it (the Purgatorium container's environment, its data, the Traefik config
 * it writes). So no symlink anywhere below the sandbox's directory, only plain files, and a size limit.
 */

const NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0
// A FIFO opened for reading waits for a writer: without this, a planted one would hang Purgatorium
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0

/** Every folder from `base` down to the file must be a real folder (not a symlink); `create` makes missing ones. */
function checkedParent(base: string, rel: string, create: boolean): string {
  const parts = path.normalize(rel).split(/[\\/]+/).filter(Boolean)
  if (!parts.length || parts.includes('..')) throw new Error(`Not a path in the sandbox: ${rel}`)
  let at = base
  for (const part of parts.slice(0, -1)) {
    at = path.join(at, part)
    let st: fs.Stats | undefined
    try { st = fs.lstatSync(at) } catch { /* missing */ }
    if (!st && create) { fs.mkdirSync(at); continue }
    if (!st?.isDirectory() || st.isSymbolicLink()) throw new Error(`Not a folder: ${at}`)
  }
  return path.join(at, parts[parts.length - 1])
}

/** A plain file below `base` (no symlink on the way), at most `max` bytes; throws for anything else. */
export function readSandboxFile(base: string, rel: string, max = 1024 * 1024): string {
  const file = checkedParent(base, rel, false)
  const fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK)
  try { return textOf(fd, file, max) } finally { fs.closeSync(fd) }
}

function textOf(fd: number, file: string, max: number): string {
  const st = fs.fstatSync(fd)
  if (!st.isFile()) throw new Error(`Not a file: ${file}`)
  if (st.size > max) throw new Error(`Larger than ${max} bytes: ${file}`)
  return fs.readFileSync(fd, 'utf8')
}

/**
 * Makes such a file shorter in place, for one a running sandbox has mounted (the mount follows the file, not its name).
 * `edit` gives the new text, or null to leave it. Written over the old one, then cut: a full disk loses nothing, where
 * emptying it first would. Throws when it is not there, or is no plain file of at most `max` bytes.
 */
export function shortenSandboxFile(base: string, rel: string, edit: (text: string) => string | null, max = 1024 * 1024): void {
  const file = checkedParent(base, rel, false)
  const fd = fs.openSync(file, fs.constants.O_RDWR | NOFOLLOW | NONBLOCK)
  try {
    const was = textOf(fd, file, max), text = edit(was)
    if (text === null) return
    const data = Buffer.from(text)
    if (data.length > Buffer.byteLength(was)) throw new Error(`Not shorter: ${file}`)
    writeOver(fd, data)
  } finally { fs.closeSync(fd) }
}

function writeOver(fd: number, data: Buffer): void {
  for (let at = 0; at < data.length;) at += fs.writeSync(fd, data, at, data.length - at, at)
  fs.ftruncateSync(fd, data.length)
}

/** Such a mounted file with a new text of any length, made when it is not there. If the write fails, its old
 * lines stay, but for those the new text does not have: a key that is being removed does not come back. */
export function overwriteSandboxFile(base: string, rel: string, text: string): void {
  const file = checkedParent(base, rel, false)
  const fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_CREAT | NOFOLLOW | NONBLOCK, 0o644)
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error(`Not a file: ${file}`)
    const was = fs.readFileSync(fd, 'utf8')
    try { writeOver(fd, Buffer.from(text)) } catch (err) {
      const lines = new Set(text.split('\n'))
      // Not longer than it was: its room on the disk is still there
      try { writeOver(fd, Buffer.from(was.split('\n').filter(l => l && lines.has(l)).map(l => `${l}\n`).join(''))) } catch (again) {
        console.error(`[ssh-keys] ${file} could not be written, nor put back (${again instanceof Error ? again.message : again}): a removed key may still open the sandbox, and one that should may not`)
      }
      throw err
    }
  } finally { fs.closeSync(fd) }
}

/** The same, or null when it is not there (or not a plain file). */
export function readSandboxFileIfAny(base: string, rel: string, max?: number): string | null {
  try { return readSandboxFile(base, rel, max) } catch { return null }
}

/**
 * Writes a new plain file below `base`: whatever was at its place (a symlink too) is removed first, never followed.
 * WEB_READS as its mode: not for everyone, but the web, which may run without root, reads it as its group.
 */
export function writeSandboxFile(base: string, rel: string, data: string, mode = 0o644, sync = false): void {
  const file = checkedParent(base, rel, true)
  try {
    const st = fs.lstatSync(file)
    if (st.isDirectory() && !st.isSymbolicLink()) fs.rmSync(file, { recursive: true, force: true })
    else fs.unlinkSync(file)
  } catch { /* not there */ }
  const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, mode)
  try {
    fs.writeFileSync(fd, data)
    if (mode === WEB_READS) toWebGroup(fd)
    fs.fchmodSync(fd, mode) // the umask may have taken bits off; on the open file, not its name
    if (sync) fs.fsyncSync(fd)
  } finally { fs.closeSync(fd) }
}

/**
 * The same, whole or not at all (a temp file, then a rename, which replaces a symlink rather than following it), and on
 * the disk before it answers: containers are taken down on the strength of it, and a power cut may follow.
 */
export function writeSandboxFileAtomic(base: string, rel: string, data: string, mode?: number): void {
  writeSandboxFile(base, `${rel}.tmp`, data, mode, true)
  fs.renameSync(path.join(base, `${rel}.tmp`), path.join(base, rel))
  syncFolder(path.dirname(path.join(base, rel)))
}

/**
 * A sandbox's compose file with a new text, whole or as it was, with its owner and mode: written in place, whoever read
 * it meanwhile (whose sandbox is it?) could see half of it.
 */
export function rewriteSandboxFile(file: string, data: string): void {
  const dir = path.dirname(file), was = fs.statSync(file), tmp = `${path.basename(file)}.tmp`
  writeSandboxFile(dir, tmp, data, was.mode & 0o777, true)
  const now = fs.statSync(path.join(dir, tmp))
  if (now.uid !== was.uid || now.gid !== was.gid) fs.chownSync(path.join(dir, tmp), was.uid, was.gid)
  fs.renameSync(path.join(dir, tmp), file)
  syncFolder(dir)
}

/**
 * Copies a sandbox's directory for Purgatorium's own keeping (the archive): real folders, made 0700, and regular files
 * only, made 0600 (0644 if the source was readable by others: nothing secret). Root in a sandbox (under Kata, host
 * root) may have planted setuid files, device nodes, FIFOs or symlinks there; none is copied or re-armed. `skip` names
 * entries to leave out, by their path below `src` (`hold.json`, `inner/claude-code/authorized_keys`).
 */
export function copySandboxDir(src: string, dest: string, skip: string[]): void {
  fs.mkdirSync(dest, { mode: 0o700 })
  for (const name of fs.readdirSync(src)) {
    if (skip.includes(name)) continue
    const from = path.join(src, name), to = path.join(dest, name)
    const st = fs.lstatSync(from)
    if (st.isDirectory()) copySandboxDir(from, to, skip.filter(s => s.startsWith(`${name}/`)).map(s => s.slice(name.length + 1)))
    else if (st.isFile()) copyRegularFile(from, to)
  }
}

/**
 * Only the named files of src, each only if it is a regular file there (not a link, FIFO, device or folder), into a new
 * 0700 dest. Nothing when src is not a folder of its own (a link to one too).
 */
export function copySandboxFiles(src: string, dest: string, names: string[]): void {
  try { if (!fs.lstatSync(src).isDirectory()) return } catch { return }
  fs.mkdirSync(dest, { mode: 0o700 })
  for (const name of names) {
    const from = path.join(src, name)
    let st: fs.Stats
    try { st = fs.lstatSync(from) } catch { continue }
    if (st.isFile()) copyRegularFile(from, path.join(dest, name))
  }
}

function copyRegularFile(from: string, to: string): void {
  let fd: number
  try {
    fd = fs.openSync(from, fs.constants.O_RDONLY | NOFOLLOW | NONBLOCK)
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ELOOP') return // became a symlink since the lstat
    throw e
  }
  try {
    const st = fs.fstatSync(fd)
    if (!st.isFile()) return
    const mode = st.mode & 0o004 ? 0o644 : 0o600
    const out = fs.openSync(to, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | NOFOLLOW, mode)
    try {
      const buf = Buffer.alloc(64 * 1024)
      for (let n; (n = fs.readSync(fd, buf, 0, buf.length, null)) > 0;) fs.writeSync(out, buf, 0, n)
      fs.fchmodSync(out, mode) // the umask may have taken bits off
    } finally { fs.closeSync(out) }
  } finally { fs.closeSync(fd) }
}
