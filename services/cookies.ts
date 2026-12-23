import { publicUrl } from './publicUrl'

/** Cookies as the web reads and writes them: names and headers only, nothing that makes or checks what is in one. */

export const SESSION_COOKIE = 'p9m_session'
export const OIDC_FLOW_COOKIE = 'p9m_oidc'
export const HUB_COOKIE = 'p9m_hub'
export const HUB_OIDC_COOKIE = 'p9m_hub_oidc'
/** How long a sign-in lasts at most, in seconds */
export const SESSION_MAX_AGE = 7 * 24 * 3600

/**
 * Purgatorium's (and the Hub's) own sign-in cookies. A sandbox app is a sibling of Purgatorium's host and can set a cookie for the
 * whole parent domain: one of these planted there would sign a visitor in as someone else. Over https they are
 * __Host- (the browser takes such a cookie only from this host, with Path=/ and never a Domain); over http (local
 * dev on lvh.me) a browser does not allow the prefix, so the plain name.
 */
const HOST_ONLY = new Set([SESSION_COOKIE, OIDC_FLOW_COOKIE, 'p9m_next', HUB_COOKIE, HUB_OIDC_COOKIE, 'p9m_hub_next', 'p9m_backups'])
export function cookieName(name: string, secure = publicUrl().startsWith('https://')): string {
  return secure && HOST_ONLY.has(name) ? `__Host-${name}` : name
}

export function getCookie(req: Request, name: string): string | undefined {
  return cookieIn(req.headers.get('cookie') ?? '', name)
}

/** The same, from the header's own text */
export function cookieIn(cookies: string, name: string): string | undefined {
  name = cookieName(name)
  for (const part of cookies.split(';')) {
    const eq = part.indexOf('=')
    if (eq > 0 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim()
  }
  return undefined
}

export function cookieHeader(name: string, value: string, maxAgeSec: number): string {
  const secure = publicUrl().startsWith('https://') ? '; Secure' : ''
  return `${cookieName(name)}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}${secure}`
}

/** Whether these Set-Cookie headers set the session (its name over https is __Host-): a sign-in or sign-out, not to be renewed after */
export function setsSessionCookie(setCookies: string[]): boolean {
  const prefix = `${cookieName(SESSION_COOKIE)}=`
  return setCookies.some(c => c.startsWith(prefix))
}
