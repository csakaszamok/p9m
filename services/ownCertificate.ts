import { strictCa } from './consoleTls'
import { login } from './login/index'

/** For https.request: what gets this process's own requests past Traefik in strict (services/wake.ts) */
export interface OwnPair { cert: string; key: string }

let held: { ca: string | null; pair: Promise<OwnPair & { until: number }> } | null = null
export function _resetOwnCertificate(): void { held = null }

/** An hour before it ends there is a new one: a request, or a connection that is kept open, never has an old one */
const EARLY_MS = 3600_000

/** Throws when there is no CA, or the login service does not answer and none is held */
export async function ownCertificate(now = Date.now()): Promise<OwnPair> {
  const ca = strictCa()
  if (held && held.ca === ca) {
    const h = held
    try { const p = await h.pair; if (p.until > now) return { cert: p.cert, key: p.key } } catch { /* asked anew */ }
    if (held === h) held = null
  }
  if (!held || held.ca !== ca) held = { ca, pair: made() }
  const { cert, key } = await held.pair
  return { cert, key }
}

async function made(): Promise<OwnPair & { until: number }> {
  const own = await login().call('certificates.own', {})
  if (!own) throw new Error('the certificates of this server are lost: nothing gets to its apps (docker compose logs p9m-login)')
  return { cert: own.cert, key: own.key, until: Date.parse(own.expires_at) - EARLY_MS }
}
