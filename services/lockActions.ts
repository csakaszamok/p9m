import { LockedError, lockOf, removeLock, setLock, type Lock } from './lock'
import { lockWatch } from './lockWatch'

/** Locks it, and lets the watch look at it: one that sleeps stays asleep from now on. LockedError: over an admin's lock. */
export function lockSandbox(name: string, by: string, role: Lock['role']): void {
  setLock(name, by, role)
  void lockWatch.look(name) // its containers go in the background
}

/** Unlocks it, and starts nothing. LockedError when it is an admin's lock and the caller is none. */
export async function unlockSandbox(name: string, role: Lock['role']): Promise<void> {
  const mayUnlock = () => { const lock = lockOf(name); if (lock?.role === 'admin' && role !== 'admin') throw new LockedError(name, lock) }
  mayUnlock()
  // Its containers may be on their way out: a start must not meet that
  await lockWatch.settled(name)
  mayUnlock() // an admin's since
  removeLock(name)
  // What the start of Purgatorium left for later because it was locked (its egress gateway): now, in the background
  void import('./egress/migration').then(m => m.migrateEgressOf(name))
    .catch(err => console.error(`[egress] ${name}: ${err instanceof Error ? err.message : err}`))
}
