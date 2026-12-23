import net from 'node:net'
import { forgetContainerList } from '../containerList'
import { backupOps } from './inProcess/backup'
import { egressOps } from './inProcess/egress'
import { fileOps, streams } from './inProcess/exec'
import { folderOps } from './inProcess/folder'
import { hostOps } from './inProcess/host'
import { innerOps } from './inProcess/inner'
import { keyOps } from './inProcess/keys'
import { lifecycle } from './inProcess/lifecycle'
import { readOps } from './inProcess/reads'
import { settingsOps } from './inProcess/settings'
import { timers } from './inProcess/timers'
import { ExecutorError } from './errors'
import { CONNECT_MS, InnerError, type Dial } from '../inner/carry'
import type { Executor, Handler, OpName } from './ops'
import { eventOps } from './inProcess/events'
import { registryOps } from './inProcess/registry'

export { ExecutorError }

export type Handlers = { [K in OpName]?: Handler<K> }

/** Operations that exist only between two processes: the web drains the executor's audit events (stage 1) */
export const BETWEEN_PROCESSES = ['audit.drain', 'audit.event'] as const satisfies readonly OpName[]

/** What each operation does: every one, but those between processes. Every handler imports what it needs when it is
 * called (await import). */
export const inProcessOps: { [K in Exclude<OpName, typeof BETWEEN_PROCESSES[number]>]: Handler<K> } = { ...hostOps, ...readOps, ...lifecycle, ...timers, ...settingsOps, ...keyOps, ...folderOps, ...fileOps, ...innerOps, ...egressOps, ...backupOps, ...eventOps, ...registryOps }

/**
 * Not in readOps, and yet they change no container: the console asks most of them with every page and every refresh, the
 * web drains the executor's events all the time (every 5 s, and one always waiting), and Docker would otherwise list
 * everything again each time. One that is in neither forgets the list, so a new
 * operation is safe before anybody thinks of it here.
 */
const KEEPS_LIST: ReadonlySet<OpName> = new Set<OpName>([
  'host.info', 'host.webNetworks',
  'backup.config', 'backup.view', 'backup.brief', 'backup.overview', 'backup.page',
  'egress.dropped', 'egress.gatewayStarted', 'egress.ping',
  'inner.apps', 'inner.containers', 'inner.volumes', 'inner.keys', 'claudeLogin.refresh', 'files.list', 'files.readText', 'sandbox.generatedKey',
  'audit.drain', 'events.drain', 'sandbox.removalPending', 'registry.token', 'names.removed',
])

const notWired = (what: string) => new ExecutorError(501, `not wired: ${what}`)

/** Straight to the sandbox's Docker, for the tests: neither the executor nor the reader has a network, the connections are carried (inner/carry.ts) */
export const directDial: Dial = (name, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason as Error)
  const s = net.connect({ host: name, port: 2376 })
  const settled = () => { clearTimeout(timer); signal?.removeEventListener('abort', aborted) }
  const failed = (err: Error) => { settled(); s.destroy(); reject(err) }
  const aborted = () => failed(signal!.reason as Error)
  const timer = setTimeout(() => failed(new InnerError('timeout', name)), CONNECT_MS)
  signal?.addEventListener('abort', aborted, { once: true })
  s.on('error', cause => failed(Object.assign(new InnerError('refused', name), { cause })))
  s.once('connect', () => { settled(); resolve(s) })
})

/** The executor inside this process (p9m-executor's own, and the tests'): an operation is a call of its handler. */
export function createInProcessExecutor(ops: Handlers = inProcessOps): Executor {
  return {
    async call(caller, op, args, opts) {
      const handler = ops[op]
      if (!handler) throw notWired(op)
      opts?.signal?.throwIfAborted()
      // What changes something: the shared container list is forgotten before (it may run on it) and after (it may
      // have changed what it says). A read keeps it, and so does what changes no container
      if (op in readOps || KEEPS_LIST.has(op)) return handler(caller, args, opts)
      forgetContainerList()
      try { return await handler(caller, args, opts) } finally { forgetContainerList() }
    },
    ...streams,
  }
}
