import { html, renderPage, SANDBOX_VIEW_BODY } from '../../services/ui/layout'
import { guiSession } from '../../services/ui/headlessPage'
import { audited } from '../../services/audit/audited'

export default audited('GET index', async (req: Request): Promise<Response> => {
  const session = await guiSession(req)
  if (session instanceof Response) return session
  return html(renderPage({ title: 'My sandboxes', view: 'mine', session, body: SANDBOX_VIEW_BODY }))
})
