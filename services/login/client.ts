import http from 'node:http'
import type { ForGatewayApi } from './forGateway'
import type { InvitesApi } from './invites'
import { bodyLimit, CallRefused, ProofRefused, type LoginApi, type LoginOps } from './ops'

/** The web's login service over its socket (server.ts): a refusal comes back of its class, no answer is LoginDownError. */

export class LoginDownError extends Error {
  readonly status = 503
  constructor(options?: ErrorOptions) {
    super('Sign-in is not available just now. Try again in a moment.', options)
    this.name = 'LoginDownError'
  }
}

const WHYS: Record<ProofRefused['why'], true> = {
  missing: true, malformed: true, signature: true, expired: true, 'wrong use': true,
  'limited token': true, 'signed out': true, 'revoked token': true, 'not an admin': true, 'a token': true,
}

/** The answer's JSON; undefined when it is none (JSON.parse's own error quotes the text, which may hold a token) */
function parsed(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

const TIMEOUT_MS = 5_000
/** The provider is asked meanwhile */
export const OIDC_TIMEOUT_MS = 30_000
/** Keys are made meanwhile, one certificate after another: given up too early, its file and password are lost. The last two make none, but wait their turn among them */
const CERTIFICATE_TIMEOUT_MS = 30_000
const MAKES_KEYS = new Set(['certificates.make', 'invitations.make', 'invitations.use', 'certificates.own', 'use', 'project', 'invitations.reported', 'tokens.forget'])
export const timeoutOf = (op: string): number => op.startsWith('oidc.') ? OIDC_TIMEOUT_MS : MAKES_KEYS.has(op) ? CERTIFICATE_TIMEOUT_MS : TIMEOUT_MS
/** An unused connection goes after this long: before the server closes it (LIMITS.keepAliveMs), so no call is sent into one that is closing */
const UNUSED_MS = 4_000

export function createSocketLogin(o: { path: string; timeoutMs?: number; sockets?: number }): LoginApi {
  const agent = new http.Agent({ keepAlive: true, maxSockets: o.sockets ?? 64, timeout: UNUSED_MS })
  // On connections of their own, as many as the server takes of them (LIMITS.oidcCalls): a slow provider holds up no other call
  const oidcAgent = new http.Agent({ keepAlive: true, maxSockets: 32, timeout: UNUSED_MS })

  /** The whole answer, or LoginDownError: also when it stops half-way, or waits for a free connection too long */
  function post(op: string, body: string): Promise<{ status: number; text: string }> {
    const oidc = op.startsWith('oidc.')
    return new Promise((resolve, reject) => {
      const req = http.request({
        socketPath: o.path, method: 'POST', path: `/v1/${op}`, agent: oidc ? oidcAgent : agent,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      })
      const down = (cause: unknown) => { clearTimeout(late); req.destroy(); reject(new LoginDownError({ cause })) }
      const late = setTimeout(() => down(new Error('no answer in time')), o.timeoutMs ?? timeoutOf(op))
      req.on('error', down)
      req.on('response', res => {
        const chunks: Buffer[] = []
        res.on('data', (c: Buffer) => chunks.push(c))
        res.on('error', down)
        res.on('end', () => { clearTimeout(late); resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }) })
      })
      req.end(body)
    })
  }

  async function call<K extends keyof LoginOps>(op: K, args: LoginOps[K]['in']): Promise<LoginOps[K]['out']> {
    const body = JSON.stringify(args)
    if (Buffer.byteLength(body) > bodyLimit(op)) throw new CallRefused('body: too large')
    const { status, text } = await post(op, body)
    if (status === 503) throw new LoginDownError({ cause: new Error('too many calls under way') })
    // Why is in p9m-login's log
    if (status !== 200 && status !== 400 && status !== 401) throw new Error(`p9m-login: ${op} failed (${status})`)
    const said = parsed(text)
    if (status === 200 && said !== undefined) return said as LoginOps[K]['out']
    const { why, rule } = (said ?? {}) as { why?: unknown; rule?: unknown }
    if (status === 401 && typeof why === 'string' && Object.hasOwn(WHYS, why)) throw new ProofRefused(why as ProofRefused['why'])
    if (status === 400 && typeof rule === 'string') throw new CallRefused(rule)
    throw new Error(`p9m-login: ${op}: an answer not of its form (${status})`)
  }

  return { call }
}

/** p9m-invite's: the same way, over a socket that takes its four calls alone, and fewer at once (startInvitesServer): the rest wait here */
export const createSocketInvites = (o: { path: string; timeoutMs?: number }): InvitesApi => createSocketLogin({ sockets: 16, ...o }) as unknown as InvitesApi
/** p9m-gateway's, over its own (startForGatewayServer) */
export const createSocketForGateway = (o: { path: string; timeoutMs?: number }): ForGatewayApi => createSocketLogin({ sockets: 16, ...o }) as unknown as ForGatewayApi
