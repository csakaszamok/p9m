import http from 'node:http'
import { bodyLimit, CallRefused, ProofRefused, type LoginApi, type LoginOps } from './ops'

/** The web's login service over its socket (server.ts): a refusal comes back of its class, no answer is LoginDownError. */

export class LoginDownError extends Error {
  readonly status = 503
  constructor(options?: ErrorOptions) {
    super('Sign-in is not available just now. Try again in a moment.', options)
    this.name = 'LoginDownError'
  }
}

const TIMEOUT_MS = 5_000
/** The provider is asked meanwhile */
const OIDC_TIMEOUT_MS = 30_000
/** An unused connection goes after this long: before the server closes it (LIMITS.keepAliveMs), so no call is sent into one that is closing */
const UNUSED_MS = 4_000

export function createSocketLogin(o: { path: string; timeoutMs?: number }): LoginApi {
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64, timeout: UNUSED_MS })
  // On connections of their own: a slow provider takes none from the others
  const oidcAgent = new http.Agent({ keepAlive: true, maxSockets: 64, timeout: UNUSED_MS })

  /** The whole answer, or LoginDownError: also when it stops half-way, or waits for a free connection too long */
  function post(op: string, body: string): Promise<{ status: number; text: string }> {
    const oidc = op.startsWith('oidc.')
    return new Promise((resolve, reject) => {
      const req = http.request({
        socketPath: o.path, method: 'POST', path: `/v1/${op}`, agent: oidc ? oidcAgent : agent,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
      })
      const down = (cause: unknown) => { clearTimeout(late); req.destroy(); reject(new LoginDownError({ cause })) }
      const late = setTimeout(() => down(new Error('no answer in time')), o.timeoutMs ?? (oidc ? OIDC_TIMEOUT_MS : TIMEOUT_MS))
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
    if (status === 200) return JSON.parse(text) as LoginOps[K]['out']
    if (status === 401) throw new ProofRefused((JSON.parse(text) as { why: ProofRefused['why'] }).why)
    if (status === 400) throw new CallRefused((JSON.parse(text) as { rule: string }).rule)
    // Why is in p9m-login's log
    throw new Error(`p9m-login: ${op} failed (${status})`)
  }

  return { call }
}
