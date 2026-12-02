import { signValue, verifyValue, getCookie, cookieName, SESSION_MAX_AGE } from '../session'
import { hubAllowed } from '../allowlist'
import { hubUrl } from './config'
import { signedOutAt } from '../appAccess/signouts'

/** The Hub's own sign-in: host-only to the Hub host, so Purgatorium's session never reaches it (nor the reverse). */
export const HUB_COOKIE = 'p9m_hub'
export const HUB_OIDC_COOKIE = 'p9m_hub_oidc'
/** iat: when it was issued (ms), to compare with a sign-out; one from before 0.21.8 counts as issued SESSION_MAX_AGE before exp */
export interface HubSession { sub: string; name: string | null; exp: number; iat: number }

export function createHubSession(sub: string, name: string | null, now = Date.now()): string {
  return signValue({ hub: true, sub, name, iat: now, exp: Math.floor(now / 1000) + SESSION_MAX_AGE })
}

export function readHubSession(value: string | undefined, now = Date.now()): HubSession | null {
  const s = verifyValue<HubSession & { hub?: boolean }>(value)
  // hub: true keeps a Purgatorium session value from being replayed here
  if (!s || s.hub !== true || typeof s.sub !== 'string' || !s.sub || typeof s.exp !== 'number') return null
  if (s.exp <= Math.floor(now / 1000)) return null
  const iat = typeof s.iat === 'number' && Number.isFinite(s.iat) ? s.iat : (s.exp - SESSION_MAX_AGE) * 1000
  return { sub: s.sub, name: typeof s.name === 'string' ? s.name : null, exp: s.exp, iat }
}

export function hubCookieHeader(name: string, value: string, maxAgeSec: number): string {
  const secure = hubUrl().startsWith('https://')
  return `${cookieName(name, secure)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`
}

/**
 * The signed-in Hub user, re-checked against the lists on every request (taken off a list: out at once). Signed in
 * before that person last signed out (of the Hub or of Purgatorium, on any device): over.
 */
export function hubViewer(req: Request): HubSession | null {
  const s = readHubSession(getCookie(req, HUB_COOKIE))
  if (!s) return null
  const out = signedOutAt(s.sub)
  if (out !== null && s.iat < out) return null
  return s.sub === 'admin' || hubAllowed(s.sub) ? s : null
}
