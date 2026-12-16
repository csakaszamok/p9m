import fs from 'fs'
import path from 'path'
import { readSandboxFile, writeSandboxFileAtomic } from './sandboxFs'
import { listSandboxDirs, sandboxDir } from './sandboxPaths'

/**
 * A locked sandbox stays asleep: once it sleeps, nothing starts it until it is unlocked. While it still runs, all works
 * as ever. Kept in its directory (lock.json, next to its compose file). Not a hold (hold.ts): that one is Purgatorium's
 * own, for the time of a backup, and may wake the sandbox afterwards.
 */
export interface Lock {
  /** Who locked it. An admin's name is not for the owner to see (lockView) */
  by: string
  /** admin: only an admin unlocks it */
  role: 'user' | 'admin'
  at: string
  /** It was seen asleep since (lockWatch.ts): from then on nothing starts its containers */
  asleep?: true
}

export const LOCK_FILE = 'lock.json'

export class LockedError extends Error {
  code = 'LOCKED' as const
  constructor(name: string, lock: Lock) {
    super(lock.role === 'admin' ? `${name} is locked by an admin: only an admin unlocks it in Purgatorium`
      : `${name} is locked: its owner or an admin unlocks it in Purgatorium`)
  }
}

/** The lock in this sandbox directory, or null. */
export function lockIn(dir: string): Lock | null {
  try { fs.lstatSync(path.join(dir, LOCK_FILE)) } catch { return null }
  try {
    const lock = JSON.parse(readSandboxFile(dir, LOCK_FILE)) as Lock
    if (typeof lock.by !== 'string' || typeof lock.at !== 'string' || (lock.role !== 'user' && lock.role !== 'admin')) throw new Error('not a lock')
    return lock
  } catch {
    // There, but not readable: a damaged file must not unlock what someone locked
    return { by: '', role: 'admin', at: '', asleep: true }
  }
}

export function lockOf(name: string): Lock | null {
  const dir = sandboxDir(name)
  return dir ? lockIn(dir) : null
}

function write(name: string, lock: Lock): void {
  const dir = sandboxDir(name)
  if (!dir) throw new Error(`Sandbox not found: ${name}`)
  writeSandboxFileAtomic(dir, LOCK_FILE, JSON.stringify(lock, null, 2), 0o600)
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

/** For whatever would start a sandbox's containers: LockedError when it is locked and was seen asleep. */
export function assertNotSealed(composePath: string): void {
  const dir = path.dirname(composePath)
  const lock = lockIn(dir)
  if (lock?.asleep) throw new LockedError(path.basename(dir), lock)
}

export function lockedNames(): string[] {
  return listSandboxDirs().filter(e => lockIn(e.dir)).map(e => e.name)
}

/** A lock as GET /sandboxes shows it. An admin's name is for admins only. */
export function lockView(name: string, p: { role: Lock['role'] }): { role: Lock['role']; at: string; by?: string } | undefined {
  const lock = lockOf(name)
  if (!lock) return undefined
  return { role: lock.role, at: lock.at, ...(lock.by && (lock.role === 'user' || p.role === 'admin') ? { by: lock.by } : {}) }
}

/** After a Sleep or a Deep sleep by hand. That is done, also when this cannot be written: the watch tries again. */
export function markAsleepNow(name: string): void {
  try { markAsleep(name) } catch (err) { console.error(`[lock] ${name}: could not mark it asleep yet: ${err instanceof Error ? err.message : err}`) }
}
