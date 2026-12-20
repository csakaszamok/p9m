import { html, renderPage, SSH_KEYS_VIEW_BODY } from '../../../services/ui/layout'
import { guiSession } from '../../../services/ui/headlessPage'
import { audited } from '../../../services/audit/audited'

export default audited('GET settings/ssh-keys', async (req: Request): Promise<Response> => {
  const session = await guiSession(req)
  if (session instanceof Response) return session
  return html(renderPage({ title: 'SSH keys', view: 'ssh-keys', session, body: SSH_KEYS_VIEW_BODY }))
})
