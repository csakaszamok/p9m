import { html, renderPage, EGRESS_VIEW_BODY } from '../../../services/ui/layout'
import { guiSession } from '../../../services/ui/headlessPage'
import { audited } from '../../../services/audit/audited'

/** The admin's Settings → Outgoing traffic (guiSession: the web UI is the admin's); ui/egress.js fills it from GET /egress/settings and /egress/waiting. */
export default audited('GET settings/egress', async (req: Request): Promise<Response> => {
  const session = await guiSession(req)
  if (session instanceof Response) return session
  return html(renderPage({ title: 'Outgoing traffic', view: 'egress', session, body: EGRESS_VIEW_BODY }))
})
