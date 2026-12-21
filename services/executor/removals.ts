import { randomUUID } from 'crypto'
import fs from 'fs'
import { writeFileDurable } from '../atomicWrite'
import { sandboxDir } from '../sandboxPaths'
import { executorFile } from './data'
import { announce } from './events'

/**
 * A removal in phases, kept on the disk before anything is taken down: `deleting` while it is under way, `gone` once its
 * containers and folder are. Its name is free again only when the web has forgotten it (removalDone), so a new
 * sandbox of that name never meets what the web knew of the old one. Under the same per-name lock as a create
 * (removeOnce, and the create's check of pendingRemoval).
 */
export interface Removal { deletionId: string; name: string; incarnation: string; phase: 'deleting' | 'gone'; at: string }

/** A create of a name whose removal the web has not finished with: try again in a moment */
export class CleaningUpError extends Error {
  code = 'CLEANING_UP' as const
  constructor(name: string) { super(`${name} is still being cleaned up: try again in a moment`); this.name = 'CleaningUpError' }
}

const file = () => executorFile('removals.json')
let entries: Removal[] | null = null

function save(): void { writeFileDurable(file(), `${JSON.stringify({ entries }, null, 2)}\n`) }

/** Read once; a removal cut short by a restart is settled first: gone, it is announced; still there, it did not happen */
function load(): Removal[] {
  if (entries) return entries
  let read: Removal[] = []
  try { read = (JSON.parse(fs.readFileSync(file(), 'utf8')) as { entries?: Removal[] }).entries ?? [] } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err // never overwrite a file that cannot be read
  }
  entries = []
  let changed = false
  for (const r of read) {
    if (r.phase === 'deleting') {
      changed = true
      if (sandboxDir(r.name) !== null) { console.log(`[removals] ${r.name}: its removal was cut short; it is still there`); continue }
      r.phase = 'gone'
      entries.push(r)
      announceRemoved(r)
    } else entries.push(r)
  }
  if (changed) save()
  return entries
}

const announceRemoved = (r: Removal) => announce({ kind: 'sandbox.removed', name: r.name, incarnation: r.incarnation, deletionId: r.deletionId })

/** The name's removal the web has not finished with */
export function pendingRemoval(name: string): Removal | null {
  return load().find(r => r.name === name) ?? null
}

/** Before anything of it is taken down */
export function beginRemoval(name: string, incarnation: string): string {
  const list = load()
  const known = list.find(r => r.name === name)
  if (known) return known.deletionId
  const r: Removal = { deletionId: randomUUID(), name, incarnation, phase: 'deleting', at: new Date().toISOString() }
  list.push(r)
  save()
  return r.deletionId
}

/** Its containers and folder are gone: the web is told */
export function removalGone(deletionId: string): void {
  const r = load().find(e => e.deletionId === deletionId)
  if (!r || r.phase === 'gone') return
  r.phase = 'gone'
  r.at = new Date().toISOString()
  save()
  announceRemoved(r)
}

/** The removal failed and it is still there: as if it had not begun */
export function removalFailed(deletionId: string): void {
  const list = load()
  const i = list.findIndex(e => e.deletionId === deletionId && e.phase === 'deleting')
  if (i < 0) return
  list.splice(i, 1)
  save()
}

/** The web has forgotten it: its name is free. false: not the name's current removal, or not gone yet (nothing changes) */
export function removalDone(deletionId: string): boolean {
  const list = load()
  const i = list.findIndex(e => e.deletionId === deletionId && e.phase === 'gone')
  if (i < 0) return false
  list.splice(i, 1)
  save()
  return true
}

/** For the snapshot: removed, and the web not done with them */
export function pendingGone(): Removal[] { return load().filter(r => r.phase === 'gone') }

/** Tests: read the file again (a restart) */
export function reloadRemovalsForTests(): void { entries = null }
