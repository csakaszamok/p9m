import fs from 'fs'
import { executorFile } from '../dataPaths'
import { writeFileAtomic } from '../atomicWrite'
import { holdOf } from '../hold'
import { listSandboxDirs, sandboxesMounted } from '../sandboxPaths'
import type { BackupConfig } from './config'
import type { Restic, Snapshot } from './restic'
import { recordEvent } from '../audit/index'
import { SYSTEM } from '../audit/event'
import { sandboxOwner } from '../audit/owner'
import { addUnwanted, backupState, deletedSandboxes, dropUnwanted, withSizes, type BackupState, type DeletedSandbox } from './state'
import { forgetDeleted } from './stateWrite'
import { changeBackupState } from './stateWrite'

/**
 * What goes from the storage, and the weekly check of it. The scheduler runs it while nothing is backed up: forgetting
 * needs the repository for itself, and a storage that does not answer must keep no sandbox waiting.
 */

export interface Storage { config: Pick<BackupConfig, 'keep' | 'keepDeletedMs'>; restic: Restic }

/** signal: it takes too long. mayGoOn: asked before each command; not once a backup waits: the rest is done later. */
export interface Turn { signal: AbortSignal; mayGoOn: () => boolean }

const isPast = (now: Date) => (b: BackupState['backups'][number]) => b.safetyUntil !== undefined && Date.parse(b.safetyUntil) <= now.getTime()

/** Held for a restore, which may have failed: the backup it began with is all there is of what the sandbox held before. */
const keepsSafety = (name: string) => holdOf(name)?.reason === 'restore'

/** Whether something of this sandbox is to be forgotten. Never while another server may still make its backups. */
export function tidyDue(name: string, s: BackupState, now: Date): boolean {
  if (s.foreign) return false
  return !!s.unwanted?.length || (s.backups.length > 0 && s.backups[0].id !== s.tidied) || (!keepsSafety(name) && s.backups.some(isPast(now)))
}

/**
 * Forgets what is no longer kept. Never a backup only because backup.json does not list it: after a lost server or a
 * disk rolled back, the repository knows better.
 */
export async function tidy(name: string, now: Date, { config, restic }: Storage, { signal, mayGoOn }: Turn): Promise<void> {
  const before = backupState(name)
  if (!before || !tidyDue(name, before, now)) return
  const { backupId } = before
  const snapshots = (await restic.snapshots({ backupId, signal })).filter(s => s.host === backupId)
  signal.throwIfAborted() // an answer that comes late: a newer backup may have been made
  // The list first: it must not show a backup that is gone
  const { backups, unwanted = [] } = changeBackupState(name, backupId, s => {
    const kept = reallyKept(s, snapshots, config.keep, now, keepsSafety(name))
    return { ...kept, backups: withSizes(kept.backups, snapshots) }
  })
  // The audit log: the listed backups that go (not those the repository had lost already)
  const stay = new Set(backups.map(b => b.id))
  prunedEvent(name, sandboxOwner(name), before.backups.filter(b => !stay.has(b.id) && snapshots.some(x => x.id === b.id)).length)
  const made = Math.max(...snapshots.filter(s => isBackup(s) && !unwanted.includes(s.id)).map(s => Date.parse(s.time)))
  // A newer upload ahead is for the next backup
  const gone = snapshots.filter(s => unwanted.includes(s.id) || (s.tags.includes('p9m:ahead') && Date.parse(s.time) < made))
  // Before keepLast, which would count them
  if (gone.length) {
    if (!mayGoOn()) return
    await restic.forget(gone.map(s => s.id), signal)
  }
  if (unwanted.length) changeBackupState(name, backupId, s => dropUnwanted(s, unwanted))
  if (!mayGoOn()) return
  await restic.keepLast(backupId, config.keep, signal)
  changeBackupState(name, backupId, s => ({ ...s, tidied: backups[0]?.id }))
}

const isBackup = (s: Snapshot) => s.tags.includes('p9m:backup') || s.tags.includes('p9m:safety')

/**
 * The list without those that go: it keeps what keepLast will keep (the newest `keep` in the repository, whether listed
 * or not), and the safety ones until their day. Those past it are unwanted from then on.
 */
function reallyKept(s: BackupState, snapshots: Snapshot[], keep: number, now: Date, keepSafety: boolean): BackupState {
  const tagged = (tag: string) => snapshots.filter(x => x.tags.includes(tag) && !s.unwanted?.includes(x.id))
  const newest = tagged('p9m:backup').sort((a, b) => Date.parse(b.time) - Date.parse(a.time)).slice(0, keep)
  const stay = new Set([...newest, ...tagged('p9m:safety')].map(x => x.id))
  const past = keepSafety ? [] : s.backups.filter(isPast(now))
  return addUnwanted({ ...s, backups: s.backups.filter(b => stay.has(b.id) && !past.includes(b)) }, past.map(b => b.id))
}

/**
 * The deleted sandboxes past BACKUP_KEEP_DELETED, and those whose archive was deleted together with the backups. One whose id a sandbox has is not deleted: its record goes. Throws
 * while any backup.json cannot be read, since it could have that id.
 */
