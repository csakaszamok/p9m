import { startAudit } from '../audit/index'
import { persistedRangesStore, useRangesStore } from '../egress/ranges'
import { filesMaxUpload } from '../sandboxFiles'
import { recordCall, startExecutorAudit } from './audit'
import { startExecutorBackground } from './background'
import { checked } from './checks'
import { executorFile, moveExecutorData } from './data'
import { createInProcessExecutor, inProcessOps } from './inProcess'
import type { Handlers } from './inProcess'
import type { Handler } from './ops'
import { startExecutorServer } from './server'

/**
 * The executor as a process of its own (the p9m-executor container): Docker, compose and the sandbox folders, behind
 * a Unix socket only the web reaches. It has no network: nothing here opens a TCP connection.
 */

export const DEFAULT_SOCKET = '/run/p9m-executor/executor.sock'
export const socketPath = (env: NodeJS.ProcessEnv = process.env): string => env.EXECUTOR_SOCKET ?? DEFAULT_SOCKET

export interface Running { close(): Promise<void>; egressReady: Promise<void> }

/** Starts it: its files, its audit log, the socket, then its background work (after the web's first egress.ready) */
export async function startExecutor(o: { path?: string; background?: boolean } = {}): Promise<Running> {
  moveExecutorData()
  // Its own log, apart from the web's
  process.env.AUDIT_DIR ??= executorFile('audit')
  startAudit()
  useRangesStore(persistedRangesStore(executorFile('egress-ranges.json')))
  const audit = startExecutorAudit({ dir: executorFile('audit-journal') })

  let ready!: () => void
  const egressReady = new Promise<void>(r => { ready = r })
  const ops: Handlers = {
    ...inProcessOps,
    ...audit.ops,
    'egress.ready': async (caller: Parameters<Handler<'egress.ready'>>[0], args: Parameters<Handler<'egress.ready'>>[1]) => {
      try { return await inProcessOps['egress.ready']!(caller, args) } finally { ready() }
    },
  }
  const at = o.path ?? socketPath()
  const server = await startExecutorServer({ path: at, exec: checked(createInProcessExecutor(ops)), onCall: recordCall, maxUpload: filesMaxUpload() })
  console.log(`[executor] listening on ${at}`)
  if (o.background !== false) startExecutorBackground({ egressReady })
  return { egressReady, close: async () => { await server.close(); await audit.stop() } }
}

/** As PID 1: SIGTERM and SIGINT close the socket and exit 0 */
export function runAsProcess(): void {
  void startExecutor().then(running => {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { void running.close().finally(() => process.exit(0)) })
  }, err => {
    console.error('[executor] failed to start:', err instanceof Error ? err.message : err)
    process.exit(1)
  })
}

