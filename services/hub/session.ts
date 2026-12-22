import { getCookie, cookieName, HUB_COOKIE } from '../cookies'
import { readHubSession, type HubSession } from '../session'
import { hubAllowed } from '../allowlist'
import { hubUrl } from './config'
import { signedOutAt } from '../appAccess/signouts'

/** The Hub's own sign-in: host-only to the Hub host, so Purgatorium's session never reaches it (nor the reverse). */
export { HUB_COOKIE, HUB_OIDC_COOKIE } from '../cookies'
export { createHubSession, readHubSession, type HubSession } from '../session'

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
