import { writeSandboxFileAtomic } from '../sandboxFs'
import { sandboxDir } from '../sandboxPaths'
import { backupState, STATE_FILE, type BackupState } from './state'

// A sandbox's backup.json, written: the executor's alone (state.ts reads it)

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
