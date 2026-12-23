import { sameOrigin } from '../../services/principal'
import { cookieHeader, getCookie, SESSION_COOKIE } from '../../services/cookies'
import { isAdminOwner } from '../../services/allowlist'
import { login } from '../../services/login/index'
import { CallRefused } from '../../services/login/ops'
import { pageSession } from '../../services/ui/layout'
import { recordSignOut } from '../../services/appAccess/signouts'
import { audited } from '../../services/audit/audited'
import { setAuditActor } from '../../services/audit/context'
import { NEXT_COOKIE } from '../../services/appAccess/start'
import { signNext } from '../../services/appAccess/sign'
import { isChoosePath } from '../../services/ui/desktopChoosePage'

export default audited('POST logout', async (req: Request): Promise<Response> => {
  if (!sameOrigin(req)) return new Response('Cross-site request rejected', { status: 403 })
  const known = pageSession(req)
  // Ends this user's app cookies too. Before the session: should that answer be lost, a second try finds the session
  // over, and nobody's name to end them by
  if (known) {
    // Named in the audit log also when the login service does not answer
    setAuditActor({ sub: known.sub, role: known.role, via: 'session' })
    recordSignOut(known.sub)
  }
  const sub = await endSession(getCookie(req, SESSION_COOKIE))
  if (sub) {
    // Again: a request under way may have asked who it is between the first date and the session's end
    recordSignOut(sub)
    // A session past its idle timeout is still theirs, though it no longer says who is asking
    if (!known) setAuditActor({ sub, role: isAdminOwner(sub) ? 'admin' : 'user', via: 'session' })
  }
  const headers = new Headers({ location: '/login' })
  headers.append('set-cookie', cookieHeader(SESSION_COOKIE, '', 0))
  // The Claude session page's Sign out (another account's request): back there after the next sign-in, signed like its own
  const next = await nextOf(req)
  if (next) headers.append('set-cookie', cookieHeader(NEXT_COOKIE, signNext(next), 600))
  return new Response(null, { status: 303, headers })
})

/** Ends this browser's session, and its user's Hub sign-ins: whose it was, null for none (any more). Throws LoginDownError: they are still signed in */
async function endSession(session: string | undefined): Promise<string | null> {
  if (!session) return null
  try {
    return (await login().call('signOut', { session })).sub
  } catch (err) {
    // Too long to be one of ours
    if (err instanceof CallRefused) return null
    throw err
  }
}

/** A form's next, when it is the Claude session page's own address; anything else is left out */
async function nextOf(req: Request): Promise<string | null> {
  if (!(req.headers.get('content-type') ?? '').startsWith('application/x-www-form-urlencoded')) return null
  try {
    const next = String((await req.formData()).get('next') ?? '')
    return isChoosePath(next) ? next : null
  } catch { return null }
}
