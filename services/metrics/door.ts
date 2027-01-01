import crypto from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import { visitorsCertificate } from '../appAccess/certificate'
import { callingSandbox } from '../callingSandbox'
import { fromTraefik } from '../clientAddress'
import { LoginDownError } from '../login/client'
import { metricsText } from './index'
import { metricsToken } from './settings'
import { METRICS_TYPE } from './text'

/**
 * GET /metrics, for Prometheus: opened by METRICS_TOKEN and nothing else. That token is no sign-in: no other address
 * takes it, and an access token, a session or ADMIN_TOKEN opens nothing here, so nobody is asked who it is
 * (login/context.ts) and the values are there while the login service is not.
 */

export interface DoorDeps {
  /** null: off */
  token: string | null
  text: () => string
  fromTraefik: (remote: string | undefined) => Promise<boolean>
  sandboxAt: (address: string) => Promise<string | null>
  certificate: () => Promise<{ required: boolean; owner: string | null }>
}
const defaults = (): DoorDeps => ({ token: metricsToken(), text: metricsText, fromTraefik, sandboxAt: address => callingSandbox(address), certificate: () => visitorsCertificate() })

export interface Answer { status: number; headers: Record<string, string>; body: string }
const refused = (status: number, error: string, headers: Record<string, string> = {}): Answer =>
  ({ status, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', ...headers }, body: JSON.stringify({ error }) })

const sha = (s: string) => crypto.createHash('sha256').update(s).digest()
const opens = (token: string, authorization: string | undefined) =>
  !!authorization?.startsWith('Bearer ') && crypto.timingSafeEqual(sha(authorization.slice(7).trim()), sha(token))

/** What only a proxy adds. With one of these a request is not taken for a direct one, also while Traefik's address is not known */
const PASSED_ON = ['x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded']

/**
 * address: where the request came from (clientAddress). null: off, there is no such address. Never rejects: server.ts has
 * nobody after it to catch an error, and one that got out would end the web
 */
export async function metricsAnswer(req: IncomingMessage, address: string, deps: DoorDeps = defaults()): Promise<Answer | null> {
  if (deps.token === null) return null
  try { return await answer(req, address, deps.token, deps) } catch (err) {
    if (err instanceof LoginDownError) return refused(503, 'The login service does not answer: whether the certificate counts is not known')
    console.error(`[metrics] GET /metrics failed: ${err instanceof Error ? err.message : err}`)
    return refused(500, "The metrics cannot be given just now: the log of p9m says why")
  }
}

async function answer(req: IncomingMessage, address: string, token: string, deps: DoorDeps): Promise<Answer> {
  if (!opens(token, req.headers.authorization)) return refused(401, 'GET /metrics needs METRICS_TOKEN as its bearer token', { 'WWW-Authenticate': 'Bearer' })
  if (await deps.sandboxAt(address)) return refused(403, "Not for a sandbox's own programs")
  // The direct port is the host's own: nothing there can show a certificate. Through Traefik it is asked for as everywhere:
  // Traefik only sees that the CA made it, p9m-login whether it still counts
  if (PASSED_ON.some(h => h in req.headers) || await deps.fromTraefik(req.socket.remoteAddress)) {
    const { required, owner } = await deps.certificate()
    if (required && owner === null) return refused(403, "This server asks for a user's client certificate too (Settings, mTLS certificates; one for a single sandbox does not count)")
  }
  return { status: 200, headers: { 'Content-Type': METRICS_TYPE, 'Cache-Control': 'no-store' }, body: deps.text() }
}
