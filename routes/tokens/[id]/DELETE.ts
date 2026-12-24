import { requirePrincipal } from '../../../services/principal'
import { revokeTokenAndKeys } from '../../../services/sandboxKeys'
import { audited } from '../../../services/audit/audited'
import { addAuditDetail, setAuditTarget } from '../../../services/audit/context'
import { asCaller } from '../../../services/login/asCaller'
import { login } from '../../../services/login/index'

export const openapi = { mcp: { name: 'revoke_token' }, summary: 'Revoke a personal access token (it stops working at once; not_updated names the sandboxes whose Claude desktop container its SSH key could not be taken out of yet, which is tried again every minute)', tags: ['tokens'], security: [{ bearerAuth: [] }] }

export default audited('DELETE tokens/[id]', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const id = new URL(req.url).pathname.split('/')[2]
  const behind = await asCaller(p, async proof => {
    // Whose token it was: the admin revoking a user's says so
    const owner = (await login().call('tokens.list', { proof })).find(t => t.id === id)?.owner
    if (owner) setAuditTarget({ kind: 'token', name: id, owner })
    return revokeTokenAndKeys(p, id)
  }, 'tokens')
  if (behind instanceof Response) return behind
  if (!behind) return Response.json({ error: 'Token not found' }, { status: 404 })
  if (behind.length) addAuditDetail({ not_updated: behind })
  return Response.json({ revoked: id, ...(behind.length ? { not_updated: behind } : {}) })
})
