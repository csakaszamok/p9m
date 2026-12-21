import { createInProcessExecutor } from './inProcess'
import { realSelectDeps, selectExecutor, type SelectDeps, type Selected } from './select'
import type { Executor } from './ops'
import type { Busy, SystemCaller, SystemTask } from './types'

let current: Executor | null = null
let pending: Promise<Executor> | null = null
let warnings: string[] = []

/** Calls made before initExecutor settled wait for it */
const waiting = (p: Promise<Executor>): Executor => ({
  call: async (...a) => (await p).call(...a),
  shell: async (...a) => (await p).shell(...a),
  download: async (...a) => (await p).download(...a),
  upload: async (...a) => (await p).upload(...a),
})

/** The executor the web calls. Without initExecutor (tests, scripts): the one in this process */
export function executor(): Executor {
  if (current) return current
  if (pending) return waiting(pending)
  return current = createInProcessExecutor()
}

/**
 * At the web's start, before anything calls the executor: its socket (the p9m-executor container), or with an old
 * docker-compose.yml this process, with OLD_COMPOSE_WARNING (logged now and every hour, and in GET /me for the admin).
 */
export async function initExecutor(deps: SelectDeps = realSelectDeps): Promise<Selected['kind']> {
  let settle!: (e: Executor) => void, fail!: (err: unknown) => void
  pending = new Promise<Executor>((res, rej) => { settle = res; fail = rej })
  pending.catch(() => {})
  try {
    const picked = await selectExecutor(deps)
    // Loaded only here: the wire's schemas are not every importer's affair (tests mock what they read)
    const e = picked.kind === 'socket' ? (await import('./client')).createSocketExecutor({ path: picked.path }) : createInProcessExecutor()
    warnings = picked.kind === 'in-process' ? [picked.warning] : []
    current = e
    settle(e)
    return picked.kind
  } catch (err) {
    fail(err)
    throw err
  } finally {
    pending = null
  }
}

/** What the admin is told on every page: an old docker-compose.yml */
export const serverWarnings = (): string[] => [...warnings]

/** Purgatorium itself as the caller, for one of its own tasks */
export const systemCaller = (task: SystemTask): SystemCaller => ({ sub: 'system', role: 'system', via: 'system', task })

/** Being started or created: nothing else may start it, and its containers may not be there yet */
export const comingUp = (busy: Busy | null | undefined): boolean => !!(busy?.starting || busy?.creating)

/** Tests: another one; null for the usual one again */
export function setExecutorForTests(e: Executor | null, warn: string[] = []): void {
  current = e
  warnings = warn
}
