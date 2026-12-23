import { writeFileAtomic } from '../atomicWrite'
import { checkIssuer, oidcEnabled } from '../oidc'
import { raiseConnectTimeout } from '../outboundNet'
import { loginConfigErrors, loginConfigWarnings, openSignInWarning } from './config'
import { createLoginCore } from './core'
import { refuseIfAnswered, startLoginServer, startScriptProofServer } from './server'
import { keyPath, scriptsSocketPath, socketPath } from './sockets'

/**
 * The login service as a process of its own (the p9m-login container): the secrets that make identities, behind a
 * socket for the web and one for the admin scripts. It opens no port.
 */

/** A provider in a container of this host needs a network of its own: better said at the start than at a sign-in */
async function warnIfNoIssuer(env: NodeJS.ProcessEnv): Promise<void> {
  if (!oidcEnabled(env)) return
  try { await checkIssuer(env) } catch (err) {
    const cause = err instanceof Error ? (err.cause as NodeJS.ErrnoException | undefined)?.code : undefined
    console.warn(`[login] WARNING: the sign-in provider ${env.OIDC_ISSUER} (OIDC_ISSUER) does not answer (${err instanceof Error ? err.message : err}${cause ? `, ${cause}` : ''}): signing in with it fails until it does; everything else works`)
  }
}

export async function startLogin(o: { env?: NodeJS.ProcessEnv } = {}): Promise<{ close(): Promise<void> }> {
  const env = o.env ?? process.env
  // Before the key: the one that runs signs with the key in that file
  for (const at of [socketPath(env), scriptsSocketPath(env)]) await refuseIfAnswered(at)
  const core = createLoginCore({ env })
  // Before anyone can get a proof: the executor finds the key that made it
  writeFileAtomic(keyPath(env), core.publicPem, { mode: 0o444 })
  const web = await startLoginServer({ path: socketPath(env), core })
  let scripts: Awaited<ReturnType<typeof startScriptProofServer>>
  try { scripts = await startScriptProofServer({ path: scriptsSocketPath(env), proof: core.scriptProof }) } catch (err) {
    await web.close()
    throw err
  }
  console.log(`[login] listening on ${socketPath(env)}; for the admin scripts on ${scriptsSocketPath(env)}`)
  void warnIfNoIssuer(env)
  return { close: async () => { await Promise.all([web.close(), scripts.close()]) } }
}

/** As PID 1: SIGTERM and SIGINT close the sockets and exit 0 */
export function runAsProcess(): void {
  const errors = loginConfigErrors()
  if (errors.length) {
    for (const e of errors) console.error(`FATAL: ${e}`)
    console.error('FATAL: refusing to start — fix the settings above in .env, then docker compose up -d.')
    process.exit(1)
    return
  }
  for (const w of loginConfigWarnings()) console.warn(w)
  // Only with OIDC_ALLOW_ANYONE=true
  const open = openSignInWarning()
  if (open) console.warn(open)
  // Its calls to the sign-in provider
  raiseConnectTimeout()
  void startLogin().then(running => {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => { void running.close().finally(() => process.exit(0)) })
  }, err => {
    console.error('[login] failed to start:', err instanceof Error ? err.message : err)
    process.exit(1)
  })
}
