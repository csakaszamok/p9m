import fs from 'fs'
import path from 'path'
import { HeldError, HOLD_FILE, holdIn, holdOf, resumingOf, type Hold } from './hold'
import { writeSandboxFileAtomic } from './sandboxFs'
import { announceHoldEnded } from './backup/quiet'
import { sandboxDir } from './sandboxPaths'
import { WEB_READS } from './webUser'

// A sandbox's hold.json, written: the executor's alone (hold.ts reads it)

function write(name: string, hold: Hold): void {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  writeSandboxFileAtomic(dir, HOLD_FILE, JSON.stringify(hold, null, 2), WEB_READS)
}

/**
 * Holds a sandbox; HeldError if it is held already. Stopping it comes after: no new start can begin by then. One still
 * to be started again after an earlier hold is started after this one.
 */
export function holdSandbox(name: string, reason: Hold['reason'], wasRunning: boolean, more: Pick<Hold, 'remade' | 'restoreJob'> = {}): Hold {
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
/** The web may probe it again (services/backup/quiet.ts) */
const ended = (name: string, since: string) => announceHoldEnded(name, since)

export function releaseHold(name: string, resume = false): Hold | null {
  const dir = sandboxDir(name)
  const hold = dir ? holdIn(dir) : null
  if (!hold) return null
  if (resume) {
    try { write(name, { ...hold, resuming: true }); ended(name, hold.since); return hold } catch { /* a full disk: at least it can start */ }
  }
  fs.rmSync(path.join(dir!, HOLD_FILE))
  ended(name, hold.since)
  return hold
}


/** It was started again, or is not to be any more: it was stopped on purpose. since: only after that hold. */
export function resumeDone(name: string, since?: string): void {
  try {
    const hold = resumingOf(name)
    if (hold && (since === undefined || hold.since === since)) fs.rmSync(path.join(sandboxDir(name)!, HOLD_FILE))
  } catch (err) { console.error(`[hold] ${name}: cannot remove its ${HOLD_FILE}:`, err instanceof Error ? err.message : err) }
}
