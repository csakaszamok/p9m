import { getCookie, cookieName, HUB_COOKIE, SESSION_MAX_AGE } from '../cookies'
import { shownNow } from '../login/context'
import { login } from '../login/index'
import { CallRefused, type LoginOps } from '../login/ops'
import type { HubSession } from '../session'
import { hubUrl } from './config'
import { signedOutAt } from '../appAccess/signouts'

/** The Hub's own sign-in: host-only to the Hub host, so Purgatorium's session never reaches it (nor the reverse). */
export { HUB_COOKIE, HUB_OIDC_COOKIE } from '../cookies'
export type { HubSession } from '../session'

export function hubCookieHeader(name: string, value: string, maxAgeSec: number): string {
  const secure = hubUrl().startsWith('https://')
  return `${cookieName(name, secure)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure ? '; Secure' : ''}`
}

/**
 * The signed-in Hub user, as the login service says at every request: taken off a list, or signed out since (of the Hub
 * or of Purgatorium, on any device), it is nobody. The web's own dates count too: a sign-out from before 0.26 is only
 * there. at: when it was asked (ms). Throws LoginDownError.
 */
export async function hubViewer(req: Request): Promise<(HubSession & { at: number }) | null> {
  const cookie = getCookie(req, HUB_COOKIE)
  if (!cookie) return null
  const at = Date.now()
  let s: LoginOps['hub.session']['out']
  try { s = await login().call('hub.session', { cookie, ...shownNow() }) } catch (err) {
    // Too long to be one of ours
    if (err instanceof CallRefused) return null
    throw err
  }
  if (!s) return null
  const out = signedOutAt(s.sub)
  if (out !== null && s.iat < out) return null
  return { ...s, exp: Math.floor(s.iat / 1000) + SESSION_MAX_AGE, at }
}
