import { sameOrigin } from '../../../services/principal'
import { idleTimeout } from '../../../services/session'
import { provedOf, renewedCookie } from '../../../services/login/context'
import { audited } from '../../../services/audit/audited'

export const openapi = {
  // The web UI's own sign-out timer, not something an agent needs
  mcp: false,
  summary: 'The browser session\'s user did something (a click, a key): its idle time starts again',
  tags: ['auth'],
  responses: { 200: { description: '{ idle_timeout, idle_left } in seconds, and the renewed session cookie' }, 401: { description: 'Not signed in (or signed out for doing nothing)' }, 403: { description: 'Cross-site request' } },
}

export default audited('POST me/active', (req: Request): Response => {
  if (!sameOrigin(req)) return Response.json({ error: 'Cross-site request rejected' }, { status: 403 })
  const s = provedOf(req)?.session
  const cookie = renewedCookie(req)
  if (!s || !cookie) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  return Response.json({ idle_timeout: idleTimeout(), idle_left: s.idleLeft }, { headers: { 'set-cookie': cookie } })
})
