import fs from 'fs'
import path from 'path'
import { backupConfig } from '../backup/config'
import { keptSandboxes, type DeletedSandbox } from '../backup/state'
import { restoringFrom } from '../backup/restoreJobs'
import { changeDeleted } from '../backup/stateWrite'
import { isAdmin } from '../canAccess'
import { rawNameOf } from '../naming'
import type { Principal } from '../principal'
import { isRemoving } from '../removing'
import { archiveDir, unsureOwner } from '../sandboxPaths'
import { archives, forgetArchivedOwners, type Archive } from './archived'
import { ExecutorError } from './errors'
import { clearName, imagesLeft } from './nameOwners'
import { pendingRemoval } from './removals'
import { wasArchived } from './systemBase'
import type { ArchivedSandbox, DeletedArchive } from './types'

/**
 * The archives of deleted sandboxes: whoever's they are sees them and deletes them for good, the admin everyone's. An
 * archive is found by its folder's name among those there are: nothing a caller sends becomes a path.
 */

const missing = () => new ExecutorError(404, 'there is no such archive')
const refused = (why: string) => new ExecutorError(409, why)

/** A token for one sandbox, or for what it made, reaches no archive: which sandbox that was, nothing says any more */
const mayReach = (p: Principal, a: Archive): boolean =>
  isAdmin(p) || (p.role === 'user' && p.sandbox === undefined && p.creator === undefined && a.owner === p.sub && !unsureOwner(a.owner))

/** The backups kept from the same delete: recorded after this archive was made, and before another of that name was */
function backupsOf(a: Archive, all: Archive[], kept: DeletedSandbox[]): DeletedSandbox | null {
  const from = Date.parse(a.at)
  const next = Math.min(...all.filter(x => x.name === a.name && Date.parse(x.at) > from).map(x => Date.parse(x.at)))
  return kept.find(d => {
    const at = Date.parse(d.deletedAt)
    return d.name === a.name && d.owner === a.owner && at >= from && at < next
  }) ?? null
}

/** None when backups are off: their storage is not reached then. Nor when the list cannot be read: the log says so */
function keptBackups(): DeletedSandbox[] {
  try { return backupConfig() ? keptSandboxes() : [] } catch (err) {
    console.error('[archive] the kept backups cannot be told:', err instanceof Error ? err.message : err)
    return []
  }
}

/** An archive never changes: measured once */
const sizes = new Map<string, number>()

async function sizeOf(dir: string): Promise<number> {
  const known = sizes.get(dir)
  if (known !== undefined) return known
  let sum = 0
  const walk = async (d: string): Promise<void> => {
    for (const e of await fs.promises.readdir(d, { withFileTypes: true })) {
      if (e.isDirectory()) await walk(`${d}/${e.name}`)
      else sum += (await fs.promises.lstat(`${d}/${e.name}`)).size
    }
  }
  await walk(dir)
  sizes.set(dir, sum)
  return sum
}

/** Those the caller may see, the newest first */
export async function listArchives(p: Principal): Promise<ArchivedSandbox[]> {
  const all = archives(), mine = all.filter(a => mayReach(p, a))
  if (!mine.length) return []
  const kept = keptBackups()
  const out: ArchivedSandbox[] = []
  for (const a of mine) {
    let size: number | null = null
    try { size = await sizeOf(a.dir) } catch { /* being deleted, or not to be read */ }
    const raw = rawNameOf(a.name)
    out.push({
      id: a.id, name: a.name, owner: a.owner, archived_at: a.at, size,
      ...(a.template ? { template: a.template } : {}), ...(a.runtime ? { runtime: a.runtime } : {}), ...(a.leftover ? { leftover: true as const } : {}),
      images: raw !== null && imagesLeft(raw, a.owner), backups: backupsOf(a, all, kept)?.backups.length ?? 0,
    })
  }
  return out.sort((a, b) => a.archived_at < b.archived_at ? 1 : -1)
}

const deleting = new Set<string>()

/**
 * For good. typed: the sandbox's name, as whoever asks typed it. images, backups: these go too. Everything that can be
 * refused is before the first thing that goes; the archive goes last, so what fails can be done again.
 */
export async function deleteArchive(p: Principal, { id, typed, images, backups }: { id: string; typed: string; images?: true; backups?: true }): Promise<DeletedArchive> {
  // An agent has a token: what it deleted by mistake must still be there
  if (p.via !== 'session' && p.via !== 'admin-token') throw new ExecutorError(403, 'an access token cannot delete an archive: sign in in the browser')
  const all = archives(), found = all.filter(a => a.id === id && mayReach(p, a))
  if (!found.length) throw missing()
  if (found.length > 1) throw refused('two archives have this name: delete one of them on the server')
  const [a] = found, raw = rawNameOf(a.name)
  if (![a.name, raw].includes(typed.trim())) throw new ExecutorError(400, `type its name, ${raw ?? a.name}, to delete it for good`)
  if (isRemoving(a.name) || pendingRemoval(a.name)) throw refused('this sandbox is still being removed: try again in a moment')
  if (wasArchived(a.name)) throw refused('not all of this sandbox could be removed: delete the sandbox again first')
  const kept = backups ? backupsOf(a, all, keptBackups()) : null
  if (backups && !kept) throw refused('its backups are no longer kept')
  const notRestoring = () => { if (kept && restoringFrom(kept.backupId)) throw refused('a new sandbox is being made from one of its backups: try again when it is done') }
  notRestoring()
  if (images && (raw === null || !imagesLeft(raw, a.owner))) throw refused('there are no images of it to delete')
  if (deleting.has(a.dir)) throw refused('it is being deleted already')
  deleting.add(a.dir)
  try {
    const size = await sizeOf(a.dir).catch(() => null)
    if (images) await clearName(raw!)
    try {
      notRestoring() // the images may have taken a while
      // The scheduler takes them out of the storage; until then nobody is offered them
      if (kept) changeDeleted(kept.backupId, d => ({ ...d, forget: true }))
      await removeArchive(a.dir)
    } catch (err) { throw images && err instanceof Error ? Object.assign(err, { imagesGone: true }) : err }
    return { name: a.name, owner: a.owner, size, images: !!images, backups: kept?.backups.length ?? 0 }
  } finally { deleting.delete(a.dir) }
}

/** Its settings and the manifest last: half deleted, it is still in the list */
async function removeArchive(dir: string): Promise<void> {
  sizes.delete(dir)
  for (const e of await fs.promises.readdir(dir)) if (e !== 'manifest.json' && e !== 'config') await fs.promises.rm(path.join(dir, e), { recursive: true, force: true })
  await fs.promises.rm(path.join(dir, 'config'), { recursive: true, force: true })
  await fs.promises.rm(dir, { recursive: true, force: true })
  forgetArchivedOwners()
  // The owner's folder, when it was the last one in it
  const folder = path.dirname(dir)
  try { if (path.resolve(folder) !== path.resolve(archiveDir())) fs.rmdirSync(folder) } catch { /* not empty */ }
}
