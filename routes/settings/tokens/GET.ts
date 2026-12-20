import { html, renderPage, TOKENS_VIEW_BODY } from '../../../services/ui/layout'
import { guiSession } from '../../../services/ui/headlessPage'
import { audited } from '../../../services/audit/audited'

export default audited('GET settings/tokens', async (req: Request): Promise<Response> => {
  const session = await guiSession(req)
  if (session instanceof Response) return session
  return html(renderPage({ title: 'Access tokens', view: 'tokens', session, body: TOKENS_VIEW_BODY }))
})
