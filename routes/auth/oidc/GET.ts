import { cookieHeader, OIDC_FLOW_COOKIE } from '../../../services/cookies'
import { LoginDownError } from '../../../services/login/client'
import { login } from '../../../services/login/index'
import { errorDetail } from '../../../services/outboundNet'
import { isUserHost } from '../../../services/userHost'
import { audited } from '../../../services/audit/audited'

export default audited('GET auth/oidc', async (req: Request): Promise<Response> => {
  if (!(await login().call('info', {})).oidc) return new Response(null, { status: 303, headers: { location: '/login' } })
  try {
    // The provider sends the browser back to the site it came from (UI_HOST or USER_HOST): the login service has its address
    const { url, flow } = await login().call('oidc.begin', { site: isUserHost(req.headers.get('host')) ? 'user' : 'admin' })
    return new Response(null, { status: 302, headers: { location: url, 'set-cookie': cookieHeader(OIDC_FLOW_COOKIE, flow, 600) } })
  } catch (err) {
    if (err instanceof LoginDownError) throw err
    console.error('[oidc] discovery failed:', errorDetail(err))
    return new Response(null, { status: 303, headers: { location: `/login?error=${encodeURIComponent('Sign-in provider unavailable')}` } })
  }
})
