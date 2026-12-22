import fs from 'fs'
import path from 'path'
import { executorDataDir } from '../dataPaths'
import { toWebGroup, WEB_GID } from '../webUser'

export { executorDataDir, executorFile } from '../dataPaths'

/** What the executor kept in data/ before it had a folder of its own: copied there at its first start */
export const MOVED_FILES = ['backup-repositories.json', 'backups-deleted.json', 'backup-upkeep.json', 'disk-usage.json', 'registry-gc.json'] as const

/** In it, only the executor's: its log, and the admin scripts' copies and exports, which hold sandboxes' data */
export const CLOSED_FOLDERS = ['audit', 'copies', 'exports'] as const

/** The folder data/ is: the executor's folder's parent */
const dataDirOf = (to: string) => path.dirname(to)

/** Larger is none of these files: a web that was taken over could fill the disk through the copy */
const MAX_BYTES = 64 * 1024 * 1024
const { O_RDONLY, O_WRONLY, O_CREAT, O_EXCL, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = fs.constants
/** A link is refused (ELOOP), a FIFO does not wait for its writer */
const openPlain = (f: string) => fs.openSync(f, O_RDONLY | O_NOFOLLOW | O_NONBLOCK)

/** From an open file to a new one, its first `size` bytes */
function copyOpen(from: number, tmp: string, s: fs.Stats): void {
  const out = fs.openSync(tmp, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW, 0o600)
  try {
    const buf = Buffer.alloc(64 * 1024)
    for (let left = s.size, n; left > 0 && (n = fs.readSync(from, buf, 0, Math.min(buf.length, left), null)) > 0; left -= n) fs.writeFileSync(out, buf.subarray(0, n)) // all of it, or an error (writeSync may write a part)
    // Never writable by more than its owner, whatever the web's own file allows
    fs.fchmodSync(out, (s.mode & 0o644) | (toWebGroup(out) ? 0o040 : 0))
    fs.futimesSync(out, s.atime, s.mtime)
  } finally { fs.closeSync(out) }
}

/**
 * Copies each of MOVED_FILES from data/ into the executor's folder when the copy is missing, or the original is newer
 * (an older Purgatorium, after a rollback, wrote it meanwhile). The originals are never written or deleted: a rollback
 * finds them as they were. Each copy is whole or not there (written aside, then renamed), with the original's time.
 * data/ is the web's to write, and this runs as root: only a plain file there is copied, read through the one descriptor
 * that was looked at (a link into the executor's log would else land where the web can read it).
 * The folder is 0750 with the web's group: the web reads the backup lists and figures there without root;
 * CLOSED_FOLDERS stay 0700, made here so that one an admin puts a copy into is closed too. What it copied.
 */
export function moveExecutorData(o: { from?: string; to?: string; log?: (s: string) => void; open?: (f: string) => number } = {}): { copied: string[] } {
  const to = o.to ?? executorDataDir()
  // docker-compose.yml's one-shot p9m-executor-data reads data/ at LEGACY_DATA_DIR (the executor itself never sees it)
  const from = o.from ?? process.env.LEGACY_DATA_DIR ?? dataDirOf(to)
  const open = o.open ?? openPlain
  const log = o.log ?? (s => console.log(s))
  fs.mkdirSync(to, { recursive: true, mode: 0o700 })
  try { fs.chownSync(to, fs.statSync(to).uid, WEB_GID) } catch { /* no owners there (Docker Desktop's folders), or not root (tests) */ }
  fs.chmodSync(to, 0o750)
  for (const d of CLOSED_FOLDERS) {
    fs.mkdirSync(path.join(to, d), { recursive: true, mode: 0o700 })
    fs.chmodSync(path.join(to, d), 0o700)
  }
  const copied: string[] = [], unreadable: string[] = [], refused: string[] = []
  for (const f of MOVED_FILES) {
    const src = path.join(from, f), dst = path.join(to, f)
    let fd: number
    // Not there: nothing to copy. There but not to be read: said, and the start fails below (no backup state left behind unseen)
    try { fd = open(src) } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if (code === 'ELOOP') refused.push(`${f} (a link)`)
      else if (code === 'ENXIO') refused.push(`${f} (a socket)`)
      else if (code !== 'ENOENT') unreadable.push(`${f} (${code ?? 'error'})`)
      continue
    }
    const tmp = `${dst}.${process.pid}.tmp`
    try {
      const s = fs.fstatSync(fd)
      // Purgatorium never made these so: left out, and the start goes on, or the web could keep the executor from it
      if (!s.isFile()) { refused.push(`${f} (not a plain file)`); continue }
      if (s.size > MAX_BYTES) { refused.push(`${f} (${s.size} bytes)`); continue }
      let d: fs.Stats | null = null
      try { d = fs.statSync(dst) } catch { /* not copied yet */ }
      // A copied time can come out up to a millisecond short (utimes takes seconds as a float)
      if (d && d.mtimeMs >= s.mtimeMs - 1) continue
      fs.rmSync(tmp, { force: true })
      copyOpen(fd, tmp, s)
      fs.renameSync(tmp, dst)
      copied.push(f)
    } catch (err) {
      fs.rmSync(tmp, { force: true })
      unreadable.push(`${f} (${err instanceof Error ? err.message : err})`)
    } finally { fs.closeSync(fd) }
  }
  if (refused.length) log(`[executor] not copied from ${from}: ${refused.join(', ')}: Purgatorium writes a plain file there. If you put a link there yourself, put the file in its place, then docker compose up -d`)
  if (copied.length) log(`[executor] copied into ${to}: ${copied.join(', ')} (the originals in ${from} stay, for a rollback)`)
  if (unreadable.length) throw new Error(`data/ has files of the executor's that could not be copied: ${unreadable.join(', ')}`)
  return { copied }
}
