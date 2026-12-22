import { writeFileAtomic } from '../atomicWrite'
import { writeSandboxFileAtomic } from '../sandboxFs'
import { sandboxDir } from '../sandboxPaths'
import { WEB_READS } from '../webUser'
import { backupState, deletedFile, deletedSandboxes, STATE_FILE, type BackupState, type DeletedSandbox } from './state'

// A sandbox's backup.json and the list of deleted sandboxes whose backups are kept, written: the executor's alone (state.ts reads it)

function write(name: string, state: BackupState): void {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  writeSandboxFileAtomic(dir, STATE_FILE, JSON.stringify(state, null, 2), WEB_READS)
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
