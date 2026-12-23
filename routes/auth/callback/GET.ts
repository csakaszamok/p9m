import { cookieHeader, getCookie, OIDC_FLOW_COOKIE, SESSION_COOKIE, SESSION_MAX_AGE } from '../../../services/cookies'
import { isUserHost, onAdminHost, userConsole, userUrl } from '../../../services/userHost'
import { rememberName } from '../../../services/hub/names'
import { nextAfterSignIn, NEXT_COOKIE } from '../../../services/appAccess/start'
import { recordSignIn } from '../../../services/userStats'
import { CLIENT_IP_HEADER } from '../../../services/clientIp'
import { oidcSignedIn } from '../../../services/loginEvents'
import { oidcFinish } from '../../../services/signIn'
import { audited } from '../../../services/audit/audited'

export default audited('GET auth/callback', async (req: Request): Promise<Response> => {
  const headers = new Headers()
  headers.append('set-cookie', cookieHeader(OIDC_FLOW_COOKIE, '', 0))
  const address = req.headers.get(CLIENT_IP_HEADER) ?? 'unknown'
  const r = await oidcFinish(address, { site: isUserHost(req.headers.get('host')) ? 'user' : 'admin', query: new URL(req.url).search, flow: getCookie(req, OIDC_FLOW_COOKIE) })
  if (!r.ok) {
    headers.set('location', `/login?error=${encodeURIComponent(r.message)}`)
    return new Response(null, { status: 303, headers })
  }
  // USER_HOST on: this address is the admin's, and the users' only with USER_CONSOLE; else a user signs in on theirs
  // (the provider knows them already), and the session just made is given to nobody
  if (r.role !== 'admin' && onAdminHost(req) && !userConsole()) {
    headers.set('location', `${userUrl()}/auth/oidc`)
    return new Response(null, { status: 303, headers })
  }
  rememberName(r.email, r.name)
  recordSignIn(r.email)
  headers.append('set-cookie', cookieHeader(SESSION_COOKIE, r.cookie, SESSION_MAX_AGE))
  oidcSignedIn(address, r.email, r.role)
  // Signed in for a sandbox app (p9m.access): back to it
  const next = nextAfterSignIn(req)
  headers.set('location', next ?? '/')
  if (next) headers.append('set-cookie', cookieHeader(NEXT_COOKIE, '', 0))
  return new Response(null, { status: 303, headers })
})
