import { sameOrigin } from '../../services/principal'
import { cookieHeader, getCookie, readSession, SESSION_COOKIE } from '../../services/session'
import { recordSignOut } from '../../services/appAccess/signouts'
import { audited } from '../../services/audit/audited'
import { setAuditActor } from '../../services/audit/context'
import { NEXT_COOKIE } from '../../services/appAccess/start'
import { signNext } from '../../services/appAccess/sign'
import { isChoosePath } from '../../services/ui/desktopChoosePage'

export default audited('POST logout', async (req: Request): Promise<Response> => {
  if (!sameOrigin(req)) return new Response('Cross-site request rejected', { status: 403 })
  // Ends this user's app cookies too; a session past its idle timeout is still theirs
  const s = readSession(getCookie(req, SESSION_COOKIE), Date.now(), { ...process.env, SESSION_IDLE_TIMEOUT: 'off' })
  if (s) recordSignOut(s.sub)
  // Also a session past its idle timeout, which the principal no longer shows
  if (s) setAuditActor({ sub: s.sub, role: s.role, via: 'session' })
  const headers = new Headers({ location: '/login' })
  headers.append('set-cookie', cookieHeader(SESSION_COOKIE, '', 0))
  // The Claude session page's Sign out (another account's request): back there after the next sign-in, signed like its own
  const next = await nextOf(req)
  if (next) headers.append('set-cookie', cookieHeader(NEXT_COOKIE, signNext(next), 600))
  return new Response(null, { status: 303, headers })
})

/** A form's next, when it is the Claude session page's own address; anything else is left out */
async function nextOf(req: Request): Promise<string | null> {
  if (!(req.headers.get('content-type') ?? '').startsWith('application/x-www-form-urlencoded')) return null
  try {
    const next = String((await req.formData()).get('next') ?? '')
    return isChoosePath(next) ? next : null
  } catch { return null }
}
