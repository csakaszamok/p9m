import { createInProcessExecutor } from './inProcess'
import { realSelectDeps, selectExecutor, type SelectDeps } from './select'
import type { Executor } from './ops'
import type { Busy, SystemCaller, SystemTask } from './types'

let current: Executor | null = null
let pending: Promise<Executor> | null = null

/** Calls made before initExecutor settled wait for it */
const waiting = (p: Promise<Executor>): Executor => ({
  call: async (...a) => (await p).call(...a),
  shell: async (...a) => (await p).shell(...a),
  innerShell: async (...a) => (await p).innerShell(...a),
  download: async (...a) => (await p).download(...a),
  upload: async (...a) => (await p).upload(...a),
  logs: async (...a) => (await p).logs(...a),
})

/** The executor the web calls. Without initExecutor (tests, scripts): the one in this process */
export function executor(): Executor {
  if (current) return current
  if (pending) return waiting(pending)
  return current = createInProcessExecutor()
}

/**
 * At the web's start, before anything calls the executor: its socket (the p9m-executor container). None: thrown, never
 * this process instead (select.ts).
 */
export async function initExecutor(deps: SelectDeps = realSelectDeps): Promise<void> {
  let settle!: (e: Executor) => void, fail!: (err: unknown) => void
  pending = new Promise<Executor>((res, rej) => { settle = res; fail = rej })
  pending.catch(() => {})
  try {
    const at = await selectExecutor(deps)
    // Loaded only here: the wire's schemas are not every importer's affair (tests mock what they read)
    const e = (await import('./client')).createSocketExecutor({ path: at })
    current = e
    settle(e)
  } catch (err) {
    fail(err)
    throw err
  } finally {
    pending = null
  }
}

/** Purgatorium itself as the caller, for one of its own tasks */
export const systemCaller = (task: SystemTask): SystemCaller => ({ sub: 'system', role: 'system', via: 'system', task })

/** Being started or created: nothing else may start it, and its containers may not be there yet */
export const comingUp = (busy: Busy | null | undefined): boolean => !!(busy?.starting || busy?.creating)

/** Tests: another one; null for the usual one again */
export function setExecutorForTests(e: Executor | null): void {
  current = e
}
