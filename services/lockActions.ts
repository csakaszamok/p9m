import { executor } from './executor'
import { LockedError, lockOf } from './lock'
import { lockWatch } from './lockWatch'
import type { Principal } from './principal'

/** Locks it, and lets the watch look at it: one that sleeps stays asleep from now on. LockedError: over an admin's lock. */
export async function lockSandbox(caller: Principal, name: string): Promise<void> {
  await executor().call(caller, 'sandbox.lock', { name, by: caller.sub, role: caller.role })
  void lockWatch.look(name) // its containers go in the background
}

/** Unlocks it, and starts nothing. LockedError when it is an admin's lock and the caller is none. */
export async function unlockSandbox(caller: Principal, name: string): Promise<void> {
  const lock = lockOf(name)
  if (lock?.role === 'admin' && caller.role !== 'admin') throw new LockedError(name, lock)
  // Its containers may be on their way out: a start must not meet that
  await lockWatch.settled(name)
  await executor().call(caller, 'sandbox.unlock', { name, role: caller.role }) // it looks again: an admin's since
  await lockWatch.settled(name) // a round that began while it was being unlocked
}
