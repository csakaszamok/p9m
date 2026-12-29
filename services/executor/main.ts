import { startAudit } from '../audit/index'
import { backupWarnings } from '../backup/config'
import { persistedRangesStore, useRangesStore } from '../egress/ranges'
import { filesMaxUpload } from '../sandboxFiles'
import { sandboxesDir } from '../sandboxPaths'
import { recordNewInstall } from '../versionStep'
import { letWebReadAll } from '../webUser'
import { recordCall, recordTokens, startExecutorAudit } from './audit'
import { startExecutorBackground } from './background'
import { checked } from './checks'
import { executorFile } from './data'
import { EngineTooOld, requireEngine } from './engine'
import { createInProcessExecutor, inProcessOps } from './inProcess'
import type { Handlers } from './inProcess'
import type { Handler } from './ops'
import { startNameOwners } from './nameOwners'
import { userDisk } from './ownerStorage'
import { proofCheck, useProofs, type ProofCheck } from './proof'
import { startRegistryKey } from './registryKey'
import { registryLimit } from './registryUse'
import { realRefuseDeps, REFUSED_HOLD_MS } from './select'
import { startExecutorServer } from './server'
import { dropShortKeys, rewriteDollarOwners } from './sshKeys'

/**
 * The executor as a process of its own (the p9m-executor container): Docker, compose and the sandbox folders, behind
 * a Unix socket only the web reaches. It has no network: nothing here opens a TCP connection.
 */

export { EXECUTOR_SOCKET as socketPath } from './select'
import { EXECUTOR_SOCKET as socketPath } from './select'

/** How long the executor waits for the web's word about the firewall before its log says so */
export const READY_WARN_MS = 120_000

export interface Running { close(): Promise<void>; egressReady: Promise<void> }

/**
 * Starts it: its audit log, the socket, then its background work (after the web's egress.ready). Its files were copied
 * from data/ before, by the one-shot p9m-executor-data (moveData.ts): it never mounts data/ itself.
 */
export async function startExecutor(o: { path?: string; background?: boolean; proofs?: ProofCheck; engine?: () => Promise<void> } = {}): Promise<Running> {
  // Without it nobody's proof could be checked, and there is no way to do without (run.ts has said so before this)
  if (!o.proofs && !process.env.P9M_LOGIN_KEY) throw new Error('P9M_LOGIN_KEY is not set: it names the login service\'s public key')
  // Nor a sandbox's Docker asked. That the reader does not answer is no reason: it may be on its way
  if (!process.env.P9M_INNER_SOCKET) throw new Error('P9M_INNER_SOCKET is not set: it names the socket of p9m-inner, which reads the sandboxes\' Docker')
  const proofs = o.proofs ?? proofCheck({ keyFile: process.env.P9M_LOGIN_KEY! })
  // Before it writes anything or listens: compose then does not start the web, which waits for the socket
  await (o.engine ?? requireEngine)()
  try { recordNewInstall() } catch (err) { console.warn(`[executor] WARNING: data/executor/version.json could not be written: ${err instanceof Error ? err.message : err}`) }
  useProofs(proofs)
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
    'registry.token': recordTokens(inProcessOps['registry.token']),
    // Ready once the web's answer was taken: a failure is the web's to send again (drain.ts, egress/server.ts)
    'egress.ready': async (caller: Parameters<Handler<'egress.ready'>>[0], args: Parameters<Handler<'egress.ready'>>[1]) => {
      const out = await inProcessOps['egress.ready']!(caller, args)
      ready()
      return out
    },
  }
  // Before the web can ask or read anything: a lock or a hold it cannot read counts as one
  letWebReadAll(sandboxesDir())
  rewriteDollarOwners()
  dropShortKeys()
  // After the owners in the compose files are as they are meant: whose each name is, the removed sandboxes' too
  startNameOwners()
  // Before it listens: the registry waits for that, and reads the certificate as it starts. Without it (a full disk)
  // only the registry stands still, no sandbox
  try { startRegistryKey() } catch (err) { console.error(`[executor] no key pair for the registry's tokens, nobody can sign in to it: ${err instanceof Error ? err.message : err}. Then docker compose restart p9m-executor registry`) }
  const at = o.path ?? socketPath()
  const server = await startExecutorServer({ path: at, exec: checked(createInProcessExecutor(ops)), proofs, onCall: recordCall, maxUpload: filesMaxUpload() })
  console.log(`[executor] listening on ${at}`)
  // The backup settings are its own now (the web, with this docker-compose.yml, no longer has them to warn about)
  for (const w of backupWarnings(process.env)) console.warn(w)
  for (const w of registryLimit().warnings) console.warn(`[registry] ${w}`)
  for (const w of userDisk().warnings) console.warn(`[storage] ${w}`)
  // Readiness is said in its log, and late readiness too: the socket answers before (the web needs it to say it)
  const late = setTimeout(() => console.warn(`[executor] WARNING: no word from the web about the firewall ${READY_WARN_MS / 1000} s after the start: migrations and backups wait (is p9m running?)`), READY_WARN_MS)
  late.unref()
  void egressReady.then(() => { clearTimeout(late); console.log('[executor] ready: the firewall\'s status taken; migrations and backups go on') })
  if (o.background !== false) startExecutorBackground({ egressReady })
  return { egressReady, close: async () => { await server.close(); await audit.stop() } }
}

/** As PID 1: SIGTERM and SIGINT close the socket and exit 0 */
export function runAsProcess(): void {
  let running: Running | undefined
  // From the first moment: it may be waiting for Docker
  for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { void Promise.resolve(running?.close()).finally(() => process.exit(0)) })
  void startExecutor().then(r => { running = r }, err => {
    if (err instanceof EngineTooOld) {
      realRefuseDeps.log(`FATAL: ${err.message}`)
      realRefuseDeps.hold(REFUSED_HOLD_MS)
      realRefuseDeps.exit(1)
    }
    console.error('[executor] failed to start:', err instanceof Error ? err.message : err)
    process.exit(1)
  })
}