export function expired(now: Date, config: Pick<BackupConfig, 'keepDeletedMs'>): DeletedSandbox[] {
  const deleted = deletedSandboxes()
  // Without the sandboxes' folder every one would look deleted
  if (!deleted.length || !sandboxesMounted()) return []
  const live = new Set(listSandboxDirs().map(e => backupState(e.name)?.backupId))
  for (const d of deleted) if (live.has(d.backupId)) forgetDeleted(d.backupId)
  return deleted.filter(d => !live.has(d.backupId) && (d.forget || now.getTime() - Date.parse(d.deletedAt) >= config.keepDeletedMs))
}

/** Forgets every backup of a deleted sandbox, if it is past its time. */
export async function expire(backupId: string, now: Date, { config, restic }: Storage, { signal, mayGoOn }: Turn): Promise<void> {
  const isExpired = () => expired(now, config).find(d => d.backupId === backupId)
  const deleted = isExpired()
  if (!deleted) return
  const snapshots = (await restic.snapshots({ backupId, signal })).filter(s => s.host === backupId)
  signal.throwIfAborted()
  // Once more: the answer may have taken minutes
  if (!mayGoOn() || !isExpired()) return
  await restic.forget(snapshots.map(s => s.id), signal)
  forgetDeleted(backupId)
  prunedEvent(deleted.name, deleted.owner, snapshots.filter(isBackup).length)
}

/** backup.pruned, when a sandbox lost backups. Never awaited, never throws. */
function prunedEvent(name: string, owner: string | undefined, removed: number): void {
  if (removed <= 0) return
  try {
    void recordEvent({ action: 'backup.pruned', outcome: 'ok', channel: 'system', actor: SYSTEM, target: { kind: 'sandbox', name, ...(owner ? { owner } : {}) }, detail: { removed } })
  } catch { /* never mind */ }
}

// ---- The weekly upkeep (Restic.upkeep)

export interface UpkeepResult { at: string; result: 'ok' | 'failed'; message?: string }

const DAY = 24 * 3_600_000
const upkeepFile = () => process.env.BACKUP_UPKEEP_FILE ?? executorFile('backup-upkeep.json')

/** What the whole repository takes in the storage, and when that was measured */
export interface StorageSize { size: number; at: string }

/**
 * In the file: the last result, since when none went well (the last that did; before one, the first backup), and the
 * storage's size
 */
type UpkeepFile = Partial<UpkeepResult> & { since?: string; storage?: StorageSize }

const isTime = (v: unknown): v is string => typeof v === 'string' && !isNaN(Date.parse(v))

function readUpkeep(): UpkeepFile {
  try { return JSON.parse(fs.readFileSync(upkeepFile(), 'utf8')) as UpkeepFile | null ?? {} } catch { return {} }
}

/** Since when none went well; null: no backup yet. */
function upkeepSince({ since, at, result }: UpkeepFile): string | null {
  return isTime(since) ? since : result === 'ok' && isTime(at) ? at : null
}

const writeUpkeep = (file: UpkeepFile) => writeFileAtomic(upkeepFile(), JSON.stringify(file, null, 2))

/** How the last one went; null: none yet. */
export function lastUpkeep(): UpkeepResult | null {
  const { at, result, message } = readUpkeep()
  return isTime(at) && result ? { at, result, ...(message ? { message } : {}) } : null
}

export function noteUpkeep(result: UpkeepResult): void {
  const file = readUpkeep()
  writeUpkeep({ ...result, since: result.result === 'ok' ? result.at : upkeepSince(file) ?? undefined, storage: file.storage })
}

/** The last measured size of the storage; null: none yet. */
export function storageSize(): StorageSize | null {
  const { storage } = readUpkeep()
  return typeof storage?.size === 'number' && storage.size >= 0 && isTime(storage.at) ? { size: storage.size, at: storage.at } : null
}

/** Measures the storage and notes it (restic stats reads the whole index); one that fails keeps the last. */
export async function measureStorage(restic: Pick<Restic, 'size'>, signal: AbortSignal, now: () => Date): Promise<void> {
  const size = await restic.size(signal)
  writeUpkeep({ ...readUpkeep(), storage: { size, at: now().toISOString() } })
}

/** When the first backup was made, if that is not noted yet: the lists only have the newest. */
export function noteFirstBackup(at: string): void {
  const file = readUpkeep()
  if (upkeepSince(file) === null) writeUpkeep({ ...file, since: at })
}

/** Whether there ever was one, so there is a repository. */
export const hadBackups = (): boolean => upkeepSince(readUpkeep()) !== null

/** None went well for 14 days: it can wait for a quiet time no longer. */
export function upkeepOverdue(now: Date): boolean {
  const since = upkeepSince(readUpkeep())
  return since !== null && now.getTime() - Date.parse(since) > 14 * DAY
}

/** A week after the last one; a day after one that failed (the storage may only have been away). */
export function upkeepDue(now: Date): boolean {
  const last = lastUpkeep()
  return !last || now.getTime() - Date.parse(last.at) >= (last.result === 'ok' ? 7 * DAY : DAY)
}
