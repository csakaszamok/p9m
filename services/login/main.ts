import { writeFileAtomic } from '../atomicWrite'
import { checkIssuer, oidcEnabled } from '../oidc'
import { raiseConnectTimeout } from '../outboundNet'
import { loginConfigErrors, loginConfigWarnings, openSignInWarning } from './config'
import { createLoginCore } from './core'
import { refuseIfAnswered, startForGatewayServer, startInvitesServer, startLoginServer, startScriptProofServer } from './server'
import { forGatewaySocketPath, invitesSocketPath } from './invitesSocket'
import { keyPath, scriptsSocketPath, socketPath } from './sockets'

/**
 * The login service as a process of its own (the p9m-login container): the secrets that make identities, behind a
 * socket for the web, one for the admin scripts, one for p9m-invite and one for p9m-gateway. It opens no port.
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
  const invitesAt = invitesSocketPath(env), forGatewayAt = forGatewaySocketPath(env)
  for (const at of [socketPath(env), scriptsSocketPath(env), invitesAt, forGatewayAt]) if (at) await refuseIfAnswered(at)
  const core = createLoginCore({ env })
  // Before anyone can get a proof: the executor finds the key that made it
  writeFileAtomic(keyPath(env), core.publicPem, { mode: 0o444 })
  const open: Array<{ close(): Promise<void> }> = []
  const close = async () => { await Promise.all(open.map(s => s.close())) }
  try {
    open.push(await startLoginServer({ path: socketPath(env), core }))
    open.push(await startScriptProofServer({ path: scriptsSocketPath(env), proof: core.scriptProof }))
    if (invitesAt) open.push(await startInvitesServer({ path: invitesAt, invites: core.invites }))
    if (forGatewayAt) open.push(await startForGatewayServer({ path: forGatewayAt, api: core.forGateway }))
  } catch (err) {
    await close()
    throw err
  }
  console.log(`[login] listening on ${socketPath(env)}; for the admin scripts on ${scriptsSocketPath(env)}${invitesAt ? `; for p9m-invite on ${invitesAt}` : ''}${forGatewayAt ? `; for p9m-gateway on ${forGatewayAt}` : ''}`)
  void warnIfNoIssuer(env)
  return { close }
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
