import fs from 'fs'
import crypto from 'node:crypto'
import { writeFileAtomic } from '../atomicWrite'
import { readSandboxFile, writeSandboxFileAtomic } from '../sandboxFs'
import { sandboxDir } from '../sandboxPaths'
import type { Schedule } from './schedule'

/** A backup that can be restored. stoppedMs: how long the sandbox was down for it; null: it was not running. */
export interface BackupEntry { id: string; at: string; stoppedMs: number | null; safetyUntil?: string }

/** A sandbox's backups: its settings, how the last one went, and the list, the newest first. */
export interface BackupState {
  /** Random, never from the name: a new sandbox with a deleted one's name must not get at its backups */
  backupId: string
  enabled: boolean
  enabledAt: string
  schedule: Schedule
  /** When the last upload ahead ended */
  aheadAt?: string
  /** The newest slot that was dealt with: backed up (or tried), missed, or nothing new */
  handledSlot?: string
  last?: { at: string; result: 'ok' | 'nothing_new' | 'missed' | 'failed'; message?: string }
  backups: BackupEntry[]
  /** In the repository, but no backups: still to be forgotten there */
  unwanted?: string[]
  /** The newest of the list when the old ones were last forgotten: with a newer one, that is to be done again */
  tidied?: string
  /** It was seen running since its last backup: in deep sleep nothing else says so */
  ranSinceBackup?: true
  lastRestore?: RestoreResult
  /**
   * Brought back from another server's backups (scripts/restore-backups.mjs) while that server may still make them: this
   * one makes and forgets none of this id's until the administrator confirms it is gone. enabled: how they were there
   */
  foreign?: { enabled: boolean }
}

/** Why a sandbox with BackupState.foreign gets no backups here; the page and the panel show it too. */
export const FOREIGN_TEXT = 'Its backups stay off until the administrator confirms, with restore-backups, that the old server it was brought back from is gone'

/**
 * How the last restore of one of the backups went. as: the new sandbox's name; without it, it was in place. A restore in
 * place that failed half way is also in the sandbox's hold (hold.ts). message: with ok, what still went wrong. backupAt:
 * the backup's time; none when it is not listed (any more).
 */
export interface RestoreResult { at: string; backupAt?: string; as?: string; result: 'ok' | 'failed'; message?: string }

/** Both in the sandbox's directory, next to its compose file */
export const STATE_FILE = 'backup.json'
export const MANIFEST_FILE = 'backup-manifest.json'

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const areEntries = (v: unknown) => Array.isArray(v) && v.every(b => isObject(b) && typeof b.id === 'string' && typeof b.at === 'string')

function isState(v: unknown): v is BackupState {
  return isObject(v) && typeof v.backupId === 'string' && v.backupId !== '' && isObject(v.schedule) && areEntries(v.backups) &&
    (v.unwanted === undefined || (Array.isArray(v.unwanted) && v.unwanted.every(id => typeof id === 'string')))
}

/** Null when backups were never turned on. A damaged one is an error: taken for none, its list would be lost. */
export function backupState(name: string): BackupState | null {
  const dir = sandboxDir(name)
  if (!dir) return null
  try {
    const state: unknown = JSON.parse(readSandboxFile(dir, STATE_FILE))
    if (!isState(state)) throw new Error('it is damaged')
    return state
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw new Error(`The backups of ${name} cannot be told (${STATE_FILE}): ${err instanceof Error ? err.message : err}`)
  }
}

function write(name: string, state: BackupState): void {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  writeSandboxFileAtomic(dir, STATE_FILE, JSON.stringify(state, null, 2), 0o600)
}

/** The first one, when backups are turned on. */
export function writeBackupState(name: string, state: BackupState): void {
  if (backupState(name)) throw new Error(`${name} has its backups set up already`)
  write(name, state)
}

export function updateBackupState(name: string, change: (s: BackupState) => BackupState): BackupState {
  const before = backupState(name)
  if (!before) throw new Error(`Backups were never turned on for ${name}`)
  const after = change(before)
  write(name, after)
  return after
}

/** The same, if it is still the sandbox with this id: another may have taken its name. */
export function changeBackupState(name: string, backupId: string, change: (s: BackupState) => BackupState): BackupState {
  return updateBackupState(name, s => {
    if (s.backupId !== backupId) throw new Error(`${name} is another sandbox now`)
    return change(s)
  })
}

export const addUnwanted = (s: BackupState, ids: string[]): BackupState => ids.length ? { ...s, unwanted: [...new Set([...s.unwanted ?? [], ...ids])] } : s
export function dropUnwanted(s: BackupState, ids: string[]): BackupState {
  const { unwanted = [], ...rest } = s
  const left = unwanted.filter(id => !ids.includes(id))
  return left.length ? { ...rest, unwanted: left } : rest
}

export function newBackupState(schedule: Schedule, now = new Date()): BackupState {
  return { backupId: crypto.randomUUID(), enabled: true, enabledAt: now.toISOString(), schedule, backups: [] }
}

/** A sandbox Purgatorium deleted and whose backups are still kept. */
export interface DeletedSandbox { backupId: string; name: string; owner: string; runtime: string; deletedAt: string; backups: BackupEntry[]; lastRestore?: RestoreResult }

const deletedFile = () => process.env.BACKUPS_DELETED_FILE ?? '/app/data/backups-deleted.json'

/** A damaged file is an error: taken for none, the next deletion would overwrite it. */
export function deletedSandboxes(): DeletedSandbox[] {
  try {
    const list: unknown = JSON.parse(fs.readFileSync(deletedFile(), 'utf8'))
    if (!Array.isArray(list) || !list.every(d => isObject(d) && typeof d.backupId === 'string' && areEntries(d.backups))) throw new Error('it is damaged')
    return list
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return []
    throw new Error(`data/backups-deleted.json cannot be read: ${err instanceof Error ? err.message : err}`)
  }
}

export function recordDeleted(d: DeletedSandbox): void {
  writeFileAtomic(deletedFile(), JSON.stringify([...deletedSandboxes().filter(x => x.backupId !== d.backupId), d], null, 2))
}

export function changeDeleted(backupId: string, change: (d: DeletedSandbox) => DeletedSandbox): void {
  writeFileAtomic(deletedFile(), JSON.stringify(deletedSandboxes().map(d => d.backupId === backupId ? change(d) : d), null, 2))
}

/** Its backups are gone. */
export function forgetDeleted(backupId: string): void {
  const all = deletedSandboxes(), left = all.filter(d => d.backupId !== backupId)
  if (left.length < all.length) writeFileAtomic(deletedFile(), JSON.stringify(left, null, 2))
}
