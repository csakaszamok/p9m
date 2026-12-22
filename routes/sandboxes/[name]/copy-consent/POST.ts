import { pageSession } from '../../../../services/ui/layout'
import { sameOrigin, type Principal } from '../../../../services/principal'
import { executor } from '../../../../services/executor'
import { stillSignedIn, toSignIn } from '../../../../services/login/asCaller'
import { copyConsentPage, crossSite, notOwner, ownedBy } from '../../../../services/ui/copyConsentPage'
import { audited } from '../../../../services/audit/audited'
import { addAuditDetail, setAuditActor } from '../../../../services/audit/context'

/** Only from the owner's browser session: a token (a coding agent) cannot give this permission. */
export default audited('POST sandboxes/[name]/copy-consent', async (req: Request): Promise<Response> => {
  const session = pageSession(req)
  if (!session) return new Response(null, { status: 303, headers: { location: '/login' } })
  setAuditActor({ sub: session.sub, role: session.role, via: 'user-session' })
  if (!sameOrigin(req)) return crossSite()
  let name: string
  try { name = decodeURIComponent(new URL(req.url).pathname.split('/')[2]) } catch { return notOwner() }
  if (!await ownedBy(name, session.sub)) return notOwner()
  const decision = String((await req.formData().catch(() => null))?.get('decision') ?? '')
  addAuditDetail({ decision })
  const p: Principal = { sub: session.sub, role: session.role, via: 'session' }
  // The body may have taken long: a permission is not given by someone signed out meanwhile
  if (!await stillSignedIn(p)) return toSignIn()
  if (decision === 'allow') { await executor().call(p, 'copyConsent.set', { name, grant: { by: session.sub } }); return copyConsentPage(name, 'Allowed.') }
  if (decision === 'withdraw') { await executor().call(p, 'copyConsent.set', { name, grant: null }); return copyConsentPage(name, 'Withdrawn.') }
  return copyConsentPage(name)
})
