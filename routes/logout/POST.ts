import { sameOrigin } from '../../services/principal'
import { cookieHeader, getCookie, readSession, SESSION_COOKIE } from '../../services/session'
import { recordSignOut } from '../../services/appAccess/signouts'

export default async (req: Request): Promise<Response> => {
  if (!sameOrigin(req)) return new Response('Cross-site request rejected', { status: 403 })
  // Ends this user's app cookies too; a session past its idle timeout is still theirs
  const s = readSession(getCookie(req, SESSION_COOKIE), Date.now(), { ...process.env, SESSION_IDLE_TIMEOUT: 'off' })
  if (s) recordSignOut(s.sub)
  return new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': cookieHeader(SESSION_COOKIE, '', 0) } })
}
