import crypto from 'node:crypto'
import { isAdminOwner } from '../allowlist'
import { mayOpen } from '../appAccess/level'
import { clientCa, heard, strictCa, strictNow } from '../consoleTls'
import { executor, systemCaller } from '../executor'
import { login } from '../login/index'
import { ownerOfSandbox } from '../sandboxPaths'
import { tcpTlsCredentials } from '../tcpCert'
import { engineSandboxOf, resolveDockerHost, resolveEngine, resolveTcpHost, sshSandboxOf, tcpSandboxOf } from '../tcpRoutes'
import { findSandboxDirByHost, primeSablierSession } from '../wake'
import type { GatewayApi, GatewayOps } from './wire'

/**
 * In strict: whether this certificate opens the name. Its sandbox's owner's own, an admin's, and the one for a program in
 * that sandbox do. One for a sandbox's apps does not: it is for their visitors. p9m-login says what it is
 */
async function opens(sni: string, certificate: string): Promise<boolean> {
  const sandbox = tcpSandboxOf(sni), owner = sandbox && ownerOfSandbox(sandbox)
  if (!sandbox || !owner) return false
  const c = await login().call('certificates.check', { certificate })
  if (c.owner) return mayOpen('owner', { sub: c.owner, role: isAdminOwner(c.owner) ? 'admin' : 'user' }, owner)
  return c.program && c.sandbox === sandbox
}

/** What the web says to p9m-gateway. The certificate is the one of the web's start: a new one in certs/ needs its restart */
export function gatewayAnswers(o: { pair?: { key: string; cert: string } } = {}): GatewayApi {
  const { key, cert } = o.pair ?? tcpTlsCredentials()
  const pair = crypto.createHash('sha256').update(cert).update(key).digest('hex')
  const ops: { [K in keyof GatewayOps]: (args: GatewayOps[K]['in'], signal?: AbortSignal) => Promise<GatewayOps[K]['out']> } = {
    // In strict (services/consoleTls.ts) only with a certificate that opens it, and nothing is woken without. A sandbox's
    // dockerd cannot be asked for that one: nowhere
    resolve: async ({ sni, ip, through, certificate }, signal) => {
      if (strictNow() && (through || !certificate || !await opens(sni, certificate))) return null
      return through ? resolveDockerHost(sni, { signal }) : resolveTcpHost(sni, { signal, ip })
    },
    // The executor says whether that certificate opens it, before anybody hears whether it runs
    engine: async ({ sni, pass }, signal) => {
      const name = engineSandboxOf(sni)
      const keys = name && await executor().call(systemCaller('tcp'), 'dockerKeys.forGateway', { name, pass })
      const at = name && keys ? await resolveEngine(name, { signal }) : null
      return name && keys && at ? { ...at, name, sealed: keys.sealed } : null
    },
    // Neither a sandbox's dockerd nor its SSH passes Sablier: its session is renewed here. No other TCP address keeps a
    // sandbox awake
    traffic: async ({ sni, through }) => {
      const sandbox = !through ? sshSandboxOf(sni) ?? engineSandboxOf(sni) : strictNow() ? null : findSandboxDirByHost(sni)
      if (sandbox) void primeSablierSession(sandbox, 1)
      return null
    },
    // Closed in strict only without its CA. Not heard from p9m-login since the web's start: no answer, so what is open there
    // stays as it is, and a new connection gets nowhere (resolve)
    state: async () => {
      if (strictNow() && !heard()) throw new Error('the login service has not said yet who gets in')
      const ca = strictCa()
      return { closed: strictNow() && !ca, ca, engineCa: clientCa(), pair }
    },
    pair: async () => ({ key, cert }),
  }
  return { call: (op, args, signal) => ops[op](args, signal) }
}
