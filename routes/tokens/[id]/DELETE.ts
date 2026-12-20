import { requirePrincipal } from '../../../services/principal'
import { revokeTokenAndKeys } from '../../../services/sandboxKeys'
import { audited } from '../../../services/audit/audited'
import { setAuditTarget } from '../../../services/audit/context'
import { listTokens } from '../../../services/tokens'

export const openapi = { mcp: { name: 'revoke_token' }, summary: 'Revoke a personal access token', tags: ['tokens'], security: [{ bearerAuth: [] }] }

export default audited('DELETE tokens/[id]', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  const id = new URL(req.url).pathname.split('/')[2]
  try {
    // Whose token it was: the admin revoking a user's says so
    const owner = listTokens().find(t => t.id === id)?.owner
    if (owner) setAuditTarget({ kind: 'token', name: id, owner })
    const ok = await revokeTokenAndKeys(p, id, p.role === 'admin' ? undefined : p.sub)
    return ok ? Response.json({ revoked: id }) : Response.json({ error: 'Token not found' }, { status: 404 })
  } catch (err) {
    console.error('[tokens] store unreadable:', err instanceof Error ? err.message : err)
    return Response.json({ error: 'Token store unreadable' }, { status: 500 })
  }
})
