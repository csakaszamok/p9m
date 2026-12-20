import { createInProcessExecutor } from './inProcess'
import type { Executor } from './ops'

let current: Executor | null = null

/** The executor the web calls. */
export function executor(): Executor {
  return current ??= createInProcessExecutor()
}

/** Tests: another one; null for the usual one again */
export function setExecutorForTests(e: Executor | null): void {
  current = e
}
