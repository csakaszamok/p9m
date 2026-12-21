import { startAudit } from '../audit/index'
import { backupWarnings } from '../backup/config'
import { persistedRangesStore, useRangesStore } from '../egress/ranges'
import { filesMaxUpload } from '../sandboxFiles'
import { recordCall, startExecutorAudit } from './audit'
import { startExecutorBackground } from './background'
import { checked } from './checks'
import { executorFile } from './data'
import { createInProcessExecutor, inProcessOps } from './inProcess'
import type { Handlers } from './inProcess'
import type { Handler } from './ops'
import { startExecutorServer } from './server'

/**
 * The executor as a process of its own (the p9m-executor container): Docker, compose and the sandbox folders, behind
 * a Unix socket only the web reaches. It has no network: nothing here opens a TCP connection.
 */

export { EXECUTOR_SOCKET as socketPath } from './select'
import { EXECUTOR_SOCKET as socketPath } from './select'

export interface Running { close(): Promise<void>; egressReady: Promise<void> }

/**
 * Starts it: its audit log, the socket, then its background work (after the web's egress.ready). Its files were copied
 * from data/ before, by the one-shot p9m-executor-data (moveData.ts): it never mounts data/ itself.
 */
export async function startExecutor(o: { path?: string; background?: boolean } = {}): Promise<Running> {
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
  // The backup settings are its own now (the web, with this docker-compose.yml, no longer has them to warn about)
  for (const w of backupWarnings(process.env)) console.warn(w)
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

