import { requirePrincipal } from '../../../services/principal'
import { revokeTokenAndKeys } from '../../../services/sandboxKeys'
import { audited } from '../../../services/audit/audited'
import { setAuditTarget } from '../../../services/audit/context'
import { asCaller } from '../../../services/login/asCaller'
import { login } from '../../../services/login/index'

export const openapi = { mcp: { name: 'revoke_token' }, summary: 'Revoke a personal access token', tags: ['tokens'], security: [{ bearerAuth: [] }] }

export default audited('DELETE tokens/[id]', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const id = new URL(req.url).pathname.split('/')[2]
  const ok = await asCaller(p, async proof => {
    // Whose token it was: the admin revoking a user's says so
    const owner = (await login().call('tokens.list', { proof })).find(t => t.id === id)?.owner
    if (owner) setAuditTarget({ kind: 'token', name: id, owner })
    return revokeTokenAndKeys(p, id)
  }, 'tokens')
  if (ok instanceof Response) return ok
  return ok ? Response.json({ revoked: id }) : Response.json({ error: 'Token not found' }, { status: 404 })
})
