import { html, renderPage, OVERVIEW_BODY } from '../../services/ui/layout'
import { guiSession } from '../../services/ui/headlessPage'
import { audited } from '../../services/audit/audited'

export default audited('GET overview', async (req: Request): Promise<Response> => {
  const session = await guiSession(req)
  if (session instanceof Response) return session
  return html(renderPage({ title: 'Overview', view: 'overview', session, body: OVERVIEW_BODY }))
})
