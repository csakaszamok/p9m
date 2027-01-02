import { html, KEYS_VIEW_BODY, renderPage } from '../../../services/ui/layout'
import { guiSession } from '../../../services/ui/headlessPage'
import { audited } from '../../../services/audit/audited'

export default audited('GET settings/keys', async (req: Request): Promise<Response> => {
  const session = await guiSession(req)
  if (session instanceof Response) return session
  return html(renderPage({ title: 'Keys', view: 'keys', session, body: KEYS_VIEW_BODY }))
})
