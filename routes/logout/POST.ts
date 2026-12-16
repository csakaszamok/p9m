import { sameOrigin } from '../../services/principal'
import { cookieHeader, getCookie, readSession, SESSION_COOKIE } from '../../services/session'
import { recordSignOut } from '../../services/appAccess/signouts'
import { audited } from '../../services/audit/audited'
import { setAuditActor } from '../../services/audit/context'

export default audited('POST logout', async (req: Request): Promise<Response> => {
  if (!sameOrigin(req)) return new Response('Cross-site request rejected', { status: 403 })
  // Ends this user's app cookies too; a session past its idle timeout is still theirs
  const s = readSession(getCookie(req, SESSION_COOKIE), Date.now(), { ...process.env, SESSION_IDLE_TIMEOUT: 'off' })
  if (s) recordSignOut(s.sub)
  // Also a session past its idle timeout, which the principal no longer shows
  if (s) setAuditActor({ sub: s.sub, role: s.role, via: 'session' })
  return new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': cookieHeader(SESSION_COOKIE, '', 0) } })
})
