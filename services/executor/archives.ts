import fs from 'fs'
import path from 'path'
import { recordEvent } from '../audit/index'
import { SYSTEM } from '../audit/event'
import { backupConfig } from '../backup/config'
import { keptSandboxes, type DeletedSandbox } from '../backup/state'
import { restoringFrom } from '../backup/restoreJobs'
import { changeDeleted } from '../backup/stateWrite'
import { isAdmin } from '../canAccess'
import { rawNameOf } from '../naming'
import type { Principal } from '../principal'
import { isRemoving } from '../removing'
import { archiveDir, sandboxDir, sandboxesDir, unsureOwner } from '../sandboxPaths'
import { archives, forgetArchivedOwners, type Archive } from './archived'
import { deletedOn, look } from './archiveKeep'
import { ExecutorError } from './errors'
import { imagesGo } from './imagesKeep'
import { clearName, imagesLeft, removedAt } from './nameOwners'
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

/** The backups kept from the same delete, as that wrote it down; of an older delete none are told, never guessed by the time */
const backupsOf = (a: Archive, kept: DeletedSandbox[]): DeletedSandbox | null => kept.find(d => d.archive === a.id && d.name === a.name && d.owner === a.owner) ?? null

/** One of two that one delete made, as the first try did not remove everything: each may have what the other lacks */
function inParts(a: Archive, all: Archive[]): boolean {
  if (a.unfinished) return true
  const before = all.filter(x => x.name === a.name && x.owner === a.owner && x.at < a.at).sort((x, y) => x.at < y.at ? 1 : -1)[0]
  return before?.unfinished ?? false
}

/** Its time for ARCHIVE_KEEP: one of a delete that took more than one try is kept as long as the last of them, which lacks what is in it */
function keptFrom(a: Archive, all: Archive[]): string {
  const later = all.filter(x => x.name === a.name && x.owner === a.owner && x.at > a.at).sort((x, y) => x.at < y.at ? -1 : 1)
  let last = a
  for (const next of later) { if (!last.unfinished) break; last = next }
  return last.at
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

/** What each archive takes, for its owner's sum. One being deleted, or not to be read, is left out */
export async function archiveSizes(): Promise<Array<{ owner: string; size: number }>> {
  const out: Array<{ owner: string; size: number }> = []
  for (const a of archives()) {
    try { out.push({ owner: a.owner, size: await sizeOf(a.dir) }) } catch { /* the Archived page shows it without a size */ }
  }
  return out
}

/** Those the caller may see, the newest first */
export async function listArchives(p: Principal): Promise<ArchivedSandbox[]> {
  const all = archives(), mine = all.filter(a => mayReach(p, a))
  if (!mine.length) return []
  const kept = keptBackups(), goes = deletedOn(), gone = imagesGo()
  const out: ArchivedSandbox[] = []
  for (const a of mine) {
    let size: number | null = null
    try { size = await sizeOf(a.dir) } catch { /* being deleted, or not to be read */ }
    const raw = rawNameOf(a.name), images = raw !== null && imagesLeft(raw, a.owner), until = images ? gone(raw, removedAt(raw)) : null
    out.push({
      id: a.id, name: a.name, owner: a.owner, archived_at: a.at, size,
      ...(a.title ? { title: a.title } : {}), ...(a.template ? { template: a.template } : {}), ...(a.runtime ? { runtime: a.runtime } : {}), ...(a.leftover ? { leftover: true as const } : {}), ...(inParts(a, all) ? { parts: true as const } : {}),
      images, ...(until ? { images_until: until } : {}), backups: backupsOf(a, kept)?.backups.length ?? 0, ...(goes ? { deletes_at: new Date(goes(keptFrom(a, all))).toISOString() } : {}),
    })
  }
  return out.sort((a, b) => a.archived_at < b.archived_at ? 1 : -1)
}

const deleting = new Set<string>()

/** Why it cannot be deleted for good just now; null: it can */
function inTheWay(a: Archive): string | null {
  if (isRemoving(a.name) || pendingRemoval(a.name)) return 'this sandbox is still being removed: try again in a moment'
  // The sandbox may have lost some of its data to this archive: it is then the only copy
  if (a.unfinished && sandboxDir(a.name) !== null) return 'some data of the sandbox of this name may be only in this archive: delete that sandbox first'
  if (wasArchived(a.name)) return 'not all of this sandbox could be removed: delete the sandbox again first'
  return null
}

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
  const why = inTheWay(a)
  if (why) throw refused(why)
  const kept = backups ? backupsOf(a, keptBackups()) : null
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

/** Those older than ARCHIVE_KEEP go for good, one after another; their images and backups stay. What cannot go is tried at the next look. */
export async function deleteOldArchives(now = Date.now()): Promise<void> {
  const goes = deletedOn(now)
  look(now)
  if (!goes) return
  // Not to be read, it would look as if no sandbox were there: throws, and nothing goes
  fs.readdirSync(sandboxesDir())
  const all = archives()
  for (const a of all) {
    if (!(goes(keptFrom(a, all)) <= now) || deleting.has(a.dir) || !fs.existsSync(a.dir) || inTheWay(a)) continue
    deleting.add(a.dir)
    let outcome: 'ok' | 'failed' = 'ok'
    const size = await sizeOf(a.dir).catch(() => null)
    try {
      await removeArchive(a.dir)
      console.log(`[archive] ${a.id} of ${a.owner} is deleted for good: older than ARCHIVE_KEEP`)
    } catch (err) {
      outcome = 'failed'
      console.error(`[archive] ${a.id} could not be deleted:`, err instanceof Error ? err.message : err)
    } finally { deleting.delete(a.dir) }
    void recordEvent({ action: 'archive.delete', outcome, channel: 'system', actor: SYSTEM, target: { kind: 'sandbox', name: a.name, owner: a.owner }, detail: { ...(size === null ? {} : { size }), archived_at: a.at } })
  }
}

/** Once an hour, the first time an hour after the start */
export function startArchiveKeep(): void {
  let busy = false
  setInterval(() => {
    if (busy) return
    busy = true
    void deleteOldArchives().catch(err => console.error('[archive] old archives were not looked for:', err instanceof Error ? err.message : err)).finally(() => { busy = false })
  }, 3600_000).unref()
  // From now on, so that the dates on the Archived page hold
  try { look() } catch (err) { console.error('[archive] data/executor/archive-keep.json could not be written:', err instanceof Error ? err.message : err) }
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
