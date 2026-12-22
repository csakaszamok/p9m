import { pageSession } from '../../../../services/ui/layout'
import { cookieHeader } from '../../../../services/cookies'
import { NEXT_COOKIE } from '../../../../services/appAccess/start'
import { signNext } from '../../../../services/appAccess/sign'
import { onAdminHost, userUrl } from '../../../../services/userHost'
import { ownedBy } from '../../../../services/ui/copyConsentPage'
import { egressPage, notOwner } from '../../../../services/ui/egressPage'
import { audited } from '../../../../services/audit/audited'

const goTo = (location: string, cookie?: string) => new Response(null, { status: 303, headers: { location, 'cache-control': 'no-store', ...(cookie ? { 'set-cookie': cookie } : {}) } })

/** Where a sandbox's owner, who has no other web UI, sees and changes its outgoing traffic (as lock-page). */
export default audited('GET sandboxes/[name]/egress-page', async (req: Request): Promise<Response> => {
  const url = new URL(req.url)
  const session = pageSession(req)
  if (session?.role !== 'admin' && onAdminHost(req)) return goTo(`${userUrl()}${url.pathname}`)
  if (!session) return goTo('/login', cookieHeader(NEXT_COOKIE, signNext(url.pathname), 600))
  let name: string
  try { name = decodeURIComponent(url.pathname.split('/')[2]) } catch { return notOwner() }
  const sandbox = await ownedBy(name, session.sub)
  if (!sandbox) return notOwner()
  return egressPage(name, sandbox.runtime ?? '', { sub: session.sub, role: session.role, via: 'session' })
})
