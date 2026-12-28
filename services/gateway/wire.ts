import { bool, nullable, object, str, type Check } from '../executor/schema'
import { CERTIFICATE } from '../login/wire'
import type { Target } from '../tcpGateway'

/**
 * What p9m-gateway asks the web, on a Unix socket only the two of them mount. It takes the connections to the sandboxes'
 * -tcp and -docker addresses (services/tcpGateway.ts) and knows nothing itself: which sandbox a name is, whether it is
 * awake, and which certificate to serve is the web's to say. Strangers reach it: anything not of this form is refused.
 */
export interface GatewayOps {
  /** Where the connection to this name goes: its sandbox is woken, the port waited for. null: nowhere. through: a sandbox's
   * dockerd, whose TLS is not ours. ip: the connection's address as its socket says it (Traefik's). certificate: the one it
   * showed, base64 of its DER; null: none was demanded */
  resolve: { in: { sni: string; ip: string | null; through: boolean; certificate: string | null }; out: Target | null }
  /** A sandbox's Docker (<raw>-docker-tcp.<domain>). pass: p9m-login's word on the certificate shown. sealed: the
   * sandbox's client keys, which only this gateway reads (login/box.ts), about name. null: there is none, it sleeps, or that
   * certificate does not open it */
  engine: { in: { sni: string; pass: string }; out: (Target & { name: string; sealed: string }) | null }
  /** Bytes go through a connection to this name: what keeps its sandbox awake, if anything does */
  traffic: { in: { sni: string; through: boolean }; out: null }
  /** closed: nobody gets in here now (strict, and its CA is lost). ca: strict's, every connection has to show a certificate
   * of it. engineCa: a sandbox's Docker opens with a certificate of this one, in every mode; null: there is none yet.
   * pair: which certificate to serve; another one: ask for it */
  state: { in: {}; out: { closed: boolean; ca: string | null; engineCa: string | null; pair: string } }
  pair: { in: {}; out: { key: string; cert: string } }
}

export interface GatewayApi { call<K extends keyof GatewayOps>(op: K, args: GatewayOps[K]['in'], signal?: AbortSignal): Promise<GatewayOps[K]['out']> }

/** What a client wrote in its handshake: a name's length at most, and nothing that would break a log line */
const SNI = str(/^[\x21-\x7e]*$/, 255)
export const GATEWAY_SCHEMAS: { [K in keyof GatewayOps]: Check<GatewayOps[K]['in']> } = {
  resolve: object<GatewayOps['resolve']['in']>({ sni: SNI, ip: nullable(str(/^[0-9a-fA-F.:]+$/, 45)), through: bool, certificate: nullable(CERTIFICATE) }),
  engine: object<GatewayOps['engine']['in']>({ sni: SNI, pass: str(/^[\x20-\x7e]+$/, 4096) }),
  traffic: object<GatewayOps['traffic']['in']>({ sni: SNI, through: bool }),
  state: object<{}>({}),
  pair: object<{}>({}),
}

/** The socket's place in both containers (docker-compose.yml) */
export const gatewaySocketPath = (env: NodeJS.ProcessEnv = process.env): string => env.P9M_GATEWAY_SOCKET || '/run/p9m-gateway/gateway.sock'
