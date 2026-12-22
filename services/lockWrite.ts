import fs from 'fs'
import path from 'path'
import { LOCK_FILE, LockedError, lockOf, type Lock } from './lock'
import { writeSandboxFileAtomic } from './sandboxFs'
import { sandboxDir } from './sandboxPaths'
import { WEB_READS } from './webUser'

// A sandbox's lock.json, written: the executor's alone (lock.ts reads it)

function write(name: string, lock: Lock): void {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  writeSandboxFileAtomic(dir, LOCK_FILE, JSON.stringify(lock, null, 2), WEB_READS)
}

/** Locks a sandbox. Locked already: an admin's lock takes the place of the owner's, never the other way (LockedError). */
export function setLock(name: string, by: string, role: Lock['role']): Lock {
  const was = lockOf(name)
  if (was?.role === 'admin' && role !== 'admin') throw new LockedError(name, was)
  if (was && was.role === role && was.by) return was
  const lock: Lock = { by, role, at: new Date().toISOString(), ...(was?.asleep ? { asleep: true as const } : {}) }
  write(name, lock)
  return lock
}

/** A locked sandbox was seen asleep: nothing starts it from now on. */
export function markAsleep(name: string): void {
  const lock = lockOf(name)
  if (lock && !lock.asleep) write(name, { ...lock, asleep: true })
}

export function removeLock(name: string): void {
  const dir = sandboxDir(name)
  if (dir) fs.rmSync(path.join(dir, LOCK_FILE), { force: true })
}

/** After a Sleep or a Deep sleep by hand. That is done, also when this cannot be written: the watch tries again. */
export function markAsleepNow(name: string): void {
  try { markAsleep(name) } catch (err) { console.error(`[lock] ${name}: could not mark it asleep yet: ${err instanceof Error ? err.message : err}`) }
}
