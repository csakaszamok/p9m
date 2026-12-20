import { requirePrincipal } from '../../../services/principal'
import { revokeTokenAndKeys } from '../../../services/sandboxKeys'
import { audited } from '../../../services/audit/audited'
import { setAuditTarget } from '../../../services/audit/context'

export const openapi = { mcp: false, summary: 'Revoke the access token making this call (the desktop app signing out)', tags: ['tokens'], security: [{ bearerAuth: [] }] }

export default audited('DELETE tokens/self', async (req: Request): Promise<Response> => {
  const p = requirePrincipal(req)
  if (p instanceof Response) return p
  if (!p.tokenId) return Response.json({ error: 'only an access token can revoke itself' }, { status: 400 })
  setAuditTarget({ kind: 'token', name: p.tokenId, owner: p.sub })
  try {
    const ok = await revokeTokenAndKeys(p, p.tokenId, p.sub)
    return ok ? Response.json({ revoked: p.tokenId }) : Response.json({ error: 'Token not found' }, { status: 404 })
  } catch (err) {
    console.error('[tokens] store unreadable:', err instanceof Error ? err.message : err)
    return Response.json({ error: 'Token store unreadable' }, { status: 500 })
  }
})
