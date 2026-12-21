import { backupOps } from './inProcess/backup'
import { egressOps } from './inProcess/egress'
import { fileOps, streams } from './inProcess/exec'
import { folderOps } from './inProcess/folder'
import { hostOps } from './inProcess/host'
import { keyOps } from './inProcess/keys'
import { lifecycle } from './inProcess/lifecycle'
import { readOps } from './inProcess/reads'
import { settingsOps } from './inProcess/settings'
import { timers } from './inProcess/timers'
import { ExecutorError } from './errors'
import type { Executor, Handler, OpName } from './ops'
import { eventOps } from './inProcess/events'

export { ExecutorError }

export type Handlers = { [K in OpName]?: Handler<K> }

/** Operations that exist only between two processes: the web drains the executor's audit events (stage 1) */
export const BETWEEN_PROCESSES = ['audit.drain', 'audit.event'] as const satisfies readonly OpName[]

/** What each operation does: every one, but those between processes. Every handler imports what it needs when it is
 * called (await import). */
export const inProcessOps: { [K in Exclude<OpName, typeof BETWEEN_PROCESSES[number]>]: Handler<K> } = { ...hostOps, ...readOps, ...lifecycle, ...timers, ...settingsOps, ...keyOps, ...folderOps, ...fileOps, ...egressOps, ...backupOps, ...eventOps }

const notWired = (what: string) => new ExecutorError(501, `not wired: ${what}`)

/** The executor inside this process: an operation is a call of its handler. */
export function createInProcessExecutor(ops: Handlers = inProcessOps): Executor {
  return {
    async call(caller, op, args, opts) {
      const handler = ops[op]
      if (!handler) throw notWired(op)
      opts?.signal?.throwIfAborted()
      return handler(caller, args, opts)
    },
    ...streams,
  }
}
