import { requirePrincipal } from '../../../services/principal'
import { asCaller } from '../../../services/login/asCaller'
import { login } from '../../../services/login/index'
import { refreshOwnerSandboxes } from '../../../services/sandboxKeys'
import { audited } from '../../../services/audit/audited'
import { addAuditDetail } from '../../../services/audit/context'

export const openapi = { mcp: { name: 'delete_ssh_key' }, summary: 'Delete one of your SSH keys (it no longer lets you in, at once; not_updated names the sandboxes it could not be taken out of yet, which is tried again every minute)', tags: ['ssh-keys'], security: [{ bearerAuth: [] }] }

export default audited('DELETE ssh-keys/[id]', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const id = new URL(req.url).pathname.split('/')[2]
  const removed = await asCaller(p, proof => login().call('sshKeys.remove', { proof, id }), 'ssh-keys')
  if (removed instanceof Response) return removed
  if (!removed) return Response.json({ error: 'SSH key not found' }, { status: 404 })
  const behind = await refreshOwnerSandboxes(p, p.sub)
  if (behind.length) addAuditDetail({ not_updated: behind })
  return Response.json({ deleted: id, ...(behind.length ? { not_updated: behind } : {}) })
})
