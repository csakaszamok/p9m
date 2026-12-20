import { html, renderPage, AUDIT_VIEW_BODY } from '../../../services/ui/layout'
import { guiSession } from '../../../services/ui/headlessPage'
import { audited } from '../../../services/audit/audited'

/** The admin's Audit log page (guiSession: the web UI is the admin's); ui/audit.js fills it from GET /audit. */
export default audited('GET settings/audit', async (req: Request): Promise<Response> => {
  const session = await guiSession(req)
  if (session instanceof Response) return session
  return html(renderPage({ title: 'Audit log', view: 'audit', session, body: AUDIT_VIEW_BODY }))
})
