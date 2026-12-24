import fs from 'fs'
import path from 'path'

const TRANSIENT = new Set(['EPERM', 'EBUSY', 'EACCES'])

/**
 * Writes a file whole or not at all: a temp file next to it, then a rename. On Windows a virus scanner can hold
 * the fresh temp file for a moment and the rename fails with EPERM: it is retried a few times before giving up.
 * mode: the file's, whatever the umask (0o600 for what only Purgatorium may read).
 */
export function writeFileAtomic(file: string, data: string | Buffer, deps: { rename?: (from: string, to: string) => void; mode?: number } = {}): void {
  const rename = deps.rename ?? fs.renameSync
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  if (deps.mode === undefined) fs.writeFileSync(tmp, data)
  else {
    // A new file with its mode from the start: one left by a write cut short may be readable by others
    fs.rmSync(tmp, { force: true })
    try {
      const fd = fs.openSync(tmp, 'wx', deps.mode)
      try {
        fs.writeFileSync(fd, data)
        fs.fchmodSync(fd, deps.mode) // the umask may have taken bits off
      } finally { fs.closeSync(fd) }
    } catch (err) {
      fs.rmSync(tmp, { force: true })
      throw err
    }
  }
  for (let attempt = 0; ; attempt++) {
    try { rename(tmp, file); return } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? ''
      if (attempt >= 5 || !TRANSIENT.has(code)) { try { fs.rmSync(tmp, { force: true }) } catch { /* gone */ } throw err }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20 * (attempt + 1)) // a short, synchronous pause
    }
  }
}

/**
 * As writeFileAtomic, and on the disk before it answers: the file is synced before the rename, its folder after it.
 * For a record something else is done on the strength of (a pending removal, a hold, a restore's step).
 */
export function writeFileDurable(file: string, data: string | Buffer, mode = 0o600): void {
  writeFileAtomic(file, data, {
    mode,
    rename: (from, to) => {
      const fd = fs.openSync(from, 'r+')
      try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
      fs.renameSync(from, to)
    },
  })
  syncFolder(path.dirname(file))
}

/** A list kept in one file, and how it is written: the web's as ever, the login service's with a sync */
export interface ListFile { file: string; write: (file: string, data: string) => void }

/** A file's content on the disk, however it was written. Never through a link: that is not followed */
export function syncFile(file: string): void {
  const fd = fs.openSync(file, (process.platform === 'win32' ? fs.constants.O_RDWR : fs.constants.O_RDONLY) | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0))
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

/** All of a folder, its own files and folders only, without giving way in between */
export function syncTreeNow(dir: string): void {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) syncTreeNow(path.join(dir, e.name))
    else if (e.isFile()) syncFile(path.join(dir, e.name))
  }
  syncFolder(dir)
}

/** A folder's entries on the disk (a rename in it). Windows cannot open a folder for this: nothing to do there. */
export function syncFolder(dir: string): void {
  if (process.platform === 'win32') return
  const fd = fs.openSync(dir, 'r')
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

/** A folder made a moment ago with all in it, and its name in the two folders above it: on the disk when it answers. No link is followed */
export async function syncTree(dir: string): Promise<void> {
  if (process.platform === 'win32') return
  const sync = async (p: string) => { const f = await fs.promises.open(p, 'r'); try { await f.sync() } finally { await f.close() } }
  const all = async (at: string): Promise<void> => {
    for (const e of await fs.promises.readdir(at, { withFileTypes: true })) {
      const p = path.join(at, e.name)
      if (e.isDirectory()) await all(p); else if (e.isFile()) await sync(p)
    }
    await sync(at)
  }
  await all(dir)
  await sync(path.dirname(dir)); await sync(path.dirname(path.dirname(dir)))
}
