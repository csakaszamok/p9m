import { titleIn } from '../title'
import fs from 'fs'
import path from 'path'
import { identityOf } from '../sandboxIdentity'
import { archiveDir, archivedAs } from '../sandboxPaths'

/** An archive as its folder says. at: when it was made; leftover: what was left of a half-deleted sandbox, without its settings;
 * unfinished: the delete that made it did not remove the whole sandbox, so what went by then may be nowhere else */
export interface Archive { id: string; dir: string; name: string; owner: string; at: string; title?: string; template?: string; runtime?: string; leftover: boolean; unfinished: boolean }

/** Beside the manifest from the start, and taken away once all of the sandbox is removed: what fails or is cut short leaves it */
export const UNFINISHED_FILE = 'not-all-removed'

const text = (v: unknown): string | undefined => typeof v === 'string' && v ? v : undefined

/** null: no archive of a sandbox. One has a manifest and the sandbox's config; a save of orphan volumes has no config. */
function archiveIn(dir: string): Archive | null {
  if (!fs.existsSync(`${dir}/manifest.json`)) return null
  let m: Record<string, unknown> = {}
  try { m = Object(JSON.parse(fs.readFileSync(`${dir}/manifest.json`, 'utf8'))) as Record<string, unknown> } catch { /* unreadable manifest: the label */ }
  const leftover = !fs.existsSync(`${dir}/config`)
  if (leftover && m.leftover !== true) return null
  let owner = text(m.owner)
  if (!owner) { try { owner = identityOf(fs.readFileSync(`${dir}/config/docker-compose.yml`, 'utf8')).owner } catch { owner = 'admin' } }
  const id = path.basename(dir), said = archivedAs(id)
  let at = said?.at ?? text(m.archived_at)
  if (!at || isNaN(Date.parse(at))) at = fs.statSync(`${dir}/manifest.json`).mtime.toISOString()
  const title = titleIn(`${dir}/config`)
  const template = text(m.template), runtime = text(m.runtime)
  return { id, dir, name: said?.name ?? id, owner, at, ...(title ? { title } : {}), ...(template ? { template } : {}), ...(runtime ? { runtime } : {}), leftover, unfinished: fs.existsSync(`${dir}/${UNFINISHED_FILE}`) }
}

/**
 * Every archive there is: opt/archive/<owner>/<entry>/, and flat opt/archive/<entry>/ ones not moved yet. Folders only,
 * never through a link: what is listed can be deleted.
 */
export function archives(dir = archiveDir()): Archive[] {
  const folders = (p: string) => fs.readdirSync(p, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => `${p}/${d.name}`)
  let top: string[]
  try { top = folders(dir) } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw err
  }
  const read = (entry: string): Archive[] => {
    try { const a = archiveIn(entry); return a ? [a] : [] } catch { return [] } // gone meanwhile
  }
  return top.flatMap(entry => {
    // Also a save of orphan volumes: nothing in it is an archive
    if (fs.existsSync(`${entry}/manifest.json`)) return read(entry)
    let inner: string[] = []
    try { inner = folders(entry) } catch { /* gone meanwhile */ }
    return inner.flatMap(read)
  })
}

let cached: { dir: string; at: number; owners: string[] } | null = null

/** One is gone: the Overview counts again */
export function forgetArchivedOwners(): void { cached = null }

/** The owner of every archive (the manifest's, else its compose file's label, else the admin) */
export async function archivedOwners(dir = archiveDir()): Promise<string[]> {
  if (cached && cached.dir === dir && Date.now() - cached.at < 30_000) return cached.owners
  let owners: string[]
  try { owners = archives(dir).map(a => a.owner) } catch (err) {
    console.error('[archive] cannot read the archived sandboxes:', (err as Error).message)
    return []
  }
  cached = { dir, at: Date.now(), owners }
  return owners
}
