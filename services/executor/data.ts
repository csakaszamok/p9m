import fs from 'fs'
import path from 'path'
import { executorDataDir } from '../dataPaths'
import { WEB_GID } from '../webUser'

export { executorDataDir, executorFile } from '../dataPaths'

/** What the executor kept in data/ before it had a folder of its own: copied there at its first start */
export const MOVED_FILES = ['backup-repositories.json', 'backups-deleted.json', 'backup-upkeep.json', 'disk-usage.json', 'registry-gc.json'] as const

/** In it, only the executor's: its log, and the admin scripts' copies and exports, which hold sandboxes' data */
export const CLOSED_FOLDERS = ['audit', 'copies', 'exports'] as const

/** The folder data/ is: the executor's folder's parent */
const dataDirOf = (to: string) => path.dirname(to)

/** To the web's group; false where the file system has no owners (Docker Desktop's folders) or this is not root (tests) */
function toGroup(p: string): boolean {
  try { fs.chownSync(p, fs.statSync(p).uid, WEB_GID); return true } catch { return false }
}

/**
 * Copies each of MOVED_FILES from data/ into the executor's folder when the copy is missing, or the original is newer
 * (an older Purgatorium, after a rollback, wrote it meanwhile). The originals are never written or deleted: a rollback
 * finds them as they were. Each copy is whole or not there (written aside, then renamed), with the original's mode and
 * time. The folder is 0750 with the web's group: the web reads the backup lists and figures there without root;
 * CLOSED_FOLDERS stay 0700, made here so that one an admin puts a copy into is closed too. What it copied.
 */
export function moveExecutorData(o: { from?: string; to?: string; log?: (s: string) => void; stat?: (f: string) => fs.Stats } = {}): { copied: string[] } {
  const to = o.to ?? executorDataDir()
  // docker-compose.yml's one-shot p9m-executor-data reads data/ at LEGACY_DATA_DIR (the executor itself never sees it)
  const from = o.from ?? process.env.LEGACY_DATA_DIR ?? dataDirOf(to)
  const stat = o.stat ?? fs.statSync
  const log = o.log ?? (s => console.log(s))
  fs.mkdirSync(to, { recursive: true, mode: 0o700 })
  toGroup(to)
  fs.chmodSync(to, 0o750)
  for (const d of CLOSED_FOLDERS) {
    fs.mkdirSync(path.join(to, d), { recursive: true, mode: 0o700 })
    fs.chmodSync(path.join(to, d), 0o700)
  }
  const copied: string[] = [], unreadable: string[] = []
  for (const f of MOVED_FILES) {
    const src = path.join(from, f), dst = path.join(to, f)
    let s: fs.Stats
    // Not there: nothing to copy. There but not to be read: said, and the start fails below (no backup state left behind unseen)
    try { s = stat(src) } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') unreadable.push(`${f} (${(err as NodeJS.ErrnoException).code ?? 'error'})`)
      continue
    }
    if (!s.isFile()) { unreadable.push(`${f} (not a plain file)`); continue }
    let d: fs.Stats | null = null
    try { d = fs.statSync(dst) } catch { /* not copied yet */ }
    // A copied time can come out up to a millisecond short (utimes takes seconds as a float)
    if (d && d.mtimeMs >= s.mtimeMs - 1) continue
    const tmp = `${dst}.${process.pid}.tmp`
    try {
      fs.copyFileSync(src, tmp)
      if (toGroup(tmp)) fs.chmodSync(tmp, (s.mode & 0o777) | 0o040)
      else fs.chmodSync(tmp, s.mode & 0o777)
      fs.utimesSync(tmp, s.atime, s.mtime)
      fs.renameSync(tmp, dst)
      copied.push(f)
    } catch (err) {
      fs.rmSync(tmp, { force: true })
      unreadable.push(`${f} (${err instanceof Error ? err.message : err})`)
    }
  }
  if (copied.length) log(`[executor] copied into ${to}: ${copied.join(', ')} (the originals in ${from} stay, for a rollback)`)
  if (unreadable.length) throw new Error(`data/ has files of the executor's that could not be copied: ${unreadable.join(', ')}`)
  return { copied }
}
