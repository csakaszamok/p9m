import { sameOrigin } from '../../services/principal'
import { cookieHeader, SESSION_COOKIE, SESSION_MAX_AGE } from '../../services/cookies'
import { nextAfterSignIn, NEXT_COOKIE } from '../../services/appAccess/start'
import { recordSignIn } from '../../services/userStats'
import { CLIENT_IP_HEADER } from '../../services/clientIp'
import { adminSignIn } from '../../services/signIn'
import { audited } from '../../services/audit/audited'

const back = (error: string) => new Response(null, { status: 303, headers: { location: `/login?error=${encodeURIComponent(error)}` } })

export default audited('POST login', async (req: Request): Promise<Response> => {
  if (!sameOrigin(req)) return new Response('Cross-site request rejected', { status: 403 })
  const r = await adminSignIn(req.headers.get(CLIENT_IP_HEADER) ?? 'unknown', new URLSearchParams(await req.text()), 'admin')
  if ('refused' in r) return back(r.refused)
  recordSignIn('admin')
  // Signed in for a sandbox app (p9m.access): back to it
  const next = nextAfterSignIn(req)
  const headers = new Headers({ location: next ?? '/' })
  headers.append('set-cookie', cookieHeader(SESSION_COOKIE, r.cookie, SESSION_MAX_AGE))
  if (next) headers.append('set-cookie', cookieHeader(NEXT_COOKIE, '', 0))
  return new Response(null, { status: 303, headers })
})
