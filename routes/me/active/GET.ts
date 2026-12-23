import { login } from '../../../services/login/index'
import { provedOf } from '../../../services/login/context'
import { audited } from '../../../services/audit/audited'

export const openapi = {
  // The web UI's own sign-out timer, not something an agent needs
  mcp: false,
  summary: "How long the browser session has left before it ends for doing nothing (does not count as doing something)",
  tags: ['auth'],
  responses: { 200: { description: '{ idle_timeout, idle_left } in seconds; null: no idle limit' }, 401: { description: 'Not signed in (or signed out for doing nothing)' } },
}

export default audited('GET me/active', async (req: Request): Promise<Response> => {
  const s = provedOf(req)?.session
  if (!s) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  // No limit: nothing left to ask
  const idleTimeout = s.idleLeft === null ? null : (await login().call('info', {})).idleTimeout
  return Response.json({ idle_timeout: idleTimeout, idle_left: s.idleLeft })
})
