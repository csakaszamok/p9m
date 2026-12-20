import { createInProcessExecutor } from './inProcess'
import type { Executor } from './ops'
import type { Busy, SystemCaller, SystemTask } from './types'

let current: Executor | null = null

/** The executor the web calls. */
export function executor(): Executor {
  return current ??= createInProcessExecutor()
}

/** Purgatorium itself as the caller, for one of its own tasks */
export const systemCaller = (task: SystemTask): SystemCaller => ({ sub: 'system', role: 'system', via: 'system', task })

/** Being started or created: nothing else may start it, and its containers may not be there yet */
export const comingUp = (busy: Busy | null | undefined): boolean => !!(busy?.starting || busy?.creating)

/** Tests: another one; null for the usual one again */
export function setExecutorForTests(e: Executor | null): void {
  current = e
}
