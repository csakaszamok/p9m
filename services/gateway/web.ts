import crypto from 'node:crypto'
import { strictNow } from '../consoleTls'
import { tcpTlsCredentials } from '../tcpCert'
import { resolveDockerHost, resolveTcpHost, sshSandboxOf } from '../tcpRoutes'
import { findSandboxDirByHost, primeSablierSession } from '../wake'
import type { GatewayApi, GatewayOps } from './wire'

/** What the web says to p9m-gateway. The certificate is the one of the web's start: a new one in certs/ needs its restart */
export function gatewayAnswers(o: { pair?: { key: string; cert: string } } = {}): GatewayApi {
  const { key, cert } = o.pair ?? tcpTlsCredentials()
  const pair = crypto.createHash('sha256').update(cert).update(key).digest('hex')
  const ops: { [K in keyof GatewayOps]: (args: GatewayOps[K]['in'], signal?: AbortSignal) => Promise<GatewayOps[K]['out']> } = {
    // In strict (services/consoleTls.ts) nowhere, and nothing is woken: these addresses cannot ask for a certificate
    resolve: async ({ sni, ip, through }, signal) => strictNow() ? null : through ? resolveDockerHost(sni, { signal }) : resolveTcpHost(sni, { signal, ip }),
    // Neither a sandbox's dockerd nor its SSH passes Sablier: its session is renewed here. No other TCP address keeps a
    // sandbox awake
    traffic: async ({ sni, through }) => {
      const sandbox = strictNow() ? null : through ? findSandboxDirByHost(sni) : sshSandboxOf(sni)
      if (sandbox) void primeSablierSession(sandbox, 1)
      return null
    },
    // Traefik has no route there in strict. This ends what is open, too
    state: async () => ({ closed: strictNow(), pair }),
    pair: async () => ({ key, cert }),
  }
  return { call: (op, args, signal) => ops[op](args, signal) }
}
