import { forgetContainerList } from '../containerList'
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
import type { Executor, Handler, OpName } from './ops'

/** A refusal of the executor itself: its HTTP status, and the rule it broke (never a value it was given). */
export class ExecutorError extends Error {
  constructor(public status: 400 | 403 | 404 | 409 | 501, public rule: string) {
    super(rule)
    this.name = 'ExecutorError'
  }
}

type Handlers = { [K in OpName]?: Handler<K> }

/** Operations that exist only between two processes: the web drains the executor's audit events (stage 1) */
export const BETWEEN_PROCESSES = ['audit.drain', 'audit.event'] as const satisfies readonly OpName[]

/** What each operation does: every one, but those between processes. Every handler imports what it needs when it is
 * called (await import). */
export const inProcessOps: { [K in Exclude<OpName, typeof BETWEEN_PROCESSES[number]>]: Handler<K> } = { ...hostOps, ...readOps, ...lifecycle, ...timers, ...settingsOps, ...keyOps, ...folderOps, ...fileOps, ...egressOps, ...backupOps }

/**
 * Not in readOps, and yet they change no container: the console asks most of them with every page and every refresh, and
 * would otherwise have Docker list everything again each time. One that is in neither forgets the list, so a new
 * operation is safe before anybody thinks of it here.
 */
const KEEPS_LIST: ReadonlySet<OpName> = new Set<OpName>([
  'host.info', 'host.webNetworks',
  'backup.config', 'backup.view', 'backup.brief', 'backup.overview', 'backup.page',
  'egress.dropped', 'egress.gatewayStarted', 'egress.ping',
  'claudeLogin.refresh', 'files.list', 'files.readText',
])

const notWired = (what: string) => new ExecutorError(501, `not wired: ${what}`)

/** The executor inside this process: an operation is a call of its handler. */
export function createInProcessExecutor(ops: Handlers = inProcessOps): Executor {
  return {
    async call(caller, op, args, opts) {
      const handler = ops[op]
      if (!handler) throw notWired(op)
      opts?.signal?.throwIfAborted()
      // What changes something: the shared container list is forgotten before (it may run on it) and after (it may
      // have changed what it says). A read keeps it, and so does what changes no container
      if (op in readOps || KEEPS_LIST.has(op)) return handler(caller, args)
      forgetContainerList()
      try { return await handler(caller, args) } finally { forgetContainerList() }
    },
    ...streams,
  }
}
