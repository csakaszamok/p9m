import fs from 'fs'
import path from 'path'
import { readSandboxFile, writeSandboxFileAtomic } from './sandboxFs'
import { sandboxDir } from './sandboxPaths'

/**
 * A held sandbox stays stopped while it is backed up or restored: nothing of Purgatorium's starts it. Kept in its
 * directory (hold.json, next to its compose file), so that it is still held after a restart of Purgatorium.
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
  /** No hold any more: it is over, and the sandbox is still to be started again (releaseHold) */
  resuming?: true
  /** Of a restore: the sandbox was made anew from its backup by scripts/restore-backups.mjs */
  remade?: true
}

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

/** For a migration at Purgatorium's start: whether to leave this sandbox for the next start, since it is held. */
export function skipHeld(migration: string, name: string, dir: string): boolean {
  const hold = holdIn(dir)
  if (hold) console.log(`[${migration}] ${name}: held for a ${hold.reason}, left for Purgatorium's next start`)
  return hold !== null
}

function write(name: string, hold: Hold): void {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  writeSandboxFileAtomic(dir, HOLD_FILE, JSON.stringify(hold, null, 2), 0o600)
}

/**
 * Holds a sandbox; HeldError if it is held already. Stopping it comes after: no new start can begin by then. One still
 * to be started again after an earlier hold is started after this one.
 */
export function holdSandbox(name: string, reason: Hold['reason'], wasRunning: boolean, more: Pick<Hold, 'remade'> = {}): Hold {
  const held = holdOf(name)
  if (held) throw new HeldError(name, held)
  const earlier = resumingOf(name)
  const hold = { reason, since: new Date().toISOString(), wasRunning: wasRunning || !!earlier?.wasRunning, wakeAfter: !!earlier?.wakeAfter, ...more }
  write(name, hold)
  return hold
}

/** Goes on with a held sandbox for this reason (a restore after the backup it begins with: safety; or a failed one again). */
export function changeHold(name: string, reason: Hold['reason'], safety?: string): void {
  const hold = holdOf(name)
  if (!hold) throw new Error(`${name} is not held`)
  const { failed: _, ...rest } = hold
  write(name, { ...rest, reason, ...(safety === undefined ? {} : { safety }) })
}

/** A visit to a held sandbox: it is woken afterwards. */
export function wakeAfterHold(name: string): void {
  const hold = holdOf(name)
  if (hold && !hold.wakeAfter) write(name, { ...hold, wakeAfter: true })
}

/** A held sandbox turned out to have run after all (a start was under way): as if it had been running when it was held. */
export function ranSinceHeld(name: string): void {
  const hold = holdOf(name)
  if (hold && !hold.wasRunning) write(name, { ...hold, wasRunning: true })
}

/** What a sandbox is held for failed: it stays held. */
export function failHold(name: string, message: string): void {
  const hold = holdOf(name)
  if (hold) write(name, { ...hold, failed: message })
}

/**
 * Ends a hold: what it was, null without one. resume: of a sandbox that is now started again; hold.json says so until
 * resumeDone, for the case that Purgatorium stops before that.
 */
export function releaseHold(name: string, resume = false): Hold | null {
  const dir = sandboxDir(name)
  const hold = dir ? holdIn(dir) : null
  if (!hold) return null
  if (resume) {
    try { write(name, { ...hold, resuming: true }); return hold } catch { /* a full disk: at least it can start */ }
  }
  fs.rmSync(path.join(dir!, HOLD_FILE))
  return hold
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

/** It was started again, or is not to be any more: it was stopped on purpose. since: only after that hold. */
export function resumeDone(name: string, since?: string): void {
  try {
    const hold = resumingOf(name)
    if (hold && (since === undefined || hold.since === since)) fs.rmSync(path.join(sandboxDir(name)!, HOLD_FILE))
  } catch (err) { console.error(`[hold] ${name}: cannot remove its ${HOLD_FILE}:`, err instanceof Error ? err.message : err) }
}
