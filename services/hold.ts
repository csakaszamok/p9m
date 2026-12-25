import fs from 'fs'
import path from 'path'
import { readSandboxFile } from './sandboxFs'
import { sandboxDir } from './sandboxPaths'

/**
 * A held sandbox stays stopped while it is backed up or restored: nothing of Purgatorium's starts it. Kept in its
 * directory (hold.json, next to its compose file), so that it is still held after a restart of Purgatorium. Reading
 * only: the executor writes it (holdWrite.ts).
 */
export interface Hold {
  reason: 'backup' | 'restore'
  since: string
  /** It was running when it was held: its place is kept (quota.ts), and it is started again afterwards */
  wasRunning: boolean
  /** Someone visited it meanwhile: woken afterwards */
  wakeAfter: boolean
  /** Why what it is held for did not finish; it stays held */
  failed?: string
  /** Of a restore: the backup of what the sandbox held before it. Without one nothing in it is emptied. NOTHING_HELD: it
   * held nothing to keep (a sandbox brought back on a new server whose restore failed: scripts/restore-backups.mjs) */
  safety?: string
  /** Of a restore as new: the job (services/backup/restoreJobs.ts) the web made it for; held from its first moment */
  restoreJob?: string
  /** No hold any more: it is over, and the sandbox is still to be started again (releaseHold) */
  resuming?: true
  /** Of a restore: the sandbox was made anew from its backup by scripts/restore-backups.mjs */
  remade?: true
}

/** services/helperCommands.ts has this name too, in what a backup leaves out */
export const HOLD_FILE = 'hold.json'
export const NOTHING_HELD = 'nothing'

export class HeldError extends Error {
  code = 'HELD' as const
  constructor(name: string, hold: Hold) {
    const what = `${name} is being ${hold.reason === 'backup' ? 'backed up' : 'restored'}`
    super(hold.failed ? `${what}, which did not finish: try that again first` : `${what}: try again when that is done`)
  }
}

function read(dir: string): Hold | null {
  try {
    const hold = JSON.parse(readSandboxFile(dir, HOLD_FILE)) as Hold
    if (hold.reason !== 'backup' && hold.reason !== 'restore') throw new Error('not a hold')
    return hold
  } catch {
    try { if (!fs.lstatSync(path.join(dir, HOLD_FILE)).isFile()) return null } catch { return null }
    // There, but not readable: held all the same, or a sandbox half restored would start
    return { reason: 'restore', since: '', wasRunning: false, wakeAfter: false, failed: `its ${HOLD_FILE} cannot be read` }
  }
}

/** The hold in this sandbox directory, or null. */
export function holdIn(dir: string): Hold | null {
  const hold = read(dir)
  return hold?.resuming ? null : hold
}

export function holdOf(name: string): Hold | null {
  const dir = sandboxDir(name)
  return dir ? holdIn(dir) : null
}

/** For whatever would start a sandbox's containers: HeldError when it is held. */
export function assertNotHeld(composePath: string): void {
  const dir = path.dirname(composePath)
  const hold = holdIn(dir)
  if (hold) throw new HeldError(path.basename(dir), hold)
}

/** Those a migration at the start left since they were held, or did not finish: looked at once more at its end (migrationRound.ts) */
const left = new Set<string>()
export const lookAgain = (name: string): void => { left.add(name) }
export function takeLeft(): Set<string> {
  const names = new Set(left)
  left.clear()
  return names
}

/** For a migration at Purgatorium's start: whether to leave this sandbox for later, since it is held. */
export function skipHeld(migration: string, name: string, dir: string): boolean {
  const hold = holdIn(dir)
  if (hold) { left.add(name); console.log(`[${migration}] ${name}: held for a ${hold.reason}, left for later`) }
  return hold !== null
}

/** The same for a hold that came while it was at work: true when that is why its start or create did not go through */
export function heldMeanwhile(migration: string, name: string, err: unknown): boolean {
  if (!(err instanceof HeldError)) return false
  left.add(name)
  console.log(`[${migration}] ${name}: held meanwhile (${err.message}), left for later`)
  return true
}

/** The hold that was released and after which the sandbox is still to be started again, or null. */
export function resumingIn(dir: string): Hold | null {
  const hold = read(dir)
  return hold?.resuming ? hold : null
}

export function resumingOf(name: string): Hold | null {
  const dir = sandboxDir(name)
  return dir ? resumingIn(dir) : null
}
