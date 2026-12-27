import { ARCHIVED_VIEW_BODY, html, renderPage } from '../../services/ui/layout'
import { guiSession } from '../../services/ui/headlessPage'
import { audited } from '../../services/audit/audited'

export default audited('GET archived', async (req: Request): Promise<Response> => {
  const session = await guiSession(req)
  if (session instanceof Response) return session
  return html(renderPage({ title: 'Archived sandboxes', view: 'archived', session, body: ARCHIVED_VIEW_BODY }))
})
